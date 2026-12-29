#!/usr/bin/env node

import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';

import { BrowserAuth, type PageOptions } from './client.js';
import { readHealthyLiveSession } from './live-session.js';
import { isBroadReadySelector } from './ready-control.js';

const { version: VERSION } = createRequire(import.meta.url)('../package.json') as {
	version: string;
};

const ROOT_HELP = `browser-auth — verified browser identity for authenticated automation

Usage:
  browser-auth [--store PATH] <command> [options]

Commands:
  ensure      Open or reuse Chrome and verify authenticated access
  snapshot    Read-only screenshot of what a live Chrome is showing right now
  status      Show saved-state and live-Chrome health
  stop        Stop Chrome without deleting its profile or state
  path        Print an identity's resolved directory
  rename      Relabel an identity, preserving profile and storage state
  list        List identities in the selected store
  store-path  Print the selected store

Global options:
  --store PATH  Override BROWSER_AUTH_STORE and the OS data directory
  -h, --help    Show help
  -V, --version Show version

Example:
  browser-auth ensure --key example/personal --url https://example.com/account \\
    --ready-selector '[data-testid="account"]'
`;

const ENSURE_HELP = `Usage:
  browser-auth [--store PATH] ensure --key KEY --url URL \\
    [--ready-button NAME | --ready-selector SELECTOR]

Chrome opens only when reusable access is unavailable. Complete login, 2FA, or
the challenge in that window and leave it open; success requires visible protected content.

Omit both --ready-button and --ready-selector to confirm by hand instead: once
the real protected page is visibly usable, return to this terminal and press
Enter. Use "browser-auth snapshot" first if you want to see what the live
Chrome is currently showing before picking a selector.
`;

const SNAPSHOT_HELP = `Usage:
  browser-auth [--store PATH] snapshot --key KEY [--url URL] [--out PATH] [--json]

Read-only screenshot of whatever the identity's live Chrome is currently
showing. Requires a live Chrome from a prior "ensure" — makes no
authentication claim and never touches storage-state or replay-policy files.

Without --url, reads the existing active page as-is (no navigation). With
--url, reuses a matching open tab or opens a new one for it.
`;

const STATUS_HELP = `Usage:
  browser-auth [--store PATH] status --key KEY [--json]
  browser-auth [--store PATH] stop --key KEY [--json]
  browser-auth [--store PATH] path --key KEY [--json]
  browser-auth [--store PATH] rename --from KEY --to KEY [--json]
  browser-auth [--store PATH] list [--json]
  browser-auth [--store PATH] store-path [--json]
`;

const RENAME_HELP = `Usage:
  browser-auth [--store PATH] rename --from KEY --to KEY [--json]

Moves an identity to a new key while preserving identityId, Chrome profile, and
storage state. Refuses while live Chrome is running for --from; stop it first.
`;

const COMMANDS = new Set([
	'ensure',
	'snapshot',
	'status',
	'stop',
	'path',
	'rename',
	'list',
	'store-path',
	'bridge',
]);

class UsageError extends Error {}

type CliValues = {
	store?: string;
	key?: string;
	from?: string;
	to?: string;
	url?: string;
	readyButton?: string;
	readySelector?: string;
	replayOnly: boolean;
	replay?: PageOptions['replay'];
	out?: string;
	json: boolean;
	help: boolean;
	version: boolean;
};

function parseCli(argv: string[]): { command?: string; values: CliValues } {
	const raw = argv[0] === '--' ? argv.slice(1) : argv;
	const normalized =
		raw[0] === 'help' && raw[1] ? [raw[1], '--help', ...raw.slice(2)] : raw;
	const { positionals, values } = parseArgs({
		args: normalized,
		allowPositionals: true,
		strict: true,
		options: {
			store: { type: 'string' },
			key: { type: 'string' },
			from: { type: 'string' },
			to: { type: 'string' },
			url: { type: 'string' },
			'ready-button': { type: 'string' },
			'ready-selector': { type: 'string' },
			replay: { type: 'string' },
			'replay-only': { type: 'boolean', default: false },
			out: { type: 'string' },
			json: { type: 'boolean', default: false },
			help: { type: 'boolean', short: 'h', default: false },
			version: { type: 'boolean', short: 'V', default: false },
		},
	});
	if (positionals.length > 1) {
		throw new UsageError(
			`Unexpected argument ${JSON.stringify(positionals[1])}.`,
		);
	}
	const replay = values.replay;
	if (
		replay !== undefined &&
		replay !== 'auto' &&
		replay !== 'state-first' &&
		replay !== 'live-first' &&
		replay !== 'live-only'
	) {
		throw new UsageError(`Unknown replay strategy ${JSON.stringify(replay)}.`);
	}
	return {
		command: positionals[0],
		values: {
			...(values.store ? { store: values.store } : {}),
			...(values.key ? { key: values.key } : {}),
			...(values.from ? { from: values.from } : {}),
			...(values.to ? { to: values.to } : {}),
			...(values.url ? { url: values.url } : {}),
			...(values['ready-button'] ?
				{ readyButton: values['ready-button'] }
			:	{}),
			...(values['ready-selector'] ?
				{ readySelector: values['ready-selector'] }
			:	{}),
			...(replay ? { replay } : {}),
			...(values.out ? { out: values.out } : {}),
			replayOnly: values['replay-only'],
			json: values.json,
			help: values.help,
			version: values.version,
		},
	};
}

function required(value: string | undefined, option: string): string {
	if (!value?.trim()) throw new UsageError(`Missing required --${option}.`);
	return value.trim();
}

function pageOptions(values: CliValues, requireReady: boolean): PageOptions {
	const key = required(values.key, 'key');
	const url = required(values.url, 'url');
	if (requireReady && !values.readyButton && !values.readySelector) {
		throw new UsageError('Pass --ready-button, --ready-selector, or both.');
	}
	if (values.readySelector && isBroadReadySelector(values.readySelector)) {
		throw new UsageError(
			'A body/html text selector is not a positive protected-content detector.',
		);
	}
	return {
		key,
		url,
		...(values.readyButton ? { readyButton: values.readyButton } : {}),
		...(values.readySelector ? { readySelector: values.readySelector } : {}),
		replayOnly: values.replayOnly,
		...(values.replay ? { replay: values.replay } : {}),
	};
}

function printStatus(status: Awaited<ReturnType<BrowserAuth['status']>>): void {
	console.log(`Store: ${status.store}`);
	console.log(`Key: ${status.key}`);
	console.log(`Identity directory: ${status.authDir}`);
	console.log(
		`Live Chrome: ${status.live}${status.pid ? ` (PID ${status.pid})` : ''}`,
	);
	console.log(
		`Storage state: ${status.storageStatePresent ? 'present' : 'missing'}`,
	);
	if (status.lastEvent) {
		console.log(
			`Last event: ${status.lastEvent.event ?? 'unknown'} (${status.lastEvent.state ?? 'unknown'})${
				status.lastEvent.at ? ` at ${status.lastEvent.at}` : ''
			}`,
		);
	}
}

async function waitForBridgeRelease(): Promise<void> {
	process.stdin.setEncoding('utf8');
	await new Promise<void>((resolve, reject) => {
		let buffer = '';
		const cleanup = () => {
			process.stdin.off('data', onData);
			process.stdin.off('end', onEnd);
			process.stdin.off('error', onError);
		};
		const finish = () => {
			cleanup();
			resolve();
		};
		const onData = (chunk: string) => {
			buffer += chunk;
			const newline = buffer.indexOf('\n');
			if (newline === -1) return;
			try {
				const message = JSON.parse(buffer.slice(0, newline)) as {
					command?: unknown;
				};
				if (message.command !== 'release') {
					throw new Error('Expected bridge release command.');
				}
				finish();
			} catch (error) {
				cleanup();
				reject(error);
			}
		};
		const onEnd = () => finish();
		const onError = (error: Error) => {
			cleanup();
			reject(error);
		};
		process.stdin.on('data', onData);
		process.stdin.once('end', onEnd);
		process.stdin.once('error', onError);
	});
}

async function main(argv = process.argv.slice(2)): Promise<void> {
	const { command, values } = parseCli(argv);
	if (values.version) {
		console.log(VERSION);
		return;
	}
	if (!command || command === 'help') {
		console.log(ROOT_HELP);
		return;
	}
	if (!COMMANDS.has(command)) {
		throw new UsageError(`Unknown command ${JSON.stringify(command)}.`);
	}
	if (values.help) {
		console.log(
			command === 'ensure' || command === 'bridge' ? ENSURE_HELP
			: command === 'snapshot' ? SNAPSHOT_HELP
			: command === 'rename' ? RENAME_HELP
			:	STATUS_HELP,
		);
		return;
	}

	const auth = new BrowserAuth({ store: values.store });
	if (command === 'store-path') {
		console.log(
			values.json ? JSON.stringify({ store: auth.store }) : auth.store,
		);
		return;
	}
	if (command === 'list') {
		const identities = await auth.list();
		if (values.json) {
			console.log(JSON.stringify({ store: auth.store, identities }, null, 2));
		} else if (identities.length === 0) {
			console.log(`No identities in ${auth.store}`);
		} else {
			for (const identity of identities) console.log(identity.key);
		}
		return;
	}
	if (command === 'rename') {
		const from = required(values.from, 'from');
		const to = required(values.to, 'to');
		const identity = await auth.rename(from, to);
		if (values.json) {
			console.log(
				JSON.stringify({
					store: identity.store,
					from,
					to: identity.key,
					authDir: identity.authDir,
					identityId: identity.identityId,
				}),
			);
		} else {
			console.log(`Renamed ${from} → ${identity.key}`);
			console.log(`Identity directory: ${identity.authDir}`);
		}
		return;
	}

	const key = required(values.key, 'key');
	if (command === 'path') {
		const authDir = auth.path(key);
		console.log(
			values.json ?
				JSON.stringify({ store: auth.store, key, authDir }, null, 2)
			:	authDir,
		);
		return;
	}
	if (command === 'status') {
		const status = await auth.status(key);
		if (values.json) console.log(JSON.stringify(status, null, 2));
		else printStatus(status);
		return;
	}
	if (command === 'stop') {
		const stopped = await auth.stop(key);
		if (values.json) {
			console.log(JSON.stringify({ store: auth.store, key, stopped }));
		} else {
			console.log(
				stopped ?
					`Stopped live Chrome for ${key}.`
				:	`No healthy live Chrome existed for ${key}.`,
			);
		}
		return;
	}
	if (command === 'ensure') {
		await auth.ensure(pageOptions(values, false));
		return;
	}
	if (command === 'snapshot') {
		const key = required(values.key, 'key');
		const identity = await auth.identity(key);
		const result = await auth.snapshot(key, {
			...(values.url ? { url: values.url } : {}),
		});
		const outPath =
			values.out ??
			path.join(identity.authDir, `snapshot-${Date.now()}.png`);
		await fs.mkdir(path.dirname(outPath), { recursive: true });
		await fs.writeFile(outPath, result.screenshot, { mode: 0o600 });
		if (values.json) {
			console.log(
				JSON.stringify({ url: result.url, title: result.title, out: outPath }),
			);
		} else {
			console.log(`URL: ${result.url}`);
			console.log(`Title: ${result.title}`);
			console.log(`Saved screenshot to: ${outPath}`);
		}
		return;
	}
	if (command === 'bridge') {
		const options = { ...pageOptions(values, true), replay: 'live-only' as const };
		await auth.withPage(options, async (page) => {
			const identity = await auth.identity(options.key);
			const descriptor = await readHealthyLiveSession(identity);
			if (!descriptor)
				throw new Error('Live Chrome disappeared before SDK handoff.');
			console.log(
				JSON.stringify({
					version: 1,
					event: 'ready',
					endpointUrl: descriptor.endpointUrl,
					targetUrl: page.url(),
				}),
			);
			await waitForBridgeRelease();
		});
		console.log(JSON.stringify({ version: 1, event: 'released' }));
		return;
	}

	throw new UsageError(`Command ${JSON.stringify(command)} was not handled.`);
}

main().catch((error: unknown) => {
	console.error(
		error instanceof Error ? error.message : 'Unknown browser-auth error.',
	);
	process.exitCode = error instanceof UsageError ? 2 : 1;
});
