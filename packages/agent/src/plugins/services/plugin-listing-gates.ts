import { EVER_AI_PLUGIN_ID } from '@ever-works/contracts';

/**
 * Plugins listed only while a condition holds — Ever AI, for one, is listed
 * among the AI providers only while the installation is connected to Ever
 * Platform and its operator switched it on.
 *
 * A gate is set by the module that knows the condition (`setPluginListingGate`)
 * and read where plugins are listed or picked by default
 * (`withheldPluginIds`): a withheld plugin is left out of the plugin lists and
 * is never the "first enabled" provider of its capability. It stays registered
 * and loaded; a Work that pinned it keeps its choice, and the plugin itself
 * says it is not available.
 */
export type PluginListingGate = () => boolean | Promise<boolean>;

const NEVER: PluginListingGate = () => false;

/**
 * The plugins withheld until the module that knows their condition sets a
 * gate. Ever AI is never listed in a process without a connection to Ever
 * Platform: Ever Connect switched off (its module is not even loaded), or the
 * Trigger.dev worker.
 */
const DEFAULT_GATES: ReadonlyMap<string, PluginListingGate> = new Map([[EVER_AI_PLUGIN_ID, NEVER]]);

const gates = new Map<string, PluginListingGate>(DEFAULT_GATES);
const EMPTY: ReadonlySet<string> = new Set();

/**
 * Lists `pluginId` only while `gate` answers true; `null` removes the gate
 * (back to the default one, for a plugin withheld by default).
 */
export function setPluginListingGate(pluginId: string, gate: PluginListingGate | null): void {
    const fallback = DEFAULT_GATES.get(pluginId);
    if (gate) gates.set(pluginId, gate);
    else if (fallback) gates.set(pluginId, fallback);
    else gates.delete(pluginId);
}

/** The plugins whose gate answers false now. A gate that fails withholds its plugin. */
export async function withheldPluginIds(): Promise<ReadonlySet<string>> {
    if (gates.size === 0) return EMPTY;
    const withheld = new Set<string>();
    await Promise.all(
        [...gates].map(async ([pluginId, gate]) => {
            let listed = false;
            try {
                listed = (await gate()) === true;
            } catch {
                listed = false;
            }
            if (!listed) withheld.add(pluginId);
        }),
    );
    return withheld;
}
