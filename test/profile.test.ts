import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { removeStaleSingletonFiles } from '../src/profile.js';

describe('removeStaleSingletonFiles', () => {
	it('removes singleton artifacts left by a dead Chrome process', async () => {
		const profileDir = await fs.mkdtemp(
			path.join(os.tmpdir(), 'browser-auth-profile-'),
		);
		await fs.symlink('host-99999999', path.join(profileDir, 'SingletonLock'));
		await fs.writeFile(path.join(profileDir, 'SingletonCookie'), 'stale');
		await fs.writeFile(path.join(profileDir, 'SingletonSocket'), 'stale');

		await removeStaleSingletonFiles(profileDir);

		expect(await fs.readdir(profileDir)).toEqual([]);
	});

	it('refuses to disturb a profile owned by a running process', async () => {
		const profileDir = await fs.mkdtemp(
			path.join(os.tmpdir(), 'browser-auth-profile-'),
		);
		await fs.symlink(
			`host-${process.pid}`,
			path.join(profileDir, 'SingletonLock'),
		);

		await expect(removeStaleSingletonFiles(profileDir)).rejects.toThrow(
			`PID ${process.pid}`,
		);
		expect(await fs.lstat(path.join(profileDir, 'SingletonLock'))).toBeTruthy();
	});
});
