import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { writeAuthState } from '../src/auth-state.js';
import { withAuthenticatedSession } from '../src/session.js';
import { ensureIdentity } from '../src/store.js';

describe('authenticated consumer lifecycle', () => {
	let origin: string;
	const server = http.createServer((request, response) => {
		response.setHeader('Content-Type', 'text/html; charset=utf-8');
		if (request.url === '/login') {
			response.setHeader(
				'Set-Cookie',
				'session=authenticated; HttpOnly; Path=/; SameSite=Lax',
			);
			response.end('<main>Signed in</main>');
			return;
		}
		if (
			request.url === '/private' &&
			request.headers.cookie?.includes('session=authenticated')
		) {
			response.end(
				'<main><button>Private account</button><button>Private account</button></main>',
			);
			return;
		}
		if (request.url === '/missing') {
			response.statusCode = 404;
			response.end(
				'<main><h1>404</h1><p>The page you were looking for could not be found.</p></main>',
			);
			return;
		}
		response.statusCode = 401;
		response.end('<main>Signed out</main>');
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

	it('serializes whole batches and remembers successful state replay', async () => {
		const store = await fs.mkdtemp(
			path.join(os.tmpdir(), 'browser-auth-session-store-'),
		);
		const identity = await ensureIdentity('session', store);
		const { authDir } = identity;
		const statePath = path.join(authDir, 'storage-state.json');
		const browser = await chromium.launch({
			channel: 'chrome',
			headless: true,
		});
		try {
			const context = await browser.newContext();
			const page = await context.newPage();
			await page.goto(`${origin}/login`);
			await writeAuthState(
				statePath,
				await context.storageState({ indexedDB: true }),
			);
		} finally {
			await browser.close();
		}

		let activeBatches = 0;
		let maximumActiveBatches = 0;
		const runBatch = () =>
			withAuthenticatedSession(
				{ identity, url: `${origin}/private`, readyButton: 'Private account' },
				async () => {
					activeBatches += 1;
					maximumActiveBatches = Math.max(maximumActiveBatches, activeBatches);
					await new Promise<void>((resolve) => setTimeout(resolve, 150));
					activeBatches -= 1;
				},
			);

		await Promise.all([runBatch(), runBatch()]);
		expect(maximumActiveBatches).toBe(1);
		expect(
			JSON.parse(
				await fs.readFile(path.join(authDir, 'replay-policy.json'), 'utf8'),
			),
		).toMatchObject({ version: 1, preferred: 'state-first' });
		expect(
			(await fs.stat(path.join(authDir, 'replay-policy.json'))).mode & 0o777,
		).toBe(0o600);

		await expect(
			withAuthenticatedSession(
				{ identity, url: `${origin}/private`, readyButton: 'Private account' },
				async (_page, context) => context.close(),
			),
		).rejects.toThrow('browser state could not be persisted');
		await expect(runBatch()).resolves.toBeUndefined();
		await expect(
			withAuthenticatedSession(
				{
					identity,
					url: `${origin}/private`,
					readyButton: 'Missing preferred control',
					readySelector: 'main button',
				},
				async () => undefined,
			),
		).resolves.toBeUndefined();
	}, 30_000);

	it('fails fast on a missing target instead of waiting for authentication', async () => {
		const store = await fs.mkdtemp(
			path.join(os.tmpdir(), 'browser-auth-missing-target-'),
		);
		const identity = await ensureIdentity('missing-target', store);
		const statePath = path.join(identity.authDir, 'storage-state.json');
		const browser = await chromium.launch({
			channel: 'chrome',
			headless: true,
		});
		try {
			const context = await browser.newContext();
			await writeAuthState(
				statePath,
				await context.storageState({ indexedDB: true }),
			);
		} finally {
			await browser.close();
		}

		const startedAt = Date.now();
		await expect(
			withAuthenticatedSession(
				{
					identity,
					url: `${origin}/missing`,
					readySelector: '[data-testid="protected-content"]',
				},
				async () => undefined,
			),
		).rejects.toThrow('Target page returned HTTP 404');
		expect(Date.now() - startedAt).toBeLessThan(5_000);
	}, 15_000);
});
