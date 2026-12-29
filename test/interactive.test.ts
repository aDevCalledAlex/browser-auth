import { describe, expect, it } from 'vitest';

import {
	resolveReadyTimeoutMs,
	sanitizeHintUrl,
} from '../src/interactive.js';

describe('resolveReadyTimeoutMs', () => {
	it('uses fast post-gate timeout after human login clears even on a TTY', () => {
		expect(
			resolveReadyTimeoutMs({
				isTTY: true,
				humanGateCleared: true,
				launchedByThisProcess: true,
			}),
		).toBe(12_000);
	});

	it('uses fast timeout when reusing an existing Chrome session on a TTY', () => {
		expect(
			resolveReadyTimeoutMs({
				isTTY: true,
				humanGateCleared: false,
				launchedByThisProcess: false,
			}),
		).toBe(12_000);
	});

	it('uses unattended 8s timeout when stdin is not a TTY', () => {
		expect(
			resolveReadyTimeoutMs({
				isTTY: false,
				humanGateCleared: false,
				launchedByThisProcess: true,
			}),
		).toBe(8_000);
	});

	it('respects explicit env override', () => {
		expect(
			resolveReadyTimeoutMs({
				isTTY: true,
				humanGateCleared: true,
				launchedByThisProcess: true,
				envTimeoutMs: '25000',
			}),
		).toBe(25_000);
	});
});

describe('sanitizeHintUrl', () => {
	it('strips query parameters while preserving hash routes', () => {
		expect(
			sanitizeHintUrl('https://vault.bitwarden.com/?token=secret#/sm/projects'),
		).toBe('https://vault.bitwarden.com/#/sm/projects');
	});
});
