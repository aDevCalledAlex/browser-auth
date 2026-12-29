import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { installedChromePath } from '../src/live-session.js';

describe('Playwright storage-state replay', () => {
	let origin: string;
	let loginReady: (() => void) | undefined;
	let loginRequests = 0;
	let sessionGeneration = 0;
	let validSession = 'authenticated-0';
	const server = http.createServer((request, response) => {
		if (request.url === '/login') {
			loginRequests += 1;
			sessionGeneration = 0;
			validSession = 'authenticated-0';
			response.setHeader(
				'Set-Cookie',
				`session=${validSession}; HttpOnly; Path=/; SameSite=Lax`,
			);
			response.end(`
				<script>
					localStorage.setItem('account', 'alex');
					fetch('/ready');
				</script>
        <p>Signed in</p>
      `);
			return;
		}
		if (request.url === '/ready') {
			response.end('ready');
			loginReady?.();
			return;
		}

		if (
			request.url === '/private' &&
			request.headers.cookie?.includes(`session=${validSession}`)
		) {
			sessionGeneration += 1;
			validSession = `authenticated-${sessionGeneration}`;
			response.setHeader(
				'Set-Cookie',
				`session=${validSession}; HttpOnly; Path=/; SameSite=Lax`,
			);
			response.end('<p>Private account</p>');
			return;
		}

		response.statusCode = 401;
		response.end('<p>Signed out</p>');
	});

	beforeAll(async () => {
		await new Promise<void>((resolve) => {
			server.listen(0, '127.0.0.1', resolve);
		});
		const address = server.address();
		if (!address || typeof address === 'string') {
			throw new Error('Test server did not bind to a TCP port.');
		}
		origin = `http://127.0.0.1:${address.port}`;
	});

	afterAll(async () => {
		await new Promise<void>((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()));
		});
	});

	it('replays across fresh browsers when each process persists rotated state', async () => {
		loginRequests = 0;
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-auth-'));
		const statePath = path.join(directory, 'storage-state.json');
		const ready = new Promise<void>((resolve) => {
			loginReady = resolve;
		});
		const playwrightEntrypoint = fileURLToPath(
			import.meta.resolve('playwright'),
		);
		const child = spawn(
			process.execPath,
			[
				path.join(path.dirname(playwrightEntrypoint), 'cli.js'),
				'open',
				'--channel',
				'chrome',
				'--user-data-dir',
				path.join(directory, 'profile'),
				'--save-storage',
				statePath,
				`${origin}/login`,
			],
			{ env: { ...process.env, PWTEST_CLI_HEADLESS: '1' }, stdio: 'ignore' },
		);

		await ready;
		child.kill('SIGINT');
		const exitCode = await new Promise<number | null>((resolve, reject) => {
			child.once('error', reject);
			child.once('exit', resolve);
		});
		loginReady = undefined;
		expect(exitCode).toBe(130);
		expect(loginRequests).toBe(1);

		const replayBrowser = await chromium.launch({
			headless: true,
			executablePath: installedChromePath(),
		});
		const replayContext = await replayBrowser.newContext({
			storageState: statePath,
		});
		const privatePage = await replayContext.newPage();
		const response = await privatePage.goto(`${origin}/private`);

		expect(response?.status()).toBe(200);
		expect(await privatePage.getByText('Private account').isVisible()).toBe(
			true,
		);
		expect(
			await privatePage.evaluate(() => localStorage.getItem('account')),
		).toBe('alex');
		await replayContext.storageState({ path: statePath });
		await replayBrowser.close();

		const secondBrowser = await chromium.launch({
			headless: true,
			executablePath: installedChromePath(),
		});
		const secondContext = await secondBrowser.newContext({
			storageState: statePath,
		});
		const secondPage = await secondContext.newPage();
		const secondResponse = await secondPage.goto(`${origin}/private`);

		expect(secondResponse?.status()).toBe(200);
		await secondContext.storageState({ path: statePath });
		await secondBrowser.close();
	}, 30_000);
});
