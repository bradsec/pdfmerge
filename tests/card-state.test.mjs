import test from 'node:test';
import assert from 'node:assert/strict';
import { importApp } from './import-app.mjs';

globalThis.self = globalThis;
await importApp('vendor/pdf-lib.min.js');
const { PDFDocument, PDFName } = globalThis.PDFLib;
const { handleFileInputChange, selectedFiles, resetFiles, validatePageRanges } = await importApp('file-handling.js');
const { DOMCache } = await importApp('dom-cache.js');

class Element extends EventTarget {
    dataset = {};
    style = { setProperty() {}, removeProperty() {} };
    classList = { add() {}, remove() {} };
    children = [];
    attributes = {};
    isConnected = true;
    setAttribute(key, value) { this.attributes[key] = value; }
    getAttribute(key) { return this.attributes[key]; }
    removeAttribute(key) { delete this.attributes[key]; }
    append(...nodes) { this.children.push(...nodes.filter(node => typeof node !== 'string')); }
    appendChild(node) { this.append(node); }
    after() {}
    prepend(node) { this.children.unshift(node); }
    replaceChildren() { this.children = []; }
    focus() {}
    contains() { return false; }
    remove() { this.isConnected = false; }
    getBoundingClientRect() { return { top: 0, left: 0 }; }
    querySelector(selector) {
        for (const node of this.children) {
            if ('.' + node.className === selector) return node;
            const match = node.querySelector(selector);
            if (match) return match;
        }
        return null;
    }
}

const list = new Element();
list.querySelectorAll = () => list.children.filter(card => card.isConnected);
list.appendChild = node => {
    list.children = list.children.filter(card => card !== node);
    list.append(...(node.id ? [node] : node.children));
};
const timers = [];
globalThis.document = {
    getElementById: id => id === 'toasts' ? null : id === 'selected-files-list' ? list :
        list.children.find(card => card.id === id && card.isConnected) ?? new Element(),
    querySelector: () => list, addEventListener() {},
    createElement: () => new Element(), createElementNS: () => new Element(),
    createDocumentFragment: () => new Element()
};
globalThis.window = { matchMedia: () => ({ matches: true }), setTimeout: callback => timers.push(callback) };
globalThis.CSS = { escape: id => id };
globalThis.requestAnimationFrame = callback => callback();
globalThis.Image = class { set src(value) { this.onload(); } };

const add = (...files) => handleFileInputChange({ target: { files } });
const image = name => new File(['image'], name + '.png');
test.afterEach(() => {
    resetFiles();
    list.children = [];
    timers.length = 0;
    DOMCache.cache.clear();
});

test('equal file properties do not share PDF page counts', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    const one = await doc.save();
    doc.addPage();
    const two = await doc.save();
    const padded = new Uint8Array(two.length).fill(32);
    padded.set(one);
    for (const [index, bytes] of [padded, two].entries()) {
        const file = new File([bytes], 'report.pdf', { lastModified: 123 });
        selectedFiles.push({ extension: 'pdf', file, pageRange: String(index + 1) });
        assert.equal(await validatePageRanges(), null);
    }
});

test('range validation rejects a repeated page tree node before counting pages', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage();
    doc.catalog.Pages().lookup(PDFName.of('Kids')).push(page.ref);
    const file = new File([await doc.save()], 'repeated.pdf');
    selectedFiles.push({ extension: 'pdf', file, pageRange: '1' });
    assert.equal((await validatePageRanges())?.reason, 'Could not read PDF page count');
});

test('reset during PDF card rendering leaves no live image URLs', async t => {
    const doc = await PDFDocument.create();
    doc.addPage();
    const bytes = await doc.save();
    const live = new Set();
    t.mock.method(URL, 'createObjectURL', file => { live.add(file.name); return file.name; });
    t.mock.method(URL, 'revokeObjectURL', url => live.delete(url));
    let reads = 0;
    const pdf = { name: 'first.pdf', async arrayBuffer() {
        if (++reads !== 2) throw new Error('PDF preview unavailable');
        resetFiles();
        return bytes.buffer;
    } };
    await add(pdf, image('next'));
    assert.ok(reads >= 2);
    assert.equal(selectedFiles.length, 0);
    assert.equal(live.size, 0);
});

test('deleting a card releases its DOM cache entry', async () => {
    await add(image('one'));
    const [card] = list.children;
    card.querySelector('.delete-file-button').dispatchEvent(new Event('click'));
    assert.equal(selectedFiles.length, 0);
    assert.equal(DOMCache.cache.has(card.id), false);
});

for (const [clicks, expected] of [['AA', 'BCDA'], ['AB', 'CDAB']]) {
    test(`rapid order clicks ${clicks} move only the clicked cards`, async () => {
        await add(...Array.from('ABCD', image));
        for (const name of clicks) {
            const index = selectedFiles.findIndex(entry => entry.name === name + '.png');
            list.children[index].querySelector('.order-number').dispatchEvent(new Event('click'));
        }
        while (timers.length) timers.shift()();
        assert.equal(selectedFiles.map(entry => entry.name[0]).join(''), expected);
    });
}

test('click reorder respects a sort still rendering its cards', async () => {
    await add(...Array.from('ABCD', image));
    list.children[1].querySelector('.order-number').dispatchEvent(new Event('click'));
    selectedFiles.reverse();
    while (timers.length) timers.shift()();
    assert.equal(selectedFiles.map(entry => entry.name[0]).join(''), 'DCAB');
});
