/**
 * The licence and the members of a self-hosted installation, as Settings →
 * Ever Platform → Licence and the members notice show them.
 *
 * Everything here is a suggestion. Nothing in Ever Works reads these values to
 * refuse, hold or slow down anything: a self-hosted installation works in full
 * with no account, no licence and no connection, for any number of members and
 * agents. Only the owners and administrators of an installation see them, and
 * an installation operated by Ever (`state: 'cloud'`) shows nothing at all,
 * because its plan has seats of its own.
 */

import type { EverAiSummaryView } from './ever-ai.js';

/**
 * The number of members a commercial licence includes. An installation with no
 * licence sees the members notice only above this number.
 */
export const EVER_LICENCE_INCLUDED_MEMBERS = 25;

/** What each member beyond the licence costs a month, in US dollars. */
export const EVER_LICENCE_EXTRA_MEMBER_MONTHLY_USD = 5;

/** A dismissed members notice returns no sooner than this many days later. */
export const EVER_LICENCE_NOTICE_SNOOZE_DAYS = 30;

/** Where an organization on Ever Platform is managed. */
export const EVER_PLATFORM_APP_ORIGIN = 'https://app.ever.co';

/** The page that lists the licences of Ever Works. */
export const EVER_WORKS_LICENCES_URL = 'https://ever.works/pricing';

/** The page of this installation's web app where it is connected (Settings → Ever Platform). */
export const EVER_PLATFORM_SETTINGS_PATH = '/settings/ever-platform';

/**
 * Where the installation stands:
 *
 * - `cloud`: operated by Ever. Nothing is shown.
 * - `not_connected`: self-hosted, not connected to Ever Platform.
 * - `no_licence`: connected, and no licence is known to the installation.
 * - `covered`: a licence, and either it covers every member or the number it
 *   covers is unknown (then nobody is ever told they are over it).
 * - `over`: a licence that covers fewer members than the installation has.
 */
export const EVER_LICENCE_STATES = ['cloud', 'not_connected', 'no_licence', 'covered', 'over'] as const;
export type EverLicenceState = (typeof EVER_LICENCE_STATES)[number];

/**
 * What the person asking can do about the connection:
 *
 * - `connect`: a platform administrator, on an installation that has the Ever
 *   Connect module loaded: Settings → Ever Platform has the form for a code.
 * - `enable_module`: a platform administrator, but the module is not loaded:
 *   the operator sets `EVER_CONNECT_ENABLED=true` first.
 * - `ask_admin`: connecting is the platform administrator's, not this person's.
 * - `none`: already connected, or an installation operated by Ever.
 */
export const EVER_LICENCE_CONNECT_ACTIONS = ['connect', 'enable_module', 'ask_admin', 'none'] as const;
export type EverLicenceConnectAction = (typeof EVER_LICENCE_CONNECT_ACTIONS)[number];

/** The licence the installation's verified entitlement document names. */
export interface EverLicenceView {
	/** Certificate ids (`EVER-WORKS-SB-1A2B3C4D`), sorted. Empty for a subscription, which has none. */
	readonly ids: readonly string[];
	readonly planCode: string;
	readonly tier: string;
}

/** `GET /api/ever-connect/licence-summary` (owners and administrators only). */
export interface EverLicenceSummaryView {
	/** `false` on an installation operated by Ever. */
	readonly selfHosted: boolean;
	/** Whether the installation is connected to Ever Platform. */
	readonly connected: boolean;
	readonly licence: EverLicenceView | null;
	readonly members: {
		/** People and active agents of the workspace: the number the Billing page counts as seats. */
		readonly used: number;
		/** How many the licence covers; `null` when the installation does not know. */
		readonly covered: number | null;
	};
	readonly state: EverLicenceState;
	/** What the person asking can do about the connection. */
	readonly connectAction: EverLicenceConnectAction;
	/**
	 * Ever AI on this installation (hosted chat completions Ever Platform pays
	 * for): absent on an installation operated by Ever, and on one whose API
	 * does not know it yet.
	 */
	readonly everAi?: EverAiSummaryView;
	readonly links: {
		/** A path inside this installation's web app. */
		readonly connect: string;
		/** The organization's billing page on Ever Platform. */
		readonly addMembers: string;
		/** The licences of Ever Works. */
		readonly pricing: string;
	};
}

export interface EverLicenceStateInput {
	readonly cloud: boolean;
	readonly connected: boolean;
	readonly hasLicence: boolean;
	readonly used: number;
	readonly covered: number | null;
}

/** The state of an installation. `over` needs a licence and a known number that is smaller than `used`. */
export function everLicenceStateOf(input: EverLicenceStateInput): EverLicenceState {
	if (input.cloud) return 'cloud';
	if (!input.connected) return 'not_connected';
	if (!input.hasLicence) return 'no_licence';
	return input.covered !== null && input.used > input.covered ? 'over' : 'covered';
}

/**
 * The number of members a document's `limits.members` says the licence covers:
 * a whole number of zero or more. `-1` (unlimited as far as the document says),
 * a missing value and anything else are `null`: unknown.
 */
export function everLicenceCoveredMembers(limit: unknown): number | null {
	return typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 0 ? limit : null;
}

/** The members notice an owner or administrator sees. */
export type EverLicenceNotice =
	| {
			/** A licence that covers fewer members than the installation has. */
			readonly kind: 'over_licence';
			readonly used: number;
			readonly covered: number;
			/** Members beyond the licence. */
			readonly gap: number;
			readonly pricePerMemberUsd: number;
	  }
	| {
			/** No licence, and more members than a licence includes. */
			readonly kind: 'no_licence';
			readonly used: number;
			readonly included: number;
			/** Members beyond the number a licence includes. */
			readonly gap: number;
			readonly pricePerMemberUsd: number;
	  };

/**
 * The members notice for a summary, or `null` when there is nothing to say:
 * at or under the number, on an installation operated by Ever, and whenever
 * the number the licence covers is unknown.
 */
export function everLicenceNoticeOf(
	summary: Pick<EverLicenceSummaryView, 'state' | 'members'>
): EverLicenceNotice | null {
	const { used, covered } = summary.members;
	if (summary.state === 'over' && covered !== null && used > covered) {
		return {
			kind: 'over_licence',
			used,
			covered,
			gap: used - covered,
			pricePerMemberUsd: EVER_LICENCE_EXTRA_MEMBER_MONTHLY_USD
		};
	}
	if ((summary.state === 'not_connected' || summary.state === 'no_licence') && used > EVER_LICENCE_INCLUDED_MEMBERS) {
		return {
			kind: 'no_licence',
			used,
			included: EVER_LICENCE_INCLUDED_MEMBERS,
			gap: used - EVER_LICENCE_INCLUDED_MEMBERS,
			pricePerMemberUsd: EVER_LICENCE_EXTRA_MEMBER_MONTHLY_USD
		};
	}
	return null;
}

/** What is kept when a person dismisses the members notice. */
export interface EverLicenceNoticeDismissal {
	readonly kind: EverLicenceNotice['kind'];
	/** The gap the notice named when it was dismissed. */
	readonly gap: number;
	/** When it was dismissed (ISO 8601). */
	readonly at: string;
}

/** What to keep for a notice dismissed at `now`. */
export function everLicenceNoticeDismissalOf(
	notice: EverLicenceNotice,
	now: Date = new Date()
): EverLicenceNoticeDismissal {
	return { kind: notice.kind, gap: notice.gap, at: now.toISOString() };
}

/**
 * Whether a notice stays hidden because the person dismissed it. It returns
 * only when both hold: {@link EVER_LICENCE_NOTICE_SNOOZE_DAYS} have passed, and
 * the gap is larger than the one dismissed. A dismissal of the other kind of
 * notice, or one that cannot be read, hides nothing.
 */
export function isEverLicenceNoticeDismissed(
	notice: EverLicenceNotice,
	dismissal: EverLicenceNoticeDismissal | null | undefined,
	now: Date = new Date()
): boolean {
	if (!dismissal || dismissal.kind !== notice.kind) return false;
	const at = Date.parse(dismissal.at);
	if (!Number.isFinite(at) || !Number.isFinite(dismissal.gap)) return false;
	const snoozeMs = EVER_LICENCE_NOTICE_SNOOZE_DAYS * 24 * 60 * 60 * 1000;
	if (now.getTime() - at < snoozeMs) return true;
	return notice.gap <= dismissal.gap;
}

/** A dismissal read back from storage, or `null` when the stored text is not one. */
export function parseEverLicenceNoticeDismissal(raw: string | null | undefined): EverLicenceNoticeDismissal | null {
	if (!raw) return null;
	try {
		const value = JSON.parse(raw) as Partial<EverLicenceNoticeDismissal> | null;
		if (!value || typeof value !== 'object') return null;
		if (value.kind !== 'over_licence' && value.kind !== 'no_licence') return null;
		if (typeof value.gap !== 'number' || !Number.isFinite(value.gap)) return null;
		if (typeof value.at !== 'string' || !Number.isFinite(Date.parse(value.at))) return null;
		return { kind: value.kind, gap: value.gap, at: value.at };
	} catch {
		return null;
	}
}

/** A handle of an Ever organization, as it may appear in an address. */
const EVER_HANDLE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/** The billing page of an organization on Ever Platform, or its home when the handle is not known. */
export function everPlatformBillingUrl(handle: string | null | undefined): string {
	return handle && EVER_HANDLE.test(handle)
		? `${EVER_PLATFORM_APP_ORIGIN}/o/${handle}/billing`
		: EVER_PLATFORM_APP_ORIGIN;
}
