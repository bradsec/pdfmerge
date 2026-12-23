import test from 'node:test';
import assert from 'node:assert/strict';
import { importApp } from './import-app.mjs';

globalThis.self = globalThis;
await importApp('vendor/pdf-lib.min.js');
globalThis.fontkit = {};
globalThis.document = { getElementById: id => ({ checked: false,
    value: { 'paper-size-select': 'A4', 'image-margin-preset': 'default' }[id] ?? '1' }) };
const { PDFLib } = globalThis;
const { PDFDocument } = PDFLib;
const key = PDFLib.PDFName.of;
const { buildOutputDocument } = await importApp('pdf-processing.js');

// Two pages share one Resources dictionary. Page 1 paints I1 and page 2 paints I2.
async function sharedResources(edit = () => {}, firstContent = '/I1 Do') {
    const doc = await PDFDocument.create();
    const { context } = doc;
    const add = (data, dict) => context.register(context.flateStream(data, dict));
    const form = (data, dict = {}) => add(data, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 9, 9], ...dict });
    const xobjects = { I1: form('% SELECTED'), I2: form('% OMITTED') };
    const resources = { XObject: xobjects };
    const resourcesRef = context.nextRef();
    const [first, second] = [doc.addPage(), doc.addPage()];
    first.node.set(key('Contents'), add(firstContent));
    second.node.set(key('Contents'), add('/I2 Do'));
    edit({ context, add, form, xobjects, resources, resourcesRef, first });
    context.assign(resourcesRef, context.obj(resources));
    for (const page of [first, second]) page.node.set(key('Resources'), resourcesRef);
    const file = new File([await doc.save()], 'shared.pdf');
    return pageRange => ({ name: 'shared.pdf', extension: 'pdf', pageRange, file });
}

async function merge(files) {
    const { pdfDoc, failedFiles } = await buildOutputDocument({ files, preview: true });
    assert.deepEqual(failedFiles, []);
    const saved = await PDFDocument.load(await pdfDoc.save());
    const text = saved.context.enumerateIndirectObjects().filter(([, obj]) => obj instanceof PDFLib.PDFRawStream)
        .map(([, stream]) => {
            try { return Buffer.from(PDFLib.decodePDFRawStream(stream).decode()).toString('latin1'); }
            catch { return ''; }
        }).join('\n');
    const names = saved.getPages().map(page =>
        (page.node.Resources().lookup(key('XObject'))?.keys() ?? []).map(name => name.asString()).join());
    return { text, names };
}

test('shared resources keep only what each selected page uses, from one cached source', async () => {
    const card = await sharedResources();
    const entry = card('1');
    let result = await merge([entry]);
    assert.ok(result.text.includes('SELECTED'));
    assert.ok(!result.text.includes('OMITTED'));
    entry.pageRange = '2';
    result = await merge([entry]);
    assert.ok(result.text.includes('OMITTED'));
    assert.ok(!result.text.includes('SELECTED'));
    entry.pageRange = '2,1,1';
    assert.deepEqual((await merge([entry])).names, ['/I2', '/I1', '/I1']);
});

test('a form that shares the page resources does not carry entries of omitted pages', async () => {
    const card = await sharedResources(({ form, xobjects, resourcesRef }) => {
        xobjects.Wrap = form('/I1 Do', { Resources: resourcesRef });
    }, '/Wrap Do');
    const { text } = await merge([card('1')]);
    assert.ok(text.includes('SELECTED'));
    assert.ok(!text.includes('OMITTED'));
});

const uses = {
    'an escaped name': [() => {}, '/I#32 Do'],
    'an escaped resource key': [({ xobjects, form }) => { delete xobjects.I2; xobjects['I#6a'] = form('% OMITTED'); }, '/Ij Do'],
    'a name split between content streams': [({ first, add, context }) =>
        first.node.set(key('Contents'), context.obj([add('q /I'), add('2 Do Q')]))],
    'a nested form without resources': [({ xobjects, form }) => { xobjects.N = form('/I2 Do'); }, '/N Do'],
    'a nested form whose own resources lack the name': [({ xobjects, form }) => {
        xobjects.N = form('/I2 Do', { Resources: { XObject: {} } });
    }, '/N Do'],
    'a tiling pattern': [({ resources, add }) => {
        resources.Pattern = { P1: add('/I2 Do', { Type: 'Pattern', PatternType: 1 }) };
    }, '/Pattern cs /P1 scn'],
    'a Type 3 glyph': [({ resources, add }) => {
        resources.Font = { T3: { Type: 'Font', Subtype: 'Type3', CharProcs: { a: add('/I2 Do') } } };
    }, '/T3 9 Tf'],
    'a soft mask': [({ resources, form }) => {
        resources.ExtGState = { G1: { SMask: { S: 'Alpha', G: form('/I2 Do') } } };
    }, '/G1 gs'],
    'an appearance stream without resources': [({ context, first, form }) => first.node.addAnnot(context.register(
        context.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [1, 1, 9, 9], AP: { N: form('/I2 Do') } })))],
    'a soft mask group without a subtype': [({ resources, add }) => {
        resources.ExtGState = { G1: { SMask: { S: 'Alpha', G: add('/I2 Do') } } };
    }, '/G1 gs'],
    'an appearance stream without a subtype': [({ context, first, add }) => first.node.addAnnot(context.register(
        context.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [1, 1, 9, 9], AP: { N: { On: add('/I2 Do') } } })))],
    'content with an unknown filter': [({ context, first }) => first.node.set(key('Contents'),
        context.register(context.stream('??', { Filter: 'Unknown' })))],
    'content with a predictor': [({ add, first }) => first.node.set(key('Contents'),
        add('??', { DecodeParms: { Predictor: 12, Columns: 1 } }))],
    'an unreadable nested form': [({ context, xobjects }) => {
        xobjects.N = context.register(context.stream('??', { Type: 'XObject', Subtype: 'Form', Filter: 'Unknown' }));
    }, '/N Do']
};
for (const [name, [edit, content]] of Object.entries(uses)) {
    test(`shared resources keep an entry that may be used through ${name}`, async () => {
        const card = await sharedResources(edit, content);
        assert.ok((await merge([card('1')])).text.includes('OMITTED'));
    });
}

test('an unreadable page is reported only when it shares images with an omitted page', async () => {
    const unreadable = ({ context, first }) => first.node.set(key('Contents'),
        context.register(context.stream('??', { Filter: 'Unknown' })));
    const report = async (edit, range) => (await buildOutputDocument({ files: [(await sharedResources(edit))(range)] })).unreadableFiles;
    assert.deepEqual(await report(unreadable, '1'), ['shared.pdf']);
    assert.deepEqual(await report(unreadable, '1,2'), []);
    assert.deepEqual(await report(() => {}, '1'), []);
    const card = await sharedResources(unreadable);
    assert.deepEqual((await buildOutputDocument({ files: [card('1'), card('2')] })).unreadableFiles, [], 'the other card has the page');
    // A malformed omitted page must not fail the file.
    assert.deepEqual(await report(doc => {
        unreadable(doc);
        const { context } = doc;
        const broken = PDFLib.PDFPageLeaf.fromMapWithContext(new Map([[key('Type'), key('Page')], [key('Resources'), context.obj([])]]), context);
        const tree = context.lookup(doc.first.node.get(key('Parent')));
        broken.set(key('Parent'), doc.first.node.get(key('Parent')));
        tree.lookup(key('Kids')).push(context.register(broken));
        tree.set(key('Count'), context.obj(3));
    }, '1'), ['shared.pdf']);
});
