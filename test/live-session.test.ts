import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import {
	AuthSession,
	CHROME_LOG_FILE,
	descriptorIsHealthy,
	getLiveSessionStatus,
	installedChromeCandidates,
	installedChromePath,
	selectLoopbackDebugPort,
	selectTargetCandidate,
	stopLiveSession,
	type LiveSessionDescriptor,
} from '../src/live-session.js';
import { ensureIdentity, type ResolvedIdentity } from '../src/store.js';

const execFileAsync = promisify(execFile);

async function testIdentity(prefix: string): Promise<ResolvedIdentity> {
	const store = await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-store-`));
	return ensureIdentity(prefix, store);
}

describe('live normal-Chrome sessions', () => {
	it('does not prefer a signed-out tab over the requested login tab', () => {
		const login = { url: 'https://bank.example.com/auth/login/present', title: 'Sign On' };
		const logout = { url: 'https://bank.example.com/auth/logout', title: 'Thank you for visiting' };
		for (const tabs of [[login, logout], [logout, login]]) {
			expect(selectTargetCandidate(tabs, login.url)).toBe(login);
		}
	});
	it('selects the relevant cleared tab regardless of stale login tab order', () => {
		const login = {
			url: 'https://console.example.com/login',
			title: 'Sign in',
		};
		const account = {
			url: 'https://console.example.com/account',
			title: 'Private account',
		};
		for (const tabs of [
			[login, account],
			[account, login],
		]) {
			expect(selectTargetCandidate(tabs, account.url)).toBe(account);
		}
	});

	it('does not let unrelated or blank tabs bypass a relevant login gate', () => {
		const login = {
			url: 'https://console.example.com/login',
			title: 'Sign in',
		};
		expect(
			selectTargetCandidate(
				[
					login,
					{
						url: 'https://other.example.com/account',
						title: 'Private account',
					},
					{ url: 'about:blank' },
				],
				'https://console.example.com/account',
			),
		).toBe(login);
	});

	it('prefers the last clear exact match over earlier duplicates', () => {
		const first = {
			url: 'https://console.example.com/account',
			title: 'Private account',
		};
		const last = { ...first };
		expect(selectTargetCandidate([first, last], first.url)).toBe(last);
	});

	const sessions: AuthSession[] = [];

	it('probes a session-qualified account page without opening the login URL', async () => {
		let loginRequests = 0;
		const server = http.createServer((request, response) => {
			if (request.url === '/login') loginRequests++;
			response.end('<title>Private account</title><h1>Account Summary</h1>');
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const address = server.address();
		if (!address || typeof address === 'string') throw new Error('Missing port');
		const origin = `http://127.0.0.1:${address.port}`;
		const identity = await testIdentity('reuse-session-route');
		try {
			const first = await AuthSession.open({
				identity,
				targetUrl: `${origin}/account?session=opaque#/summary`,
				chromeArgs: ['--headless=new', '--no-sandbox'],
			});
			expect(first).not.toBeNull();
			sessions.push(first!);
			await first!.page().getByRole('heading', { name: 'Account Summary' }).waitFor();
			await first!.disconnect();
			const reused = await AuthSession.open({
				identity,
				targetUrl: `${origin}/login`,
				reuseExistingPage: true,
				launchIfMissing: false,
			});
			expect(reused).not.toBeNull();
			sessions.push(reused!);
			expect(reused!.browserContext().pages()).toHaveLength(1);
			expect(reused!.page().url()).toBe(`${origin}/account?session=opaque#/summary`);
			expect(loginRequests).toBe(0);
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	}, 30_000);

	afterEach(async () => {
		const closing = sessions.splice(0);
		await Promise.all(closing.map((session) => session.close()));
		await Promise.all(
			closing.map(async (session) => {
				expect(await getLiveSessionStatus(session.identity)).toMatchObject({
					live: 'missing',
				});
			}),
		);
	});

	it('selects an installed normal Chrome binary by default', () => {
		if (process.platform === 'darwin') {
			expect(installedChromePath()).toBe(
				'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
			);
		} else if (process.platform === 'win32') {
			expect(installedChromePath()).toMatch(
				/Google\\Chrome\\Application\\chrome\.exe$/,
			);
		} else {
			expect(installedChromeCandidates('linux')).toContain(
				installedChromePath(),
			);
		}
	});

	it('discovers standard Chrome locations on every supported OS', () => {
		expect(
			installedChromeCandidates(
				'win32',
				{
					LOCALAPPDATA: 'C:\\Users\\Alex\\AppData\\Local',
					PROGRAMFILES: 'C:\\Program Files',
					'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
				},
				'C:\\Users\\Alex',
			),
		).toEqual([
			'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
			'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
			'C:\\Users\\Alex\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
		]);
		expect(installedChromeCandidates('linux')).toContain(
			'/usr/bin/google-chrome-stable',
		);
		expect(installedChromeCandidates('linux')).toContain(
			'/run/current-system/sw/bin/chromium',
		);
		expect(installedChromeCandidates('darwin', {}, '/Users/alex')).toContain(
			'/Users/alex/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
		);
		expect(
			installedChromeCandidates('linux', {
				BROWSER_AUTH_CHROME_PATH: '/custom/chrome',
			}),
		).toEqual(['/custom/chrome']);
	});

	it('selects a nonzero loopback debugging port', async () => {
		const port = await selectLoopbackDebugPort();
		expect(Number.isSafeInteger(port)).toBe(true);
		expect(port).toBeGreaterThan(0);
	});

	it('rejects a descriptor when the endpoint is reused by another browser', async () => {
		let browserId = 'first';
		const server = http.createServer((_request, response) => {
			const address = server.address();
			if (!address || typeof address === 'string')
				throw new Error('Missing server port.');
			response.setHeader('content-type', 'application/json');
			response.end(
				JSON.stringify({
					Browser: 'Chrome/140.0.0.0',
					webSocketDebuggerUrl: `ws://127.0.0.1:${address.port}/devtools/browser/${browserId}`,
				}),
			);
		});
		await new Promise<void>((resolve) =>
			server.listen(0, '127.0.0.1', resolve),
		);
		try {
			const address = server.address();
			if (!address || typeof address === 'string')
				throw new Error('Missing server port.');
			const identity = await testIdentity('descriptor');
			const profileDir = path.join(identity.authDir, 'profile');
			await fs.mkdir(profileDir);
			const descriptor: LiveSessionDescriptor = {
				version: 2,
				storeId: identity.storeId,
				identityId: identity.identityId,
				sessionId: 'session-one',
				endpointUrl: `http://127.0.0.1:${address.port}`,
				webSocketDebuggerUrl: `ws://127.0.0.1:${address.port}/devtools/browser/first`,
				port: address.port,
				pid: process.pid,
				processStartedAt: new Date().toISOString(),
				profileDir,
				chromePath: installedChromePath(),
			};

			expect(await descriptorIsHealthy(descriptor, identity)).toBe(true);
			expect(
				await descriptorIsHealthy({ ...descriptor, pid: 99_999_999 }, identity),
			).toBe(false);
			browserId = 'second';
			expect(await descriptorIsHealthy(descriptor, identity)).toBe(false);
		} finally {
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			);
		}
	});

	it('disconnects Playwright without closing external Chrome, then closes explicitly', async () => {
		const identity = await testIdentity('live');
		const { authDir } = identity;
		const session = await AuthSession.open({
			identity,
			targetUrl: 'about:blank',
			chromePath: installedChromePath(),
			chromeArgs: ['--headless=new', '--no-sandbox'],
		});
		expect(session).not.toBeNull();
		sessions.push(session!);

		await expect(session!.persistVerifiedState()).rejects.toThrow(
			'before access verification',
		);
		await session!
			.page()
			.setContent('<main><button>Private account</button></main>');
		await session!.markAccessVerified('detector');
		await session!.persistVerifiedState();
		await session!.disconnect();

		const endpoint = JSON.parse(
			await fs.readFile(path.join(authDir, 'live-session.json'), 'utf8'),
		) as LiveSessionDescriptor;
		expect(
			(await fs.stat(path.join(authDir, 'live-session.json'))).mode & 0o777,
		).toBe(0o600);
		expect(
			(await fs.stat(path.join(authDir, 'storage-state.json'))).mode & 0o777,
		).toBe(0o600);
		expect(
			(await fs.stat(path.join(authDir, 'live-session.jsonl'))).mode & 0o777,
		).toBe(0o600);
		expect(await descriptorIsHealthy(endpoint, identity)).toBe(true);

		const reused = await AuthSession.open({
			identity,
			targetUrl: 'about:blank',
			launchIfMissing: false,
		});
		expect(reused).not.toBeNull();
		sessions.push(reused!);
		await expect(reused!.persistVerifiedState()).rejects.toThrow(
			'before access verification',
		);
		await reused!.close();
		sessions.splice(sessions.indexOf(reused!), 1);
		await expect(
			fs.access(path.join(authDir, 'live-session.json')),
		).rejects.toThrow();
		expect(await descriptorIsHealthy(endpoint, identity)).toBe(false);
	}, 30_000);

	it('does not reload an existing target when attaching to a live profile', async () => {
		let accountRequests = 0;
		const server = http.createServer((request, response) => {
			if (request.url === '/account') accountRequests += 1;
			response.end(
				request.url === '/login' ?
					'<title>Sign in</title><main>Login</main>'
				:	'<title>Private account</title><main>Private</main>',
			);
		});
		await new Promise<void>((resolve) =>
			server.listen(0, '127.0.0.1', resolve),
		);
		let first: AuthSession | null = null;
		let reused: AuthSession | null = null;
		try {
			const address = server.address();
			if (!address || typeof address === 'string')
				throw new Error('Missing server port.');
			const targetUrl = `http://127.0.0.1:${address.port}/account`;
			const identity = await testIdentity('no-reload');
			first = await AuthSession.open({
				identity,
				targetUrl,
				chromePath: installedChromePath(),
				chromeArgs: ['--headless=new', '--no-sandbox'],
			});
			expect(first).not.toBeNull();
			sessions.push(first!);
			await first!.page().waitForLoadState('domcontentloaded');
			expect(accountRequests).toBe(1);
			const staleLogin = await first!.browserContext().newPage();
			await staleLogin.goto(`http://127.0.0.1:${address.port}/login`);
			await first!.disconnect();

			reused = await AuthSession.open({
				identity,
				targetUrl,
				launchIfMissing: false,
				deferAttach: true,
			});
			expect(reused).not.toBeNull();
			sessions.push(reused!);
			await reused!.waitUntilSafeToAttach({
				failOnHumanGate: true,
				timeoutMs: 10_000,
			});
			await reused!.attach(false);
			expect(await reused!.page().title()).toBe('Private account');
			expect(accountRequests).toBe(1);
		} finally {
			if (reused) {
				await reused.close();
				sessions.splice(sessions.indexOf(reused), 1);
			} else if (first) {
				await first.close();
			}
			if (first) sessions.splice(sessions.indexOf(first), 1);
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			);
		}
	}, 30_000);

	it('compacts a dedicated profile to its active authenticated tab', async () => {
		const identity = await testIdentity('compact-tabs');
		const session = await AuthSession.open({
			identity,
			targetUrl: 'about:blank',
			chromePath: installedChromePath(),
			chromeArgs: ['--headless=new', '--no-sandbox'],
		});
		expect(session).not.toBeNull();
		sessions.push(session!);
		const context = session!.browserContext();
		await context.newPage();
		await context.newPage();
		expect(context.pages()).toHaveLength(3);

		await expect(session!.compactToActivePage()).resolves.toBe(2);

		expect(context.pages()).toEqual([session!.page()]);
	}, 30_000);

	it('keeps Playwright detached until a known challenge has cleared', async () => {
		const server = http.createServer((_request, response) => {
			response.end(`
        <title>Just a moment...</title>
        <main>Challenge</main>
        <script>setTimeout(() => { document.title = 'Private account'; }, 1500)</script>
      `);
		});
		await new Promise<void>((resolve) =>
			server.listen(0, '127.0.0.1', resolve),
		);
		let session: AuthSession | null = null;
		try {
			const address = server.address();
			if (!address || typeof address === 'string')
				throw new Error('Missing server port.');
			const identity = await testIdentity('deferred');
			const { authDir } = identity;
			session = await AuthSession.open({
				identity,
				targetUrl: `http://127.0.0.1:${address.port}`,
				chromePath: installedChromePath(),
				chromeArgs: ['--headless=new', '--no-sandbox'],
				deferAttach: true,
			});
			expect(session).not.toBeNull();
			sessions.push(session!);
			expect(session!.isAttached()).toBe(false);

			expect(await session!.waitUntilSafeToAttach({ timeoutMs: 10_000 })).toBe(
				true,
			);
			expect(session!.isAttached()).toBe(false);
			await session!.attach(false);
			expect(session!.isAttached()).toBe(true);

			const events = await fs.readFile(
				path.join(authDir, 'live-session.jsonl'),
				'utf8',
			);
			expect(events).toContain('challenge_detected');
			expect(events).toContain('challenge_cleared');
		} finally {
			if (session) {
				await session.close();
				sessions.splice(sessions.indexOf(session), 1);
			}
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			);
		}
	}, 30_000);

	it('keeps Playwright detached while a recognizable login target is visible', async () => {
		const server = http.createServer((_request, response) => {
			response.end(`
        <title>Sign in</title>
        <main>Login</main>
        <script>setTimeout(() => { document.title = 'Private account'; }, 1500)</script>
      `);
		});
		await new Promise<void>((resolve) =>
			server.listen(0, '127.0.0.1', resolve),
		);
		let session: AuthSession | null = null;
		try {
			const address = server.address();
			if (!address || typeof address === 'string')
				throw new Error('Missing server port.');
			const identity = await testIdentity('login-deferred');
			const { authDir } = identity;
			session = await AuthSession.open({
				identity,
				targetUrl: `http://127.0.0.1:${address.port}`,
				chromePath: installedChromePath(),
				chromeArgs: ['--headless=new', '--no-sandbox'],
				deferAttach: true,
			});
			expect(session).not.toBeNull();
			sessions.push(session!);
			expect(await session!.waitUntilSafeToAttach({ timeoutMs: 10_000 })).toBe(
				true,
			);
			expect(session!.isAttached()).toBe(false);

			const events = await fs.readFile(
				path.join(authDir, 'live-session.jsonl'),
				'utf8',
			);
			expect(events).toContain('login_detected');
			expect(events).toContain('login_cleared');
		} finally {
			if (session) {
				await session.close();
				sessions.splice(sessions.indexOf(session), 1);
			}
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			);
		}
	}, 30_000);

	it('fails fast for a noninteractive worker when a login target is visible', async () => {
		const server = http.createServer((_request, response) => {
			response.end('<title>Sign In to Render</title><main>Login</main>');
		});
		let session: AuthSession | null = null;
		try {
			await new Promise<void>((resolve) =>
				server.listen(0, '127.0.0.1', resolve),
			);
			const address = server.address();
			if (!address || typeof address === 'string')
				throw new Error('Missing server port.');
			const identity = await testIdentity('login-fails-fast');
			session = await AuthSession.open({
				identity,
				targetUrl: `http://127.0.0.1:${address.port}`,
				chromePath: installedChromePath(),
				chromeArgs: ['--headless=new', '--no-sandbox'],
				deferAttach: true,
			});
			expect(session).not.toBeNull();
			sessions.push(session!);

			const startedAt = Date.now();
			await expect(
				session!.waitUntilSafeToAttach({
					failOnHumanGate: true,
					timeoutMs: 10_000,
				}),
			).rejects.toThrow(/^Re-authentication required:/);
			expect(Date.now() - startedAt).toBeLessThan(2_000);
		} finally {
			if (session) {
				await session.close();
				sessions.splice(sessions.indexOf(session), 1);
			}
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			);
		}
	}, 30_000);

	it('reports health and stops a detached live session without deleting saved state', async () => {
		const identity = await testIdentity('status');
		const session = await AuthSession.open({
			identity,
			targetUrl: 'about:blank',
			chromePath: installedChromePath(),
			chromeArgs: ['--headless=new', '--no-sandbox'],
		});
		expect(session).not.toBeNull();
		sessions.push(session!);
		await session!.page().setContent('<main>Private</main>');
		await session!.markAccessVerified();
		await session!.persistVerifiedState();
		await session!.disconnect();
		expect(await getLiveSessionStatus(identity)).toMatchObject({
			live: 'healthy',
			storageStatePresent: true,
		});
		expect(await stopLiveSession(identity)).toBe(true);
		expect(await getLiveSessionStatus(identity)).toMatchObject({
			live: 'missing',
			storageStatePresent: true,
		});
	}, 30_000);

	it('fails fast with a private diagnostic log when Chrome cannot launch', async () => {
		const identity = await testIdentity('launch');
		const { authDir } = identity;
		await expect(
			AuthSession.open({
				identity,
				targetUrl: 'about:blank',
				chromePath: path.join(authDir, 'missing-chrome'),
			}),
		).rejects.toThrow('BROWSER_AUTH_CHROME_PATH');
		expect(
			(await fs.stat(path.join(authDir, CHROME_LOG_FILE))).mode & 0o777,
		).toBe(0o600);
	});

	it('lets the launching CLI exit while detached Chrome remains healthy', async () => {
		const identity = await testIdentity('unref');
		const moduleUrl = new URL('../src/live-session.ts', import.meta.url).href;
		const source = `
      import { AuthSession } from ${JSON.stringify(moduleUrl)};
			const session = await AuthSession.open(${JSON.stringify({
				identity,
				targetUrl: 'about:blank',
				chromePath: installedChromePath(),
				chromeArgs: ['--headless=new', '--no-sandbox'],
			})});
      await session.disconnect();
    `;

		try {
			await execFileAsync(
				process.execPath,
				['--import', 'tsx', '--input-type=module', '--eval', source],
				{ cwd: path.resolve(import.meta.dirname, '..'), timeout: 20_000 },
			);
			expect(await getLiveSessionStatus(identity)).toMatchObject({
				live: 'healthy',
			});
		} finally {
			await stopLiveSession(identity);
			expect(await getLiveSessionStatus(identity)).toMatchObject({
				live: 'missing',
			});
		}
	}, 30_000);

	it('does not launch the login browser through Playwright', async () => {
		const [cliSource, sessionSource, liveSessionSource] = await Promise.all([
			fs.readFile(new URL('../src/cli.ts', import.meta.url), 'utf8'),
			fs.readFile(new URL('../src/session.ts', import.meta.url), 'utf8'),
			fs.readFile(new URL('../src/live-session.ts', import.meta.url), 'utf8'),
		]);
		expect(`${cliSource}\n${sessionSource}`).not.toContain(
			'launchPersistentContext',
		);
		expect(liveSessionSource).not.toContain("'--remote-debugging-port=0'");
	});
});
