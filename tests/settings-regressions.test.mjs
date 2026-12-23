import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInThisContext } from 'node:vm';
import { importApp } from './import-app.mjs';

const read = (path, encoding = 'utf8') => readFileSync(new URL('../' + path, import.meta.url), encoding);

globalThis.self = globalThis;
await importApp('vendor/pdf-lib.min.js');
globalThis.fontkit = {};
const controls = new Map();
function element(id) {
    if (!controls.has(id)) controls.set(id, {
        id, value: '', checked: false, style: {}, dataset: {}, parentElement: {},
        selectedOptions: [{ textContent: '' }], options: [], classList: new Set(),
        addEventListener() {}, setAttribute() {}, removeAttribute() {}, getAttribute() {},
        closest() {}, after() {}, querySelectorAll: () => [], querySelector: element
    });
    return controls.get(id);
}
const events = {};
globalThis.document = {
    getElementById: id => id === 'output-viewer' ? null : element(id),
    querySelector: element, querySelectorAll: () => [], createElement: element,
    documentElement: element('html'), cookie: '',
    addEventListener(type, listener) { events[type] = listener; }
};
globalThis.window = { matchMedia: () => ({ matches: true, addEventListener() {} }) };
globalThis.MutationObserver = class { observe() {} };
Object.defineProperty(globalThis, 'localStorage', {
    get() { throw new DOMException('Storage disabled', 'SecurityError'); }
});

test('blocked localStorage keeps the system colour preference', async t => {
    t.mock.method(console, 'warn', () => {});
    const theme = t.mock.method(globalThis.document.documentElement, 'setAttribute');
    const click = t.mock.method(element('theme-switcher'), 'addEventListener');
    await importApp('theme.js');
    assert.deepEqual(theme.mock.calls.at(-1).arguments, ['data-theme', 'dark']);
    click.mock.calls[0].arguments[1]();
    assert.match(globalThis.document.cookie, /^theme=light;/);
});

test('blocked localStorage still initializes paper size, watermark and accordion', async t => {
    t.mock.method(console, 'warn', () => {});
    const change = t.mock.method(element('watermark-image'), 'addEventListener');
    const accordion = t.mock.method(element('.settings-accordion'), 'addEventListener');
    t.mock.method(globalThis.window, 'matchMedia', () => ({ matches: false }));
    await importApp('main.js');
    events.DOMContentLoaded();
    assert.equal(element('paper-size-select').value, 'A4');
    assert.ok(change.mock.calls.some(call => call.arguments[0] === 'change'));
    assert.ok(accordion.mock.calls.some(call => call.arguments[0] === 'change'));
});

test('invalid range with no pages dims the prior preview and shows the range note', async t => {
    const { selectedFiles } = await importApp('file-handling.js');
    const { initializeOutputPreview } = await importApp('output-preview.js');
    const doc = await globalThis.PDFLib.PDFDocument.create();
    doc.addPage();
    const file = new File([await doc.save()], 'sample.pdf');
    selectedFiles.push({ file, name: file.name, extension: 'pdf', pageRange: '2', pageCount: 1 });
    const aside = element('output-preview');
    const frame = element('output-preview-pages');
    const note = element('output-preview-note');
    frame.children = ['prior canvas'];
    frame.replaceChildren = (...children) => { frame.children = children; };
    note.hidden = true;
    element('image-margin-preset').value = 'default';
    const ready = Promise.withResolvers();
    aside.removeAttribute = name => { if (name === 'aria-busy') ready.resolve(); };
    t.mock.method(console, 'error', () => {});
    initializeOutputPreview();
    await ready.promise;
    assert.deepEqual(frame.children, ['prior canvas']);
    assert.ok(aside.classList.has('is-stale'));
    assert.equal(note.hidden, false);
    assert.match(note.textContent, /invalid page range/i);
});

for (const [problem, settings] of [
    ['overlap', { 'page-number-start': '1', 'footer-text-template': 'W'.repeat(40) }],
    ['last page number', { 'page-number-start': String(Number.MAX_SAFE_INTEGER), 'footer-text-template': 'x' }]
]) {
    test(`the preview note explains a ${problem} problem`, async t => {
        const { selectedFiles } = await importApp('file-handling.js');
        const { initializeOutputPreview } = await importApp('output-preview.js');
        const fonts = { exports: {} };
        runInThisContext(`(function (exports, module) { ${read('js/vendor/fontkit.umd.min.js')} })`)(fonts.exports, fonts);
        globalThis.fontkit = fonts.exports;
        t.mock.method(globalThis, 'fetch', async path => new Response(read(path, null)));
        t.mock.method(console, 'error', () => {});
        selectedFiles.splice(0, Infinity, ...Array(2).fill({ type: 'blank', name: 'Blank' }));
        for (const id of ['add-page-numbers', 'add-footer-text']) element(id).checked = true;
        const values = { 'page-number-format': '{n}', 'page-number-position': 'bottom-centre',
            'page-number-margin': '8.5', 'footer-text-alignment': 'left', 'footer-margin': '8.5', ...settings };
        for (const [id, value] of Object.entries(values)) element(id).value = value;
        const aside = element('output-preview');
        const note = element('output-preview-note');
        note.textContent = '';
        const ready = Promise.withResolvers();
        aside.removeAttribute = name => { if (name === 'aria-busy') ready.resolve(); };
        initializeOutputPreview();
        await ready.promise;
        assert.match(note.textContent, new RegExp(problem, 'i'));
        assert.ok(aside.classList.has('is-stale'));
    });
}
