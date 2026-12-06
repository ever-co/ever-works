/**
 * Classify WHY a fleet workspace fetch/provision failed, from a fixed
 * vocabulary, without keeping any of the provider's text.
 *
 * The provisioner deliberately drops the provider's own message (a
 * credential can ride out in Git's stderr), which left every failure — disk
 * full, DNS, a refused credential, a missing ref, a timeout, a corrupt
 * repository cache — reading identically on the run. This module restores
 * the diagnosis and nothing else: the error is only ever MATCHED against,
 * and the return value is one of the {@link PROVISION_FAILURE_CAUSES}
 * literals, so no byte of the input can reach the run message or the log.
 */

export const PROVISION_FAILURE_CAUSES = [
	'disk-full',
	'network',
	'auth-refused',
	'ref-not-found',
	'timeout',
	'repository-cache-corrupt',
	'permission-denied',
	'cancelled',
	'unknown'
] as const;

export type ProvisionFailureCause = (typeof PROVISION_FAILURE_CAUSES)[number];

/** How deep an `error.cause` chain is followed; bounded so a cycle cannot spin. */
const MAX_CAUSE_DEPTH = 4;
/** Only this much of a message is matched: bounds work on a pathological stderr. */
const MAX_MATCHED_CHARS = 16_384;

const DISK_FULL_CODES = new Set(['ENOSPC', 'EDQUOT']);
const NETWORK_CODES = new Set([
	'ENOTFOUND',
	'EAI_AGAIN',
	'ECONNREFUSED',
	'ECONNRESET',
	'ECONNABORTED',
	'EHOSTUNREACH',
	'ENETUNREACH',
	'ENETDOWN',
	'EPIPE',
	'CERT_HAS_EXPIRED',
	'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
	'DEPTH_ZERO_SELF_SIGNED_CERT'
]);
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ABORT_ERR_TIMEOUT']);
/**
 * The operating system refused a file operation. Matched on the CODE only,
 * never on text: Git's own "Permission denied (publickey)" is a refused
 * credential, not a folder the service account cannot write.
 */
const PERMISSION_CODES = new Set(['EACCES', 'EPERM', 'EROFS']);

const DISK_FULL_TEXT = /no space left on device|disk quota exceeded|\bENOSPC\b|\bEDQUOT\b/i;
const CORRUPT_TEXT =
	/\bbad object\b|object file .{0,200} is empty|loose object .{0,200} is corrupt|\bcorrupt(?:ed)?\b.{0,40}\b(?:pack|object|index|loose)\b|\b(?:pack|packfile|index file)\b.{0,80}\bcorrupt|bad (?:pack|index) (?:header|file)|inflate: data stream error|(?:unable to create|cannot lock|could not lock|unable to lock)\b.{0,300}\.lock\b|\.lock'?:? file exists|another git process seems to be running|index\.lock/i;
const REF_NOT_FOUND_TEXT =
	/couldn'?t find remote ref|could not find remote ref|remote branch .{1,200} not found|invalid reference|unknown revision|not a valid (?:object name|ref)|pathspec .{1,200} did not match/i;
const AUTH_TEXT =
	/authentication failed|could not read (?:username|password)|terminal prompts disabled|permission denied \(publickey|access denied|requested url returned error: 40[13]\b|(?:http|status|error)[ :]+40[13]\b|\b40[13]\b.{0,20}(?:unauthorized|forbidden)|\b(?:unauthorized|forbidden)\b|repository not found|invalid credentials|bad credentials|remote: support for password authentication was removed/i;
const TIMEOUT_TEXT = /timed out|time-?out|deadline exceeded|\bETIMEDOUT\b|stalled/i;
const NETWORK_TEXT =
	/could not resolve host|name or service not known|temporary failure in name resolution|\bENOTFOUND\b|\bEAI_AGAIN\b|connection (?:refused|reset|closed)|\bECONN(?:REFUSED|RESET|ABORTED)\b|failed to connect to|network is unreachable|no route to host|ssl[_ ]?(?:error|connect)|\btls\b|certificate|the remote end hung up|early eof|rpc failed|gnutls|openssl|requested url returned error: 5\d\d\b|unexpected disconnect/i;

function errorCode(error: unknown): string | null {
	if (typeof error !== 'object' || error === null) return null;
	const code = (error as { code?: unknown }).code;
	return typeof code === 'string' ? code.toUpperCase() : null;
}

function errorName(error: unknown): string | null {
	if (typeof error !== 'object' || error === null) return null;
	const name = (error as { name?: unknown }).name;
	return typeof name === 'string' ? name : null;
}

function errorText(error: unknown): string {
	if (typeof error === 'string') return error.slice(0, MAX_MATCHED_CHARS);
	if (typeof error !== 'object' || error === null) return '';
	const message = (error as { message?: unknown }).message;
	const stderr = (error as { stderr?: unknown }).stderr;
	const parts: string[] = [];
	if (typeof message === 'string') parts.push(message);
	if (typeof stderr === 'string') parts.push(stderr);
	return parts.join('\n').slice(0, MAX_MATCHED_CHARS);
}

/** Characters a ref, repository id or URL is made of: a known value is blanked only as a whole token. */
const TOKEN_CHAR = '[A-Za-z0-9._-]';

/**
 * Blank the run's OWN identifiers out of the text before it is matched.
 *
 * Git echoes them back: the provider's label names the base ref
 * (`fetch of base ref '<ref>' failed`), `worktree add` prints the task
 * branch (`Preparing worktree (new branch '<branch>')`), and a transport
 * error quotes the remote URL. A branch, ref or repository called
 * `fix/timeout-retry` or `acme/forbidden-words` must not turn a DNS failure
 * into `timeout` or `auth-refused`. Whole tokens only, so a short ref such
 * as `time` never eats the `timed out` a real timeout prints.
 */
function maskKnownValues(text: string, values: readonly string[] | undefined): string {
	if (!values || values.length === 0) return text;
	let masked = text;
	const distinct = [...new Set(values.filter((value) => typeof value === 'string' && value.length >= 2))];
	// Longest first: a repository URL is blanked before the id inside it.
	for (const value of distinct.sort((a, b) => b.length - a.length)) {
		const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		masked = masked.replace(new RegExp(`(?<!${TOKEN_CHAR})${escaped}(?!${TOKEN_CHAR})`, 'gi'), ' ');
	}
	return masked;
}

/** The error and its `cause` chain, outermost first. */
function chain(error: unknown): unknown[] {
	const out: unknown[] = [];
	let current: unknown = error;
	for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== undefined && current !== null; depth += 1) {
		out.push(current);
		current = typeof current === 'object' ? (current as { cause?: unknown }).cause : undefined;
	}
	return out;
}

/**
 * Map a caught provision error to one cause.
 *
 * Precedence is deliberate. A full disk is reported first because Git
 * surfaces it as a dozen different failures (`index-pack failed`, `write
 * error`) that would otherwise read as network or corruption. A locked or
 * corrupt cache comes before the transport causes for the same reason, and
 * a ref that does not exist before auth, because a missing branch on a
 * private repository is not a credential problem. A refused file operation
 * (EACCES, EPERM, EROFS) is read from its code alone, right after the cache.
 * Timeout precedes network: "connection timed out" is a timeout.
 *
 * `fetchWithheld` is the existing "scoped credential was withheld" signal:
 * when a failure is otherwise unclassifiable and the credential was
 * withheld, the credential is the most useful thing to look at.
 *
 * `knownValues` are the run's own identifiers (repository id and URL, base
 * ref, task branch): they are blanked before matching, see
 * {@link maskKnownValues}.
 */
export function classifyProvisionFailure(
	error: unknown,
	options: { aborted?: boolean; fetchWithheld?: boolean; knownValues?: readonly string[] } = {}
): ProvisionFailureCause {
	if (options.aborted) return 'cancelled';
	const links = chain(error);
	const codes = links.map(errorCode);
	const names = links.map(errorName);
	const text = maskKnownValues(links.map(errorText).join('\n'), options.knownValues);

	if (codes.some((code) => code !== null && DISK_FULL_CODES.has(code)) || DISK_FULL_TEXT.test(text)) {
		return 'disk-full';
	}
	if (names.includes('AbortError') && !names.includes('TimeoutError')) return 'cancelled';
	if (CORRUPT_TEXT.test(text)) return 'repository-cache-corrupt';
	// After the cache check: on Windows a rename over a held `index.lock` fails
	// with EPERM, and that is the lock, not the folder's permissions.
	if (codes.some((code) => code !== null && PERMISSION_CODES.has(code))) return 'permission-denied';
	if (REF_NOT_FOUND_TEXT.test(text)) return 'ref-not-found';
	if (AUTH_TEXT.test(text)) return 'auth-refused';
	if (
		names.includes('TimeoutError') ||
		codes.some((code) => code !== null && TIMEOUT_CODES.has(code)) ||
		TIMEOUT_TEXT.test(text)
	) {
		return 'timeout';
	}
	if (codes.some((code) => code !== null && NETWORK_CODES.has(code)) || NETWORK_TEXT.test(text)) {
		return 'network';
	}
	return options.fetchWithheld ? 'auth-refused' : 'unknown';
}

/**
 * A raw operating-system error from a file or process call (Node's
 * `ErrnoException`: an `E…` code and the failing `syscall`), as opposed to
 * an error this module or the provider authored.
 */
export function isSystemCallError(error: unknown): error is Error & { code: string; syscall: string } {
	if (!(error instanceof Error)) return false;
	const { code, syscall } = error as { code?: unknown; syscall?: unknown };
	return typeof code === 'string' && /^E[A-Z0-9_]{1,31}$/.test(code) && typeof syscall === 'string';
}

/** The run-message suffix for a cause: a literal from the fixed vocabulary. */
export function describeProvisionFailureCause(cause: ProvisionFailureCause): string {
	return ` (cause: ${cause})`;
}

/** What a `disk-full` failure ran out of. */
export const DISK_FULL_KINDS = ['bytes', 'inodes'] as const;

export type DiskFullKind = (typeof DISK_FULL_KINDS)[number];

/**
 * The run-message clause for a full workspace volume, from a fixed
 * vocabulary: the kind comes from a `statfs` reading, never from the
 * provider's text.
 */
export function describeDiskFull(kind: DiskFullKind): string {
	return `workspace filesystem full (${kind})`;
}
