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

const card = (bytes, pageRange = '') => ({ name: 'form.pdf', extension: 'pdf', pageRange, file: new File([bytes], 'form.pdf') });
async function merge(...files) {
    const result = await buildOutputDocument({ files });
    assert.deepEqual(result.failedFiles, []);
    return PDFDocument.load(await result.pdfDoc.save());
}
async function sourceForm(edit = () => {}) {
    const doc = await PDFDocument.create();
    const pages = [doc.addPage(), doc.addPage()];
    const form = doc.getForm();
    const name = form.createTextField('person.name');
    name.setText('Ada');
    pages.forEach(page => name.addToPage(page));
    const agree = form.createCheckBox('agree');
    agree.addToPage(pages[0]);
    agree.check();
    const size = form.createRadioGroup('size');
    size.addOptionToPage('S', pages[0]);
    size.addOptionToPage('L', pages[1]);
    size.select('L');
    const secret = form.createTextField('secret');
    secret.setText('OMITTED');
    secret.addToPage(pages[1]);
    // pdf-lib leaves its font out of the form resources, other writers do not.
    form.acroForm.dict.set(key('DR'), doc.context.obj({ Font: { Helvetica: form.getDefaultFont().ref } }));
    edit(doc, form);
    return doc.save();
}

test('merged fields stay fillable and keep their values', async () => {
    const merged = await merge(card(await sourceForm()));
    const form = merged.getForm();
    assert.deepEqual(form.getFields().map(field => field.getName()), ['person_name', 'agree', 'size', 'secret']);
    const name = form.getTextField('person_name');
    assert.equal(name.getText(), 'Ada');
    assert.equal(name.acroField.getWidgets().length, 2, 'both widgets still share one value');
    assert.equal(form.getCheckBox('agree').isChecked(), true);
    name.setText('Grace');
    form.updateFieldAppearances(await merged.embedFont(PDFLib.StandardFonts.Helvetica));
    assert.equal((await PDFDocument.load(await merged.save())).getForm().getTextField('person_name').getText(), 'Grace');
});

test('a page range keeps only the fields and choices on its pages', async () => {
    const merged = await merge(card(await sourceForm(), '1'));
    const form = merged.getForm();
    assert.deepEqual(form.getFields().map(field => field.getName()), ['person_name', 'agree', 'size']);
    assert.equal(form.getRadioGroup('size').getSelected(), undefined);
    assert.equal(merged.context.enumerateIndirectObjects().filter(([, obj]) => obj instanceof PDFLib.PDFPageLeaf).length, 1);
    assert.ok(!merged.context.enumerateIndirectObjects().some(([, obj]) =>
        obj instanceof PDFLib.PDFDict && obj.lookup(key('V'))?.decodeText?.() === 'OMITTED'));
});

test('equal field names in two files keep separate values', async () => {
    const other = await sourceForm((doc, form) => form.getTextField('person.name').setText('Bob'));
    const form = (await merge(card(await sourceForm()), card(other))).getForm();
    assert.equal(form.getTextField('person_name').getText(), 'Ada');
    assert.equal(form.getTextField('person_name_2').getText(), 'Bob');
    // Each file brings its own font, so every text style must name one that exists.
    const fonts = form.acroForm.dict.lookup(key('DR')).lookup(key('Font'));
    for (const name of ['person_name', 'person_name_2']) {
        const style = form.getTextField(name).acroField.getWidgets()[0].getDefaultAppearance()
            ?? form.getTextField(name).acroField.getDefaultAppearance();
        assert.ok(fonts.lookup(key(/\/(\S+)\s+\S+\s+Tf/.exec(style)[1])), style);
    }
});

test('a repeated page repeats its fields with one shared value', async () => {
    const form = (await merge(card(await sourceForm(), '1,1'))).getForm();
    assert.equal(form.getTextField('person_name').acroField.getWidgets().length, 2);
});

test('signatures and damaged fields do not become fields or fail the merge', async t => {
    t.mock.method(console, 'warn', () => {});
    const bytes = await sourceForm(doc => {
        const { context } = doc;
        const page = doc.getPage(0);
        for (const extra of [{ FT: 'Sig', T: PDFLib.PDFString.of('sig') }, { FT: 'Tx', T: 5 }, { FT: 'Btn', T: PDFLib.PDFString.of('odd'), AP: 5 }]) {
            page.node.addAnnot(context.register(context.obj({ Type: 'Annot', Subtype: 'Widget', Rect: [1, 1, 9, 9], ...extra })));
        }
    });
    const merged = await merge(card(bytes, '1'));
    const names = merged.getForm().getFields().map(field => field.getName());
    assert.ok(names.includes('person_name') && !names.includes('sig'));
    assert.equal(merged.getPage(0).node.Annots().size(), 6);
});

test('files without a form get none', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    assert.equal((await merge(card(await doc.save()))).catalog.has(key('AcroForm')), false);
});

const { PDFString } = PDFLib;
// Fields written directly, as pdf-lib's own form API cannot produce these.
async function rawForm(fields, formKeys = {}) {
    const doc = await PDFDocument.create();
    const page = doc.addPage();
    const { context } = doc;
    const refs = fields.map(({ widgets, ...field }) => {
        const ref = context.nextRef();
        const kids = (widgets ?? [{}]).map(widget => context.register(context.obj({
            Type: 'Annot', Subtype: 'Widget', Rect: [1, 1, 90, 20], Parent: ref, ...widget })));
        kids.forEach(kid => page.node.addAnnot(kid));
        context.assign(ref, context.obj({ ...field, Kids: kids }));
        return ref;
    });
    doc.catalog.set(key('AcroForm'), context.obj({ Fields: refs, ...formKeys }));
    return doc.save();
}
const fieldsOf = doc => {
    const fields = doc.catalog.lookup(key('AcroForm')).lookup(key('Fields'));
    return fields.asArray().map(ref => doc.context.lookup(ref));
};

test('fields are redrawn by the viewer only when every file asks for that', async () => {
    const asks = await rawForm([{ FT: 'Tx', T: PDFString.of('a') }], { NeedAppearances: true });
    const plain = await rawForm([{ FT: 'Tx', T: PDFString.of('b') }]);
    const flag = async (...files) => (await merge(...files)).catalog.lookup(key('AcroForm')).has(key('NeedAppearances'));
    assert.equal(await flag(card(asks)), true);
    assert.equal(await flag(card(asks), card(plain)), false);
    assert.equal(await flag(card(plain), card(asks)), false);
});

test('a checked box without an appearance stays checked', async () => {
    const [field] = fieldsOf(await merge(card(await rawForm([{ FT: 'Btn', T: PDFString.of('box'), V: 'Yes', widgets: [{ AS: 'Yes' }] }]))));
    assert.equal(field.lookup(key('V')), key('Yes'));
});

test('settings of one widget do not become settings of its field', async () => {
    const [field] = fieldsOf(await merge(card(await rawForm([{ FT: 'Tx', T: PDFString.of('t'), V: PDFString.of('current'),
        DA: PDFString.of('/F 8 Tf'), Q: 0, widgets: [{ DA: PDFString.of('/F 30 Tf'), Q: 2, V: PDFString.of('stale') }, {}] }]))));
    assert.equal(field.lookup(key('V')).decodeText(), 'current');
    assert.equal(field.lookup(key('DA')).decodeText(), '/F 8 Tf');
    assert.equal(field.lookup(key('Q')).asNumber(), 0);
    const [own, other] = field.lookup(key('Kids')).asArray().map(ref => field.context.lookup(ref));
    assert.equal(own.lookup(key('DA')).decodeText(), '/F 30 Tf');
    assert.equal(own.lookup(key('Q')).asNumber(), 2);
    assert.ok(!own.has(key('V')) && !other.has(key('DA')) && !other.has(key('Q')));
});

test('buttons cannot submit, reset, import or script the fields of other files', async () => {
    const actions = [{ S: 'SubmitForm', F: PDFString.of('https://a.example/x') }, { S: 'ResetForm' }, { S: 'ImportData' },
        { S: 'JavaScript', JS: PDFString.of('x') }, { S: 'URI', URI: PDFString.of('https://a.example/') }];
    const merged = await merge(card(await rawForm(actions.map((A, i) => ({ FT: 'Btn', T: PDFString.of(`b${i}`), widgets: [{ A }] })))));
    const kept = merged.getPage(0).node.Annots().asArray().map(ref => merged.context.lookup(ref).lookup(key('A'))?.lookup(key('S')));
    assert.deepEqual(kept, [undefined, undefined, undefined, undefined, key('URI')]);
});

test('text styles are escaped and never use the font of another file', async () => {
    const style = String.raw`/Helv 0 Tf 0 g % \)`;
    const first = await rawForm([{ FT: 'Tx', T: PDFString.of('a'), DA: PDFString.of(style) }]);
    const second = await rawForm([{ FT: 'Tx', T: PDFString.of('b'), DA: PDFString.of('/Helv 9 Tf') }],
        { DR: { Font: { Helv: { Type: 'Font', Subtype: 'Type1', BaseFont: 'Courier' } } } });
    const merged = await merge(card(first), card(second));
    const [a, b] = fieldsOf(merged).map(field => field.lookup(key('DA')).decodeText());
    const fonts = merged.catalog.lookup(key('AcroForm')).lookup(key('DR')).lookup(key('Font'));
    assert.equal(a, '/Helv 0 Tf 0 g % )');
    assert.equal(b, '/Helv_2 9 Tf');
    assert.ok(!fonts.has(key('Helv')) && fonts.has(key('Helv_2')));
});

test('a field whose type and value are only on its widget is kept', async () => {
    const [field] = fieldsOf(await merge(card(await rawForm([{ T: PDFString.of('n'), widgets: [{ FT: 'Tx', V: PDFString.of('typed') }] }]))));
    assert.equal(field.lookup(key('FT')), key('Tx'));
    assert.equal(field.lookup(key('V')).decodeText(), 'typed');
});

test('no annotation keeps a script, but a script that only opens a page becomes a link', async () => {
    const script = text => ({ S: 'JavaScript', JS: PDFString.of(text) });
    const open = 'app.launchURL("https://a.example/x?y=1", true);';
    const actions = [script(open), script(`${open} this.getField("who")`), script('app.launchURL("https://a.example/" + this.getField("who").value)'),
        script('app.launchURL("javascript:x")'), { S: 'Rendition', OP: 0, JS: PDFString.of('x') }];
    const doc = await PDFDocument.create();
    const page = doc.addPage();
    for (const A of actions) page.node.addAnnot(doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [1, 1, 9, 9], A })));
    const merged = await merge(card(await doc.save()));
    const kept = merged.getPage(0).node.Annots().asArray().map(ref => merged.context.lookup(ref).lookup(key('A')));
    assert.equal(kept[0].lookup(key('S')), key('URI'));
    assert.equal(kept[0].lookup(key('URI')).decodeText(), 'https://a.example/x?y=1');
    assert.deepEqual(kept.slice(1, 4), [undefined, undefined, undefined]);
    assert.ok(!kept[4].has(key('JS')));
});

test('a text style cannot break out of its string', async () => {
    const DA = PDFLib.PDFHexString.fromText('/F 9 Tf \u0129 /Injected (x) \u0128');
    const [field] = fieldsOf(await merge(card(await rawForm([{ FT: 'Tx', T: PDFString.of('t'), DA, widgets: [{ DA }] }]))));
    const [widget] = field.lookup(key('Kids')).asArray().map(ref => field.context.lookup(ref));
    for (const dict of [field, widget]) {
        assert.ok(!dict.has(key('Injected')));
        assert.equal(dict.lookup(key('DA')).decodeText(), '/F 9 Tf ? /Injected (x) ?');
    }
});
