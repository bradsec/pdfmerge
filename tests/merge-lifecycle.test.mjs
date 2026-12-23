import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { importApp } from './import-app.mjs';

globalThis.self = globalThis;
await importApp('vendor/pdf-lib.min.js');
globalThis.fontkit = {};
globalThis.localStorage = {};
globalThis.window = {};
const { PDFDocument } = globalThis.PDFLib;
const { convertToPDF, cancelPDFProcessing } = await importApp('pdf-processing.js');
const { selectedFiles, handleFileInputChange, clearResultLink } = await importApp('file-handling.js');

const controls = new Map();
let downloads;
function element() {
    return {
        style: {}, dataset: {}, value: '', checked: false, classList: { add() {}, remove() {} },
        setAttribute() {}, removeAttribute() {}, replaceChildren() {}, remove() {}, focus() {},
        querySelector() { return null; }, querySelectorAll() { return []; },
        addEventListener() {}, append(...children) { this.children = children; },
        appendChild() {}, click() { downloads++; }
    };
}
function control(id) {
    if (!controls.has(id)) controls.set(id, element());
    return controls.get(id);
}
globalThis.document = {
    getElementById: id => id === 'toasts' ? controls.get(id) : control(id),
    body: { appendChild() {}, removeChild() {} }, createElement: element, createElementNS: element,
    createTextNode: element, addEventListener() {}
};

const blank = { name: 'Blank', type: 'blank' };
const source = await PDFDocument.create();
source.addPage([400, 600]);
source.addPage([600, 400]);
const bytes = await source.save();
const pdf = file => ({ name: 'source.pdf', extension: 'pdf', file });
let stream, saved, filename;

beforeEach(() => {
    controls.clear();
    control('image-margin-preset').value = 'default';
    control('paper-size-select').value = 'A4';
    control('output-filename').value = 'first';
    selectedFiles.splice(0, selectedFiles.length, blank);
    downloads = 0;
    saved = filename = null;
    stream = { write(blob) { saved = blob; }, close() {}, abort() {} };
    globalThis.window.showSaveFilePicker = async ({ suggestedName }) => {
        filename = suggestedName;
        return { name: filename, createWritable: async () => stream };
    };
});

test('Merge ignores clicks while an import is pending', async () => {
    const pending = Promise.withResolvers();
    const importing = handleFileInputChange({ target: { files: [
        { name: 'pending.pdf', arrayBuffer: () => pending.promise }
    ] } });
    await convertToPDF();
    pending.reject({ name: 'PasswordException' });
    await importing;
    assert.equal(filename, null);
    assert.deepEqual(selectedFiles, [blank]);
});

test('Merge snapshots the range, rotation, options and list before page validation', async () => {
    const pending = Promise.withResolvers();
    const entry = { ...pdf({ arrayBuffer: async () => { await pending.promise; return bytes.slice().buffer; } }),
        pageRange: '1', rotation: 0 };
    selectedFiles.splice(0, 1, entry);
    const run = convertToPDF();
    entry.pageRange = '2';
    entry.rotation = 90;
    control('paper-size-select').value = 'Letter';
    control('output-filename').value = 'second';
    selectedFiles.push(blank);
    pending.resolve();
    await run;
    const output = await PDFDocument.load(await saved.arrayBuffer());
    const page = output.getPage(0);
    assert.deepEqual([Math.round(page.getWidth()), page.getRotation().angle, output.getPageCount(), filename],
        [595, 0, 1, 'first.pdf']);
    assert.deepEqual(selectedFiles, [blank]);
});

test('partial success removes only the cards that produced pages', async () => {
    const bad = pdf({ async arrayBuffer() { throw new Error('unreadable'); } });
    selectedFiles.push(bad);
    await convertToPDF();
    assert.equal((await PDFDocument.load(await saved.arrayBuffer())).getPageCount(), 1);
    assert.deepEqual(selectedFiles, [bad]);
});

test('Cancel while choosing a location never opens a stream', async () => {
    let opened = false;
    globalThis.window.showSaveFilePicker = async () => {
        cancelPDFProcessing();
        return { createWritable() { opened = true; return stream; } };
    };
    await convertToPDF();
    assert.equal(opened, false);
    assert.deepEqual(selectedFiles, [blank]);
});

test('Cancel while opening a save stream aborts without writing or removing cards', async () => {
    const opening = Promise.withResolvers();
    const pending = Promise.withResolvers();
    const calls = [];
    globalThis.window.showSaveFilePicker = async () => ({
        createWritable() { opening.resolve(); return pending.promise; }
    });
    const run = convertToPDF();
    await opening.promise;
    cancelPDFProcessing();
    pending.resolve({ abort() { calls.push('abort'); }, write() { calls.push('write'); }, close() { calls.push('close'); } });
    await run;
    assert.deepEqual(calls, ['abort']);
    assert.deepEqual(selectedFiles, [blank]);
    assert.equal(downloads, 0);
});

test('Cancel during a write aborts the stream before close', async () => {
    const writing = Promise.withResolvers();
    const pending = Promise.withResolvers();
    const calls = [];
    stream.write = () => { writing.resolve(); return pending.promise; };
    stream.abort = () => calls.push('abort');
    stream.close = () => calls.push('close');
    const run = convertToPDF();
    await writing.promise;
    cancelPDFProcessing();
    pending.resolve();
    await run;
    assert.deepEqual(calls, ['abort']);
    assert.deepEqual(selectedFiles, [blank]);
});

test('Cancel is disabled when the stream starts closing', async () => {
    let disabled;
    stream.close = () => { disabled = control('cancel-button').disabled; };
    await convertToPDF();
    assert.equal(disabled, true);
    assert.equal(selectedFiles.length, 0);
});

test('a failed write reports the error and keeps cards without downloading', async t => {
    const timeout = setTimeout;
    t.mock.method(globalThis, 'setTimeout', (...args) => timeout(...args).unref());
    const host = control('toasts');
    stream.write = () => { throw new Error('disk full'); };
    await convertToPDF();
    assert.equal(downloads, 0);
    assert.deepEqual(selectedFiles, [blank]);
    assert.match(host.children[0].children[1].textContent, /disk full/);
});

test('dismissing the save picker keeps the cards without downloading', async () => {
    globalThis.window.showSaveFilePicker = async () => { throw new DOMException('Dismissed', 'AbortError'); };
    await convertToPDF();
    assert.equal(downloads, 0);
    assert.deepEqual(selectedFiles, [blank]);
});

for (const reason of ['missing', 'refused after a long merge']) {
    test(`download fallback is used when the picker is ${reason}`, async t => {
        t.mock.method(console, 'warn', () => {});
        if (reason === 'missing') delete globalThis.window.showSaveFilePicker;
        else globalThis.window.showSaveFilePicker = async () => {
            throw new DOMException('Must be handling a user gesture', 'SecurityError');
        };
        await convertToPDF();
        assert.equal(downloads, 1);
        assert.equal(selectedFiles.length, 0);
        clearResultLink();
    });
}

test('a cancelled run cannot re-enable Merge during its replacement', async () => {
    const reads = [Promise.withResolvers(), Promise.withResolvers()];
    const started = [Promise.withResolvers(), Promise.withResolvers()];
    let next = 0;
    selectedFiles.splice(0, 1, pdf({ arrayBuffer() {
        started[next].resolve();
        return reads[next++].promise;
    } }));
    const first = convertToPDF();
    await started[0].promise;
    cancelPDFProcessing();
    const second = convertToPDF();
    await started[1].promise;
    reads[0].resolve(bytes.slice().buffer);
    await first;
    const disabled = control('convert-button').disabled;
    cancelPDFProcessing();
    reads[1].resolve(bytes.slice().buffer);
    await second;
    assert.equal(disabled, true);
    assert.equal(control('convert-button').disabled, false);
});

test('the conversion timeout interrupts a long card before save', async t => {
    const entry = { ...pdf(new File([bytes], 'source.pdf')), pageCount: 2, pageRange: Array(101).fill(1).join(',') };
    selectedFiles.splice(0, 1, entry);
    const schedule = setTimeout;
    let expire;
    t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
        if (delay === 60000) expire = callback;
        const timer = schedule(callback, delay, ...args);
        return delay >= 3000 ? timer.unref() : timer;
    });
    const prototype = globalThis.PDFLib.PDFPage.prototype;
    const getCropBox = prototype.getCropBox;
    let started = false;
    t.mock.method(prototype, 'getCropBox', function () {
        if (!started) schedule(expire, 0);
        started = true;
        return getCropBox.call(this);
    });
    await convertToPDF();
    assert.equal(started, true);
    assert.equal(filename, null);
    assert.deepEqual(selectedFiles, [entry]);
    assert.equal(control('convert-button').disabled, false);
});

test('a long card that keeps copying is not stopped by the conversion timeout', async t => {
    selectedFiles.splice(0, 1, { ...pdf(new File([bytes], 'source.pdf')), pageCount: 2, pageRange: Array(501).fill(1).join(',') });
    const { addPage } = PDFDocument.prototype;
    // A fake clock: each page takes 0.2 s, so no batch reaches the limit but the card does.
    let now = 0;
    let deadline = null;
    const schedule = setTimeout;
    const cancel = clearTimeout;
    const limit = {};
    t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
        if (delay !== 60000) return delay >= 3000 ? schedule(callback, delay, ...args).unref() : schedule(() => {
            if (deadline && now >= deadline.at) { const { expire } = deadline; deadline = null; expire(); }
            callback(...args);
        }, delay);
        deadline = { at: now + delay, expire: callback };
        return limit;
    });
    t.mock.method(globalThis, 'clearTimeout', timer => { if (timer === limit) deadline = null; else cancel(timer); });
    t.mock.method(PDFDocument.prototype, 'addPage', function (page) { now += 200; return addPage.call(this, page); });
    await convertToPDF();
    assert.ok(now > 60000);
    assert.ok(saved, 'the merge was stopped');
    assert.equal(selectedFiles.length, 0);
});
