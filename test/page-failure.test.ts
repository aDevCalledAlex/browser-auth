import type { Page } from 'playwright';
import { describe, expect, it } from 'vitest';

import { assertNoTerminalPageFailure } from '../src/page-failure.js';

describe('terminal page failure detection', () => {
	it('recognizes a visible soft 404 when no response status is available', async () => {
		const page = {
			url: () => 'https://www.levels.fyi/companies/apple/culture',
			title: async () => 'Levels.fyi',
			locator: () => ({
				innerText: async () =>
					'404\nThe page you were looking for could not be found.',
			}),
		} as unknown as Page;

		await expect(assertNoTerminalPageFailure(page)).rejects.toThrow(
			'Target page visibly reports that it does not exist',
		);
	});

	it('recognizes Glassdoor galaxy not-found copy without a 404 label', async () => {
		const page = {
			url: () => 'https://www.glassdoor.com/Reviews/HackerOne-Reviews-E1.htm',
			title: async () => 'Glassdoor',
			locator: () => ({
				innerText: async () =>
					'Sorry, we’ve searched the galaxy but weren’t able to locate that page.',
			}),
		} as unknown as Page;

		await expect(assertNoTerminalPageFailure(page)).rejects.toThrow(
			'Target page visibly reports that it does not exist',
		);
	});

	it('does not classify a login page as not found', async () => {
		const page = {
			url: () => 'https://www.glassdoor.com/profile/login_input.htm',
			title: async () => 'Sign In | Glassdoor',
			locator: () => ({ innerText: async () => 'Sign in to continue' }),
		} as unknown as Page;

		await expect(assertNoTerminalPageFailure(page)).resolves.toBeUndefined();
	});
});
