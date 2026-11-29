import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as yaml from 'yaml';
import type { CreateItemsGeneratorDto } from '@src/items-generator/dto';
import type { ProvidersDto } from '@ever-works/contracts/api';
import { Work, type RepositoryTarget } from '@src/entities/work.entity';
import type { DataRepository } from '@src/generators/data-generator/data-repository';
import { WorksConfigService, type ResolvedWorksConfig } from './works-config.service';
import { resolveImportedWorkKind } from '../imported-work-kind';
import { copyWorksConfigSpec } from '../works-config-spec';
import { WorksYamlRefusedError } from '../works-yaml';

const WORKS_CONFIG_FILEPATH = '.works/works.yml';

// Security (prototype pollution): the existing `.works/works.yml` comes from an
// attacker-controllable cloned repo and is parsed with `yaml.parse`, which
// surfaces a YAML `__proto__:` mapping key as an OWN enumerable property. That
// parsed object is spread verbatim as the base of the file we re-author here
// (`...baseRaw`) and re-serialised on every sync, so a hostile `__proto__` /
// `constructor` / `prototype` key would persist across round-trips and become
// the classic recursive-merge pollution vector for any downstream consumer
// (mirrors the same mitigation in data-generator/data-repository.ts). Strip
// those dangerous own keys before carrying the config forward. Behaviour is
// unchanged for legitimate configs — no valid `works.yml` carries an own
// `__proto__`/`constructor`/`prototype` key.
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

//
// `seen` keeps this walk finite on a file whose YAML alias points into its
// own anchor (`metadata: &a { self: *a }`): `yaml.parse` resolves that into an
// object that refers to itself, and the walk overflowed the stack on it.
const stripPrototypePollution = <T>(value: T, seen: WeakSet<object> = new WeakSet()): T => {
    if (!value || typeof value !== 'object' || seen.has(value)) {
        return value;
    }
    seen.add(value);
    if (Array.isArray(value)) {
        value.forEach((entry) => stripPrototypePollution(entry, seen));
        return value;
    }
    for (const key of Object.keys(value as Record<string, unknown>)) {
        if (DANGEROUS_KEYS.has(key)) {
            delete (value as Record<string, unknown>)[key];
            continue;
        }
        stripPrototypePollution((value as Record<string, unknown>)[key], seen);
    }
    return value;
};

export type WorksConfigWriteRequest = Partial<Pick<CreateItemsGeneratorDto, 'name' | 'prompt'>> & {
    model?: string | null;
    providers?: ProvidersDto | null;
    /**
     * Deploy provider plugin id (e.g. 'vercel', 'k8s'). Provider-agnostic;
     * the works-config layer never branches on the value.
     */
    deployProvider?: string | null;
    /**
     * Activity Feed sync transport (EW-120). Written under
     * `activity_sync.mode` in works.yml.
     */
    activitySyncMode?: 'pull' | 'push' | 'disabled' | null;
};

export type WriteWorksConfigOptions = {
    work: Work;
    dataRepository: DataRepository;
    request?: WorksConfigWriteRequest | null;
    importedWorksConfig?: ResolvedWorksConfig | null;
    initialPrompt?: string;
};

@Injectable()
export class WorksConfigWriterService {
    private readonly logger = new Logger(WorksConfigWriterService.name);

    constructor(private readonly worksConfigService: WorksConfigService) {}

    async writeToDataRepository(options: WriteWorksConfigOptions): Promise<void> {
        const filePath = await this.resolveWorksConfigPath(options.dataRepository.dir);
        const existingRaw = await this.readExistingRaw(filePath);
        const nextConfig = this.buildConfig(existingRaw, options);

        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, yaml.stringify(nextConfig), 'utf-8');
    }

    private buildConfig(
        existingRaw: Record<string, unknown>,
        options: WriteWorksConfigOptions,
    ): Record<string, unknown> {
        const request = options.request ?? {};
        const imported = options.importedWorksConfig;
        const initialPrompt =
            request.prompt ||
            imported?.initialPrompt ||
            options.initialPrompt ||
            this.readString(existingRaw.initial_prompt);

        const model = this.resolveStringField({
            requested: request.model,
            imported: imported?.model,
            existing: existingRaw.model,
        });
        const providers = this.resolveProviders({
            requested: request.providers,
            imported: imported?.providers,
            existing: existingRaw.providers,
        });
        const websiteRepo =
            imported?.websiteRepo || this.formatRepositoryTarget(options.work, 'website');
        const deployProvider = this.resolveDeployProvider({
            requested: request.deployProvider,
            imported: imported?.deployProvider,
            existing: existingRaw.deployProvider ?? existingRaw.deploy_provider,
            workValue: options.work.deployProvider,
        });

        // The works-config parser accepts both `deployProvider` (camelCase)
        // and `deploy_provider` (snake_case). When the caller explicitly
        // clears the field (request.deployProvider === null), strip BOTH
        // forms — otherwise the snake_case key from `existingRaw` survives
        // the spread and the parser silently re-applies the old value on
        // the next sync.
        // Security (prototype pollution): drop dangerous own keys carried over
        // from the attacker-controlled existing works.yml before spreading
        // `...baseRaw` into the re-authored config below.
        const baseRaw = stripPrototypePollution({ ...existingRaw });
        if (request.deployProvider === null) {
            delete baseRaw.deployProvider;
            delete baseRaw.deploy_provider;
        } else if (deployProvider !== undefined) {
            // Canonicalise on the camelCase key — drop the snake_case alias
            // so we don't end up with both at once.
            delete baseRaw.deploy_provider;
        }

        const activitySyncMode = this.resolveActivitySyncMode({
            requested: request.activitySyncMode,
            imported: imported?.activitySyncMode,
            existing:
                (baseRaw.activity_sync as { mode?: unknown } | undefined)?.mode ??
                (baseRaw.activitySync as { mode?: unknown } | undefined)?.mode,
            workValue: options.work.activitySyncMode,
        });
        // Round-trip under the snake_case nested shape canonically; drop
        // any legacy camelCase alias so we don't end up with both.
        delete baseRaw.activitySync;
        delete baseRaw.activity_sync_mode;
        delete baseRaw.activitySyncMode;
        const activitySyncBlock =
            activitySyncMode !== undefined ? { mode: activitySyncMode } : undefined;

        const config = this.withoutUndefined({
            ...baseRaw,
            name: request.name || imported?.name || options.work.name,
            kind: this.resolveKind(baseRaw.kind, options.work.kind),
            initial_prompt: initialPrompt,
            model,
            providers,
            website_repo: websiteRepo,
            schedule: this.buildSchedule(options.work, imported),
            deployProvider,
            activity_sync: activitySyncBlock,
        });

        // An imported file's `spec` (a blog's `generation.posts_per_run`, …) is
        // carried into a data repository whose own file has none, so the
        // setting holds on every later run and not only on the import run. A
        // `spec` already in the file stays as the member wrote it.
        if (baseRaw.spec === undefined || baseRaw.spec === null) {
            const importedSpec = this.resolveImportedSpec(imported, options.work);
            if (importedSpec) {
                config.spec = importedSpec;
            }
        }

        return config;
    }

    /**
     * The imported `spec` to write into the data repository, or `undefined`
     * to write none.
     *
     * Carried only for the kind it was written for, and only when that is the
     * Work's kind: its own `kind:`, else the imported file's root `kind:` (a
     * `spec` need not repeat it). A `spec` that names another kind, or none,
     * is dropped rather than relabelled, since its keys mean something only
     * for its own kind (a Repository Work's `tasks.checks` must never become
     * a blog's settings). It is written with its `kind:` set to the Work's,
     * so the file says which kind it is for even when the source left it to
     * the root. A Work of a kind an import does not create (`default`, `repo`,
     * …) gets none.
     *
     * The copy is a plain tree (see `copyWorksConfigSpec`): no prototype keys,
     * never a `spec` that refers to itself or is larger than a real one.
     */
    private resolveImportedSpec(
        imported: ResolvedWorksConfig | null | undefined,
        work: Work,
    ): Record<string, unknown> | undefined {
        if (imported?.spec === undefined || imported.spec === null) {
            return undefined;
        }
        const workKind = resolveImportedWorkKind(work.kind);
        if (!workKind) {
            return undefined;
        }
        const copied = copyWorksConfigSpec(imported.spec);
        if (!copied.spec) {
            this.logger.warn(
                `The imported .works/works.yml spec of "${work.name}" is not carried: ${copied.problem}.`,
            );
            return undefined;
        }
        const { kind: ownKind, ...settings } = copied.spec;
        const declaredKind = ownKind === undefined || ownKind === null ? imported.kind : ownKind;
        if (resolveImportedWorkKind(declaredKind) !== workKind) {
            this.logger.warn(
                `The imported .works/works.yml spec of "${work.name}" is not carried: it is written for ` +
                    `kind ${String(JSON.stringify(declaredKind ?? null)).slice(0, 64)}, and the Work is a ${workKind}.`,
            );
            return undefined;
        }
        return { kind: workKind, ...settings };
    }

    /**
     * Work kind to write into `.works/works.yml`.
     *
     * Two rules, both deliberate:
     *
     *  1. **An existing `kind:` in the file always wins.** The file belongs
     *     to the user and may declare a kind this build does not know
     *     (a newer server, or hand-authored). Overwriting it with our view
     *     would corrupt their repository on a routine round-trip write.
     *
     *  2. **`default` is never written.** `withoutUndefined` drops the key,
     *     so a `default`-kind Work's file stays byte-identical to what the
     *     platform produced before `kind` existed — no diff, no spurious
     *     commit, and `flow-work-config-cache.spec.ts`'s
     *     `cacheEmpty === cfgEmpty` invariant holds. Since `default` is
     *     also the parse-time fallback, omitting it loses no information.
     */
    private resolveKind(existing: unknown, workKind?: string | null): string | undefined {
        const fromFile = this.readString(existing);
        if (fromFile) {
            return fromFile;
        }
        const fromWork = typeof workKind === 'string' ? workKind.trim() : '';
        if (!fromWork || fromWork === 'default') {
            return undefined;
        }
        return fromWork;
    }

    private resolveActivitySyncMode(args: {
        requested?: 'pull' | 'push' | 'disabled' | null;
        imported?: 'pull' | 'push' | 'disabled' | null;
        existing?: unknown;
        workValue?: 'pull' | 'push' | 'disabled';
    }): 'pull' | 'push' | 'disabled' | undefined {
        if (args.requested === null) return undefined;
        if (
            args.requested === 'pull' ||
            args.requested === 'push' ||
            args.requested === 'disabled'
        ) {
            return args.requested;
        }
        if (args.imported === 'pull' || args.imported === 'push' || args.imported === 'disabled') {
            return args.imported;
        }
        const existing =
            typeof args.existing === 'string' ? args.existing.trim().toLowerCase() : '';
        if (existing === 'pull' || existing === 'push' || existing === 'disabled') {
            return existing;
        }
        if (args.workValue) return args.workValue;
        return undefined;
    }

    private resolveDeployProvider(args: {
        requested?: string | null;
        imported?: string | null;
        existing?: unknown;
        workValue?: string | null;
    }): string | undefined {
        if (args.requested === null) return undefined;
        if (typeof args.requested === 'string' && args.requested.trim().length > 0) {
            return args.requested.trim();
        }
        if (typeof args.imported === 'string' && args.imported.trim().length > 0) {
            return args.imported.trim();
        }
        const existing = this.readString(args.existing);
        if (existing) return existing;
        if (typeof args.workValue === 'string' && args.workValue.trim().length > 0) {
            return args.workValue.trim();
        }
        return undefined;
    }

    private buildSchedule(
        work: Work,
        imported?: ResolvedWorksConfig | null,
    ): Record<string, unknown> | undefined {
        if (work.scheduledUpdatesEnabled && work.scheduledCadence) {
            return {
                enabled: true,
                cadence: work.scheduledCadence,
            };
        }

        if (imported?.scheduleCadence) {
            return {
                enabled: true,
                cadence: imported.scheduleCadence,
            };
        }

        return undefined;
    }

    private formatRepositoryTarget(work: Work, role: 'data' | 'work' | 'website'): string {
        const target = this.getRepositoryTarget(work, role);
        return `${target.owner}/${target.repo}`;
    }

    private getRepositoryTarget(
        work: Work,
        role: 'data' | 'work' | 'website',
    ): Required<RepositoryTarget> {
        switch (role) {
            case 'work':
                return {
                    owner: work.getRepoOwner('work'),
                    repo: work.getMainRepo(),
                };
            case 'website':
                return {
                    owner: work.getRepoOwner('website'),
                    repo: work.getWebsiteRepo(),
                };
            case 'data':
            default:
                return {
                    owner: work.getRepoOwner('data'),
                    repo: work.getDataRepo(),
                };
        }
    }

    private async resolveWorksConfigPath(repoDir: string): Promise<string> {
        return path.join(repoDir, WORKS_CONFIG_FILEPATH);
    }

    private async readExistingRaw(filePath: string): Promise<Record<string, unknown>> {
        try {
            const content = await fs.readFile(filePath, 'utf-8');
            // As `DataRepository` reads it: an alias into its own anchor is left
            // out, so the member's other settings are carried into the new file.
            return this.worksConfigService.parse(content, {
                recursiveAliases: 'drop',
                onDropped: (paths) =>
                    this.logger.warn(
                        `${WORKS_CONFIG_FILEPATH} has a YAML alias that refers to its own anchor at ` +
                            `${paths.join(', ')}; writing the file without it.`,
                    ),
            }).raw;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                return {};
            }
            // A file that nests or expands beyond any real one is written afresh,
            // as `DataRepository` reads it: absent.
            if (error instanceof WorksYamlRefusedError) {
                this.logger.warn(`${error.message}; writing a fresh file in its place.`);
                return {};
            }

            throw error;
        }
    }

    private withoutUndefined(value: Record<string, unknown>): Record<string, unknown> {
        return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
    }

    private readString(value: unknown): string | undefined {
        return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
    }

    private readRecord(value: unknown): Record<string, unknown> | undefined {
        return value && typeof value === 'object' && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : undefined;
    }

    private resolveStringField(options: {
        requested?: string | null;
        imported?: string;
        existing: unknown;
    }): string | undefined {
        if (options.requested === null) {
            return undefined;
        }

        return options.requested || options.imported || this.readString(options.existing);
    }

    private resolveProviders(options: {
        requested?: ProvidersDto | null;
        imported?: ProvidersDto;
        existing: unknown;
    }): ProvidersDto | Record<string, unknown> | undefined {
        if (options.requested === null) {
            return undefined;
        }

        return options.requested || options.imported || this.readRecord(options.existing);
    }
}
