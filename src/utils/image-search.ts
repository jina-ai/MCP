/**
 * search_images: what an agent gets back.
 *
 * An image search answers with addresses, and whoever asked has seen none of
 * the pictures. This tool used to download every result and return ten
 * separate images with no word on which was which. Now svip.jina.ai draws the
 * pictures on numbered sheets (serp-api, src/sheet: every result one tile, cut
 * to what it shows, as few sheets as hold them), and the answer is:
 *
 *   1. the results as numbered rows: title, host, size, image and page address;
 *   2. the sheets, each tile carrying its row's number.
 *
 * An agent looks at one image, picks numbers, and uses those rows. One result
 * alone is not a sheet and comes as itself.
 */
import { stringify as yamlStringify } from "yaml";
import { describeApiError } from "./api-error-handler.js";
import { downloadImages } from "./image-downloader.js";
import { SEARCH_REQUEST_TIMEOUT_MS } from "./limits.js";

export interface SearchImageArgs {
    query: string;
    /** How many results; svip's own default when absent. */
    num?: number;
    return_url?: boolean;
    tbs?: string;
    location?: string;
    gl?: string;
    hl?: string;
}

/** A sheet as svip draws it. */
export interface ImageSheet {
    mime_type: string;
    /** Base64. */
    data: string;
    /** The numbers of the results on this sheet, in its order. */
    results: number[];
}

/** A result whose tile is not the image itself, and why svip could not fetch that. */
export interface SheetException {
    result: number;
    drawn: 'thumbnail' | 'none';
    reason: string;
}

export interface ImageSearchResult {
    query: string;
    results: any[];
    /** Absent when no sheet was asked for, or svip is a version that draws none. */
    sheets?: ImageSheet[];
    sheet_exceptions?: SheetException[];
}

export type ContentItem = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

/** How long the one picture of a one-result answer may take to fetch. */
const ONE_PICTURE_TIMEOUT_MS = 15000;

/**
 * One image search against svip. Unless only addresses are wanted
 * (`return_url`), svip is asked for the pictures as sheets as well.
 */
export async function executeImageSearch(
    searchArgs: SearchImageArgs,
    bearerToken: string
): Promise<ImageSearchResult | { error: string }> {
    try {
        const response = await fetch('https://svip.jina.ai/', {
            method: 'POST',
            signal: AbortSignal.timeout(SEARCH_REQUEST_TIMEOUT_MS),
            headers: {
                'Accept': 'application/json',
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${bearerToken}`,
            },
            body: JSON.stringify({
                q: searchArgs.query,
                type: 'images',
                ...(searchArgs.num && { num: searchArgs.num }),
                ...(!searchArgs.return_url && { sheets: true }),
                ...(searchArgs.tbs && { tbs: searchArgs.tbs }),
                ...(searchArgs.location && { location: searchArgs.location }),
                ...(searchArgs.gl && { gl: searchArgs.gl }),
                ...(searchArgs.hl && { hl: searchArgs.hl })
            }),
        });

        if (!response.ok) {
            return { error: `Image search failed for query "${searchArgs.query}": ${await describeApiError(response)}` };
        }

        const data = await response.json() as any;
        return {
            query: searchArgs.query,
            results: Array.isArray(data.results) ? data.results : [],
            ...(Array.isArray(data.sheets) && { sheets: data.sheets.filter(isSheet) }),
            ...(Array.isArray(data.sheet_exceptions) && { sheet_exceptions: data.sheet_exceptions }),
        };
    } catch (error) {
        return { error: `Image search failed for query "${searchArgs.query}": ${error instanceof Error ? error.message : String(error)}` };
    }
}

const isSheet = (sheet: any): sheet is ImageSheet =>
    typeof sheet?.data === 'string' && sheet.data.length > 0 && typeof sheet.mime_type === 'string' && Array.isArray(sheet.results);

const hostOf = (url: unknown): string => {
    try {
        return new URL(String(url)).hostname.replace(/^www\./, '');
    } catch {
        return '';
    }
};

const oneLine = (text: unknown): string => (typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '');

/**
 * The results as rows, numbered from 1 as the tiles of the sheets are. A row
 * says when its tile is not the image itself: an address svip could not fetch
 * is one the caller may not be able to fetch either.
 */
export function imageRows(results: any[], exceptions: SheetException[] = []): string {
    const noted = new Map(exceptions.map((e) => [e.result, e]));
    return results.map((result, index) => {
        const host = hostOf(result.url);
        const about: string[] = [];
        if (host) about.push(host);
        if (result.width && result.height) about.push(`${result.width} x ${result.height}`);
        const exception = noted.get(index + 1);
        if (exception) {
            about.push(exception.drawn === 'thumbnail'
                ? `its tile is the search engine's thumbnail: ${exception.reason}`
                : `not on the sheet: ${exception.reason}`);
        }
        const lines = [`${index + 1}. ${oneLine(result.title) || host || 'Untitled'}${about.length > 0 ? `  (${about.join(', ')})` : ''}`];
        if (result.imageUrl) lines.push(`   image: ${result.imageUrl}`);
        if (result.url) lines.push(`   page: ${result.url}`);
        return lines.join('\n');
    }).join('\n');
}

/** What is said over the sheets: how many pictures are on how many. */
export function sheetLine(drawn: number, total: number, sheets: number): string {
    const pictures = drawn === total ? `The ${total} pictures` : `${drawn} of the ${total} pictures`;
    return `${pictures} on ${sheets === 1 ? 'one sheet' : `${sheets} sheets`}, numbered as above, each cut to what it shows.`;
}

/**
 * search_images, whole: the search, then the content the tool answers with.
 *
 * `canShowOne`: whether capture_screenshot_url is among this caller's tools.
 * It shows a picture's address as the picture, so the answer names it as the
 * way to see one result whole.
 */
export async function searchImages(
    args: SearchImageArgs & { num: number },
    bearerToken: string,
    canShowOne: boolean
): Promise<{ content: ContentItem[] } | { error: string }> {
    const found = await executeImageSearch(args, bearerToken);
    if ('error' in found) return found;

    const results = found.results.slice(0, args.num);
    if (args.return_url) {
        return { content: results.map((result) => ({ type: 'text' as const, text: yamlStringify(result) })) };
    }
    if (results.length === 0) {
        return { error: `No images found for query "${args.query}"` };
    }

    const content: ContentItem[] = [{ type: 'text', text: imageRows(results, found.sheet_exceptions) }];
    const whole = canShowOne
        ? "capture_screenshot_url with a result's `image` address shows one whole."
        : "A result's `image` address is the picture whole.";
    const sheets = found.sheets ?? [];

    if (sheets.length > 0) {
        const drawn = sheets.reduce((count, sheet) => count + sheet.results.length, 0);
        content.push({ type: 'text', text: `${sheetLine(drawn, results.length, sheets.length)} ${whole}` });
        sheets.forEach((sheet, k) => {
            if (sheets.length > 1 && sheet.results.length > 0) {
                content.push({ type: 'text', text: `Sheet ${k + 1} of ${sheets.length}: results ${sheet.results[0]} to ${sheet.results[sheet.results.length - 1]}.` });
            }
            content.push({ type: 'image', data: sheet.data, mimeType: sheet.mime_type });
        });
    } else if (results.length === 1 && results[0].imageUrl) {
        const [picture] = await downloadImages(results[0].imageUrl, 1, ONE_PICTURE_TIMEOUT_MS);
        if (picture?.success && picture.data) {
            content.push({ type: 'image', data: picture.data, mimeType: picture.mimeType });
        } else {
            content.push({ type: 'text', text: `The picture could not be fetched: ${picture?.error ?? 'download timed out'}.` });
        }
    } else {
        // Every row above carries its own reason when svip tried and could fetch none.
        content.push({ type: 'text', text: `The pictures could not be drawn on a sheet. ${whole}` });
    }

    return { content };
}
