import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { writeAuthState } from '../src/auth-state.js';

describe('auth state', () => {
	it('writes a private storage-state file atomically', async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-auth-'));
		const statePath = path.join(directory, 'nested', 'storage-state.json');
		const state = {
			cookies: [],
			origins: [
				{
					origin: 'https://example.com',
					localStorage: [{ name: 'session', value: 'secret' }],
				},
			],
		};

		await writeAuthState(statePath, state);

		expect(JSON.parse(await fs.readFile(statePath, 'utf8'))).toEqual(state);
		expect((await fs.stat(statePath)).mode & 0o777).toBe(0o600);
		expect(await fs.readdir(path.dirname(statePath))).toEqual([
			'storage-state.json',
		]);
	});
});
