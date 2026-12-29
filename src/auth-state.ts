import fs from 'node:fs/promises';
import path from 'node:path';

import type { BrowserContext } from 'playwright';

export type AuthState = Awaited<ReturnType<BrowserContext['storageState']>>;

export async function writeAuthState(
	statePath: string,
	state: AuthState,
): Promise<void> {
	await fs.mkdir(path.dirname(statePath), { recursive: true });

	const temporaryPath = `${statePath}.${process.pid}.tmp`;
	try {
		const handle = await fs.open(temporaryPath, 'w', 0o600);
		try {
			await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`);
		} finally {
			await handle.close();
		}
		await fs.rename(temporaryPath, statePath);
		await fs.chmod(statePath, 0o600);
	} catch (error) {
		await fs.rm(temporaryPath, { force: true });
		throw error;
	}
}
