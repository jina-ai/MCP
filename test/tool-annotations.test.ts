import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getDisplayName } from '@modelcontextprotocol/sdk/shared/metadataUtils.js';
import packageJson from '../package.json';
import worker from '../src/index.js';
import { registerJinaTools } from '../src/tools/jina-tools.js';
import { respond, stubFetch } from './helpers.js';

/**
 * Every MCP tool carries the same shape of metadata: top-level title, the
 * five-field annotations object, and the SDK's default forbidden task support,
 * in the same order on both the in-memory transport and the Worker HTTP routes.
 */
const TOOL_CONTRACT = [
    { name: 'primer', title: 'Get Session Context', openWorldHint: false },
    { name: 'guess_datetime_url', title: 'Guess Page Datetime', openWorldHint: true },
    { name: 'capture_screenshot_url', title: 'Capture Page Screenshot', openWorldHint: true },
    { name: 'read_url', title: 'Read URL', openWorldHint: true },
    { name: 'search_web', title: 'Search Web', openWorldHint: true },
    { name: 'search_arxiv', title: 'Search arXiv', openWorldHint: true },
    { name: 'search_ssrn', title: 'Search SSRN', openWorldHint: true },
    { name: 'search_jina_blog', title: 'Search Jina Blog', openWorldHint: false },
    { name: 'search_images', title: 'Search Images', openWorldHint: true },
    { name: 'sort_by_relevance', title: 'Sort by Relevance', openWorldHint: false },
    { name: 'deduplicate_strings', title: 'Deduplicate Strings', openWorldHint: false },
    { name: 'decide', title: 'Answer Closed Questions', openWorldHint: false },
    { name: 'security_check', title: 'Run Security Check', openWorldHint: false },
    { name: 'extract_pdf', title: 'Extract PDF', openWorldHint: true },
    { name: 'deep_research', title: 'Deep Research', openWorldHint: true },
] as const;

type ToolContract = (typeof TOOL_CONTRACT)[number];

const CONTRACT_BY_NAME = new Map<string, ToolContract>(TOOL_CONTRACT.map((entry) => [entry.name, entry]));

let stub: ReturnType<typeof stubFetch> | undefined;
afterEach(() => {
    stub?.restore();
    stub = undefined;
});

/**
 * Declare the tools capability so a server with no enabled tools still answers
 * tools/list with an empty list instead of method not found.
 */
async function connect(enabledTools: Set<string> | null = null) {
    const server = new McpServer({ name: 'test', version: '0.0.0' }, { capabilities: { tools: {} } });
    registerJinaTools(server, () => ({
        bearerToken: 'key',
        apiBaseUrl: 'https://api.jina.ai',
        context: { timestamp: { utc: '2026-12-25T00:00:00.000Z' } },
    }), enabledTools);
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    return client;
}

function assertAnnotatedTool(tool: any) {
    const entry = CONTRACT_BY_NAME.get(tool.name);
    assert.ok(entry, `unexpected tool ${tool.name}`);
    assert.equal(tool.title, entry.title, tool.name);
    assert.ok(typeof tool.title === 'string' && tool.title.length > 0, tool.name);
    assert.equal(getDisplayName(tool), entry.title, tool.name);
    assert.deepEqual(tool.annotations, {
        title: entry.title,
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: entry.openWorldHint,
    }, tool.name);
    assert.equal(tool.annotations.title, tool.title, tool.name);
    assert.deepEqual(tool.execution, { taskSupport: 'forbidden' }, tool.name);
    assert.ok(typeof tool.description === 'string' && tool.description.length > 0, tool.name);
}

const texts = (result: any): string[] => result.content.map((item: any) => item.text);

const BASE = 'https://mcp.jina.ai';
const env = { VITE_GHOST_API_KEY: 'ghost-key', API_BASE_URL: 'https://api.jina.ai' } as any;
const ctx = { waitUntil() { }, passThroughOnException() { } } as any;

const fetchWorker = (path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(BASE + path, init), env, ctx);

const postJson = (path: string, body: string, headers: Record<string, string> = {}) =>
    fetchWorker(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body,
    });

const rpcResult = async (response: Response) => {
    const text = await response.text();
    const line = text.split('\n').find((entry) => entry.startsWith('data: '));
    return line ? JSON.parse(line.slice(6)) : JSON.parse(text);
};

const TOOLS_LIST_BODY = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
const INIT_BODY = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
    },
});

const projectTool = (tool: any) => ({
    name: tool.name,
    title: tool.title,
    annotations: tool.annotations,
    inputSchema: tool.inputSchema,
    execution: tool.execution,
});

test('InMemoryTransport lists all 15 tools in registration order with exact titles and annotations', async () => {
    const client = await connect();
    const { tools } = await client.listTools();

    assert.equal(tools.length, TOOL_CONTRACT.length);
    assert.deepEqual(tools.map((tool) => tool.name), TOOL_CONTRACT.map((entry) => entry.name));
    for (const tool of tools) assertAnnotatedTool(tool);

    const titles = tools.map((tool) => tool.title);
    assert.equal(new Set(titles).size, tools.length);
    assert.ok(titles.every((title) => typeof title === 'string' && title.length > 0));

    const closed = tools.filter((tool) => tool.annotations?.openWorldHint === false).map((tool) => tool.name).sort();
    assert.deepEqual(closed, ['decide', 'deduplicate_strings', 'primer', 'search_jina_blog', 'security_check', 'sort_by_relevance']);
    const open = tools.filter((tool) => tool.annotations?.openWorldHint === true).map((tool) => tool.name).sort();
    assert.deepEqual(open, ['capture_screenshot_url', 'deep_research', 'extract_pdf', 'guess_datetime_url', 'read_url', 'search_arxiv', 'search_images', 'search_ssrn', 'search_web']);
});

test('primer keeps its empty schema and answers with or without arguments', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const primer = tools.find((tool) => tool.name === 'primer');

    assert.deepEqual(primer?.inputSchema, {
        $schema: 'http://json-schema.org/draft-07/schema#',
        type: 'object',
        properties: {},
    });

    const withEmptyObject = await client.callTool({ name: 'primer', arguments: {} }) as any;
    assert.equal(withEmptyObject.isError, undefined);
    assert.match(texts(withEmptyObject).join('\n'), /utc:/);

    const withoutArguments = await client.callTool({ name: 'primer' }) as any;
    assert.equal(withoutArguments.isError, undefined);
    assert.match(texts(withoutArguments).join('\n'), /utc:/);
});

test('the other 14 tools keep strict object schemas and decide and security_check list no null or empty schema pieces', async () => {
    const client = await connect();
    const { tools } = await client.listTools();

    const others = tools.filter((tool) => tool.name !== 'primer');
    assert.equal(others.length, 14);
    for (const tool of others) {
        const schema = tool.inputSchema as any;
        assert.equal(schema.type, 'object', tool.name);
        assert.equal(schema.additionalProperties, false, tool.name);
        assert.ok(schema.properties && Object.keys(schema.properties).length > 0, tool.name);
    }

    for (const name of ['decide', 'security_check']) {
        const tool = tools.find((entry) => entry.name === name);
        assert.ok(tool, name);
        const serialized = JSON.stringify(tool.inputSchema);
        assert.doesNotMatch(serialized, /"null"/, name);
        assert.doesNotMatch(serialized, /nullable/, name);
        assert.doesNotMatch(serialized, /"items":\{\}/, name);
        assert.doesNotMatch(serialized, /"additionalProperties":\{\}/, name);
    }
});

test('decide and security_check accept an object state through z.preprocess', async () => {
    const state = { command: 'rm -rf /tmp/demo' };
    const securityIndex = {
        schema_version: 1,
        version: '1.0.0',
        packs: [{ id: 'security-triage', version: '1.0.0', questions: ['sq-test-001'] }],
        questions: [{ id: 'sq-test-001', pack: 'security-triage', type: 'noul', title: 'Test question' }],
    };
    const securityPack = {
        schema_version: 1,
        version: '1.0.0',
        pack: 'security-triage',
        title: 'Test pack',
        questions: { 'sq-test-001': { type: 'noul', instructions: 'Is this risky?' } },
    };

    const fetchStub = stubFetch((call) => {
        if (call.host === 'raw.githubusercontent.com') {
            return respond(call.url, 200, call.url.endsWith('/index.json') ? securityIndex : securityPack);
        }
        if (call.host === 'api.jina.ai') {
            const answers: Record<string, unknown> = {};
            for (const id of Object.keys(call.body.questions ?? {})) {
                answers[id] = { type: 'noul', noul: id === 'safe' ? 0.91 : 0.9 };
            }
            return respond(call.url, 200, { model: 'jina-decision-v1', answers });
        }
        throw new Error(`unexpected fetch ${call.url}`);
    });
    stub = fetchStub;

    const client = await connect();
    const decision = await client.callTool({
        name: 'decide',
        arguments: {
            state,
            questions: [{ id: 'safe', type: 'noul', instructions: 'Is this command safe?' }],
        },
    }) as any;
    assert.equal(decision.isError, undefined);
    assert.match(texts(decision).join('\n'), /safe:/);

    const security = await client.callTool({
        name: 'security_check',
        arguments: { state, pack: 'security-triage' },
    }) as any;
    assert.equal(security.isError, undefined);
    assert.match(texts(security).join('\n'), /sq-test-001:/);

    const decisionCalls = fetchStub.calls.filter((call) => call.host === 'api.jina.ai');
    assert.equal(decisionCalls.length, 2);
    for (const call of decisionCalls) {
        assert.equal(call.body.state, JSON.stringify(state));
    }
});

test('filtered InMemoryTransport registration keeps order and annotations', async () => {
    const three = await connect(new Set(['primer', 'read_url', 'decide']));
    const { tools } = await three.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ['primer', 'read_url', 'decide']);
    for (const tool of tools) assertAnnotatedTool(tool);

    const none = await connect(new Set());
    const empty = await none.listTools();
    assert.deepEqual(empty.tools, []);
});

test('worker /v1 and /mcp tools/list match InMemoryTransport tool definitions', async () => {
    const client = await connect();
    const baseline = (await client.listTools()).tools.filter((tool) => tool.name !== 'deep_research');
    assert.equal(baseline.length, TOOL_CONTRACT.length - 1);

    for (const path of ['/v1', '/mcp']) {
        const response = await postJson(path, TOOLS_LIST_BODY);
        assert.equal(response.status, 200, path);
        const message = await rpcResult(response);
        const tools = message.result.tools as any[];
        assert.equal(tools.length, baseline.length, path);
        assert.deepEqual(tools.map((tool) => tool.name), baseline.map((tool) => tool.name), path);
        assert.ok(!tools.some((tool) => tool.name === 'deep_research'), path);
        assert.deepEqual(tools.map(projectTool), baseline.map(projectTool), path);
        for (const tool of tools) assertAnnotatedTool(tool);
    }

    const optIn = await postJson('/v1?include_tools=deep_research', TOOLS_LIST_BODY);
    assert.equal(optIn.status, 200);
    const optInTools = (await rpcResult(optIn)).result.tools as any[];
    assert.deepEqual(optInTools.map((tool) => tool.name), ['deep_research']);
    for (const tool of optInTools) assertAnnotatedTool(tool);
});

test('worker tag and tool filters keep annotations and refuse disabled tools', async () => {
    const listed = async (path: string) => {
        const response = await postJson(path, TOOLS_LIST_BODY);
        assert.equal(response.status, 200, path);
        const message = await rpcResult(response);
        const tools = message.result.tools as any[];
        for (const tool of tools) assertAnnotatedTool(tool);
        return tools;
    };

    const decisionTools = await listed('/v1?include_tags=decision');
    assert.deepEqual(decisionTools.map((tool) => tool.name), ['decide', 'security_check']);
    assert.ok(decisionTools.every((tool) => tool.annotations.openWorldHint === false));

    const nonSearchTools = await listed('/v1?exclude_tags=search');
    assert.deepEqual(nonSearchTools.map((tool) => tool.name), [
        'primer', 'guess_datetime_url', 'capture_screenshot_url', 'read_url',
        'sort_by_relevance', 'deduplicate_strings', 'decide', 'security_check', 'extract_pdf',
    ]);

    const researchTools = await listed('/v1?include_tags=research');
    assert.deepEqual(researchTools.map((tool) => tool.name), ['deep_research']);

    const withoutDeepResearch = await listed('/v1?exclude_tools=deep_research');
    assert.equal(withoutDeepResearch.length, 14);
    assert.ok(!withoutDeepResearch.some((tool) => tool.name === 'deep_research'));

    const includedTools = await listed('/v1?include_tools=primer,read_url');
    assert.deepEqual(includedTools.map((tool) => tool.name), ['primer', 'read_url']);

    const refused = await rpcResult(await postJson('/v1?include_tools=primer', JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'search_web', arguments: { query: 'harbours' } },
    })));
    assert.equal(refused.result.isError, true);
});

test('worker discovery and initialize report packageJson.version', async () => {
    const version = packageJson.version;
    assert.ok(typeof version === 'string' && version.length > 0);

    const descriptorResponse = await fetchWorker('/v1', { headers: { Accept: 'application/json' } });
    assert.equal(descriptorResponse.status, 200);
    assert.match(descriptorResponse.headers.get('content-type') || '', /application\/json/);
    const descriptor = await descriptorResponse.json() as any;
    assert.equal(descriptor.version, version);

    const cardResponse = await fetchWorker('/.well-known/mcp/server-card.json');
    assert.equal(cardResponse.status, 200);
    const card = await cardResponse.json() as any;
    assert.equal(card.version, version);

    const initResponse = await postJson('/v1', INIT_BODY);
    assert.equal(initResponse.status, 200);
    const init = await rpcResult(initResponse);
    assert.equal(init.result.serverInfo.version, version);
});
