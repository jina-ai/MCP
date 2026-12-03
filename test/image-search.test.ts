import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { isPictureUrl, pictureItself } from '../src/utils/image-downloader.js';
import { imageRows, searchImages, sheetLine } from '../src/utils/image-search.js';
import { respond, stubFetch } from './helpers.js';

/**
 * search_images: the results as numbered rows and their pictures on numbered
 * sheets. svip.jina.ai draws the sheets (serp-api, src/sheet); this is the
 * contract with it, and what an agent is told about what it is looking at.
 */
const SVIP = 'https://svip.jina.ai/';
const result = (n: number) => ({
    title: `Picture ${n}`,
    imageUrl: `https://cdn${n}.example/${n}.jpg`,
    url: `https://www.site${n}.example/page`,
    width: 1200,
    height: 800,
});
const results = (n: number) => Array.from({ length: n }, (_, i) => result(i + 1));
const sheet = (from: number, to: number) => ({
    mime_type: 'image/jpeg',
    data: `SHEET${from}`,
    width: 1568,
    height: 1100,
    results: Array.from({ length: to - from + 1 }, (_, i) => from + i),
});

let stub: ReturnType<typeof stubFetch>;
afterEach(() => stub.restore());

/** svip answers with `answer`; any other address is a picture. */
const withSvip = (answer: object, status = 200) => {
    stub = stubFetch((call) => (call.host === 'svip.jina.ai' ? respond(SVIP, status, answer) : respond(call.url, 200, 'JPEGBYTES')));
    return stub.calls;
};
const search = (args: object = {}, canShowOne = true) =>
    searchImages({ query: 'bald eagle', num: 10, ...args }, 'key', canShowOne) as Promise<any>;
const texts = (answer: any): string[] => answer.content.filter((c: any) => c.type === 'text').map((c: any) => c.text);
const images = (answer: any): any[] => answer.content.filter((c: any) => c.type === 'image');

test('asks svip for the results and their sheets, and answers with numbered rows and the sheet', async () => {
    const calls = withSvip({ results: results(10), sheets: [sheet(1, 10)] });

    const answer = await search();

    assert.deepEqual(calls.map((c) => c.host), ['svip.jina.ai']);
    assert.deepEqual(calls[0].body, { q: 'bald eagle', type: 'images', num: 10, sheets: true });

    const [rows, line] = texts(answer);
    assert.equal(rows.split('\n').slice(0, 3).join('\n'),
        '1. Picture 1  (site1.example, 1200 x 800)\n   image: https://cdn1.example/1.jpg\n   page: https://www.site1.example/page');
    assert.match(rows, /^10\. Picture 10 {2}\(site10\.example, 1200 x 800\)$/m);
    assert.equal(line, "The 10 pictures on one sheet, numbered as above, each cut to what it shows. capture_screenshot_url with a result's `image` address shows one whole.");
    assert.deepEqual(images(answer), [{ type: 'image', data: 'SHEET1', mimeType: 'image/jpeg' }]);
    // Rows, then the line, then the sheet: nothing else, and no picture fetched one by one.
    assert.deepEqual(answer.content.map((c: any) => c.type), ['text', 'text', 'image']);
});

test('several sheets each say which results they hold', async () => {
    withSvip({ results: results(30), sheets: [sheet(1, 15), sheet(16, 30)] });

    const answer = await search({ num: 30 });

    assert.deepEqual(answer.content.map((c: any) => c.type), ['text', 'text', 'text', 'image', 'text', 'image']);
    const [, line, first, second] = texts(answer);
    assert.match(line, /^The 30 pictures on 2 sheets, numbered as above/);
    assert.equal(first, 'Sheet 1 of 2: results 1 to 15.');
    assert.equal(second, 'Sheet 2 of 2: results 16 to 30.');
    assert.deepEqual(images(answer).map((i) => i.data), ['SHEET1', 'SHEET16']);
});

test('a row says when its tile is not the image itself, and the line counts what is drawn', async () => {
    const drawn = sheet(1, 4);
    drawn.results = [1, 2, 4];
    withSvip({
        results: results(4),
        sheets: [drawn],
        sheet_exceptions: [
            { result: 2, drawn: 'thumbnail', reason: 'HTTP 403' },
            { result: 3, drawn: 'none', reason: 'answered text/html, not a picture' },
        ],
    });

    const [rows, line] = texts(await search({ num: 4 }));

    assert.match(rows, /^1\. Picture 1 {2}\(site1\.example, 1200 x 800\)$/m);
    assert.match(rows, /^2\. Picture 2 {2}\(site2\.example, 1200 x 800, its tile is the search engine's thumbnail: HTTP 403\)$/m);
    assert.match(rows, /^3\. Picture 3 {2}\(site3\.example, 1200 x 800, not on the sheet: answered text\/html, not a picture\)$/m);
    assert.match(line, /^3 of the 4 pictures on one sheet, numbered as above/);
});

test('one result is not a sheet: its picture comes as itself', async () => {
    const calls = withSvip({ results: results(1), sheets: [] });

    const answer = await search({ num: 1 });

    assert.deepEqual(calls.map((c) => c.host), ['svip.jina.ai', 'cdn1.example']);
    assert.deepEqual(answer.content.map((c: any) => c.type), ['text', 'image']);
    assert.equal(images(answer)[0].data, Buffer.from('JPEGBYTES').toString('base64'));
});

// What svip sends when it could fetch none of them, and what an svip that draws no sheets sends.
for (const [which, answered] of [['an empty list', { results: results(3), sheets: [] }], ['no list', { results: results(3) }]] as const) {
    test(`with no sheet drawn (${which}) the rows still come back, and the answer says so`, async () => {
        const calls = withSvip(answered);

        const answer = await search({ num: 3 });

        assert.deepEqual(calls.map((c) => c.host), ['svip.jina.ai']);
        assert.deepEqual(answer.content.map((c: any) => c.type), ['text', 'text']);
        assert.match(texts(answer)[1], /^The pictures could not be drawn on a sheet\. capture_screenshot_url with/);
    });
}

test('return_url asks for no sheets and returns each result as it is', async () => {
    const calls = withSvip({ results: results(3) });

    const answer = await search({ num: 3, return_url: true });

    assert.deepEqual(calls[0].body, { q: 'bald eagle', type: 'images', num: 3 });
    assert.equal(answer.content.length, 3);
    assert.match(answer.content[0].text, /imageUrl: https:\/\/cdn1\.example\/1\.jpg/);
    assert.equal(images(answer).length, 0);
});

test('the way to see one whole is named only when the caller has that tool', async () => {
    withSvip({ results: results(2), sheets: [sheet(1, 2)] });

    const [, line] = texts(await search({ num: 2 }, false));

    assert.equal(line, "The 2 pictures on one sheet, numbered as above, each cut to what it shows. A result's `image` address is the picture whole.");
});

test('no results, and a search svip refused, are errors that say which', async () => {
    withSvip({ results: [] });
    assert.deepEqual(await search(), { error: 'No images found for query "bald eagle"' });
    stub.restore();

    withSvip({ error: 'Invalid key' }, 401);
    const refused = await search();
    assert.match(refused.error, /^Image search failed for query "bald eagle": /);
});

test('rows hold up without a title, a page or a size', () => {
    assert.equal(imageRows([{ imageUrl: 'https://cdn.example/a.jpg' }]), '1. Untitled\n   image: https://cdn.example/a.jpg');
    assert.equal(imageRows([{ title: ' Two\n lines ', url: 'https://www.site.example/p' }]), '1. Two lines  (site.example)\n   page: https://www.site.example/p');
    assert.equal(sheetLine(50, 50, 3), 'The 50 pictures on 3 sheets, numbered as above, each cut to what it shows.');
});

/**
 * capture_screenshot_url on an address that is a picture: asked with HEAD what
 * it is, then fetched as itself.
 */
test('an address is a picture when its server says so, and an SVG is not', async () => {
    const typed = (type: string, status = 200) => {
        stub?.restore();
        stub = stubFetch((call) => respond(call.url, status, '', { headers: { 'content-type': type } }));
        return stub.calls;
    };

    const calls = typed('image/jpeg');
    assert.equal(await isPictureUrl('https://cdn.example/a'), true);
    assert.equal(calls[0].method, 'HEAD');

    typed('IMAGE/WEBP; charset=binary');
    assert.equal(await isPictureUrl('https://cdn.example/a'), true);
    typed('text/html; charset=utf-8');
    assert.equal(await isPictureUrl('https://example.com/'), false);
    typed('image/svg+xml');
    assert.equal(await isPictureUrl('https://cdn.example/a.svg'), false);
    // A server that refuses HEAD says nothing either way.
    typed('image/jpeg', 405);
    assert.equal(await isPictureUrl('https://cdn.example/a'), false);

    stub.restore();
    stub = stubFetch(() => { throw new Error('connection reset'); });
    assert.equal(await isPictureUrl('https://cdn.example/a'), false);
});

test('a picture is returned as itself, or not at all', async () => {
    stub = stubFetch((call) => respond(call.url, 200, 'JPEGBYTES'));
    assert.deepEqual(await pictureItself('https://cdn.example/a.jpg', 20000), {
        data: Buffer.from('JPEGBYTES').toString('base64'),
        mimeType: 'image/jpeg',
    });
    stub.restore();

    stub = stubFetch((call) => respond(call.url, 415, 'unsupported'));
    assert.equal(await pictureItself('https://cdn.example/a.jpg', 20000), null);
});
