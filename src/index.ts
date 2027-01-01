import { createMcpHandler } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerJinaTools } from "./tools/jina-tools.js";
import { registerJinaResources } from "./resources.js";
import { registerJinaPrompts } from "./prompts.js";
import { stringify as yamlStringify } from "yaml";
import packageJson from "../package.json";
import { describeLimits } from "./utils/limits.js";
import { DEFAULT_DEEPSEARCH_BASE_URL } from "./utils/deep-research.js";
import { FREE_API_KEY_HINT, FREE_API_KEY_URL } from "./utils/api-error-handler.js";
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";

// Read from package.json rather than repeated here. The copy that used to
// live in this file said 1.9.0 through the whole of 1.10.0, so the `/` page
// and the MCP handshake both reported a version that was not the one running.
const SERVER_VERSION: string = packageJson.version;
const SERVER_NAME: string = packageJson.name;

// Tool tags mapping for filtering
const TOOL_TAGS: Record<string, string[]> = {
	search: ["search_web", "search_arxiv", "search_ssrn", "search_images", "search_jina_blog"],
	read: ["read_url", "capture_screenshot_url"],
	utility: ["primer", "guess_datetime_url", "extract_pdf"],
	rerank: ["sort_by_relevance", "deduplicate_strings"],
	decision: ["decide", "security_check"],
	research: ["deep_research"],
};

// All available tools
const ALL_TOOLS = [
	"primer", "read_url", "capture_screenshot_url", "guess_datetime_url",
	"search_web", "search_arxiv", "search_ssrn", "search_images", "search_jina_blog",
	"sort_by_relevance", "deduplicate_strings", "decide", "security_check", "extract_pdf",
	"deep_research"
];
// deep_research runs a slow, expensive research agent, so it is left out of
// the default tool list and registered only when a request includes it
// explicitly via include_tools=deep_research or include_tags=research.
const OPT_IN_TOOLS = ["deep_research"];
const DEFAULT_TOOLS = ALL_TOOLS.filter((tool) => !OPT_IN_TOOLS.includes(tool));
const KEYLESS_TOOLS = ["primer", "read_url", "capture_screenshot_url", "guess_datetime_url", "search_jina_blog"];
const KEYED_TOOLS = ["search_web", "search_arxiv", "search_ssrn", "search_images", "sort_by_relevance", "deduplicate_strings", "decide", "security_check", "extract_pdf", "deep_research"];

const MCP_ENDPOINT = "https://mcp.jina.ai/v1";
const SERVER_CARD_URL = "https://mcp.jina.ai/.well-known/mcp/server-card.json";
const MCP_ROUTE_PATHS = new Set(["/v1", "/mcp", "/sse", "/sse/message"]);
const SERVER_CARD_PATHS = new Set([
	"/.well-known/mcp/server-card.json",
	"/.well-known/mcp.json",
	"/v1/.well-known/mcp/server-card.json",
	"/mcp/.well-known/mcp/server-card.json",
	"/v1/server-card",
	"/mcp/server-card",
]);
const PROTECTED_RESOURCE_PATHS = new Set([
	"/.well-known/oauth-protected-resource",
	"/.well-known/oauth-protected-resource/v1",
	"/.well-known/oauth-protected-resource/mcp",
	"/.well-known/oauth-protected-resource/sse",
	"/v1/.well-known/oauth-protected-resource",
	"/mcp/.well-known/oauth-protected-resource",
	"/sse/.well-known/oauth-protected-resource",
	"/v1.well-known/oauth-protected-resource",
	"/mcp.well-known/oauth-protected-resource",
	"/sse.well-known/oauth-protected-resource",
]);

const CORS_HEADERS: Record<string, string> = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
	"Access-Control-Allow-Headers": "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version",
	"Access-Control-Expose-Headers": "mcp-session-id",
	"Access-Control-Max-Age": "86400",
};

function normalizePath(pathname: string): string {
	return pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
}

function jsonResponse(body: unknown, status: number, method: string): Response {
	return new Response(method === "HEAD" ? null : JSON.stringify(body, null, 2), {
		status,
		headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
	});
}

function yamlResponse(body: unknown, status: number, method: string): Response {
	return new Response(method === "HEAD" ? null : yamlStringify(body), {
		status,
		headers: { ...CORS_HEADERS, "Content-Type": "text/yaml" },
	});
}

// Unknown future protocol dates (e.g. a client built against a later MCP
// revision) are treated as the latest version this server implements. Without
// this, the transport rejects them with HTTP 400 before the server sees the
// request. Supported versions and malformed values pass through unchanged.
function normalizeProtocolVersionHeader(headers: Headers): void {
	const version = headers.get("MCP-Protocol-Version");
	if (!version || SUPPORTED_PROTOCOL_VERSIONS.includes(version)) return;
	if (/^\d{4}-\d{2}-\d{2}$/.test(version) && version > LATEST_PROTOCOL_VERSION) {
		headers.set("MCP-Protocol-Version", LATEST_PROTOCOL_VERSION);
	}
}

function buildServerDescriptor() {
	return {
		name: "Jina AI Official MCP Server",
		version: SERVER_VERSION,
		package_name: SERVER_NAME,
		description: "Official Model Context Protocol server for Jina AI APIs",
		transport: "streamable-http",
		endpoint: MCP_ENDPOINT,
		method: "POST",
		accept: "application/json, text/event-stream",
		protocol_version: LATEST_PROTOCOL_VERSION,
		supported_protocol_versions: SUPPORTED_PROTOCOL_VERSIONS,
		tools_count: ALL_TOOLS.length,
		tools: ALL_TOOLS,
		opt_in_tools: OPT_IN_TOOLS,
		default_tools_count: DEFAULT_TOOLS.length,
		server_card: SERVER_CARD_URL,
		documentation: "https://github.com/jina-ai/MCP",
		source_code: "https://github.com/jina-ai/MCP",
		api_key: {
			required: false,
			free_key: FREE_API_KEY_URL,
			note: FREE_API_KEY_HINT,
			keyless_tools: KEYLESS_TOOLS,
			keyed_tools: KEYED_TOOLS,
		},
		message: "POST JSON-RPC requests to https://mcp.jina.ai/v1 with Accept: application/json, text/event-stream. GET with Accept: text/event-stream opens the MCP SSE stream.",
	};
}

function buildServerCard() {
	return {
		$schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
		name: "ai.jina/mcp",
		title: "Jina AI Official MCP Server",
		version: SERVER_VERSION,
		description: "Web search, URL reading, paper search, and Jina rerank and decision models.",
		websiteUrl: "https://jina.ai",
		repository: { url: "https://github.com/jina-ai/MCP", source: "github" },
		remotes: [
			{
				type: "streamable-http",
				url: MCP_ENDPOINT,
				headers: [
					{
						name: "Authorization",
						description: `Optional Bearer API key. ${FREE_API_KEY_HINT}`,
						isRequired: false,
						isSecret: true,
						value: "Bearer {token}",
						variables: {
							token: {
								description: "Jina API key (free 10M tokens, no signup).",
								isRequired: false,
								isSecret: true,
							},
						},
					},
				],
				supportedProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
			},
		],
		endpoints: {
			v1: MCP_ENDPOINT,
			mcp: "https://mcp.jina.ai/mcp",
			sse: "https://mcp.jina.ai/sse",
		},
		tools: ALL_TOOLS,
		tool_count: ALL_TOOLS.length,
		opt_in_tools: OPT_IN_TOOLS,
		tags: TOOL_TAGS,
		authentication: {
			type: "bearer",
			required: false,
			header: "Authorization",
			scheme: "Bearer",
			free_key: FREE_API_KEY_URL,
			note: FREE_API_KEY_HINT,
			keyless_tools: KEYLESS_TOOLS,
			keyed_tools: KEYED_TOOLS,
			optional_key_tools: ["read_url"],
		},
		parameters: {
			include_tools: "Comma-separated tool names to include (deep_research is opt-in: include_tools=deep_research or include_tags=research)",
			exclude_tools: "Comma-separated tool names to exclude",
			include_tags: "Comma-separated tool tags to include",
			exclude_tags: "Comma-separated tool tags to exclude",
			max_tokens: "Cap read_url response tokens (0 disables truncation)",
			safety_filter: "on screens read, search and extract_pdf output for prompt injection",
			verify: "on verifies passages of question reads with jina-decision-v1",
		},
		server_card: SERVER_CARD_URL,
		documentation: "https://github.com/jina-ai/MCP",
		protocol_version: LATEST_PROTOCOL_VERSION,
	};
}

function buildProtectedResourceMetadata() {
	return {
		resource: MCP_ENDPOINT,
		authorization_servers: [],
		bearer_methods_supported: ["header"],
		resource_name: "Jina AI Official MCP Server",
		resource_documentation: "https://github.com/jina-ai/MCP",
	};
}
// Parse tool filter from query parameters
function parseToolFilter(url: URL): Set<string> | null {
	const includeTools = url.searchParams.get("include_tools");
	const excludeTools = url.searchParams.get("exclude_tools");
	const includeTags = url.searchParams.get("include_tags");
	const excludeTags = url.searchParams.get("exclude_tags");

	// With no include parameter, start from the default tools (deep_research is opt-in).
	if (!includeTools && !excludeTools && !includeTags && !excludeTags) {
		return new Set<string>(DEFAULT_TOOLS);
	}

	// Start with the default tools, unless include_tags or include_tools is specified (then start empty)
	let enabledTools = (includeTags || includeTools)
		? new Set<string>()
		: new Set<string>(DEFAULT_TOOLS);

	// Apply include_tags first (lowest priority) - add tagged tools
	if (includeTags) {
		const tags = includeTags.split(",").map(t => t.trim().toLowerCase());
		for (const tag of tags) {
			if (TOOL_TAGS[tag]) {
				for (const tool of TOOL_TAGS[tag]) {
					enabledTools.add(tool);
				}
			}
		}
	}

	// Apply include_tools - add specific tools
	if (includeTools) {
		const tools = includeTools.split(",").map(t => t.trim());
		for (const tool of tools) {
			if (ALL_TOOLS.includes(tool)) {
				enabledTools.add(tool);
			}
		}
	}

	// Apply exclude_tags - remove tagged tools
	if (excludeTags) {
		const tags = excludeTags.split(",").map(t => t.trim().toLowerCase());
		for (const tag of tags) {
			if (TOOL_TAGS[tag]) {
				for (const tool of TOOL_TAGS[tag]) {
					enabledTools.delete(tool);
				}
			}
		}
	}

	// Apply exclude_tools last (highest priority) - remove specific tools
	if (excludeTools) {
		const tools = excludeTools.split(",").map(t => t.trim());
		for (const tool of tools) {
			enabledTools.delete(tool);
		}
	}

	return enabledTools;
}


// Server instructions for MCP tool discovery (SEO for LLM tool search).
// Kept to what actually routes a request: which tool, and the distinctions
// between near-identical ones. The phrase lists this replaced restated the tool
// names in a dozen ways each and were paid for on every request.
const SERVER_INSTRUCTIONS = `Web access and decision guardrails: search the live web, read URLs, search academic papers, and run Jina embedding, reranker and decision models.

Use search and read tools for anything online - current events, a URL the user pasted, a claim needing a source. Use decide and security_check for both online content and local agent actions (proposed shell commands, tool calls, untrusted text or skills) before acting. Not for reading local files, executing code, or querying databases.

Picking a tool:
- search_web returns titles, URLs and engine snippets. For page-level passages, pass \`question\` to read_url on the results you chose. A snippet is not a source for exact values: verify version numbers, commands and error strings against the page.
- read_url fetches one page as markdown. Pass \`question\` to get only the answering passages instead of the whole body; omit \`question\` for tables, code blocks, or exact lists, since passage ranking drops them. Pass \`verify: true\` to check that a passage actually answers, and \`ocr: true\` for scanned pages, formulas, or image-backed tables.
- \`search_web\`, \`search_arxiv\`, \`search_ssrn\` and \`read_url\` accept an array on \`query\`/\`url\`; pass an array to run them concurrently instead of repeating single calls.
- search_arxiv for preprints, search_ssrn for social science and finance, search_jina_blog for Jina's own models and releases.
- search_images returns its results numbered and their pictures on numbered sheets, so they are compared in one look. To see one whole, pass its \`image\` address to capture_screenshot_url.
- For charts, plots, or rendered visuals, do not guess values from text alone: inspect them with capture_screenshot_url or extract_pdf, and check extracted claims or intent (such as active vs negated or historical recap) with decide before acting.
- decide answers closed questions about a state with a probability for every answer you offer: pick one of your options, yes or no, or a score on your scale. Use it to classify, route, grade, verify intent or source support, and gate untrusted text or proposed actions before acting. Add an escape option such as \`other\` or \`not_stated\` and fail closed when confidence is low. It does not write or explain.
- security_check runs a named pack of closed security questions from the jina-ai/security-questions catalog and returns thresholded labels with ATLAS and OWASP mappings. Use \`command-safety\` before risky shell commands and \`tool-guardrails\` before risky tool calls (pass structured JSON state); use decide for custom checks.
- primer supplies the current time and user location; call it before answering anything time- or location-dependent.`;

const DEEP_RESEARCH_INSTRUCTION = "- deep_research runs a multi-step research agent over the web and returns one cited Markdown answer. It takes up to several minutes and costs more than search_web plus read_url, so use it for multi-hop research questions, not simple lookups.";

function buildServerInstructions(enabledTools: Set<string> | null): string {
	const deepResearchEnabled = enabledTools === null || enabledTools.has("deep_research");
	return deepResearchEnabled ? `${SERVER_INSTRUCTIONS}\n${DEEP_RESEARCH_INSTRUCTION}` : SERVER_INSTRUCTIONS;
}

// Create the MCP server instance with request-scoped props
// Note: We create a fresh server per request to avoid race conditions with concurrent requests
// The props are captured in the closure at creation time, ensuring each request has its own context
function createServer(enabledTools: Set<string> | null, props: Record<string, unknown>) {
	const server = new McpServer(
		{
			name: "Jina AI Official MCP Server",
			version: SERVER_VERSION,
		},
		{
			instructions: buildServerInstructions(enabledTools),
		}
	);

	// Register all Jina AI tools with props captured in closure (request-scoped)
	registerJinaTools(server, () => props, enabledTools);

	// Resources and prompts describe the same connection: the docs list the
	// tools enabled by the request's query parameters.
	registerJinaResources(server, {
		endpoint: MCP_ENDPOINT,
		allTools: ALL_TOOLS,
		keylessTools: KEYLESS_TOOLS,
		keyedTools: KEYED_TOOLS,
		optInTools: OPT_IN_TOOLS,
		enabledTools,
	});
	registerJinaPrompts(server);

	return server;
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext) {
		const url = new URL(request.url);
		const cf = request.cf;

		// Parse tool filter from query parameters
		const enabledTools = parseToolFilter(url);

		// Build props for this request
		const props: Record<string, unknown> = { enabledTools };

		// Extract bearer token from Authorization header
		const authHeader = request.headers.get("Authorization");
		if (authHeader?.startsWith("Bearer ")) {
			props.bearerToken = authHeader.substring(7);
		}

		// No shared fallback key: a caller without a key gets the tools that work
		// anonymously (read_url via r.jina.ai) and a "set your API key" message
		// from the rest, rather than everyone spending one deployment key.

		// Add Ghost API key for Jina blog search
		props.ghostApiKey = env.VITE_GHOST_API_KEY;

		// API base URL for embedding/reranker endpoints (bypasses Cloudflare proxy issues)
		props.apiBaseUrl = env.API_BASE_URL || 'https://api.jina.ai';

		// Endpoint for deep_research (dipsearch, OpenAI-compatible).
		props.deepsearchBaseUrl = env.DEEPSEARCH_BASE_URL || DEFAULT_DEEPSEARCH_BASE_URL;

		// Abort upstream calls when the client disconnects.
		props.requestSignal = request.signal;

		// Client identity for the response-size guardrail. This server is stateless -
		// createMcpHandler gets no `storage`, so WorkerTransport never replays the
		// `initialize` params into the per-request server and
		// server.getClientVersion() is undefined during `tools/call`. Pass the
		// transport User-Agent as a fallback hint, and let any client state its own
		// budget explicitly with ?max_tokens= (0 disables truncation).
		props.clientHint = request.headers.get("User-Agent") || undefined;

		// ?safety_filter=on screens what the read and search tools return for
		// prompt injection (utils/safety.ts), on every call of the connection.
		// A single call asks with its `safety_filter` argument instead.
		const isOn = (name: string) => ["on", "true", "1"].includes((url.searchParams.get(name) || "").toLowerCase());
		props.safetyFilter = isOn("safety_filter");

		// ?verify=on has every question read checked by jina-decision-v1 after
		// the rerank (utils/read.ts); a single call asks with `verify`. Off by
		// default, like the safety filter: neither changes what a caller gets
		// until the caller asks.
		props.verify = isOn("verify");

		const maxTokensParam = url.searchParams.get("max_tokens");
		if (maxTokensParam !== null) {
			const parsed = Number.parseInt(maxTokensParam, 10);
			if (Number.isFinite(parsed) && parsed >= 0) {
				props.maxResponseTokens = parsed;
			}
		}

		// Extract context information for the primer tool
		const context: any = {};

		// Add timestamp info
		context.timestamp = {
			utc: new Date().toISOString(),
		};
		if (cf?.timezone) {
			context.timestamp.userTimezone = cf.timezone;
			context.timestamp.userLocalTime = new Date().toLocaleString('en-US', { timeZone: cf.timezone as string });
		}

		// Add client info (only if values exist)
		const client: any = {};
		const clientIp = request.headers.get('CF-Connecting-IP');
		const userAgent = request.headers.get('User-Agent');
		const acceptLanguage = request.headers.get('Accept-Language');

		if (clientIp) client.ip = clientIp;

		// r.jina.ai rate-limits anonymous reads per X-Forwarded-For. Without it,
		// every keyless caller would share the Worker's egress IP and one budget.
		props.clientIp = clientIp || undefined;
		if (userAgent) client.userAgent = userAgent;
		if (acceptLanguage) client.acceptLanguage = acceptLanguage;
		if (Object.keys(client).length > 0) context.client = client;

		// Add location info (only if values exist)
		const location: any = {};
		if (cf?.country) location.country = cf.country;
		if (cf?.city) location.city = cf.city;
		if (cf?.region) location.region = cf.region;
		if (cf?.regionCode) location.regionCode = cf.regionCode;
		if (cf?.continent) location.continent = cf.continent;
		if (cf?.postalCode) location.postalCode = cf.postalCode;
		if (cf?.metroCode) location.metroCode = cf.metroCode;
		if (cf?.timezone) location.timezone = cf.timezone;
		if (cf?.latitude && cf?.longitude) {
			location.coordinates = {
				lat: cf.latitude,
				lon: cf.longitude
			};
		}
		if (cf?.isEUCountry === "1") location.isEU = true;
		if (Object.keys(location).length > 0) context.location = location;

		// Add network info (only if values exist)
		const network: any = {};
		if (cf?.asn) network.asn = cf.asn;
		if (cf?.asOrganization) network.organization = cf.asOrganization;
		if (cf?.colo) network.datacenter = cf.colo;
		if (cf?.httpProtocol) network.protocol = cf.httpProtocol;
		if (cf?.tlsVersion) network.tlsVersion = cf.tlsVersion;
		if (Object.keys(network).length > 0) context.network = network;

		// Add context to props
		props.context = context;

		const method = request.method;
		const pathname = normalizePath(url.pathname);

		// CORS preflight, answered before any server is built.
		if (method === "OPTIONS") {
			return new Response(null, { status: 200, headers: CORS_HEADERS });
		}

		// Handle MCP endpoints using createMcpHandler (stateless, no Durable Objects).
		// /v1 is primary; /mcp, /sse and /sse/message are aliases. POST / with a
		// JSON body is also treated as a JSON-RPC request to /v1.
		const isJsonPost = method === "POST" && (request.headers.get("Content-Type") || "").toLowerCase().includes("application/json");
		if (MCP_ROUTE_PATHS.has(pathname) || (pathname === "/" && isJsonPost)) {
			// HEAD on an MCP route reports the endpoint exists without opening a
			// session or building the tool server.
			if (method === "HEAD") {
				return new Response(null, {
					status: 200,
					headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
				});
			}

			const accept = (request.headers.get("Accept") || "").toLowerCase();
			// GET without text/event-stream is a health or discovery probe, not an
			// SSE stream request. Answer it with the server descriptor.
			if (method === "GET" && !accept.includes("text/event-stream")) {
				return jsonResponse(buildServerDescriptor(), 200, method);
			}

			const headers = new Headers(request.headers);
			// The SDK requires both media types on POST. Clients that omit Accept,
			// send */*, or send only application/json still get a normal response.
			if (method === "POST" && (!accept.includes("application/json") || !accept.includes("text/event-stream"))) {
				headers.set("Accept", "application/json, text/event-stream");
			}
			normalizeProtocolVersionHeader(headers);

			const handlerUrl = new URL(url.toString());
			handlerUrl.pathname = "/v1";
			const init: RequestInit & { duplex?: "half" } = {
				method,
				headers,
				redirect: request.redirect,
				signal: request.signal,
			};
			if (method !== "GET" && method !== "HEAD") {
				init.body = request.body;
				if (request.body !== null) init.duplex = "half";
			}
			const handlerRequest = new Request(handlerUrl.toString(), init);

			// Create server with request-scoped props (fresh per request to avoid race
			// conditions). Built here rather than for every path: `/` and unknown
			// paths used to register all tools only to discard them.
			const server = createServer(enabledTools, props);
			const handler = createMcpHandler(server, {
				route: "/v1",
				corsOptions: {
					origin: "*",
					methods: "GET, POST, DELETE, OPTIONS",
					headers: "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version",
					exposeHeaders: "mcp-session-id",
				}
			});

			return handler(handlerRequest, env, ctx);
		}

		// Discovery documents
		if (SERVER_CARD_PATHS.has(pathname)) {
			return jsonResponse(buildServerCard(), 200, method);
		}
		if (PROTECTED_RESOURCE_PATHS.has(pathname)) {
			// Jina MCP uses API keys, not OAuth. Naming no authorization server
			// tells clients (including Codex's rmcp discovery) that OAuth is not
			// supported. OAuth/OIDC metadata endpoints stay 404 below so clients
			// do not attempt dynamic client registration.
			return jsonResponse(buildProtectedResourceMetadata(), 200, method);
		}
		if (
			pathname.startsWith("/.well-known/oauth-authorization-server") ||
			pathname.endsWith("/.well-known/oauth-authorization-server") ||
			pathname.startsWith("/.well-known/openid-configuration") ||
			pathname.endsWith("/.well-known/openid-configuration")
		) {
			return jsonResponse({
				error: "not_found",
				message: `OAuth 2.1 is not supported on this server. Use a Jina API key in the Authorization header. ${FREE_API_KEY_HINT}`,
			}, 404, method);
		}

		// Handle root path with helpful information
		if (pathname === "/") {
			const info = {
				name: "Jina AI Official MCP Server",
				source_code: "https://github.com/jina-ai/MCP",
				description: "Official Model Context Protocol server for Jina AI APIs",
				version: SERVER_VERSION,
				package_name: SERVER_NAME,
				usage: `
Claude Code:
claude mcp add -s user --transport http jina https://mcp.jina.ai/v1 \\
  --header "Authorization: Bearer \${JINA_API_KEY}"

OpenAI Codex:
codex mcp add jina --url https://mcp.jina.ai/v1 --bearer-token-env-var JINA_API_KEY

JSON:
{
	"mcpServers": {
	"jina-mcp-server": {
		"url": "https://mcp.jina.ai/v1",
		"headers": {
		"Authorization": "Bearer \${JINA_API_KEY}" // optional
		}
	}
	}
}
`,
				get_api_key: FREE_API_KEY_URL,
				api_key_note: FREE_API_KEY_HINT,
				endpoints: {
					v1: "/v1 - Primary endpoint",
					mcp: "/mcp - Alias for /v1",
					sse: "/sse - Alias for /v1 (backward compatibility)",
					server_card: "/.well-known/mcp/server-card.json - MCP server card"
				},
				tools_count: ALL_TOOLS.length,
				tool_filtering: {
					description: "Reduce token usage by filtering tools via query parameters",
					parameters: {
						exclude_tools: "Comma-separated tool names to exclude (e.g., search_web,search_arxiv)",
						include_tools: "Comma-separated tool names to include",
						exclude_tags: "Comma-separated tags to exclude (e.g., search,read)",
						include_tags: "Comma-separated tags to include",
						max_tokens: "Cap the size of read_url responses in tokens (0 disables truncation)"
					},
					safety_filter: {
						description: "Screen the text that read_url, the search tools and extract_pdf return for prompt injection with jina-decision-v1, and say so ahead of any text that tries to instruct the model. Nothing is removed.",
						argument: "safety_filter: true on a read_url, search or extract_pdf call screens that call (default false).",
						parameter: "safety_filter=on screens every call of the connection, whatever the argument says (default off). Needs a key and costs one decision call per 16 KB returned.",
						question_reads: "A read_url with a question has its passages screened in the verifier call; the title and url beside them are screened by safety_filter.",
						example: "/v1?safety_filter=on"
					},
					verify: {
						description: "Have jina-decision-v1 check the passages of a read_url with a question: the one that answers comes first, a page that does not answer is said to (answered: false), and text that tries to instruct the model gets a warning.",
						argument: "verify: true on a read_url call with a question checks that call (default false).",
						parameter: "verify=on checks every read_url call with a question (default off). One decision call of about 1,000 tokens per page read with a question.",
						example: "/v1?verify=on"
					},
					tags: TOOL_TAGS,
					examples: [
						"/v1?exclude_tags=search - Exclude all search tools",
						"/v1?include_tags=search,read - Only include search and read tools",
						"/v1?exclude_tools=search_ssrn,search_images - Exclude specific tools"
					],
					opt_in_tools: OPT_IN_TOOLS,
					opt_in_note: "deep_research is left out of the default tool list; enable it with include_tools=deep_research or include_tags=research",
					precedence: "exclude_tools > exclude_tags > include_tools > include_tags"
				},
				api_key: {
					not_needed: "primer, read_url, capture_screenshot_url, guess_datetime_url, search_jina_blog",
					needed: "search_web, search_arxiv, search_ssrn, search_images, sort_by_relevance, deduplicate_strings, decide, security_check, extract_pdf, deep_research, and read_url with a question (without a key it returns the full page)"
				},
				// Printed from the constants the tools use, so this cannot go stale.
				time_limits: describeLimits(),
				errors: {
					reporting: "A failed call has isError: true and says why in plain text. A call with several queries or URLs is an error only if all of them failed; otherwise each failure is reported next to the results that did come back.",
					key_rejected: "The message carries the reason the API gave, e.g. an unknown key or a key that billing refused.",
					busy: "When a service is rate limited or out of capacity the message says so, says whether it is about your key, and gives the wait the service asked for if it named one.",
					read_url_fallback: "With a question, read_url returns passages (snippet_source: content). If none could be ranked it returns the whole page instead, marked snippet_source: full_content with a note."
				},
				tools: [
					"primer - Current time, user timezone, location and client context",
					"read_url - Read a web page or PDF as markdown; pass question for passages instead of the full body",
					"capture_screenshot_url - Capture a screenshot of a web page; an image URL is returned as the image",
					"guess_datetime_url - Guess a page publish or last-update datetime with a confidence score",
					"search_web - Search the web; returns titles, URLs and engine snippets; query accepts an array",
					"search_arxiv - Search arXiv preprints; query accepts an array",
					"search_ssrn - Search SSRN working papers; query accepts an array",
					"search_images - Search the web for images; returns numbered results and their pictures on numbered sheets",
					"search_jina_blog - Search Jina AI news at jina.ai/news",
					"sort_by_relevance - Rerank documents by relevance to a query",
					"deduplicate_strings - Select top-k semantically distinct strings",
					"decide - Answer closed questions about a state (a choice, a yes/no, a score) with a probability for every answer, using jina-decision-v1",
					"security_check - Run a named pack from jina-ai/security-questions against a state and return thresholded labels with ATLAS and OWASP mappings",
					"extract_pdf - Extract figures, tables and equations from a PDF",
					"deep_research - Run a multi-step research agent over the web and return one cited Markdown answer; takes up to several minutes (opt-in: enable with include_tools=deep_research or include_tags=research)"
				]
			};

			return yamlResponse(info, 200, method);
		}

		// Return helpful 404 for unknown paths
		return yamlResponse({
			error: "Endpoint not found",
			message: `Path '${url.pathname}' is not available`,
			available_endpoints: ["/", "/v1", "/mcp", "/sse", "/.well-known/mcp/server-card.json"],
			suggestion: "Use /v1 for MCP client connections"
		}, 404, method);
	},
};
