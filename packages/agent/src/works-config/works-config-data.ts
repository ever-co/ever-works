import type { ResolvedWorksConfig } from './services/works-config.service';

/**
 * A source repository's data config (its `.works/works.yml` as the data
 * repository reads it) without the `kind` and `spec` keys, for an import that
 * copies the rest into the new data repository.
 *
 * Those two describe what kind of Work the repository is for. The import
 * decides that for the new Work (`resolveImportedWorkKind`), and the writer
 * then writes the Work's `kind` and carries the source's `spec` only when it
 * was written for that kind (`WorksConfigWriterService`). Copied as they
 * stand, they would keep a kind the Work does not have (a Repository Work's
 * `kind: repo` and its task checks on a `default` Work), and the writer keeps
 * whatever the file already says.
 */
export function withoutWorkKindAndSpec(config: Record<string, unknown>): Record<string, unknown> {
    const { kind: _kind, spec: _spec, ...rest } = config;
    return rest;
}

export function mergeWorksConfigIntoDataConfig(
    config: Record<string, unknown>,
    workName: string,
    worksConfig?: ResolvedWorksConfig | null,
): Record<string, unknown> {
    if (!worksConfig) {
        return config;
    }

    const metadata =
        config.metadata && typeof config.metadata === 'object' && !Array.isArray(config.metadata)
            ? { ...(config.metadata as Record<string, unknown>) }
            : {};

    if (worksConfig.initialPrompt && !metadata.initial_prompt) {
        metadata.initial_prompt = worksConfig.initialPrompt;
    }

    if (!metadata.last_request_data && worksConfig.initialPrompt) {
        metadata.last_request_data = {
            name: worksConfig.name || workName,
            prompt: worksConfig.initialPrompt,
            model: worksConfig.model,
            providers: worksConfig.providers,
            pluginConfig: {},
        };
    }

    return {
        ...config,
        metadata,
    };
}
