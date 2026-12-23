import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInThisContext } from 'node:vm';
import { importApp } from './import-app.mjs';

globalThis.self = globalThis;
await importApp('vendor/pdf-lib.min.js');
const { PDFLib } = globalThis;
const read = (file, encoding = 'utf8') => readFileSync(new URL(`../${file}`, import.meta.url), encoding);
const fonts = { exports: {} };
runInThisContext(`(function (exports, module) { ${read('js/vendor/fontkit.umd.min.js')} })`)(fonts.exports, fonts);
globalThis.fontkit = fonts.exports;
globalThis.fetch = async path => new Response(read(path, null));
const { buildOutputDocument } = await importApp('pdf-processing.js');

const style = { bold: false, italic: false, underline: false };
const black = { r: 0, g: 0, b: 0 };
const base = { textItems: [], start: 1, watermark: null, watermarkText: '', paperSize: [595.28, 841.89],
    imageMargins: null, duplexPadding: false, removeMetadata: false };
const cases = {
    watermark: { watermark: { type: 'text', style, color: black, opacity: 0.5, rotation: 0, scale: 1, tiled: false }, watermarkText: 'DRAFT' },
    'page text': { textItems: [{ name: 'footer', edge: 'bottom', align: 'left', margin: 24, skipFirst: false, style, color: black,
        boxColor: null, tokens: ['x'] }] }
};
for (const [step, options] of Object.entries(cases)) {
    test(`Cancel and the progress timeout work while drawing the ${step}`, async t => {
        const files = Array.from({ length: 250 }, () => ({ type: 'blank', name: 'Blank' }));
        const controller = new AbortController();
        const drawText = PDFLib.PDFPage.prototype.drawText;
        let drawn = 0;
        t.mock.method(PDFLib.PDFPage.prototype, 'drawText', function (...args) {
            if (!drawn++) setTimeout(() => controller.abort(), 0);
            return drawText.apply(this, args);
        });
        await assert.rejects(buildOutputDocument({ files, options: { ...base, ...options }, signal: controller.signal }), { name: 'AbortError' });
        assert.ok(drawn > 0 && drawn <= 200, `${drawn} pages drawn`);
    });
}
