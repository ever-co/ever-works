import { connect } from 'node:net';
import { FencedVmError } from './policy';

/**
 * Fenced VM (FL-21) — the host end of the guest's serial line (FR-13): a
 * QEMU unix socket on Linux/macOS, a Hyper-V named pipe on Windows. Text
 * lines only. The host acts on `EWF ` lines and nothing else, and strips
 * control characters before anything reaches a terminal or a log.
 */

export interface SerialLine {
	send(line: string): Promise<void>;
	/**
	 * The next line that satisfies `match` (a PURE predicate), consumed; null after `timeoutMs`. Lines that do
	 * not match stay queued for a later call.
	 */
	waitFor(match: (line: string) => boolean, timeoutMs: number): Promise<string | null>;
	/** Remove (and return) every queued line that satisfies `match`. */
	drop(match: (line: string) => boolean): string[];
	/** Every line (sanitized, `EWF ` lines only) as it arrives. */
	onLine(listener: ((line: string) => void) | null): void;
	close(): void;
	readonly closed: boolean;
}

const MAX_LINE = 500;

/** Strip C0/C1 controls and ANSI escapes; cap the length. */
export function sanitizeGuestLine(line: string): string {
	return line
		.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
		.replace(/\u001b[@-Z\\-_]/g, '')
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
		.slice(0, MAX_LINE);
}

/**
 * A line that STARTS with `EWF ` → the rest; anything else (firmware, kernel, systemd console noise, or a
 * console message that broke into the middle of a line) → null. Anchored on purpose: a kernel message can
 * carry text a guest process chose (a crashing program's name).
 */
export function guestMessage(raw: string): string | null {
	const clean = sanitizeGuestLine(raw).trimStart();
	return clean.startsWith('EWF ') ? clean.slice(4).trim() : null;
}

/** What `connectSerial` needs of a connection: a `net.Socket`, or the Hyper-V relay (`hypervSerialSocket`). */
export interface SerialSocket {
	setEncoding(encoding: BufferEncoding): unknown;
	on(event: 'data', listener: (chunk: string) => void): unknown;
	on(event: 'close', listener: () => void): unknown;
	once(event: 'error', listener: (error: Error) => void): unknown;
	once(event: 'connect', listener: () => void): unknown;
	write(data: string, cb: (err?: Error | null) => void): unknown;
	destroy(): unknown;
}

export type SocketFactory = (path: string) => SerialSocket;

export function connectSerial(path: string, factory: SocketFactory = (p) => connect(p)): Promise<SerialLine> {
	return new Promise((resolve, reject) => {
		const sock = factory(path);
		let buffer = '';
		let closed = false;
		let connected = false;
		const queue: string[] = [];
		const waiters: Array<{ match: (l: string) => boolean; done: (l: string | null) => void }> = [];
		let listener: ((line: string) => void) | null = null;
		const deliver = (line: string) => {
			listener?.(line);
			const w = waiters.findIndex((x) => x.match(line));
			if (w >= 0) {
				waiters.splice(w, 1)[0].done(line);
				return;
			}
			queue.push(line);
			if (queue.length > 1000) queue.shift();
		};
		sock.setEncoding('utf8');
		sock.on('data', (chunk: string) => {
			buffer += chunk;
			let nl: number;
			while ((nl = buffer.search(/[\r\n]/)) >= 0) {
				const raw = buffer.slice(0, nl);
				buffer = buffer.slice(nl + 1);
				const msg = guestMessage(raw);
				if (msg !== null && msg.length > 0) deliver(msg);
			}
			if (buffer.length > 64 * 1024) buffer = buffer.slice(-MAX_LINE);
		});
		const finish = () => {
			closed = true;
			for (const w of waiters.splice(0)) w.done(null);
		};
		sock.on('close', finish);
		sock.once('error', (error) => {
			if (!connected) {
				reject(new FencedVmError('serial', `cannot open the VM's serial line ${path}: ${error.message}`));
			}
			finish();
		});
		const api: SerialLine = {
			get closed() {
				return closed;
			},
			send(line) {
				if (/[\r\n]/.test(line)) return Promise.reject(new FencedVmError('serial', 'one line at a time'));
				return new Promise((res, rej) => sock.write(`${line}\n`, (err) => (err ? rej(err) : res())));
			},
			waitFor(match, timeoutMs) {
				const i = queue.findIndex(match);
				if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
				if (closed) return Promise.resolve(null);
				return new Promise((res) => {
					const entry = {
						match,
						done: (l: string | null) => {
							clearTimeout(timer);
							res(l);
						}
					};
					const timer = setTimeout(() => {
						const k = waiters.indexOf(entry);
						if (k >= 0) waiters.splice(k, 1);
						res(null);
					}, timeoutMs);
					waiters.push(entry);
				});
			},
			drop(match) {
				const out: string[] = [];
				for (let i = queue.length - 1; i >= 0; i--) if (match(queue[i])) out.unshift(...queue.splice(i, 1));
				return out;
			},
			onLine(l) {
				listener = l;
			},
			close() {
				closed = true;
				sock.destroy();
			}
		};
		sock.once('connect', () => {
			connected = true;
			resolve(api);
		});
	});
}
