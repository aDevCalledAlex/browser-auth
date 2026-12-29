import fs from 'node:fs/promises';
import path from 'node:path';

const SINGLETON_FILES = ['SingletonCookie', 'SingletonLock', 'SingletonSocket'];

function processIsRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (
			typeof error === 'object' &&
			error !== null &&
			'code' in error &&
			error.code === 'EPERM'
		);
	}
}

export async function profileOwnerPid(
	profileDir: string,
): Promise<number | null> {
	const lockPath = path.join(profileDir, 'SingletonLock');
	try {
		const target = await fs.readlink(lockPath);
		const match = /-(\d+)$/.exec(target);
		return match ? Number(match[1]) : null;
	} catch (error) {
		if (
			typeof error === 'object' &&
			error !== null &&
			'code' in error &&
			(error.code === 'ENOENT' || error.code === 'EINVAL')
		) {
			return null;
		}
		throw error;
	}
}

export async function removeStaleSingletonFiles(
	profileDir: string,
): Promise<void> {
	const owner = await profileOwnerPid(profileDir);
	if (owner !== null && processIsRunning(owner)) {
		throw new Error(
			`Chrome is already using auth profile ${profileDir} (PID ${owner}).`,
		);
	}

	await Promise.all(
		SINGLETON_FILES.map((name) =>
			fs.rm(path.join(profileDir, name), { force: true }),
		),
	);
}
