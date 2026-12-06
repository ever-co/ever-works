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

/**
 * Who may enable a plugin for themselves, where that is not everyone. Ever AI
 * is enabled only by an admin of the installation (a platform admin): the
 * organization that connected the installation pays for its requests, and
 * the consent given on Ever Platform covers every request of the
 * installation, whatever the tenant or user that sends it.
 *
 * A gate is set by the module that knows the rule (`setPluginEnableGate`)
 * and read before a plugin is enabled (`mayEnablePlugin`). Until it is set
 * (Ever Connect off, the Trigger.dev worker), Ever AI cannot be enabled at
 * all; it is not listed there either.
 */
export type PluginEnableGate = (userId: string) => boolean | Promise<boolean>;

const NOBODY: PluginEnableGate = () => false;

const DEFAULT_ENABLE_GATES: ReadonlyMap<string, PluginEnableGate> = new Map([
    [EVER_AI_PLUGIN_ID, NOBODY],
]);

const enableGates = new Map<string, PluginEnableGate>(DEFAULT_ENABLE_GATES);

/**
 * Lets `pluginId` be enabled only by a user `gate` answers true for; `null`
 * removes the gate (back to the default one, for a plugin with a default).
 */
export function setPluginEnableGate(pluginId: string, gate: PluginEnableGate | null): void {
    const fallback = DEFAULT_ENABLE_GATES.get(pluginId);
    if (gate) enableGates.set(pluginId, gate);
    else if (fallback) enableGates.set(pluginId, fallback);
    else enableGates.delete(pluginId);
}

/** Whether `userId` may enable `pluginId` for themselves. A gate that fails refuses. */
export async function mayEnablePlugin(pluginId: string, userId: string): Promise<boolean> {
    const gate = enableGates.get(pluginId);
    if (!gate) return true;
    try {
        return (await gate(userId)) === true;
    } catch {
        return false;
    }
}
