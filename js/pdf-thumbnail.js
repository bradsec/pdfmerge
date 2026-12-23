import * as pdfjsLib from './vendor/pdf.min.mjs?v=1.6.0';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.min.mjs?v=1.6.0', import.meta.url).href;

// The Content Security Policy blocks WebAssembly, so fax, JBIG2 and JPEG 2000
// images need the JavaScript decoders.
const DECODER_OPTIONS = { wasmUrl: new URL('./vendor/pdfjs/', import.meta.url).href, useWasm: false };

/**
 * Detects encrypted PDFs. Files with only an owner password open in viewers
 * without a prompt, but pdf-lib cannot decrypt them either: their pages would
 * merge as blank or garbled content.
 *
 * @param {File} file
 * @returns {Promise<boolean>} true if the PDF is encrypted in any way
 */
export async function isPdfEncrypted(file) {
    let task;
    try {
        const data = await file.arrayBuffer();
        task = pdfjsLib.getDocument({ data, ...DECODER_OPTIONS });
        const pdf = await task.promise;
        const { info } = await pdf.getMetadata();
        return Boolean(info?.EncryptFilterName);
    } catch (err) {
        if (err && err.name === 'PasswordException') return true;
        // Unreadable for some other reason — let the normal flow surface it.
        return false;
    } finally {
        // Destroying the loading task also destroys the document and frees
        // the worker resources on both the success and error paths.
        if (task) await task.destroy().catch(() => {});
    }
}

export async function renderPdfThumbnail(file, height = 80) {
    const arrayBuffer = await file.arrayBuffer();
    const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer, ...DECODER_OPTIONS });
    try {
        const pdf = await loadingTask.promise;
        const page = await pdf.getPage(1);

        const viewport = page.getViewport({ scale: 1 });
        const scale = height / viewport.height;
        const scaledViewport = page.getViewport({ scale });

        const canvas = document.createElement('canvas');
        canvas.width = Math.round(scaledViewport.width);
        canvas.height = Math.round(scaledViewport.height);

        await page.render({ canvasContext: canvas.getContext('2d'), viewport: scaledViewport }).promise;

        return await new Promise((resolve) => {
            // toBlob yields null when encoding fails; settle with null so
            // callers can show a blank thumbnail instead of waiting forever.
            canvas.toBlob((blob) => resolve(blob ? URL.createObjectURL(blob) : null), 'image/jpeg', 0.85);
        });
    } finally {
        await loadingTask.destroy().catch(() => {});
    }
}

/**
 * @param {number|{scale: number}} sizing - a target width for the widest page,
 *   or a fixed scale (points to CSS pixels) shared across renders
 */
export async function renderOutputPages(bytes, sizing, signal) {
    const loadingTask = pdfjsLib.getDocument({ data: bytes, ...DECODER_OPTIONS });
    const cancel = () => { void loadingTask.destroy().catch(() => {}); };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
        const pdf = await loadingTask.promise;
        const pages = [];
        for (let number = 1; number <= pdf.numPages; number++) pages.push(await pdf.getPage(number));
        // One scale for every page, fitted to the widest, so portrait and
        // landscape pages keep their true relative sizes.
        const widest = Math.max(...pages.map(page => page.getViewport({ scale: 1 }).width));
        const scale = typeof sizing === 'number' ? sizing / widest : sizing.scale;
        const canvases = [];
        for (const page of pages) {
            if (signal?.aborted) throw new DOMException('Preview cancelled', 'AbortError');
            const viewport = page.getViewport({ scale });
            const ratio = window.devicePixelRatio || 1;
            const canvas = document.createElement('canvas');
            // Round down to whole device pixels: a rounded-up canvas leaves an
            // unpainted strip along the right or bottom edge that shows the
            // canvas background as a white seam.
            canvas.width = Math.floor(viewport.width * ratio);
            canvas.height = Math.floor(viewport.height * ratio);
            canvas.style.width = `${canvas.width / ratio}px`;
            canvas.style.height = `${canvas.height / ratio}px`;
            const context = canvas.getContext('2d');
            context.setTransform(ratio, 0, 0, ratio, 0, 0);
            await page.render({ canvasContext: context, viewport }).promise;
            canvases.push(canvas);
        }
        return canvases;
    } finally {
        signal?.removeEventListener('abort', cancel);
        await loadingTask.destroy().catch(() => {});
    }
}
