import { createServer, type Server } from 'node:net';

/**
 * Fenced VM (FL-21) — the host canary (FR-22): a short-lived TCP listener on
 * every address of this host (IPv4 and, where possible, IPv6). The guest is
 * asked to connect to it; any connection the host accepts from the VM's side
 * is a hole, whatever the guest reports. It answers nothing and closes each
 * connection at once.
 */

export interface Canary {
	port: number;
	/** Remote addresses of the connections accepted so far. */
	hits(): string[];
	close(): Promise<void>;
}

function listen(server: Server, port: number, host: string, ipv6Only: boolean): Promise<number> {
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen({ port, host, ipv6Only }, () => {
			server.off('error', reject);
			const addr = server.address();
			resolve(typeof addr === 'object' && addr ? addr.port : port);
		});
	});
}

export async function startCanary(): Promise<Canary> {
	const hits: string[] = [];
	const onConnection = (s: import('node:net').Socket) => {
		hits.push(s.remoteAddress ?? 'unknown');
		s.destroy();
	};
	const v4 = createServer(onConnection);
	const port = await listen(v4, 0, '0.0.0.0', false);
	const servers: Server[] = [v4];
	const v6 = createServer(onConnection);
	try {
		await listen(v6, port, '::', true);
		servers.push(v6);
	} catch {
		v6.close();
	}
	return {
		port,
		hits: () => [...hits],
		close: () => Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r())))).then(() => undefined)
	};
}
