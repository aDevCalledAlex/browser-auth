import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { withAuthLock } from '../src/lock.js';

describe('withAuthLock', () => {
	it('removes the lock after work completes', async () => {
		const authDir = await fs.mkdtemp(
			path.join(os.tmpdir(), 'browser-auth-lock-'),
		);

		expect(await withAuthLock(authDir, async () => 'done')).toBe('done');
		await expect(
			fs.access(path.join(authDir, '.ensure.lock')),
		).rejects.toThrow();
	});

	it('recovers a lock left by a dead process', async () => {
		const authDir = await fs.mkdtemp(
			path.join(os.tmpdir(), 'browser-auth-lock-'),
		);
		await fs.writeFile(path.join(authDir, '.ensure.lock'), '99999999');

		expect(await withAuthLock(authDir, async () => 'recovered')).toBe(
			'recovered',
		);
	});

	it('does not swallow an EEXIST error thrown by the protected work', async () => {
		const authDir = await fs.mkdtemp(
			path.join(os.tmpdir(), 'browser-auth-lock-'),
		);
		const error = Object.assign(new Error('work failed'), { code: 'EEXIST' });

		await expect(
			withAuthLock(authDir, async () => {
				throw error;
			}),
		).rejects.toBe(error);
	});

	it('recovers an implausibly old lock even when its PID has been reused', async () => {
		const authDir = await fs.mkdtemp(
			path.join(os.tmpdir(), 'browser-auth-lock-'),
		);
		const lockPath = path.join(authDir, '.ensure.lock');
		await fs.writeFile(
			lockPath,
			JSON.stringify({
				version: 1,
				pid: process.pid,
				createdAt: '2000-01-01T00:00:00.000Z',
			}),
		);
		const old = new Date('2000-01-01T00:00:00.000Z');
		await fs.utimes(lockPath, old, old);

		expect(await withAuthLock(authDir, async () => 'recovered')).toBe(
			'recovered',
		);
	});

	it('does not delete a lock that was replaced by a different owner', async () => {
		const authDir = await fs.mkdtemp(
			path.join(os.tmpdir(), 'browser-auth-lock-'),
		);
		const lockPath = path.join(authDir, '.ensure.lock');

		await withAuthLock(authDir, async () => {
			await fs.writeFile(
				lockPath,
				JSON.stringify({
					version: 1,
					pid: process.pid,
					createdAt: new Date().toISOString(),
					ownerId: 'replacement-owner',
				}),
			);
		});

		expect(JSON.parse(await fs.readFile(lockPath, 'utf8'))).toMatchObject({
			ownerId: 'replacement-owner',
		});
		await fs.rm(lockPath);
	});

	it('does not steal a live owner after an old heartbeat', async () => {
		const authDir = await fs.mkdtemp(
			path.join(os.tmpdir(), 'browser-auth-lock-'),
		);
		const lockPath = path.join(authDir, '.ensure.lock');
		let releaseFirst!: () => void;
		let firstEntered!: () => void;
		const entered = new Promise<void>((resolve) => {
			firstEntered = resolve;
		});
		const release = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const first = withAuthLock(authDir, async () => {
			const old = new Date('2000-01-01T00:00:00.000Z');
			await fs.utimes(lockPath, old, old);
			firstEntered();
			await release;
		});
		await entered;

		let secondEntered = false;
		const second = withAuthLock(authDir, async () => {
			secondEntered = true;
		});
		await new Promise<void>((resolve) => setTimeout(resolve, 150));
		expect(secondEntered).toBe(false);
		releaseFirst();
		await Promise.all([first, second]);
		expect(secondEntered).toBe(true);
	});
});
