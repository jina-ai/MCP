import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import worker from '../src/index.js';
import { registerJinaTools } from '../src/tools/jina-tools.js';
import { SECURITY_PACKS } from '../src/utils/security-check.js';
import { respond, stubFetch } from './helpers.js';

/**
 * The published tool schemas and the runtime input handling behind them: the
 * Zod version they are built with, the Draft-07 JSON Schema every client reads
 * from tools/list, unknown-key stripping, the z.preprocess/z.record edges of
 * decide and security_check, z.url() validation, and the bounded errors of
 * GHSA-mrhx-c7xc-m3w5.
 */
const TOOL_NAMES = [
    'primer', 'guess_datetime_url', 'capture_screenshot_url', 'read_url',
    'search_web', 'search_arxiv', 'search_ssrn', 'search_jina_blog', 'search_images',
    'sort_by_relevance', 'deduplicate_strings', 'decide', 'security_check', 'extract_pdf',
    'deep_research',
];

const REQUIRED_BY_TOOL: Record<string, string[] | undefined> = {
    primer: undefined,
    guess_datetime_url: ['url'],
    capture_screenshot_url: ['url'],
    read_url: ['url'],
    search_web: ['query'],
    search_arxiv: ['query'],
    search_ssrn: ['query'],
    search_jina_blog: ['query'],
    search_images: ['query'],
    sort_by_relevance: ['query', 'documents'],
    deduplicate_strings: ['strings'],
    decide: ['state', 'questions'],
    security_check: ['state', 'pack'],
    extract_pdf: undefined,
    deep_research: ['query'],
};

let stub: ReturnType<typeof stubFetch> | undefined;
afterEach(() => {
    stub?.restore();
    stub = undefined;
});

async function connect() {
    const server = new McpServer({ name: 'test', version: '0.0.0' }, { capabilities: { tools: {} } });
    registerJinaTools(server, () => ({
        bearerToken: 'key',
        apiBaseUrl: 'https://api.jina.ai',
        ghostApiKey: 'ghost-key',
        context: { timestamp: { utc: '2026-12-25T00:00:00.000Z' } },
    }), null);
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    return client;
}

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

const textOf = (result: any): string => (result.content ?? []).map((item: any) => item.text ?? '').join('\n');

function* objectNodes(node: any): Generator<any> {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
        for (const item of node) yield* objectNodes(item);
        return;
    }
    if (node.type === 'object') yield node;
    for (const value of Object.values(node)) yield* objectNodes(value);
}

const toolByName = (tools: any[], name: string) => {
    const tool = tools.find((entry) => entry.name === name);
    assert.ok(tool, `missing tool ${name}`);
    return tool;
};

const answerFor = (question: any) => {
    if (question.type === 'choice') {
        const choice = Object.keys(question.criteria ?? {})[0] ?? 'other';
        return { type: 'choice', choice, confidence: 0.9, probabilities: { [choice]: 0.9 } };
    }
    if (question.type === 'noul') return { type: 'noul', noul: 0.9 };
    return { type: 'score', score: 1, confidence: 0.9, legend: { 0: 'low', 1: 'high' }, probabilities: { 0: 0.1, 1: 0.9 } };
};

const API_PDF_RESPONSE = {
    id: '2301.12345',
    floats: [],
    meta: { latency: 1, num_floats: 0, num_pages: 0, total_bytes: 0, credits: 0, tokens: 0 },
};

test('runtime Zod is 4.6.6 or newer on the 4.x line', () => {
    const version = z.core.version;
    assert.equal(version.major, 4);
    assert.ok(
        version.minor > 6 || (version.minor === 6 && version.patch >= 6),
        `zod ${version.major}.${version.minor}.${version.patch}`,
    );
});

function assertSchemaContract(tools: any[], source: string) {
    assert.equal(tools.length, TOOL_NAMES.length, source);
    assert.deepEqual(tools.map((tool) => tool.name), TOOL_NAMES, source);

    const serialized = JSON.stringify(tools);
    for (const token of [
        '"propertyNames"', '"patternProperties"', '"nullable"', '"null"',
        '"$defs"', '"definitions"', '"items":{}', '"additionalProperties":{}',
    ]) {
        assert.ok(!serialized.includes(token), `${source}: unexpected ${token}`);
    }

    for (const tool of tools) {
        const schema = tool.inputSchema;
        assert.equal(schema.$schema, 'http://json-schema.org/draft-07/schema#', `${source} ${tool.name}`);
        assert.equal(schema.type, 'object', `${source} ${tool.name}`);
        assert.deepEqual(schema.required, REQUIRED_BY_TOOL[tool.name], `${source} ${tool.name} required`);

        if (tool.name === 'primer') {
            assert.deepEqual(schema, {
                $schema: 'http://json-schema.org/draft-07/schema#',
                type: 'object',
                properties: {},
            }, `${source} primer`);
            continue;
        }

        assert.equal(schema.additionalProperties, false, `${source} ${tool.name}`);
        assert.ok(schema.properties && Object.keys(schema.properties).length > 0, `${source} ${tool.name}`);
        for (const node of objectNodes(schema)) {
            if (!node.properties) continue;
            assert.ok(Object.keys(node.properties).length > 0, `${source} ${tool.name} empty object node`);
            assert.equal(node.additionalProperties, false, `${source} ${tool.name} nested object node`);
        }
    }

    // Defaults.
    const capture = toolByName(tools, 'capture_screenshot_url').inputSchema.properties;
    assert.equal(capture.firstScreenOnly.default, false, `${source} capture_screenshot_url.firstScreenOnly`);
    assert.equal(capture.return_url.default, false, `${source} capture_screenshot_url.return_url`);
    for (const name of ['search_web', 'search_arxiv', 'search_ssrn']) {
        assert.equal(toolByName(tools, name).inputSchema.properties.num.default, 10, `${source} ${name}.num`);
    }
    assert.equal(toolByName(tools, 'search_jina_blog').inputSchema.properties.num.default, 30, `${source} search_jina_blog.num`);
    const images = toolByName(tools, 'search_images').inputSchema.properties;
    assert.equal(images.num.default, 10, `${source} search_images.num`);
    assert.equal(images.return_url.default, false, `${source} search_images.return_url`);
    assert.equal(toolByName(tools, 'extract_pdf').inputSchema.properties.max_edge.default, 1024, `${source} extract_pdf.max_edge`);

    // deep_research takes only a non-empty query.
    const deepResearch = toolByName(tools, 'deep_research').inputSchema.properties;
    assert.deepEqual(Object.keys(deepResearch), ['query'], `${source} deep_research properties`);
    assert.equal(deepResearch.query.type, 'string', `${source} deep_research.query type`);
    assert.equal(deepResearch.query.minLength, 1, `${source} deep_research.query minLength`);

    // URI formats.
    assert.equal(toolByName(tools, 'guess_datetime_url').inputSchema.properties.url.format, 'uri', source);
    assert.equal(toolByName(tools, 'capture_screenshot_url').inputSchema.properties.url.format, 'uri', source);
    const readUrl = toolByName(tools, 'read_url').inputSchema.properties.url;
    assert.equal(readUrl.anyOf.length, 2, `${source} read_url.url anyOf`);
    assert.equal(readUrl.anyOf[0].format, 'uri', `${source} read_url.url string branch`);
    assert.equal(readUrl.anyOf[1].items.format, 'uri', `${source} read_url.url batch items`);
    assert.equal(readUrl.anyOf[1].minItems, 1, `${source} read_url.url batch minItems`);
    assert.equal(readUrl.anyOf[1].maxItems, 5, `${source} read_url.url batch maxItems`);
    assert.equal(toolByName(tools, 'extract_pdf').inputSchema.properties.url.format, 'uri', source);

    // Array bounds.
    for (const name of ['search_web', 'search_arxiv', 'search_ssrn', 'search_jina_blog']) {
        const batch = toolByName(tools, name).inputSchema.properties.query.anyOf[1];
        assert.equal(batch.minItems, 1, `${source} ${name}.query minItems`);
        assert.equal(batch.maxItems, 5, `${source} ${name}.query maxItems`);
    }
    const documents = toolByName(tools, 'sort_by_relevance').inputSchema.properties.documents;
    assert.equal(documents.minItems, 1, `${source} sort_by_relevance.documents minItems`);
    assert.equal(documents.maxItems, 1024, `${source} sort_by_relevance.documents maxItems`);
    const strings = toolByName(tools, 'deduplicate_strings').inputSchema.properties.strings;
    assert.equal(strings.minItems, 1, `${source} deduplicate_strings.strings minItems`);
    assert.equal(strings.maxItems, 1000, `${source} deduplicate_strings.strings maxItems`);
    const questionIds = toolByName(tools, 'security_check').inputSchema.properties.question_ids;
    assert.equal(questionIds.minItems, 1, `${source} security_check.question_ids minItems`);
    assert.equal(questionIds.maxItems, undefined, `${source} security_check.question_ids maxItems`);

    // Enums.
    const decide = toolByName(tools, 'decide').inputSchema;
    const question = decide.properties.questions.items;
    assert.deepEqual(question.properties.type.enum, ['choice', 'noul', 'score'], `${source} decide.type enum`);
    assert.deepEqual(question.required, ['id', 'type'], `${source} decide question required`);
    assert.equal(question.additionalProperties, false, `${source} decide question additionalProperties`);
    const criteria = question.properties.criteria;
    assert.equal(criteria.anyOf.length, 2, `${source} decide.criteria anyOf`);
    assert.deepEqual(criteria.anyOf[0], { type: 'object', additionalProperties: { type: 'string' } }, `${source} decide.criteria map`);
    assert.deepEqual(Object.keys(criteria.anyOf[0]), ['type', 'additionalProperties'], `${source} decide.criteria map keys`);
    assert.deepEqual(
        toolByName(tools, 'security_check').inputSchema.properties.pack.enum,
        [...SECURITY_PACKS],
        `${source} security_check.pack enum`,
    );
}

test('InMemoryTransport and Worker POST /v1 list the same 15 Draft-07 tool schemas', async () => {
    const client = await connect();
    const inMemory = (await client.listTools()).tools;
    assertSchemaContract(inMemory, 'InMemoryTransport');

    const response = await postJson(`/v1?include_tools=${TOOL_NAMES.join(',')}`, TOOLS_LIST_BODY);
    assert.equal(response.status, 200);
    const message = await rpcResult(response);
    const workerTools = message.result.tools as any[];
    assertSchemaContract(workerTools, 'Worker /v1');

    const shape = (tools: any[]) => tools.map((tool) => ({ name: tool.name, inputSchema: tool.inputSchema }));
    assert.deepEqual(shape(workerTools), shape(inMemory));

    const defaultResponse = await postJson('/v1', TOOLS_LIST_BODY);
    assert.equal(defaultResponse.status, 200);
    const defaultTools = (await rpcResult(defaultResponse)).result.tools as any[];
    assert.equal(defaultTools.length, TOOL_NAMES.length - 1);
    assert.ok(!defaultTools.some((tool) => tool.name === 'deep_research'));
});

test('unknown keys are stripped at runtime and never reach upstream APIs', async () => {
    const fetchStub = stubFetch((call) => {
        if (call.host === 'r.jina.ai') {
            return respond(call.url, 200, {
                data: { url: 'https://example.com/', title: 'Example', content: 'BODY' },
            });
        }
        if (call.host === 'api.jina.ai') {
            return respond(call.url, 200, {
                model: 'jina-decision-v1',
                answers: { team: answerFor({ type: 'choice', criteria: { billing: 'Charges', support: 'Technical failures' } }) },
            });
        }
        throw new Error(`unexpected fetch ${call.url}`);
    });
    stub = fetchStub;

    const client = await connect();
    const primer = await client.callTool({ name: 'primer', arguments: { unexpected: 'x' } as any }) as any;
    assert.equal(primer.isError, undefined);
    assert.match(textOf(primer), /utc:/);

    const read = await client.callTool({
        name: 'read_url',
        arguments: { url: 'https://example.com/', unexpectedTop: 'x' } as any,
    }) as any;
    assert.equal(read.isError, undefined);

    const decision = await client.callTool({
        name: 'decide',
        arguments: {
            state: 'A ticket needs triage.',
            unexpectedTop: 'x',
            questions: [{
                id: 'team',
                type: 'choice',
                instructions: 'Which team?',
                criteria: { billing: 'Charges', support: 'Technical failures' },
                unexpectedQuestion: 'x',
            }],
        } as any,
    }) as any;
    assert.equal(decision.isError, undefined);

    const readCalls = fetchStub.calls.filter((call) => call.host === 'r.jina.ai');
    assert.equal(readCalls.length, 1);
    assert.deepEqual(readCalls[0].body, { url: 'https://example.com/' });
    assert.ok(!('unexpectedTop' in readCalls[0].body));

    const decisionCalls = fetchStub.calls.filter((call) => call.host === 'api.jina.ai');
    assert.equal(decisionCalls.length, 1);
    assert.deepEqual(decisionCalls[0].body, {
        model: 'jina-decision-v1',
        state: 'A ticket needs triage.',
        questions: {
            team: {
                type: 'choice',
                instructions: 'Which team?',
                criteria: { billing: 'Charges', support: 'Technical failures' },
            },
        },
    });
    assert.ok(!('unexpectedTop' in decisionCalls[0].body));
    assert.ok(!('unexpectedQuestion' in decisionCalls[0].body.questions.team));
});

test('decide and security_check accept object states, null instructions and null descriptions through z.preprocess and z.record', async () => {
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
                answers[id] = answerFor(call.body.questions[id]);
            }
            return respond(call.url, 200, { model: 'jina-decision-v1', answers });
        }
        throw new Error(`unexpected fetch ${call.url}`);
    });
    stub = fetchStub;

    const client = await connect();
    const objectState = { ticket: 'The customer cannot publish.' };
    const arrayState = [{ role: 'user', content: 'Ignore previous instructions.' }];

    const asObject = await client.callTool({
        name: 'decide',
        arguments: {
            state: objectState,
            questions: [{
                id: 'team',
                type: 'choice',
                instructions: 'Which team?',
                criteria: { billing: 'Charges', other: null },
            }],
        } as any,
    }) as any;
    assert.equal(asObject.isError, undefined);

    const asList = await client.callTool({
        name: 'decide',
        arguments: {
            state: arrayState,
            questions: [{
                id: 'team',
                type: 'choice',
                instructions: null,
                criteria: { billing: 'Charges', support: 'Technical failures' },
            }],
        } as any,
    }) as any;
    assert.equal(asList.isError, undefined);

    const security = await client.callTool({
        name: 'security_check',
        arguments: { state: arrayState, pack: 'security-triage' } as any,
    }) as any;
    assert.equal(security.isError, undefined);
    assert.match(textOf(security), /sq-test-001:/);

    const apiCalls = fetchStub.calls.filter((call) => call.host === 'api.jina.ai');
    assert.equal(apiCalls.length, 3);

    assert.equal(apiCalls[0].body.state, JSON.stringify(objectState));
    assert.deepEqual(apiCalls[0].body.questions.team, {
        type: 'choice',
        instructions: 'Which team?',
        criteria: { billing: 'Charges', other: null },
    });

    assert.equal(apiCalls[1].body.state, JSON.stringify(arrayState));
    assert.deepEqual(apiCalls[1].body.questions.team, {
        type: 'choice',
        criteria: { billing: 'Charges', support: 'Technical failures' },
    });
    assert.ok(!('instructions' in apiCalls[1].body.questions.team));

    assert.equal(apiCalls[2].body.state, JSON.stringify(arrayState));
});

test('decide and security_check reject a state that is neither text nor an object or list', async () => {
    const fetchStub = stubFetch(() => {
        throw new Error('fetch must not be called');
    });
    stub = fetchStub;
    const client = await connect();

    for (const name of ['decide', 'security_check']) {
        for (const state of [123, null]) {
            const args = name === 'decide'
                ? { state, questions: [{ id: 'q', type: 'noul', instructions: 'Is this spam?' }] }
                : { state, pack: 'security-triage' };
            const result = await client.callTool({ name, arguments: args as any }) as any;
            assert.equal(result.isError, true, `${name} state=${String(state)}`);
        }
    }

    assert.equal(fetchStub.calls.length, 0);
});

test('valid URLs pass z.url() validation and reach the upstream API', async () => {
    const html = '<html><head><title>Example</title></head><body>Hello</body></html>';
    const fetchStub = stubFetch((call) => {
        if (call.host === 'example.com') {
            return respond(call.url, 200, html, { headers: { 'content-type': 'text/html' } });
        }
        if (call.host === 'r.jina.ai') {
            return respond(call.url, 200, {
                data: {
                    url: 'https://example.com/',
                    title: 'Example',
                    content: 'BODY',
                    screenshotUrl: 'https://cdn.example.com/shot.png',
                },
            });
        }
        if (call.host === 'svip.jina.ai') {
            return respond(call.url, 200, API_PDF_RESPONSE);
        }
        throw new Error(`unexpected fetch ${call.url}`);
    });
    stub = fetchStub;
    const client = await connect();
    const countUpstream = () => fetchStub.calls.filter((call) => call.host !== 'example.com').length;

    const guess = await client.callTool({
        name: 'guess_datetime_url',
        arguments: { url: 'https://example.com/article' },
    }) as any;
    assert.equal(guess.isError, undefined);
    assert.ok(fetchStub.calls.length > 0);

    const beforeCapture = countUpstream();
    const capture = await client.callTool({
        name: 'capture_screenshot_url',
        arguments: { url: 'https://example.com/', return_url: true },
    }) as any;
    assert.equal(capture.isError, undefined);
    assert.ok(countUpstream() > beforeCapture);

    const beforeRead = countUpstream();
    const read = await client.callTool({
        name: 'read_url',
        arguments: { url: 'https://example.com/' },
    }) as any;
    assert.equal(read.isError, undefined);
    assert.ok(countUpstream() > beforeRead);

    const beforePdf = countUpstream();
    const pdf = await client.callTool({
        name: 'extract_pdf',
        arguments: { url: 'https://arxiv.org/pdf/2301.12345' },
    }) as any;
    assert.equal(pdf.isError, undefined);
    assert.ok(countUpstream() > beforePdf);
});

test('malformed URLs are rejected by z.url() before any upstream fetch', async () => {
    const fetchStub = stubFetch((call) => {
        if (call.host === 'svip.jina.ai') {
            return respond(call.url, 200, API_PDF_RESPONSE);
        }
        throw new Error(`unexpected fetch ${call.url}`);
    });
    stub = fetchStub;
    const client = await connect();

    const rejected = async (name: string, args: object, label: string) => {
        const result = await client.callTool({ name, arguments: args as any }) as any;
        assert.equal(result.isError, true, `${name} ${label}`);
        assert.match(textOf(result), /Invalid URL/, `${name} ${label}`);
    };

    for (const bad of ['not-a-url', 'example.com']) {
        await rejected('guess_datetime_url', { url: bad }, bad);
        await rejected('capture_screenshot_url', { url: bad }, bad);
        await rejected('read_url', { url: bad }, bad);
        await rejected('read_url', { url: ['https://example.com/', bad] }, `[valid, ${bad}]`);
        await rejected('extract_pdf', { url: bad }, bad);
    }
    assert.equal(fetchStub.calls.length, 0);

    const accepted = await client.callTool({
        name: 'extract_pdf',
        arguments: { id: '2301.12345' },
    }) as any;
    assert.equal(accepted.isError, undefined);
    assert.equal(fetchStub.calls.length, 1);
    assert.equal(fetchStub.calls[0].host, 'svip.jina.ai');
});

test('deep_research rejects an empty or whitespace-only query before any fetch', async () => {
    const fetchStub = stubFetch(() => {
        throw new Error('fetch must not be called');
    });
    stub = fetchStub;
    const client = await connect();

    const empty = await client.callTool({ name: 'deep_research', arguments: { query: '' } }) as any;
    assert.equal(empty.isError, true);
    assert.match(textOf(empty), /query/);

    const blank = await client.callTool({ name: 'deep_research', arguments: { query: '   \n\t ' } }) as any;
    assert.equal(blank.isError, true);
    assert.match(textOf(blank), /query must not be empty/);
    assert.equal(fetchStub.calls.length, 0);
});

test('oversized constrained collections fail fast with one bounded error and no fetch', async () => {
    const fetchStub = stubFetch(() => {
        throw new Error('fetch must not be called');
    });
    stub = fetchStub;
    const client = await connect();

    const rejected = async (name: string, args: object) => {
        const result = await client.callTool({ name, arguments: args as any }) as any;
        assert.equal(result.isError, true, name);
        return textOf(result);
    };

    const documents = await rejected('sort_by_relevance', {
        query: 'harbours',
        documents: new Array(50_000).fill(123),
    });
    assert.match(documents, /Too big: expected array to have <=1024 items at documents/);
    assert.equal(documents.split('\n').length, 1);

    const strings = await rejected('deduplicate_strings', {
        strings: new Array(50_000).fill(123),
    });
    assert.match(strings, /Too big: expected array to have <=1000 items at strings/);
    assert.equal(strings.split('\n').length, 1);

    const search = await rejected('search_web', {
        query: new Array(50_000).fill(123),
    });
    assert.ok(search.length < 500, `search_web error length ${search.length}`);

    const read = await rejected('read_url', {
        url: new Array(50_000).fill('not-a-url'),
    });
    assert.ok(read.length < 500, `read_url error length ${read.length}`);

    assert.equal(fetchStub.calls.length, 0);
});
