import test from 'node:test';
import assert from 'node:assert/strict';
import { importApp } from './import-app.mjs';

globalThis.self = globalThis;
await importApp('vendor/pdf-lib.min.js');
const controls = new Map();
function control(id, value = '') {
    const listeners = new Map();
    const node = {
        id, value, checked: false, hidden: false, isConnected: true,
        tagName: id === 'watermark-type' || id === 'watermark-position' ? 'SELECT' : 'INPUT',
        options: [], labels: [], style: {},
        addEventListener(type, listener) { listeners.set(type, [...(listeners.get(type) ?? []), listener]); },
        dispatchEvent(event) { return Promise.all((listeners.get(event.type) ?? []).map(listener => listener.call(this, event))); },
        after() {}
    };
    controls.set(id, node);
    return node;
}

const type = control('watermark-type', 'image');
const position = control('watermark-position', 'middle-centre');
const tiled = control('watermark-tiled');
const margin = control('watermark-margin', '8.5');
const marginRow = { hidden: true };
margin.closest = () => marginRow;
const imageRows = [marginRow];
const textRows = [{ hidden: false }];
control('add-watermark');
control('watermark-image-width', '30');
const imageInput = control('watermark-image');
const status = control('watermark-image-status');
const group = {
    isConnected: true, style: {},
    querySelectorAll(selector) { return selector === '.watermark-image-only' ? imageRows : textRows; }
};
globalThis.document = {
    getElementById: id => controls.get(id),
    querySelector: selector => selector === '.watermark-group' ? group : null,
    createElement: () => ({ setAttribute() {}, append() {}, querySelector: () => null })
};
globalThis.CSS = { escape: value => value };
globalThis.localStorage = { getItem: () => null, setItem() {} };

const { initWatermarkControls, embedWatermarkImage } = await importApp('watermark.js');
initWatermarkControls();

test('image margin appears only for non-tiled edge positions', () => {
    assert.equal(marginRow.hidden, true);

    position.value = 'top-centre';
    position.dispatchEvent(new Event('change'));
    assert.equal(marginRow.hidden, false);

    tiled.checked = true;
    tiled.dispatchEvent(new Event('change'));
    assert.equal(marginRow.hidden, true);

    tiled.checked = false;
    tiled.dispatchEvent(new Event('change'));
    assert.equal(marginRow.hidden, false);

    position.value = 'middle-centre';
    position.dispatchEvent(new Event('change'));
    assert.equal(marginRow.hidden, true);

    position.value = 'middle-right';
    position.dispatchEvent(new Event('change'));
    assert.equal(marginRow.hidden, false);

    type.value = 'text';
    type.dispatchEvent(new Event('change'));
    assert.equal(marginRow.hidden, true);
    assert.equal(textRows[0].hidden, false);
    assert.equal(margin.value, '8.5');
});

function choose(file) {
    imageInput.files = file ? [file] : [];
    imageInput.value = file?.name ?? '';
    return imageInput.dispatchEvent(new Event('change'));
}

test('stale image reads cannot replace a newer watermark or undo reset', async () => {
    const pdf = { embedJpg: () => 'jpg', embedPng: () => 'png' };
    const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
    for (const outcome of ['valid', 'invalid', 'error', 'reset']) {
        const pending = Promise.withResolvers();
        const first = choose({ name: 'old.png', size: png.length, arrayBuffer: () => pending.promise });
        const reset = outcome === 'reset';
        await choose(reset ? null : new File([Uint8Array.of(255, 216, 255)], 'new.jpg'));
        const message = status.textContent;
        if (outcome === 'error') pending.reject(new Error('stale'));
        else pending.resolve(outcome === 'invalid' ? new Uint8Array() : png);
        await first;
        assert.equal(await embedWatermarkImage(pdf), reset ? null : 'jpg');
        assert.equal(status.textContent, message);
        assert.equal(imageInput.value, reset ? '' : 'new.jpg');
    }
});

test('metadata removal strips JPG watermark EXIF, XMP and IPTC without changing encoded pixels', async () => {
    const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/wAALCAABAAIBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABsQAAAHAQAAAAAAAAAAAAAAAAADBgcIOHe1/9oACAEBAAA/AH9E6rDN5+nucQP/2Q==', 'base64');
    const segment = (marker, data) => Buffer.concat([Buffer.from([255, marker, 0, data.length + 2]), data]);
    const tagged = Buffer.concat([jpeg.subarray(0, 2),
        segment(0xe1, Buffer.from('45786966000049492a0008000000010012010300010000000600000000000000', 'hex')),
        segment(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0XMP')),
        segment(0xed, Buffer.from('Photoshop 3.0\0IPTC')), jpeg.subarray(2)]);
    await choose(new File([tagged], 'tagged.jpg'));
    const { PDFDocument } = globalThis.PDFLib;
    for (const removeMetadata of [true, false]) {
        const pdf = await PDFDocument.create();
        const image = await embedWatermarkImage(pdf, undefined, removeMetadata);
        pdf.addPage().drawImage(image);
        const saved = await PDFDocument.load(await pdf.save());
        assert.deepEqual(Buffer.from(saved.context.lookup(image.ref).getContents()), removeMetadata ? jpeg : tagged);
    }
});

test('a JPG watermark without an end marker is still stripped and embedded', async () => {
    const xmp = Buffer.from([0xff, 0xe1, 0, 5, 88, 77, 80]);
    const cutOff = Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 1, 2, 3]);
    await choose(new File([Buffer.concat([cutOff.subarray(0, 2), xmp, cutOff.subarray(2)])], 'cut.jpg'));
    let embedded;
    await embedWatermarkImage({ embedJpg: bytes => { embedded = Buffer.from(bytes); } }, undefined, true);
    assert.deepEqual(embedded, cutOff);
});

test('damaged JPG watermarks embed with metadata removal on, without their metadata', async () => {
    const strip = async data => {
        await choose(new File([Uint8Array.from(data)], 'damaged.jpg'));
        let embedded;
        await embedWatermarkImage({ embedJpg: bytes => { embedded = [...bytes]; } }, undefined, true);
        return embedded;
    };
    const start = [0xff, 0xd8];
    const exif = [0xff, 0xe1, 0, 5, 69, 120, 105];
    const table = [0xff, 0xdb, 0, 3, 7];
    const scan = [0xff, 0xda, 0, 2, 1, 2];
    const end = [0xff, 0xd9];
    for (const [input, output] of [
        [[...start, ...exif, ...scan, 0xff, 0xff], [...start, ...scan, 0xff, 0xff]],
        [[...start, ...exif, ...scan, 0xff, 0x3a, 0xf0, 0, 1, ...end], [...start, ...scan, 0xff, 0x3a, 0xf0, 0, 1, ...end]],
        [[...start, 0xff, 0xfe, 0xf0, 0, 1, ...exif, ...scan, ...end], [...start, 0xff, 0xfe, 0xf0, 0, 1, ...scan, ...end]],
        [[...start, 0xff, 0xe1, 0xf0, 0, 69, 120, ...table, ...scan, ...end], [...start, ...table, ...scan, ...end]]
    ]) assert.deepEqual(await strip(input), output);
});

test('a captured watermark keeps its image, size and rotation', async () => {
    const { getWatermarkOptions, addImageWatermarkToPage } = await importApp('watermark.js');
    type.value = 'image';
    control('watermark-opacity', '0.3');
    const rotation = control('watermark-rotation', '10');
    const width = controls.get('watermark-image-width');
    await choose(new File([Uint8Array.of(255, 216, 255)], 'image.jpg'));
    const options = getWatermarkOptions();
    await choose(null);
    width.value = '80';
    rotation.value = '90';
    const image = await embedWatermarkImage({ embedJpg: () => ({ width: 1, height: 1 }) }, options.image);
    let drawn;
    addImageWatermarkToPage({
        getCropBox: () => ({ x: 0, y: 0, width: 100, height: 100 }),
        getRotation: () => ({ angle: 0 }),
        drawImage(_, placement) { drawn = placement; }
    }, image, options);
    assert.equal(drawn.width, 30);
    assert.equal(drawn.rotate.angle, 10);
});
