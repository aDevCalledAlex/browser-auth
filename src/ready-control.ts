/**
 * Reject page-wide selectors: they are visible on login and error pages too, so
 * they cannot demonstrate access to protected content.
 */
export function isBroadReadySelector(selector: string): boolean {
	const trimmed = selector.trim();
	return (
		/^(?:body|html)$/i.test(trimmed) ||
		/(?:^|[\s>+~,(])(?:body|html):has-text\s*\(/i.test(trimmed)
	);
}

export function assertSpecificReadySelector(selector?: string): void {
	if (selector && isBroadReadySelector(selector)) {
		throw new Error(
			'A body/html selector is not a positive protected-content detector.',
		);
	}
}
