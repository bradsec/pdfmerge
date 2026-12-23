import { importApp } from './import-app.mjs';
import { readFileSync } from 'node:fs';
import { runInThisContext } from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

const vendor = { exports: {} };
runInThisContext(`(function (exports, module) { ${readFileSync(new URL('../js/vendor/pdf-lib.min.js', import.meta.url), 'utf8')} })`)(vendor.exports, vendor);
globalThis.PDFLib = vendor.exports;
globalThis.fontkit = {};
globalThis.document = { getElementById: id => ({ checked: false,
    value: { 'paper-size-select': 'A4', 'image-margin-preset': 'default' }[id] ?? '1' }) };

const { PDFDocument, PDFName } = vendor.exports;
const { buildOutputDocument } = await importApp('pdf-processing.js');
const { compensateWatermarkDrawForPageTransform } = await importApp('watermark.js');
const { truncateLabel } = await importApp('output-pages.js');

const entryFor = (bytes, extra = {}) => ({ name: 'source.pdf', extension: 'pdf',
    file: { arrayBuffer: async () => bytes.slice().buffer }, ...extra });

test('overlay positions undo a translation even when the page scale is 1', () => {
    assert.deepEqual(compensateWatermarkDrawForPageTransform({ x: 10, y: 20, size: 5 },
        { scale: 1, translateX: -50, translateY: -30 }), { x: 60, y: 50, size: 5 });
});

test('resizing moves link areas with the content, once per repeated page', async () => {
    const source = await PDFDocument.create();
    const page = source.addPage([297.63825, 420.945525]); // half of A4
    const link = source.context.register(source.context.obj({ Type: 'Annot', Subtype: 'Link',
        Rect: [200, 10, 280, 30], QuadPoints: [200, 30, 280, 30, 200, 10, 280, 10] }));
    const popup = source.context.register(source.context.obj({ Type: 'Annot', Subtype: 'Popup',
        Rect: [0, 0, 10, 10], Parent: link }));
    page.node.set(PDFName.of('Annots'), source.context.obj([link, popup]));
    const { pdfDoc } = await buildOutputDocument({ files: [entryFor(await source.save(), { pageRange: '1,1' })] });
    for (const output of pdfDoc.getPages()) {
        const annots = output.node.Annots();
        const numbers = key => annots.lookup(0).lookup(PDFName.of(key)).asArray().map(item => Math.round(item.asNumber()));
        assert.deepEqual(numbers('Rect'), [400, 20, 560, 60]);
        assert.deepEqual(numbers('QuadPoints'), [400, 60, 560, 60, 400, 20, 560, 20]);
        assert.equal(annots.lookup(1).get(PDFName.of('Parent')), annots.get(0));
    }
});

test('an encrypted source is reported as failed instead of merging blank pages', async () => {
    const source = await PDFDocument.create();
    source.addPage();
    source.context.trailerInfo.Encrypt = source.context.register(source.context.obj({ Filter: 'Standard' }));
    const { pdfDoc, failedFiles } = await buildOutputDocument({ files: [entryFor(await source.save())] });
    assert.deepEqual(failedFiles, ['source.pdf']);
    assert.equal(pdfDoc.getPageCount(), 0);
});

test('aborting one preview render does not fail the render that replaces it', async () => {
    const source = await PDFDocument.create();
    source.addPage();
    const bytes = await source.save();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const entry = entryFor(bytes);
    entry.file = { arrayBuffer: async () => { await gate; return bytes.slice().buffer; } };
    const first = new AbortController();
    const stale = assert.rejects(buildOutputDocument({ files: [entry], preview: true, signal: first.signal }),
        { name: 'AbortError' });
    const current = buildOutputDocument({ files: [entry], preview: true, signal: new AbortController().signal });
    first.abort();
    release();
    await stale;
    assert.equal((await current).pdfDoc.getPageCount(), 1);
});

test('labels too wide for the page are shortened to fit', () => {
    const measure = text => text.length * 6;
    assert.equal(truncateLabel('short', 60, measure), 'short');
    const label = truncateLabel('W'.repeat(200), 120, measure);
    assert.equal(label, `${'W'.repeat(17)}...`);
    assert.ok(measure(label) <= 120);
});
