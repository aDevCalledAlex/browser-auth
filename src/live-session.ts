import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import {
	chromium,
	type Browser,
	type BrowserContext,
	type Page,
} from 'playwright';

import { writeAuthState } from './auth-state.js';
import { profileOwnerPid, removeStaleSingletonFiles } from './profile.js';
import type { ResolvedIdentity } from './store.js';

const DESCRIPTOR_VERSION = 2;
const DEBUG_PORT_MARKER_VERSION = 1;
const DEVTOOLS_START_TIMEOUT_MS = 30_000;
const DEVTOOLS_POLL_MS = 250;

export const LIVE_SESSION_FILE = 'live-session.json';
export const LIVE_SESSION_LOG_FILE = 'live-session.jsonl';
export const CHROME_LOG_FILE = 'chrome.log';
export const DEBUG_PORT_FILE = 'debug-port.json';

const CHALLENGE_SETTLE_MS = 3_000;
const CHALLENGE_CLEAR_STABILITY_MS = 2_000;
const CHALLENGE_POLL_MS = 500;

class ReauthenticationRequiredError extends Error {}

export type AuthSessionState =
	| 'missing'
	| 'launching'
	| 'awaiting_user'
	| 'access_verified'
	| 'attached'
	| 'batch_active'
	| 'expired'
	| 'closed';

export type LiveSessionDescriptor = {
	version: typeof DESCRIPTOR_VERSION;
	storeId: string;
	identityId: string;
	sessionId: string;
	endpointUrl: string;
	webSocketDebuggerUrl: string;
	port: number;
	pid: number;
	processStartedAt: string;
	profileDir: string;
	chromePath: string;
};

export type AuthSessionOpenOptions = {
	identity: ResolvedIdentity;
	targetUrl: string;
	launchIfMissing?: boolean;
	/** Keep Playwright detached until the caller explicitly attaches. */
	deferAttach?: boolean;
	/** Preserve a same-origin tab when probing an existing login session. */
	reuseExistingPage?: boolean;
	chromePath?: string;
	chromeArgs?: string[];
};

type DevToolsVersion = { Browser?: string; webSocketDebuggerUrl?: string };

type DevToolsTarget = {
	id?: string;
	title?: string;
	type?: string;
	url?: string;
};

export type KnownHumanGate = {
	kind: 'challenge' | 'login';
	title: string;
	url: string;
};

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

async function waitForProcessExit(
	pid: number,
	timeoutMs: number,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!processIsRunning(pid)) return true;
		await new Promise<void>((resolve) => setTimeout(resolve, 100));
	}
	return !processIsRunning(pid);
}

export function installedChromeCandidates(
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
	homeDirectory = os.homedir(),
): string[] {
	if (env.BROWSER_AUTH_CHROME_PATH) return [env.BROWSER_AUTH_CHROME_PATH];
	if (platform === 'darwin') {
		return [
			'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
			path.join(
				homeDirectory,
				'Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
			),
		];
	}
	if (platform === 'win32') {
		return [
			env['PROGRAMFILES'] ?? 'C:\\Program Files',
			env['PROGRAMFILES(X86)'],
			env['LOCALAPPDATA'],
		]
			.filter((root): root is string => Boolean(root))
			.map((root) =>
				path.win32.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
			);
	}
	return [
		'/usr/bin/google-chrome',
		'/usr/bin/google-chrome-stable',
		'/usr/bin/chromium',
		'/usr/bin/chromium-browser',
		'/run/current-system/sw/bin/google-chrome',
		'/run/current-system/sw/bin/chromium',
		'google-chrome',
	];
}

export function installedChromePath(): string {
	const candidates = installedChromeCandidates();
	return (
		candidates.find((candidate) => existsSync(candidate)) ?? candidates.at(-1)!
	);
}

function descriptorPath(authDir: string): string {
	return path.join(authDir, LIVE_SESSION_FILE);
}

function logPath(authDir: string): string {
	return path.join(authDir, LIVE_SESSION_LOG_FILE);
}

function chromeLogPath(authDir: string): string {
	return path.join(authDir, CHROME_LOG_FILE);
}

function debugPortPath(profileDir: string): string {
	return path.join(profileDir, DEBUG_PORT_FILE);
}

function isLoopbackEndpoint(value: string): boolean {
	try {
		const url = new URL(value);
		return (
			(url.protocol === 'http:' || url.protocol === 'ws:') &&
			(url.hostname === '127.0.0.1' || url.hostname === 'localhost')
		);
	} catch {
		return false;
	}
}

export function isLiveSessionDescriptor(
	value: unknown,
): value is LiveSessionDescriptor {
	if (typeof value !== 'object' || value === null) return false;
	const candidate = value as Record<string, unknown>;
	return (
		candidate.version === DESCRIPTOR_VERSION &&
		typeof candidate.storeId === 'string' &&
		candidate.storeId.length > 0 &&
		typeof candidate.identityId === 'string' &&
		candidate.identityId.length > 0 &&
		typeof candidate.sessionId === 'string' &&
		candidate.sessionId.length > 0 &&
		typeof candidate.endpointUrl === 'string' &&
		isLoopbackEndpoint(candidate.endpointUrl) &&
		typeof candidate.webSocketDebuggerUrl === 'string' &&
		isLoopbackEndpoint(candidate.webSocketDebuggerUrl) &&
		Number.isSafeInteger(candidate.port) &&
		Number(candidate.port) > 0 &&
		typeof candidate.pid === 'number' &&
		Number.isSafeInteger(candidate.pid) &&
		candidate.pid > 0 &&
		typeof candidate.processStartedAt === 'string' &&
		typeof candidate.profileDir === 'string' &&
		path.isAbsolute(candidate.profileDir) &&
		typeof candidate.chromePath === 'string' &&
		candidate.chromePath.length > 0
	);
}

async function writePrivateJson(
	filePath: string,
	value: unknown,
): Promise<void> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	const temporaryPath = `${filePath}.${process.pid}.tmp`;
	try {
		const handle = await fs.open(temporaryPath, 'w', 0o600);
		try {
			await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
		} finally {
			await handle.close();
		}
		await fs.rename(temporaryPath, filePath);
		await fs.chmod(filePath, 0o600);
	} catch (error) {
		await fs.rm(temporaryPath, { force: true });
		throw error;
	}
}

export async function selectLoopbackDebugPort(): Promise<number> {
	const server = net.createServer();
	server.unref();
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			server.off('error', reject);
			resolve();
		});
	});
	const address = server.address();
	await new Promise<void>((resolve, reject) => {
		server.close((error) => (error ? reject(error) : resolve()));
	});
	if (!address || typeof address === 'string' || address.port <= 0) {
		throw new Error('The operating system did not allocate a loopback port.');
	}
	return address.port;
}

async function writeDebugPortMarker(
	profileDir: string,
	port: number,
): Promise<void> {
	await writePrivateJson(debugPortPath(profileDir), {
		version: DEBUG_PORT_MARKER_VERSION,
		port,
	});
}

async function readDebugPortMarker(profileDir: string): Promise<number | null> {
	try {
		const value = JSON.parse(
			await fs.readFile(debugPortPath(profileDir), 'utf8'),
		) as Record<string, unknown>;
		if (
			value.version !== DEBUG_PORT_MARKER_VERSION ||
			!Number.isSafeInteger(value.port) ||
			Number(value.port) <= 0
		) {
			return null;
		}
		return Number(value.port);
	} catch {
		return null;
	}
}

async function fetchDevToolsVersion(
	endpointUrl: string,
): Promise<DevToolsVersion> {
	const response = await fetch(`${endpointUrl}/json/version`, {
		signal: AbortSignal.timeout(2_000),
	});
	if (!response.ok) {
		throw new Error(
			`Chrome DevTools health check returned HTTP ${response.status}.`,
		);
	}
	return (await response.json()) as DevToolsVersion;
}

async function fetchDevToolsTargets(
	endpointUrl: string,
): Promise<DevToolsTarget[]> {
	const response = await fetch(`${endpointUrl}/json/list`, {
		signal: AbortSignal.timeout(2_000),
	});
	if (!response.ok) {
		throw new Error(
			`Chrome DevTools target check returned HTTP ${response.status}.`,
		);
	}
	const value = (await response.json()) as unknown;
	if (!Array.isArray(value)) {
		throw new Error(
			'Chrome DevTools target check returned an invalid response.',
		);
	}
	return value as DevToolsTarget[];
}

async function openTargetWithoutPlaywright(
	endpointUrl: string,
	targetUrl: string,
	reuseExistingPage = false,
): Promise<void> {
	const targets = await fetchDevToolsTargets(endpointUrl);
	if (
		targets.some((target) => {
			if (target.type !== 'page') return false;
			if (target.url === targetUrl) return true;
			if (!reuseExistingPage || !target.url) return false;
			try {
				return new URL(target.url).origin === new URL(targetUrl).origin;
			} catch {
				return false;
			}
		})
	) {
		return;
	}
	const response = await fetch(
		`${endpointUrl}/json/new?${encodeURIComponent(targetUrl)}`,
		{ method: 'PUT', signal: AbortSignal.timeout(5_000) },
	);
	if (!response.ok) {
		throw new Error(
			`Chrome could not open the target URL (HTTP ${response.status}).`,
		);
	}
}

function knownHumanGateFromTargets(
	targets: { type?: string; title?: string; url?: string }[],
): KnownHumanGate | null {
	const challengeTitle =
		/^(?:just a moment|human verification|performing security verification|verify you are human|attention required|pardon our interruption|are you a human|access to this page has been denied)|captcha|turnstile|security check/i;
	const challengeUrl =
		/(?:challenges\.cloudflare\.com|captcha-delivery\.com|datadome|arkoselabs|hcaptcha|px-captcha|\/cdn-cgi\/challenge-platform\/|captcha|turnstile)/i;
	const loginTitle =
		/^(?:sign in|log in|login|two-step verification|2-step verification|verify it(?:'|’)s you|authentication required|enter your password|choose an account)\b/i;
	const loginUrl =
		/(?:accounts\.google\.com\/(?:v3\/)?signin|\/(?:login|log-in|signin|sign-in|logout|log-out|signout|sign-out|sso)(?:[/?#]|$))/i;

	for (const target of targets) {
		if (target.type && target.type !== 'page') continue;
		const title = target.title ?? '';
		const url = target.url ?? '';
		if (challengeTitle.test(title) || challengeUrl.test(url)) {
			return { kind: 'challenge', title, url };
		}
		if (loginTitle.test(title) || loginUrl.test(url)) {
			return { kind: 'login', title, url };
		}
	}
	return null;
}

/** Tab order is only a tie-breaker: CDP does not promise creation order. */
export function selectTargetCandidate<
	T extends { url?: string; title?: string; type?: string },
>(candidates: T[], targetUrl: string): T | undefined {
	const pages = candidates.filter(
		(candidate) => !candidate.type || candidate.type === 'page',
	);
	const sameOrigin = (candidate: T): boolean => {
		try {
			return new URL(candidate.url ?? '').origin === new URL(targetUrl).origin;
		} catch {
			return false;
		}
	};
	const relevant = pages.filter(
		(candidate) => candidate.url === targetUrl || sameOrigin(candidate),
	);
	const clear = relevant.filter(
		(candidate) => !knownHumanGateFromTargets([candidate]),
	);
	return (
		clear.findLast((candidate) => candidate.url === targetUrl) ??
		clear.at(-1) ??
		relevant.findLast((candidate) => candidate.url === targetUrl) ??
		relevant.at(-1) ??
		pages.filter((candidate) => candidate.url !== 'about:blank').at(-1) ??
		pages.at(-1)
	);
}

export async function descriptorIsHealthy(
	descriptor: LiveSessionDescriptor,
	identity: ResolvedIdentity,
): Promise<boolean> {
	if (
		descriptor.storeId !== identity.storeId ||
		descriptor.identityId !== identity.identityId ||
		path.resolve(descriptor.profileDir) !==
			path.resolve(identity.authDir, 'profile')
	) {
		return false;
	}
	if (!processIsRunning(descriptor.pid)) return false;

	try {
		const endpoint = new URL(descriptor.endpointUrl);
		if (Number(endpoint.port) !== descriptor.port) return false;
		const version = await fetchDevToolsVersion(descriptor.endpointUrl);
		return (
			typeof version.Browser === 'string' &&
			/Chrome|Chromium/i.test(version.Browser) &&
			version.webSocketDebuggerUrl === descriptor.webSocketDebuggerUrl
		);
	} catch {
		return false;
	}
}

export async function readHealthyLiveSession(
	identity: ResolvedIdentity,
): Promise<LiveSessionDescriptor | null> {
	const filePath = descriptorPath(identity.authDir);
	let parsed: unknown;
	try {
		parsed = JSON.parse(await fs.readFile(filePath, 'utf8')) as unknown;
	} catch {
		return null;
	}
	if (!isLiveSessionDescriptor(parsed)) return null;
	if (!(await descriptorIsHealthy(parsed, identity))) {
		return null;
	}
	return parsed;
}

async function appendSessionLog(
	authDir: string,
	state: AuthSessionState,
	event: string,
	details: Record<string, unknown> = {},
): Promise<void> {
	await fs.mkdir(authDir, { recursive: true });
	const filePath = logPath(authDir);
	const handle = await fs.open(filePath, 'a', 0o600);
	try {
		await handle.writeFile(
			`${JSON.stringify({ at: new Date().toISOString(), state, event, ...details })}\n`,
		);
	} finally {
		await handle.close();
	}
	await fs.chmod(filePath, 0o600);
}

async function waitForDevTools(
	identity: ResolvedIdentity,
	profileDir: string,
	chromePath: string,
	debugPort: number,
	child: ChildProcess,
	processStartedAt: string,
	spawnFailure: () => Error | null,
	launchLogPath: string,
): Promise<LiveSessionDescriptor> {
	const deadline = Date.now() + DEVTOOLS_START_TIMEOUT_MS;
	let lastError: unknown;

	while (Date.now() < deadline) {
		const launchError = spawnFailure();
		if (launchError) {
			throw new Error(
				`Failed to launch normal Chrome at ${JSON.stringify(chromePath)}: ${launchError.message}. ` +
					`Set BROWSER_AUTH_CHROME_PATH if Chrome is installed elsewhere. Log: ${launchLogPath}`,
			);
		}
		if (child.exitCode !== null || child.signalCode !== null) {
			throw new Error(
				`Normal Chrome exited during startup with ${
					child.signalCode ?
						`signal ${child.signalCode}`
					:	`code ${child.exitCode}`
				}. Log: ${launchLogPath}`,
			);
		}
		try {
			const endpointUrl = `http://127.0.0.1:${debugPort}`;
			const version = await fetchDevToolsVersion(endpointUrl);
			if (
				!version.webSocketDebuggerUrl ||
				!isLoopbackEndpoint(version.webSocketDebuggerUrl)
			) {
				throw new Error(
					'Chrome did not advertise a loopback browser WebSocket endpoint.',
				);
			}
			if (!child.pid)
				throw new Error('Normal Chrome started without a process id.');
			return {
				version: DESCRIPTOR_VERSION,
				storeId: identity.storeId,
				identityId: identity.identityId,
				sessionId: crypto.randomUUID(),
				endpointUrl,
				webSocketDebuggerUrl: version.webSocketDebuggerUrl,
				port: debugPort,
				pid: child.pid,
				processStartedAt,
				profileDir,
				chromePath,
			};
		} catch (error) {
			lastError = error;
		}
		await new Promise<void>((resolve) => setTimeout(resolve, DEVTOOLS_POLL_MS));
	}

	const detail =
		lastError instanceof Error ? ` Last check: ${lastError.message}` : '';
	throw new Error(
		`Normal Chrome did not expose a healthy DevTools endpoint.${detail} Log: ${launchLogPath}`,
	);
}

async function recoverDescriptorFromProfile(
	identity: ResolvedIdentity,
	chromePath: string,
): Promise<LiveSessionDescriptor | null> {
	const { authDir } = identity;
	const profileDir = path.join(authDir, 'profile');
	const owner = await profileOwnerPid(profileDir);
	if (owner === null || !processIsRunning(owner)) return null;

	try {
		const recoveredPort = await readDebugPortMarker(profileDir);
		if (recoveredPort === null) return null;
		const endpointUrl = `http://127.0.0.1:${recoveredPort}`;
		const port = Number(new URL(endpointUrl).port);
		if (!Number.isSafeInteger(port) || port <= 0) return null;
		const version = await fetchDevToolsVersion(endpointUrl);
		if (
			!version.webSocketDebuggerUrl ||
			!isLoopbackEndpoint(version.webSocketDebuggerUrl)
		) {
			return null;
		}
		const descriptor: LiveSessionDescriptor = {
			version: DESCRIPTOR_VERSION,
			storeId: identity.storeId,
			identityId: identity.identityId,
			sessionId: crypto.randomUUID(),
			endpointUrl,
			webSocketDebuggerUrl: version.webSocketDebuggerUrl,
			port,
			pid: owner,
			processStartedAt: new Date().toISOString(),
			profileDir,
			chromePath,
		};
		if (!(await descriptorIsHealthy(descriptor, identity))) return null;
		await writePrivateJson(descriptorPath(authDir), descriptor);
		return descriptor;
	} catch {
		return null;
	}
}

async function terminateDescriptor(
	descriptor: LiveSessionDescriptor,
	identity: ResolvedIdentity,
): Promise<void> {
	if (!(await descriptorIsHealthy(descriptor, identity))) return;
	try {
		process.kill(descriptor.pid, 'SIGTERM');
	} catch {
		return;
	}
	if (!(await waitForProcessExit(descriptor.pid, 5_000))) {
		if (await descriptorIsHealthy(descriptor, identity)) {
			try {
				process.kill(descriptor.pid, 'SIGKILL');
			} catch {
				return;
			}
			await waitForProcessExit(descriptor.pid, 2_000);
		}
	}
}

export class AuthSession {
	readonly identity: ResolvedIdentity;
	readonly authDir: string;
	readonly profileDir: string;
	readonly targetUrl: string;
	readonly launchedByThisProcess: boolean;
	state: AuthSessionState;

	private descriptor: LiveSessionDescriptor;
	private browser: Browser | undefined;
	private context: BrowserContext | undefined;
	private activePage: Page | undefined;
	private child: ChildProcess | undefined;

	private constructor(
		options: AuthSessionOpenOptions,
		descriptor: LiveSessionDescriptor,
		launchedByThisProcess: boolean,
		state: AuthSessionState,
		child?: ChildProcess,
	) {
		this.identity = options.identity;
		this.authDir = options.identity.authDir;
		this.profileDir = path.join(options.identity.authDir, 'profile');
		this.targetUrl = options.targetUrl;
		this.descriptor = descriptor;
		this.launchedByThisProcess = launchedByThisProcess;
		this.state = state;
		this.child = child;
	}

	static async open(
		options: AuthSessionOpenOptions,
	): Promise<AuthSession | null> {
		const resolvedOptions = {
			...options,
			identity: {
				...options.identity,
				authDir: path.resolve(options.identity.authDir),
				store: path.resolve(options.identity.store),
			},
		};
		const authDir = resolvedOptions.identity.authDir;
		const profileDir = path.join(authDir, 'profile');
		const chromePath = options.chromePath ?? installedChromePath();
		await fs.mkdir(profileDir, { recursive: true });

		let descriptor = await readHealthyLiveSession(resolvedOptions.identity);
		if (!descriptor) {
			descriptor = await recoverDescriptorFromProfile(
				resolvedOptions.identity,
				chromePath,
			);
		}
		if (descriptor) {
			await openTargetWithoutPlaywright(
				descriptor.endpointUrl,
				resolvedOptions.targetUrl,
				options.reuseExistingPage,
			);
			const session = new AuthSession(
				resolvedOptions,
				descriptor,
				false,
				options.deferAttach ? 'awaiting_user' : 'attached',
			);
			if (!options.deferAttach) {
				try {
					await session.attach(false);
				} catch (error) {
					await session.disconnect().catch(() => undefined);
					throw error;
				}
			}
			try {
				await appendSessionLog(authDir, session.state, 'endpoint_reused', {
					sessionId: descriptor.sessionId,
					pid: descriptor.pid,
					playwrightAttached: !options.deferAttach,
				});
			} catch (error) {
				await session.disconnect().catch(() => undefined);
				throw error;
			}
			return session;
		}

		await fs.rm(descriptorPath(authDir), { force: true });
		if (options.launchIfMissing === false) {
			await appendSessionLog(authDir, 'missing', 'endpoint_missing');
			return null;
		}

		await appendSessionLog(authDir, 'launching', 'chrome_launching', {
			profileDir,
			chromePath,
		});
		await removeStaleSingletonFiles(profileDir);
		await fs.rm(debugPortPath(profileDir), { force: true });
		const debugPort = await selectLoopbackDebugPort();
		await writeDebugPortMarker(profileDir, debugPort);
		const processStartedAt = new Date().toISOString();
		const launchLogPath = chromeLogPath(authDir);
		const launchLog = await fs.open(launchLogPath, 'a', 0o600);
		try {
			await launchLog.writeFile(
				`\n[${processStartedAt}] launching ${chromePath}\n`,
			);
		} catch (error) {
			await launchLog.close();
			await fs.rm(debugPortPath(profileDir), { force: true });
			throw error;
		}
		let child: ChildProcess;
		let launchFailure: Error | null = null;
		let initialLaunchResult: Promise<Error | null>;
		try {
			if (
				options.chromeArgs?.some((argument) =>
					argument.startsWith('--remote-debugging-'),
				)
			) {
				throw new Error(
					'chromeArgs must not override browser-auth remote debugging settings.',
				);
			}
			child = spawn(
				chromePath,
				[
					`--user-data-dir=${profileDir}`,
					'--remote-debugging-address=127.0.0.1',
					`--remote-debugging-port=${debugPort}`,
					'--no-first-run',
					'--no-default-browser-check',
					...(options.chromeArgs ?? []),
					resolvedOptions.targetUrl,
				],
				{ detached: true, stdio: ['ignore', launchLog.fd, launchLog.fd] },
			);
			initialLaunchResult = new Promise<Error | null>((resolve) => {
				child.once('spawn', () => resolve(null));
				child.on('error', (error) => {
					launchFailure = error;
					resolve(error);
				});
			});
		} catch (error) {
			await launchLog.close();
			await fs.rm(debugPortPath(profileDir), { force: true });
			throw error;
		}
		try {
			await launchLog.close();
			await fs.chmod(launchLogPath, 0o600);
			const initialLaunchFailure = await initialLaunchResult;
			if (initialLaunchFailure) {
				throw new Error(
					`Failed to launch normal Chrome at ${JSON.stringify(chromePath)}: ${initialLaunchFailure.message}. ` +
						`Set BROWSER_AUTH_CHROME_PATH if Chrome is installed elsewhere. Log: ${launchLogPath}`,
				);
			}
			descriptor = await waitForDevTools(
				resolvedOptions.identity,
				profileDir,
				chromePath,
				debugPort,
				child,
				processStartedAt,
				() => launchFailure,
				launchLogPath,
			);
			await writePrivateJson(descriptorPath(authDir), descriptor);
			child.unref();
			const session = new AuthSession(
				resolvedOptions,
				descriptor,
				true,
				'awaiting_user',
				child,
			);
			if (!options.deferAttach) {
				await session.attach(false);
			}
			await appendSessionLog(authDir, 'awaiting_user', 'chrome_ready', {
				sessionId: descriptor.sessionId,
				pid: descriptor.pid,
				port: descriptor.port,
				targetUrl: resolvedOptions.targetUrl,
				playwrightAttached: !options.deferAttach,
			});
			return session;
		} catch (error) {
			if (descriptor) {
				await terminateDescriptor(descriptor, resolvedOptions.identity);
			}
			if (child.pid && processIsRunning(child.pid)) {
				child.kill('SIGTERM');
				await waitForProcessExit(child.pid, 5_000);
			}
			await fs.rm(descriptorPath(authDir), { force: true });
			await fs.rm(debugPortPath(profileDir), { force: true });
			throw error;
		}
	}

	isAttached(): boolean {
		return Boolean(
			this.browser &&
			this.context &&
			this.activePage &&
			!this.activePage.isClosed(),
		);
	}

	async attach(navigate = true): Promise<void> {
		if (this.isAttached()) return;
		this.browser = await chromium.connectOverCDP(this.descriptor.endpointUrl, {
			isLocal: true,
		});
		this.context = this.browser.contexts()[0];
		if (!this.context) {
			await this.browser.close().catch(() => undefined);
			this.browser = undefined;
			throw new Error(
				'Normal Chrome connected but exposed no default browser context.',
			);
		}
		const candidates = await Promise.all(
			this.context
				.pages()
				.filter((page) => !page.isClosed())
				.map(async (page) => ({
					page,
					url: page.url(),
					title: await page.title().catch(() => ''),
				})),
		);
		this.activePage =
			selectTargetCandidate(candidates, this.targetUrl)?.page ??
			(await this.context.newPage());
		if (navigate) {
			await this.activePage.goto(this.targetUrl, {
				waitUntil: 'domcontentloaded',
			});
		} else {
			await this.activePage
				.waitForLoadState('domcontentloaded')
				.catch(() => undefined);
		}
		this.state = this.state === 'awaiting_user' ? 'awaiting_user' : 'attached';
		await appendSessionLog(this.authDir, this.state, 'playwright_attached', {
			sessionId: this.descriptor.sessionId,
			targetUrl: this.activePage.url(),
		});
	}

	/**
	 * Keeps Playwright completely detached while a known challenge target is present. The absence
	 * of a challenge only gates attachment; it is never treated as proof of authenticated access.
	 */
	async waitUntilSafeToAttach(options: {
		failOnHumanGate?: boolean;
		timeoutMs: number;
		onHumanGateDetected?: (gate: KnownHumanGate) => void;
		onHumanGateCleared?: (gate: KnownHumanGate) => void;
	}): Promise<boolean> {
		if (this.isAttached()) return false;

		const startedAt = Date.now();
		const deadline = startedAt + options.timeoutMs;
		let detectedGate: KnownHumanGate | null = null;
		let clearSince: number | null = null;
		let lastError: unknown;

		while (Date.now() < deadline) {
			if (!processIsRunning(this.descriptor.pid)) {
				throw new Error('Chrome closed before Playwright could safely attach.');
			}
			try {
				const candidate = selectTargetCandidate(
					await fetchDevToolsTargets(this.descriptor.endpointUrl),
					this.targetUrl,
				);
				const gate = knownHumanGateFromTargets(candidate ? [candidate] : []);
				if (gate) {
					if (options.failOnHumanGate) {
						throw new ReauthenticationRequiredError(
							`Re-authentication required: a ${gate.kind} page is visible at ${gate.url}. Complete it in the dedicated Chrome window, then retry.`,
						);
					}
					clearSince = null;
					if (!detectedGate || detectedGate.kind !== gate.kind) {
						detectedGate = gate;
						options.onHumanGateDetected?.(gate);
						await appendSessionLog(
							this.authDir,
							'awaiting_user',
							`${gate.kind}_detected`,
							{
								sessionId: this.descriptor.sessionId,
								title: gate.title,
								url: gate.url,
							},
						);
					}
				} else if (detectedGate) {
					clearSince ??= Date.now();
					if (Date.now() - clearSince >= CHALLENGE_CLEAR_STABILITY_MS) {
						options.onHumanGateCleared?.(detectedGate);
						await appendSessionLog(
							this.authDir,
							'awaiting_user',
							`${detectedGate.kind}_cleared`,
							{ sessionId: this.descriptor.sessionId },
						);
						return true;
					}
				} else if (Date.now() - startedAt >= CHALLENGE_SETTLE_MS) {
					return false;
				}
			} catch (error) {
				if (error instanceof ReauthenticationRequiredError) throw error;
				clearSince = null;
				lastError = error;
			}
			await new Promise<void>((resolve) =>
				setTimeout(resolve, CHALLENGE_POLL_MS),
			);
		}

		const detail =
			lastError instanceof Error ? ` Last check: ${lastError.message}` : '';
		throw new Error(
			`Timed out while a known challenge or login target remained visible.${detail}`,
		);
	}

	page(): Page {
		if (!this.activePage || this.activePage.isClosed()) {
			throw new Error('AuthSession has no usable page.');
		}
		return this.activePage;
	}

	async compactToActivePage(): Promise<number> {
		const activePage = this.page();
		const extraPages = this.browserContext()
			.pages()
			.filter((page) => page !== activePage && !page.isClosed());
		const results = await Promise.allSettled(
			extraPages.map((page) => page.close()),
		);
		const failures = results
			.filter((result) => result.status === 'rejected')
			.map((result) => result.reason);
		await appendSessionLog(this.authDir, this.state, 'tabs_compacted', {
			sessionId: this.descriptor.sessionId,
			closedCount: extraPages.length - failures.length,
			remainingCount: this.browserContext().pages().length,
		});
		if (failures.length > 0) {
			throw new AggregateError(
				failures,
				'Authenticated browser tab cleanup was incomplete.',
			);
		}
		return extraPages.length;
	}

	browserContext(): BrowserContext {
		if (!this.context) throw new Error('AuthSession is not attached.');
		return this.context;
	}

	async markAccessVerified(
		verification: 'detector' | 'human-assisted' = 'detector',
	): Promise<void> {
		this.state = 'access_verified';
		await appendSessionLog(this.authDir, this.state, 'access_verified', {
			sessionId: this.descriptor.sessionId,
			targetUrl: this.page().url(),
			verification,
		});
	}

	async persistVerifiedState(): Promise<void> {
		if (this.state !== 'access_verified' && this.state !== 'batch_active') {
			throw new Error(
				'Refusing to persist browser state before access verification.',
			);
		}
		const statePath = path.join(this.authDir, 'storage-state.json');
		await writeAuthState(
			statePath,
			await this.browserContext().storageState({ indexedDB: true }),
		);
		this.state = 'attached';
		await appendSessionLog(this.authDir, this.state, 'storage_state_saved', {
			sessionId: this.descriptor.sessionId,
			statePath,
		});
	}

	async beginBatch(): Promise<void> {
		if (this.state !== 'attached' && this.state !== 'access_verified') {
			throw new Error(
				`Cannot start an authenticated batch from state ${this.state}.`,
			);
		}
		this.state = 'batch_active';
		await appendSessionLog(this.authDir, this.state, 'batch_started', {
			sessionId: this.descriptor.sessionId,
		});
	}

	async markExpired(reason: string): Promise<void> {
		this.state = 'expired';
		await appendSessionLog(this.authDir, this.state, 'access_expired', {
			sessionId: this.descriptor.sessionId,
			reason,
			targetUrl: this.activePage?.url(),
		});
	}

	async disconnect(): Promise<void> {
		if (this.browser) {
			// For a browser obtained through connectOverCDP, public browser.close() closes the
			// Playwright CDP transport. Chrome is external and remains alive; an integration test
			// protects this exact contract for the pinned Playwright version.
			await this.browser.close().catch(() => undefined);
		}
		this.browser = undefined;
		this.context = undefined;
		this.activePage = undefined;
		this.child?.unref();
		await appendSessionLog(this.authDir, this.state, 'playwright_detached', {
			sessionId: this.descriptor.sessionId,
			chromeStillRunning: processIsRunning(this.descriptor.pid),
		});
	}

	async close(): Promise<void> {
		const errors: unknown[] = [];
		try {
			await this.disconnect();
		} catch (error) {
			errors.push(error);
		}
		try {
			await terminateDescriptor(this.descriptor, this.identity);
			await fs.rm(descriptorPath(this.authDir), { force: true });
			await fs.rm(debugPortPath(this.profileDir), { force: true });
			this.state = 'closed';
			await appendSessionLog(this.authDir, this.state, 'chrome_closed', {
				sessionId: this.descriptor.sessionId,
				pid: this.descriptor.pid,
			});
		} catch (error) {
			errors.push(error);
		}
		if (errors.length > 0) {
			throw new AggregateError(
				errors,
				'Chrome session cleanup was incomplete.',
			);
		}
	}
}

export type LiveSessionStatus = {
	authDir: string;
	live: 'healthy' | 'stale' | 'missing';
	pid?: number;
	processStartedAt?: string;
	profileDir: string;
	storageStatePresent: boolean;
	lastEvent?: { at?: string; event?: string; state?: string };
};

async function fileExists(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}

async function readLastSessionEvent(
	authDir: string,
): Promise<LiveSessionStatus['lastEvent']> {
	try {
		const lines = (await fs.readFile(logPath(authDir), 'utf8'))
			.trim()
			.split(/\r?\n/);
		const value = JSON.parse(lines.at(-1) ?? '{}') as Record<string, unknown>;
		return {
			...(typeof value.at === 'string' ? { at: value.at } : {}),
			...(typeof value.event === 'string' ? { event: value.event } : {}),
			...(typeof value.state === 'string' ? { state: value.state } : {}),
		};
	} catch {
		return undefined;
	}
}

export async function getLiveSessionStatus(
	identity: ResolvedIdentity,
): Promise<LiveSessionStatus> {
	const resolvedAuthDir = path.resolve(identity.authDir);
	const profileDir = path.join(resolvedAuthDir, 'profile');
	const [descriptorPresent, storageStatePresent, lastEvent] = await Promise.all(
		[
			fileExists(descriptorPath(resolvedAuthDir)),
			fileExists(path.join(resolvedAuthDir, 'storage-state.json')),
			readLastSessionEvent(resolvedAuthDir),
		],
	);
	let descriptor = await readHealthyLiveSession(identity);
	if (!descriptor) {
		descriptor = await recoverDescriptorFromProfile(
			identity,
			installedChromePath(),
		);
	}

	return {
		authDir: resolvedAuthDir,
		live:
			descriptor ? 'healthy'
			: descriptorPresent ? 'stale'
			: 'missing',
		...(descriptor ?
			{ pid: descriptor.pid, processStartedAt: descriptor.processStartedAt }
		:	{}),
		profileDir,
		storageStatePresent,
		...(lastEvent ? { lastEvent } : {}),
	};
}

export async function stopLiveSession(
	identity: ResolvedIdentity,
): Promise<boolean> {
	const resolvedAuthDir = path.resolve(identity.authDir);
	let descriptor = await readHealthyLiveSession(identity);
	if (!descriptor) {
		descriptor = await recoverDescriptorFromProfile(
			identity,
			installedChromePath(),
		);
	}

	if (!descriptor) {
		await fs.rm(descriptorPath(resolvedAuthDir), { force: true });
		await fs.rm(debugPortPath(path.join(resolvedAuthDir, 'profile')), {
			force: true,
		});
		await appendSessionLog(
			resolvedAuthDir,
			'missing',
			'stale_descriptor_removed',
		);
		return false;
	}

	await terminateDescriptor(descriptor, identity);
	if (await descriptorIsHealthy(descriptor, identity)) {
		throw new Error(`Chrome PID ${descriptor.pid} did not stop.`);
	}
	await fs.rm(descriptorPath(resolvedAuthDir), { force: true });
	await fs.rm(debugPortPath(path.join(resolvedAuthDir, 'profile')), {
		force: true,
	});
	await appendSessionLog(resolvedAuthDir, 'closed', 'chrome_closed', {
		sessionId: descriptor.sessionId,
		pid: descriptor.pid,
		source: 'auth_stop',
	});
	return true;
}
