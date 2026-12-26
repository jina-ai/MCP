import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerJinaTools } from '../src/tools/jina-tools.js';
import { runDeepResearch } from '../src/utils/deep-research.js';
import { respond, stubFetch } from './helpers.js';

/**
 * The deep_research tool: the request it sends to dipsearch, the SSE answer it
 * assembles, the errors it reports, the response size guardrail, progress
 * notifications that keep MCP clients alive, and timeout vs cancellation.
 */
const DEEPSEARCH = 'https://deepsearch.jina.ai/v1/chat/completions';

let stub: ReturnType<typeof stubFetch> | undefined;
afterEach(() => {
    stub?.restore();
    stub = undefined;
});

const encoder = new TextEncoder();

function streamResponse(parts: Uint8Array[], init: { url?: string; status?: number; headers?: Record<string, string> } = {}): Response {
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const part of parts) controller.enqueue(part);
            controller.close();
        },
    });
    const response = new Response(body, {
        status: init.status ?? 200,
        headers: { 'content-type': 'text/event-stream', ...(init.headers ?? {}) },
    });
    Object.defineProperty(response, 'url', { value: init.url ?? DEEPSEARCH });
    return response;
}

const sse = (events: string[]) => encoder.encode(events.map((event) => `data: ${event}\n\n`).join(''));
const delta = (value: Record<string, unknown>) => JSON.stringify({ choices: [{ delta: value }] });

async function connect(props: Record<string, unknown> = {}) {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    registerJinaTools(server, () => ({
        bearerToken: 'test-key',
        apiBaseUrl: 'https://api.jina.ai',
        deepsearchBaseUrl: 'https://deepsearch.jina.ai',
        ...props,
    }), null);
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    return client;
}

const textOf = (result: any): string => (result.content ?? []).map((item: any) => item.text ?? '').join('\n');

test('deep_research posts the query to dipsearch and assembles the SSE answer, ignoring reasoning', async () => {
    const bytes = sse([
        delta({ reasoning_content: 'private trace' }),
        delta({ content: 'Café ' }),
        delta({ reasoning_content: 'more trace' }),
        delta({ content: '深度 research' }),
        '[DONE]',
    ]);
    // Split into 3-byte pieces so multi-byte characters and lines cross chunk boundaries.
    const parts: Uint8Array[] = [];
    for (let i = 0; i < bytes.length; i += 3) parts.push(bytes.slice(i, i + 3));

    stub = stubFetch(() => streamResponse(parts));
    const client = await connect();
    const result = await client.callTool({
        name: 'deep_research',
        arguments: { query: 'What changed in the latest release?' },
    }) as any;

    assert.equal(result.isError, undefined);
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].text, 'Café 深度 research');

    assert.equal(stub.calls.length, 1);
    const call = stub.calls[0];
    assert.equal(call.url, DEEPSEARCH);
    assert.equal(call.method, 'POST');
    assert.equal(call.authorization, 'Bearer test-key');
    assert.equal(call.timeoutMs, 540000);
    assert.deepEqual(call.body, {
        model: 'dipsearch',
        stream: true,
        messages: [{ role: 'user', content: 'What changed in the latest release?' }],
    });
});

test('deep_research accepts an application/json reply as a fallback', async () => {
    stub = stubFetch((call) => respond(call.url, 200, {
        choices: [{ message: { role: 'assistant', content: 'JSON answer', reasoning_content: 'trace' } }],
    }, { headers: { 'content-type': 'application/json' } }));

    const client = await connect();
    const result = await client.callTool({ name: 'deep_research', arguments: { query: 'q' } }) as any;

    assert.equal(result.isError, undefined);
    assert.equal(textOf(result), 'JSON answer');
});

test('deep_research turns a mid-stream error chunk into isError', async () => {
    stub = stubFetch(() => streamResponse([
        sse([delta({ content: 'partial ' }), JSON.stringify({ error: { message: 'upstream model failed' } })]),
    ]));

    const client = await connect();
    const result = await client.callTool({ name: 'deep_research', arguments: { query: 'q' } }) as any;

    assert.equal(result.isError, true);
    assert.match(textOf(result), /upstream model failed/);
});

test('deep_research fails when the stream carries no answer content', async () => {
    stub = stubFetch(() => streamResponse([
        sse([delta({ reasoning_content: 'only thinking' }), '[DONE]']),
    ]));

    const client = await connect();
    const result = await client.callTool({ name: 'deep_research', arguments: { query: 'q' } }) as any;

    assert.equal(result.isError, true);
    assert.match(textOf(result), /returned no answer/);
});

test('deep_research requires an API key and does not call upstream without one', async () => {
    const fetchStub = stubFetch(() => {
        throw new Error('fetch must not be called');
    });
    stub = fetchStub;

    const client = await connect({ bearerToken: undefined });
    const result = await client.callTool({ name: 'deep_research', arguments: { query: 'q' } }) as any;

    assert.equal(result.isError, true);
    assert.match(textOf(result), /^Please set your API key/);
    assert.equal(fetchStub.calls.length, 0);
});

test('deep_research maps upstream HTTP errors including a busy 429 and a gateway timeout', async () => {
    const responses: Record<string, { status: number; body: unknown; statusText: string }> = {
        unauthorized: { status: 401, body: { detail: 'Invalid API key' }, statusText: 'Unauthorized' },
        quota: { status: 402, body: { detail: 'Insufficient balance' }, statusText: 'Payment Required' },
        busy: { status: 429, body: { detail: 'server busy: queue wait exceeded' }, statusText: 'Too Many Requests' },
        gateway: { status: 504, body: { detail: 'upstream timed out' }, statusText: 'Gateway Timeout' },
    };
    stub = stubFetch((call) => {
        const query = call.body.messages[0].content as string;
        const chosen = responses[query];
        return respond(call.url, chosen.status, chosen.body, { statusText: chosen.statusText });
    });

    const client = await connect();
    const call = async (query: string) => {
        const result = await client.callTool({ name: 'deep_research', arguments: { query } }) as any;
        assert.equal(result.isError, true, query);
        return textOf(result);
    };

    const unauthorized = await call('unauthorized');
    assert.match(unauthorized, /^Authentication failed\./);
    assert.match(unauthorized, /Reason given: Invalid API key/);

    const quota = await call('quota');
    assert.match(quota, /^This key is out of quota\./);

    const busy = await call('busy');
    assert.match(busy, /deep research service is temporarily busy/);
    assert.match(busy, /not a limit on your API key/);
    assert.match(busy, /Reason given: server busy: queue wait exceeded/);
    assert.doesNotMatch(busy, /Rate limit exceeded/);

    const gateway = await call('gateway');
    assert.equal(gateway, 'Error: Deep research failed - 504 Gateway Timeout - upstream timed out');
});

test('deep_research guardrail truncation note asks for a narrower query, not fewer URLs', async () => {
    const answer = 'long answer '.repeat(100);
    stub = stubFetch((call) => {
        if (call.host === 'deepsearch.jina.ai') {
            return streamResponse([sse([delta({ content: answer }), '[DONE]'])]);
        }
        if (call.host === 'api.jina.ai') {
            assert.equal(call.url, 'https://api.jina.ai/v1/segment');
            return respond(call.url, 200, { num_tokens: 5000, tokenizer: 'cl100k' });
        }
        throw new Error(`unexpected fetch ${call.url}`);
    });

    const client = await connect({ maxResponseTokens: 1000 });
    const result = await client.callTool({ name: 'deep_research', arguments: { query: 'q' } }) as any;

    assert.equal(result.isError, undefined);
    const text = textOf(result);
    assert.match(text, /\[jina-mcp\] Response exceeded the 1000-token client limit/);
    assert.match(text, /Ask a narrower research question, to see the rest\./);
    assert.doesNotMatch(text, /fewer URLs|omitted URLs/);
});

test('deep_research sends progress notifications with a token and resets the client timeout', async () => {
    stub = stubFetch(() => streamResponse([sse([delta({ content: 'Done. ' }), '[DONE]'])]));
    const client = await connect();
    const progress: Array<{ progress: number; message?: string }> = [];

    const result = await client.callTool(
        { name: 'deep_research', arguments: { query: 'q' } },
        undefined,
        {
            timeout: 500,
            resetTimeoutOnProgress: true,
            onprogress: (update) => progress.push(update),
        },
    ) as any;

    assert.equal(result.isError, undefined);
    assert.equal(textOf(result), 'Done.');
    assert.ok(progress.length >= 1);
    assert.equal(progress[0].message, 'Deep research in progress');
    assert.equal(progress[0].progress, 1);
});

test('deep_research sends no progress notifications without a progress token', async () => {
    stub = stubFetch(() => streamResponse([sse([delta({ content: 'Answer' }), '[DONE]'])]));

    let handler: any;
    const fakeServer: any = {
        server: { getClientVersion: () => undefined },
        registerTool: (name: string, _config: unknown, callback: any) => {
            if (name === 'deep_research') handler = callback;
        },
    };
    registerJinaTools(fakeServer, () => ({
        bearerToken: 'test-key',
        apiBaseUrl: 'https://api.jina.ai',
        deepsearchBaseUrl: 'https://deepsearch.jina.ai',
    }), null);

    const notifications: any[] = [];
    const withoutToken = await handler({ query: 'q' }, {
        _meta: {},
        sendNotification: async (notification: any) => { notifications.push(notification); },
        signal: new AbortController().signal,
    });
    assert.equal(withoutToken.isError, undefined);
    assert.equal(notifications.length, 0);

    const withToken = await handler({ query: 'q' }, {
        _meta: { progressToken: 'tok-1' },
        sendNotification: async (notification: any) => { notifications.push(notification); },
        signal: new AbortController().signal,
    });
    assert.equal(withToken.isError, undefined);
    assert.deepEqual(notifications, [{
        method: 'notifications/progress',
        params: { progressToken: 'tok-1', progress: 1, message: 'Deep research in progress' },
    }]);

    // A failing notification does not fail the tool call.
    const failing = await handler({ query: 'q' }, {
        _meta: { progressToken: 'tok-2' },
        sendNotification: async () => { throw new Error('notification failed'); },
        signal: new AbortController().signal,
    });
    assert.equal(failing.isError, undefined);
    assert.equal(textOf(failing), 'Answer');
});

test('deep_research reports timeout and cancellation distinctly and aborts upstream', async () => {
    const realFetch = globalThis.fetch;
    // Node's AbortSignal.timeout timer does not keep the event loop alive on its own.
    const keepAlive = setTimeout(() => {}, 500);
    try {
        globalThis.fetch = ((_input: any, init: any) => new Promise((_resolve, reject) => {
            const signal: AbortSignal = init.signal;
            const fail = () => reject(signal.reason ?? new Error('aborted'));
            if (signal.aborted) fail();
            else signal.addEventListener('abort', fail, { once: true });
        })) as typeof fetch;

        const timedOut = await runDeepResearch({ query: 'q', bearerToken: 'k', timeoutMs: 20 });
        assert.equal(timedOut.ok, false);
        if (!timedOut.ok && timedOut.kind === 'error') {
            assert.match(timedOut.message, /timed out after/);
        }

        const controller = new AbortController();
        const pending = runDeepResearch({
            query: 'q',
            bearerToken: 'k',
            timeoutMs: 60_000,
            cancelSignal: controller.signal,
        });
        controller.abort();
        const cancelled = await pending;
        assert.equal(cancelled.ok, false);
        if (!cancelled.ok && cancelled.kind === 'error') {
            assert.match(cancelled.message, /cancelled before it finished/);
        }

        const requestController = new AbortController();
        const requestPending = runDeepResearch({
            query: 'q',
            bearerToken: 'k',
            timeoutMs: 60_000,
            requestSignal: requestController.signal,
        });
        requestController.abort();
        const disconnected = await requestPending;
        assert.equal(disconnected.ok, false);
        if (!disconnected.ok && disconnected.kind === 'error') {
            assert.match(disconnected.message, /cancelled before it finished/);
        }
    } finally {
        clearTimeout(keepAlive);
        globalThis.fetch = realFetch;
    }
});
