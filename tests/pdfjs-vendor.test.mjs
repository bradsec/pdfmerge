import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

test('PDF.js, its worker and the README name the same version', () => {
    const version = file => read(file).match(/pdfjsVersion = (\d+\.\d+\.\d+)/)[1];
    const expected = version('js/vendor/pdf.min.mjs');
    assert.equal(version('js/vendor/pdf.worker.min.mjs'), expected);
    assert.ok(read('README.md').includes(`v${expected}`));
});

// The Content Security Policy blocks WebAssembly. Without these files, fax,
// JBIG2 and JPEG 2000 images are blank in thumbnails and the preview.
test('every PDF is opened with the JavaScript image decoders, which are bundled', () => {
    const source = read('js/pdf-thumbnail.js');
    assert.match(source, /useWasm: false/);
    const calls = source.match(/getDocument\([^)]*\)/g);
    assert.ok(calls.length > 0 && calls.every(call => call.includes('...DECODER_OPTIONS')));
    for (const [, file] of read('js/vendor/pdf.worker.min.mjs').matchAll(/"(\w+_nowasm_fallback\.js)"/g)) {
        assert.ok(existsSync(new URL(`../js/vendor/pdfjs/${file}`, import.meta.url)), file);
    }
});
