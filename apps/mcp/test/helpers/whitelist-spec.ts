import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WHITELIST } from '../../src/openapi-tools/whitelist.js';
import { isHeldBack } from '../../src/openapi-tools/privileged-tools.js';

/**
 * Tool names the server registers on its own with `@Tool()` decorators
 * (`ping`, `register_work` and the `kb.*` namespace), independent of the
 * OpenAPI whitelist.
 */
export const BUILT_IN_TOOLS = [
	'ping',
	'register_work',
	'kb.list',
	'kb.get',
	'kb.create',
	'kb.update',
	'kb.lock'
] as const;

/**
 * The verbs that ANSWER a human gate (the Inbox reply that approves, rejects
 * or resumes a parked run, an escalation's resolve, a Goal's DoD approval).
 * The whitelist leaves them out on purpose; see the note in `whitelist.ts`
 * and `HUMAN_GATE_PATHS` in `whitelist-tasks-inbox-goals-fleet.spec.ts`.
 * Listed by name: a word match such as /reject|approve|resume/ also hits
 * legitimate tools (`reject_task`, `add_task_approver`,
 * `fleet_schedules_resume`).
 */
export const GATE_ANSWERING_TOOLS = ['reply_inbox_item', 'resolve_task_escalation', 'approve_goal_dod'] as const;

/**
 * An OpenAPI document that contains exactly one operation per WHITELIST
 * entry, so a bootstrap test can register the real whitelist without the
 * API's full generated spec. Path parameters are derived from the `{name}`
 * segments; every write operation gets a single optional `message` body
 * field.
 */
export function buildWhitelistOpenApiSpec(): Record<string, unknown> {
	const paths: Record<string, Record<string, unknown>> = {};
	for (const entry of WHITELIST) {
		const method = entry.method.toLowerCase();
		const parameters = [...entry.path.matchAll(/\{([^}]+)\}/g)].map((match) => ({
			name: match[1],
			in: 'path',
			required: true,
			schema: { type: 'string' }
		}));
		const operation: Record<string, unknown> = {
			operationId: `${method}_${entry.path}`,
			summary: `${entry.method} ${entry.path}`,
			parameters
		};
		if (method !== 'get' && method !== 'delete') {
			operation.requestBody = {
				content: {
					'application/json': {
						schema: { type: 'object', properties: { message: { type: 'string' } } }
					}
				}
			};
		}
		paths[entry.path] = { ...(paths[entry.path] ?? {}), [method]: operation };
	}
	return { openapi: '3.0.0', info: { title: 'Whitelist test spec', version: '0.0.0' }, paths };
}

/** Write {@link buildWhitelistOpenApiSpec} to a fresh temp file and return its path. */
export function writeWhitelistOpenApiSpec(): string {
	const file = join(mkdtempSync(join(tmpdir(), 'mcp-whitelist-spec-')), 'openapi.json');
	writeFileSync(file, JSON.stringify(buildWhitelistOpenApiSpec()));
	return file;
}

/**
 * The tool names the whitelist exposes with the privileged switch off (the
 * default): every entry's `toolName`, minus the held-back ones.
 */
export function expectedWhitelistToolNames(): string[] {
	return WHITELIST.map((entry) => {
		if (!entry.toolName) throw new Error(`Whitelist entry ${entry.method} ${entry.path} has no toolName`);
		return entry.toolName;
	}).filter((name) => !isHeldBack(name, false));
}
