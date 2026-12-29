import fs from 'node:fs/promises';
import path from 'node:path';

import { chromium, type BrowserContext, type Page } from 'playwright';

import { refreshAuth } from './interactive.js';
import {
	AuthSession,
	getLiveSessionStatus,
	readHealthyLiveSession,
	stopLiveSession,
	type LiveSessionStatus,
} from './live-session.js';
import { withAuthLock } from './lock.js';
import {
	ensureIdentity,
	readIdentity,
	renameIdentity,
	resolveIdentityDirectory,
	resolveStorePath,
	type ResolvedIdentity,
} from './store.js';
import { withAuthenticatedSession, type SessionProbe } from './session.js';
import { assertSpecificReadySelector } from './ready-control.js';

export { isBroadReadySelector } from './ready-control.js';

export type ReplayStrategy =
	| 'auto'
	| 'state-first'
	| 'live-first'
	| 'live-only';

export type ReadyOptions = { readyButton?: string; readySelector?: string };

export type PageOptions = ReadyOptions & {
	key: string;
	url: string;
	probe?: SessionProbe;
	replay?: ReplayStrategy;
	/** Fail a replay miss without prompting for interactive authentication. */
	replayOnly?: boolean;
};

export type BrowserAuthStatus = LiveSessionStatus & {
	store: string;
	key: string;
};

function requireReadyControl(options: ReadyOptions): void {
	if (!options.readyButton && !options.readySelector) {
		throw new Error('Pass readyButton, readySelector, or both.');
	}
	assertSpecificReadySelector(options.readySelector);
}

export class BrowserAuth {
	readonly store: string;

	constructor(options: { store?: string } = {}) {
		this.store = resolveStorePath(options.store);
	}

	path(key: string): string {
		return resolveIdentityDirectory(key, this.store);
	}

	identity(key: string): Promise<ResolvedIdentity> {
		return ensureIdentity(key, this.store);
	}

	async ensure(options: PageOptions): Promise<void> {
		// Unlike withPage/bridge, ensure has a human-confirmation fallback
		// (refreshAuth -> waitForTerminalConfirmation) when neither ready
		// control is given, so it does not require one.
		if (options.replayOnly) throw new Error('ensure requires interactive authentication.');
		assertSpecificReadySelector(options.readySelector);
		const identity = await this.identity(options.key);
		await withAuthLock(identity.authDir, () =>
			refreshAuth(
				identity,
				options.url,
				options.readyButton,
				options.readySelector,
			),
		);
	}

	async withPage<T>(
		options: PageOptions,
		work: (page: Page, context: BrowserContext) => Promise<T>,
	): Promise<T> {
		requireReadyControl(options);
		const identity = await this.identity(options.key);
		return withAuthenticatedSession(
			{
				identity,
				url: options.url,
				...(options.probe ? { probe: options.probe } : {}),
				...(options.readyButton ? { readyButton: options.readyButton } : {}),
				...(options.readySelector ?
					{ readySelector: options.readySelector }
				:	{}),
				...(options.replayOnly ? { replayOnly: true } : {}),
				...(options.replay ? { replayStrategy: options.replay } : {}),
			},
			work,
		);
	}

	async status(key: string): Promise<BrowserAuthStatus> {
		const identity = await readIdentity(key, this.store);
		if (!identity) {
			const authDir = this.path(key);
			return {
				store: this.store,
				key: key.trim(),
				authDir,
				live: 'missing',
				profileDir: path.join(authDir, 'profile'),
				storageStatePresent: false,
			};
		}
		return {
			store: this.store,
			key: identity.key,
			...(await getLiveSessionStatus(identity)),
		};
	}

	async stop(key: string): Promise<boolean> {
		const identity = await readIdentity(key, this.store);
		if (!identity) return false;
		return withAuthLock(identity.authDir, () => stopLiveSession(identity));
	}

	/**
	 * Read-only look at whatever a healthy live Chrome is currently showing.
	 *
	 * Makes no authentication claim and never touches storage-state,
	 * replay-policy, or the live-session descriptor — purely observational,
	 * so it never needs a ready button/selector. Use this to see real
	 * protected content before choosing a selector for `ensure`/`withPage`,
	 * instead of guessing one blind.
	 *
	 * Without `options.url`, reads the session's existing active page as-is
	 * (no navigation, so it never disrupts a human mid-flow). With
	 * `options.url`, reuses the exact matching tab if the live Chrome
	 * already has one open, and opens a new tab for it otherwise (see
	 * `AuthSession.open`).
	 */
	async snapshot(
		key: string,
		options: { url?: string } = {},
	): Promise<{ url: string; title: string; screenshot: Buffer }> {
		const identity = await this.identity(key);
		const noLiveChrome = new Error(
			`No live Chrome for ${JSON.stringify(key)}. Run "browser-auth ensure" first.`,
		);

		if (options.url) {
			const session = await AuthSession.open({
				identity,
				targetUrl: options.url,
				launchIfMissing: false,
				deferAttach: false,
			});
			if (!session) throw noLiveChrome;
			try {
				const page = session.page();
				return {
					url: page.url(),
					title: await page.title(),
					screenshot: await page.screenshot(),
				};
			} finally {
				await session.disconnect();
			}
		}

		const descriptor = await readHealthyLiveSession(identity);
		if (!descriptor) throw noLiveChrome;
		const browser = await chromium.connectOverCDP(descriptor.endpointUrl, {
			isLocal: true,
		});
		try {
			const context = browser.contexts()[0];
			if (!context) throw new Error('Live Chrome exposed no browser context.');
			const page = context.pages().findLast((candidate) => !candidate.isClosed());
			if (!page) throw new Error('Live Chrome has no open pages.');
			return {
				url: page.url(),
				title: await page.title(),
				screenshot: await page.screenshot(),
			};
		} finally {
			// browser.close() on a connectOverCDP browser detaches Playwright only;
			// Chrome itself (external, launched by browser-auth) stays alive.
			await browser.close().catch(() => undefined);
		}
	}

	/**
	 * Relabel an identity without creating a new one. Preserves profile and
	 * storage state. Refuses while live Chrome is running for the source key.
	 */
	rename(fromKey: string, toKey: string): Promise<ResolvedIdentity> {
		return renameIdentity(fromKey, toKey, this.store);
	}

	async list(): Promise<Array<{ key: string; authDir: string }>> {
		const identitiesDir = path.join(this.store, 'identities');
		let entries;
		try {
			entries = await fs.readdir(identitiesDir, { withFileTypes: true });
		} catch {
			return [];
		}
		const identities = await Promise.all(
			entries
				.filter((entry) => entry.isDirectory())
				.map(async (entry) => {
					const authDir = path.join(identitiesDir, entry.name);
					try {
						const value = JSON.parse(
							await fs.readFile(path.join(authDir, 'identity.json'), 'utf8'),
						) as { key?: unknown };
						return typeof value.key === 'string' ?
								{ key: value.key, authDir }
							:	null;
					} catch {
						return null;
					}
				}),
		);
		return identities
			.filter((identity) => identity !== null)
			.sort((a, b) => a.key.localeCompare(b.key));
	}
}

export function createBrowserAuth(
	options: { store?: string } = {},
): BrowserAuth {
	return new BrowserAuth(options);
}

export const browserAuth = new BrowserAuth();
