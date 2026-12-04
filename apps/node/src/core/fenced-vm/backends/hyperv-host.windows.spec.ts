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
		// This process serves the pipe; its command line carries the script it runs.
		const self = basename(process.argv[1] ?? 'node');

		it('relays both ways when the expected process serves the pipe', async () => {
			const line = await connectSerial('relay', () => hypervSerialSocket(pipeName, self, 'node.exe'));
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

		it('refuses a pipe served by any other process (a squatter posing as the guest)', async () => {
			await expect(connectSerial('relay', () => hypervSerialSocket(pipeName, self, 'vmwp.exe'))).rejects.toThrow(
				/served by node\.exe/
			);
		}, 60_000);

		it('refuses the right program serving another VM', async () => {
			await expect(
				connectSerial('relay', () => hypervSerialSocket(pipeName, '0f1e2d3c-not-this-process', 'node.exe'))
			).rejects.toThrow(/not the worker process of this VM/);
		}, 60_000);
	});

	describe('inspect-root / check-ancestors on real permissions', () => {
		const runner = createCommandRunner();
		let me = '';
		let base = '';
		let root = '';
		beforeAll(() => {
			me = ps('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value');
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
		}, 60_000);
	});
});
