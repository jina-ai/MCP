/**
 * decide: closed questions about a state, answered by jina-decision-v1.
 *
 * The model takes its answer set from the request. The caller sends a state (a
 * ticket, an email, a page, a tool call about to run) and questions whose
 * answers it defines: a choice among named options, a yes/no, or a score on
 * ordered levels. It gets back a probability for every answer it offered, read
 * from one forward pass with no text generated (POST /v1/decisions).
 *
 * Here: the request as the API takes it, the checks made before a call is spent
 * on a question it would refuse or misread, and the answers as the tool returns
 * them. What is said below about the API was read off the live endpoint on
 * 2026-12-15; where the model card says otherwise, the endpoint is followed.
 *
 * Not checked here: length. The API takes a question of up to 8,191 tokens
 * together with its state and says so in its refusal, with the count, which is
 * passed on. The tokens cannot be counted from here.
 */
import { stringify as yamlStringify } from "yaml";
import { handleApiError } from "./api-error-handler.js";
import { DECISION_TIMEOUT_MS } from "./limits.js";

export const DECISION_MODEL = 'jina-decision-v1';

/**
 * A choice offers 2 to 255 options, a score 2 to 10 levels. The model card says
 * a choice may have one option; the API answers that with a 422.
 */
export const MIN_CHOICE_OPTIONS = 2;
export const MAX_CHOICE_OPTIONS = 255;
export const MIN_SCORE_LEVELS = 2;
export const MAX_SCORE_LEVELS = 10;

export type QuestionType = 'choice' | 'noul' | 'score';

/** A question as the tool takes it. */
export interface DecisionQuestion {
    type: QuestionType;
    instructions?: string;
    /**
     * choice: the options, as {name: description} or a list of names. The list
     * is this tool's own; the API takes the object only.
     * score: the levels, lowest first.
     * noul: optionally what "true" and "false" mean.
     */
    criteria?: Record<string, string> | string[];
}

export interface DecideArgs {
    /** Text. Structured data goes in as JSON, which is how the API reads an object or a list too. */
    state: string;
    questions: Record<string, DecisionQuestion>;
}

/** A question as the API takes it: an option with nothing said about it is null. */
interface ApiQuestion {
    type: QuestionType;
    instructions?: string;
    criteria?: Record<string, string | null> | string[];
}

export interface DecisionRequest {
    model: string;
    state: string;
    questions: Record<string, ApiQuestion>;
}

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const failure = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

const hasText = (text: unknown): text is string => typeof text === 'string' && text.trim().length > 0;

/** The options of a choice, or what is wrong with them. */
function choiceOptions(criteria: DecisionQuestion['criteria']): Record<string, string | null> | string {
    const how = 'give its options in `criteria`, as {name: description} or a list of names';
    if (criteria === undefined) return `a choice needs options: ${how}`;

    // A list is names alone. In an object, an empty description is none.
    const entries: Array<[string, string | null]> = Array.isArray(criteria)
        ? criteria.map((name) => [name, null])
        : Object.entries(criteria).map(([name, description]) => [name, hasText(description) ? description : null]);

    if (entries.length < MIN_CHOICE_OPTIONS || entries.length > MAX_CHOICE_OPTIONS) {
        return `a choice takes ${MIN_CHOICE_OPTIONS} to ${MAX_CHOICE_OPTIONS} options, and this one has ${entries.length}`;
    }
    if (entries.some(([name]) => !hasText(name))) return 'an option has no name';

    const options = Object.fromEntries(entries);
    if (Object.keys(options).length < entries.length) return 'two options have the same name';
    return options;
}

/**
 * The levels of a score, or what is wrong with them. A level may be left
 * empty: a scale with only its ends described is a scale, and the API takes it.
 */
function scoreLevels(criteria: DecisionQuestion['criteria']): string[] | string {
    const how = `give its levels in \`criteria\` as a list of ${MIN_SCORE_LEVELS} to ${MAX_SCORE_LEVELS} descriptions, lowest first`;
    if (!Array.isArray(criteria)) return `a score needs a scale: ${how}`;
    if (criteria.length < MIN_SCORE_LEVELS || criteria.length > MAX_SCORE_LEVELS) {
        return `a score takes ${MIN_SCORE_LEVELS} to ${MAX_SCORE_LEVELS} levels, and this one has ${criteria.length}`;
    }
    return criteria;
}

/**
 * What yes and no mean in a noul, when the caller said, or what is wrong with it.
 *
 * Any other key is refused here because the API does not refuse it: it answers
 * 200 and leaves the description out of what the model reads ({"yes": ...,
 * "no": ...} was billed 4 tokens fewer than the same under "true" and "false"),
 * so the caller would get an answer to a question it did not quite ask.
 */
function noulMeanings(criteria: DecisionQuestion['criteria']): Record<string, string> | undefined | string {
    if (criteria === undefined) return undefined;

    const how = 'its `criteria` may only say what "true" and "false" mean';
    if (Array.isArray(criteria)) return `a noul is a yes or no: ${how}, as {"true": ..., "false": ...}`;

    const other = Object.keys(criteria).filter((key) => key !== 'true' && key !== 'false');
    if (other.length > 0) return `a noul is a yes or no: ${how}, and this one has ${other.map((key) => `"${key}"`).join(', ')}, which would be ignored`;

    const meanings = Object.fromEntries(Object.entries(criteria).filter(([, meaning]) => hasText(meaning)));
    return Object.keys(meanings).length > 0 ? meanings : undefined;
}

/**
 * The request the API is sent, or everything wrong with the questions.
 *
 * Checked here because the API names one problem per refusal, and a caller told
 * all of them at once fixes them in one go. Anything the API refuses that is
 * not caught here is passed on with its reason (handleApiError).
 */
export function buildDecisionRequest(args: DecideArgs): DecisionRequest | { error: string } {
    const ids = Object.keys(args.questions);
    if (ids.length === 0) return { error: 'No question was asked: `questions` needs at least one.' };

    const questions: Record<string, ApiQuestion> = {};
    const problems: string[] = [];

    for (const id of ids) {
        const { type, instructions, criteria } = args.questions[id];
        const asked = hasText(instructions) ? { instructions } : {};
        const checked = type === 'choice' ? choiceOptions(criteria)
            : type === 'score' ? scoreLevels(criteria)
            : noulMeanings(criteria);

        if (typeof checked === 'string') {
            problems.push(`Question "${id}": ${checked}.`);
        } else if (type === 'noul' && !hasText(instructions) && checked === undefined) {
            problems.push(`Question "${id}": a noul needs \`instructions\`, the yes or no question itself.`);
        } else {
            questions[id] = { type, ...asked, ...(checked !== undefined && { criteria: checked }) };
        }
    }

    if (problems.length > 0) return { error: problems.join('\n') };
    return { model: DECISION_MODEL, state: args.state, questions };
}

/**
 * How many decimals of an answer are passed on.
 *
 * The same request does not return the same digits twice. Over 20 identical
 * calls a probability moved by 0.003 where the answer was clear and by 0.03
 * where two levels were close, and the API sends up to 17 digits of each. Four
 * decimals keep all there is to act on: the answer to the model card's three
 * questions goes from 557 to 412 bytes, a choice among 255 options from 10,565
 * to 5,988.
 */
const ANSWER_DECIMALS = 4;

/** `value` with every number in it rounded, whatever shape the API gave it. */
export function roundNumbers(value: unknown, decimals = ANSWER_DECIMALS): unknown {
    if (typeof value === 'number') {
        const scale = 10 ** decimals;
        return Number.isFinite(value) ? Math.round(value * scale) / scale : value;
    }
    if (Array.isArray(value)) return value.map((item) => roundNumbers(item, decimals));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, roundNumbers(item, decimals)]));
    }
    return value;
}

/**
 * decide, whole: the answers keyed by question id.
 *
 * Every answer carries its `type`. A choice answers `choice`, `confidence` and
 * `probabilities` by option; a noul answers `noul`, the probability of yes; a
 * score answers `score`, the expected level counted from 0 and so a fraction,
 * with `confidence`, and `legend` and `probabilities` by level number. The
 * fields are the API's own, passed on with their numbers rounded.
 */
export async function decide(args: DecideArgs, bearerToken: string, apiBaseUrl: string): Promise<ToolResult> {
    const request = buildDecisionRequest(args);
    if ('error' in request) return failure(request.error);

    const response = await fetch(`${apiBaseUrl}/v1/decisions`, {
        method: 'POST',
        signal: AbortSignal.timeout(DECISION_TIMEOUT_MS),
        headers: {
            'Accept': 'application/json',
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${bearerToken}`,
        },
        body: JSON.stringify(request),
    });

    if (!response.ok) {
        return handleApiError(response, 'Decision');
    }

    const data = await response.json() as { answers?: Record<string, unknown> } | null;
    const answers = data?.answers;
    if (!answers || typeof answers !== 'object' || Object.keys(answers).length === 0) {
        return failure('Error: Decision failed - the API returned no answers');
    }

    return { content: [{ type: 'text', text: yamlStringify(roundNumbers(answers)) }] };
}
