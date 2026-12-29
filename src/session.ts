import fs from 'node:fs/promises';
import path from 'node:path';

import { chromium, type BrowserContext, type Page } from 'playwright';

import { writeAuthState } from './auth-state.js';
import { refreshAuth } from './interactive.js';
import { AuthSession } from './live-session.js';
import { withAuthLock } from './lock.js';
import {
	assertNoTerminalPageFailure,
	TerminalPageError,
} from './page-failure.js';
import type { ResolvedIdentity } from './store.js';
import { assertSpecificReadySelector } from './ready-control.js';

export type SessionProbe = (page: Page) => Promise<boolean>;

export type AuthenticatedSessionOptions = {
	/** Store-scoped browser identity used for locking, live Chrome, and saved state. */
	identity: ResolvedIdentity;
	/** Page to load and run the probe against. */
	url: string;
	/** Positive-only check: does this page show signed-in-only content? No side effects.
	 * Omit only when readyButton or readySelector identifies the same protected control. */
	probe?: SessionProbe;
	/** Exact signed-in-only button name, passed through to the interactive fallback. */
	readyButton?: string;
	/** Stable selector for protected content, passed through to the interactive fallback. */
	readySelector?: string;
	/** Never open interactive authentication after replay fails. */
	replayOnly?: boolean;
	/** Override the remembered replay order for this site. */
	replayStrategy?: 'auto' | 'state-first' | 'live-first' | 'live-only';
};

type AuthenticatedSession = {
	context: BrowserContext;
	page: Page;
	close: () => Promise<void>;
};

type ReplayPolicy = {
	version: 1;
	preferred: 'state-first' | 'live-first';
	updatedAt: string;
	reason: string;
};

const REPLAY_POLICY_FILE = 'replay-policy.json';
const PROBE_TIMEOUT_MS = 8_000;
const PROBE_POLL_MS = 250;

async function readReplayPolicy(authDir: string): Promise<ReplayPolicy | null> {
	try {
		const value = JSON.parse(
			await fs.readFile(path.join(authDir, REPLAY_POLICY_FILE), 'utf8'),
		) as Partial<ReplayPolicy>;
		if (
			value.version === 1 &&
			(value.preferred === 'state-first' || value.preferred === 'live-first') &&
			typeof value.updatedAt === 'string' &&
			typeof value.reason === 'string'
		) {
			return value as ReplayPolicy;
		}
	} catch {
		// Missing or corrupt policy falls back to state-first and is repaired after success.
	}
	return null;
}

async function writeReplayPolicy(
	authDir: string,
	preferred: ReplayPolicy['preferred'],
	reason: string,
): Promise<void> {
	await fs.mkdir(authDir, { recursive: true });
	const policyPath = path.join(authDir, REPLAY_POLICY_FILE);
	const temporaryPath = `${policyPath}.${process.pid}.tmp`;
	try {
		const handle = await fs.open(temporaryPath, 'w', 0o600);
		try {
			await handle.writeFile(
				`${JSON.stringify(
					{
						version: 1,
						preferred,
						updatedAt: new Date().toISOString(),
						reason,
					},
					null,
					2,
				)}\n`,
			);
		} finally {
			await handle.close();
		}
		await fs.rename(temporaryPath, policyPath);
		await fs.chmod(policyPath, 0o600);
	} catch (error) {
		await fs.rm(temporaryPath, { force: true });
		throw error;
	}
}

function probeFromReadyControl(
	options: AuthenticatedSessionOptions,
): SessionProbe {
	assertSpecificReadySelector(options.readySelector);
	if (options.readyButton || options.readySelector) {
		return async (page) => {
			const deadline = Date.now() + PROBE_TIMEOUT_MS;
			while (Date.now() < deadline && !page.isClosed()) {
				try {
					await assertNoTerminalPageFailure(page);
					const locators = [
						...(options.readyButton ?
							[
								page.getByRole('button', {
									name: options.readyButton,
									exact: true,
								}),
							]
						:	[]),
						...(options.readySelector ?
							[page.locator(options.readySelector)]
						:	[]),
					];
					const visibleCounts = await Promise.all(
						locators.map((locator) =>
							locator.filter({ visible: true }).count(),
						),
					);
					if (visibleCounts.some((count) => count > 0)) return true;
				} catch (error) {
					if (error instanceof TerminalPageError) throw error;
					// Transient navigation and frame replacement are ordinary probe misses.
				}
				await new Promise<void>((resolve) =>
					setTimeout(resolve, PROBE_POLL_MS),
				);
			}
			return false;
		};
	}
	throw new Error(
		'withAuthenticatedSession requires probe, readyButton, or readySelector.',
	);
}

async function attempt(
	statePath: string,
	options: AuthenticatedSessionOptions,
): Promise<AuthenticatedSession | null> {
	try {
		await fs.access(statePath);
	} catch {
		return null;
	}

	const browser = await chromium.launch({ channel: 'chrome', headless: true });
	let candidate: { context: BrowserContext; page: Page } | null = null;
	try {
		const context = await browser.newContext({ storageState: statePath });
		const page = await context.newPage();
		const response = await page.goto(options.url, {
			waitUntil: 'domcontentloaded',
		});
		await assertNoTerminalPageFailure(page, response?.status());

		const probe = options.probe ?? probeFromReadyControl(options);
		if (await probe(page)) candidate = { context, page };
	} catch (error) {
		if (error instanceof TerminalPageError) throw error;
		// Any navigation, state-loading, or probe failure is an ordinary replay miss.
	}
	if (candidate) {
		const { context, page } = candidate;
		try {
			// Save before the caller does anything else. Some sites (Cronometer confirmed) rotate the
			// session cookie on every replay, so the *read* itself can invalidate statePath for the next
			// reader — the only way to never lose a session is to persist the replacement immediately,
			// before running any caller code that might throw.
			await writeAuthState(
				statePath,
				await context.storageState({ indexedDB: true }),
			);
			return { context, page, close: () => browser.close() };
		} catch (error) {
			await browser.close().catch(() => undefined);
			throw new Error(
				'Saved-state replay passed its access probe, but refreshed state could not be persisted.',
				{ cause: error },
			);
		}
	}
	await browser.close();
	return null;
}

/** Reuses the normal Chrome process when serialized state cannot replay a device-bound session. */
async function attemptLiveSession(
	options: AuthenticatedSessionOptions,
): Promise<AuthenticatedSession | null> {
	const session = await AuthSession.open({
		identity: options.identity,
		targetUrl: options.url,
		launchIfMissing: false,
		reuseExistingPage: true,
	});
	if (!session) return null;
	let verified = false;
	let keepOpen = false;
	try {
		const page = session.page();
		const probe = options.probe ?? probeFromReadyControl(options);
		verified = await probe(page);
		if (verified) await session.markAccessVerified('detector');
		if (verified) {
			try {
				await session.persistVerifiedState();
			} catch (error) {
				await session.markExpired(
					'Live access passed its probe, but refreshed state could not be persisted.',
				);
				throw new Error(
					'Live access passed its probe, but refreshed state could not be persisted.',
					{ cause: error },
				);
			}
			await session.compactToActivePage();
			await session.beginBatch();
			keepOpen = true;
			return {
				context: session.browserContext(),
				page,
				close: async () => {
					try {
						await session.compactToActivePage();
					} finally {
						await session.disconnect();
					}
				},
			};
		}
		await session.markExpired(
			'The live normal-Chrome session failed its positive access probe.',
		);
	} catch (error) {
		if (verified || error instanceof TerminalPageError) throw error;
		await session.markExpired(
			error instanceof Error ? error.message : String(error),
		);
	} finally {
		if (!keepOpen) await session.disconnect().catch(() => undefined);
	}
	return null;
}

/**
 * Runs `fn` with an authenticated Playwright page, and guarantees the saved storage state is
 * refreshed immediately after every successful probe — never left stale for the next caller.
 *
 * This is the only sanctioned way to touch a saved session. Do not hand-roll
 * `browser.newContext({ storageState })` elsewhere: a read without an immediate re-save can
 * silently burn a rotating session cookie for every other consumer of that file, including
 * yourself on the next run.
 *
 * Falls back to a real, human-visible browser-auth refresh if no saved state exists or it
 * fails the probe, then retries once.
 */
export async function withAuthenticatedSession<T>(
	options: AuthenticatedSessionOptions,
	fn: (page: Page, context: BrowserContext) => Promise<T>,
): Promise<T> {
	return withAuthLock(options.identity.authDir, async () => {
		const statePath = path.join(options.identity.authDir, 'storage-state.json');
		const configuredStrategy = options.replayStrategy ?? 'auto';
		const remembered =
			configuredStrategy === 'auto' ?
				await readReplayPolicy(options.identity.authDir)
			:	null;
		const strategy =
			configuredStrategy === 'auto' ?
				(remembered?.preferred ?? 'state-first')
			:	configuredStrategy;

		let stateAttemptFailed = false;
		let session: AuthenticatedSession | null;
		let source: 'state' | 'live' | null = null;

		const tryState = async (): Promise<AuthenticatedSession | null> => {
			if (strategy === 'live-only') return null;
			const candidate = await attempt(statePath, options);
			if (candidate) {
				source = 'state';
			} else {
				try {
					await fs.access(statePath);
					stateAttemptFailed = true;
				} catch {
					// No saved state exists yet.
				}
			}
			return candidate;
		};
		const tryLive = async (): Promise<AuthenticatedSession | null> => {
			const candidate = await attemptLiveSession(options);
			if (candidate) source = 'live';
			return candidate;
		};

		if (strategy === 'live-first' || strategy === 'live-only') {
			session = await tryLive();
			if (!session) session = await tryState();
		} else {
			session = await tryState();
			if (!session) session = await tryLive();
		}

		if (!session && options.replayOnly) {
			throw new Error('No verified browser session. Run browser-auth ensure before retrying.');
		}
		if (!session) {
			await refreshAuth(
				options.identity,
				options.url,
				options.readyButton,
				options.readySelector,
			);
			session = await tryLive();
		}
		if (!session && strategy !== 'live-only') {
			session = await tryState();
		}
		if (!session) {
			throw new Error(
				'Authentication appeared to succeed, but neither the live normal-Chrome session nor saved-state replay passed the positive access probe.',
			);
		}

		try {
			if (configuredStrategy === 'auto') {
				if (source === 'state') {
					await writeReplayPolicy(
						options.identity.authDir,
						'state-first',
						'Saved-state replay passed the positive access probe.',
					);
				} else if (source === 'live' && stateAttemptFailed) {
					await writeReplayPolicy(
						options.identity.authDir,
						'live-first',
						'Saved-state replay failed while the live profile passed the positive access probe.',
					);
				}
			}
		} catch (error) {
			await session.close().catch(() => undefined);
			throw error;
		}

		const { context, page, close } = session;
		let result!: T;
		let callbackFailed = false;
		let callbackError: unknown;
		try {
			result = await fn(page, context);
		} catch (error) {
			callbackFailed = true;
			callbackError = error;
		}

		let persistenceError: unknown;
		try {
			const state = await context.storageState({ indexedDB: true });
			await writeAuthState(statePath, state);
		} catch (error) {
			persistenceError = error;
		}
		let closeError: unknown;
		try {
			await close();
		} catch (error) {
			closeError = error;
		}

		if (callbackFailed) throw callbackError;
		if (persistenceError) {
			throw new Error(
				'Authenticated work completed, but the refreshed browser state could not be persisted.',
				{ cause: persistenceError },
			);
		}
		if (closeError) throw closeError;
		return result;
	});
}
