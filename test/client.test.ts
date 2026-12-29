import { describe, expect, it } from 'vitest';

import { BrowserAuth } from '../src/client.js';

describe('BrowserAuth readiness controls', () => {
	it.each(['body', ' html ', 'body:has-text("Sign in")'])(
		'rejects %j as a protected-content detector',
		async (readySelector) => {
			const auth = new BrowserAuth({
				store: '/tmp/browser-auth-invalid-ready-selector',
			});

			await expect(
				auth.withPage(
					{
						key: 'render/personal',
						readySelector,
						url: 'https://dashboard.render.com/',
					},
					async () => undefined,
				),
			).rejects.toThrow('not a positive protected-content detector');
		},
	);

	it('rejects a broad selector before ensure can touch an identity', async () => {
		const auth = new BrowserAuth({
			store: '/tmp/browser-auth-invalid-ready-selector',
		});

		await expect(
			auth.ensure({
				key: 'render/personal',
				readySelector: 'body',
				url: 'https://dashboard.render.com/',
			}),
		).rejects.toThrow('not a positive protected-content detector');
	});
});
