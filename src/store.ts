import crypto from 'node:crypto';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const STORE_VERSION = 1;
const IDENTITY_VERSION = 1;
const APPLICATION_DIRECTORY = 'browser-auth';

export type StoreManifest = {
	version: typeof STORE_VERSION;
	storeId: string;
	createdAt: string;
};

export type IdentityManifest = {
	version: typeof IDENTITY_VERSION;
	identityId: string;
	key: string;
	createdAt: string;
};

export type ResolvedIdentity = {
	store: string;
	key: string;
	authDir: string;
	storeId: string;
	identityId: string;
};

type DefaultStoreOptions = {
	env?: NodeJS.ProcessEnv;
	homeDir?: string;
	platform?: NodeJS.Platform;
};

function nonEmpty(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

function absoluteEnvironmentPath(
	name: string,
	value: string | undefined,
	pathApi: typeof path.posix | typeof path.win32 = path,
): string | undefined {
	const candidate = nonEmpty(value);
	if (!candidate) return undefined;
	if (!pathApi.isAbsolute(candidate)) {
		throw new Error(`${name} must be an absolute path.`);
	}
	return pathApi.normalize(candidate);
}

export function defaultStorePath(options: DefaultStoreOptions = {}): string {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const homeDir = options.homeDir ?? os.homedir();
	const pathApi = platform === 'win32' ? path.win32 : path.posix;

	if (platform === 'darwin') {
		return pathApi.join(
			homeDir,
			'Library',
			'Application Support',
			APPLICATION_DIRECTORY,
		);
	}
	if (platform === 'win32') {
		const localAppData = absoluteEnvironmentPath(
			'LOCALAPPDATA',
			env.LOCALAPPDATA,
			pathApi,
		);
		return pathApi.join(
			localAppData ?? pathApi.join(homeDir, 'AppData', 'Local'),
			APPLICATION_DIRECTORY,
		);
	}

	const xdgDataHome = absoluteEnvironmentPath(
		'XDG_DATA_HOME',
		env.XDG_DATA_HOME,
		pathApi,
	);
	return pathApi.join(
		xdgDataHome ?? pathApi.join(homeDir, '.local', 'share'),
		APPLICATION_DIRECTORY,
	);
}

export function resolveStorePath(store?: string): string {
	const explicit = nonEmpty(store);
	if (explicit) return canonicalPath(path.resolve(explicit));
	const configured = absoluteEnvironmentPath(
		'BROWSER_AUTH_STORE',
		process.env.BROWSER_AUTH_STORE,
	);
	return canonicalPath(configured ?? defaultStorePath());
}

function canonicalPath(candidate: string): string {
	let existingAncestor = candidate;
	const missingSegments: string[] = [];
	while (true) {
		try {
			return path.join(
				realpathSync.native(existingAncestor),
				...missingSegments,
			);
		} catch (error) {
			if (
				typeof error !== 'object' ||
				error === null ||
				!('code' in error) ||
				error.code !== 'ENOENT'
			) {
				throw error;
			}
			const parent = path.dirname(existingAncestor);
			if (parent === existingAncestor) return candidate;
			missingSegments.unshift(path.basename(existingAncestor));
			existingAncestor = parent;
		}
	}
}

function normalizedKey(key: string): string {
	const trimmed = key.trim();
	if (!trimmed) throw new Error('Auth key must not be empty.');
	return trimmed;
}

function slugify(value: string): string {
	const slug = value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 48);
	return slug || 'auth';
}

function identityDirectoryName(key: string): string {
	const digest = crypto
		.createHash('sha256')
		.update(key)
		.digest('hex')
		.slice(0, 32);
	return `${slugify(key)}--${digest}`;
}

export function resolveIdentityDirectory(key: string, store?: string): string {
	const resolvedKey = normalizedKey(key);
	return path.join(
		resolveStorePath(store),
		'identities',
		identityDirectoryName(resolvedKey),
	);
}

async function writePrivateJsonExclusive(
	filePath: string,
	value: unknown,
): Promise<boolean> {
	let handle;
	try {
		handle = await fs.open(filePath, 'wx', 0o600);
		await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
		return true;
	} catch (error) {
		if (
			typeof error === 'object' &&
			error !== null &&
			'code' in error &&
			error.code === 'EEXIST'
		) {
			return false;
		}
		throw error;
	} finally {
		await handle?.close();
	}
}

function isStoreManifest(value: unknown): value is StoreManifest {
	if (typeof value !== 'object' || value === null) return false;
	const candidate = value as Partial<StoreManifest>;
	return (
		candidate.version === STORE_VERSION &&
		typeof candidate.storeId === 'string' &&
		candidate.storeId.length > 0 &&
		typeof candidate.createdAt === 'string'
	);
}

function isIdentityManifest(value: unknown): value is IdentityManifest {
	if (typeof value !== 'object' || value === null) return false;
	const candidate = value as Partial<IdentityManifest>;
	return (
		candidate.version === IDENTITY_VERSION &&
		typeof candidate.identityId === 'string' &&
		candidate.identityId.length > 0 &&
		typeof candidate.key === 'string' &&
		typeof candidate.createdAt === 'string'
	);
}

async function readJson(filePath: string): Promise<unknown> {
	return JSON.parse(await fs.readFile(filePath, 'utf8')) as unknown;
}

async function ensureStore(store: string): Promise<StoreManifest> {
	await fs.mkdir(path.join(store, 'identities'), {
		recursive: true,
		mode: 0o700,
	});
	await fs.chmod(store, 0o700);
	await fs.chmod(path.join(store, 'identities'), 0o700);

	const manifestPath = path.join(store, 'store.json');
	await writePrivateJsonExclusive(manifestPath, {
		version: STORE_VERSION,
		storeId: crypto.randomUUID(),
		createdAt: new Date().toISOString(),
	} satisfies StoreManifest);
	const manifest = await readJson(manifestPath);
	if (!isStoreManifest(manifest)) {
		throw new Error(`Invalid browser-auth store manifest at ${manifestPath}.`);
	}
	await fs.chmod(manifestPath, 0o600);
	return manifest;
}

export async function ensureIdentity(
	key: string,
	store?: string,
): Promise<ResolvedIdentity> {
	const resolvedKey = normalizedKey(key);
	const resolvedStore = resolveStorePath(store);
	const storeManifest = await ensureStore(resolvedStore);
	const authDir = resolveIdentityDirectory(resolvedKey, resolvedStore);
	await fs.mkdir(authDir, { recursive: true, mode: 0o700 });
	await fs.chmod(authDir, 0o700);

	const manifestPath = path.join(authDir, 'identity.json');
	await writePrivateJsonExclusive(manifestPath, {
		version: IDENTITY_VERSION,
		identityId: crypto.randomUUID(),
		key: resolvedKey,
		createdAt: new Date().toISOString(),
	} satisfies IdentityManifest);
	const identityManifest = await readJson(manifestPath);
	if (
		!isIdentityManifest(identityManifest) ||
		identityManifest.key !== resolvedKey
	) {
		throw new Error(
			`Identity manifest at ${manifestPath} does not match key ${JSON.stringify(resolvedKey)}.`,
		);
	}
	await fs.chmod(manifestPath, 0o600);

	return {
		store: resolvedStore,
		key: resolvedKey,
		authDir,
		storeId: storeManifest.storeId,
		identityId: identityManifest.identityId,
	};
}

export async function readIdentity(
	key: string,
	store?: string,
): Promise<ResolvedIdentity | null> {
	const resolvedKey = normalizedKey(key);
	const resolvedStore = resolveStorePath(store);
	const authDir = resolveIdentityDirectory(resolvedKey, resolvedStore);
	try {
		const [storeManifest, identityManifest] = await Promise.all([
			readJson(path.join(resolvedStore, 'store.json')),
			readJson(path.join(authDir, 'identity.json')),
		]);
		if (
			!isStoreManifest(storeManifest) ||
			!isIdentityManifest(identityManifest) ||
			identityManifest.key !== resolvedKey
		) {
			return null;
		}
		return {
			store: resolvedStore,
			key: resolvedKey,
			authDir,
			storeId: storeManifest.storeId,
			identityId: identityManifest.identityId,
		};
	} catch {
		return null;
	}
}

async function pathExists(candidate: string): Promise<boolean> {
	try {
		await fs.access(candidate);
		return true;
	} catch {
		return false;
	}
}

async function writeIdentityManifest(
	authDir: string,
	manifest: IdentityManifest,
): Promise<void> {
	const manifestPath = path.join(authDir, 'identity.json');
	await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
		mode: 0o600,
	});
	await fs.chmod(manifestPath, 0o600);
}

/**
 * Relabel an existing identity in place. Preserves identityId, Chrome profile, and
 * storage state; moves the auth directory to the destination key's slug+hash path.
 * Refuses while healthy live Chrome exists for the source — stop it first.
 */
export async function renameIdentity(
	fromKey: string,
	toKey: string,
	store?: string,
): Promise<ResolvedIdentity> {
	const from = normalizedKey(fromKey);
	const to = normalizedKey(toKey);
	const resolvedStore = resolveStorePath(store);

	if (from === to) {
		const existing = await readIdentity(from, resolvedStore);
		if (!existing) {
			throw new Error(`No identity for ${JSON.stringify(from)}.`);
		}
		return existing;
	}

	const source = await readIdentity(from, resolvedStore);
	if (!source) {
		throw new Error(`No identity for ${JSON.stringify(from)}.`);
	}

	const destAuthDir = resolveIdentityDirectory(to, resolvedStore);
	if (await pathExists(destAuthDir)) {
		throw new Error(`Identity already exists for ${JSON.stringify(to)}.`);
	}

	const { withAuthLock } = await import('./lock.js');
	const { LIVE_SESSION_FILE, readHealthyLiveSession } = await import(
		'./live-session.js'
	);

	const renamed = await withAuthLock(source.authDir, async () => {
		const current = await readIdentity(from, resolvedStore);
		if (!current || current.identityId !== source.identityId) {
			throw new Error(
				`Identity for ${JSON.stringify(from)} changed during rename.`,
			);
		}
		if (await readHealthyLiveSession(current)) {
			throw new Error(
				`Live Chrome is running for ${JSON.stringify(from)}. Run: browser-auth stop --key ${from}`,
			);
		}
		if (await pathExists(destAuthDir)) {
			throw new Error(`Identity already exists for ${JSON.stringify(to)}.`);
		}

		const identityPath = path.join(current.authDir, 'identity.json');
		const identityManifest = await readJson(identityPath);
		if (
			!isIdentityManifest(identityManifest) ||
			identityManifest.key !== from ||
			identityManifest.identityId !== current.identityId
		) {
			throw new Error(
				`Identity manifest at ${identityPath} does not match key ${JSON.stringify(from)}.`,
			);
		}

		await writeIdentityManifest(current.authDir, {
			version: IDENTITY_VERSION,
			identityId: identityManifest.identityId,
			key: to,
			createdAt: identityManifest.createdAt,
		});
		await fs.rm(path.join(current.authDir, LIVE_SESSION_FILE), {
			force: true,
		});
		await fs.rename(current.authDir, destAuthDir);

		// withAuthLock cleans up via the original lock path — move the lock back.
		const movedLockPath = path.join(destAuthDir, '.ensure.lock');
		const originalLockPath = path.join(current.authDir, '.ensure.lock');
		await fs.mkdir(current.authDir, { recursive: true, mode: 0o700 });
		await fs.rename(movedLockPath, originalLockPath);

		return {
			store: resolvedStore,
			key: to,
			authDir: destAuthDir,
			storeId: current.storeId,
			identityId: current.identityId,
		} satisfies ResolvedIdentity;
	});

	await fs.rm(source.authDir, { recursive: true, force: true });
	return renamed;
}
