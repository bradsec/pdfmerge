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

const { PDFLib } = globalThis;
const { PDFDocument, PDFName } = PDFLib;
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

const key = PDFName.of;
async function reload(pdfDoc) {
    return PDFDocument.load(await pdfDoc.save(), { updateMetadata: false });
}

function decodedStreams(doc) {
    return doc.context.enumerateIndirectObjects()
        .filter(([, object]) => object instanceof PDFLib.PDFRawStream)
        .map(([, stream]) => Buffer.from(PDFLib.decodePDFRawStream(stream).decode()).toString('latin1')).join('\n');
}

for (const route of ['Dest', 'GoTo', 'shared field', 'named', 'structure', 'page and annotation references']) {
    test(`range excludes omitted streams via ${route} and preserves cached source`, async () => {
        const source = await PDFDocument.create();
        const { context } = source;
        const first = source.addPage();
        const last = source.addPage();
        for (const [page, label] of [[first, 'FIRST'], [last, 'OMITTED']]) {
            page.node.set(key('Contents'), context.register(context.flateStream(`BT (${label}) Tj ET`)));
        }
        const link = { Type: 'Annot', Subtype: 'Link', Rect: [10, 10, 40, 50] };
        const dest = [last.ref, 'Fit'];
        if (route === 'Dest') link.Dest = dest;
        if (route === 'GoTo') link.A = { S: 'GoTo', D: dest };
        if (route === 'shared field') {
            const field = source.getForm().createTextField('shared');
            field.addToPage(first);
            field.addToPage(last);
        } else {
            if (route === 'named') {
                link.Dest = PDFLib.PDFString.of('target');
                source.catalog.set(key('Names'), context.obj({ Dests: { Names: [link.Dest, { D: dest }] } }));
            }
            if (route === 'structure') link.A = { S: 'GoTo', SD: [{ Type: 'StructElem', Pg: last.ref }, 'Fit'] };
            if (route === 'page and annotation references') {
                const other = context.register(context.obj({ ...link, P: last.ref }));
                last.node.addAnnot(other);
                Object.assign(link, { P: first.ref, Popup: other, IRT: other, Parent: other,
                    AA: { E: { S: 'GoTo', D: dest } }, A: { S: 'URI', URI: PDFLib.PDFString.of('https://example.org') } });
                first.node.set(key('B'), context.obj([{ P: last.ref }]));
                first.node.set(key('StructParents'), context.obj(4));
                first.node.set(key('AA'), context.obj({ O: { S: 'GoTo', D: dest } }));
            }
            first.node.addAnnot(context.register(context.obj(link)));
        }
        const bytes = await source.save();
        let reads = 0;
        const entry = entryFor(bytes, { pageRange: '1', file: { arrayBuffer: async () => { reads++; return bytes; } } });
        const build = async files => reload((await buildOutputDocument({ files, preview: true })).pdfDoc);
        const single = await build([entry]);
        const text = decodedStreams(single);
        assert.ok(text.includes('FIRST'));
        assert.ok(!text.includes('OMITTED'), 'omitted stream saved');
        const annotations = single.getPage(0).node.Annots();
        if (route === 'page and annotation references') {
            assert.equal(annotations.lookup(0).lookup(key('A')).lookup(key('URI')).decodeText(), 'https://example.org');
            assert.equal(single.getPage(0).node.has(key('StructParents')), false);
        } else if (route !== 'shared field') {
            assert.equal(annotations?.size() ?? 0, 0);
        }
        entry.pageRange = '2';
        const reverse = decodedStreams(await build([entry]));
        assert.ok(reverse.includes('OMITTED'));
        assert.ok(!reverse.includes('FIRST'));
        entry.pageRange = '2,1,1';
        const all = await build([entry]);
        assert.equal(reads, 1);
        assert.ok(decodedStreams(all).includes('OMITTED'));
        const pages = all.getPages();
        assert.equal(pages.length, 3);
        assert.equal(all.context.enumerateIndirectObjects().filter(([, obj]) => obj instanceof PDFLib.PDFPageLeaf).length, 3);
        if (route === 'shared field' || route === 'page and annotation references') return;
        for (const page of pages.slice(1)) {
            const annotation = page.node.Annots().lookup(0);
            const target = annotation.lookup(key('Dest')) ?? annotation.lookup(key('A')).lookup(key('D'));
            assert.equal(target.get(0), pages[0].ref);
        }
        entry.pageRange = '1';
        const split = await build([entry, { ...entry, pageRange: '2' }]);
        const annotation = split.getPage(0).node.Annots().lookup(0);
        const target = annotation.lookup(key('Dest')) ?? annotation.lookup(key('A')).lookup(key('D'));
        assert.equal(target.get(0), split.getPage(1).ref);
    });
}

test('a malformed middle page leaves no part of its card in the export', async () => {
    const source = await PDFDocument.create();
    source.addPage().node.set(key('Contents'), source.context.register(source.context.flateStream('FAILED-CARD')));
    source.addPage().node.set(key('CropBox'), source.context.obj([10, 20]));
    source.addPage();
    const files = [{ type: 'blank', name: 'Blank' }, entryFor(await source.save())];
    const { pdfDoc, failedFiles, pageFiles } = await buildOutputDocument({ files });
    assert.deepEqual(failedFiles, ['source.pdf']);
    const saved = await reload(pdfDoc);
    assert.equal(saved.getPageCount(), 1);
    assert.deepEqual(pageFiles, ['']);
    assert.ok(!decodedStreams(saved).includes('FAILED-CARD'));
});

test('repeated page tree nodes reject the entire source', async () => {
    const source = await PDFDocument.create();
    const page = source.addPage();
    source.catalog.Pages().Kids().push(page.ref);
    const { pdfDoc, failedFiles } = await buildOutputDocument({ files: [entryFor(await source.save())] });
    assert.deepEqual(failedFiles, ['source.pdf']);
    assert.equal(pdfDoc.getPageCount(), 0);
});

test('copying a long range yields to cancellation within the card', async () => {
    const source = await PDFDocument.create();
    source.addPage();
    const entry = entryFor(await source.save(), { pageRange: Array(101).fill(1).join(',') });
    const controller = new AbortController();
    const original = PDFLib.PDFPage.prototype.getCropBox;
    let started = false;
    PDFLib.PDFPage.prototype.getCropBox = function () {
        if (!started) setTimeout(() => controller.abort(), 0);
        started = true;
        return original.call(this);
    };
    try {
        await assert.rejects(buildOutputDocument({ files: [entry], signal: controller.signal }), { name: 'AbortError' });
    } finally {
        PDFLib.PDFPage.prototype.getCropBox = original;
    }
});

test('reordered links across copy batches target a page in the saved tree', async () => {
    const source = await PDFDocument.create();
    const first = source.addPage();
    const last = source.addPage();
    first.node.addAnnot(source.context.register(source.context.obj({
        Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 5, 5], Dest: [last.ref, 'Fit']
    })));
    const pageRange = ['2', ...Array(205).fill('1')].join(',');
    const saved = await reload((await buildOutputDocument({ files: [entryFor(await source.save(), { pageRange })] })).pdfDoc);
    assert.equal(saved.getPageCount(), 206);
    for (const page of saved.getPages().slice(1)) {
        assert.equal(page.node.Annots().lookup(0).lookup(key('Dest')).get(0), saved.getPage(0).ref);
    }
});

test('split ranges from separate selections of the same PDF reconnect only identical sources', async () => {
    const source = await PDFDocument.create();
    const first = source.addPage();
    const last = source.addPage();
    first.node.addAnnot(source.context.register(source.context.obj({
        Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 5, 5], Dest: [last.ref, 'Fit']
    })));
    const bytes = await source.save();
    const different = bytes.slice();
    different[7] = 54; // Different PDF minor version, same length and object references.
    const card = (data, pageRange) => entryFor(data, { pageRange, file: new File([data], 'a.pdf', { lastModified: 1 }) });
    const files = [card(bytes, '1'), card(different, '2'), card(bytes, '2')];
    const saved = await reload((await buildOutputDocument({ files })).pdfDoc);
    const dest = saved.getPage(0).node.Annots().lookup(0)?.lookup(key('Dest'));
    assert.equal(dest?.get(0), saved.getPage(2).ref);
});

async function twoPages(edit) {
    const source = await PDFDocument.create();
    const { context } = source;
    const [first, last] = [source.addPage(), source.addPage()];
    const hidden = context.register(context.obj({
        Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: PDFLib.PDFString.of('field'), Rect: [1, 1, 50, 50],
        P: last.ref, AP: { N: context.register(context.stream('OMITTED')) }
    }));
    last.node.addAnnot(hidden);
    source.catalog.set(key('AcroForm'), context.obj({ Fields: [hidden] }));
    const annotate = extra => first.node.addAnnot(context.register(context.obj({
        Type: 'Annot', Subtype: 'Link', Rect: [1, 1, 50, 50], ...extra
    })));
    edit({ source, context, first, last, hidden, annotate });
    return source.save();
}

const indirectRoutes = {
    'a form submit action': ({ hidden, annotate }) => annotate({ A: { S: 'SubmitForm', Fields: [hidden] } }),
    'a hide action': ({ hidden, annotate }) => annotate({ A: { S: 'Hide', T: hidden } }),
    'a media action': ({ hidden, annotate }) => annotate({ A: { S: 'Rendition', AN: hidden } }),
    'an article action': ({ context, last, hidden, annotate }) => {
        const bead = context.register(context.obj({ P: last.ref, R: [1, 1, 9, 9], Note: hidden }));
        annotate({ A: { S: 'Thread', D: context.register(context.obj({ F: bead })), B: bead } });
    },
    'a structure element in resources': ({ context, first, last, hidden }) => {
        const root = context.register(context.obj({ Type: 'StructTreeRoot' }));
        const other = context.register(context.obj({ S: 'P', P: root, Pg: last.ref, K: [{ Type: 'OBJR', Obj: hidden }] }));
        context.lookup(root).set(key('K'), context.obj([other]));
        const element = context.register(context.obj({ S: 'P', P: root, Pg: first.ref }));
        first.node.set(key('Resources'), context.obj({ Properties: { MC0: { E: element } } }));
    }
};
for (const [route, edit] of Object.entries(indirectRoutes)) {
    test(`range excludes omitted annotations reached through ${route}`, async () => {
        const { pdfDoc, failedFiles } = await buildOutputDocument({ files: [entryFor(await twoPages(edit), { pageRange: '1' })] });
        assert.deepEqual(failedFiles, []);
        assert.ok(!decodedStreams(await reload(pdfDoc)).includes('OMITTED'));
    });
}

test('damaged page trees, annotation areas and name trees do not fail the file', async () => {
    const bytes = await twoPages(({ source, context, annotate }) => {
        source.catalog.Pages().Kids().push(PDFLib.PDFRef.of(900));
        source.catalog.Pages().Kids().push(PDFLib.PDFRef.of(901));
        source.catalog.set(key('Names'), context.obj({ Dests: { Names: [null, null] } }));
        annotate({ Rect: [1, 2, 3] });
        annotate({ Dest: PDFLib.PDFString.of('missing') });
    });
    const { pdfDoc, failedFiles } = await buildOutputDocument({ files: [entryFor(bytes)] });
    assert.deepEqual(failedFiles, []);
    assert.equal(pdfDoc.getPageCount(), 2);
});

test('a link that names its target by page index follows the page', async () => {
    const bytes = await twoPages(({ annotate }) => annotate({ Dest: [1, 'Fit'] }));
    const { pdfDoc } = await buildOutputDocument({ files: [entryFor(bytes, { pageRange: '2,1' })] });
    const saved = await reload(pdfDoc);
    assert.equal(saved.getPage(1).node.Annots().lookup(0).lookup(key('Dest')).get(0), saved.getPage(0).ref);
});

test('a CropBox larger than an unscaled page does not move page text off the page', async () => {
    const source = await PDFDocument.create();
    source.addPage([595.28, 841.89]).setCropBox(-20, -20, 700, 900);
    const { pdfDoc } = await buildOutputDocument({ files: [entryFor(await source.save())] });
    assert.deepEqual(pdfDoc.getPage(0).getCropBox(), { x: 0, y: 0, width: 595.28, height: 841.89 });
});

test('resource names that look like page keys keep their entries', async () => {
    const names = ['P', 'Parent', 'FT', 'T', 'Kids', 'S', 'Subtype', 'Rect'];
    const source = await PDFDocument.create();
    const { context } = source;
    const page = source.addPage();
    const font = context.register(context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' }));
    page.node.set(key('Resources'), context.obj({
        Font: context.register(context.obj(Object.fromEntries(names.map(name => [name, font]))))
    }));
    page.node.set(key('Contents'), context.register(context.stream(`BT ${names.map(name => `/${name} 9 Tf`).join(' ')} ET`)));
    const saved = await reload((await buildOutputDocument({ files: [entryFor(await source.save())] })).pdfDoc);
    const fonts = saved.getPage(0).node.Resources().lookup(key('Font'));
    for (const name of names) assert.equal(fonts.lookup(key(name))?.lookup(key('BaseFont')), key('Helvetica'), name);
});

test('a media rendition keeps its play parameters and clip', async () => {
    const bytes = await twoPages(({ context, annotate }) => annotate({ Subtype: 'Screen', A: { S: 'Rendition', OP: 0,
        R: context.register(context.obj({ Type: 'Rendition', S: 'MR', P: { Type: 'MediaPlayParams', MH: { C: true } },
            C: { S: 'MCD', D: context.register(context.stream('MOVIE')) } })) } }));
    const saved = await reload((await buildOutputDocument({ files: [entryFor(bytes, { pageRange: '1' })] })).pdfDoc);
    const rendition = saved.getPage(0).node.Annots().lookup(0).lookup(key('A')).lookup(key('R'));
    assert.ok(rendition.lookup(key('P')).has(key('MH')));
    assert.ok(decodedStreams(saved).includes('MOVIE'));
});

for (const [view, extra, options] of [['a range', { pageRange: '1' }, {}],
    ['the one-page preview', {}, { preview: true, pageWindow: { from: 0, to: 1 } }]]) {
    test(`a button keeps its appearance without its jump in ${view}`, async () => {
        const bytes = await twoPages(({ context, last, annotate }) => {
            const AP = { N: context.register(context.stream('BUTTON', { Type: 'XObject', Subtype: 'Form' })) };
            annotate({ Subtype: 'Widget', FT: 'Btn', AP, A: { S: 'GoTo', D: [last.ref, 'Fit'] } });
            annotate({ Subtype: 'Widget', FT: 'Btn', AP, A: { S: 'GoTo', D: PDFLib.PDFString.of('missing') } });
            annotate({ Dest: [last.ref, 'Fit'] });
        });
        const saved = await reload((await buildOutputDocument({ files: [entryFor(bytes, extra)], ...options })).pdfDoc);
        const annotations = saved.getPage(0).node.Annots();
        assert.equal(annotations.size(), 2);
        for (const index of [0, 1]) {
            assert.equal(annotations.lookup(index).has(key('A')), false);
            assert.ok(annotations.lookup(index).lookup(key('AP')).lookup(key('N')) instanceof PDFLib.PDFRawStream);
        }
        assert.ok(!decodedStreams(saved).includes('OMITTED'));
    });
}
