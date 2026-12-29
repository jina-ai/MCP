import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse as yamlParse } from 'yaml';
import packageJson from '../package.json';
import worker from '../src/index.js';
import { checkBearerToken, describeApiError } from '../src/utils/api-error-handler.js';
import { respond, stubFetch } from './helpers.js';

/**
 * HTTP surface of the Worker: MCP routes, their aliases, discovery documents,
 * and the compatibility paths clients hit before they can talk JSON-RPC.
 */
const BASE = 'https://mcp.jina.ai';
const env = { VITE_GHOST_API_KEY: 'ghost-key', API_BASE_URL: 'https://api.jina.ai' } as any;
const ctx = { waitUntil() { }, passThroughOnException() { } } as any;

const fetchWorker = (path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(BASE + path, init), env, ctx);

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

const postJson = (path: string, body: string, headers: Record<string, string> = {}) =>
    fetchWorker(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body,
    });

const sseResult = async (response: Response) => {
    const text = await response.text();
    const line = text.split('\n').find((entry) => entry.startsWith('data: '));
    return line ? JSON.parse(line.slice(6)) : text;
};

test('POST /v1 without Accept is treated as accepting both JSON and SSE', async () => {
    const response = await postJson('/v1', INIT_BODY);

    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /text\/event-stream/);
    const message = await sseResult(response);
    assert.equal(message.result.serverInfo.name, 'Jina AI Official MCP Server');
});

test('POST /v1 keeps a compliant Accept header working', async () => {
    const response = await postJson('/v1', INIT_BODY, { Accept: 'application/json, text/event-stream' });

    assert.equal(response.status, 200);
    const message = await sseResult(response);
    assert.equal(message.id, 1);
});

for (const path of ['/mcp', '/mcp/', '/v1/', '/sse', '/sse/message']) {
    test(`POST ${path} is an MCP alias`, async () => {
        const response = await postJson(path, INIT_BODY);

        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type') || '', /text\/event-stream/);
    });
}

test('HEAD /v1 returns 200 with CORS and JSON content type and no body', async () => {
    const response = await fetchWorker('/v1', { method: 'HEAD' });

    assert.equal(response.status, 200);
    assert.equal(response.body, null);
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
});

for (const path of ['/v1', '/v1/', '/mcp', '/mcp/']) {
    test(`GET ${path} with Accept */* returns a JSON server descriptor`, async () => {
        const response = await fetchWorker(path, { headers: { Accept: '*/*' } });

        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type') || '', /application\/json/);
        assert.equal(response.headers.get('access-control-allow-origin'), '*');
        const info = await response.json() as any;
        assert.equal(info.version, packageJson.version);
        assert.equal(info.endpoint, 'https://mcp.jina.ai/v1');
        assert.equal(info.method, 'POST');
        assert.equal(info.tools_count, 15);
        assert.equal(info.tools.length, 15);
        assert.ok(info.tools.includes('deep_research'));
        assert.equal(info.api_key.free_key, 'https://jina.ai/?sui=apikey');
        assert.match(info.api_key.note, /10M-token/);
        assert.match(info.server_card, /server-card\.json$/);
    });
}

test('GET /v1 with Accept application/json also returns the descriptor', async () => {
    const response = await fetchWorker('/v1', { headers: { Accept: 'application/json' } });

    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /application\/json/);
});

test('POST / with a JSON-RPC body reaches the MCP handler, while GET / stays YAML', async () => {
    const post = await postJson('/', INIT_BODY);
    assert.equal(post.status, 200);
    assert.match(post.headers.get('content-type') || '', /text\/event-stream/);
    const message = await sseResult(post);
    assert.equal(message.id, 1);

    const get = await fetchWorker('/');
    assert.equal(get.status, 200);
    assert.match(get.headers.get('content-type') || '', /text\/yaml/);
    const info = yamlParse(await get.text()) as any;
    assert.match(info.usage, /Claude Code:/);
    assert.match(info.usage, /OpenAI Codex:/);
    assert.match(info.usage, /codex mcp add jina --url https:\/\/mcp\.jina\.ai\/v1 --bearer-token-env-var JINA_API_KEY/);
    assert.match(info.usage, /mcpServers/);
    assert.equal(info.get_api_key, 'https://jina.ai/?sui=apikey');
    assert.match(info.api_key_note, /10M-token/);
    assert.match(info.api_key_note, /no signup/);
    assert.equal(info.tools_count, 15);
    assert.ok(info.tools.some((tool: string) => tool.startsWith('deep_research - ')));
    assert.match(info.api_key.needed, /deep_research/);
    assert.match(info.endpoints.mcp, /Alias for \/v1/);
    assert.doesNotMatch(JSON.stringify(info), /signing up for an account/);
});

test('HEAD / returns 200 with no body', async () => {
    const response = await fetchWorker('/', { method: 'HEAD' });

    assert.equal(response.status, 200);
    assert.equal(response.body, null);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
});

test('POST /v1 accepts a future dated MCP-Protocol-Version without 400', async () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} });
    const response = await postJson('/v1', body, {
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2026-07-28',
    });

    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /"id":7/);
});

test('POST /v1 still rejects a malformed MCP-Protocol-Version', async () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} });
    const response = await postJson('/v1', body, {
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': 'not-a-date',
    });

    assert.equal(response.status, 400);
});

for (const path of [
    '/.well-known/mcp/server-card.json',
    '/.well-known/mcp.json',
    '/v1/.well-known/mcp/server-card.json',
    '/mcp/.well-known/mcp/server-card.json',
    '/v1/server-card',
    '/mcp/server-card',
]) {
    test(`GET ${path} returns the MCP server card with all 15 tools`, async () => {
        const response = await fetchWorker(path);

        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type') || '', /application\/json/);
        const card = await response.json() as any;
        assert.equal(card.$schema, 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json');
        assert.match(card.name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
        assert.equal(card.name, 'ai.jina/mcp');
        assert.equal(card.version, packageJson.version);
        assert.ok(card.description.length <= 100);
        assert.equal(card.remotes[0].type, 'streamable-http');
        assert.equal(card.remotes[0].url, 'https://mcp.jina.ai/v1');
        assert.ok(card.remotes[0].supportedProtocolVersions.includes('2025-11-25'));
        assert.equal(card.tool_count, 15);
        assert.equal(new Set(card.tools).size, 15);
        assert.ok('search' in card.tags && 'decision' in card.tags && 'research' in card.tags);
        assert.deepEqual(card.tags.research, ['deep_research']);
        assert.ok('safety_filter' in card.parameters && 'verify' in card.parameters);
        assert.equal(card.authentication.type, 'bearer');
        assert.equal(card.authentication.required, false);
        assert.equal(card.authentication.free_key, 'https://jina.ai/?sui=apikey');
    });
}

const PROTECTED_RESOURCE_PATHS = [
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/v1',
    '/v1/.well-known/oauth-protected-resource',
    '/v1.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp',
    '/mcp/.well-known/oauth-protected-resource',
    '/mcp.well-known/oauth-protected-resource',
    '/sse.well-known/oauth-protected-resource',
];

for (const path of PROTECTED_RESOURCE_PATHS) {
    test(`GET ${path} names no OAuth authorization server and supports Bearer headers`, async () => {
        const response = await fetchWorker(path);

        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type') || '', /application\/json/);
        const metadata = await response.json() as any;
        assert.equal(metadata.resource, 'https://mcp.jina.ai/v1');
        assert.deepEqual(metadata.authorization_servers, []);
        assert.deepEqual(metadata.bearer_methods_supported, ['header']);
    });
}

for (const path of [
    '/.well-known/oauth-authorization-server',
    '/.well-known/oauth-authorization-server/v1',
    '/.well-known/openid-configuration',
    '/.well-known/openid-configuration/v1',
    '/v1/.well-known/openid-configuration',
]) {
    test(`GET ${path} stays 404 so clients do not start OAuth registration`, async () => {
        const response = await fetchWorker(path);

        assert.equal(response.status, 404);
        const body = await response.json() as any;
        assert.equal(body.error, 'not_found');
        assert.match(body.message, /Jina API key/);
        assert.doesNotMatch(body.message, /signing up for an account/);
    });
}

test('OPTIONS /v1 answers a CORS preflight without creating a server', async () => {
    const response = await fetchWorker('/v1', { method: 'OPTIONS' });

    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.match(response.headers.get('access-control-allow-methods') || '', /POST/);
    assert.match(response.headers.get('access-control-allow-headers') || '', /Authorization/);
    assert.equal(response.headers.get('access-control-expose-headers'), 'mcp-session-id');
});

test('a missing or rejected key points to the free 10M-token key with no signup', async () => {
    const missing = checkBearerToken(undefined);
    assert.ok(missing);
    assert.match(missing.content[0].text, /^Please set your API key/);
    assert.match(missing.content[0].text, /10M-token/);
    assert.match(missing.content[0].text, /no signup/);
    assert.match(missing.content[0].text, /https:\/\/jina\.ai\/\?sui=apikey/);
    assert.doesNotMatch(missing.content[0].text, /signing up for an account/);

    const rejected = await describeApiError(respond('https://api.jina.ai/v1/rerank', 401, { detail: 'Invalid API key' }));
    assert.match(rejected, /^Authentication failed\./);
    assert.match(rejected, /10M-token/);
    assert.match(rejected, /no signup/);
    assert.match(rejected, /https:\/\/jina\.ai\/\?sui=apikey/);
    assert.doesNotMatch(rejected, /signing up for an account/);
});

test('initialize instructions route local command/tool gating and visual chart/table verification', async () => {
    const response = await postJson('/v1', INIT_BODY);
    assert.equal(response.status, 200);
    const message = await sseResult(response);
    const instructions: string = message.result.instructions;
    assert.match(instructions, /command-safety/);
    assert.match(instructions, /tool-guardrails/);
    assert.match(instructions, /capture_screenshot_url/);
    assert.match(instructions, /extract_pdf/);
    assert.match(instructions, /tables, code blocks/);
    assert.match(instructions, /fail closed/);
    assert.doesNotMatch(instructions, /deep_research/);

    const withResearch = await sseResult(await postJson('/v1?include_tags=research', INIT_BODY));
    assert.match(withResearch.result.instructions, /deep_research/);
});

test('self-hosted API_BASE_URL routes decide calls to the configured endpoint', async () => {
    const stub = stubFetch((call) => respond(call.url, 200, {
        answers: { safe: { type: 'noul', noul: 0.91 } },
    }));
    try {
        const customEnv = { ...env, API_BASE_URL: 'https://decision.internal.example' };
        const body = JSON.stringify({
            jsonrpc: '2.0',
            id: 9,
            method: 'tools/call',
            params: {
                name: 'decide',
                arguments: {
                    state: '{"command":"rm -rf /tmp/demo"}',
                    questions: [{ id: 'safe', type: 'noul', instructions: 'Is this command safe?' }],
                },
            },
        });
        const response = await worker.fetch(new Request(BASE + '/v1', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json, text/event-stream',
                Authorization: 'Bearer test-key',
            },
            body,
        }), customEnv, ctx);

        assert.equal(response.status, 200);
        const message = await sseResult(response);
        assert.equal(stub.calls.length, 1);
        assert.equal(stub.calls[0].url, 'https://decision.internal.example/v1/decisions');
        assert.equal(message.result.isError, undefined);
        assert.match(message.result.content[0].text, /noul: 0\.91/);
    } finally {
        stub.restore();
    }
});
