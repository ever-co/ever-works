import type { FencedVmErrorCode } from './policy';
import type { VmArch, VmBackendId, VmNetwork, VmState } from './state';

/**
 * Fenced VM (FL-21) — what every host backend provides (plan §4.8). The
 * `vm` commands drive these steps; the backend owns the hypervisor and the
 * host-enforced fence.
 */

export interface HostProblem {
	code: FencedVmErrorCode;
	message: string;
	/** The exact command or step that fixes it, when there is one. */
	fix?: string;
}

export interface HostCheck {
	ok: boolean;
	problems: HostProblem[];
	/** Human facts for the report (versions, free space, firmware path). */
	facts: string[];
}

export interface HostNetworkFacts {
	/** Every address of this host (IPv4 and IPv6, loopback excluded). */
	addresses: string[];
	/** Default gateway(s): the LAN router. */
	gateways: string[];
	/** DNS servers the host uses. */
	dns: string[];
}

export type VmRunState = 'running' | 'stopped' | 'missing' | 'unknown';

export interface FencedVmBackend {
	readonly id: VmBackendId;
	readonly arch: VmArch;
	/** Create the VM root and lock it down before anything is written there (Windows: Administrators + SYSTEM). */
	prepareRoot(root: string): Promise<void>;
	/** Where a VM's disk lives inside its folder. */
	diskPathFor(dir: string): string;
	/** Hyper-V: host services reachable over hv_sock, which port ACLs do not see (doctor lists them). */
	guestCommunicationServices?(): Promise<string[]>;
	/** FR-1 to FR-5. `diskGb` is the cap of the VM about to be created (0 for doctor). */
	check(opts: { root: string; diskGb: number }): Promise<HostCheck>;
	hostNetwork(): Promise<HostNetworkFacts>;
	/** The host's public egress IPv4 as the internet sees it (denied like a private address). */
	publicEgress(): Promise<string | null>;
	/** The guest network for a new VM (address, gateway, fixed MAC). */
	allocateNetwork(others: readonly VmState[], dns: readonly string[]): VmNetwork;
	/** The CIDR a VM's own traffic comes from, for the canary's peer filter. */
	vmNetworkCidr(): string | null;
	/** Human lines: every host change `applyFence` + `define` would make (`--dry-run`, `doctor`). */
	planChanges(s: VmState, others: readonly VmState[]): string[];
	/** Shared fence objects + this VM's place in them. Idempotent; fails closed. */
	applyFence(s: VmState, others: readonly VmState[], log: (line: string) => void): Promise<void>;
	/** Differences between the live fence and what it must be; [] = intact. */
	verifyFence(s: VmState, others: readonly VmState[]): Promise<string[]>;
	/**
	 * QEMU backends: forget the fence's record of dropped targets (before a fence test). `targets` (`ip:port`) are the
	 * test's probes, for a backend that must know them in advance (macOS: a pf table with counters).
	 */
	resetDropRecord(targets?: readonly string[]): Promise<void>;
	/** QEMU backends: `ip:port` of every TCP target the fence dropped since the reset; null where none is kept. */
	droppedTargets(): Promise<Set<string> | null>;
	/** The base image as this backend needs it (QEMU: the qcow2 itself). */
	prepareBaseImage(qcow2Path: string, sha512: string): Promise<string>;
	prepareDisk(s: VmState, baseImage: string): Promise<void>;
	/** Write the seed disc where the VM reads it. */
	writeSeed(s: VmState, iso: Buffer): Promise<void>;
	define(s: VmState, others: readonly VmState[]): Promise<void>;
	start(s: VmState): Promise<void>;
	setAutostart(s: VmState, on: boolean): Promise<void>;
	stop(s: VmState, force: boolean): Promise<void>;
	status(s: VmState): Promise<VmRunState>;
	serialPath(s: VmState): string;
	/**
	 * The serial path of a VM as it runs now, for a backend whose path changes per start (Hyper-V: a new random pipe
	 * name each start, so no other process can have created it first). Without it, `serialPath` is used.
	 */
	serialPathNow?(s: VmState): Promise<string>;
	/** Never attach the seed again (it is only needed on the first boot). */
	detachSeed(s: VmState, others: readonly VmState[]): Promise<void>;
	/** FR-28: this VM; the shared objects too only when `others` is empty. */
	destroy(s: VmState, others: readonly VmState[], log: (line: string) => void): Promise<void>;
}
