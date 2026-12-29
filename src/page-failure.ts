import type { Page } from 'playwright';

export class TerminalPageError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'TerminalPageError';
	}
}

export async function assertNoTerminalPageFailure(
	page: Page,
	responseStatus?: number,
): Promise<void> {
	if (responseStatus === 404 || responseStatus === 410) {
		throw new TerminalPageError(
			`Target page returned HTTP ${responseStatus}; refusing to wait for an authentication detector: ${page.url()}`,
		);
	}

	try {
		const [title, bodyText] = await Promise.all([
			page.title(),
			page.locator('body').innerText({ timeout: 1_000 }),
		]);
		const visibleText = `${title}\n${bodyText}`;
		const explicitSoftNotFound =
			/\bsearched the galaxy but (?:weren['’]t|were not) able to locate that page\b/i.test(
				visibleText,
			);
		if (
			explicitSoftNotFound ||
			(/(?:^|\n)\s*(?:404|410)\s*(?:\n|$)/i.test(visibleText) &&
				/\b(?:page\s+)?(?:could not be found|not found|gone)\b/i.test(
					visibleText,
				))
		) {
			throw new TerminalPageError(
				`Target page visibly reports that it does not exist; refusing to wait for an authentication detector: ${page.url()}`,
			);
		}
	} catch (error) {
		if (error instanceof TerminalPageError) throw error;
		// Navigation and frame replacement can briefly make the DOM unreadable.
	}
}
