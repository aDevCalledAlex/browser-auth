import process from 'node:process';

import type { BrowserContext, Page } from 'playwright';

import { AuthSession } from './live-session.js';
import { assertNoTerminalPageFailure } from './page-failure.js';
import type { ResolvedIdentity } from './store.js';

const AUTH_TIMEOUT_MS = 10 * 60 * 1000;
const POST_GATE_READY_TIMEOUT_MS = 12_000;
const UNATTENDED_READY_TIMEOUT_MS = 8_000;
const READY_POLL_MS = 500;

export function resolveReadyTimeoutMs(options: {
	isTTY: boolean;
	humanGateCleared: boolean;
	launchedByThisProcess: boolean;
	readyTimeoutMs?: number;
	envTimeoutMs?: string;
}): number {
	if (
		typeof options.readyTimeoutMs === 'number' &&
		Number.isFinite(options.readyTimeoutMs) &&
		options.readyTimeoutMs > 0
	) {
		return options.readyTimeoutMs;
	}
	if (options.envTimeoutMs) {
		const parsed = Number.parseInt(options.envTimeoutMs, 10);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	if (!options.isTTY) return UNATTENDED_READY_TIMEOUT_MS;
	if (options.humanGateCleared || !options.launchedByThisProcess) {
		return POST_GATE_READY_TIMEOUT_MS;
	}
	return AUTH_TIMEOUT_MS;
}

export function sanitizeHintUrl(rawUrl: string): string {
	try {
		const parsed = new URL(rawUrl);
		parsed.search = '';
		return parsed.toString();
	} catch {
		return rawUrl.split('?')[0] ?? '';
	}
}

export async function collectPageHints(page: Page): Promise<{
	url: string;
	title: string;
	headings: string[];
	controls: string[];
}> {
	const url = sanitizeHintUrl(page.url());
	const title = (await page.title().catch(() => '')).trim().slice(0, 160);
	const structural = await page
		.evaluate(() => {
			const isVisible = (el: Element): boolean => {
				const rect = el.getBoundingClientRect();
				if (rect.width <= 0 || rect.height <= 0) return false;
				const style = window.getComputedStyle(el);
				return style.visibility !== 'hidden' && style.display !== 'none';
			};
			const clean = (value: string | null | undefined, max: number): string =>
				(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

			const headings: string[] = [];
			for (const el of document.querySelectorAll('h1, h2, h3')) {
				if (headings.length >= 6) break;
				if (!isVisible(el)) continue;
				const text = clean(el.textContent, 60);
				if (text && !headings.includes(text)) headings.push(text);
			}

			const controls: string[] = [];
			for (const el of document.querySelectorAll(
				'button, [role="button"], nav a',
			)) {
				if (controls.length >= 8) break;
				if (!isVisible(el)) continue;
				const label = clean(
					el.getAttribute('aria-label') || el.textContent,
					50,
				);
				if (label && !controls.includes(label)) controls.push(label);
			}
			return { headings, controls };
		})
		.catch(() => ({ headings: [] as string[], controls: [] as string[] }));
	return { url, title, ...structural };
}

async function waitForReadySelector(
	context: BrowserContext,
	page: Page,
	ready: { button?: string; selector?: string },
	timeoutMs: number,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let lastErrorMessage: string | null = null;

	while (Date.now() < deadline) {
		if (page.isClosed()) {
			throw new Error(
				'Chrome closed before authenticated access was confirmed; the existing storage-state file was preserved.',
			);
		}
		try {
			await assertNoTerminalPageFailure(page);
			const locators = [
				...(ready.button ?
					[page.getByRole('button', { name: ready.button, exact: true })]
				:	[]),
				...(ready.selector ? [page.locator(ready.selector)] : []),
			];
			const visibleCounts = await Promise.all(
				locators.map((locator) => locator.filter({ visible: true }).count()),
			);
			if (visibleCounts.some((count) => count > 0)) return;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!process.stdin.isTTY) throw error;
			if (message !== lastErrorMessage) {
				console.error(`Authentication check interrupted; retrying: ${message}`);
				lastErrorMessage = message;
			}
		}
		await new Promise<void>((resolve) => setTimeout(resolve, READY_POLL_MS));
	}

	if (context.pages().length === 0) {
		throw new Error(
			'Chrome closed before authenticated access was confirmed; the existing storage-state file was preserved.',
		);
	}
	const hints = await collectPageHints(page);
	const parts = [
		`Authenticated control ${JSON.stringify(ready)} was not visible after ${timeoutMs / 1_000}s.`,
	];
	if (hints.url) parts.push(`Page URL: ${JSON.stringify(hints.url)}.`);
	if (hints.title) parts.push(`Page title: ${JSON.stringify(hints.title)}.`);
	if (hints.headings.length > 0) {
		parts.push(`Visible headings: ${JSON.stringify(hints.headings)}.`);
	}
	if (hints.controls.length > 0) {
		parts.push(`Visible buttons/nav: ${JSON.stringify(hints.controls)}.`);
	}
	parts.push(
		'Normal Chrome remains open; retry with a matching --ready-selector or --ready-button, or inspect with browser-auth snapshot. Verified storage state was preserved.',
	);
	throw new Error(parts.join(' '));
}

async function waitForTerminalConfirmation(
	context: BrowserContext,
): Promise<void> {
	if (!process.stdin.isTTY) {
		throw new Error(
			'Human-assisted confirmation requires a terminal; otherwise pass --ready-button or --ready-selector.',
		);
	}

	console.error(
		'After the real protected page is visibly usable, return here and press Enter. Do not confirm while a login or challenge page is visible.',
	);
	await new Promise<void>((resolve, reject) => {
		const cleanup = () => {
			clearTimeout(timeout);
			process.stdin.off('data', onData);
			context.off('close', onClose);
		};
		const onData = () => {
			cleanup();
			resolve();
		};
		const onClose = () => {
			cleanup();
			reject(
				new Error(
					'Chrome closed before confirmation; the existing storage-state file was preserved.',
				),
			);
		};
		const timeout = setTimeout(() => {
			cleanup();
			reject(
				new Error(
					'Timed out waiting for terminal confirmation; the existing storage-state file was preserved.',
				),
			);
		}, AUTH_TIMEOUT_MS);
		process.stdin.once('data', onData);
		context.once('close', onClose);
	});
}

export async function refreshAuth(
	identity: ResolvedIdentity,
	url: string,
	readyButton?: string,
	readySelector?: string,
): Promise<void> {
	const session = await AuthSession.open({
		identity,
		targetUrl: url,
		deferAttach: true,
		reuseExistingPage: true,
	});
	if (!session)
		throw new Error('Could not create or recover a normal Chrome session.');

	let verified = false;
	let keepOpen = false;
	let humanGateCleared = false;
	try {
		console.error(`Store: ${identity.store}`);
		console.error(`Key: ${identity.key}`);
		console.error(`Target URL: ${url}`);
		console.error(
			session.launchedByThisProcess ?
				'If a login or anti-bot challenge is visibly present, complete it in the opened normal Chrome window and leave Chrome open. Otherwise do not infer one from this message.'
			:	'Reusing the existing normal Chrome session. If a login or anti-bot challenge is visibly present, complete it and leave Chrome open. Otherwise do not infer one from this message.',
		);

		await session.waitUntilSafeToAttach({
			failOnHumanGate: !process.stdin.isTTY,
			timeoutMs: AUTH_TIMEOUT_MS,
			onHumanGateDetected: (gate) => {
				console.error(
					`Known ${gate.kind} target detected (${gate.title || gate.url}); Playwright will remain fully detached while you complete it.`,
				);
			},
			onHumanGateCleared: (gate) => {
				humanGateCleared = true;
				keepOpen = true;
				console.error(
					`${gate.kind === 'challenge' ? 'Challenge' : 'Login target'} cleared; attaching Playwright for the positive access check.`,
				);
			},
		});
		await session.attach(false);
		keepOpen = true;
		const page = session.page();

		if (readyButton || readySelector) {
			const ready = {
				...(readyButton ? { button: readyButton } : {}),
				...(readySelector ? { selector: readySelector } : {}),
			};
			const readyTimeoutMs = resolveReadyTimeoutMs({
				isTTY: Boolean(process.stdin.isTTY),
				humanGateCleared,
				launchedByThisProcess: session.launchedByThisProcess,
				envTimeoutMs: process.env.BROWSER_AUTH_READY_TIMEOUT_MS,
			});
			console.error(
				`Waiting for visible protected content ${JSON.stringify(ready)} (timeout ${readyTimeoutMs / 1_000}s).`,
			);
			await waitForReadySelector(
				session.browserContext(),
				page,
				ready,
				readyTimeoutMs,
			);
			await session.markAccessVerified('detector');
		} else {
			await waitForTerminalConfirmation(session.browserContext());
			await session.markAccessVerified('human-assisted');
		}

		await session.persistVerifiedState();
		await session.compactToActivePage();
		verified = true;
		console.error(
			`Saved verified Playwright storage state in ${identity.authDir}`,
		);
		console.error('Normal Chrome remains open for same-session automation.');
	} catch (error) {
		await session.markExpired(
			error instanceof Error ? error.message : String(error),
		);
		throw error;
	} finally {
		if (verified || keepOpen || !session.launchedByThisProcess) {
			await session.disconnect();
		} else {
			await session.close();
		}
	}
}
