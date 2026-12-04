import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCommandRunner } from '../../../node-io';
import { hypervSerialSocket } from '../node-io';
import { connectSerial } from '../serial-channel';
import { runHypervOp } from './hyperv';

/**
 * Windows only, no elevation needed: the parts of the Hyper-V backend that protect the HOST, run for real.
 *  - the serial relay refuses a pipe that is not served by the expected process (here this test's own node.exe
 *    stands in for the VM's vmwp.exe);
 *  - `inspect-root` / `check-ancestors` judge real Windows permissions (the specs add their own user to the trusted
 *    set through `extraTrusted`, which production never passes, because only an elevated run can set Administrators
 *    as owner).
 */
describe.skipIf(process.platform !== 'win32')('Hyper-V host protections (real Windows)', () => {
	const ps = (script: string) =>
		execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
			encoding: 'utf8'
		}).trim();

	let me = '';
	beforeAll(() => {
		me = ps('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value');
	});

	describe('serial relay: GetNamedPipeServerProcessId must name the VM worker', () => {
		const pipeName = `ewvm-spec-${process.pid}-${Date.now()}`;
		const received: string[] = [];
		let server: Server;
		beforeAll(async () => {
			server = createServer((sock: Socket) => {
				sock.write('boot noise\nEWF hello\n');
				sock.on('data', (d) => received.push(d.toString()));
			});
			await new Promise<void>((resolve) => server.listen(`\\\\.\\pipe\\${pipeName}`, resolve));
		});
		afterAll(() => {
			server.close();
		});
		// This process serves the pipe: its program, its account, and its command line (which carries its script)
		// stand in for vmwp.exe, the VM's account and the VM Id.
		const self = basename(process.argv[1] ?? 'node');
		const asSelf = () => [{ exe: process.execPath, owner: me, needle: self }];

		it('relays both ways when the expected process serves the pipe', async () => {
			const line = await connectSerial('relay', () => hypervSerialSocket(pipeName, 'unused', asSelf()));
			try {
				expect(await line.waitFor((l) => l === 'hello', 30_000)).toBe('hello');
				await line.send('PING');
				for (let i = 0; i < 100 && !received.join('').includes('PING\n'); i++)
					await new Promise((r) => setTimeout(r, 100));
				expect(received.join('')).toContain('PING\n');
			} finally {
				line.close();
			}
		}, 60_000);

		it('refuses a pipe served by any other program (a squatter posing as the guest)', async () => {
			await expect(
				connectSerial('relay', () =>
					hypervSerialSocket(pipeName, 'unused', [
						{ exe: 'C:\\Windows\\System32\\vmwp.exe', owner: me, needle: '' }
					])
				)
			).rejects.toThrow(/served by .*node\.exe/i);
		}, 60_000);

		it('refuses the right program running under another account (a copied name and command line are not enough)', async () => {
			await expect(
				connectSerial('relay', () =>
					hypervSerialSocket(pipeName, 'unused', [
						{ exe: process.execPath, owner: 'S-1-5-83-1-1-2-3-4', needle: '' }
					])
				)
			).rejects.toThrow(/not the worker process of this VM/);
		}, 60_000);

		it('refuses the right program serving another VM', async () => {
			await expect(
				connectSerial('relay', () =>
					hypervSerialSocket(pipeName, 'unused', [
						{ exe: process.execPath, owner: me, needle: '0f1e2d3c-not-this-process' }
					])
				)
			).rejects.toThrow(/not the worker process of this VM/);
		}, 60_000);
	});

	describe('inspect-root / check-ancestors on real permissions', () => {
		const runner = createCommandRunner();
		let base = '';
		let root = '';
		beforeAll(() => {
			base = mkdtempSync(join(tmpdir(), 'ewvm-root-spec-'));
			root = join(base, 'VMs');
			mkdirSync(root);
			// What make-root sets, plus this user (who owns it here, unelevated).
			ps(
				`$sd = New-Object System.Security.AccessControl.DirectorySecurity; ` +
					`$sd.SetSecurityDescriptorSddlForm('D:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;RC;;;OW)(A;OICI;FA;;;${me})'); ` +
					`Set-Acl -LiteralPath '${root}' -AclObject $sd`
			);
			mkdirSync(join(root, 'office-vm'));
			writeFileSync(join(root, 'office-vm', 'state.json'), '{}');
		});
		afterAll(() => {
			try {
				rmdirSync(join(root, 'link'));
			} catch {
				/* not made */
			}
			rmSync(base, { recursive: true, force: true });
		});
		const inspect = () =>
			runHypervOp<{ findings: string[] }>(runner, 'inspect-root', { root, extraTrusted: [me] }, 60_000);

		it('a root with only the trusted entries passes', async () => {
			expect((await inspect()).findings).toEqual([]);
		}, 60_000);

		it('anyone else with access is a finding (with only Administrators + SYSTEM trusted, so is this user)', async () => {
			const strict = await runHypervOp<{ findings: string[] }>(runner, 'inspect-root', { root }, 60_000);
			expect(strict.findings.join('\n')).toContain(`gives access to ${me}`);
			execFileSync('icacls', [join(root, 'office-vm', 'state.json'), '/grant', '*S-1-1-0:(R)']);
			expect((await inspect()).findings.join('\n')).toContain('state.json gives access to S-1-1-0');
			execFileSync('icacls', [join(root, 'office-vm', 'state.json'), '/remove', '*S-1-1-0']);
		}, 60_000);

		it('what Hyper-V adds besides the VM account is not a finding: a capability SID, an inherit-only CREATOR OWNER', async () => {
			const dir = join(root, 'office-vm');
			const cap =
				"(New-Object System.Security.Principal.SecurityIdentifier 'S-1-15-3-1024-2268835264-3721307629-241982045-173645152-1490879176-104643441-2915960892-1612460704')";
			const co = "(New-Object System.Security.Principal.SecurityIdentifier 'S-1-3-0')";
			ps(
				`$a = Get-Acl -LiteralPath '${dir}'; ` +
					`$a.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule(${cap}, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))); ` +
					`$a.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule(${co}, 'FullControl', 'ContainerInherit, ObjectInherit', 'InheritOnly', 'Allow'))); ` +
					`Set-Acl -LiteralPath '${dir}' -AclObject $a`
			);
			try {
				expect((await inspect()).findings).toEqual([]);
				// (A CREATOR OWNER entry that is not inherit-only cannot exist: Windows rewrites it to the owner's SID.)
			} finally {
				ps(
					`$a = Get-Acl -LiteralPath '${dir}'; $a.PurgeAccessRules(${cap}); $a.PurgeAccessRules(${co}); Set-Acl -LiteralPath '${dir}' -AclObject $a`
				);
			}
		}, 60_000);

		it("a VM's own account (Hyper-V grants it its disk) is not a finding", async () => {
			// By SID object: no account of that VM exists here for icacls to look up.
			const file = join(root, 'office-vm', 'state.json');
			const vmSid = "(New-Object System.Security.Principal.SecurityIdentifier 'S-1-5-83-1-1-2-3-4')";
			ps(
				`$a = Get-Acl -LiteralPath '${file}'; ` +
					`$a.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule(${vmSid}, 'Read, Write', 'Allow'))); ` +
					`Set-Acl -LiteralPath '${file}' -AclObject $a`
			);
			try {
				expect((await inspect()).findings).toEqual([]);
			} finally {
				ps(
					`$a = Get-Acl -LiteralPath '${file}'; $a.PurgeAccessRules(${vmSid}); Set-Acl -LiteralPath '${file}' -AclObject $a`
				);
			}
		}, 60_000);

		it('a link inside the root is a finding', async () => {
			const target = mkdtempSync(join(tmpdir(), 'ewvm-link-target-'));
			try {
				execFileSync('cmd.exe', ['/c', 'mklink', '/J', join(root, 'link'), target]);
				expect((await inspect()).findings.join('\n')).toContain('link is a link');
			} finally {
				rmdirSync(join(root, 'link'));
				rmSync(target, { recursive: true, force: true });
			}
		}, 60_000);

		it('uncompress switches NTFS compression off for the root and what is in it', async () => {
			const dir = join(base, 'compressed');
			mkdirSync(dir);
			execFileSync('compact.exe', ['/c', dir, '/q']);
			writeFileSync(join(dir, 'disk.vhd'), Buffer.alloc(64 * 1024, 1));
			const attrs = () => ps(`(Get-Item -LiteralPath '${join(dir, 'disk.vhd')}').Attributes.ToString()`);
			expect(attrs()).toContain('Compressed');
			const r = await runHypervOp<{ compressed: boolean }>(runner, 'uncompress', { root: dir }, 60_000);
			expect(r.compressed).toBe(false);
			expect(attrs()).not.toContain('Compressed');
		}, 60_000);

		it('make-root reads its own parameters (unelevated it can only fail at setting Administrators as owner)', async () => {
			const fresh = join(base, 'new-parent', 'VMs');
			const r = runHypervOp(runner, 'make-root', { root: fresh }, 60_000);
			// Elevated, the root is made; here the owner is refused. What must never happen is a missing path.
			await expect(r).rejects.toThrow(/owner|security identifier|unauthorized|denied/i);
			await expect(r).rejects.not.toThrow(/empty string/);
		}, 60_000);

		it('a folder above the root that a user owns is a finding; C:\\ProgramData is not', async () => {
			const mine = await runHypervOp<{ findings: string[] }>(
				runner,
				'check-ancestors',
				{ paths: [base] },
				60_000
			);
			expect(mine.findings.join('\n')).toContain(`${base} belongs to`);
			const pd = await runHypervOp<{ findings: string[] }>(
				runner,
				'check-ancestors',
				{ paths: [process.env.ProgramData ?? 'C:\\ProgramData'] },
				60_000
			);
			expect(pd.findings).toEqual([]);
			const drive = await runHypervOp<{ findings: string[] }>(
				runner,
				'check-ancestors',
				{ paths: [`${process.env.SystemDrive ?? 'C:'}\\`] },
				60_000
			);
			expect(drive.findings).toEqual([]);
		}, 60_000);
	});
});
