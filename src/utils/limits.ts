/**
 * Every time limit this server puts on a call it makes, in one place.
 *
 * They used to be private constants in four files, which hid that some of them
 * only make sense together: a limit here has to be longer than the budget of
 * the service being called, and shorter than whatever is waiting on us. Two of
 * them were not, and it showed only as an outage made worse (see
 * PASSAGE_BUDGET_MS). The `/` info page prints these, so what callers are told
 * cannot drift from what the code does.
 */

/**
 * One search query against svip.jina.ai. svip answers a search within ~7s or
 * fails; an image search may take 8s more to draw its sheets (svip's
 * SHEET_BUDGET_MS), and answers without them past that.
 */
export const SEARCH_REQUEST_TIMEOUT_MS = 30000;

/**
 * One deep_research call. dipsearch has its own 510s request budget inside a
 * 600s Cloud Run timeout, so this Worker waits 540s: longer than dipsearch's
 * budget so its answer has time to arrive, shorter than the platform cutoff.
 */
export const DEEPSEARCH_BUDGET_MS = 510000;
export const DEEP_RESEARCH_TIMEOUT_MS = 540000;

/**
 * Progress notification interval during deep_research. MCP clients default to
 * a 60s request timeout and reset it on progress, while a run takes minutes.
 */
export const DEEP_RESEARCH_HEARTBEAT_MS = 15000;

/** One full-page read through r.jina.ai. */
export const READ_REQUEST_TIMEOUT_MS = 30000;

/**
 * A question-grounded read: what svip may spend on it (fetch, chunk, rerank),
 * sent to svip as `deep_timeout`, and how long we wait for its answer.
 *
 * The second has to be the larger. svip's own default budget is 30s and we
 * used to abort at 30s as well, so everything svip does when its budget runs
 * out - answering from what it has - was sent to a connection we were closing
 * at that instant, and svip still charged for it. Now svip gives up first and
 * its answer has 5s to get here.
 *
 * It also has to leave room for the fallback: a question read that svip cannot
 * serve is followed by a full read with its own READ_REQUEST_TIMEOUT_MS, and
 * both have to fit inside QUESTION_READ_TIMEOUT_MS. 25s + 30s does; 30s + 30s
 * did not, so the fallback could be cut off just as it finished.
 */
export const PASSAGE_BUDGET_MS = 20000;
export const PASSAGE_REQUEST_TIMEOUT_MS = PASSAGE_BUDGET_MS + 5000;

/** Per URL, when read_url is given an array: a plain read, and a read with a `question`. */
export const PLAIN_READ_TIMEOUT_MS = 30000;
export const QUESTION_READ_TIMEOUT_MS = 60000;

/** Per query, when a search tool is given an array. */
export const PARALLEL_SEARCH_TIMEOUT_MS = 30000;

export const SCREENSHOT_TIMEOUT_MS = 60000;
export const SCREENSHOT_DOWNLOAD_TIMEOUT_MS = 20000;

// These calls had no deadline, so a hung upstream held the invocation open.
// Measured: rerank over 1024 documents 1.5s, 1000 embeddings ~1s, extract_pdf
// 12-16s on three arXiv papers.
export const RERANK_TIMEOUT_MS = 30000;
export const EMBEDDINGS_TIMEOUT_MS = 30000;
/**
 * One decide call: every question about one state. Measured: three questions
 * about a sentence 0.25s (median of 20), twenty about a 7,400-token state
 * 0.3-0.4s, a choice among 255 options 0.3s.
 */
export const DECISION_TIMEOUT_MS = 30000;
/**
 * One catalog file for security_check from raw.githubusercontent.com. The index
 * and pack are fetched in parallel; either failing falls back to the bundled
 * snapshot.
 */
export const SECURITY_CATALOG_TIMEOUT_MS = 10000;
/**
 * One safety_filter call about 16 KB of a result. Measured 0.48s at the median
 * and 0.85s at worst of 24. A result is held back no longer than this for it:
 * past it the part is returned with a note that it was not screened.
 */
export const SAFETY_TIMEOUT_MS = 8000;
/** svip gives one extraction 50s, and the platform in front of it cuts the request at 60s. */
export const EXTRACT_PDF_TIMEOUT_MS = 90000;

/** Arrays accepted by the search tools and read_url. */
export const MAX_BATCH_SIZE = 5;

/**
 * What one read_url call takes from the reader, over all its pages: the bytes
 * of the reader's answers, and of those the characters of page text that go
 * into the result.
 *
 * The reader returns a page whole, however long, and this Worker is stopped
 * at 128 MB. A read costs many times the size of its page, because the answer
 * is held as bytes, as a parsed string, as YAML and as the response all at
 * once. Measured on this code before the limits, in two runs: about 40 MB for
 * a page of 2 MB, 75 to 85 MB for 5 MB, 136 MB for 7.5 MB, 141 to 171 MB for
 * 10 MB, 251 MB for 20 MB, and 136 MB for five pages of 2 MB in one call. In
 * 44 hours of production the Worker was stopped for memory in 191 different
 * minutes, 23 of them while it was sending a result of 22 to 40 MB, and a
 * stop also ends the other requests the instance was serving.
 *
 * Past MAX_READ_BODY_BYTES a page is refused with an error that says so, where
 * it used to stop the Worker. Past MAX_READ_CHARS the text is cut and a note
 * says how much is missing: 2,000,000 characters are about 500,000 tokens,
 * more than a model reads in one result. With both, the same measurement
 * stays at 74 MB or less, 20 MB pages and five pages at once included.
 */
export const MAX_READ_BODY_BYTES = 8 * 1024 * 1024;
export const MAX_READ_CHARS = 2_000_000;

const seconds = (ms: number) => `${ms / 1000}s`;

/** The limits as callers experience them, for the `/` info page. */
export function describeLimits(): Record<string, string> {
	return {
		search: `${seconds(SEARCH_REQUEST_TIMEOUT_MS)} per query, up to ${MAX_BATCH_SIZE} queries per call`,
		read_url: `${seconds(READ_REQUEST_TIMEOUT_MS)} per page, up to ${MAX_BATCH_SIZE} pages per call`,
		read_url_size: `${MAX_READ_BODY_BYTES / (1024 * 1024)} MB of page text taken per call, ${MAX_READ_CHARS.toLocaleString('en-US')} characters of it returned`,
		read_url_with_question: `${seconds(PASSAGE_REQUEST_TIMEOUT_MS)} for the passages, then ${seconds(READ_REQUEST_TIMEOUT_MS)} for the full page if none came back`,
		capture_screenshot_url: seconds(SCREENSHOT_TIMEOUT_MS),
		sort_by_relevance: seconds(RERANK_TIMEOUT_MS),
		deduplicate_strings: seconds(EMBEDDINGS_TIMEOUT_MS),
		decide: seconds(DECISION_TIMEOUT_MS),
		security_check: `${seconds(SECURITY_CATALOG_TIMEOUT_MS)} for the catalog, then ${seconds(DECISION_TIMEOUT_MS)} for the decisions`,
		extract_pdf: seconds(EXTRACT_PDF_TIMEOUT_MS),
		deep_research: seconds(DEEP_RESEARCH_TIMEOUT_MS),
		safety_filter: `${seconds(SAFETY_TIMEOUT_MS)} more at most, when it is on`,
	};
}
