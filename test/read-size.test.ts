import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { parse as yamlParse } from 'yaml';
import { registerJinaTools } from '../src/tools/jina-tools.js';
import { MAX_READ_BODY_BYTES, MAX_READ_CHARS } from '../src/utils/limits.js';
import { capPageText, executeParallelUrlReads, newReadBudget, PAGE_TOO_LARGE, readUrlFromConfig } from '../src/utils/read.js';
import { respond, stubFetch } from './helpers.js';

/**
 * read_url and the size of a page: what one call takes from the reader, and
 * how much page text it returns. Past either the Worker used to be stopped
 * for memory, with every other request it was serving.
 */
const PAGE = 'https://example.com/';
const MB = 1024 * 1024;

let stub: ReturnType<typeof stubFetch> | undefined;
afterEach(() => {
    stub?.restore();
    stub = undefined;
});

/** The reader's answer for a page whose text is `content`. */
const answer = (content: string, url = PAGE) => JSON.stringify({ data: { url, title: 'Example', content } });

/**
 * A reader answer of `bytes` bytes that arrives in pieces of 64 KB, and a
 * count of how many pieces were asked for before the reading stopped.
 */
const streamed = (bytes: number) => {
    const state = { pulled: 0, cancelled: false, pieces: Math.ceil(bytes / (64 * 1024)) };
    const head = new TextEncoder().encode('{"data":{"url":"https://example.com/","title":"Example","content":"');
    const tail = new TextEncoder().encode('"}}');
    const piece = new Uint8Array(64 * 1024).fill(0x61);
    const body = new ReadableStream<Uint8Array>({
        pull(controller) {
            if (state.pulled === 0) controller.enqueue(head);
            if (state.pulled < state.pieces) controller.enqueue(piece);
            else {
                controller.enqueue(tail);
                controller.close();
            }
            state.pulled++;
        },
        cancel() {
            state.cancelled = true;
        },
    }, { highWaterMark: 0 });
    return { state, response: () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }) };
};

const reader = (make: (url: string) => Response) => {
    stub = stubFetch((call) => make(call.body?.url ?? PAGE));
    return stub.calls;
};

// ---------------------------------------------------------------------------
// What a call takes from the reader
// ---------------------------------------------------------------------------

test('a page within the limits is returned as the reader gave it', async () => {
    reader(() => respond('https://r.jina.ai/', 200, answer('The whole page.')));

    const result = await readUrlFromConfig({ url: PAGE }) as any;

    assert.deepEqual(result.structuredData, { url: PAGE, title: 'Example', content: 'The whole page.' });
});

test('an answer that arrives in pieces is put together whole, characters split across pieces included', async () => {
    const text = 'naïve café 東京 🙂 '.repeat(5000);
    const bytes = new TextEncoder().encode(answer(text));
    // Pieces of 7 bytes cut through most of the multi-byte characters.
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
            controller.close();
        },
    });
    reader(() => new Response(body, { status: 200 }));

    const result = await readUrlFromConfig({ url: PAGE }) as any;

    assert.equal(result.structuredData.content, text);
});

test('a page past what a call takes is refused, and the reading stops there', async () => {
    const big = streamed(MAX_READ_BODY_BYTES * 3);
    reader(big.response);

    const result = await readUrlFromConfig({ url: PAGE }) as any;

    assert.equal(result.error, PAGE_TOO_LARGE);
    assert.match(result.error, /8 MB/);
    assert.match(result.error, /`question`/);
    // Stopped a little past the limit, not at the end of the body.
    assert.equal(big.state.cancelled, true);
    assert.ok(big.state.pulled * 64 * 1024 < MAX_READ_BODY_BYTES + MB, `read ${big.state.pulled} of ${big.state.pieces} pieces`);
});

test('a page just under the limit is still read', async () => {
    const under = streamed(MAX_READ_BODY_BYTES - MB);
    reader(under.response);

    const result = await readUrlFromConfig({ url: PAGE }) as any;

    assert.equal(result.success, true);
    assert.equal(result.structuredData.content.length, under.state.pieces * 64 * 1024);
});

test('the pages of one call share what it takes', async () => {
    // Three pages of 3 MB: any two fit, the three together do not.
    reader(() => streamed(3 * MB).response());

    const results = await executeParallelUrlReads([1, 2, 3].map((n) => ({ url: `${PAGE}${n}` })), 'key') as any[];

    assert.equal(results.filter((result) => result.success).length, 2);
    assert.deepEqual(results.filter((result) => result.error).map((result) => result.error), [PAGE_TOO_LARGE]);
});

test('two calls do not share it', async () => {
    reader(() => streamed(5 * MB).response());

    const [first, second] = await Promise.all([readUrlFromConfig({ url: PAGE }), readUrlFromConfig({ url: PAGE })]) as any[];

    assert.equal(first.success, true);
    assert.equal(second.success, true);
});

test('a budget given by the caller is the one counted against', async () => {
    reader(() => respond('https://r.jina.ai/', 200, answer('x'.repeat(2000))));
    const budget = newReadBudget(1000);

    const result = await readUrlFromConfig({ url: PAGE }, 'key', undefined, budget) as any;

    assert.equal(result.error, PAGE_TOO_LARGE);
    // What the refused page had taken is given back, for the pages still arriving.
    assert.equal(budget.bytesLeft, 1000);
});

// ---------------------------------------------------------------------------
// How much page text a call returns
// ---------------------------------------------------------------------------

test('text within the limit is left alone', () => {
    const pages = [{ url: PAGE, title: 'One', content: 'abc' }, { url: PAGE, title: 'Two', content: 'defg' }];
    const before = JSON.stringify(pages);

    capPageText(pages, 7);

    assert.equal(JSON.stringify(pages), before);
});

test('a page past the limit is cut, and says how much of it is there, ahead of the text', () => {
    const page: Record<string, any> = { url: PAGE, title: 'Long', content: 'x'.repeat(50) };

    capPageText([page], 20);

    assert.equal(page.content, 'x'.repeat(20));
    assert.equal(page.note, 'Cut: this page has 50 characters and a read_url call returns at most 20, so only the first 20 are here. Pass `question` to get the passages that matter.');
    // The model reads the note before it reads a page that stops mid-sentence.
    assert.deepEqual(Object.keys(page), ['url', 'title', 'note', 'content']);
});

test('a note the page already carries is kept', () => {
    const page: Record<string, any> = { url: PAGE, question: 'q', snippet_source: 'full_content', note: 'No passages could be ranked.', content: 'x'.repeat(50) };

    capPageText([page], 20);

    assert.match(page.note, /^No passages could be ranked\. Cut: this page has 50 characters/);
    assert.deepEqual(Object.keys(page), ['url', 'question', 'snippet_source', 'note', 'content']);
});

test('pages share the limit in the order asked for', () => {
    const pages: Array<Record<string, any>> = [
        { url: `${PAGE}1`, content: 'a'.repeat(15) },
        { url: `${PAGE}2`, content: 'b'.repeat(15) },
        { url: `${PAGE}3`, content: 'c'.repeat(15) },
    ];

    capPageText(pages, 20);

    assert.equal(pages[0].content, 'a'.repeat(15));
    assert.equal(pages[0].note, undefined);
    assert.equal(pages[1].content, 'b'.repeat(5));
    assert.match(pages[1].note, /only the first 5 are here/);
    assert.equal(pages[2].content, '');
    assert.match(pages[2].note, /this page has 15 characters .* none of it is here/);
});

test('the cut does not fall inside a character', () => {
    const page: Record<string, any> = { content: `${'x'.repeat(9)}🙂${'y'.repeat(10)}` };

    capPageText([page], 10);

    // The emoji is two code units, the tenth and eleventh: it goes whole.
    assert.equal(page.content, 'x'.repeat(9));
    assert.match(page.note, /only the first 9 are here/);
});

test('a result without page text is not touched', () => {
    const page = { url: PAGE, question: 'q', snippets: ['x'.repeat(100)], snippet_source: 'content' };
    const before = JSON.stringify(page);

    capPageText([page], 10);

    assert.equal(JSON.stringify(page), before);
});

// ---------------------------------------------------------------------------
// Through the tool
// ---------------------------------------------------------------------------

async function connect() {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    // A client the token guard does not cut for, so the result is what this limit leaves.
    registerJinaTools(server, () => ({ bearerToken: 'key', apiBaseUrl: 'https://api.jina.ai', clientHint: 'some-other-client' }), new Set(['read_url']));
    const client = new Client({ name: 'some-other-client', version: '0.0.0' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    return client;
}

test('read_url returns a long page cut at the limit, with the note', async () => {
    const text = 'The harbour office keeps a ledger. '.repeat(Math.ceil((MAX_READ_CHARS + 100_000) / 35));
    reader(() => respond('https://r.jina.ai/', 200, answer(text)));
    const client = await connect();

    const result = await client.callTool({ name: 'read_url', arguments: { url: PAGE } }) as any;

    assert.equal(result.isError ?? false, false);
    const page = yamlParse(result.content[0].text);
    assert.equal(page.content.trimEnd().length <= MAX_READ_CHARS, true);
    assert.equal(page.content.length > MAX_READ_CHARS - 10, true);
    assert.match(page.note, new RegExp(`^Cut: this page has ${text.length} characters and a read_url call returns at most ${MAX_READ_CHARS}`));
    assert.ok(result.content[0].text.indexOf('note:') < result.content[0].text.indexOf('content:'));
});

test('read_url on several pages cuts the one that crosses the limit and returns the others', async () => {
    const page = (letter: string) => letter.repeat(1_200_000);
    reader((url) => respond('https://r.jina.ai/', 200, answer(page(url.endsWith('1') ? 'a' : 'b'), url)));
    const client = await connect();

    const result = await client.callTool({ name: 'read_url', arguments: { url: [`${PAGE}1`, `${PAGE}2`] } }) as any;

    const [first, second] = result.content.map((item: any) => yamlParse(item.text));
    assert.equal(first.content.length, 1_200_000);
    assert.equal(first.note, undefined);
    assert.equal(second.content.length, MAX_READ_CHARS - 1_200_000);
    assert.match(second.note, /only the first 800000 are here/);
});

test('read_url says a page is too large, as an error', async () => {
    reader(streamed(MAX_READ_BODY_BYTES + MB).response);
    const client = await connect();

    const result = await client.callTool({ name: 'read_url', arguments: { url: PAGE } }) as any;

    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, PAGE_TOO_LARGE);
});
