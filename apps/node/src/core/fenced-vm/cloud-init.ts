import { randomBytes } from 'node:crypto';
import { guestKitFiles, serialDevice, type GuestKitConfig } from './guest-kit';
import type { VmNetwork } from './state';

/**
 * Fenced VM (FL-21) — the three NoCloud documents of the seed disc (plan
 * §4.5). No secret goes in here (FR-14): the enrollment token reaches the
 * guest only over the serial line, later.
 *
 * `users: []` matters: without it cloud-init creates the image's default user
 * with passwordless sudo (FR-16).
 */

export interface GuestConfig extends GuestKitConfig {
	hostname: string;
	network: VmNetwork;
}

function b64(text: string): string {
	return Buffer.from(text, 'utf8').toString('base64');
}

export function userData(cfg: GuestConfig): string {
	const tty = serialDevice(cfg.arch);
	const files = guestKitFiles(cfg)
		.map(
			(f) =>
				`  - path: ${f.path}\n    owner: root:root\n    permissions: '${f.permissions}'\n    encoding: b64\n    content: ${b64(f.content)}`
		)
		.join('\n');
	return `#cloud-config
# Ever Works fenced VM (FL-21): no login, no SSH, no default user; setup talks to the host over ${tty} only.
users: []
disable_root: true
ssh_pwauth: false
package_update: true
package_upgrade: false
packages: [nftables, curl, ca-certificates, xz-utils, git, iproute2]
bootcmd:
  - [systemctl, mask, --now, serial-getty@${tty}.service]
  - [sh, -c, 'systemctl disable --now ssh.service ssh.socket >/dev/null 2>&1 || true']
write_files:
${files}
runcmd:
  - [systemctl, daemon-reload]
  - [systemctl, enable, ever-works-vm-setup.service, ever-works-vm-agent.service]
  - [systemctl, start, --no-block, ever-works-vm-setup.service]
`;
}

export function metaData(
	cfg: Pick<GuestConfig, 'vmName' | 'hostname'>,
	nonce: string = randomBytes(4).toString('hex')
): string {
	return `instance-id: ewvm-${cfg.vmName}-${nonce}\nlocal-hostname: ${cfg.hostname}\n`;
}

export function networkConfig(cfg: Pick<GuestConfig, 'network'>): string {
	const n = cfg.network;
	const dns = `[${n.dns.join(', ')}]`;
	const head = `version: 2\nethernets:\n  eth0:\n    match:\n      macaddress: "${n.mac.toLowerCase()}"\n    set-name: eth0\n    dhcp6: false\n`;
	if (n.guestIp && n.prefix !== null) {
		return (
			head +
			`    dhcp4: false\n    addresses: [${n.guestIp}/${n.prefix}]\n` +
			`    routes:\n      - to: default\n        via: ${n.gateway}\n` +
			`    nameservers:\n      addresses: ${dns}\n`
		);
	}
	return (
		head +
		`    dhcp4: true\n    dhcp4-overrides:\n      use-dns: false\n    nameservers:\n      addresses: ${dns}\n`
	);
}

/** A locally administered unicast MAC in QEMU's `52:54:00` space. */
export function randomQemuMac(bytes: Buffer = randomBytes(3)): string {
	return ['52', '54', '00', ...[...bytes.subarray(0, 3)].map((b) => b.toString(16).padStart(2, '0'))].join(':');
}
