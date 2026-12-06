import { describe, expect, it, vi } from 'vitest';
import { clearConfig, loadConfig, saveConfig, type ConfigFileSystem } from './config-store';
import { createLogger, type LogEntry } from './logger';
import {
	createKeychainSecretStore,
	isInKernelKeyring,
	isSessionScopedKeychain,
	type KeychainScopeProbe,
	type KeyringModuleLike,
	type SecretStore
} from './secret-store';
import { clampResourceLimits, DEFAULT_HEARTBEAT_INTERVAL_MS, type NodeConfig } from './types';

/**
 * 2026-12-05 incident: `ever-works-node policy`, run from a shell outside the
 * service's environment on a headless Linux box, "stored" the credential in the
 * kernel session keyring of that shell, blanked it from the config file, and
 * left the service (another session) unable to read it.
 */

const CONFIG = '/home/node/.config/ever-works-node/node-config.json';
const BACKUP = `${CONFIG}.bak`;
const SECRET = 'ZmFrZS1zZWNyZXQtdmFsdWUtZm9yLXVuaXQtdGVzdHM';
const NODE_ID = '11111111-2222-4333-8444-555555555555';

function config(overrides: Partial<NodeConfig> = {}): NodeConfig {
	return {
		apiUrl: 'https://api.ever.works',
		nodeId: NODE_ID,
		secret: SECRET,
		kind: 'node',
		capabilities: ['os:linux'],
		heartbeatIntervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
		enrolledAt: '2026-12-01T10:00:00.000Z',
		paused: false,
		secretStorage: 'file',
		limits: clampResourceLimits(undefined),
		...overrides
	};
}

function memoryFs(seed: Record<string, string> = {}) {
	const files = new Map<string, string>(Object.entries(seed));
	const fs: ConfigFileSystem = {
		readFile: async (filePath) => files.get(filePath) ?? null,
		writeFile: async (filePath, content) => void files.set(filePath, content),
		mkdir: async () => undefined,
		chmod: async () => undefined,
		dirname: (filePath) => filePath.replace(/[\\/][^\\/]*$/, '')
	};
	return { fs, files };
}

function capturingLogger() {
	const entries: LogEntry[] = [];
	return { logger: createLogger({ sink: (entry) => entries.push(entry) }), entries };
}

function keychain(
	options: {
		readBack?: boolean;
		sessionScoped?: boolean;
		kernelKeyring?: boolean;
		seed?: Record<string, string>;
	} = {}
) {
	const entries = new Map<string, string>(Object.entries(options.seed ?? {}));
	const store: SecretStore = {
		label: 'OS keychain',
		...(options.sessionScoped ? { sessionScoped: true } : {}),
		...(options.kernelKeyring ? { heldInKernelKeyring: async (account: string) => entries.has(account) } : {}),
		get: async (account) => (options.readBack === false ? null : (entries.get(account) ?? null)),
		set: async (account, secret) => void entries.set(account, secret),
		delete: async (account) => void entries.delete(account)
	};
	return { store, entries };
}

const onDisk = (files: Map<string, string>, path = CONFIG) => JSON.parse(files.get(path) ?? '{}') as NodeConfig;

/** `@napi-rs/keyring` as it behaves in one process: whatever backend it picked, a write reads back. */
function fakeKeyringModule() {
	const entries = new Map<string, string>();
	class Entry {
		private readonly key: string;
		constructor(service: string, account: string) {
			this.key = `${service}/${account}`;
		}
		getPassword(): string {
			const value = entries.get(this.key);
			if (value === undefined) throw new Error('No matching entry found in secure storage');
			return value;
		}
		setPassword(password: string): void {
			entries.set(this.key, password);
		}
		deletePassword(): boolean {
			return entries.delete(this.key);
		}
	}
	const keyring: KeyringModuleLike = { Entry };
	return { keyring, entries };
}

/** A user D-Bus bus is up (any SSH or console login with systemd), so the bus check passes. */
const linuxWithSessionBus: KeychainScopeProbe = {
	platform: 'linux',
	env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
	uid: 1000,
	pathExists: () => true
};

/** What `/proc/keys` shows once keyring-rs fell back to keyutils: the description, never the value. */
const PROC_KEYS_WITH_ENTRY = [
	'0b6c5a1e I--Q---     4 perm 3f030000  1000  1000 keyring   _ses: 1',
	`1d2e3f40 I--Q---     1 perm 3f010000  1000  1000 user      keyring-rs:${NODE_ID}@ever-works-node: 43`
].join('\n');
const PROC_KEYS_WITHOUT_ENTRY = '0b6c5a1e I--Q---     4 perm 3f030000  1000  1000 keyring   _ses: 1';

describe('saveConfig: never move the credential somewhere the service cannot read', () => {
	it('keeps the secret in the file when the keychain accepts a write but cannot read it back', async () => {
		const { fs, files } = memoryFs();
		const { logger, entries } = capturingLogger();
		const kc = keychain({ readBack: false });

		await saveConfig(fs, CONFIG, config({ secretStorage: undefined }), {
			secrets: kc.store,
			logger,
			moveToKeychain: true
		});

		expect(onDisk(files)).toMatchObject({ secret: SECRET, secretStorage: 'file' });
		expect(kc.entries.size).toBe(0);
		expect(entries.filter((entry) => entry.level === 'warn' && /read it back/.test(entry.message))).toHaveLength(1);
	});

	it('keeps the secret in the file when the keychain is session-scoped', async () => {
		const { fs, files } = memoryFs();
		const { logger, entries } = capturingLogger();
		const kc = keychain({ sessionScoped: true });

		await saveConfig(fs, CONFIG, config({ secretStorage: undefined }), {
			secrets: kc.store,
			logger,
			moveToKeychain: true
		});

		expect(onDisk(files)).toMatchObject({ secret: SECRET, secretStorage: 'file' });
		expect(kc.entries.size).toBe(0);
		expect(entries.filter((entry) => entry.level === 'warn' && /login session/.test(entry.message))).toHaveLength(
			1
		);
	});

	it('a CLI save of a file-backed config keeps `file` even when a keychain works', async () => {
		const { fs, files } = memoryFs();
		const kc = keychain();

		await saveConfig(fs, CONFIG, config({ secretStorage: 'file', paused: true }), { secrets: kc.store });

		expect(onDisk(files)).toMatchObject({ secret: SECRET, secretStorage: 'file', paused: true });
		expect(kc.entries.size).toBe(0);
	});

	it('an explicit move (enroll, --move-credential-to-keychain) still uses a working keychain', async () => {
		const { fs, files } = memoryFs();
		const kc = keychain();

		await saveConfig(fs, CONFIG, config({ secretStorage: 'file' }), { secrets: kc.store, moveToKeychain: true });

		expect(onDisk(files)).toMatchObject({ secret: '', secretStorage: 'keychain' });
		expect(kc.entries.get(NODE_ID)).toBe(SECRET);
	});

	it('a new config (no storage recorded yet) goes to a working keychain', async () => {
		const { fs, files } = memoryFs();
		const kc = keychain();

		await saveConfig(fs, CONFIG, config({ secretStorage: undefined }), { secrets: kc.store });

		expect(onDisk(files)).toMatchObject({ secret: '', secretStorage: 'keychain' });
	});

	it('keeps the secret in the file when the write reads back but sits in the kernel keyring', async () => {
		const { fs, files } = memoryFs();
		const { logger, entries } = capturingLogger();
		const kc = keychain({ kernelKeyring: true });

		await saveConfig(fs, CONFIG, config({ secretStorage: undefined }), {
			secrets: kc.store,
			logger,
			moveToKeychain: true
		});

		expect(onDisk(files)).toMatchObject({ secret: SECRET, secretStorage: 'file' });
		expect(kc.entries.size).toBe(0);
		expect(entries.filter((entry) => entry.level === 'warn' && /login session/.test(entry.message))).toHaveLength(
			1
		);
		expect(entries.some((entry) => entry.message.includes(SECRET))).toBe(false);
	});

	it('moves a keychain config whose entry sits in this shell’s kernel keyring back into the file', async () => {
		const { fs, files } = memoryFs();
		const kc = keychain({ kernelKeyring: true, seed: { [NODE_ID]: SECRET } });

		await saveConfig(fs, CONFIG, config({ secretStorage: 'keychain', paused: true }), { secrets: kc.store });

		expect(onDisk(files)).toMatchObject({ secret: SECRET, secretStorage: 'file', paused: true });
		expect(kc.entries.size).toBe(0);
	});

	it('enroll on Linux with a session bus but no Secret Service (the SDK fell back to keyutils) keeps `file`', async () => {
		const { fs, files } = memoryFs();
		const { logger, entries } = capturingLogger();
		const sdk = fakeKeyringModule();
		const store = createKeychainSecretStore(sdk.keyring, {
			...linuxWithSessionBus,
			readKernelKeys: () => PROC_KEYS_WITH_ENTRY
		});
		expect(store.sessionScoped).toBe(false);

		await saveConfig(fs, CONFIG, config(), { secrets: store, logger, moveToKeychain: true });

		expect(onDisk(files)).toMatchObject({ secret: SECRET, secretStorage: 'file' });
		expect(sdk.entries.size).toBe(0);
		expect(entries.filter((entry) => entry.level === 'warn' && /login session/.test(entry.message))).toHaveLength(
			1
		);
	});

	it('enroll on Linux with a real Secret Service (nothing in the kernel keyring) uses the keychain', async () => {
		const { fs, files } = memoryFs();
		const sdk = fakeKeyringModule();
		const store = createKeychainSecretStore(sdk.keyring, {
			...linuxWithSessionBus,
			readKernelKeys: () => PROC_KEYS_WITHOUT_ENTRY
		});

		await saveConfig(fs, CONFIG, config(), { secrets: store, moveToKeychain: true });

		expect(onDisk(files)).toMatchObject({ secret: '', secretStorage: 'keychain' });
		expect(sdk.entries.get(`ever-works-node/${NODE_ID}`)).toBe(SECRET);
	});
});

describe('loadConfig: self-heal from the last good copy', () => {
	const keychainConfig = `${JSON.stringify({ ...config(), secret: '', secretStorage: 'keychain' }, null, '\t')}\n`;
	const inlineConfig = `${JSON.stringify(config(), null, '\t')}\n`;

	it('uses the inline secret in <config>.bak when the keychain no longer has it, and writes it back', async () => {
		const { fs, files } = memoryFs({ [CONFIG]: keychainConfig, [BACKUP]: inlineConfig });
		const { logger, entries } = capturingLogger();

		const loaded = await loadConfig(fs, CONFIG, { secrets: keychain().store, logger });

		expect(loaded).toMatchObject({ secret: SECRET, secretStorage: 'file' });
		expect(onDisk(files)).toMatchObject({ secret: SECRET, secretStorage: 'file' });
		expect(entries.some((entry) => entry.level === 'warn' && entry.message.includes(BACKUP))).toBe(true);
		expect(entries.some((entry) => entry.level === 'error')).toBe(false);
	});

	it('recovers when no keychain is available at all (the service runs with it disabled)', async () => {
		const { fs, files } = memoryFs({ [CONFIG]: keychainConfig, [BACKUP]: inlineConfig });

		const loaded = await loadConfig(fs, CONFIG, { secrets: null });

		expect(loaded).toMatchObject({ secret: SECRET, secretStorage: 'file' });
		expect(onDisk(files)).toMatchObject({ secret: SECRET, secretStorage: 'file' });
	});

	it('does not use a backup that belongs to another node, or that holds no secret', async () => {
		const other = `${JSON.stringify(config({ nodeId: 'other-node' }), null, '\t')}\n`;
		const blank = `${JSON.stringify({ ...config(), secret: '', secretStorage: 'keychain' }, null, '\t')}\n`;

		for (const backup of [other, blank]) {
			const { fs, files } = memoryFs({ [CONFIG]: keychainConfig, [BACKUP]: backup });
			await expect(loadConfig(fs, CONFIG, { secrets: null })).resolves.toBeNull();
			expect(onDisk(files)).toMatchObject({ secret: '', secretStorage: 'keychain' });
		}
	});

	it('writes a recovered credential back with this host’s owner-only protection when no platform is passed', async () => {
		const { fs } = memoryFs({ [CONFIG]: keychainConfig, [BACKUP]: inlineConfig });
		const chmod = vi.fn(async () => undefined);
		const restrict = vi.fn(async () => undefined);

		await loadConfig({ ...fs, chmod, restrict }, CONFIG, { secrets: null });

		if (process.platform === 'win32') {
			expect(restrict).toHaveBeenCalledWith(CONFIG);
		} else {
			expect(chmod).toHaveBeenCalled();
			expect(restrict).not.toHaveBeenCalled();
		}
	});

	it('unenroll erases the last good copy before the keychain entry, so a crash cannot leave it to recover from', async () => {
		const { fs, files } = memoryFs({ [CONFIG]: keychainConfig, [BACKUP]: inlineConfig });
		const order: string[] = [];
		const kc = keychain({ seed: { [NODE_ID]: SECRET } });
		const store: SecretStore = {
			...kc.store,
			delete: async (account) => {
				order.push(`keychain:${account}`);
				kc.entries.delete(account);
			}
		};
		const remove = async (filePath: string) => {
			order.push(filePath);
			files.delete(filePath);
		};

		await clearConfig({ ...fs, remove }, CONFIG, config({ secretStorage: 'keychain' }), { secrets: store });

		expect(order).toEqual([BACKUP, `keychain:${NODE_ID}`, CONFIG]);
		expect(files.size).toBe(0);
	});

	it('prefers the keychain when it has the credential', async () => {
		const { fs } = memoryFs({ [CONFIG]: keychainConfig, [BACKUP]: inlineConfig });
		const kc = keychain({ seed: { [NODE_ID]: 'from-keychain' } });

		await expect(loadConfig(fs, CONFIG, { secrets: kc.store })).resolves.toMatchObject({
			secret: 'from-keychain',
			secretStorage: 'keychain'
		});
	});
});

describe('isSessionScopedKeychain', () => {
	const none = () => false;

	it('is true on Linux with no D-Bus session bus (kernel session keyring only)', () => {
		expect(isSessionScopedKeychain({ platform: 'linux', env: {}, uid: 1000, pathExists: none })).toBe(true);
	});

	it('is false on Linux with a session bus, by env or by socket', () => {
		expect(
			isSessionScopedKeychain({
				platform: 'linux',
				env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
				uid: 1000,
				pathExists: none
			})
		).toBe(false);
		expect(
			isSessionScopedKeychain({
				platform: 'linux',
				env: {},
				uid: 1000,
				pathExists: (path) => path === '/run/user/1000/bus'
			})
		).toBe(false);
	});

	it('is false on macOS and Windows', () => {
		for (const platform of ['darwin', 'win32']) {
			expect(isSessionScopedKeychain({ platform, env: {}, uid: 1000, pathExists: none })).toBe(false);
		}
	});

	it('is false with a session bus even when no Secret Service answers on it (the write check covers that)', () => {
		expect(isSessionScopedKeychain(linuxWithSessionBus)).toBe(false);
	});

	it('is carried by the keychain store it builds', () => {
		const keyring = { Entry: class {} as never };
		expect(
			createKeychainSecretStore(keyring, { platform: 'linux', env: {}, uid: 1000, pathExists: none })
				.sessionScoped
		).toBe(true);
	});
});

describe('isInKernelKeyring: where the write really landed', () => {
	it('is true on Linux when /proc/keys lists the entry for this node', () => {
		expect(isInKernelKeyring(NODE_ID, { platform: 'linux', readKernelKeys: () => PROC_KEYS_WITH_ENTRY })).toBe(
			true
		);
	});

	it('is false on Linux when /proc/keys does not list it (a Secret Service holds it)', () => {
		expect(isInKernelKeyring(NODE_ID, { platform: 'linux', readKernelKeys: () => PROC_KEYS_WITHOUT_ENTRY })).toBe(
			false
		);
		expect(
			isInKernelKeyring('another-node', { platform: 'linux', readKernelKeys: () => PROC_KEYS_WITH_ENTRY })
		).toBe(false);
	});

	it('is true on Linux when /proc/keys cannot be read: nothing proves the service can read the entry', () => {
		expect(isInKernelKeyring(NODE_ID, { platform: 'linux', readKernelKeys: () => null })).toBe(true);
	});

	it('is false on macOS and Windows, without reading anything', () => {
		const readKernelKeys = vi.fn(() => PROC_KEYS_WITH_ENTRY);
		for (const platform of ['darwin', 'win32']) {
			expect(isInKernelKeyring(NODE_ID, { platform, readKernelKeys })).toBe(false);
		}
		expect(readKernelKeys).not.toHaveBeenCalled();
	});
});
