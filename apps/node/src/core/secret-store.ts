import { existsSync, readFileSync } from 'node:fs';
import type { Logger } from './logger';

/**
 * Node credential storage (audit A45).
 *
 * The heartbeat secret used to live as plaintext JSON in the config
 * file, protected by a 0600 chmod that was SKIPPED entirely on Windows.
 * That is two problems: any process running as the operator could read
 * it, and on Windows nothing was even attempted.
 *
 * The fix has two halves, and this module is the first:
 *
 *   1. **Prefer the OS keychain.** macOS Keychain, Windows Credential
 *      Manager and the Linux Secret Service all exist precisely for
 *      this, and all three are reached through ONE vendor SDK
 *      (`@napi-rs/keyring`). We do not hand-roll crypto: a
 *      passphrase-less local encryption scheme keyed by a file sitting
 *      next to the ciphertext protects nobody, and inventing one would
 *      be strictly worse than the keychain the platform already ships.
 *
 *   2. **Fall back loudly.** Headless Linux boxes routinely have no
 *      Secret Service, and containers never do. Refusing to run there
 *      would break the very deployment shape `apps/node` exists for.
 *      So the file fallback stays — with a warning on every load and
 *      save, and with a real owner-only ACL on Windows rather than a
 *      silently skipped chmod (see `config-store.ts`).
 *
 * The SDK is resolved at RUNTIME through an injected loader rather than
 * imported at module scope. A native addon that fails to build must
 * degrade this one feature, not take down a node that would otherwise
 * heartbeat perfectly well.
 */

/** Keychain service name every node credential is filed under. */
export const KEYCHAIN_SERVICE = 'ever-works-node';

/** Anything that can hold one named secret. */
export interface SecretStore {
	/** Human-readable name for logs ("OS keychain", "config file"). */
	readonly label: string;
	/**
	 * True when entries in this store die with the login session that wrote
	 * them (the Linux kernel session keyring), so a service running in another
	 * session can never read them back. Such a store must not hold the node's
	 * only copy of the credential.
	 */
	readonly sessionScoped?: boolean;
	/**
	 * Asked right after a successful write: true when the entry for `account`
	 * landed in the Linux kernel keyring (keyutils) rather than a Secret
	 * Service. `@napi-rs/keyring` falls back to keyutils whenever no Secret
	 * Service answers, even with a D-Bus session bus running, and files the
	 * entry under the session keyring of the shell that wrote it.
	 */
	heldInKernelKeyring?(account: string): Promise<boolean>;
	get(account: string): Promise<string | null>;
	set(account: string, secret: string): Promise<void>;
	delete(account: string): Promise<void>;
}

/**
 * Structural shape of `@napi-rs/keyring`'s `Entry`. Declared here rather
 * than imported so the optional native dependency never becomes a
 * compile-time requirement.
 */
export interface KeyringEntryLike {
	getPassword(): string;
	setPassword(password: string): void;
	deletePassword(): boolean;
}

export interface KeyringModuleLike {
	Entry: new (service: string, account: string) => KeyringEntryLike;
}

/**
 * Resolve the keyring SDK, or null when it is not installed / not
 * loadable on this host. Injected everywhere so tests never touch a
 * real keychain.
 */
export type KeyringLoader = () => KeyringModuleLike | null;

/**
 * The production loader: a plain `require` of the optional dependency,
 * guarded. `@napi-rs/keyring` ships prebuilt binaries for the platforms
 * `apps/node` targets; when one is missing (musl on an exotic arch, a
 * `--no-optional` install, a container without a Secret Service) the
 * require throws and we degrade instead of crashing.
 */
export const defaultKeyringLoader: KeyringLoader = () => {
	try {
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		const loaded = require('@napi-rs/keyring') as Partial<KeyringModuleLike>;
		return typeof loaded?.Entry === 'function' ? (loaded as KeyringModuleLike) : null;
	} catch {
		return null;
	}
};

export interface KeychainScopeProbe {
	platform?: string;
	env?: Record<string, string | undefined>;
	/** The current user id (POSIX); decides where the user's D-Bus socket lives. */
	uid?: number | null;
	pathExists?: (path: string) => boolean;
	/** The text of `/proc/keys` (Linux), or null when it cannot be read. */
	readKernelKeys?: () => string | null;
}

function readProcKeys(): string | null {
	try {
		return readFileSync('/proc/keys', 'utf8');
	} catch {
		return null;
	}
}

/**
 * True when the kernel keyring holds the keyutils entry the keyring SDK files
 * for `account`. `/proc/keys` lists every key this user can view, one per line,
 * with its description (`keyring-rs:<account>@<service>` in `@napi-rs/keyring`
 * 1.x, `keyring:<account>@<service>` in 2.x) but never its value. On Linux,
 * a list that cannot be read counts as true: nothing then
 * proves the entry reached a store a service in another session can read.
 */
export function isInKernelKeyring(account: string, probe: KeychainScopeProbe = {}): boolean {
	const platform = probe.platform ?? process.platform;
	if (platform !== 'linux') return false;
	const keys = (probe.readKernelKeys ?? readProcKeys)();
	if (keys === null) return true;
	const description = `${account}@${KEYCHAIN_SERVICE}`;
	return keys.split('\n').some((line) => line.includes(description));
}

/**
 * True when, on this host, the keyring SDK can only be backed by the kernel
 * SESSION keyring: Linux with no D-Bus session bus, so no Secret Service to
 * hold the entry. keyring-rs then files the secret under the keyring of the
 * login session that ran the command; a systemd unit runs in another session
 * and reads nothing, and the entry is gone at logout or reboot. macOS and
 * Windows stores are per-user and persistent.
 */
export function isSessionScopedKeychain(probe: KeychainScopeProbe = {}): boolean {
	const platform = probe.platform ?? process.platform;
	if (platform !== 'linux') return false;
	const env = probe.env ?? process.env;
	if (env.DBUS_SESSION_BUS_ADDRESS?.trim()) return false;
	const uid = probe.uid === undefined ? (process.getuid?.() ?? null) : probe.uid;
	if (uid === null) return true;
	const pathExists = probe.pathExists ?? ((path: string) => existsSync(path));
	return !pathExists(`/run/user/${uid}/bus`);
}

/**
 * A {@link SecretStore} backed by the OS credential manager.
 *
 * Every method is fail-soft: a keychain that is present but locked, or
 * that refuses a write, reports failure to the caller (null / throw)
 * rather than pretending. `createSecretStore` is what turns that into
 * the file fallback.
 */
export function createKeychainSecretStore(keyring: KeyringModuleLike, scope: KeychainScopeProbe = {}): SecretStore {
	return {
		label: 'OS keychain',
		sessionScoped: isSessionScopedKeychain(scope),
		heldInKernelKeyring: async (account) => isInKernelKeyring(account, scope),
		get: async (account) => {
			try {
				const value = new keyring.Entry(KEYCHAIN_SERVICE, account).getPassword();
				return typeof value === 'string' && value ? value : null;
			} catch {
				// No entry, or a locked keychain. Both read as "absent".
				return null;
			}
		},
		set: async (account, secret) => {
			new keyring.Entry(KEYCHAIN_SERVICE, account).setPassword(secret);
		},
		delete: async (account) => {
			try {
				new keyring.Entry(KEYCHAIN_SERVICE, account).deletePassword();
			} catch {
				// Already gone — deleting a missing credential is a success.
			}
		}
	};
}

/** The message an operator sees when the credential lands on disk. */
export const FILE_FALLBACK_WARNING =
	'No OS keychain is available on this host — the node credential will be stored in the config file. ' +
	'The file is restricted to the current user (0600 on POSIX, an owner-only ACL on Windows), but any ' +
	'process running as this user can read it. Install `@napi-rs/keyring` and a Secret Service ' +
	'(gnome-keyring / kwallet) to keep the credential out of the filesystem.';

export interface ResolveSecretStoreOptions {
	loadKeyring?: KeyringLoader;
	logger?: Logger;
	/** Set to skip the keychain entirely (operator override / tests). */
	disabled?: boolean;
	/** Host facts for the session-keyring check; tests only. */
	scope?: KeychainScopeProbe;
}

/**
 * Pick the strongest available store.
 *
 * Returns null when the credential has to live in the config file, and
 * warns ONCE, loudly, when it does — a silent downgrade to plaintext is
 * exactly the failure this audit item is about.
 */
export function resolveSecretStore(options: ResolveSecretStoreOptions = {}): SecretStore | null {
	if (options.disabled) {
		options.logger?.warn(`Keychain storage disabled by configuration. ${FILE_FALLBACK_WARNING}`);
		return null;
	}
	const keyring = (options.loadKeyring ?? defaultKeyringLoader)();
	if (!keyring) {
		options.logger?.warn(FILE_FALLBACK_WARNING);
		return null;
	}
	return createKeychainSecretStore(keyring, options.scope);
}

/** Env var an operator sets to force the file fallback. */
export const DISABLE_KEYCHAIN_ENV = 'EVER_WORKS_NODE_DISABLE_KEYCHAIN';

/** True when the operator has explicitly opted out of the keychain. */
export function keychainDisabledByEnv(env: Record<string, string | undefined>): boolean {
	const value = env[DISABLE_KEYCHAIN_ENV];
	return typeof value === 'string' && ['1', 'true', 'yes'].includes(value.trim().toLowerCase());
}
