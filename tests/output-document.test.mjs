import { importApp } from './import-app.mjs';
import { readFileSync } from 'node:fs';
import { runInThisContext } from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

const vendor = { exports: {} };
const loadVendor = runInThisContext(`(function (exports, module) { ${readFileSync(new URL('../js/vendor/pdf-lib.min.js', import.meta.url), 'utf8')} })`);
loadVendor(vendor.exports, vendor);
globalThis.PDFLib = vendor.exports;
const { PDFLib } = globalThis;
globalThis.fontkit = {};
let removeMetadata = true;
const imageControls = new Map();
for (const side of ['top', 'right', 'bottom', 'left']) {
    imageControls.set(`image-margin-${side}`, { value: '19', setAttribute() {} });
    imageControls.set(`image-margin-${side}-error`, { id: `image-margin-${side}-error`, hidden: true });
}
imageControls.set('image-margin-preset', { value: 'default' });
globalThis.document = { getElementById: id => imageControls.get(id) ??
    ({ checked: id === 'remove-metadata' ? removeMetadata : false,
        value: id === 'paper-size-select' ? 'A4' : '1' }) };

const { buildOutputDocument, validateImageMargins } = await importApp('pdf-processing.js');

test('custom image margin validation shows inline errors and ignores unused custom values', () => {
    const preset = imageControls.get('image-margin-preset');
    const top = imageControls.get('image-margin-top');
    const error = imageControls.get('image-margin-top-error');
    preset.value = 'custom';
    top.value = '8.25';
    assert.equal(validateImageMargins(), false);
    assert.equal(error.hidden, false);
    top.value = '8.5';
    assert.equal(validateImageMargins(), true);
    assert.equal(error.hidden, true);
    top.value = 'invalid';
    preset.value = 'default';
    assert.equal(validateImageMargins(), true);
    assert.equal(error.hidden, true);
    top.value = '19';
});

test('remove metadata clears output Info and catalog Metadata when on, and preserves defaults when off', async () => {
    const keys = ['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer', 'CreationDate', 'ModDate'];
    const create = vendor.exports.PDFDocument.create;
    let metadataRef;
    vendor.exports.PDFDocument.create = async (...args) => {
        const doc = await create(...args);
        metadataRef = doc.context.register(doc.context.stream('<xmp/>'));
        doc.catalog.set(vendor.exports.PDFName.of('Metadata'), metadataRef);
        return doc;
    };
    try {
        for (const enabled of [true, false]) {
            removeMetadata = enabled;
            const { pdfDoc } = await buildOutputDocument({ files: [{ type: 'blank', name: 'Blank' }] });
            assert.equal(pdfDoc.context.enumerateIndirectObjects().some(([ref]) => ref === metadataRef), !enabled);
            const bytes = await pdfDoc.save();
            const saved = await vendor.exports.PDFDocument.load(bytes, { updateMetadata: false });
            const info = saved.context.lookup(saved.context.trailerInfo.Info);
            for (const key of keys) {
                assert.equal(info.has(vendor.exports.PDFName.of(key)), !enabled &&
                    ['Creator', 'Producer', 'CreationDate', 'ModDate'].includes(key), `${key}, enabled=${enabled}`);
            }
            assert.equal(saved.catalog.has(vendor.exports.PDFName.of('Metadata')), !enabled);
        }
    } finally {
        vendor.exports.PDFDocument.create = create;
    }
});

test('preview stops after two output pages while the full build keeps all pages', async () => {
    const files = Array.from({ length: 3 }, (_, index) => ({ type: 'blank', name: `Blank ${index + 1}` }));
    const preview = await buildOutputDocument({ files, maxPages: 2 });
    const full = await buildOutputDocument({ files });
    assert.equal(preview.pdfDoc.getPageCount(), 2);
    assert.deepEqual(preview.pageFiles, ['', '']);
    assert.equal(full.pdfDoc.getPageCount(), 3);
});

test('repeated PDF pages own their content transforms and overlays', async () => {
    const source = await vendor.exports.PDFDocument.create();
    source.addPage([612, 792]).drawRectangle({ x: 10, y: 10, width: 50, height: 50 });
    const bytes = await source.save();
    const entry = pageRange => ({ name: 'source.pdf', extension: 'pdf', pageRange,
        file: { arrayBuffer: async () => bytes.slice().buffer } });
    const single = await buildOutputDocument({ files: [entry('1')] });
    const repeated = await buildOutputDocument({ files: [entry('1,1')] });
    const expected = single.pdfDoc.getPage(0).node.Contents().size();
    const [first, second] = repeated.pdfDoc.getPages();
    assert.deepEqual([first.node.Contents().size(), second.node.Contents().size()], [expected, expected]);
    first.drawRectangle({ x: 0, y: 0, width: 5, height: 5 });
    assert.equal(second.node.Contents().size(), expected);
});

test('resized cropped pages center and clip source content before later overlays', async () => {
    const source = await vendor.exports.PDFDocument.create();
    const page = source.addPage([612, 792]);
    page.setCropBox(100, 100, 300, 200);
    page.drawRectangle({ x: 10, y: 10, width: 50, height: 50 });
    const bytes = await source.save();
    const entry = { name: 'crop.pdf', extension: 'pdf', file: { arrayBuffer: async () => bytes.slice().buffer } };
    const { pdfDoc } = await buildOutputDocument({ files: [entry] });
    const output = pdfDoc.getPage(0);
    const box = output.getCropBox();
    const media = output.getMediaBox();
    assert.deepEqual(box, media);
    assert.equal(box.width, 841.89105);
    assert.ok(Math.abs(box.height - 595.2765) < 0.001);
    const transform = output.__pdfmergeWatermarkTransform;
    assert.ok(transform);
    assert.ok(Math.abs(transform.scale - Math.min(box.width / 300, box.height / 200)) < 0.001);
    assert.ok(Math.abs(transform.translateX + 100 * transform.scale - (box.width - 300 * transform.scale) / 2) < 1);
    assert.ok(Math.abs(transform.translateY + 100 * transform.scale - (box.height - 200 * transform.scale) / 2) < 1);
    const contents = Array.from({ length: output.node.Contents().size() }, (_, index) =>
        pdfDoc.context.lookup(output.node.Contents().get(index)));
    const streams = contents.map(stream => stream.getContentsString());
    const clipIndex = streams.findIndex(stream => stream.includes(' W\n') || stream.includes('W\n'));
    const sourceIndex = contents.findIndex(stream => stream instanceof vendor.exports.PDFRawStream);
    assert.ok(clipIndex >= 0 && clipIndex < sourceIndex, 'clip precedes source content');
    assert.ok(streams[clipIndex].includes('100 100 300 200 re\nW\nn'), 'clip uses the source CropBox');
    assert.ok(streams[sourceIndex + 1].includes('Q'), 'clip closes after source content');
    const before = output.node.Contents().size();
    output.drawRectangle({ x: 0, y: 0, width: 5, height: 5 });
    assert.equal(output.node.Contents().size(), before, 'later overlay uses its own stream');
    assert.ok(contents.slice(sourceIndex + 2).some(stream => stream.getContentsString().includes('0 5 l')),
        'later overlay is outside the source clip');
});

test('crop geometry controls orientation and target-sized crops still clip', async () => {
    for (const [media, crop, landscape] of [
        [[612, 792], [10, 20, 500, 200], true],
        [[800, 900], [50, 50, 595.2765, 841.89105], false]
    ]) {
        const source = await vendor.exports.PDFDocument.create();
        const page = source.addPage(media);
        page.setCropBox(...crop);
        page.drawRectangle({ x: 1, y: 1, width: 2, height: 2 });
        if (landscape) {
            page.node.set(vendor.exports.PDFName.of('Contents'), page.node.Contents().get(0));
        }
        const bytes = await source.save();
        const entry = { name: 'crop.pdf', extension: 'pdf', file: { arrayBuffer: async () => bytes.slice().buffer } };
        const { pdfDoc } = await buildOutputDocument({ files: [entry] });
        const output = pdfDoc.getPage(0);
        assert.equal(output.getWidth() > output.getHeight(), landscape);
        assert.deepEqual(output.getCropBox(), output.getMediaBox());
        const streams = Array.from({ length: output.node.Contents().size() }, (_, index) =>
            pdfDoc.context.lookup(output.node.Contents().get(index)).getContentsString());
        assert.ok(streams.some(stream => stream.includes('W\n')), 'crop clip is present');
    }
});

const { previewStatusText, clampPreviewPage, previewScale } = await importApp('output-preview.js');

test('preview status names the page shown and the merged total when known', () => {
    assert.equal(previewStatusText(3, 150), 'Page 3 of 150');
    assert.equal(previewStatusText(1, null), 'Page 1');
    assert.equal(previewStatusText(0, 5), '');
});

test('preview page stays within the document', () => {
    assert.equal(clampPreviewPage(0, 10), 1);
    assert.equal(clampPreviewPage(11, 10), 10);
    assert.equal(clampPreviewPage(4.7, 10), 4);
    assert.equal(clampPreviewPage(Number.NaN, 10), 1);
    assert.equal(clampPreviewPage(25, null), 25);
});

test('preview scale fits the paper long side, so orientation does not change scale', () => {
    assert.equal(previewScale(421, [595, 842]), 0.5);
    assert.equal(previewScale(421, [842, 595]), 0.5);
});

async function makePdfEntry(name, sizes) {
    const doc = await vendor.exports.PDFDocument.create();
    sizes.forEach(size => doc.addPage(size));
    const bytes = await doc.save();
    return { type: 'file', name, extension: 'pdf', pageCount: sizes.length,
        file: { arrayBuffer: async () => bytes.slice().buffer } };
}

const isLandscape = page => page.getWidth() > page.getHeight();

test('a page window builds the same pages the full build has at those positions', async () => {
    const portrait = [595, 842];
    const landscape = [842, 595];
    const pdf = await makePdfEntry('long.pdf', [portrait, landscape, portrait, landscape, portrait]);
    const files = [{ type: 'blank', name: 'Blank' }, pdf, { type: 'blank', name: 'Blank' }];
    const full = await buildOutputDocument({ files });
    assert.equal(full.pdfDoc.getPageCount(), 7);
    for (let index = 0; index < 7; index++) {
        const slice = await buildOutputDocument({ files, pageWindow: { from: index, to: index + 1 } });
        assert.equal(slice.pdfDoc.getPageCount(), 1, `page ${index + 1}`);
        assert.equal(slice.firstPageIndex, index);
        assert.equal(isLandscape(slice.pdfDoc.getPage(0)), isLandscape(full.pdfDoc.getPage(index)), `page ${index + 1}`);
        assert.deepEqual(slice.pageFiles, [full.pageFiles[index]]);
    }
});

test('a page window honours page ranges, including reordered and repeated pages', async () => {
    const pdf = await makePdfEntry('ranged.pdf', [[595, 842], [842, 595], [595, 842]]);
    pdf.pageRange = '2,1,2';
    const slice = await buildOutputDocument({ files: [pdf], pageWindow: { from: 2, to: 3 } });
    assert.equal(slice.pdfDoc.getPageCount(), 1);
    assert.ok(isLandscape(slice.pdfDoc.getPage(0)));
});

async function pdfCard(doc, pageRange = '') {
    const bytes = await doc.save();
    return { name: 'sample.pdf', extension: 'pdf', pageRange, file: new File([bytes], 'sample.pdf') };
}

test('a run keeps the original paper, rotation, range and metadata setting across reads', async () => {
    const doc = await PDFLib.PDFDocument.create();
    doc.addPage([400, 600]);
    doc.addPage([600, 400]);
    const card = await pdfCard(doc, '1');
    removeMetadata = true;
    const run = buildOutputDocument({ files: [card, { type: 'blank', name: 'Blank' }] });
    card.rotation = 90;
    card.pageRange = '2';
    imageControls.set('paper-size-select', { value: 'Letter' });
    removeMetadata = false;
    try {
        const { pdfDoc } = await run;
        assert.deepEqual(pdfDoc.getPages().map(p => [Math.round(p.getWidth()), p.getRotation().angle]), [[595, 0], [595, 0]]);
        assert.equal(pdfDoc.getInfoDict().has(PDFLib.PDFName.of('Producer')), false);
    } finally {
        imageControls.delete('paper-size-select');
        removeMetadata = true;
    }
});

test('metadata removal covers nested dictionaries and streams and sweeps their private data', async () => {
    const source = await PDFLib.PDFDocument.create();
    const page = source.addPage();
    const c = source.context;
    const privateData = { Metadata: c.register(c.stream('XMP')), PieceInfo: { App: c.register(c.stream('private')) } };
    page.node.set(PDFLib.PDFName.of('Contents'), c.register(c.stream('/Image Do /Metadata Do')));
    page.node.set(PDFLib.PDFName.of('Resources'), c.obj({ ...privateData,
        XObject: { Image: c.register(c.stream('data', { ...privateData, Type: 'XObject', Subtype: 'Image' })),
            Metadata: c.register(c.stream('logo', { Type: 'XObject', Subtype: 'Image' })) } }));
    const entry = await pdfCard(source);
    try {
        for (const enabled of [false, true]) {
            removeMetadata = enabled;
            const { pdfDoc } = await buildOutputDocument({ files: [entry] });
            const saved = await PDFLib.PDFDocument.load(await pdfDoc.save());
            const resources = saved.getPage(0).node.Resources();
            const stream = resources.lookup(PDFLib.PDFName.of('XObject')).lookup(PDFLib.PDFName.of('Image'));
            assert.ok(resources.lookup(PDFLib.PDFName.of('XObject')).has(PDFLib.PDFName.of('Metadata')), 'an image may be named Metadata');
            for (const dict of [resources, stream.dict]) {
                for (const key of ['Metadata', 'PieceInfo']) assert.equal(dict.has(PDFLib.PDFName.of(key)), !enabled);
            }
            const data = saved.context.enumerateIndirectObjects().filter(([, obj]) => obj instanceof PDFLib.PDFRawStream)
                .map(([, obj]) => Buffer.from(PDFLib.decodePDFRawStream(obj).decode()).toString());
            assert.equal(data.includes('XMP'), !enabled);
            assert.equal(data.includes('private'), !enabled);
        }
    } finally {
        removeMetadata = true;
    }
});

test('resizing clips to the media and crop intersection and drops invisible annotations', async () => {
    const doc = await PDFLib.PDFDocument.create();
    for (const crop of [null, [0, 0, 400, 400], [0, 0, 400, 470], [100, 0, 400, 400]]) {
        const page = doc.addPage([400, 400]);
        if (crop) page.setCropBox(...crop);
        page.drawRectangle({ x: 20, y: 410, width: 40, height: 30 });
        page.node.addAnnot(doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Square', Rect: [10, 410, 50, 430] })));
    }
    const { pdfDoc } = await buildOutputDocument({ files: [await pdfCard(doc)] });
    const saved = await PDFLib.PDFDocument.load(await pdfDoc.save());
    assert.equal(saved.getPageCount(), 4);
    for (const [i, page] of saved.getPages().entries()) {
        const streams = page.node.Contents().asArray().map(ref =>
            Buffer.from(PDFLib.decodePDFRawStream(saved.context.lookup(ref)).decode()).toString()).join('\n');
        assert.ok(streams.includes(i === 3 ? '100 0 300 400 re\nW' : '0 0 400 400 re\nW'));
        assert.equal(page.node.Annots()?.size() ?? 0, 0);
    }
});

test('UserUnit is normalized alongside duplex padding', async () => {
    const doc = await PDFLib.PDFDocument.create();
    doc.addPage([300, 400]).node.set(PDFLib.PDFName.of('UserUnit'), doc.context.obj(2));
    imageControls.set('duplex-padding', { checked: true });
    try {
        const { pdfDoc } = await buildOutputDocument({ files: [await pdfCard(doc), { type: 'blank', name: 'Blank' }] });
        const pages = pdfDoc.getPages();
        assert.equal(pages.length, 3);
        assert.deepEqual(pages.map(p => p.getWidth() * (p.node.lookup(PDFLib.PDFName.of('UserUnit'))?.asNumber() ?? 1)),
            Array(3).fill(pages[1].getWidth()));
    } finally {
        imageControls.delete('duplex-padding');
    }
});

for (const problem of ['overlap', 'last page number']) {
    test(`page text rejects ${problem} after laying out the selected pages`, async t => {
        const fonts = { exports: {} };
        runInThisContext(`(function (exports, module) { ${readFileSync(new URL('../js/vendor/fontkit.umd.min.js', import.meta.url), 'utf8')} })`)(fonts.exports, fonts);
        const oldFontkit = globalThis.fontkit;
        globalThis.fontkit = fonts.exports;
        t.mock.method(globalThis, 'fetch', async path => new Response(readFileSync(new URL('../' + path, import.meta.url))));
        const settings = {
            'add-page-numbers': true, 'page-number-format': '{n}', 'page-number-position': 'bottom-centre',
            'page-number-start': problem === 'overlap' ? '1' : String(Number.MAX_SAFE_INTEGER),
            'add-footer-text': problem === 'overlap', 'footer-text-template': 'W'.repeat(40),
            'footer-text-alignment': 'left', 'footer-margin': '8.5', 'page-number-margin': '8.5'
        };
        for (const [id, value] of Object.entries(settings)) imageControls.set(id, { checked: value === true, value });
        try {
            const files = Array(3).fill({ type: 'blank', name: 'Blank' });
            await assert.rejects(buildOutputDocument({ files }), new RegExp(problem, 'i'));
        } finally {
            globalThis.fontkit = oldFontkit;
            for (const id of Object.keys(settings)) imageControls.delete(id);
        }
    });
}

test('a damaged Annots entry does not fail an unscaled page', async () => {
    const doc = await PDFLib.PDFDocument.create();
    doc.addPage([595.28, 841.89]).node.set(PDFLib.PDFName.of('Annots'), doc.context.register(doc.context.obj({})));
    const { pdfDoc, failedFiles } = await buildOutputDocument({ files: [await pdfCard(doc)] });
    assert.deepEqual(failedFiles, []);
    assert.equal(pdfDoc.getPageCount(), 1);
});
