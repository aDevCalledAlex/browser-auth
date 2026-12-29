import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const POLL_MS = 500;
const INCOMPLETE_LOCK_GRACE_MS = 5_000;
const MAX_LOCK_AGE_MS = 2 * 60 * 60 * 1000;
const HEARTBEAT_MS = 30_000;

type LockRecord = {
	version: 1;
	pid: number;
	createdAt: string;
	ownerId?: string;
	processIdentity?: string;
};

const execFileAsync = promisify(execFile);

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

async function processIdentity(pid: number): Promise<string | null> {
	if (process.platform === 'win32') return null;
	try {
		const { stdout } = await execFileAsync(
			'ps',
			['-p', String(pid), '-o', 'lstart='],
			{ timeout: 2_000 },
		);
		return stdout.trim() || null;
	} catch {
		return null;
	}
}

async function removeStaleLock(lockPath: string): Promise<boolean> {
	let contents: string;
	let modifiedAt: number;
	try {
		[contents, modifiedAt] = await Promise.all([
			fs.readFile(lockPath, 'utf8'),
			fs.stat(lockPath).then((stat) => stat.mtimeMs),
		]);
	} catch (error) {
		if (
			typeof error === 'object' &&
			error !== null &&
			'code' in error &&
			error.code === 'ENOENT'
		) {
			return true;
		}
		throw error;
	}

	let pid = Number(contents);
	let recordedProcessIdentity: string | null = null;
	try {
		const value = JSON.parse(contents) as Partial<LockRecord>;
		if (
			value.version === 1 &&
			Number.isSafeInteger(value.pid) &&
			value.pid! > 0
		) {
			pid = value.pid!;
			recordedProcessIdentity =
				typeof value.processIdentity === 'string' ?
					value.processIdentity
				:	null;
		}
	} catch {
		// Accept the legacy PID-only format until old locks naturally disappear.
	}
	if (Number.isSafeInteger(pid) && pid > 0 && processIsRunning(pid)) {
		const currentProcessIdentity = await processIdentity(pid);
		if (
			recordedProcessIdentity &&
			currentProcessIdentity &&
			recordedProcessIdentity === currentProcessIdentity
		) {
			return false;
		}
		if (
			(!recordedProcessIdentity || !currentProcessIdentity) &&
			Date.now() - modifiedAt < MAX_LOCK_AGE_MS
		) {
			return false;
		}
	}
	if (!contents.trim() && Date.now() - modifiedAt < INCOMPLETE_LOCK_GRACE_MS) {
		return false;
	}

	await fs.rm(lockPath, { force: true });
	return true;
}

async function lockIsOwnedBy(
	lockPath: string,
	ownerId: string,
): Promise<boolean> {
	try {
		const value = JSON.parse(
			await fs.readFile(lockPath, 'utf8'),
		) as Partial<LockRecord>;
		return value.version === 1 && value.ownerId === ownerId;
	} catch {
		return false;
	}
}

export async function withAuthLock<T>(
	authDir: string,
	work: () => Promise<T>,
): Promise<T> {
	await fs.mkdir(authDir, { recursive: true });
	const lockPath = path.join(authDir, '.ensure.lock');

	while (true) {
		let handle: Awaited<ReturnType<typeof fs.open>>;
		try {
			handle = await fs.open(lockPath, 'wx');
		} catch (error) {
			if (
				typeof error === 'object' &&
				error !== null &&
				'code' in error &&
				error.code === 'EEXIST'
			) {
				if (await removeStaleLock(lockPath)) {
					continue;
				}
				await new Promise((resolve) => setTimeout(resolve, POLL_MS));
				continue;
			}
			throw error;
		}

		const ownerId = crypto.randomUUID();
		try {
			const currentProcessIdentity = await processIdentity(process.pid);
			const record: LockRecord = {
				version: 1,
				pid: process.pid,
				createdAt: new Date().toISOString(),
				ownerId,
				...(currentProcessIdentity ?
					{ processIdentity: currentProcessIdentity }
				:	{}),
			};
			await handle.writeFile(`${JSON.stringify(record)}\n`);
			const heartbeat = setInterval(() => {
				void (async () => {
					if (!(await lockIsOwnedBy(lockPath, ownerId))) return;
					const now = new Date();
					await fs.utimes(lockPath, now, now).catch(() => undefined);
				})();
			}, HEARTBEAT_MS);
			heartbeat.unref();
			try {
				return await work();
			} finally {
				clearInterval(heartbeat);
			}
		} finally {
			await handle.close();
			const contents = await fs.readFile(lockPath, 'utf8').catch(() => '');
			let record: Partial<LockRecord> = {};
			try {
				record = JSON.parse(contents) as Partial<LockRecord>;
			} catch {
				// A replaced or corrupt lock does not belong to this owner.
			}
			if (record.pid === process.pid && record.ownerId === ownerId) {
				await fs.rm(lockPath, { force: true });
			}
		}
	}
}
