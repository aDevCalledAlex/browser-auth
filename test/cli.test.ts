import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const cliPath = path.resolve(import.meta.dirname, '../src/cli.ts');

async function runCli(args: string[]) {
	return execFileAsync(process.execPath, ['--import', 'tsx', cliPath, ...args], {
		cwd: path.resolve(import.meta.dirname, '..'),
	});
}

describe('browser-auth CLI', () => {
	it('provides concise root and command help', async () => {
		const root = await runCli(['--help']);
		const ensure = await runCli(['ensure', '--help']);
		const status = await runCli(['help', 'status']);

		expect(root.stdout).toContain('verified browser identity');
		expect(root.stdout).toContain('browser-auth [--store PATH] <command>');
		expect(root.stdout).toContain('BROWSER_AUTH_STORE');
		expect(ensure.stdout).toContain('Complete login, 2FA, or');
		expect(status.stdout).toContain('status --key KEY');
	}, 15_000);

	it('resolves a store-scoped key without creating the identity', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-auth-cli-'));
		const canonicalRoot = await fs.realpath(root);
		const result = await runCli([
			'--store',
			root,
			'path',
			'--key',
			'linkedin/work',
			'--json',
		]);
		const value = JSON.parse(result.stdout) as {
			store: string;
			key: string;
			authDir: string;
		};

		expect(value).toMatchObject({
			store: canonicalRoot,
			key: 'linkedin/work',
		});
		expect(path.basename(value.authDir)).toMatch(
			/^linkedin-work--[a-f0-9]{32}$/,
		);
		await expect(fs.access(path.join(root, 'store.json'))).rejects.toThrow();
	}, 15_000);

	it('emits command-noise-free JSON status for a missing identity', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-auth-cli-'));
		const canonicalRoot = await fs.realpath(root);
		const result = await runCli([
			'status',
			'--store',
			root,
			'--key',
			'missing',
			'--json',
		]);

		expect(JSON.parse(result.stdout)).toMatchObject({
			store: canonicalRoot,
			key: 'missing',
			live: 'missing',
			storageStatePresent: false,
		});
	}, 15_000);

	it('returns usage exit code 2 for an invalid invocation', async () => {
		await expect(runCli(['ensure', '--key', 'missing-options'])).rejects.toMatchObject(
			{ code: 2 },
		);
		await expect(runCli(['unknown', '--help'])).rejects.toMatchObject({
			code: 2,
		});
	}, 15_000);

	it('fails unattended bridge leases without launching Chrome on a replay miss', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-auth-cli-'));
		try {
			await expect(runCli([
				'bridge', '--store', root, '--key', 'missing', '--replay-only',
				'--url', 'https://example.com', '--ready-button', 'Account',
			])).rejects.toMatchObject({ stderr: expect.stringContaining('No verified browser session') });
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 15_000);

	it('still requires --ready-button or --ready-selector for bridge', async () => {
		await expect(
			runCli(['bridge', '--key', 'missing-options', '--url', 'https://example.com']),
		).rejects.toMatchObject({ code: 2 });
	}, 15_000);

	it('allows ensure without ready control, past validation to Chrome launch', async () => {
		// A nonexistent Chrome path fails fast after argument validation, proving
		// requireReady:false let ensure through without --ready-button/--ready-selector
		// (the old behavior threw a usage error, exit code 2, before ever reaching this).
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-auth-cli-ensure-'));
		await expect(
			execFileAsync(
				process.execPath,
				[
					'--import',
					'tsx',
					cliPath,
					'--store',
					root,
					'ensure',
					'--key',
					'no-ready-control/test',
					'--url',
					'https://example.com',
				],
				{
					cwd: path.resolve(import.meta.dirname, '..'),
					env: { ...process.env, BROWSER_AUTH_CHROME_PATH: '/nonexistent/chrome-binary' },
				},
			),
		).rejects.toMatchObject({ code: 1 });
	}, 15_000);

	it('requires --key for snapshot', async () => {
		await expect(runCli(['snapshot'])).rejects.toMatchObject({ code: 2 });
	}, 15_000);

	it('snapshot fails fast with a clear error when no live Chrome exists', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-auth-cli-snapshot-'));
		await expect(
			runCli(['--store', root, 'snapshot', '--key', 'no-live-chrome/test']),
		).rejects.toMatchObject({ code: 1 });
	}, 15_000);

	it('renames an identity through the CLI', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-auth-cli-rename-'));
		const help = await runCli(['rename', '--help']);
		expect(help.stdout).toContain('rename --from KEY --to KEY');

		const { ensureIdentity } = await import('../src/store.js');
		const created = await ensureIdentity('cronometer/personal', root);

		const result = await runCli([
			'--store',
			root,
			'rename',
			'--from',
			'cronometer/personal',
			'--to',
			'cronometer/alex',
			'--json',
		]);
		const value = JSON.parse(result.stdout) as {
			from: string;
			to: string;
			identityId: string;
			authDir: string;
		};

		expect(value).toMatchObject({
			from: 'cronometer/personal',
			to: 'cronometer/alex',
			identityId: created.identityId,
		});
		expect(path.basename(value.authDir)).toMatch(
			/^cronometer-alex--[a-f0-9]{32}$/,
		);
	}, 15_000);
});
