import fs from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
	defaultStorePath,
	ensureIdentity,
	readIdentity,
	renameIdentity,
	resolveIdentityDirectory,
	resolveStorePath,
} from '../src/store.js';

describe('browser-auth store', () => {
	it('uses native durable application-data locations', () => {
		expect(
			defaultStorePath({ platform: 'darwin', homeDir: '/Users/alex', env: {} }),
		).toBe('/Users/alex/Library/Application Support/browser-auth');
		expect(
			defaultStorePath({
				platform: 'win32',
				homeDir: 'C:\\Users\\alex',
				env: { LOCALAPPDATA: 'C:\\Users\\alex\\AppData\\Local' },
			}),
		).toBe(path.win32.join('C:\\Users\\alex\\AppData\\Local', 'browser-auth'));
		expect(
			defaultStorePath({
				platform: 'linux',
				homeDir: '/home/alex',
				env: { XDG_DATA_HOME: '/data/alex' },
			}),
		).toBe('/data/alex/browser-auth');
		expect(
			defaultStorePath({ platform: 'linux', homeDir: '/home/alex', env: {} }),
		).toBe('/home/alex/.local/share/browser-auth');
	});

	it('rejects relative environment base directories', () => {
		expect(() =>
			defaultStorePath({
				platform: 'linux',
				homeDir: '/home/alex',
				env: { XDG_DATA_HOME: 'relative' },
			}),
		).toThrow('XDG_DATA_HOME must be an absolute path');
	});

	it('scopes the same key to separate stores with private manifests', async () => {
		const root = await fs.mkdtemp('/tmp/browser-auth-store-');
		const firstStore = path.join(root, 'first');
		const secondStore = path.join(root, 'second');
		const first = await ensureIdentity('linkedin/work', firstStore);
		const repeated = await ensureIdentity('linkedin/work', firstStore);
		const second = await ensureIdentity('linkedin/work', secondStore);

		expect(first.authDir).toBe(repeated.authDir);
		expect(first.identityId).toBe(repeated.identityId);
		expect(first.authDir).not.toBe(second.authDir);
		expect(first.storeId).not.toBe(second.storeId);
		expect(path.basename(first.authDir)).toMatch(
			/^linkedin-work--[a-f0-9]{32}$/,
		);
		expect(await readIdentity('linkedin/work', firstStore)).toEqual(first);
		expect(
			(await fs.stat(path.join(firstStore, 'store.json'))).mode & 0o777,
		).toBe(0o600);
		expect(
			(await fs.stat(path.join(first.authDir, 'identity.json'))).mode & 0o777,
		).toBe(0o600);
	});

	it('resolves keys deterministically without creating a store', async () => {
		const root = await fs.mkdtemp('/tmp/browser-auth-resolve-');
		const store = path.join(root, 'missing');
		const authDir = resolveIdentityDirectory('Example Account', store);

		expect(authDir).toContain(
			path.join('missing', 'identities', 'example-account--'),
		);
		await expect(fs.access(store)).rejects.toThrow();
	});

	it('canonicalizes an existing store symlink', async () => {
		const root = await fs.mkdtemp('/tmp/browser-auth-symlink-');
		const store = path.join(root, 'store');
		const alias = path.join(root, 'alias');
		await fs.mkdir(store);
		await fs.symlink(store, alias, 'dir');

		expect(resolveStorePath(alias)).toBe(await fs.realpath(store));
	});

	it('renames an identity while preserving identityId and profile data', async () => {
		const root = await fs.mkdtemp('/tmp/browser-auth-rename-');
		const store = path.join(root, 'store');
		const original = await ensureIdentity('cronometer/personal', store);
		const markerPath = path.join(original.authDir, 'profile', 'marker.txt');
		await fs.mkdir(path.dirname(markerPath), { recursive: true });
		await fs.writeFile(markerPath, 'kept\n');
		await fs.writeFile(
			path.join(original.authDir, 'storage-state.json'),
			'{"cookies":[]}\n',
		);

		const renamed = await renameIdentity(
			'cronometer/personal',
			'cronometer/alex',
			store,
		);

		expect(renamed.identityId).toBe(original.identityId);
		expect(renamed.key).toBe('cronometer/alex');
		expect(renamed.authDir).toBe(
			resolveIdentityDirectory('cronometer/alex', store),
		);
		expect(await readIdentity('cronometer/personal', store)).toBeNull();
		expect(await readIdentity('cronometer/alex', store)).toEqual(renamed);
		expect(await fs.readFile(path.join(renamed.authDir, 'profile', 'marker.txt'), 'utf8')).toBe(
			'kept\n',
		);
		expect(path.basename(renamed.authDir)).toMatch(
			/^cronometer-alex--[a-f0-9]{32}$/,
		);
		await expect(fs.access(original.authDir)).rejects.toThrow();
	});

	it('rejects rename when the destination already exists', async () => {
		const root = await fs.mkdtemp('/tmp/browser-auth-rename-collide-');
		const store = path.join(root, 'store');
		await ensureIdentity('cronometer/personal', store);
		await ensureIdentity('cronometer/alex', store);

		await expect(
			renameIdentity('cronometer/personal', 'cronometer/alex', store),
		).rejects.toThrow('Identity already exists');
	});

	it('treats rename to the same key as a no-op', async () => {
		const root = await fs.mkdtemp('/tmp/browser-auth-rename-same-');
		const store = path.join(root, 'store');
		const original = await ensureIdentity('cronometer/alex', store);
		const renamed = await renameIdentity(
			'cronometer/alex',
			'cronometer/alex',
			store,
		);
		expect(renamed).toEqual(original);
	});
});
