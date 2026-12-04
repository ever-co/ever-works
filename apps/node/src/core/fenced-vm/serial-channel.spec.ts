import { createServer, connect, type Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import { connectSerial, guestMessage, sanitizeGuestLine } from './serial-channel';

describe('the serial line (FL-21 FR-13)', () => {
	it('strips control characters and ANSI escapes', () => {
		expect(sanitizeGuestLine('\u001b[0;32m OK \u001b[0m\u0007x')).toBe(' OK x');
		expect(sanitizeGuestLine('a'.repeat(900))).toHaveLength(500);
	});

	it('keeps only EWF lines', () => {
		expect(guestMessage('[  OK  ] Reached target')).toBeNull();
		expect(guestMessage('\u001b[2JEWF NEED-TOKEN\r')).toBe('NEED-TOKEN');
		// Only at the start: a console message that carries "EWF " in the middle is noise.
		expect(guestMessage('[ 12.3] segfault in EWF TOKEN-x')).toBeNull();
	});

	it('exchanges lines with the guest end', async () => {
		let guest: Socket | null = null;
		const received: string[] = [];
		const server = createServer((s) => {
			guest = s;
			s.setEncoding('utf8');
			s.on('data', (d: string) => received.push(...d.split('\n').filter(Boolean)));
			s.write('kernel noise\r\nEWF START office-vm\nEWF NEED');
			setTimeout(() => s.write('-TOKEN\n'), 20);
		});
		await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
		const port = (server.address() as { port: number }).port;
		const line = await connectSerial('ignored', () => connect(port, '127.0.0.1'));
		try {
			expect(await line.waitFor((l) => l.startsWith('START'), 2000)).toBe('START office-vm');
			expect(await line.waitFor((l) => l === 'NEED-TOKEN', 2000)).toBe('NEED-TOKEN');
			expect(await line.waitFor((l) => l === 'never', 50)).toBeNull();
			(guest as Socket | null)?.write('EWF A\nEWF B\n');
			await new Promise((r) => setTimeout(r, 30));
			expect(line.drop((l) => l === 'A')).toEqual(['A']);
			expect(await line.waitFor(() => true, 500)).toBe('B');
			await line.send('TOKEN abc');
			await expect(line.send('TWO\nLINES')).rejects.toThrow();
			await new Promise((r) => setTimeout(r, 50));
			expect(received).toEqual(['TOKEN abc']);
		} finally {
			line.close();
			(guest as Socket | null)?.destroy();
			server.close();
		}
	});
});
