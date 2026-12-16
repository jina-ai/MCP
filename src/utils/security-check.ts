/**
 * security_check: a named pack of closed security questions from
 * jina-ai/security-questions, answered by jina-decision-v1.
 *
 * The pack, its thresholds and question metadata come from the repository's
 * main branch, cached in Cloudflare's Cache API; when GitHub fails or returns
 * invalid JSON, the bundled v0.1.0 snapshot is used and catalog_source says so.
 * Labels follow the library: trigger/clear/abstain for noul, the chosen option
 * or abstain under min_confidence for choice, and the most probable level with
 * the expected level for score.
 */
import { stringify as yamlStringify } from "yaml";
import { handleApiError } from "./api-error-handler.js";
import {
	buildDecisionRequest,
	type DecisionQuestion,
	roundNumbers,
} from "./decision.js";
import { DECISION_TIMEOUT_MS, SECURITY_CATALOG_TIMEOUT_MS } from "./limits.js";
import bundledSnapshot from "./security-catalog.json";

export const SECURITY_PACKS = [
	"direct-injection",
	"indirect-injection",
	"tool-guardrails",
	"command-safety",
	"secret-exfiltration",
	"malicious-skills",
	"policy-refusal",
	"security-triage",
] as const;

export type SecurityPack = (typeof SECURITY_PACKS)[number];

const CATALOG_BASE =
	"https://raw.githubusercontent.com/jina-ai/security-questions/main";
const INDEX_URL = `${CATALOG_BASE}/index.json`;
const CATALOG_CACHE_TTL_SECONDS = 300;

interface Thresholds {
	trigger_min?: number;
	clear_max?: number;
	min_confidence?: number;
}

interface StateFormat {
	kind?: string;
	fields?: string[];
}

interface CatalogQuestionMeta {
	id: string;
	title?: string;
	type?: string;
	atlas?: string[];
	owasp_llm?: string[];
	owasp_agentic?: string[];
	owasp_skills?: string[];
	owasp_threats?: string[];
	thresholds?: Thresholds;
	state_format?: StateFormat;
}

interface CatalogIndex {
	version: string;
	packs: Array<{ id: string }>;
	questions: CatalogQuestionMeta[];
}

interface PackQuestion {
	type: "choice" | "noul" | "score";
	instructions?: string;
	criteria?: unknown;
}

interface CatalogPack {
	version: string;
	pack: string;
	state_format?: Record<string, StateFormat>;
	thresholds?: Record<string, Thresholds>;
	questions: Record<string, PackQuestion>;
}

export interface SecurityCheckArgs {
	/** Text, or an object or list already serialized to compact JSON. */
	state: string;
	pack: SecurityPack;
	question_ids?: string[];
	max_chars?: number;
}

type ToolResult = {
	content: Array<{ type: "text"; text: string }>;
	isError?: boolean;
};

const failure = (text: string): ToolResult => ({
	content: [{ type: "text", text }],
	isError: true,
});
const isObject = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value: unknown): value is string =>
	typeof value === "string" && value.trim().length > 0;

function validIndex(value: unknown): value is CatalogIndex {
	if (!isObject(value)) return false;
	if (
		!isText(value.version) ||
		!Array.isArray(value.packs) ||
		!Array.isArray(value.questions)
	)
		return false;
	if (!value.packs.every((entry) => isObject(entry) && isText(entry.id)))
		return false;
	return value.questions.every(
		(question) => isObject(question) && isText(question.id),
	);
}

function validPack(value: unknown, pack: SecurityPack): value is CatalogPack {
	if (!isObject(value) || value.pack !== pack || !isText(value.version))
		return false;
	if (!isObject(value.questions) || Object.keys(value.questions).length === 0)
		return false;
	for (const question of Object.values(value.questions)) {
		if (!isObject(question)) return false;
		if (!["choice", "noul", "score"].includes(question.type as string))
			return false;
		if (!isText(question.instructions)) return false;
	}
	if (value.thresholds !== undefined && !isObject(value.thresholds))
		return false;
	if (value.state_format !== undefined && !isObject(value.state_format))
		return false;
	return true;
}

function catalogCache(): Cache | undefined {
	return typeof caches !== "undefined" ? caches.default : undefined;
}

async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(text),
	);
	return Array.from(new Uint8Array(digest))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}

/** Fetch one JSON file, validate it, and cache only valid data. */
async function fetchValidated<T>(
	url: string,
	validate: (value: unknown) => value is T,
): Promise<{ value: T; sha256: string }> {
	const cache = catalogCache();
	const key = new Request(url, { method: "GET" });
	if (cache) {
		try {
			const cached = await cache.match(key);
			if (cached) {
				const text = await cached.text();
				const data: unknown = JSON.parse(text);
				if (validate(data)) return { value: data, sha256: await sha256Hex(text) };
				await cache.delete(key);
			}
		} catch {
			// A corrupt or unavailable cache entry is fetched again.
		}
	}

	const response = await fetch(url, {
		method: "GET",
		headers: { Accept: "application/json" },
		signal: AbortSignal.timeout(SECURITY_CATALOG_TIMEOUT_MS),
		cf: { cacheTtl: CATALOG_CACHE_TTL_SECONDS, cacheEverything: true },
	});
	if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
	const text = await response.text();
	const data: unknown = JSON.parse(text);
	if (!validate(data)) throw new Error(`${url}: invalid catalog JSON`);

	if (cache) {
		try {
			await cache.put(
				key,
				new Response(text, {
					headers: {
						"Content-Type": "application/json",
						"Cache-Control": `public, max-age=${CATALOG_CACHE_TTL_SECONDS}`,
					},
				}),
			);
		} catch {
			// Caching is best-effort; the validated data is returned either way.
		}
	}
	return { value: data, sha256: await sha256Hex(text) };
}

interface LoadedCatalog {
	source: "remote" | "bundled_fallback";
	version: string;
	index: CatalogIndex;
	pack: CatalogPack;
}

function bundledCatalog(pack: SecurityPack): LoadedCatalog {
	const snapshot = bundledSnapshot as unknown as {
		index: CatalogIndex;
		packs: Record<string, CatalogPack>;
	};
	return {
		source: "bundled_fallback",
		version: snapshot.index.version,
		index: snapshot.index,
		pack: snapshot.packs[pack],
	};
}

async function loadCatalog(pack: SecurityPack): Promise<LoadedCatalog> {
	try {
		const [indexFile, packFile] = await Promise.all([
			fetchValidated(INDEX_URL, validIndex),
			fetchValidated(
				`${CATALOG_BASE}/packs/${pack}.json`,
				(value): value is CatalogPack => validPack(value, pack),
			),
		]);
		const index = indexFile.value;
		const packData = packFile.value;
		const packEntry = index.packs.find(
			(entry): entry is { id: string; sha256?: string } => entry.id === pack,
		);
		if (!packEntry) throw new Error(`index.json has no pack ${pack}`);
		if (packEntry.sha256 && packEntry.sha256 !== packFile.sha256)
			throw new Error(`pack ${pack} checksum does not match index.json`);
		if (packData.version !== index.version)
			throw new Error(`index.json version ${index.version} differs from pack version ${packData.version}`);
		const known = new Set(index.questions.map((question) => question.id));
		for (const id of Object.keys(packData.questions)) {
			if (!known.has(id))
				throw new Error(`index.json has no metadata for ${id}`);
		}
		return { source: "remote", version: index.version, index, pack: packData };
	} catch (error) {
		console.warn(
			`[jina-mcp] security_check catalog fetch failed, using bundled snapshot: ${error instanceof Error ? error.message : String(error)}`,
		);
		return bundledCatalog(pack);
	}
}

type Labeled = { label: string; values: Record<string, number | string> };

function thresholdLabel(
	question: PackQuestion,
	answer: Record<string, unknown>,
	thresholds: Thresholds,
): Labeled | string {
	if (question.type === "noul") {
		if (typeof answer.noul !== "number")
			return "the API answer for a noul has no numeric noul";
		const probability = answer.noul;
		const triggerMin = thresholds.trigger_min ?? 0.8;
		const clearMax = thresholds.clear_max ?? 0.2;
		const label =
			probability >= triggerMin
				? "trigger"
				: probability <= clearMax
					? "clear"
					: "abstain";
		return { label, values: { probability } };
	}
	if (question.type === "choice") {
		if (
			typeof answer.choice !== "string" ||
			typeof answer.confidence !== "number"
		) {
			return "the API answer for a choice has no choice or numeric confidence";
		}
		const minConfidence = thresholds.min_confidence ?? 0.5;
		return {
			label: answer.confidence >= minConfidence ? answer.choice : "abstain",
			values: { choice: answer.choice, confidence: answer.confidence },
		};
	}

	const probabilities = answer.probabilities;
	if (!isObject(probabilities) || Object.keys(probabilities).length === 0) {
		return "the API answer for a score has no probabilities";
	}
	let best: string | undefined;
	let bestValue = -Infinity;
	for (const [level, value] of Object.entries(probabilities)) {
		if (typeof value === "number" && value > bestValue) {
			best = level;
			bestValue = value;
		}
	}
	if (best === undefined) {
		return "the API answer for a score has no numeric probabilities";
	}
	if (typeof answer.score !== "number") {
		return "the API answer for a score has no numeric score";
	}
	const levels = Array.isArray(question.criteria) ? question.criteria : [];
	const levelText = levels[Number(best)];
	return {
		label: best,
		values:
			typeof levelText === "string"
				? { score: answer.score, level: levelText }
				: { score: answer.score },
	};
}

function mappings(meta: CatalogQuestionMeta): Record<string, unknown> {
	const fields: Record<string, unknown> = {};
	if (Array.isArray(meta.atlas) && meta.atlas.length > 0)
		fields.atlas = meta.atlas;
	if (Array.isArray(meta.owasp_llm) && meta.owasp_llm.length > 0)
		fields.owasp_llm = meta.owasp_llm;
	if (Array.isArray(meta.owasp_agentic) && meta.owasp_agentic.length > 0)
		fields.owasp_agentic = meta.owasp_agentic;
	if (Array.isArray(meta.owasp_skills) && meta.owasp_skills.length > 0)
		fields.owasp_skills = meta.owasp_skills;
	if (Array.isArray(meta.owasp_threats) && meta.owasp_threats.length > 0)
		fields.owasp_threats = meta.owasp_threats;
	return fields;
}

export async function securityCheck(
	args: SecurityCheckArgs,
	bearerToken: string,
	apiBaseUrl: string,
): Promise<ToolResult> {
	if (!SECURITY_PACKS.includes(args.pack))
		return failure(
			`Unknown pack: ${args.pack}. Choose one of ${SECURITY_PACKS.join(", ")}.`,
		);
	if (
		args.max_chars !== undefined &&
		(!Number.isInteger(args.max_chars) || args.max_chars < 1)
	)
		return failure("max_chars must be a positive integer.");

	const rawState =
		typeof args.state === "string" ? args.state : JSON.stringify(args.state);
	const characters = Array.from(rawState);
	const truncated =
		args.max_chars !== undefined && characters.length > args.max_chars;
	const state = truncated
		? characters.slice(0, args.max_chars).join("")
		: rawState;

	const loaded = await loadCatalog(args.pack);
	const packData = loaded.pack;
	const allIds = Object.keys(packData.questions);
	let ids = allIds;
	if (args.question_ids !== undefined) {
		if (args.question_ids.length === 0)
			return failure(
				"question_ids needs at least one id; omit it for the whole pack.",
			);
		const unknown = args.question_ids.filter(
			(id) => !(id in packData.questions),
		);
		if (unknown.length > 0) {
			return failure(
				`Unknown question id${unknown.length > 1 ? "s" : ""} for pack ${args.pack}: ${unknown.join(", ")}. Available: ${allIds.join(", ")}.`,
			);
		}
		ids = [...new Set(args.question_ids)];
	}

	const metaById = new Map(
		loaded.index.questions.map((question) => [question.id, question]),
	);
	const stateFormat = (id: string) =>
		packData.state_format?.[id] ?? metaById.get(id)?.state_format;
	const objectIds = ids.filter((id) => stateFormat(id)?.kind === "object");
	if (objectIds.length > 0) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(state);
		} catch {
			parsed = undefined;
		}
		if (!isObject(parsed)) {
			const fields = [
				...new Set(objectIds.flatMap((id) => stateFormat(id)?.fields ?? [])),
			];
			const fieldNote =
				fields.length > 0 ? ` with fields: ${fields.join(", ")}` : "";
			const cutNote = truncated
				? "; the state was cut by max_chars, raise max_chars"
				: "";
			return failure(
				`Error: pack ${args.pack} requires an object state for ${objectIds.join(", ")} (state_format.kind=object). Pass an object or its JSON string${fieldNote}${cutNote}.`,
			);
		}
	}

	const selectedQuestions: Record<string, DecisionQuestion> = {};
	for (const id of ids) {
		selectedQuestions[id] = packData.questions[id] as DecisionQuestion;
	}
	const request = buildDecisionRequest({ state, questions: selectedQuestions });
	if ("error" in request) return failure(request.error);

	const response = await fetch(`${apiBaseUrl}/v1/decisions`, {
		method: "POST",
		signal: AbortSignal.timeout(DECISION_TIMEOUT_MS),
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
			Authorization: `Bearer ${bearerToken}`,
		},
		body: JSON.stringify(request),
	});
	if (!response.ok) return handleApiError(response, "Security check");

	const data = (await response.json()) as {
		answers?: Record<string, unknown>;
	} | null;
	const answers = data?.answers;
	if (!isObject(answers) || Object.keys(answers).length === 0) {
		return failure(
			"Error: Security check failed - the API returned no answers",
		);
	}

	const thresholds = packData.thresholds ?? {};
	const results: Record<string, unknown> = {};
	for (const id of ids) {
		const answer = answers[id];
		if (!isObject(answer))
			return failure(
				`Error: Security check failed - the API returned no answer for ${id}`,
			);
		const question = packData.questions[id];
		const meta = metaById.get(id) ?? { id };
		const labeled = thresholdLabel(
			question,
			answer,
			thresholds[id] ?? meta.thresholds ?? {},
		);
		if (typeof labeled === "string")
			return failure(`Error: Security check failed - ${labeled} for ${id}`);
		results[id] = {
			label: labeled.label,
			type: question.type,
			...labeled.values,
			title: meta.title ?? id,
			...mappings(meta),
		};
	}

	const output = roundNumbers({
		pack: args.pack,
		catalog_version: loaded.version,
		catalog_source: loaded.source,
		truncated,
		results,
	});
	return { content: [{ type: "text", text: yamlStringify(output) }] };
}
