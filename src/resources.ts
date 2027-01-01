import {
	type McpServer,
	ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import {
	FREE_API_KEY_HINT,
	FREE_API_KEY_URL,
} from "./utils/api-error-handler.js";
import { describeLimits } from "./utils/limits.js";

export interface ResourceContext {
	endpoint: string;
	allTools: string[];
	keylessTools: string[];
	keyedTools: string[];
	optInTools: string[];
	enabledTools: Set<string> | null;
}

interface ToolDoc {
	title: string;
	summary: string;
	args: string;
}

// One entry per tool in ALL_TOOLS. The tests check that this stays in step
// with the registered tool list, so a new tool cannot go undocumented here.
export const TOOL_DOCS: Record<string, ToolDoc> = {
	primer: {
		title: "Get Session Context",
		summary:
			"Current time, user location and network environment for the session. Use before answering anything time- or location-dependent.",
		args: "No arguments.",
	},
	guess_datetime_url: {
		title: "Guess Page Datetime",
		summary:
			"Guess when a page was published or last updated, with a confidence score. Checks HTTP headers, metadata, Schema.org, visible dates, feeds and sitemaps.",
		args: "`url` (required): page URL.",
	},
	capture_screenshot_url: {
		title: "Capture Page Screenshot",
		summary:
			"Screenshot a page as base64 JPEG. Use for charts, layouts, or visuals that must be seen rather than read. An image URL is returned as the image itself.",
		args: "`url` (required); `firstScreenOnly` (default false); `return_url` (default false).",
	},
	read_url: {
		title: "Read URL",
		summary:
			"Fetch a URL (page or PDF) as clean markdown. Pass `question` to get only the passages answering it instead of the whole page; passage ranking needs an API key, and without one the full page is returned.",
		args: "`url` (required, one URL or up to 5); `question` (passage ranking needs an API key; without one the full page is returned); `topk` (default 1); `chunk_size` (default 100); `verify`; `ocr`; `page`; `withAllLinks`; `withAllImages`; `safety_filter`.",
	},
	search_web: {
		title: "Search Web",
		summary: "Search the web. Returns titles, URLs and search-engine snippets.",
		args: "`query` (required, one query or up to 5); `num` (default 10); `tbs`; `location`; `gl`; `hl`; `safety_filter`.",
	},
	search_arxiv: {
		title: "Search arXiv",
		summary:
			"Search arXiv preprints (physics, maths, CS, quantitative biology and finance).",
		args: "`query` (required, one query or up to 5); `num` (default 10); `tbs`; `safety_filter`.",
	},
	search_ssrn: {
		title: "Search SSRN",
		summary:
			"Search SSRN working papers (social science, economics, law, finance, management).",
		args: "`query` (required, one query or up to 5); `num` (default 10); `tbs`; `safety_filter`.",
	},
	search_jina_blog: {
		title: "Search Jina Blog",
		summary:
			"Search Jina AI's news and blog at jina.ai/news: product announcements, model releases, technical write-ups.",
		args: "`query` (required, one query or up to 5); `num` (default 30); `tbs`; `safety_filter`.",
	},
	search_images: {
		title: "Search Images",
		summary:
			"Search the web for images. Returns numbered results and their pictures on numbered sheets of 12 to 16, so all can be compared at a glance.",
		args: "`query` (required); `num` (default 10, max 50); `return_url` (default false); `tbs`; `location`; `gl`; `hl`; `safety_filter`.",
	},
	sort_by_relevance: {
		title: "Sort by Relevance",
		summary: "Rerank documents by relevance to a query, using Jina Reranker.",
		args: "`query` (required); `documents` (required, up to 1024); `top_n`.",
	},
	deduplicate_strings: {
		title: "Deduplicate Strings",
		summary:
			"Select the top-k semantically distinct strings from a list, dropping near-duplicates.",
		args: "`strings` (required, up to 1000); `k` (optional, picked automatically when omitted).",
	},
	decide: {
		title: "Answer Closed Questions",
		summary:
			"Answer closed questions about a state with jina-decision-v1, with a probability for every answer offered. A question is a choice, a yes/no, or a score on levels you define. Not for open-ended answers.",
		args: "`state` (required, text or JSON); `questions` (required list of `{id, type, instructions, criteria}`).",
	},
	security_check: {
		title: "Run Security Check",
		summary:
			"Run a named security-questions pack from jina-ai/security-questions with jina-decision-v1 and return thresholded labels with ATLAS and OWASP mappings.",
		args: "`state` (required); `pack` (required, e.g. direct-injection, tool-guardrails, command-safety); `question_ids`; `max_chars`.",
	},
	extract_pdf: {
		title: "Extract PDF",
		summary:
			"Extract figures, tables and equations from a PDF as images, by arXiv id or URL.",
		args: "`id` or `url` (required); `max_edge` (default 1024); `type` (figure, table, equation); `safety_filter`.",
	},
	deep_research: {
		title: "Deep Research",
		summary:
			"Run a multi-step research agent over the web and return one cited Markdown answer. Takes up to several minutes; use for multi-hop research questions.",
		args: "`query` (required). Opt-in: enable with include_tools=deep_research or include_tags=research.",
	},
};

function toolKeyRequirement(name: string, keyless: string[]): string {
	return keyless.includes(name) ? "optional" : "required";
}

function codeList(names: string[]): string {
	return names.map((name) => `\`${name}\``).join(", ");
}

function toolEntry(name: string, keyless: string[]): string {
	const doc = TOOL_DOCS[name];
	if (!doc) return `- \`${name}\`: undocumented`;
	return `- \`${name}\` (${doc.title}, API key ${toolKeyRequirement(name, keyless)}): ${doc.summary}`;
}

function buildToolReference(ctx: ResourceContext): string {
	const enabled = (name: string) =>
		ctx.enabledTools === null || ctx.enabledTools.has(name);
	const listed = ctx.allTools.filter((name) => enabled(name));
	const disabledOptIn = ctx.optInTools.filter((name) => !enabled(name));

	const lines: string[] = [
		"# Jina MCP tool reference",
		"",
		`Server: ${ctx.endpoint}`,
		"",
		"## Tools on this connection",
		"",
		...listed.map((name) => toolEntry(name, ctx.keylessTools)),
		"",
	];

	if (disabledOptIn.length > 0) {
		lines.push("## Opt-in tools not enabled on this connection", "");
		for (const name of disabledOptIn) {
			lines.push(toolEntry(name, ctx.keylessTools));
		}
		lines.push("");
		lines.push(
			"Enable them on the endpoint with `include_tools=deep_research` or `include_tags=research`.",
		);
		lines.push("");
	}

	lines.push(
		"## Per-tool documents",
		"",
		"Each tool is also a resource: read `jina://tools/{tool}` (for example `jina://tools/read_url`) for its arguments and key requirement.",
		"",
	);

	return lines.join("\n");
}

function buildServerGuide(ctx: ResourceContext): string {
	return [
		"# Jina MCP server guide",
		"",
		`Endpoint: ${ctx.endpoint} (Streamable HTTP). Aliases: /mcp, /sse.`,
		"",
		"## Authentication",
		"",
		`Optional Bearer API key in the Authorization header. A free 10M-token key needs no signup: ${FREE_API_KEY_URL}. ${FREE_API_KEY_HINT}`,
		"",
		`Keyless tools: ${codeList(ctx.keylessTools)}.`,
		`Keyed tools: ${codeList(ctx.keyedTools)}.`,
		"`read_url` works without a key at a lower rate limit and returns the full page instead of ranked passages.",
		"",
		"## Tool filtering query parameters",
		"",
		"- `include_tools`, `exclude_tools`: comma-separated tool names.",
		"- `include_tags`, `exclude_tags`: comma-separated tags (search, read, utility, rerank, decision, research).",
		"- Precedence: exclude_tools > exclude_tags > include_tools > include_tags.",
		"- `opt_in_tools`: deep_research, left out of the default list; enable with `include_tools=deep_research` or `include_tags=research`.",
		"",
		"## Behaviour parameters",
		"",
		"- `max_tokens`: cap read_url response tokens (0 disables truncation).",
		"- `safety_filter=on`: screen read, search and extract_pdf output for prompt injection with jina-decision-v1. Needs a Jina API key: without one the result comes back unscreened with a note. On `read_url` with a `question` it also makes svip verify the passages.",
		"- `verify=on`: verify passages of question reads with jina-decision-v1.",
		"",
		"## Limits",
		"",
		...Object.entries(describeLimits()).map(
			([name, limit]) => `- ${name}: ${limit}`,
		),
		"",
		"## Errors",
		"",
		"A failed tool call has `isError: true` and says why in plain text, including an unknown tool and invalid arguments. An unknown JSON-RPC method is a JSON-RPC error with a code and message.",
		"",
		"## Discovery",
		"",
		"- Server descriptor: GET https://mcp.jina.ai/v1 with Accept: application/json",
		"- Server card: https://mcp.jina.ai/.well-known/mcp/server-card.json",
		"- Tool reference: `jina://docs/tools`",
		"- Prompt library: prompts/list",
		"",
	].join("\n");
}

function buildApiKeyGuide(ctx: ResourceContext): string {
	return [
		"# Jina API key and rate limits",
		"",
		FREE_API_KEY_HINT,
		"",
		"Send it as `Authorization: Bearer <key>` on the MCP endpoint. Calls without a key still reach the keyless tools.",
		"",
		`Keyless tools: ${codeList(ctx.keylessTools)}.`,
		`Keyed tools: ${codeList(ctx.keyedTools)}.`,
		"`read_url` accepts a key optionally: with a `question` it needs one for passage ranking; without one it returns the full page.",
		"",
		"When a call fails, the tool result has `isError: true` and states the reason: a missing or rejected key, or a rate limit, with the wait the service asked for when it named one.",
		"",
		"Rate limits are published at https://jina.ai/api-dashboard/rate-limit.",
		"",
	].join("\n");
}

export function registerJinaResources(server: McpServer, ctx: ResourceContext) {
	server.registerResource(
		"server-guide",
		"jina://docs/server",
		{
			title: "Jina MCP server guide",
			description:
				"Endpoints, authentication, tool filtering, behaviour parameters, limits and error model of the Jina AI MCP server.",
			mimeType: "text/markdown",
		},
		async (uri) => ({
			contents: [
				{
					uri: uri.href,
					mimeType: "text/markdown",
					text: buildServerGuide(ctx),
				},
			],
		}),
	);

	server.registerResource(
		"tool-reference",
		"jina://docs/tools",
		{
			title: "Jina MCP tool reference",
			description:
				"Every tool available on this connection with its purpose and API key requirement, plus the opt-in tools.",
			mimeType: "text/markdown",
		},
		async (uri) => ({
			contents: [
				{
					uri: uri.href,
					mimeType: "text/markdown",
					text: buildToolReference(ctx),
				},
			],
		}),
	);

	server.registerResource(
		"api-key-guide",
		"jina://docs/api-key",
		{
			title: "Jina API key and rate limits",
			description:
				"How to get a free Jina API key, which tools work without one, and how rate limits and errors are reported.",
			mimeType: "text/markdown",
		},
		async (uri) => ({
			contents: [
				{
					uri: uri.href,
					mimeType: "text/markdown",
					text: buildApiKeyGuide(ctx),
				},
			],
		}),
	);

	server.registerResource(
		"tool-document",
		new ResourceTemplate("jina://tools/{tool}", { list: undefined }),
		{
			title: "Jina MCP tool document",
			description:
				"Documentation for one Jina MCP tool: purpose, arguments and API key requirement. Replace {tool} with a tool name such as read_url.",
			mimeType: "text/markdown",
		},
		async (uri, variables) => {
			const name = String(variables.tool);
			const doc = TOOL_DOCS[name];
			if (!doc || !ctx.allTools.includes(name)) {
				throw new McpError(
					ErrorCode.InvalidParams,
					`Tool ${name} not found. Known tools: ${ctx.allTools.join(", ")}`,
				);
			}
			const text = [
				`# ${name} - ${doc.title}`,
				"",
				`Server: ${ctx.endpoint}`,
				`API key: ${toolKeyRequirement(name, ctx.keylessTools)}`,
				"",
				doc.summary,
				"",
				"## Arguments",
				"",
				doc.args,
				"",
			].join("\n");
			return {
				contents: [{ uri: uri.href, mimeType: "text/markdown", text }],
			};
		},
	);
}
