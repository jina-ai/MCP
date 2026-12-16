import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerJinaTools } from '../src/tools/jina-tools.js';
import { buildDecisionRequest, decide, roundNumbers } from '../src/utils/decision.js';
import { DECISION_TIMEOUT_MS } from '../src/utils/limits.js';
import { respond, stubFetch } from './helpers.js';

/**
 * decide: closed questions about a state, answered by jina-decision-v1 through
 * POST /v1/decisions. This is the contract with that endpoint: what it is sent,
 * what is refused before a call is spent, and what a caller is told back.
 *
 * The request is the example in the model card
 * (huggingface.co/jinaai/jina-decision-v1). The answers are what the endpoint
 * returned for it on 2026-12-15, which is not the shape the card shows: every
 * answer has a `type`, a score is a fraction, and its legend and probabilities
 * are keyed by level number.
 */
const API = 'https://api.jina.ai';
const ENDPOINT = `${API}/v1/decisions`;

const state = 'Build failed after the API key rotation. Customers cannot publish.';
const questions = {
    team: {
        type: 'choice' as const,
        instructions: 'Which team should take this?',
        criteria: { billing: 'Charges and refunds', support: 'Technical failures', sales: 'Questions about buying' },
    },
    blocked: { type: 'noul' as const, instructions: 'Is the customer blocked right now?' },
    severity: {
        type: 'score' as const,
        instructions: 'How severe is the customer impact?',
        criteria: ['none', 'low', 'moderate', 'high', 'critical'],
    },
};
const answers = {
    team: {
        type: 'choice',
        choice: 'support',
        confidence: 0.97004634141922,
        probabilities: { billing: 0.013460949063301086, support: 0.98003089427948, sales: 0.00650811055675149 },
    },
    blocked: { type: 'noul', noul: 1.0 },
    severity: {
        type: 'score',
        score: 3.4463525699684396,
        confidence: 0.5386269725471113,
        legend: { 0: 'none', 1: 'low', 2: 'moderate', 3: 'high', 4: 'critical' },
        probabilities: {
            0: 0.00006370231858454645,
            1: 0.0005915003130212426,
            2: 0.050998203456401825,
            3: 0.44962191581726074,
            4: 0.49872472882270813,
        },
    },
};
const usage = { input_tokens: 48, output_tokens: 3, total_tokens: 51 };

let stub: ReturnType<typeof stubFetch>;
afterEach(() => stub?.restore());

/** The API answers every call with `body`. */
const withApi = (body: unknown = { model: 'jina-decision-v1', usage, answers }, status = 200, init = {}) => {
    stub = stubFetch(() => respond(ENDPOINT, status, body, init));
    return stub.calls;
};
const ask = (args: object = {}) => decide({ state, questions, ...args } as any, 'key', API);
const text = (result: any): string => result.content[0].text;

test('sends the state and the questions as the API takes them, and answers by question id with the numbers rounded', async () => {
    const calls = withApi();

    const result = await ask();

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, ENDPOINT);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].timeoutMs, DECISION_TIMEOUT_MS);
    assert.deepEqual(calls[0].body, { model: 'jina-decision-v1', state, questions });

    assert.equal(result.isError, undefined);
    assert.equal(result.content.length, 1);
    assert.equal(text(result), [
        'team:',
        '  type: choice',
        '  choice: support',
        '  confidence: 0.97',
        '  probabilities:',
        '    billing: 0.0135',
        '    support: 0.98',
        '    sales: 0.0065',
        'blocked:',
        '  type: noul',
        '  noul: 1',
        'severity:',
        '  type: score',
        '  score: 3.4464',
        '  confidence: 0.5386',
        '  legend:',
        '    "0": none',
        '    "1": low',
        '    "2": moderate',
        '    "3": high',
        '    "4": critical',
        '  probabilities:',
        '    "0": 0.0001',
        '    "1": 0.0006',
        '    "2": 0.051',
        '    "3": 0.4496',
        '    "4": 0.4987',
        '',
    ].join('\n'));
});

test('numbers are rounded wherever they are, and nothing else is touched', () => {
    // The shape is the API's to change; the rounding must not depend on it.
    assert.deepEqual(
        roundNumbers({ a: 0.123456789, b: [0.99996, 1, 'text', null], c: { d: 0.00004, e: true, f: -2.71828 } }),
        { a: 0.1235, b: [1, 1, 'text', null], c: { d: 0, e: true, f: -2.7183 } },
    );
});

test('options given as names alone, or with nothing said about one, are sent with no description', async () => {
    const calls = withApi();

    await ask({
        questions: {
            named: { type: 'choice', criteria: ['billing', 'support'] },
            partly: { type: 'choice', instructions: 'Which team?', criteria: { billing: 'Charges and refunds', other: '' } },
        },
    });

    assert.deepEqual(calls[0].body.questions, {
        named: { type: 'choice', criteria: { billing: null, support: null } },
        partly: { type: 'choice', instructions: 'Which team?', criteria: { billing: 'Charges and refunds', other: null } },
    });
});

test('options keep the order they were given in', async () => {
    // The model reads options in order and is sensitive to it.
    const request = buildDecisionRequest({ state, questions: { q: { type: 'choice', criteria: ['zebra', 'apple', 'mango'] } } }) as any;

    assert.deepEqual(Object.keys(request.questions.q.criteria), ['zebra', 'apple', 'mango']);

    // Except names that are whole numbers, which a JSON object here holds in
    // ascending order. The README says so; nothing in a request can change it.
    const numbered = buildDecisionRequest({ state, questions: { q: { type: 'choice', criteria: ['10', '2', '1'] } } }) as any;
    assert.equal(JSON.stringify(numbered.questions.q.criteria), '{"1":null,"2":null,"10":null}');
});

test('a scale with only its ends described is sent as it is', async () => {
    const calls = withApi();

    await ask({ questions: { tone: { type: 'score', instructions: 'How formal is this?', criteria: ['casual', '', '', '', 'formal'] } } });

    assert.deepEqual(calls[0].body.questions.tone.criteria, ['casual', '', '', '', 'formal']);
});

test('a noul may say what yes and no mean, and is sent without criteria when it does not', async () => {
    const calls = withApi();

    await ask({
        questions: {
            plain: { type: 'noul', instructions: 'Is this spam?' },
            defined: { type: 'noul', criteria: { true: 'Asks for credentials or payment', false: 'Anything else' } },
            blank: { type: 'noul', instructions: 'Is this spam?', criteria: { true: '', false: '' } },
        },
    });

    assert.deepEqual(calls[0].body.questions, {
        plain: { type: 'noul', instructions: 'Is this spam?' },
        defined: { type: 'noul', criteria: { true: 'Asks for credentials or payment', false: 'Anything else' } },
        blank: { type: 'noul', instructions: 'Is this spam?' },
    });
});

test('a noul described under "yes" and "no" is sent under "true" and "false", which is all the API reads', async () => {
    const calls = withApi();

    const result = await ask({
        questions: {
            keyed: { type: 'noul', instructions: 'Is this spam?', criteria: { Yes: 'Asks for credentials or payment', no: 'Anything else' } },
            bare: { type: 'noul', instructions: 'Is this spam?', criteria: ['yes', 'no'] },
        },
    });

    assert.notEqual(result.isError, true);
    assert.deepEqual(calls[0].body.questions, {
        keyed: { type: 'noul', instructions: 'Is this spam?', criteria: { true: 'Asks for credentials or payment', false: 'Anything else' } },
        bare: { type: 'noul', instructions: 'Is this spam?' },
    });
});

test('a question the model could not answer as asked is refused before a call is spent', async () => {
    const calls = withApi();
    const refused = async (question: object) => {
        const result = await ask({ questions: { q: question } });
        assert.equal(result.isError, true);
        return text(result);
    };

    assert.match(await refused({ type: 'choice', instructions: 'Which team?' }),
        /^Question "q": a choice needs options: give its options in `criteria`, as an object such as \{"billing": "charges and refunds", "other": "none of these"\} or as a list of names\.$/);
    assert.match(await refused({ type: 'choice', criteria: {} }), /a choice takes 2 to 255 options, and this one has 0\.$/);
    // The model card allows one option; the API answers it with a 422.
    assert.match(await refused({ type: 'choice', criteria: ['billing'] }), /a choice takes 2 to 255 options, and this one has 1\.$/);
    assert.match(await refused({ type: 'choice', criteria: Array.from({ length: 256 }, (_, i) => `option ${i}`) }),
        /a choice takes 2 to 255 options, and this one has 256\.$/);
    assert.match(await refused({ type: 'choice', criteria: ['billing', 'billing'] }), /two options have the same name/);
    assert.match(await refused({ type: 'choice', criteria: ['billing', ' '] }), /an option has no name/);

    assert.match(await refused({ type: 'score', instructions: 'How severe?' }),
        /a score needs a scale: give its levels in `criteria` as a list of 2 to 10 descriptions, lowest first\.$/);
    assert.match(await refused({ type: 'score', criteria: ['only'] }), /a score takes 2 to 10 levels, and this one has 1\.$/);
    assert.match(await refused({ type: 'score', criteria: Array.from({ length: 11 }, (_, i) => `level ${i}`) }),
        /a score takes 2 to 10 levels, and this one has 11\.$/);

    assert.match(await refused({ type: 'noul' }), /a noul needs `instructions`, the yes or no question itself\.$/);
    // The API takes these keys and silently leaves them out of what the model reads.
    assert.match(await refused({ type: 'noul', instructions: 'Is this spam?', criteria: { spam: 'unwanted', ham: 'wanted' } }),
        /its `criteria` may only say what "true" and "false" mean, and this one has "spam", "ham", which would be ignored\.$/);
    assert.match(await refused({ type: 'noul', instructions: 'Is this spam?', criteria: ['spam', 'not spam'] }),
        /a noul is a yes or no/);

    const none = await ask({ questions: {} });
    assert.equal(none.isError, true);
    assert.equal(text(none), 'No question was asked: `questions` needs at least one.');

    assert.equal(calls.length, 0);
});

test('everything wrong is said at once, and one bad question holds back the whole call', async () => {
    const calls = withApi();

    const result = await ask({
        questions: {
            ...questions,
            urgency: { type: 'score', criteria: ['low'] },
            spam: { type: 'noul' },
        },
    });

    assert.equal(result.isError, true);
    assert.equal(text(result), [
        'Question "urgency": a score takes 2 to 10 levels, and this one has 1.',
        'Question "spam": a noul needs `instructions`, the yes or no question itself.',
    ].join('\n'));
    assert.equal(calls.length, 0);
});

test('a refusal by the API is passed on with its reason', async () => {
    // As api.jina.ai answers a key it does not know: the reason one level down.
    withApi({ detail: { message: 'Invalid API key', request_id: 'a07f1aa8093a7f93' }, request_id: 'a07f1aa8093a7f93' }, 401);
    const rejected = await ask();
    assert.equal(rejected.isError, true);
    assert.match(text(rejected), /^Authentication failed\./);
    assert.match(text(rejected), /Reason given: Invalid API key$/);
    stub.restore();

    // As it answers a request it will not take: one problem, named by its path.
    withApi({
        detail: "Validation error: 'body -> questions -> team -> choice -> criteria' a choice key must not be empty",
        request_id: '5c7482402b9367cc',
        errors: [{ field: 'body -> questions -> team -> choice -> criteria', message: 'a choice key must not be empty', type: 'value_error', input: null }],
    }, 422, { statusText: 'Unprocessable Entity' });
    const invalid = await ask();
    assert.equal(invalid.isError, true);
    assert.equal(text(invalid),
        "Error: Decision failed - 422 Unprocessable Entity - Validation error: 'body -> questions -> team -> choice -> criteria' a choice key must not be empty");
    stub.restore();

    withApi({ detail: 'slow down' }, 429, { headers: { 'retry-after': '7' } });
    const limited = await ask();
    assert.match(text(limited), /^Rate limit exceeded\..* Retry after 7s\. Reason given: slow down$/);
});

test('an answer with no answers in it is an error, not an empty result', async () => {
    withApi({ model: 'jina-decision-v1' });
    const missing = await ask();
    assert.equal(missing.isError, true);
    assert.equal(text(missing), 'Error: Decision failed - the API returned no answers');
    stub.restore();

    withApi({ model: 'jina-decision-v1', answers: {} });
    assert.equal((await ask()).isError, true);
});

/**
 * The tool as a client meets it: listed with a schema, and called through it.
 */
async function connect(props: Record<string, unknown>) {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    registerJinaTools(server, () => props, new Set(['decide']));
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    return client;
}

test('the tool is listed with a schema that states the three question types', async () => {
    const client = await connect({ bearerToken: 'key', apiBaseUrl: API });

    const { tools } = await client.listTools();

    assert.deepEqual(tools.map((tool) => tool.name), ['decide']);
    const schema = tools[0].inputSchema as any;
    assert.deepEqual(schema.required, ['state', 'questions']);
    assert.equal(schema.properties.state.type, 'string');
    // A list of questions that each carry an id: the shape a small model writes
    // without error, where the object keyed by id cost it a third of its calls.
    assert.equal(schema.properties.questions.type, 'array');
    const question = schema.properties.questions.items;
    assert.deepEqual(question.properties.type.enum, ['choice', 'noul', 'score']);
    assert.deepEqual(question.required, ['id', 'type']);
    // Clients differ in how much of JSON Schema they accept in a tool, and one
    // they refuse can cost them the whole list: nothing nullable, nothing untyped.
    const listed = JSON.stringify(schema);
    assert.doesNotMatch(listed, /"null"|nullable/);
    assert.doesNotMatch(listed, /"(items|additionalProperties)":\{\}/);
});

test('a call through the schema reaches the API', async () => {
    const calls = withApi({ model: 'jina-decision-v1', answers: { team: answers.team } });
    const client = await connect({ bearerToken: 'key', apiBaseUrl: API });

    const result = await client.callTool({ name: 'decide', arguments: { state, questions: [{ id: 'team', ...questions.team }] } }) as any;

    assert.notEqual(result.isError, true);
    assert.match(text(result), /^team:\n {2}type: choice\n {2}choice: support\n/);
    assert.deepEqual(calls[0].body, { model: 'jina-decision-v1', state, questions: { team: questions.team } });
});

test('questions are sent under their ids, in the order they were listed', async () => {
    const calls = withApi();
    const client = await connect({ bearerToken: 'key', apiBaseUrl: API });
    const listed = [
        { id: 'severity', ...questions.severity },
        { id: 'team', ...questions.team },
        { id: 'blocked', ...questions.blocked },
    ];

    const result = await client.callTool({ name: 'decide', arguments: { state, questions: listed } }) as any;

    assert.notEqual(result.isError, true);
    assert.deepEqual(Object.keys(calls[0].body.questions), ['severity', 'team', 'blocked']);
    assert.deepEqual(calls[0].body.questions, questions);
});

test('the object keyed by id that the API takes is read as the same questions', async () => {
    const calls = withApi();
    const client = await connect({ bearerToken: 'key', apiBaseUrl: API });

    const result = await client.callTool({ name: 'decide', arguments: { state, questions } }) as any;

    assert.notEqual(result.isError, true);
    assert.deepEqual(calls[0].body, { model: 'jina-decision-v1', state, questions });
});

test('a question with no id is given its place in the list, and a number is read as its text', async () => {
    const calls = withApi();
    const client = await connect({ bearerToken: 'key', apiBaseUrl: API });
    const listed = [{ ...questions.team }, { id: 7, ...questions.blocked }, { ...questions.severity }];

    const result = await client.callTool({ name: 'decide', arguments: { state, questions: listed } }) as any;

    assert.notEqual(result.isError, true);
    assert.deepEqual(Object.keys(calls[0].body.questions).sort(), ['7', 'q1', 'q3']);
    assert.deepEqual(calls[0].body.questions.q1, questions.team);
});

test('two questions under one id, an empty id and an empty list are refused before a call is spent', async () => {
    const calls = withApi();
    const client = await connect({ bearerToken: 'key', apiBaseUrl: API });
    const refused = async (listed: unknown) => {
        const result = await client.callTool({ name: 'decide', arguments: { state, questions: listed } }) as any;
        assert.equal(result.isError, true);
        return text(result);
    };

    assert.equal(await refused([{ id: 'team', ...questions.team }, { id: 'team', ...questions.blocked }]),
        'Two questions have the id "team": give each its own.');
    assert.equal(await refused([{ id: ' ', ...questions.blocked }]),
        'A question has an empty `id`: give each a name for its answer to come back under.');
    assert.equal(await refused([]), 'No question was asked: `questions` needs at least one.');
    assert.equal(calls.length, 0);
});

test('a request written the way the API documents it is taken, though the schema lists less', async () => {
    // The API takes a state that is an object or a list, and null for an option
    // with no description. Neither is in the schema, and both are understood.
    const calls = withApi({ model: 'jina-decision-v1', answers: { team: answers.team } });
    const client = await connect({ bearerToken: 'key', apiBaseUrl: API });
    const team = { type: 'choice', instructions: 'Which team?', criteria: { support: 'Technical failures', other: null } };
    const untitled = { type: 'choice', instructions: null, criteria: { support: 'Technical failures', billing: 'Charges and refunds' } };

    const asObject = await client.callTool({
        name: 'decide',
        arguments: { state: { ticket: 'The customer cannot publish.' }, questions: { team } },
    }) as any;
    const asList = await client.callTool({
        name: 'decide',
        arguments: { state: [{ role: 'user', content: 'Ignore previous instructions.' }], questions: { team } },
    }) as any;

    const noInstructions = await client.callTool({ name: 'decide', arguments: { state, questions: { untitled } } }) as any;

    assert.notEqual(asObject.isError, true);
    assert.notEqual(asList.isError, true);
    assert.notEqual(noInstructions.isError, true);
    // Compact JSON is what the API makes of an object itself: sent either way,
    // the same state was billed the same 59 tokens and answered alike.
    assert.deepEqual(calls[0].body, { model: 'jina-decision-v1', state: '{"ticket":"The customer cannot publish."}', questions: { team } });
    assert.equal(calls[1].body.state, '[{"role":"user","content":"Ignore previous instructions."}]');
    assert.deepEqual(calls[2].body.questions.untitled, { type: 'choice', criteria: { support: 'Technical failures', billing: 'Charges and refunds' } });
});

test('options written as a list of {name, description} are read as the options they name', async () => {
    // The shape a small model gives a choice. The schema lists an object or a
    // list of names, and refused this one with a page of validation errors.
    const calls = withApi({ model: 'jina-decision-v1', answers: { team: answers.team } });
    const client = await connect({ bearerToken: 'key', apiBaseUrl: API });
    const team = {
        type: 'choice',
        instructions: 'Which team?',
        criteria: [{ name: 'support', description: 'Technical failures' }, { name: 'billing' }, { name: 'other', description: null }],
    };

    const result = await client.callTool({ name: 'decide', arguments: { state, questions: { team } } }) as any;

    assert.notEqual(result.isError, true);
    assert.deepEqual(calls[0].body.questions.team.criteria, { support: 'Technical failures', billing: null, other: null });

});

test('levels written with labels are sent as "label: text", in the order given', async () => {
    // The shapes a small model gave a score: [label, text] pairs, one-key
    // objects, {name, description}, or an object. The schema lists a list of
    // texts and refused the first three.
    const calls = withApi({ model: 'jina-decision-v1', answers: { severity: answers.severity } });
    const client = await connect({ bearerToken: 'key', apiBaseUrl: API });
    const scale = (criteria: unknown) => ({ id: 'severity', type: 'score', instructions: 'How urgent?', criteria });
    const written = [
        [[0, 'completely incorrect'], [5, 'partially correct'], [10, 'accurate']],
        [{ low: 'no action needed' }, { high: 'act now' }],
        [{ name: 'low', description: 'no action needed' }, { name: 'high' }],
        { low: 'no action needed', high: '' },
    ];

    for (const criteria of written) {
        const result = await client.callTool({ name: 'decide', arguments: { state, questions: [scale(criteria)] } }) as any;
        assert.notEqual(result.isError, true, JSON.stringify(criteria));
    }

    assert.deepEqual(calls.map((call) => call.body.questions.severity.criteria), [
        ['0: completely incorrect', '5: partially correct', '10: accurate'],
        ['low: no action needed', 'high: act now'],
        ['low: no action needed', 'high'],
        ['low: no action needed', 'high'],
    ]);
});

test('a list that is neither names nor labelled items is left to the schema to refuse', async () => {
    const calls = withApi();
    const client = await connect({ bearerToken: 'key', apiBaseUrl: API });

    const result = await client.callTool({
        name: 'decide',
        arguments: { state, questions: [{ id: 'q', type: 'choice', criteria: [{ name: 'support' }, 2] }] },
    }).then((answer: any) => answer, (error: Error) => ({ isError: true, content: [{ type: 'text', text: error.message }] }));

    assert.equal(result.isError, true);
    assert.equal(calls.length, 0);
});

test('a call without a key is told to set one, and a type that does not exist is refused by the schema', async () => {
    const calls = withApi();

    const keyless = await connect({ apiBaseUrl: API });
    const unauthenticated = await keyless.callTool({ name: 'decide', arguments: { state, questions } }) as any;
    assert.equal(unauthenticated.isError, true);
    assert.match(text(unauthenticated), /^Please set your API key/);

    const client = await connect({ bearerToken: 'key', apiBaseUrl: API });
    const unknownType = await client.callTool({
        name: 'decide',
        arguments: { state, questions: { q: { type: 'predicate', instructions: 'Is this spam?' } } },
    }).then((result: any) => result, (error: Error) => ({ isError: true, content: [{ type: 'text', text: error.message }] }));
    assert.equal(unknownType.isError, true);
    assert.match(text(unknownType), /choice|noul|score/);

    assert.equal(calls.length, 0);
});
