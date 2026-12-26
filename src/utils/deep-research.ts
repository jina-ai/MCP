import { DEEP_RESEARCH_TIMEOUT_MS } from "./limits.js";

export const DEFAULT_DEEPSEARCH_BASE_URL = "https://deepsearch.jina.ai";

/** Token-guardrail note for a truncated answer, in place of the URL wording. */
export const DEEP_RESEARCH_TRUNCATION_HINT = "Ask a narrower research question";

export type DeepResearchOutcome =
	| { ok: true; text: string }
	| { ok: false; kind: "http"; response: Response }
	| { ok: false; kind: "error"; message: string };

export interface DeepResearchOptions {
	query: string;
	bearerToken: string;
	baseUrl?: string;
	timeoutMs?: number;
	/** Aborted when the client cancels the tool call (extra.signal). */
	cancelSignal?: AbortSignal;
	/** Aborted when the client disconnects from the Worker request. */
	requestSignal?: AbortSignal;
}

function errorMessageFrom(value: unknown): string {
	if (typeof value === "string") return value;
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		if (typeof record.message === "string") return record.message;
		if (typeof record.detail === "string") return record.detail;
		return JSON.stringify(value);
	}
	return String(value);
}

function abortOutcome(
	timeoutSignal: AbortSignal,
	signal: AbortSignal,
	timeoutMs: number,
): DeepResearchOutcome | null {
	if (timeoutSignal.aborted) {
		return { ok: false, kind: "error", message: `Deep research timed out after ${timeoutMs / 1000} seconds.` };
	}
	if (signal.aborted) {
		return { ok: false, kind: "error", message: "Deep research was cancelled before it finished." };
	}
	return null;
}

async function readSse(response: Response, signal: AbortSignal): Promise<{ content: string; error?: string }> {
	const reader = response.body?.getReader();
	if (!reader) {
		return { content: "", error: "Deep research returned no response body." };
	}

	const decoder = new TextDecoder();
	let buffer = "";
	let content = "";
	let error: string | undefined;

	const handleLine = (rawLine: string): boolean => {
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		if (!line.startsWith("data:")) return false;
		const payload = line.slice(5).trim();
		if (!payload) return false;
		if (payload === "[DONE]") return true;

		let parsed: any;
		try {
			parsed = JSON.parse(payload);
		} catch {
			return false;
		}
		if (parsed?.error) {
			error = `Deep research failed: ${errorMessageFrom(parsed.error)}`;
			return true;
		}
		const delta = parsed?.choices?.[0]?.delta;
		if (typeof delta?.content === "string") content += delta.content;
		return false;
	};

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let newline: number;
			while ((newline = buffer.indexOf("\n")) !== -1) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				if (handleLine(line)) {
					try {
						await reader.cancel();
					} catch {
						// The upstream connection is already closing.
					}
					return { content, error };
				}
			}
		}
		buffer += decoder.decode();
		if (buffer.length > 0) handleLine(buffer);
	} catch (readError) {
		if (!signal.aborted) {
			return {
				content,
				error: `Deep research failed: ${readError instanceof Error ? readError.message : String(readError)}`,
			};
		}
	}

	return { content, error };
}

/**
 * Run one deep_research query against dipsearch's OpenAI-compatible endpoint.
 *
 * The upstream streams SSE: delta.reasoning_content is the agent's trace and is
 * ignored, delta.content is the cited Markdown answer. A mid-stream failure
 * arrives as an SSE chunk with an `error` object. An application/json reply is
 * accepted as a fallback.
 */
export async function runDeepResearch(options: DeepResearchOptions): Promise<DeepResearchOutcome> {
	const baseUrl = (options.baseUrl || DEFAULT_DEEPSEARCH_BASE_URL).replace(/\/+$/, "");
	const timeoutMs = options.timeoutMs ?? DEEP_RESEARCH_TIMEOUT_MS;
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const signals = [timeoutSignal, options.cancelSignal, options.requestSignal].filter(
		(candidate): candidate is AbortSignal => candidate !== undefined,
	);
	const signal = AbortSignal.any(signals);

	let response: Response;
	try {
		response = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			signal,
			headers: {
				Accept: "text/event-stream",
				"Content-Type": "application/json",
				Authorization: `Bearer ${options.bearerToken}`,
			},
			body: JSON.stringify({
				model: "dipsearch",
				stream: true,
				messages: [{ role: "user", content: options.query }],
			}),
		});
	} catch (error) {
		const aborted = abortOutcome(timeoutSignal, signal, timeoutMs);
		if (aborted) return aborted;
		return {
			ok: false,
			kind: "error",
			message: `Deep research request failed: ${error instanceof Error ? error.message : String(error)}`,
		};
	}

	if (!response.ok) {
		return { ok: false, kind: "http", response };
	}

	const contentType = (response.headers.get("content-type") || "").toLowerCase();
	if (contentType.includes("application/json")) {
		let data: any;
		try {
			data = await response.json();
		} catch (error) {
			const aborted = abortOutcome(timeoutSignal, signal, timeoutMs);
			if (aborted) return aborted;
			return { ok: false, kind: "error", message: "Deep research returned an unreadable response." };
		}

		const aborted = abortOutcome(timeoutSignal, signal, timeoutMs);
		if (aborted) return aborted;
		if (data?.error) {
			return { ok: false, kind: "error", message: `Deep research failed: ${errorMessageFrom(data.error)}` };
		}
		const answer = data?.choices?.[0]?.message?.content;
		if (typeof answer !== "string" || !answer.trim()) {
			return { ok: false, kind: "error", message: "Deep research returned no answer." };
		}
		return { ok: true, text: answer.trim() };
	}

	const { content, error } = await readSse(response, signal);
	const aborted = abortOutcome(timeoutSignal, signal, timeoutMs);
	if (aborted) return aborted;
	if (error) {
		return { ok: false, kind: "error", message: error };
	}
	if (!content.trim()) {
		return { ok: false, kind: "error", message: "Deep research returned no answer." };
	}
	return { ok: true, text: content.trim() };
}
