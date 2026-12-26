import { z } from "zod";
import { stringify as yamlStringify } from "yaml";

import { handleApiError, checkBearerToken } from "../utils/api-error-handler.js";
import { downloadImages, isPictureUrl, pictureItself } from "../utils/image-downloader.js";
import { decide, listedQuestions, namedOptions, type DecideArgs } from "../utils/decision.js";
import { SECURITY_PACKS, securityCheck, type SecurityPack } from "../utils/security-check.js";
import { searchImages, type SearchImageArgs } from "../utils/image-search.js";
import { lazyGreedySelection, lazyGreedySelectionWithSaturation } from "../utils/submodular-optimization.js";
import { applyTokenGuardrail } from "../utils/token-guardrail.js";
import { applySafetyFilter, ownFields } from "../utils/safety.js";
import { DEEP_RESEARCH_TRUNCATION_HINT, runDeepResearch } from "../utils/deep-research.js";
import {
	DEEP_RESEARCH_HEARTBEAT_MS,
	EMBEDDINGS_TIMEOUT_MS,
	EXTRACT_PDF_TIMEOUT_MS,
	MAX_BATCH_SIZE,
	PARALLEL_SEARCH_TIMEOUT_MS,
	PLAIN_READ_TIMEOUT_MS,
	QUESTION_READ_TIMEOUT_MS,
	RERANK_TIMEOUT_MS,
	SCREENSHOT_DOWNLOAD_TIMEOUT_MS,
	SCREENSHOT_TIMEOUT_MS,
} from "../utils/limits.js";
import {
	executeParallelSearches,
	executeWebSearch,
	executeArxivSearch,
	executeSsrnSearch,
	executeJinaBlogSearch,
	type SearchWebArgs,
	type SearchArxivArgs,
	type SearchSsrnArgs,
	type SearchJinaBlogArgs,
	type SearchResultOrError,
	formatSingleSearchResultToContentItems,
	formatParallelSearchResultsToContentItems
} from "../utils/search.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";


/**
 * Guess the media type of a raw base64 image from its leading bytes.
 *
 * Caller-supplied base64 is passed through untouched, so labelling it
 * "image/jpeg" (as this used to) mislabels every PNG/GIF/WebP the caller sends.
 */
function sniffBase64ImageMimeType(base64: string): string {
	const head = base64.slice(0, 16);
	if (head.startsWith('iVBORw0KGgo')) return 'image/png';
	if (head.startsWith('R0lGOD')) return 'image/gif';
	if (head.startsWith('UklGR')) return 'image/webp';
	if (head.startsWith('PHN2Zy') || head.startsWith('PD94bW')) return 'image/svg+xml';
	return 'image/jpeg';
}


/**
 * Decode one base64 embedding (little-endian float32, as the API sends it).
 *
 * Requested instead of JSON floats: for 1000 strings the response drops from
 * 11.7MB to 5.5MB and from ~5.8s to ~1.05s (3 runs each).
 */
function decodeBase64Embedding(encoded: string): Float32Array {
	const bytes = Buffer.from(encoded, 'base64');
	// Copied out because Buffer.from may return a view at an offset that is not
	// a multiple of 4, which a Float32Array cannot sit on.
	return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

export function registerJinaTools(server: McpServer, getProps: () => any, enabledTools: Set<string> | null = null) {
	// Helper to get client name for guardrail check
	// getClientVersion() only has a value on the server instance that handled
	// `initialize`; this deployment builds a fresh server per request, so it is
	// undefined at tool-call time. props.clientHint (the transport User-Agent,
	// set in index.ts) is the fallback that keeps the guardrail reachable.
	const getClientName = () => server.server.getClientVersion()?.name ?? (getProps().clientHint as string | undefined);
	// Helper function to create error responses
	const createErrorResponse = (message: string) => ({
		content: [{ type: "text" as const, text: message }],
		isError: true,
	});
	// Helper to check if a tool is enabled
	const isToolEnabled = (toolName: string) => enabledTools === null || enabledTools.has(toolName);
	// Every tool on this server only reads or computes; none mutates external state.
	// Both top-level title (MCP 2025-06-18+) and annotations.title (MCP 2025-03-26)
	// are populated from one source string.
	const closedObject = <Shape extends Record<string, z.ZodType>>(shape: Shape) => z.object(shape).meta({ additionalProperties: false });
	function readOnlyTool(
		title: string,
		openWorldHint: boolean,
		description: string,
		inputSchema: Record<string, never>,
	): {
		title: string;
		description: string;
		inputSchema: Record<string, never>;
		annotations: ToolAnnotations;
	};
	function readOnlyTool<InputArgs extends Record<string, z.ZodType>>(
		title: string,
		openWorldHint: boolean,
		description: string,
		inputSchema: InputArgs,
	): {
		title: string;
		description: string;
		inputSchema: z.ZodObject<InputArgs>;
		annotations: ToolAnnotations;
	};
	function readOnlyTool(
		title: string,
		openWorldHint: boolean,
		description: string,
		inputSchema: Record<string, z.ZodType>,
	): {
		title: string;
		description: string;
		inputSchema: any;
		annotations: ToolAnnotations;
	} {
		return {
			title,
			description,
			inputSchema: Object.keys(inputSchema).length === 0 ? inputSchema : closedObject(inputSchema),
			annotations: {
				title,
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint,
			},
		};
	}
	// The two checks by jina-decision-v1 are off until asked for. A call asks with
	// the argument; ?safety_filter=on or ?verify=on in the endpoint URL asks for
	// every call of the connection, whatever the argument says. Worded once, so
	// the tools that take the argument describe it the same way.
	//
	// An argument a model can set is a cost a model can run up, and its
	// description is paid for in every tool list, so the wording was tried on
	// 22 tasks with Claude Haiku and Sonnet (whole sessions in Claude Code) and
	// gemma-4-12b and qwen3.6-35b (first call). On 12 tasks that ask for nothing
	// of the kind, no model set `safety_filter`, and one set `verify`: Haiku,
	// asked whether a page mentions a thing. Asked to screen, they set
	// `safety_filter` on 18 of 20 tasks and `verify` on 4 of 4; the two misses
	// are one task, where Haiku put the result to `decide` instead. Given a link
	// from a stranger and no request, Haiku and Sonnet set the filter on 1 of 4
	// each, the local models on none. Every boolean was written as one. A wording
	// 2.4 times as long, which named the model and described the warning, gave
	// 19 of 20, so the short one is used: seven arguments add 967 bytes to the
	// tool list, where the long one added 1,672.
	const SAFETY_FILTER_ARG = z.boolean().optional().describe("Screen the returned text for prompt injection. Costs extra tokens. Default false.");
	const VERIFY_ARG = z.boolean().optional().describe("Check that a passage answers `question`; if none does, the result says `answered: false`. Costs extra tokens. Default false.");

	// The fields of a read result written by the caller (`question`) or by this server.
	const READ_OWN_FIELDS = ['question', 'note', 'warning'];

	// The last step of every tool that returns web text: when the call or the
	// endpoint URL asked for it, what is about to be sent is screened for prompt
	// injection (utils/safety.ts). `screened[i]` marks a content item svip has
	// already judged; `own` are the caller's and this server's words in the
	// result, which are not web text.
	const screen = <T extends { content: Array<{ type: string; text?: string }>; isError?: boolean }>(response: T, asked: boolean | undefined, screened?: boolean[], own?: string[]) => {
		const props = getProps();
		return applySafetyFilter(response, {
			enabled: Boolean(asked || props.safetyFilter),
			bearerToken: props.bearerToken,
			apiBaseUrl: props.apiBaseUrl,
			screened,
			own,
		}) as Promise<T>;
	};

	// The text search tools share one shape: a query or an array of up to 5, run
	// concurrently after removing duplicates. Failures carry isError so a client
	// can tell them from results; they used to come back as ordinary text. A batch
	// is an error only when every query in it failed.
	const runSearchTool = async <T extends { query: string }>(
		query: string | string[],
		toArgs: (query: string) => T,
		search: (args: T) => Promise<SearchResultOrError>,
		safetyFilter?: boolean
	) => {
		if (typeof query === 'string' || query.length === 1) {
			const result = await search(toArgs(typeof query === 'string' ? query : query[0]));
			return 'error' in result
				? createErrorResponse(`Error: ${result.error}`)
				: screen({ content: formatSingleSearchResultToContentItems(result) }, safetyFilter);
		}

		const results = await executeParallelSearches([...new Set(query)].map(toArgs), search, { timeout: PARALLEL_SEARCH_TIMEOUT_MS });
		const content = formatParallelSearchResultsToContentItems(results);
		// A query that failed is this server's own sentence, not web text.
		return results.every((result) => 'error' in result)
			? { content, isError: true }
			: screen({ content }, safetyFilter, results.map((result) => 'error' in result), results.flatMap((result) => ('error' in result ? [] : ownFields({ query: result.query }, ['query']))));
	};


	// Primer tool - provides current world knowledge for LLMs
	if (isToolEnabled("primer")) {
		server.registerTool(
			"primer",
			readOnlyTool("Get Session Context", false, "Current time, user location and network environment for the session. Use before answering anything time- or location-dependent.", {
			}),
			async () => {
				try {
					const props = getProps();
					const context = props.context;

					if (!context) {
						throw new Error("No context information available");
					}

					return {
						content: [{ type: "text" as const, text: yamlStringify(context) }],
					};
				} catch (error) {
					return createErrorResponse(`Error: ${error instanceof Error ? error.message : String(error)}`);
				}
			},
		);
	}

	// Guess datetime from URL tool - analyzes web pages for datetime information
	if (isToolEnabled("guess_datetime_url")) {
		server.registerTool(
			"guess_datetime_url",
			readOnlyTool("Guess Page Datetime", true, "Guess when a page was published or last updated, with a confidence score. Checks HTTP headers, metadata, Schema.org, visible dates, feeds and sitemaps.", {
				url: z.url()
			}),
			async ({ url }: { url: string }) => {
				try {
					// Import the utility function
					const { guessDatetimeFromUrl } = await import("../utils/guess-datetime.js");

					// Analyze the URL for datetime information
					const result = await guessDatetimeFromUrl(url);

					return {
						content: [{ type: "text" as const, text: yamlStringify(result) }],
					};
				} catch (error) {
					return createErrorResponse(`Error: ${error instanceof Error ? error.message : String(error)}`);
				}
			},
		);
	}

	// Screenshot tool - captures web page screenshots
	if (isToolEnabled("capture_screenshot_url")) {
		server.registerTool(
			"capture_screenshot_url",
			readOnlyTool("Capture Page Screenshot", true, "Screenshot a page as base64 JPEG. Use for charts, layouts, or visuals that must be seen rather than read. An image URL is returned as the image itself.", {
				url: z.url(),
				firstScreenOnly: z.boolean().default(false).describe("Capture only the first screen instead of the full page. Faster."),
				return_url: z.boolean().default(false).describe("Return URLs instead of base64 images.")
			}),
			async ({ url, firstScreenOnly, return_url }: { url: string; firstScreenOnly: boolean; return_url: boolean }) => {
				try {
					const props = getProps();

					// An address that is a picture is shown as that picture, whole: this is how
					// one result of search_images is looked at. Reader screenshots pages; given
					// an image it answered with no screenshot at all, and this tool failed.
					if (await isPictureUrl(url)) {
						if (return_url) {
							return { content: [{ type: "text" as const, text: url }] };
						}
						const picture = await pictureItself(url, SCREENSHOT_DOWNLOAD_TIMEOUT_MS);
						if (picture) {
							return { content: [{ type: "image" as const, data: picture.data, mimeType: picture.mimeType }] };
						}
					}

					const headers: Record<string, string> = {
						'Accept': 'application/json',
						'Content-Type': 'application/json',
						'X-Return-Format': firstScreenOnly === true ? 'screenshot' : 'pageshot',
					};

					// Add Authorization header if bearer token is available
					if (props.bearerToken) {
						headers['Authorization'] = `Bearer ${props.bearerToken}`;
					} else if (props.clientIp) {
						// Per-caller anonymous rate limit, as in read_url
						headers['X-Forwarded-For'] = props.clientIp;
					}

					const response = await fetch('https://r.jina.ai/', {
						method: 'POST',
						signal: AbortSignal.timeout(SCREENSHOT_TIMEOUT_MS),
						headers,
						body: JSON.stringify({ url }),
					});

					if (!response.ok) {
						return handleApiError(response, "Screenshot capture");
					}

					const data = await response.json() as any;

					// Get the screenshot URL from the response. An unexpected payload used
					// to surface as "Cannot read properties of undefined" rather than
					// anything a caller could act on.
					const imageUrl = data?.data?.screenshotUrl || data?.data?.pageshotUrl;
					if (!imageUrl) {
						// What Reader answers for an image. Its server may not have said so when
						// asked with HEAD (isPictureUrl), so the address is tried as a picture.
						const picture = await pictureItself(url, SCREENSHOT_DOWNLOAD_TIMEOUT_MS);
						if (picture) {
							return {
								content: [return_url
									? { type: "text" as const, text: url }
									: { type: "image" as const, data: picture.data, mimeType: picture.mimeType }],
							};
						}
						throw new Error("No screenshot URL received from API");
					}

					// Prepare response content - always return as list structure for consistency
					const contentItems: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [];

					if (return_url) {
						// Return the URL as text
						contentItems.push({
							type: "text" as const,
							text: imageUrl,
						});
					} else {
						// Download and process the image. A pageshot is a full-page capture
						// (often 1280x20000); fitting that inside an 800x800 box left a
						// ~51px-wide sliver in which nothing was legible. Constrain the
						// width only and let the height follow.
						const processedResults = await downloadImages(imageUrl, 1, SCREENSHOT_DOWNLOAD_TIMEOUT_MS, {
							width: 1024,
							height: firstScreenOnly === true ? 1024 : null,
						});
						const processedResult = processedResults[0];

						if (!processedResult?.success) {
							throw new Error(`Failed to process screenshot: ${processedResult?.error ?? 'download timed out'}`);
						}

						contentItems.push({
							type: "image" as const,
							data: processedResult.data!,
							mimeType: "image/jpeg",
						});
					}

					return {
						content: contentItems,
					};
				} catch (error) {
					return createErrorResponse(`Error: ${error instanceof Error ? error.message : String(error)}`);
				}
			},
		);
	}

	// Read URL tool - converts any URL to markdown via r.jina.ai
	if (isToolEnabled("read_url")) {
		server.registerTool(
			"read_url",
			readOnlyTool("Read URL", true, "Fetch a URL (page or PDF) as clean markdown. Pass `question` to get only the passages answering it instead of the whole page - far cheaper than reading the full body into context.", {
				url: z.union([z.url(), z.array(z.url()).min(1).max(MAX_BATCH_SIZE)]).describe("Page or PDF URL, or up to 5 URLs to read in parallel."),
				withAllLinks: z.boolean().optional().describe("Also return every link on the page."),
				withAllImages: z.boolean().optional().describe("Also return every image on the page."),
				question: z.string().optional().describe("Return only the passages answering this question, instead of the full body. Omit for tables, code, or the whole page."),
				chunk_size: z.number().int().min(1).max(4096).optional().describe("Passage size in words, default 100. Larger gives more surrounding context, smaller pinpoints the answer. Comparable across scripts. Needs `question`."),
				topk: z.number().int().min(1).max(50).optional().describe("Passages to return, default 1. Needs `question`."),
				ocr: z.boolean().optional().describe("Read the rendered page as an image with jina-ocr-v1 instead of its HTML. Use for scanned documents and PDFs whose text is not in the markup, and to keep formulas and table structure. Parses ONE page per call, page 1 unless `page` says otherwise, and costs about 40x the tokens per page, so leave off unless the HTML path has failed you."),
				page: z.number().int().min(1).optional().describe("Which page the OCR pass should parse, 1-based. Needs `ocr`; the HTML path returns the whole document at once."),
				verify: VERIFY_ARG,
				safety_filter: SAFETY_FILTER_ARG
			}),
			async ({ url, withAllLinks, withAllImages, question, chunk_size, topk, ocr, page, verify: verifyAsked, safety_filter }: { url: string | string[]; withAllLinks?: boolean; withAllImages?: boolean; question?: string; chunk_size?: number; topk?: number; ocr?: boolean; page?: number; verify?: boolean; safety_filter?: boolean }) => {
				try {
					const props = getProps();
					// A question read is put to the decision model when the call or the endpoint
					// URL asked for `verify`, or for the safety filter, which screens the
					// passages of a question read in that same call.
					const verify = Boolean(verifyAsked || props.verify || safety_filter || props.safetyFilter);

					// A question-grounded read is two steps: passages from svip and, if
					// that yields nothing, the full page. Both have to fit, so it gets
					// more than the plain read budget; utils/limits.ts has the figures.
					const readTimeout = question ? QUESTION_READ_TIMEOUT_MS : PLAIN_READ_TIMEOUT_MS;

					// Handle single URL or single-element array
					if (typeof url === 'string' || (Array.isArray(url) && url.length === 1)) {
						const singleUrl = typeof url === 'string' ? url : url[0];

						// Import the utility function
						const { readUrlFromConfig, capPageText } = await import("../utils/read.js");

						// Use the shared utility function
						const result = await readUrlFromConfig({ url: singleUrl, withAllLinks: withAllLinks || false, withAllImages: withAllImages || false, question, chunk_size, topk, ocr, page, verify }, props.bearerToken, props.clientIp);

						if ('error' in result) {
							return createErrorResponse(result.error);
						}

						// A page past what a call returns is cut here, before it is
						// written out several times over (utils/limits.ts).
						capPageText([result.structuredData]);

						return screen(await applyTokenGuardrail({
							content: [{
								type: "text" as const,
								text: yamlStringify(result.structuredData),
							}],
						}, props.bearerToken, getClientName(), props.apiBaseUrl, props.maxResponseTokens), safety_filter, [result.screened === true], ownFields(result.structuredData, READ_OWN_FIELDS));
					}

					// Handle multiple URLs with parallel reading
					if (Array.isArray(url) && url.length > 1) {
						const urls = url.map(u => ({ url: u, withAllLinks: withAllLinks || false, withAllImages: withAllImages || false, question, chunk_size, topk, ocr, page, verify }));

						const uniqueUrls = urls.filter((urlConfig, index, self) =>
							index === self.findIndex(u => u.url === urlConfig.url)
						);

						// Import the utility functions
						const { executeParallelUrlReads, capPageText } = await import("../utils/read.js");

						// Execute parallel URL reads using the utility
						const results = await executeParallelUrlReads(uniqueUrls, props.bearerToken, readTimeout, props.clientIp);

						// The pages share what a call returns, in the order asked for.
						capPageText(results.flatMap((result) => ('success' in result && result.success ? [result.structuredData] : [])));

						// Format results for consistent output
						const contentItems: Array<{ type: 'text'; text: string }> = [];
						// Per item: svip has judged it, or it is this server's own error line.
						const screened: boolean[] = [];

						for (const result of results) {
							if ('success' in result && result.success) {
								contentItems.push({
									type: "text" as const,
									text: yamlStringify(result.structuredData),
								});
								screened.push(result.screened === true);
							} else if ('error' in result) {
								contentItems.push({
									type: "text" as const,
									text: `Error reading ${result.url}: ${result.error}`,
								});
								screened.push(true);
							}
						}

						// The guardrail cuts from the end and keeps the order, so the
						// flags still line up with the items that are left.
						return screen(await applyTokenGuardrail({
							content: contentItems,
						}, props.bearerToken, getClientName(), props.apiBaseUrl, props.maxResponseTokens), safety_filter, screened, results.flatMap((result) => ('success' in result && result.success ? ownFields(result.structuredData, READ_OWN_FIELDS) : [])));
					}

					return createErrorResponse("Invalid URL format");
				} catch (error) {
					return createErrorResponse(`Error: ${error instanceof Error ? error.message : String(error)}`);
				}
			},
		);
	}

	// Search Web tool - search the web using Jina Search API
	if (isToolEnabled("search_web")) {
		server.registerTool(
			"search_web",
			readOnlyTool("Search Web", true, "Search the web. Returns titles, URLs and search-engine snippets.", {
				query: z.union([z.string(), z.array(z.string()).min(1).max(MAX_BATCH_SIZE)]),
				num: z.number().int().min(1).max(10).default(10),
				tbs: z.string().optional().describe("Age limit: qdr:h, qdr:d, qdr:w, qdr:m, qdr:y (hour to year)."),
				location: z.string().optional(),
				gl: z.string().optional().describe("Country code, e.g. 'de'."),
				hl: z.string().optional().describe("Language code, e.g. 'zh-cn'."),
				safety_filter: SAFETY_FILTER_ARG
			}),
			async ({ query, num, tbs, location, gl, hl, safety_filter }: { query: string | string[]; num: number; tbs?: string; location?: string; gl?: string; hl?: string; safety_filter?: boolean }) => {
				try {
					const props = getProps();

					const tokenError = checkBearerToken(props.bearerToken);
					if (tokenError) {
						return tokenError;
					}

					return await runSearchTool(query, (q) => ({ query: q, num, tbs, location, gl, hl }), (args: SearchWebArgs) => executeWebSearch(args, props.bearerToken), safety_filter);
				} catch (error) {
					return createErrorResponse(`Error: ${error instanceof Error ? error.message : String(error)}`);
				}
			},
		);
	}


	// Search Arxiv tool - search arxiv papers using Jina Search API
	if (isToolEnabled("search_arxiv")) {
		server.registerTool(
			"search_arxiv",
			readOnlyTool("Search arXiv", true, "Search arXiv preprints (physics, maths, CS, quantitative biology and finance).", {
				query: z.union([z.string(), z.array(z.string()).min(1).max(MAX_BATCH_SIZE)]),
				num: z.number().int().min(1).max(10).default(10),
				tbs: z.string().optional().describe("Age limit: qdr:h, qdr:d, qdr:w, qdr:m, qdr:y (hour to year)."),
				safety_filter: SAFETY_FILTER_ARG
			}),
			async ({ query, num, tbs, safety_filter }: { query: string | string[]; num: number; tbs?: string; safety_filter?: boolean }) => {
				try {
					const props = getProps();

					const tokenError = checkBearerToken(props.bearerToken);
					if (tokenError) {
						return tokenError;
					}

					return await runSearchTool(query, (q) => ({ query: q, num, tbs }), (args: SearchArxivArgs) => executeArxivSearch(args, props.bearerToken), safety_filter);
				} catch (error) {
					return createErrorResponse(`Error: ${error instanceof Error ? error.message : String(error)}`);
				}
			},
		);
	}

	// Search SSRN tool - search SSRN papers using Jina Search API
	if (isToolEnabled("search_ssrn")) {
		server.registerTool(
			"search_ssrn",
			readOnlyTool("Search SSRN", true, "Search SSRN working papers (social science, economics, law, finance, management).", {
				query: z.union([z.string(), z.array(z.string()).min(1).max(MAX_BATCH_SIZE)]),
				num: z.number().int().min(1).max(10).default(10),
				tbs: z.string().optional().describe("Age limit: qdr:h, qdr:d, qdr:w, qdr:m, qdr:y (hour to year)."),
				safety_filter: SAFETY_FILTER_ARG
			}),
			async ({ query, num, tbs, safety_filter }: { query: string | string[]; num: number; tbs?: string; safety_filter?: boolean }) => {
				try {
					const props = getProps();

					const tokenError = checkBearerToken(props.bearerToken);
					if (tokenError) {
						return tokenError;
					}

					return await runSearchTool(query, (q) => ({ query: q, num, tbs }), (args: SearchSsrnArgs) => executeSsrnSearch(args, props.bearerToken), safety_filter);
				} catch (error) {
					return createErrorResponse(`Error: ${error instanceof Error ? error.message : String(error)}`);
				}
			},
		);
	}

	// Search Jina Blog tool - search Jina AI news/blog posts using Ghost Content API
	if (isToolEnabled("search_jina_blog")) {
		server.registerTool(
			"search_jina_blog",
			readOnlyTool("Search Jina Blog", false, "Search Jina AI's news and blog at jina.ai/news: product announcements, model releases, technical write-ups.", {
				query: z.union([z.string(), z.array(z.string()).min(1).max(MAX_BATCH_SIZE)]),
				num: z.number().int().min(1).max(100).default(30),
				tbs: z.string().optional().describe("Age limit: qdr:h, qdr:d, qdr:w, qdr:m, qdr:y (hour to year)."),
				safety_filter: SAFETY_FILTER_ARG
			}),
			async ({ query, num, tbs, safety_filter }: { query: string | string[]; num: number; tbs?: string; safety_filter?: boolean }) => {
				try {
					const props = getProps();

					// Get Ghost API key from props (set in index.ts from env)
					const ghostApiKey = props.ghostApiKey;
					if (!ghostApiKey) {
						return createErrorResponse("Ghost API key not configured");
					}

					// Optional semantic reordering of the lexically matched posts
					const rerankConfig = { bearerToken: props.bearerToken, apiBaseUrl: props.apiBaseUrl };

					return await runSearchTool(query, (q) => ({ query: q, num, tbs }), (args: SearchJinaBlogArgs) => executeJinaBlogSearch(args, ghostApiKey, rerankConfig), safety_filter);
				} catch (error) {
					return createErrorResponse(`Error: ${error instanceof Error ? error.message : String(error)}`);
				}
			},
		);
	}

	// Search Images tool - the results as numbered rows, their pictures on numbered sheets
	// (utils/image-search.ts)
	if (isToolEnabled("search_images")) {
		server.registerTool(
			"search_images",
			readOnlyTool("Search Images", true, "Search the web for images. Returns numbered results (title, size, image and page URLs) and their pictures drawn on numbered sheets, 12 to 16 to an image, so all can be compared at a glance.", {
				query: z.string(),
				num: z.number().int().min(1).max(50).default(10),
				return_url: z.boolean().default(false).describe("Return URLs and metadata only, no pictures."),
				tbs: z.string().optional().describe("Age limit: qdr:h, qdr:d, qdr:w, qdr:m, qdr:y (hour to year)."),
				location: z.string().optional(),
				gl: z.string().optional().describe("Country code, e.g. 'de'."),
				hl: z.string().optional().describe("Language code, e.g. 'zh-cn'."),
				safety_filter: SAFETY_FILTER_ARG
			}),
			async ({ query, num, return_url, tbs, location, gl, hl, safety_filter }: SearchImageArgs & { num: number; safety_filter?: boolean }) => {
				try {
					const props = getProps();

					const tokenError = checkBearerToken(props.bearerToken);
					if (tokenError) {
						return tokenError;
					}

					const answer = await searchImages(
						{ query, num, return_url, tbs, location, gl, hl },
						props.bearerToken,
						isToolEnabled("capture_screenshot_url"),
					);
					// Only the rows are text from the web. With sheets, what follows them is this server's own line on how to read the sheets.
					return 'error' in answer ? createErrorResponse(answer.error) : screen(answer, safety_filter, answer.content.map((_, index) => !return_url && index > 0));
				} catch (error) {
					return createErrorResponse(`Error: ${error instanceof Error ? error.message : String(error)}`);
				}
			},
		);
	}

	// Sort by relevance tool - rerank documents using Jina reranker API
	if (isToolEnabled("sort_by_relevance")) {
		server.registerTool(
			"sort_by_relevance",
			readOnlyTool("Sort by Relevance", false, "Rerank documents by relevance to a query, using Jina Reranker.", {
				query: z.string(),
				documents: z.array(z.string()).min(1).max(1024).describe("Documents to rank, up to 1024."),
				top_n: z.number().int().min(1).optional()
			}),
			async ({ query, documents, top_n }: { query: string; documents: string[]; top_n?: number }) => {
				try {
					const props = getProps();

					const tokenError = checkBearerToken(props.bearerToken);
					if (tokenError) {
						return tokenError;
					}

					if (documents.length === 0) {
						throw new Error("No documents provided for reranking");
					}

					const response = await fetch(`${props.apiBaseUrl}/v1/rerank`, {
						method: 'POST',
						signal: AbortSignal.timeout(RERANK_TIMEOUT_MS),
						headers: {
							'Accept': 'application/json',
							'Content-Type': 'application/json',
							'Authorization': `Bearer ${props.bearerToken}`,
						},
						body: JSON.stringify({
							model: 'jina-reranker-v3.5',
							query,
							top_n: top_n || documents.length,
							documents,
							// The caller already holds the documents; the text is attached
							// below by index instead of being sent back over the wire.
							return_documents: false
						}),
					});

					if (!response.ok) {
						return handleApiError(response, "Document reranking");
					}

					const data = await response.json() as any;

					// Return each result as individual text items for consistency
					const contentItems: Array<{ type: 'text'; text: string }> = [];

					if (data.results && Array.isArray(data.results)) {
						for (const result of data.results) {
							contentItems.push({
								type: "text" as const,
								text: yamlStringify({
									index: result.index,
									relevance_score: result.relevance_score,
									document: { text: documents[result.index] },
								}),
							});
						}
					}

					return {
						content: contentItems,
					};
				} catch (error) {
					return createErrorResponse(`Error: ${error instanceof Error ? error.message : String(error)}`);
				}
			},
		);
	}

	// Deduplicate strings tool - get top-k unique strings using embeddings and submodular optimization
	if (isToolEnabled("deduplicate_strings")) {
		server.registerTool(
			"deduplicate_strings",
			readOnlyTool("Deduplicate Strings", false, "Select the top-k semantically distinct strings from a list, dropping near-duplicates.", {
				strings: z.array(z.string()).min(1).max(1000).describe("Strings to deduplicate, up to 1000."),
				k: z.number().int().min(1).optional().describe("How many to keep. Omit to pick k automatically from diminishing returns.")
			}),
			async ({ strings, k }: { strings: string[]; k?: number }) => {
				try {
					const props = getProps();

					const tokenError = checkBearerToken(props.bearerToken);
					if (tokenError) {
						return tokenError;
					}

					if (strings.length === 0) {
						throw new Error("No strings provided for deduplication");
					}

					if (k !== undefined && (k <= 0 || k > strings.length)) {
						throw new Error(`Invalid k value: ${k}. Must be between 1 and ${strings.length}`);
					}

					// Get embeddings from Jina API
					const response = await fetch(`${props.apiBaseUrl}/v1/embeddings`, {
						method: 'POST',
						signal: AbortSignal.timeout(EMBEDDINGS_TIMEOUT_MS),
						headers: {
							'Accept': 'application/json',
							'Content-Type': 'application/json',
							'Authorization': `Bearer ${props.bearerToken}`,
						},
						body: JSON.stringify({
							model: 'jina-embeddings-v5-text-small',
							task: 'text-matching',
							embedding_type: 'base64',
							input: strings
						}),
					});

					if (!response.ok) {
						return handleApiError(response, "Getting embeddings");
					}

					const data = await response.json() as any;

					if (!data.data || !Array.isArray(data.data)) {
						throw new Error("Invalid response format from embeddings API");
					}

					// Extract embeddings
					const embeddings = data.data.map((item: any) => decodeBase64Embedding(item.embedding));

					// Use submodular optimization to select diverse strings
					let selectedIndices: number[];

					if (k !== undefined) {
						selectedIndices = lazyGreedySelection(embeddings, k);
					} else {
						const result = lazyGreedySelectionWithSaturation(embeddings);
						selectedIndices = result.selected;
					}

					// Get the selected strings
					const selectedStrings = selectedIndices.map(idx => ({
						index: idx,
						text: strings[idx]
					}));

					// Return each deduplicated string as individual text items for consistency
					const contentItems: Array<{ type: 'text'; text: string }> = [];

					for (const selectedString of selectedStrings) {
						contentItems.push({
							type: "text" as const,
							text: yamlStringify(selectedString),
						});
					}

					return {
						content: contentItems,
					};
				} catch (error) {
					return createErrorResponse(`Error: ${error instanceof Error ? error.message : String(error)}`);
				}
			},
		);
	}

	// Decide tool - closed questions about a state, each answered with a probability for
	// every answer offered (utils/decision.ts)
	if (isToolEnabled("decide")) {
		server.registerTool(
			"decide",
			readOnlyTool("Answer Closed Questions", false, "Answer closed questions about a state (a message, a page, a tool call about to run) with jina-decision-v1, with a probability for every answer offered. A question is a choice among options you name, a yes/no, or a score on levels you define. Use to classify, route, grade or filter, and to check untrusted text for prompt injection or unsafe actions. Not for open-ended answers.", {
				// The API also takes an object or a list and reads it as JSON. Listed as
				// text alone, because a schema for "any object or list" has untyped parts
				// that some clients refuse, and one refused tool can cost them the whole
				// list. An object or list sent anyway is made the JSON it would be read as.
				state: z.preprocess((value) => (value && typeof value === "object" ? JSON.stringify(value) : value), z.string()).describe("What the questions are about, as text; structured data as JSON. Put in everything a question needs. At most 32767 tokens with each question, so send longer text in parts. No images."),
				// Listed as an array of {id, ...}, the shape a small model gets right. The
				// object keyed by id that the API takes is read as the same (listedQuestions).
				questions: z.preprocess(listedQuestions, z.array(closedObject({
					id: z.string().describe("A name for this question; its answer comes back under it."),
					// The answers are normalised over what a question offers, so one that offers
					// no way out still names a winner. This sentence and the one on `criteria`
					// are what make a smaller model offer one.
					type: z.enum(["choice", "noul", "score"]).describe("choice: one of the options in `criteria`. noul: yes or no, answered as the probability of yes. score: a level on the scale in `criteria`, answered as the expected level counted from 0. An answer is always one of those offered: where the state may not say, ask a choice with a `not stated` option, since a noul guesses, mostly no."),
					// The API takes null for no instructions, and for an option with no
					// description. Both are listed as plain strings for the same reason,
					// and a null sent anyway is read as the nothing it stands for.
					instructions: z.preprocess((value) => value ?? undefined, z.string().optional()).describe("The question."),
					// Options also come as a list of {name, description} from small models,
					// and are read as the object they stand for (namedOptions).
					criteria: z.preprocess(namedOptions, z.union([z.record(z.string(), z.preprocess((description) => description ?? "", z.string())).meta({ propertyNames: undefined }), z.array(z.string())]).optional()).describe("choice: 2 to 255 options, as an object from each option name to what it covers, such as {\"billing\": \"charges and refunds\", \"other\": \"none of these\"}, or as a list of names; add one such as `other` or `not stated` when none of yours may apply. score: a list of 2 to 10 level descriptions, lowest first. noul: optional {\"true\": ..., \"false\": ...} saying what yes and no mean."),
				}))).describe("The questions. Each is answered on its own, from the state alone."),
			}),
			async ({ state, questions }: DecideArgs) => {
				try {
					const props = getProps();

					const tokenError = checkBearerToken(props.bearerToken);
					if (tokenError) {
						return tokenError;
					}

					return await decide({ state, questions }, props.bearerToken, props.apiBaseUrl);
				} catch (error) {
					return createErrorResponse(`Error: ${error instanceof Error ? error.message : String(error)}`);
				}
			},
		);
	}

	// Security check tool - runs one pack from jina-ai/security-questions with
	// jina-decision-v1 and labels each answer by the pack's thresholds
	if (isToolEnabled("security_check")) {
		server.registerTool(
			"security_check",
			readOnlyTool("Run Security Check", false, "Run a named pack of closed security questions from jina-ai/security-questions with jina-decision-v1 and return thresholded labels. Covers prompt injection, tool and command guardrails, secret exfiltration, malicious skills, policy refusal, and security triage. Fetches the latest catalog with a bundled fallback. For your own questions use decide.", {
				state: z.preprocess((value) => (value && typeof value === "object" ? JSON.stringify(value) : value), z.string()).describe("What to check, as text; structured data as a JSON object or list. Questions with state_format.kind=object require an object or its JSON string."),
				pack: z.enum(SECURITY_PACKS).describe("Pack: direct-injection or indirect-injection for untrusted text and retrieved content; tool-guardrails or command-safety for proposed actions; secret-exfiltration for hidden prompt or credential disclosure; malicious-skills for skills and MCP tools; policy-refusal for safety policy; security-triage for vulnerability and log triage."),
				question_ids: z.array(z.string()).min(1).optional().describe("Subset of question ids from this pack; omit for all."),
				max_chars: z.number().int().min(1).optional().describe("Optional cap on state characters; longer states are cut and flagged truncated. Omit to send the full state."),
			}),
			async ({ state, pack, question_ids, max_chars }: { state: string; pack: SecurityPack; question_ids?: string[]; max_chars?: number }) => {
				try {
					const props = getProps();

					const tokenError = checkBearerToken(props.bearerToken);
					if (tokenError) {
						return tokenError;
					}

					return await securityCheck({ state, pack, question_ids, max_chars }, props.bearerToken, props.apiBaseUrl);
				} catch (error) {
					return createErrorResponse(`Error: ${error instanceof Error ? error.message : String(error)}`);
				}
			},
		);
	}

	// Extract PDF tool - extract figures, tables, and equations from PDF documents
	if (isToolEnabled("extract_pdf")) {
		server.registerTool(
			"extract_pdf",
			readOnlyTool("Extract PDF", true, "Extract figures, tables and equations from a PDF as images, by arXiv id or URL.", {
				id: z.string().optional().describe("arXiv id, e.g. '2301.12345'. Give id or url."),
				url: z.url().optional().describe("PDF URL on arxiv.org, ssrn.com, openreview.net or aclanthology.org; other hosts are refused. Give id or url."),
				max_edge: z.number().default(1024).describe("Longest image edge in pixels, default 1024."),
				type: z.string().optional().describe("Comma-separated types to keep: figure, table, equation. Default all."),
				safety_filter: SAFETY_FILTER_ARG
			}),
			async ({ id, url, max_edge, type, safety_filter }: { id?: string; url?: string; max_edge: number; type?: string; safety_filter?: boolean }) => {
				try {
					const props = getProps();

					const tokenError = checkBearerToken(props.bearerToken);
					if (tokenError) {
						return tokenError;
					}

					if (!id && !url) {
						return createErrorResponse("Either 'id' (arXiv paper ID) or 'url' (PDF URL) is required");
					}

					// Build request body
					const requestBody: Record<string, any> = {};
					if (id) requestBody.id = id;
					if (url) requestBody.url = url;
					if (max_edge) requestBody.max_edge = max_edge;
					if (type) requestBody.type = type;

					const response = await fetch('https://svip.jina.ai/extract-pdf', {
						method: 'POST',
						signal: AbortSignal.timeout(EXTRACT_PDF_TIMEOUT_MS),
						headers: {
							'Accept': 'application/json',
							'Content-Type': 'application/json',
							'Authorization': `Bearer ${props.bearerToken}`,
						},
						body: JSON.stringify(requestBody),
					});

					if (!response.ok) {
						return handleApiError(response, "PDF extraction");
					}

					const data = await response.json() as {
						id: string;
						floats: Array<{
							type: string;
							number: string;
							caption: string;
							page: number;
							image: string;
							width: number;
							height: number;
						}>;
						meta: {
							latency: number;
							num_floats: number;
							num_pages: number;
							total_bytes: number;
							credits: number;
							tokens: number;
						};
					};

					// Limit floats to prevent large responses
					const maxFloats = 20;
					const floats = Array.isArray(data?.floats) ? data.floats : [];
					const totalFloats = floats.length;
					const floatsToReturn = floats.slice(0, maxFloats);

					// Return each float as an image with metadata
					const contentItems: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [];

					// Add summary metadata. `floats`/`meta` are read defensively: an
					// error-shaped 200 response used to throw a TypeError here and the
					// caller only saw "Cannot read properties of undefined".
					const summaryMeta: Record<string, any> = {
						id: data?.id,
						num_floats: data?.meta?.num_floats ?? totalFloats,
						num_pages: data?.meta?.num_pages,
						latency_ms: data?.meta?.latency
					};
					if (totalFloats > maxFloats) {
						summaryMeta.returned_floats = maxFloats;
						summaryMeta.truncated = true;
						summaryMeta.note = `Showing first ${maxFloats} of ${totalFloats} floats. Use 'type' parameter to filter by specific types.`;
					}
					const summaryText = yamlStringify(summaryMeta);
					contentItems.push({
						type: "text" as const,
						text: summaryText,
					});

					// Add each float as an image with its metadata
					for (const float of floatsToReturn) {
						// Add metadata for this float
						contentItems.push({
							type: "text" as const,
							text: yamlStringify({
								type: float.type,
								number: float.number,
								caption: float.caption,
								page: float.page,
								dimensions: `${float.width}x${float.height}`
							}),
						});

						// Add the image
						contentItems.push({
							type: "image" as const,
							data: float.image,
							mimeType: "image/png",
						});
					}

					// Captions are PDF text from outside the caller; screen them when asked.
					return screen({ content: contentItems }, safety_filter, undefined, [summaryText]);
				} catch (error) {
					return createErrorResponse(`Error: ${error instanceof Error ? error.message : String(error)}`);
				}
			},
		);
	}

	// Deep research tool - runs a multi-step research agent with dipsearch and
	// returns one cited Markdown answer. The upstream call can take minutes, so
	// progress notifications keep MCP clients from timing it out, and client
	// cancellation aborts the upstream request to free its slot.
	if (isToolEnabled("deep_research")) {
		server.registerTool(
			"deep_research",
			readOnlyTool("Deep Research", true, "Run a multi-step research agent over the web and return one cited Markdown answer. Takes up to several minutes and costs more than search_web or read_url; use for multi-hop research questions, not simple lookups.", {
				query: z.string().min(1).describe("The research question to answer.")
			}),
			async ({ query }: { query: string }, extra?: {
				signal?: AbortSignal;
				_meta?: { progressToken?: string | number };
				sendNotification?: (notification: any) => Promise<void>;
			}) => {
				try {
					const props = getProps();

					const tokenError = checkBearerToken(props.bearerToken);
					if (tokenError) {
						return tokenError;
					}

					if (!query.trim()) {
						return createErrorResponse("Error: query must not be empty");
					}

					const progressToken = extra?._meta?.progressToken;
					const hasProgress = progressToken !== undefined && progressToken !== null;
					let progress = 0;
					const sendProgress = async () => {
						if (!hasProgress || !extra?.sendNotification) return;
						progress += 1;
						try {
							await extra.sendNotification({
								method: "notifications/progress",
								params: {
									progressToken,
									progress,
									message: "Deep research in progress",
								},
							});
						} catch {
							// Progress is advisory; the answer still comes back.
						}
					};

					let heartbeat: ReturnType<typeof setInterval> | undefined;
					if (hasProgress) {
						await sendProgress();
						heartbeat = setInterval(() => {
							void sendProgress();
						}, DEEP_RESEARCH_HEARTBEAT_MS);
					}

					try {
						const outcome = await runDeepResearch({
							query,
							bearerToken: props.bearerToken,
							baseUrl: props.deepsearchBaseUrl,
							cancelSignal: extra?.signal,
							requestSignal: props.requestSignal,
						});

						if (!outcome.ok) {
							if (outcome.kind === "http") {
								return handleApiError(outcome.response, "Deep research");
							}
							return createErrorResponse(`Error: ${outcome.message}`);
						}

						return await applyTokenGuardrail({
							content: [{ type: "text" as const, text: outcome.text }],
						}, props.bearerToken, getClientName(), props.apiBaseUrl, props.maxResponseTokens, DEEP_RESEARCH_TRUNCATION_HINT);
					} finally {
						if (heartbeat !== undefined) clearInterval(heartbeat);
					}
				} catch (error) {
					return createErrorResponse(`Error: ${error instanceof Error ? error.message : String(error)}`);
				}
			},
		);
	}
}
