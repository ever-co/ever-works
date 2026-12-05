import { describe, expect, it } from 'vitest';
import { loadConfig, saveConfig, type ConfigFileSystem } from './config-store';
import { createLogger, type LogEntry } from './logger';
import { createKeychainSecretStore, isSessionScopedKeychain, type SecretStore } from './secret-store';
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

function keychain(options: { readBack?: boolean; sessionScoped?: boolean; seed?: Record<string, string> } = {}) {
	const entries = new Map<string, string>(Object.entries(options.seed ?? {}));
	const store: SecretStore = {
		label: 'OS keychain',
		...(options.sessionScoped ? { sessionScoped: true } : {}),
		get: async (account) => (options.readBack === false ? null : (entries.get(account) ?? null)),
		set: async (account, secret) => void entries.set(account, secret),
		delete: async (account) => void entries.delete(account)
	};
	return { store, entries };
}

const onDisk = (files: Map<string, string>, path = CONFIG) => JSON.parse(files.get(path) ?? '{}') as NodeConfig;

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
		expect(entries.filter((entry) => entry.level === 'warn' && /login session/.test(entry.message))).toHaveLength(1);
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

	it('is carried by the keychain store it builds', () => {
		const keyring = { Entry: class {} as never };
		expect(
			createKeychainSecretStore(keyring, { platform: 'linux', env: {}, uid: 1000, pathExists: none })
				.sessionScoped
		).toBe(true);
	});
});
