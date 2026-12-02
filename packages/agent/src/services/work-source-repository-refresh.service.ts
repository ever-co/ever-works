import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { getWorkCapabilities } from '@ever-works/contracts';
import { WorkRepository } from '../database/repositories/work.repository';
import { GitFacadeService } from '../facades/git.facade';
import { ActivityLogService } from '../activity-log/activity-log.service';
import {
    DomainEventPublisher,
    recordAfterWrite,
} from '../domain-events/domain-event-publisher.service';
import { ActivityActionType, ActivityStatus } from '../entities/activity-log.types';
import type {
    RelatedRepositories,
    RepositoryTarget,
    SourceRepository,
    Work,
} from '../entities/work.entity';
import { kindHasTaskRepository } from '../tasks-domain/task-repository';

/**
 * Follow a linked GitHub repository that was transferred to another owner or
 * renamed.
 *
 * ## Why this exists
 *
 * A Work stores the `owner/repo` it was linked with (`sourceRepository` and its
 * `relatedRepositories`) and every Task on it acts on that stored name. GitHub
 * keeps answering the OLD name after a transfer or rename (a redirect to the same
 * repository id) but the platform never learned the new one, so the fleet
 * push-credential check — which resolves the clone URL GitHub reports (the new
 * home) against the stored name (the old one) — refused every Task run on the
 * Work, forever, with "no GitHub App installation … covers every repository this
 * run writes to". The only way out was a new Work, losing its agent, goals and
 * Task history.
 *
 * ## The rules this file keeps
 *
 * - **The new name comes from GitHub and nowhere else.** The only input is the
 *   Work; the target is whatever the provider's own identity read answers for the
 *   name the Work already stores, read with the credential the Work already uses
 *   to read it. A caller cannot name, and so cannot aim a Work at, a repository.
 * - **Same repository, or nothing.** When the Work holds the repository's id
 *   (`sourceRepository.repositoryId`, written when the Work is linked, or by the
 *   first read that finds it missing) the provider must answer that same id; a
 *   different id is a different repository and is never followed. A Work linked
 *   before the id was recorded is followed on the provider's redirect alone — a
 *   redirect exists only for a repository that moved away from that name, which
 *   is the provider saying "same repository" — and, when the provider answers
 *   the stored name itself, records the id it reported so later checks have it.
 * - **Additive and reversible.** Only the owner/name fields that named the old
 *   repository change; everything else on the record is spread through untouched.
 *   An answer that is not a move (same name, 404, a transport failure) writes
 *   nothing.
 * - **GitHub Works with a linked repository only.** Another provider, a Work with
 *   no stored repository, and a repo-less kind are `unsupported` and untouched.
 */

/** Why a refresh left the Work alone. */
export type WorkSourceRefreshReason =
    | 'work-not-found'
    | 'not-github'
    | 'no-linked-repository'
    | 'repository-not-found'
    | 'repository-id-mismatch'
    | 'invalid-repository-name'
    | 'lookup-failed';

export interface WorkSourceRefreshResult {
    /**
     * - `updated`     — the repository moved and the Work now points at its new name.
     * - `unchanged`   — the provider answers the stored name; nothing to do.
     * - `refused`     — the provider could not confirm a move to the SAME repository; nothing changed.
     * - `unsupported` — not a Work this applies to; nothing changed.
     */
    readonly outcome: 'updated' | 'unchanged' | 'refused' | 'unsupported';
    /** True only for `updated`. */
    readonly changed: boolean;
    /** The stored `owner/repo` before the call; null when there is none. */
    readonly previous: string | null;
    /** The stored `owner/repo` after the call (equal to `previous` unless `changed`). */
    readonly current: string | null;
    readonly reason?: WorkSourceRefreshReason;
}

export type WorkSourceRefreshTrigger = 'manual' | 'dispatch';

/** A GitHub `owner/name`: two safe segments, neither `.` nor `..`. */
const FULL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

/** Request-body keys that would name a target. None of them may reach the refresh. */
const CALLER_TARGET_KEYS = [
    'owner',
    'repo',
    'repository',
    'repositoryId',
    'fullName',
    'name',
    'url',
    'target',
    'sourceRepository',
    'relatedRepositories',
];

/**
 * Refuse a request that tries to NAME the repository to follow. The new name is
 * read from the provider; a body that carries one is a caller trying to aim a
 * Work at a repository of their choosing, so it is a 400, not a field to ignore.
 */
export function assertNoCallerSuppliedTarget(body: unknown): void {
    if (body === null || body === undefined || typeof body !== 'object') return;
    const offending = CALLER_TARGET_KEYS.filter((key) => key in (body as Record<string, unknown>));
    if (offending.length > 0) {
        throw new BadRequestException(
            `The repository to follow is read from the provider, never supplied by the caller (got ${offending.join(', ')}).`,
        );
    }
}

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

@Injectable()
export class WorkSourceRepositoryRefreshService {
    private readonly logger = new Logger(WorkSourceRepositoryRefreshService.name);

    constructor(
        private readonly works: WorkRepository,
        private readonly git: GitFacadeService,
        // Appended LAST + @Optional(): without it the move is followed and logged, not audited.
        @Optional() private readonly activityLog?: ActivityLogService,
        // `work.updated` — the integration DTO's `repoUrls` changed. Appended LAST + @Optional().
        @Optional() private readonly domainEvents?: DomainEventPublisher,
    ) {}

    async followMovedRepository(
        workId: string,
        options: { trigger: WorkSourceRefreshTrigger; actorUserId?: string },
    ): Promise<WorkSourceRefreshResult> {
        const work = await this.works.findById(workId);
        if (!work) return this.none('unsupported', null, 'work-not-found');

        const source = work.sourceRepository;
        const previous = source?.owner && source?.repo ? `${source.owner}/${source.repo}` : null;
        // Provider and shape gates: nothing below runs for a Work this is not for.
        if (work.gitProvider !== 'github') return this.none('unsupported', previous, 'not-github');
        if (!kindHasTaskRepository(work.kind) || !source || !previous) {
            return this.none('unsupported', previous, 'no-linked-repository');
        }

        let identity: Awaited<ReturnType<GitFacadeService['getRepositoryIdentity']>>;
        try {
            identity = await this.git.getRepositoryIdentity(source.owner, source.repo, {
                // The owner's credential for this Work, exactly as the Task workspace reads it.
                userId: work.userId,
                providerId: work.gitProvider,
                workId: work.id,
            });
        } catch (error) {
            this.logger.warn(
                `Work ${work.id}: could not read ${previous} from GitHub (${
                    error instanceof Error ? error.name : 'unknown error'
                }); the Work is unchanged.`,
            );
            return this.none('refused', previous, 'lookup-failed');
        }
        // 404 / no access / a provider that cannot answer: nothing to follow.
        const remoteId = String(identity?.id ?? '').trim();
        if (!identity || !remoteId) return this.none('refused', previous, 'repository-not-found');

        const storedId = typeof source.repositoryId === 'string' ? source.repositoryId.trim() : '';
        if (storedId && storedId !== remoteId) {
            return this.none('refused', previous, 'repository-id-mismatch');
        }
        const fullName = String(identity.fullName ?? '').trim();
        if (sameName(fullName, previous)) {
            // Backfill for a Work linked before the id was recorded: the provider answers
            // the stored name with the repository's id, so keep it (once; never replaced).
            if (!storedId) await this.recordRepositoryId(work, source, remoteId);
            return this.none('unchanged', previous, undefined);
        }
        if (!FULL_NAME_PATTERN.test(fullName) || /(^|\/)\.\.?(\/|$)/.test(fullName)) {
            return this.none('refused', previous, 'invalid-repository-name');
        }

        const [newOwner, newRepo] = fullName.split('/');
        const { sourceRepository, owner } = retarget(work, source, previous, {
            owner: newOwner,
            repo: newRepo,
            repositoryId: remoteId,
        });

        await this.works.update(work.id, {
            sourceRepository,
            ...(owner !== undefined ? { owner } : {}),
        });
        work.sourceRepository = sourceRepository;
        if (owner !== undefined) work.owner = owner;

        await recordAfterWrite(
            this.domainEvents,
            (publisher, manager) =>
                publisher.changed(manager, 'work', work.id, 'work.updated', {
                    changedFields: ['repoUrls'],
                }),
            (message) => this.logger.warn(message),
            `work.updated for ${work.id}`,
        );

        const current = `${newOwner}/${newRepo}`;
        this.logger.log(
            `Work ${work.id}: repository moved ${previous} -> ${current} (${options.trigger}); the Work now follows it.`,
        );
        await this.audit(work, options, previous, current, remoteId);
        return { outcome: 'updated', changed: true, previous, current };
    }

    /**
     * Store the provider's id on a record that has none. Touches `repositoryId` only
     * (the rest of the record is spread through), and never fails the refresh: the
     * Work is simply left without it until the next read.
     */
    private async recordRepositoryId(
        work: Work,
        source: SourceRepository,
        repositoryId: string,
    ): Promise<void> {
        try {
            const sourceRepository: SourceRepository = { ...source, repositoryId };
            await this.works.update(work.id, { sourceRepository });
            work.sourceRepository = sourceRepository;
        } catch (error) {
            this.logger.warn(
                `Work ${work.id}: could not record the repository id (${
                    error instanceof Error ? error.name : 'unknown error'
                }); the Work is unchanged.`,
            );
        }
    }

    private none(
        outcome: WorkSourceRefreshResult['outcome'],
        previous: string | null,
        reason: WorkSourceRefreshReason | undefined,
    ): WorkSourceRefreshResult {
        return {
            outcome,
            changed: false,
            previous,
            current: previous,
            ...(reason ? { reason } : {}),
        };
    }

    private async audit(
        work: Work,
        options: { trigger: WorkSourceRefreshTrigger; actorUserId?: string },
        previous: string,
        current: string,
        repositoryId: string,
    ): Promise<void> {
        if (!this.activityLog) return;
        try {
            await this.activityLog.log({
                userId: options.actorUserId ?? work.userId,
                workId: work.id,
                actionType: ActivityActionType.WORK_UPDATED,
                action: 'work.source_repository.followed',
                status: ActivityStatus.COMPLETED,
                summary: `Followed the moved repository ${previous} → ${current}`,
                details: {
                    previousRepository: previous,
                    currentRepository: current,
                    repositoryId,
                    trigger: options.trigger,
                },
            });
        } catch (error) {
            // The move is already persisted; a failed audit row must not undo or hide it.
            this.logger.warn(
                `Work ${work.id}: the move was applied but its activity row failed (${
                    error instanceof Error ? error.message : String(error)
                }).`,
            );
        }
    }
}

/**
 * The record after the move: every field that named `previous` now names the new
 * repository, and nothing else changes.
 *
 * - `url`: same host and scheme, new path (a hosted GitHub Enterprise URL stays on its host).
 * - Repository roles (`data`, `work`, `website`): every role resolves afterwards
 *   to exactly what it resolved to before, except a role that resolved to the old
 *   name, which now names the new one. A role resolves the way
 *   `Work.getRepoOwner(role)` / `getDataRepo()` / `getMainRepo()` /
 *   `getWebsiteRepo()` resolve it: the entry's own owner, else the Work's
 *   `owner`, else the owner's username; the entry's own repo, else the name
 *   derived from the slug. So a role with NO entry (a derived `<slug>-website`,
 *   say) counts too:
 *     - it gets an explicit entry when it is the moved repository (a rename of a
 *       derived data repository would otherwise leave the Task on the old name);
 *     - it is pinned to the owner it resolved to when the Work-level owner moves,
 *       exactly like an entry that names no owner — a repository that did NOT
 *       move must not be dragged along to the new owner, where GitHub never
 *       reported it (and where another repository may have that name).
 *   Only roles the kind has, or that the record already names, are considered.
 * - `auth.repoFullName` (an App-installation link) follows the moved name.
 * - The Work's own `owner` changes only when it equals the old owner.
 */
function retarget(
    work: Work,
    source: SourceRepository,
    previous: string,
    next: { owner: string; repo: string; repositoryId: string },
): { sourceRepository: SourceRepository; owner: string | undefined } {
    const [oldOwner] = previous.split('/');
    const workOwner = work.owner ?? '';
    const ownerMoves = !!workOwner && sameName(workOwner, oldOwner) && workOwner !== next.owner;
    const kindRoles = getWorkCapabilities(work.kind).repos;

    const related = source.relatedRepositories;
    let nextRelated: RelatedRepositories | undefined = related ? { ...related } : undefined;
    for (const role of REPOSITORY_ROLES) {
        const target = related?.[role];
        // A role the kind does not have and the record does not name is never resolved.
        if (!target && !kindRoles[role]) continue;
        const resolved = resolveRole(work, target, role);
        if (!resolved) continue;
        if (sameName(`${resolved.owner}/${resolved.repo}`, previous)) {
            nextRelated = {
                ...nextRelated,
                [role]: { ...target, owner: next.owner, repo: next.repo },
            };
        } else if (ownerMoves && !target?.owner) {
            // This role resolved through the Work-level owner, which is about to change.
            nextRelated = {
                ...nextRelated,
                [role]: { ...target, owner: resolved.owner, repo: resolved.repo },
            };
        }
    }

    let auth = source.auth;
    if (
        auth &&
        auth.mode === 'github_app_installation' &&
        auth.repoFullName &&
        sameName(auth.repoFullName, previous)
    ) {
        auth = { ...auth, repoFullName: `${next.owner}/${next.repo}` };
    }

    return {
        sourceRepository: {
            ...source,
            url: retargetUrl(source.url, next.owner, next.repo),
            owner: next.owner,
            repo: next.repo,
            repositoryId: next.repositoryId,
            ...(nextRelated ? { relatedRepositories: nextRelated } : {}),
            ...(auth ? { auth } : {}),
        },
        owner: ownerMoves ? next.owner : undefined,
    };
}

const REPOSITORY_ROLES = ['data', 'work', 'website'] as const;

/**
 * The `owner/repo` one role of the Work resolves to — the same answer as the
 * Work entity's `getRelatedRepository` (owner: entry, Work `owner`, owner's
 * username; repo: entry, else derived from the slug). `null` when it cannot be
 * resolved at all (no owner, or no repo and no slug).
 */
function resolveRole(
    work: Work,
    target: RepositoryTarget | undefined,
    role: (typeof REPOSITORY_ROLES)[number],
): { owner: string; repo: string } | null {
    const owner = target?.owner || work.owner || work.user?.username || '';
    const derived = !work.slug
        ? ''
        : role === 'website'
          ? `${work.slug}-website`
          : role === 'work'
            ? work.slug
            : `${work.slug}-data`;
    const repo = target?.repo || derived;
    return owner && repo ? { owner, repo } : null;
}

function retargetUrl(url: string, owner: string, repo: string): string {
    try {
        const parsed = new URL(url);
        return `${parsed.protocol}//${parsed.host}/${owner}/${repo}`;
    } catch {
        return `https://github.com/${owner}/${repo}`;
    }
}
