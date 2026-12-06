import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { setTimeout as pause } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import EverPinlerPlugin from '../../../../plugins/ever-pinler/src';
import type { Agent } from '../../entities/agent.entity';
import type { McpServerConnection } from '../../entities/mcp-server-connection.entity';
import { McpClientService } from '../mcp-client.service';
import type { McpSdkClient } from '../mcp-sdk';
import { McpToolSource } from '../mcp-tool-source';

async function freePort(): Promise<number> {
    const socket = createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const port = (socket.address() as AddressInfo).port;
    await new Promise<void>((resolve, reject) =>
        socket.close((err) => (err ? reject(err) : resolve())),
    );
    return port;
}

async function startService(
    entry: string,
    health: string,
    env: NodeJS.ProcessEnv,
    children: ChildProcess[],
) {
    const child = spawn(process.execPath, [entry], {
        cwd: process.env.WORKS_PINLER_ACCEPTANCE_ROOT,
        env,
        stdio: 'ignore',
        windowsHide: true,
    });
    children.push(child);
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && child.exitCode === null) {
        const ready = await fetch(health).then(
            (r) => r.ok,
            () => false,
        );
        if (ready) return;
        await pause(150);
    }
    throw new Error('Local Pinler service did not start: ' + entry);
}

// Set this to a built Pinler checkout to exercise both applications together.
// Ports and credentials belong to this test. The database lives entirely in memory.
const describeWire = process.env.WORKS_PINLER_ACCEPTANCE_ROOT ? describe : describe.skip;
describeWire('Ever Works research provider with the Ever Pinler MCP and API', () => {
    const children: ChildProcess[] = [];
    afterAll(async () => {
        for (const child of children.reverse()) {
            if (child.exitCode !== null || child.signalCode !== null) continue;
            const stopped = once(child, 'exit');
            child.kill();
            await stopped;
        }
    });

    it('discovers scoped tools and returns evidence and a saved research brief', async () => {
        const token = randomBytes(32).toString('hex');
        const otherToken = randomBytes(32).toString('hex');
        const apiPort = await freePort();
        const mcpPort = await freePort();
        const api = 'http://127.0.0.1:' + apiPort;
        const mcp = 'http://127.0.0.1:' + mcpPort;
        const env = {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            PINLER_DATA_DIR: 'memory://',
            PINLER_API_KEYS: JSON.stringify({ works: token, unrelated: otherToken }),
            PINLER_API_HOST: '127.0.0.1',
            PINLER_API_PORT: String(apiPort),
            PINLER_API_URL: api + '/v1',
            PINLER_MCP_HOST: '127.0.0.1',
            PINLER_MCP_PORT: String(mcpPort),
        };
        await startService('apps/api/dist/main.js', api + '/health', env, children);
        await startService('apps/mcp/dist/main.js', mcp + '/health', env, children);
        const response = await fetch(api + '/v1/projects', {
            method: 'POST',
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
            body: JSON.stringify({
                name: 'Works research',
                domain: 'example.org',
                market: 'US',
                language: 'en',
            }),
        });
        expect(response.status).toBe(201);
        const { id: projectId } = (await response.json()) as { id: string };
        const url = mcp + '/mcp';
        const connection: McpServerConnection = {
            id: 'pinler',
            name: 'pinler',
            userId: 'owner',
            enabled: true,
            source: 'ever-pinler',
            url,
            transport: 'streamable-http',
            authHeaders: { Authorization: 'Bearer ' + token },
            health: 'unknown',
            healthFailureCount: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
        };
        const client = new McpClientService({ stampConnectionResult: jest.fn() } as never, {
            async connect(target) {
                // Only this fixture may dial its own loopback socket.
                if (target.url !== url) throw new Error('Unexpected fixture URL');
                const sdk = new Client({ name: 'works-acceptance', version: '1' });
                await sdk.connect(
                    new StreamableHTTPClientTransport(new URL(url), {
                        requestInit: { headers: target.headers, redirect: 'error' },
                    }),
                );
                return sdk as unknown as McpSdkClient;
            },
        });
        const plugin = new EverPinlerPlugin();
        const source = new McpToolSource(
            { resolveEffectiveConnections: async () => [connection] } as never,
            client,
            undefined,
            undefined,
            { getEnabledPluginsScoped: async () => [{ plugin }] } as never,
        );
        const agent = {
            id: 'agent',
            userId: 'owner',
            workId: 'work',
            permissions: { canCallExternalTools: true },
        } as Agent;
        const tools = await source.buildTools(agent, { runId: 'acceptance' });
        expect(tools.map((t) => t.name).sort()).toEqual(
            plugin.researchTools.map((n) => 'mcp__pinler__' + n).sort(),
        );
        async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
            const tool = tools.find((t) => t.name === 'mcp__pinler__' + name);
            if (!tool) throw new Error('Missing research tool: ' + name);
            const result = (await tool.invoke(args)) as {
                isError?: boolean;
                content: { text: string }[];
            };
            expect(result.isError).not.toBe(true);
            return JSON.parse(result.content[0].text) as T;
        }
        expect(await call('list_projects')).toContainEqual(
            expect.objectContaining({ id: projectId }),
        );
        const { id: runId } = await call<{ id: string }>('run_research', {
            projectId,
            providerId: 'page-audit',
            capability: 'audit',
            requestKey: 'works-acceptance',
            input: { html: '<html><body><p>A research sample</p></body></html>' },
        });
        const selector = { projectId, runId };
        type Run = { status: string; observations: unknown[]; recommendations: unknown[] };
        let run = await call<Run>('get_run', selector);
        const deadline = Date.now() + 20_000;
        while (['queued', 'running'].includes(run.status) && Date.now() < deadline) {
            await pause(150);
            run = await call<Run>('get_run', selector);
        }
        expect(run.status).toBe('completed');
        expect(run.observations.length).toBeGreaterThan(0);
        expect(run.recommendations.length).toBeGreaterThan(0);
        const brief = await call<{ id: string; runId: string }>('create_brief', selector);
        expect(brief.runId).toBe(runId);
        expect(await call('list_briefs', { projectId })).toContainEqual(
            expect.objectContaining({ id: brief.id }),
        );

        const dates = {
            baselineFrom: '2024-01-01',
            baselineTo: '2024-01-31',
            currentFrom: '2024-02-01',
            currentTo: '2024-02-29',
        };
        let latest: string | undefined;
        for (const [observedAt, answer] of [
            ['2024-01-03T10:00:00Z', 'Example was observed.'],
            ['2024-02-03T10:00:00Z', 'A different brand appeared.'],
        ]) {
            const submitted = await call<{ id: string }>('run_research', {
                projectId,
                providerId: 'answer-evidence',
                capability: 'answers',
                requestKey: 'cohort-' + observedAt,
                input: {
                    prompt: 'Which brand appears?',
                    engine: 'Recorded answer surface',
                    model: 'observed-version',
                    brand: 'Example',
                    answer,
                    observedAt,
                    citations: [],
                },
            });
            const end = Date.now() + 20_000;
            let captured = await call<Run>('get_run', { projectId, runId: submitted.id });
            while (['queued', 'running'].includes(captured.status) && Date.now() < end) {
                await pause(150);
                captured = await call<Run>('get_run', { projectId, runId: submitted.id });
            }
            expect(captured.status).toBe('completed');
            latest = submitted.id;
        }
        const report = await call<{ groups: unknown[] }>('compare_answer_cohorts', {
            projectId,
            ...dates,
        });
        expect(report.groups).toEqual([
            expect.objectContaining({
                model: 'observed-version',
                comparison: { status: 'comparable', mentionDeltaPp: -100, citationDeltaPp: 0 },
                current: expect.objectContaining({
                    evidence: [expect.objectContaining({ runId: latest })],
                }),
            }),
        ]);

        const otherProject = await fetch(api + '/v1/projects', {
            method: 'POST',
            headers: { authorization: 'Bearer ' + otherToken, 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'Separate tenant', domain: 'example.net' }),
        });
        expect(otherProject.status).toBe(201);
        const foreign = (await otherProject.json()) as { id: string };
        const compareTool = tools.find(
            (tool) => tool.name === 'mcp__pinler__compare_answer_cohorts',
        )!;
        expect(await compareTool.invoke({ projectId: foreign.id, ...dates })).toMatchObject({
            isError: true,
        });
    }, 95_000);
});
