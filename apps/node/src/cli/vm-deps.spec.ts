import { chmodSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readSecretFile } from './vm-deps';

const posix = process.platform !== 'win32';

describe('readSecretFile (the token file a root process reads)', () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'ewvm-secret-'));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it('answers null while the file does not exist yet', async () => {
		expect(await readSecretFile(process.platform, join(dir, 'missing'))).toBeNull();
	});

	it('reads once, trims, and deletes the file', async () => {
		const f = join(dir, 'token');
		writeFileSync(f, 'tok_0123456789abcdef\n', { mode: 0o600 });
		expect(await readSecretFile(process.platform, f)).toBe('tok_0123456789abcdef');
		expect(existsSync(f)).toBe(false);
	});

	it('refuses an empty file', async () => {
		const f = join(dir, 'empty');
		writeFileSync(f, '\n', { mode: 0o600 });
		await expect(readSecretFile(process.platform, f)).rejects.toThrow(/is empty/);
	});

	it.runIf(posix)('refuses a file others can read, and leaves it in place', async () => {
		const f = join(dir, 'open');
		writeFileSync(f, 'tok_0123456789abcdef');
		chmodSync(f, 0o644);
		await expect(readSecretFile(process.platform, f)).rejects.toThrow(/readable by other users/);
		expect(existsSync(f)).toBe(true);
	});

	it.runIf(posix)('never follows a symbolic link', async () => {
		const target = join(dir, 'real');
		writeFileSync(target, 'tok_0123456789abcdef', { mode: 0o600 });
		const link = join(dir, 'link');
		symlinkSync(target, link);
		await expect(readSecretFile(process.platform, link)).rejects.toThrow(/symbolic link/);
		expect(existsSync(target)).toBe(true);
	});
});
