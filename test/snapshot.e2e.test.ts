import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BrowserAuth } from '../src/client.js';
import {
	AuthSession,
	installedChromePath,
	stopLiveSession,
} from '../src/live-session.js';
import { ensureIdentity, type ResolvedIdentity } from '../src/store.js';

async function testIdentity(prefix: string): Promise<ResolvedIdentity> {
	const store = await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-store-`));
	return ensureIdentity(prefix, store);
}

describe('BrowserAuth.snapshot', () => {
	let origin: string;
	const server = http.createServer((request, response) => {
		response.setHeader('Content-Type', 'text/html; charset=utf-8');
		if (request.url === '/a') {
			response.end('<title>Page A</title><main>Page A content</main>');
			return;
		}
		if (request.url === '/b') {
			response.end('<title>Page B</title><main>Page B content</main>');
			return;
		}
		response.statusCode = 404;
		response.end('not found');
	});

	beforeAll(async () => {
		await new Promise<void>((resolve) =>
			server.listen(0, '127.0.0.1', resolve),
		);
		const address = server.address();
		if (!address || typeof address === 'string')
			throw new Error('Missing server port.');
		origin = `http://127.0.0.1:${address.port}`;
	});

	afterAll(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve())),
		);
	});

	it('throws a clear error when no live Chrome exists', async () => {
		const identity = await testIdentity('snapshot-missing');
		const auth = new BrowserAuth({ store: identity.store });
		await expect(auth.snapshot(identity.key)).rejects.toThrow(
			'Run "browser-auth ensure" first',
		);
	}, 15_000);

	it('reads the active page as-is without navigating or mutating storage state', async () => {
		const identity = await testIdentity('snapshot-active');
		const session = await AuthSession.open({
			identity,
			targetUrl: `${origin}/a`,
			chromePath: installedChromePath(),
			chromeArgs: ['--headless=new', '--no-sandbox'],
		});
		expect(session).not.toBeNull();
		try {
			await session!.markAccessVerified('detector');
			await session!.persistVerifiedState();
			await session!.disconnect();

			const statePath = path.join(identity.authDir, 'storage-state.json');
			const before = await fs.stat(statePath);

			const auth = new BrowserAuth({ store: identity.store });
			const result = await auth.snapshot(identity.key);

			expect(result.url).toBe(`${origin}/a`);
			expect(result.title).toBe('Page A');
			expect(result.screenshot.length).toBeGreaterThan(0);

			// snapshot must never persist/verify anything -- storage-state.json
			// should be untouched by it.
			const after = await fs.stat(statePath);
			expect(after.mtimeMs).toBe(before.mtimeMs);
		} finally {
			await stopLiveSession(identity);
		}
	}, 30_000);

	it('navigates to a given url and reflects the new page', async () => {
		const identity = await testIdentity('snapshot-navigate');
		const session = await AuthSession.open({
			identity,
			targetUrl: `${origin}/a`,
			chromePath: installedChromePath(),
			chromeArgs: ['--headless=new', '--no-sandbox'],
		});
		expect(session).not.toBeNull();
		try {
			await session!.markAccessVerified('detector');
			await session!.persistVerifiedState();
			await session!.disconnect();

			const auth = new BrowserAuth({ store: identity.store });
			const result = await auth.snapshot(identity.key, { url: `${origin}/b` });

			expect(result.url).toBe(`${origin}/b`);
			expect(result.title).toBe('Page B');
			expect(result.screenshot.length).toBeGreaterThan(0);
		} finally {
			await stopLiveSession(identity);
		}
	}, 30_000);
});
