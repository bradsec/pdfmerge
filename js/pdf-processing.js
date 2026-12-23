/**
 * @fileoverview PDF processing operations including merging, scaling, and conversion
 * @author BRADSEC
 */

import { createIcon } from './icons.js?v=1.6.1';
import { 
    getFormattedCurrentDate, 
    displayFlashMessage, 
    formatFileSize, 
    parseTextColor,
    isMobileDevice 
} from './utils.js?v=1.6.1';
import { resizeImageAndConvertToJPEG } from './image-processing.js?v=1.6.1';
import { getSelectedPaperSizePoints } from './paper-size.js?v=1.6.1';
import { parsePageRangeSelection } from './page-range.js?v=1.6.1';
import { createPageCopy, findUnreadableFiles, pruneOutput, resolvePageLinks, validatePageTree } from './pdf-copy.js?v=1.6.1';
import { buildForm } from './pdf-form.js?v=1.6.1';
import { planOutputPages } from './output-count.js?v=1.6.1';
import { needsDuplexPadding, formatPageNumber, parseExifDateTime, getTextPlacement, getTextBox, parsePageNumberStart, parsePageNumberTemplate, parseTextMargin, mmToPt, fitPageNumberSize, truncateLabel, getTextOverlap, needsNumberingStart, shouldDrawOnPage, getImagePageMargins, getImagePlacement } from './output-pages.js?v=1.6.1';

import { 
    selectedFiles, 
    isSupportedFileType, 
    removeMergedFiles,
    clearResultLink,
    updateButtonVisibility, 
    updateToggleItemVisibility,
    updateDropAreaState,
    hasPendingImports,
    validatePageRanges
} from './file-handling.js?v=1.6.1';

import { addWatermarkToPage, addImageWatermarkToPage, compensateWatermarkDrawForPageTransform, embedWatermarkImage, getWatermarkOptions, getWatermarkType, hasWatermarkImage } from './watermark.js?v=1.6.1';
import { drawStyledText, getTextStyle } from './text-style.js?v=1.6.1';
import { openSettingFor } from './settings-accordion.js?v=1.6.1';
import { DOMCache } from './dom-cache.js?v=1.6.1';

// PDF Processing constants
const PDF_CONFIG = {
    TIMEOUT_DURATION: 60000, // 60 seconds without progress
    IMAGE_EXTENSIONS: ["jpg", "jpeg", "webp", "gif", "png"],
    IMAGE_QUALITY: 0.9,
    DPI: 300,
    POINTS_PER_MM: 2.83465
};

// Processing state
let conversionTimeout;
let abortController = null;

/**
 * Main PDF conversion and merging function
 * Processes all selected files and creates a merged PDF
 */
async function convertToPDF() {
    if (abortController) return;
    if (hasPendingImports()) {
        displayFlashMessage("Wait for files to finish loading before merging.", "info");
        return;
    }
    const mergeDate = new Date();
    // Files added while this merge runs are not part of it and must stay listed.
    const files = selectedFiles.map(original => ({ ...original, original }));
    if (needsNumberingStart(isPageNumberingEnabled(), isTextLineEnabled('header'), isTextLineEnabled('footer')) &&
        !validatePageNumberStart(true)) {
        const message = "Cannot merge: enter a start page number of 1 or greater.";
        DOMCache.getElementById("tool-status").textContent = message;
        displayFlashMessage(message, "danger");
        return;
    }
    if (isPageNumberingEnabled() && !validatePageNumberTemplate(true)) {
        const message = 'Cannot merge: enter a valid page number template containing {n}.';
        DOMCache.getElementById("tool-status").textContent = message;
        displayFlashMessage(message, "danger");
        return;
    }
    for (const kind of ['header', 'footer']) {
        if (isTextLineEnabled(kind) && !validateTextTemplate(kind, true)) {
            const message = `Cannot merge: enter a valid ${kind} template.`;
            DOMCache.getElementById('tool-status').textContent = message;
            displayFlashMessage(message, 'danger');
            return;
        }
    }
    if (!validateTextOverlap(true)) {
        const message = 'Cannot merge: page numbers and header or footer text overlap.';
        DOMCache.getElementById('tool-status').textContent = message;
        displayFlashMessage(message, 'danger');
        return;
    }
    for (const kind of ['page-number', 'header', 'footer']) {
        const enabled = kind === 'page-number' ? isPageNumberingEnabled() : isTextLineEnabled(kind);
        if (enabled && !validateTextMargin(kind, true)) {
            const message = `Cannot merge: enter a valid ${kind} margin from 0 to 50 mm.`;
            DOMCache.getElementById('tool-status').textContent = message;
            displayFlashMessage(message, 'danger');
            return;
        }
    }
    if (!validateImageMargins(true)) {
        const message = 'Cannot merge: enter image page margins from 0 to 50 mm in 0.5 mm steps.';
        DOMCache.getElementById('tool-status').textContent = message;
        displayFlashMessage(message, 'danger');
        return;
    }
    if (isWatermarkEnabled() && getWatermarkType() === 'image' && !hasWatermarkImage()) {
        const message = 'Cannot merge: choose a watermark image, or switch the watermark type to Text.';
        DOMCache.getElementById('tool-status').textContent = message;
        displayFlashMessage(message, 'danger');
        const input = DOMCache.getElementById('watermark-image');
        openSettingFor(input);
        input.focus();
        return;
    }
    const options = getOutputOptions();
    clearResultLink();
    // Create new AbortController for this operation
    abortController = new AbortController();
    const signal = abortController.signal;
    // Per-run token: shared state (abortController, conversionTimeout, UI) must
    // only be reset by the run that still owns it.
    const runController = abortController;

    const convertButton = DOMCache.getElementById("convert-button");
    if (convertButton) convertButton.disabled = true;
    DOMCache.getElementById("tool-status").textContent = "Merging PDF files…";
    DOMCache.getElementById("progress-bar").setAttribute("aria-valuenow", "0");
    DOMCache.getElementById("tool-surface").setAttribute("aria-busy", "true");

    let runTimeout;
    const restartTimeout = () => {
        clearTimeout(runTimeout);
        runTimeout = setTimeout(() => handleConversionTimeout(runController), PDF_CONFIG.TIMEOUT_DURATION);
        conversionTimeout = runTimeout;
    };
    restartTimeout();
    let status = "";

    try {
        // Check if operation was cancelled before starting
        if (signal.aborted) {
            throw new Error('Operation was cancelled');
        }
        
        const spinner = DOMCache.getElementById("spinner");
        const progressContainer = DOMCache.getElementById("progress-container");
        spinner.style.display = "block";
        progressContainer.style.display = "block";
        const cancelButton = DOMCache.getElementById("cancel-button");
        if (cancelButton) {
            cancelButton.disabled = false;
            cancelButton.style.display = "inline-block";
            cancelButton.onclick = cancelPDFProcessing;
        }
        if (files.length < 1) {
            displayFlashMessage("Please select at least one file to convert.", "warning");
            return;
        }

        const invalidRange = await validatePageRanges(files);
        throwIfAborted(signal);
        if (invalidRange) {
            status = invalidRange.reason
                ? `Cannot merge ${invalidRange.fileEntry.name}: ${invalidRange.reason}.`
                : `Cannot merge: invalid page range "${invalidRange.token || '(empty)'}" for ${invalidRange.fileEntry.name}.`;
            displayFlashMessage(status, "danger");
            return;
        }

        const { pdfDoc, successfulFiles, failedFiles, unsupportedTemplate, replacedFileGlyph, unreadableFiles } = await buildOutputDocument({
            files, options, signal, mergeDate,
            onProgress(processedFiles, totalFiles) {
                throwIfAborted(signal);
                // Large merges may run long; only a stall should be terminated.
                restartTimeout();
                const progressBar = DOMCache.getElementById("progress-bar");
                progressBar.style.width = `${(processedFiles / totalFiles) * 100}%`;
                progressBar.setAttribute("aria-valuenow", String(Math.round(processedFiles / totalFiles * 100)));
            }
        });
        if (pdfDoc.getPageCount() === 0) {
            displayFlashMessage(`No pages were produced — failed to process: ${failedFiles.join(", ")}`, "danger", 10000);
            return;
        }
        if (unsupportedTemplate) {
            const message = `Cannot merge: the ${describeUnsupportedText(unsupportedTemplate)}.`;
            DOMCache.getElementById("tool-status").textContent = message;
            displayFlashMessage(message, 'danger');
            return;
        }
        if (unreadableFiles.length) {
            displayFlashMessage(`Some pages could not be checked, so images from pages you left out may still be inside the merged file: ${unreadableFiles.join(', ')}`, 'warning', 15000);
        }
        if (replacedFileGlyph) displayFlashMessage('Some file name characters were replaced with ? in page text.', 'warning');

        // Never save a partial document if the run was cancelled or timed out
        throwIfAborted(signal);

        const pdfBytes = await pdfDoc.save();
        throwIfAborted(signal);

        // The merge is done; time spent in the save dialog must not trip the
        // conversion timeout and abort a finished run.
        clearTimeout(runTimeout);

        // Keep the file list when the save dialog is cancelled so the user can
        // merge again without re-adding everything.
        if (!await prepareFileLink(pdfBytes, options.outputFilename, signal)) return;
        throwIfAborted(signal);
        clearLegacyPageRangeStorage();
        removeMergedFiles(successfulFiles.map(entry => entry.original));

        // Report any partial failures alongside the success
        if (failedFiles.length > 0) {
            displayFlashMessage(`PDF merged. ${failedFiles.length} file(s) could not be processed: ${failedFiles.join(", ")}`, "warning");
        }
    } catch (error) {
        if (error.name === 'AbortError' || signal.aborted) {
            // Cancellation feedback is handled by the cancel/timeout paths
            console.warn("PDF conversion aborted:", error.message);
        } else {
            console.error("Error during PDF conversion:", error);
            displayFlashMessage(`An error occurred during PDF conversion: ${error.message}`, "danger");
        }
    } finally {
        clearTimeout(runTimeout);
        // Only reset shared conversion state if this run is still the active one
        if (abortController === runController) {
            resetConversionState(status);
        }
    }
}

export function describeUnsupportedText(name) {
    return `${name === 'watermark' ? 'watermark text' : `${name} template`} contains characters Roboto cannot draw`;
}

function getOutputOptions(decorate = true) {
    const textItems = decorate ? getTextItems() : [];
    const watermark = decorate && isWatermarkEnabled() ? getWatermarkOptions() : null;
    return {
        textItems: textItems.map(item => ({
            ...item, style: getTextStyle(item.styleId),
            tokens: parsePageNumberTemplate(item.template, { requireNumber: item.name === 'page number' }).tokens
        })),
        start: textItems.length ? parsePageNumberStart(DOMCache.getElementById('page-number-start').value) : null,
        watermark, watermarkText: watermark?.type === 'text' ? getWatermarkText() : '',
        paperSize: getSelectedPaperSizePoints(),
        imageMargins: getSelectedImageMargins(),
        duplexPadding: isDuplexPaddingEnabled(),
        removeMetadata: DOMCache.getElementById('remove-metadata').checked,
        outputFilename: DOMCache.getElementById('output-filename')?.value ?? ''
    };
}

/**
 * Builds the merged document. Merge and preview share this path so the preview
 * is the compiled output. `pageWindow` ({from, to}, 0-based output pages)
 * builds only that slice: cards before it are skipped without being read, and
 * page numbers, {file}, skip-first and image numbers keep their global values.
 */
export async function buildOutputDocument({ files = selectedFiles, maxPages = Infinity, signal,
    mergeDate = new Date(), totalPages, onProgress, preview = false, pageWindow = null, decorate = true, options } = {}) {
    throwIfAborted(signal);
    // decorate: false builds plain pages, so the preview still shows the
    // document while a watermark or text setting is incomplete.
    if (!options) {
        files = files.map(entry => ({ ...entry }));
        options = getOutputOptions(decorate);
    }
    const { textItems, start, watermark, watermarkText, removeMetadata } = options;
    const pdfDoc = await PDFLib.PDFDocument.create();
    pdfDoc.registerFontkit(fontkit);
    const needsTextFont = textItems.length > 0;
    const regularFont = needsTextFont ? await loadFont(pdfDoc, 'fonts/Roboto-Regular.ttf', signal, preview) : null;
    const hasGlyph = regularFont?.embedder?.font?.hasGlyphForCodePoint?.bind(regularFont.embedder.font);
    const boldFont = textItems.some(item => item.style.bold)
        ? await loadFont(pdfDoc, 'fonts/Roboto-Bold.ttf', signal, preview) : null;
    const imageWatermark = watermark?.type === 'image';
    const textWatermark = watermark?.type === 'text';
    // A bold watermark keeps the original heavy Black weight; normal uses Regular.
    const watermarkFont = !textWatermark ? null : watermark.style.bold
        ? await loadFont(pdfDoc, 'fonts/Roboto-Black.ttf', signal, preview)
        : regularFont ?? await loadFont(pdfDoc, 'fonts/Roboto-Regular.ttf', signal, preview);
    const watermarkImage = imageWatermark ? await embedWatermarkImage(pdfDoc, watermark.image, removeMetadata) : null;

    const failedFiles = [];
    const successfulFiles = [];
    const pageFiles = [];
    // The source card of each output page, for {taken}, {gps}, {hash} and {img}.
    const pageEntries = [];
    let processedFiles = 0;
    // Without a plan (a PDF still loading, or an invalid range) page positions
    // are unknown, so build from the first page up to the window end instead.
    const plan = pageWindow ? planOutputPages(files, options) : null;
    const ctx = {
        pdfDoc, signal, failedFiles, pageFiles, pageEntries, preview, options, successfulFiles,
        totalFiles: files.length, plan, pdfCards: [],
        reportProgress: () => onProgress?.(processedFiles, files.length),
        from: plan ? pageWindow.from : 0,
        to: pageWindow ? pageWindow.to : maxPages,
        outputIndex: 0,
        done: false
    };
    if (preview && files.length === 0) {
        const [width, height] = options.paperSize;
        pdfDoc.addPage([width, height]);
        pageFiles.push('');
        pageEntries.push(null);
    }
    for (const fileEntry of files) {
        throwIfAborted(signal);
        if (ctx.done || (!plan && pdfDoc.getPageCount() >= ctx.to)) break;
        await processFileEntry(fileEntry, ctx, processedFiles);
        processedFiles++;
        ctx.reportProgress();
    }
    throwIfAborted(signal);
    await resolvePageLinks(ctx.pdfCards, getSourceMetadata);
    buildForm(ctx.pdfCards, pdfDoc);
    const unreadableFiles = preview ? [] : await findUnreadableFiles(ctx.pdfCards, getSourceMetadata);
    const firstPageIndex = ctx.from;

    throwIfAborted(signal);
    if (watermarkImage) {
        const pause = createPause(ctx);
        for (const page of pdfDoc.getPages()) {
            await pause();
            addImageWatermarkToPage(page, watermarkImage, watermark);
        }
    } else if (textWatermark) {
        const canDraw = watermarkFont.embedder?.font?.hasGlyphForCodePoint?.bind(watermarkFont.embedder.font);
        if (canDraw && Array.from(watermarkText).some(char => !canDraw(char.codePointAt(0)))) {
            return { pdfDoc, pageFiles, failedFiles, unsupportedTemplate: 'watermark',
                replacedFileGlyph: false, firstPageIndex };
        }
        const pause = createPause(ctx);
        for (const page of pdfDoc.getPages()) {
            await pause();
            addWatermarkToPage(page, watermarkText, watermarkFont, watermark);
        }
    }

    let replacedFileGlyph = false;
    if (textItems.length && pdfDoc.getPageCount()) {
        const pages = pdfDoc.getPages();
        const total = totalPages ?? pages.length;
        const drawableItems = textItems.filter(item => pages.some((_, index) =>
            shouldDrawOnPage(firstPageIndex + index, item.skipFirst)));
        const lastIndex = Math.max(total, firstPageIndex + pages.length) - 1;
        if (drawableItems.some(item => item.tokens.some(token => token.name === 'n')) &&
            !Number.isSafeInteger(start + lastIndex)) {
            throw settingsError('The last page number exceeds 9,007,199,254,740,991. Choose a smaller start number.');
        }
        if (drawableItems.length && !hasGlyph) throw new Error('Cannot check page text font characters.');
        const unsupportedTemplate = drawableItems.find(item =>
            Array.from(formatPageNumber(start + Number(item.skipFirst), total, item.tokens, '', mergeDate))
                .some(char => !hasGlyph(char.codePointAt(0))));
        if (unsupportedTemplate) {
            return { pdfDoc, pageFiles, failedFiles, unsupportedTemplate: unsupportedTemplate.name,
                replacedFileGlyph, firstPageIndex };
        }
        const sourceTokens = ['taken', 'gps', 'hash'];
        const metadata = drawableItems.some(item => item.tokens.some(token => sourceTokens.includes(token.name)))
            ? await Promise.all(pageEntries.map(getSourceMetadata)) : [];
        throwIfAborted(signal);
        // Images count in card order, so a preview window numbers them as the full merge does.
        const imageNumbers = new Map(files.filter(isImageEntry).map((entry, index) => [entry, index + 1]));
        const drawPageText = (page, index) => {
            const activeItems = drawableItems.filter(item =>
                shouldDrawOnPage(firstPageIndex + index, item.skipFirst));
            if (!activeItems.length) return;
            const number = start + firstPageIndex + index;
            const usesFile = activeItems.some(item => item.tokens.some(token => token.name === 'file'));
            const file = Array.from(usesFile ? pageFiles[index] || '' : '', char => {
                if (hasGlyph(char.codePointAt(0))) return char;
                replacedFileGlyph = true;
                return '?';
            }).join('');
            let numberBox;
            activeItems.forEach(item => {
                const fullLabel = formatPageNumber(number, total, item.tokens,
                    { file, ...metadata[index], img: imageNumbers.get(pageEntries[index]) ?? null }, mergeDate);
                if (Array.from(fullLabel).some(char => !hasGlyph(char.codePointAt(0)))) {
                    throw new Error(`${item.name} label contains characters Roboto cannot draw.`);
                }
                const box = page.getCropBox();
                const angle = page.getRotation().angle;
                const visibleWidth = angle % 180 ? box.height : box.width;
                const font = item.style.bold ? boldFont : regularFont;
                const fontSize = fitPageNumberSize(visibleWidth,
                    size => font.widthOfTextAtSize(fullLabel, size), item.margin);
                const label = truncateLabel(fullLabel, visibleWidth - 2 * item.margin,
                    text => font.widthOfTextAtSize(text, fontSize));
                const textWidth = font.widthOfTextAtSize(label, fontSize);
                const placement = getTextPlacement(box, angle, item.edge, item.align,
                    textWidth, fontSize, item.margin);
                // Compare the final labels in upright page coordinates, including box padding.
                if (activeItems.length > 1 && label) {
                    const upright = { x: 0, y: 0, width: visibleWidth, height: angle % 180 ? box.width : box.height };
                    const position = getTextPlacement(upright, 0, item.edge, item.align, textWidth, fontSize, item.margin);
                    const rect = getTextBox(position, textWidth, fontSize);
                    if (item.name === 'page number') numberBox = rect;
                    else if (numberBox && rect.x < numberBox.x + numberBox.width && numberBox.x < rect.x + rect.width &&
                        rect.y < numberBox.y + numberBox.height && numberBox.y < rect.y + rect.height) {
                        throw settingsError(`Page number and ${item.name} overlap on page ${firstPageIndex + index + 1}. Adjust text or margins.`);
                    }
                }
                // Resized pages keep a content transform that also applies to
                // later drawing, so map page coordinates back through it.
                const transform = page.__pdfmergeWatermarkTransform ?? null;
                const scale = transform?.scale || 1;
                if (item.boxColor) {
                    const rect = getTextBox(placement, textWidth, fontSize);
                    const corner = compensateWatermarkDrawForPageTransform({ x: rect.x, y: rect.y, size: 0 }, transform);
                    page.drawRectangle({
                        x: corner.x, y: corner.y, width: rect.width / scale, height: rect.height / scale,
                        rotate: PDFLib.degrees(rect.rotation),
                        color: PDFLib.rgb(item.boxColor.r, item.boxColor.g, item.boxColor.b), opacity: 1
                    });
                }
                const draw = compensateWatermarkDrawForPageTransform(
                    { x: placement.x, y: placement.y, size: fontSize }, transform);
                drawStyledText(page, label, {
                    x: draw.x, y: draw.y, rotation: placement.rotation,
                    size: draw.size, font, style: item.style,
                    color: PDFLib.rgb(item.color.r, item.color.g, item.color.b)
                });
            });
        };
        const pause = createPause(ctx);
        for (const [index, page] of pages.entries()) {
            await pause();
            drawPageText(page, index);
        }
    }
    throwIfAborted(signal);
    if (removeMetadata) {
        const info = pdfDoc.getInfoDict();
        for (const key of ['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer', 'CreationDate', 'ModDate']) {
            info.delete(PDFLib.PDFName.of(key));
        }
    }
    await pdfDoc.flush();
    throwIfAborted(signal);
    pruneOutput(pdfDoc.context, removeMetadata);
    return { pdfDoc, pageFiles, failedFiles, successfulFiles, replacedFileGlyph, firstPageIndex,
        unreadableFiles };
}

function isImageEntry(fileEntry) {
    if (fileEntry.type === 'blank') return false;
    const extension = fileEntry.extension || fileEntry.name.split(".").pop().toLowerCase();
    return PDF_CONFIG.IMAGE_EXTENSIONS.includes(extension);
}

const previewFontBytes = new Map();

async function loadFont(pdfDoc, fontPath, signal, cacheBytes = false) {
    try {
        const fetchBytes = async () => {
            const response = await fetch(fontPath, cacheBytes ? undefined : { signal });
            if (!response.ok) throw new Error(`Failed to fetch font: ${response.status} ${response.statusText}`);
            return response.arrayBuffer();
        };
        if (cacheBytes && !previewFontBytes.has(fontPath)) {
            previewFontBytes.set(fontPath, fetchBytes().catch(error => {
                previewFontBytes.delete(fontPath);
                throw error;
            }));
        }
        const fontBytes = await (cacheBytes ? previewFontBytes.get(fontPath) : fetchBytes());
        throwIfAborted(signal);
        return await pdfDoc.embedFont(fontBytes.slice(0), { subset: true });
    } catch (error) {
        console.error(`Failed to load font from ${fontPath}:`, error);
        throw new Error(`Font loading failed for ${fontPath}: ${error.message}`, { cause: error });
    }
}

// The message is meant for the user, so the preview can show it as its note.
function settingsError(message) {
    return Object.assign(new Error(message), { name: 'SettingsError' });
}

function throwIfAborted(signal) {
    if (signal?.aborted) {
        const error = new Error('Operation was cancelled');
        error.name = 'AbortError';
        throw error;
    }
}

async function processFileEntry(fileEntry, ctx, cardIndex) {
    const { pdfDoc, signal, failedFiles, pageFiles, pageEntries, plan, options } = ctx;
    const isFinalCard = cardIndex === ctx.totalFiles - 1;
    const card = plan?.[cardIndex];
    const cardStart = ctx.outputIndex;

    if (card) {
        const cardEnd = cardStart + card.pages + card.padding;
        if (cardStart >= ctx.to) { ctx.done = true; return; }
        if (cardEnd <= ctx.from) {
            // Entirely before the window: account for it without reading the file.
            ctx.outputIndex = cardEnd;
            return;
        }
    } else if (pdfDoc.getPageCount() >= ctx.to) {
        return;
    }

    if (!isSupportedFileType(fileEntry)) {
        console.error(`Unsupported file type: ${fileEntry.name}`);
        return;
    }

    // Main pages of this card that fall inside the window. When only its
    // duplex padding page is inside, build the last main page anyway so the
    // padding copies its size and rotation, then drop it.
    let skip = 0;
    let limit;
    let dropLeading = 0;
    if (card) {
        skip = Math.max(0, ctx.from - cardStart);
        limit = Math.min(card.pages, ctx.to - cardStart) - skip;
        if (skip >= card.pages) {
            dropLeading = 1;
            skip = card.pages - 1;
            limit = 1;
        }
    } else {
        limit = ctx.to - pdfDoc.getPageCount();
    }

    const previousPageCount = pdfDoc.getPageCount();
    try {
        if (fileEntry.type === 'blank') {
            const [pageWidth, pageHeight] = options.paperSize;
            pdfDoc.addPage([pageWidth, pageHeight]);
        } else {
            const fileExtension = fileEntry.extension || fileEntry.name.split(".").pop().toLowerCase();
            if (PDF_CONFIG.IMAGE_EXTENSIONS.includes(fileExtension)) {
                await processImageFile(fileEntry, pdfDoc, signal, options);
            } else if (fileExtension === "pdf") {
                await processPdfFile(fileEntry, ctx, skip, limit, dropLeading);
            } else {
                throw new Error(`Unsupported file format: ${fileExtension}`);
            }
        }
    } catch (error) {
        // Abort must stop the whole merge, not mark the file as failed
        if (error.name === 'AbortError' || signal?.aborted) throw error;
        while (pdfDoc.getPageCount() > previousPageCount) pdfDoc.removePage(previousPageCount);
        console.error("Error processing file:", error);
        failedFiles.push(fileEntry.name);
    }

    const builtPages = pdfDoc.getPageCount() - previousPageCount;
    if (builtPages) ctx.successfulFiles.push(fileEntry);
    const paddingIndex = cardStart + (card ? card.pages : builtPages);
    const wantsPadding = card
        ? card.padding > 0 && paddingIndex >= ctx.from && paddingIndex < ctx.to && builtPages > 0
        : options.duplexPadding && builtPages > 0 && pdfDoc.getPageCount() < ctx.to &&
            needsDuplexPadding(builtPages, isFinalCard);
    if (wantsPadding) {
        const lastPage = pdfDoc.getPage(pdfDoc.getPageCount() - 1);
        const padding = pdfDoc.addPage([lastPage.getWidth(), lastPage.getHeight()]);
        padding.setRotation(lastPage.getRotation());
    }
    for (let drop = 0; drop < dropLeading && pdfDoc.getPageCount() > previousPageCount; drop++) {
        pdfDoc.removePage(previousPageCount);
    }

    const name = fileEntry.type === 'blank' ? '' : fileEntry.name.replace(/\.[^.]+$/, '');
    pageFiles.push(...Array(pdfDoc.getPageCount() - previousPageCount).fill(name));
    pageEntries.push(...Array(pdfDoc.getPageCount() - previousPageCount).fill(fileEntry));
    ctx.outputIndex = card ? cardStart + card.pages + card.padding : pdfDoc.getPageCount();
}

async function processImageFile(fileEntry, pdfDoc, signal, options) {
    throwIfAborted(signal);
    try {
        const dataUrl = await resizeImageAndConvertToJPEG(fileEntry, {
            config: PDF_CONFIG,
            getSelectedPaperSize: () => options.paperSize
        });
        const imageBytes = Uint8Array.from(atob(dataUrl.split(",")[1]), (c) => c.charCodeAt(0));

        const [pageWidth, pageHeight] = options.paperSize;
        const page = pdfDoc.addPage([pageWidth, pageHeight]);

        const image = await pdfDoc.embedJpg(imageBytes);
        const layout = getImageLayout(fileEntry);
        const isFullPage = layout === "cover" || layout === "fit";

        if (isFullPage) {
            page.drawImage(image, { x: 0, y: 0, width: pageWidth, height: pageHeight });
        } else {
            page.drawImage(image, getImagePlacement(image, pageWidth, pageHeight, options.imageMargins));
        }

        if (fileEntry.rotation) {
            page.setRotation(PDFLib.degrees(fileEntry.rotation));
        }
    } catch (error) {
        if (error.name === 'AbortError') throw error;
        console.error(`Failed to process image file ${fileEntry.name}:`, error);
        throw new Error(`Image processing failed for ${fileEntry.name}: ${error.message}`, { cause: error });
    }
}

// Parsed source PDFs reused across preview renders; keyed by File so
// removed cards are released with it.
const previewSourceDocs = new WeakMap();

async function loadSourcePdf(fileEntry, signal, cache) {
    if (cache && previewSourceDocs.has(fileEntry.file)) return previewSourceDocs.get(fileEntry.file);
    // Not tied to this caller's signal: a cached load is shared, so aborting one
    // preview render must not reject it for the render that replaces it.
    const loading = fileEntry.file.arrayBuffer().then(async fileBytes => {
        if (!cache) throwIfAborted(signal);
        const source = await PDFLib.PDFDocument.load(fileBytes, { ignoreEncryption: true });
        // pdf-lib cannot decrypt, so these pages would copy as blank or garbled.
        if (source.isEncrypted) throw new Error('the PDF is protected');
        validatePageTree(source);
        return source;
    });
    if (cache) {
        previewSourceDocs.set(fileEntry.file, loading);
        loading.catch(() => previewSourceDocs.delete(fileEntry.file));
    }
    return loading;
}

// Call before each page of a long loop. Lets Cancel and the progress timeout
// work; a pause per page would be slow in a background tab.
function createPause({ signal, reportProgress }) {
    let count = 0;
    let batchStart = Date.now();
    return async () => {
        if (count++ && (count % 100 === 0 || Date.now() - batchStart > 250)) {
            await new Promise(resolve => setTimeout(resolve, 0));
            throwIfAborted(signal);
            reportProgress();
            batchStart = Date.now();
        }
    };
}

async function processPdfFile(fileEntry, ctx, skip, limit, dropLeading) {
    const { pdfDoc, signal, pdfCards, options } = ctx;
    try {
        const existingPdfDoc = await loadSourcePdf(fileEntry, signal, ctx.preview);
        throwIfAborted(signal);

        // null means no range entered, which falls back to all pages. An
        // entered range with zero valid tokens throws instead of merging all.
        const selectedPageIndices = getSelectedPageIndicesForFile(fileEntry, existingPdfDoc.getPageCount());
        const pagesToCopy = (selectedPageIndices ?? existingPdfDoc.getPageIndices()).slice(skip, skip + limit);
        
        const { copyPage, card } = createPageCopy(existingPdfDoc, pdfDoc);
        const [targetWidth, targetHeight] = options.paperSize;
        const pause = createPause(ctx);
        for (const pageIndex of pagesToCopy) {
            await pause();
            const original = existingPdfDoc.getPage(pageIndex);
            const cropBox = visiblePageBox(original);
            const page = copyPage(original, cropBox);
            page.setCropBox(cropBox.x, cropBox.y, cropBox.width, cropBox.height);
            const contents = page.node.Contents();
            if (contents instanceof PDFLib.PDFArray) {
                page.node.set(PDFLib.PDFName.of('Contents'), contents.clone(pdfDoc.context));
            }
            // Add page to document first
            pdfDoc.addPage(page);

            // Scale page to selected paper size with orientation awareness
            const currentSize = page.getSize();
            const mediaBox = page.getMediaBox();

            // Determine if the current page is landscape oriented
            const isCurrentPageLandscape = cropBox.width > cropBox.height;

            // Choose appropriate target dimensions based on page orientation
            let finalTargetWidth, finalTargetHeight;
            if (isCurrentPageLandscape) {
                // For landscape pages, use landscape target dimensions
                [finalTargetWidth, finalTargetHeight] = [Math.max(targetWidth, targetHeight), Math.min(targetWidth, targetHeight)];
            } else {
                // For portrait pages, use portrait target dimensions
                [finalTargetWidth, finalTargetHeight] = [Math.min(targetWidth, targetHeight), Math.max(targetWidth, targetHeight)];
            }

            if (Math.abs(cropBox.width - finalTargetWidth) > 1 || Math.abs(cropBox.height - finalTargetHeight) > 1 ||
                cropBox.x !== mediaBox.x || cropBox.y !== mediaBox.y ||
                cropBox.width !== currentSize.width || cropBox.height !== currentSize.height) {
                resizePdfPageToOutputSize(page, finalTargetWidth, finalTargetHeight, cropBox);
            }

            if (fileEntry.rotation) {
                const current = page.getRotation().angle;
                page.setRotation(PDFLib.degrees((current + fileEntry.rotation) % 360));
            }
        }
        if (!dropLeading) pdfCards.push({ fileEntry, pageIndices: pagesToCopy, ...card });
    } catch (error) {
        if (error.name === 'AbortError') throw error;
        console.error(`Failed to process PDF file ${fileEntry.name}:`, error);
        throw new Error(`PDF processing failed for ${fileEntry.name}: ${error.message}`, { cause: error });
    }
}

function normalizePageBoxes(page, width, height) {
    page.setMediaBox(0, 0, width, height);
    page.setCropBox(0, 0, width, height);
    page.setBleedBox(0, 0, width, height);
    page.setTrimBox(0, 0, width, height);
    page.setArtBox(0, 0, width, height);
}

/**
 * Applies the content transform to links, form fields and markup, whose
 * coordinates sit outside the content stream. Works on copies because repeated
 * pages share annotation objects.
 */
function transformPageAnnotations(page, scale, translateX, translateY) {
    const annotations = page.node?.Annots?.();
    if (!annotations) return;
    const { PDFName, PDFArray, PDFDict, PDFNumber } = PDFLib;
    const { context } = page.doc;
    const mapNumbers = (array, transform) => {
        const result = context.obj([]);
        for (let i = 0; i < array.size(); i++) {
            const item = array.lookup(i);
            if (item instanceof PDFArray) result.push(mapNumbers(item, transform));
            else result.push(item instanceof PDFNumber ? PDFNumber.of(transform(item.asNumber(), i)) : array.get(i));
        }
        return result;
    };
    const toPage = (value, index) => value * scale + (index % 2 ? translateY : translateX);
    for (let i = 0; i < annotations.size(); i++) {
        const copy = annotations.lookup(i);
        if (!(copy instanceof PDFDict)) continue;
        for (const key of ['Rect', 'QuadPoints', 'Vertices', 'L', 'CL', 'InkList']) {
            const value = copy.lookup(PDFName.of(key));
            if (value instanceof PDFArray) copy.set(PDFName.of(key), mapNumbers(value, toPage));
        }
        const insets = copy.lookup(PDFName.of('RD'));
        if (insets instanceof PDFArray) copy.set(PDFName.of('RD'), mapNumbers(insets, value => value * scale));
    }
}

function visiblePageBox(page) {
    const media = page.getMediaBox();
    const crop = page.getCropBox();
    const x = Math.max(media.x, crop.x);
    const y = Math.max(media.y, crop.y);
    const width = Math.min(media.x + media.width, crop.x + crop.width) - x;
    const height = Math.min(media.y + media.height, crop.y + crop.height) - y;
    if (!(width > 0 && height > 0)) throw new Error('Empty visible page box.');
    return { x, y, width, height };
}

function resizePdfPageToOutputSize(page, finalTargetWidth, finalTargetHeight, cropBox = visiblePageBox(page)) {
    const scaleX = finalTargetWidth / cropBox.width;
    const scaleY = finalTargetHeight / cropBox.height;
    const scale = Math.min(scaleX, scaleY);
    const originX = cropBox.x;
    const originY = cropBox.y;
    const scaledWidth = cropBox.width * scale;
    const scaledHeight = cropBox.height * scale;
    const centerOffX = (finalTargetWidth - scaledWidth) / 2;
    const centerOffY = (finalTargetHeight - scaledHeight) / 2;

    const translateX = Math.round(centerOffX - originX * scale);
    const translateY = Math.round(centerOffY - originY * scale);
    if (page.node?.Contents()) {
        page.getContentStream();
        const contents = page.node.Contents();
        const start = page.doc.context.register(page.createContentStream(
            PDFLib.pushGraphicsState(), PDFLib.rectangle(cropBox.x, cropBox.y, cropBox.width, cropBox.height),
            PDFLib.clip(), PDFLib.endPath()
        ));
        const end = page.doc.context.register(page.createContentStream(PDFLib.popGraphicsState()));
        contents.insert(0, start);
        contents.insert(contents.size() - 1, end);
    }
    page.setSize(finalTargetWidth, finalTargetHeight);
    page.scaleContent(scale, scale);
    page.translateContent(translateX, translateY);
    transformPageAnnotations(page, scale, translateX, translateY);
    normalizePageBoxes(page, finalTargetWidth, finalTargetHeight);
    page.__pdfmergeWatermarkTransform = {
        scale,
        translateX,
        translateY
    };
}




function handleConversionTimeout(controller) {
    console.error("Conversion process timed out.");
    // Actually abort the in-flight operation so the heavy work stops instead of
    // continuing to run after the timeout fires.
    if (controller) controller.abort();
    displayFlashMessage("Conversion process took too long and was terminated.", "danger");
    // Reset only the conversion UI; the user's file list must survive a
    // timeout so they can retry without re-adding everything. The aborted
    // run's own finally normally resets; this delayed fallback only fires if
    // that run is hung and still owns the shared state, so it never clobbers
    // a newer run started in the meantime.
    setTimeout(() => {
        if (abortController === controller) resetConversionState();
    }, 3000);
}

function resetConversionState(status = "") {
    const spinner = DOMCache.getElementById("spinner");
    const progressContainer = DOMCache.getElementById("progress-container");
    const progressBar = DOMCache.getElementById("progress-bar");
    spinner.style.display = "none";
    progressContainer.style.display = "none";
    progressBar.style.width = "0%";
    progressBar.setAttribute("aria-valuenow", "0");
    DOMCache.getElementById("tool-surface").setAttribute("aria-busy", "false");
    DOMCache.getElementById("tool-status").textContent = status;
    const cancelButton = DOMCache.getElementById("cancel-button");
    if (cancelButton) cancelButton.style.display = "none";
    // Re-enable the convert button here as well: if a run hangs and never
    // reaches its finally block, the timeout fallback reset is the only
    // thing that can unlock the button again.
    const convertButton = DOMCache.getElementById("convert-button");
    if (convertButton) convertButton.disabled = false;
    clearTimeout(conversionTimeout);
    
    // Clean up AbortController
    if (abortController) {
        abortController = null;
    }

    updateButtonVisibility();
    updateToggleItemVisibility();
    updateDropAreaState();
}

/**
 * Cancel the current PDF processing operation
 */
function cancelPDFProcessing() {
    if (abortController && !DOMCache.getElementById("cancel-button")?.disabled) {
        abortController.abort();
        displayFlashMessage("PDF processing cancelled", "info");
        resetConversionState();
    }
}

/**
 * Removes page ranges saved to localStorage by earlier versions, which keyed
 * them per file. Page ranges now live on each file entry.
 */
function clearLegacyPageRangeStorage() {
    try {
        Object.keys(localStorage)
            .filter(key => key.startsWith('pdf-page-range-'))
            .forEach(key => localStorage.removeItem(key));
    } catch (error) {
        console.warn('Failed to clear saved page ranges:', error);
    }
}

/**
 * Saves the merged PDF via the save picker, or falls back to a download link.
 * @returns {Promise<boolean>} false when the user cancelled the save dialog
 */
async function prepareFileLink(pdfBytes, rawName, signal) {
    const blob = new Blob([pdfBytes], { type: "application/pdf" });
    const defaultFilename = `PDFMerge_${getFormattedCurrentDate()}.pdf`;
    const sanitised = rawName.trim().replace(/[\\/:*?"<>|]/g, "").replace(/\.pdf$/i, "").trim();
    const outputFilename = sanitised ? `${sanitised}.pdf` : defaultFilename;
    const fileSize = formatFileSize(blob.size);
    
    // Try to use the File System Access API for modern browsers
    let fileHandle = null;
    if ('showSaveFilePicker' in window) {
        try {
            fileHandle = await window.showSaveFilePicker({
                suggestedName: outputFilename,
                types: [
                    {
                        description: 'PDF files',
                        accept: {
                            'application/pdf': ['.pdf'],
                        },
                    },
                ],
            });
        } catch (error) {
            throwIfAborted(signal);
            if (error.name === 'AbortError') {
                displayFlashMessage("Save cancelled. Your files are still listed, merge again to save.", "info", 8000);
                return false;
            }
            // Browsers refuse the picker when the click is too long ago, as after a long merge.
            console.warn('Save picker unavailable, falling back to download:', error);
        }
    }

    throwIfAborted(signal);
    if (fileHandle) {
        let writableStream;
        const abortWrite = async () => {
            try {
                await writableStream?.abort();
            } catch (error) {
                console.warn('Could not abort the save stream:', error);
            }
        };
        try {
            writableStream = await fileHandle.createWritable();
            if (signal.aborted) await abortWrite();
            throwIfAborted(signal);
            signal.addEventListener('abort', abortWrite, { once: true });
            await writableStream.write(blob);
            throwIfAborted(signal);
            // Closing commits the file and can no longer be cancelled.
            const cancelButton = DOMCache.getElementById("cancel-button");
            if (cancelButton) cancelButton.disabled = true;
            await writableStream.close();
        } catch (error) {
            if (!signal.aborted) await abortWrite();
            throwIfAborted(signal);
            throw new Error(`Could not save "${fileHandle.name}": ${error.message}. Your files are still listed.`, { cause: error });
        } finally {
            signal.removeEventListener('abort', abortWrite);
        }
        displayFlashMessage(`Successfully saved "${fileHandle.name}" (${fileSize})`, "success", 8000);
    } else {
        // Fallback to traditional download when no save picker is available.
        const blobUrl = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        
        anchor.href = blobUrl;
        anchor.download = outputFilename;
        anchor.style.display = "none";
        document.body.appendChild(anchor);
        anchor.click();
        document.body.removeChild(anchor);
        
        // Show download link for user reference
        const fileLink = DOMCache.getElementById("file-link");
        fileLink.dataset.blobUrl = blobUrl;
        
        // Customize message based on device type
        const isMobile = isMobileDevice();
        const downloadText = isMobile ? 
            "Tap to save file" : 
            "Click to download again";
        
        const dlAnchor = document.createElement("a");
        dlAnchor.href = blobUrl;
        dlAnchor.className = "file-link flash-success";
        dlAnchor.download = outputFilename;
        const icon = createIcon('file-text');
        icon.style.fontSize = "45px";
        const label = document.createTextNode(` ${outputFilename} (${fileSize}) - ${downloadText}`);
        dlAnchor.appendChild(icon);
        dlAnchor.appendChild(label);
        fileLink.replaceChildren(dlAnchor);
        fileLink.style.display = "block";
        
        // Show device-appropriate message
        if (isMobile) {
            displayFlashMessage(`PDF ready! Tap the link below to save "${outputFilename}" (${fileSize})`, "success", 8000);
        } else {
            displayFlashMessage(`PDF downloaded as "${outputFilename}" (${fileSize})`, "success", 8000);
        }
        
    }

    return true;
}

function getImageLayout(fileEntry = null) {
    if (fileEntry?.imageLayout) {
        return fileEntry.imageLayout;
    }

    return "default";
}

/**
 * Converts EXIF GPS tags to a "lat, long" decimal degrees string.
 * Applies the hemisphere reference tags so southern/western coordinates are
 * negative. Returns null on missing or malformed data so the GPS line is skipped.
 * @param {Object|null} tags - EXIF tags from exif-js
 * @returns {string|null} Formatted coordinates or null
 */
function formatExifGpsCoordinates(tags) {
    if (!tags) return null;
    const latitude = convertExifGpsToDecimal(tags.GPSLatitude, tags.GPSLatitudeRef, "S");
    const longitude = convertExifGpsToDecimal(tags.GPSLongitude, tags.GPSLongitudeRef, "W");
    if (latitude === null || longitude === null) return null;
    return `${latitude.toFixed(6)}, ${longitude.toFixed(6)}`;
}

/**
 * Converts a 3-element EXIF [degrees, minutes, seconds] array to signed
 * decimal degrees. exif-js values may be Number objects, so coerce first.
 * @param {Array} dms - [degrees, minutes, seconds]
 * @param {string} ref - Hemisphere reference ("N"/"S"/"E"/"W")
 * @param {string} negativeRef - Reference value that flips the sign ("S" or "W")
 * @returns {number|null} Decimal degrees, or null when the data is invalid
 */
function convertExifGpsToDecimal(dms, ref, negativeRef) {
    if (!Array.isArray(dms) || dms.length !== 3) return null;
    const [degrees, minutes, seconds] = dms.map(Number);
    if (!Number.isFinite(degrees) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) {
        return null;
    }
    const decimal = degrees + minutes / 60 + seconds / 3600;
    return ref === negativeRef ? -decimal : decimal;
}

// Read once per File, so preview rebuilds do not reread or rehash it.
const sourceMetadata = new WeakMap();

/**
 * SHA-256 of the source file, plus EXIF capture time and GPS for images.
 * A file that cannot be read gives empty values rather than failing the merge.
 */
function getSourceMetadata(fileEntry) {
    const file = fileEntry?.file;
    if (!file) return Promise.resolve({});
    if (!sourceMetadata.has(file)) {
        sourceMetadata.set(file, readSourceMetadata(file, isImageEntry(fileEntry)).catch(error => {
            console.warn(`Could not read details of ${file.name}:`, error);
            sourceMetadata.delete(file);
            return {};
        }));
    }
    return sourceMetadata.get(file);
}

async function readSourceMetadata(file, isImage) {
    const bytes = await file.arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const hash = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
    const extension = file.name.split('.').pop().toLowerCase();
    let tags = null;
    if (isImage && extension !== 'webp' && extension !== 'gif') {
        try {
            tags = EXIF.readFromBinaryFile(bytes);
        } catch (error) {
            console.warn(`Could not read EXIF data of ${file.name}:`, error);
        }
    }
    return { hash, taken: parseExifDateTime(tags?.DateTimeOriginal), gps: formatExifGpsCoordinates(tags) ?? '' };
}


function isPageNumberingEnabled() {
    return DOMCache.getElementById("add-page-numbers").checked;
}

function isTextLineEnabled(kind) {
    return DOMCache.getElementById(`add-${kind}-text`).checked;
}

function getTextItems() {
    const items = [];
    if (isPageNumberingEnabled()) {
        const [edge, align] = DOMCache.getElementById('page-number-position').value.split('-');
        items.push({ name: 'page number', styleId: 'page-number', template: getPageNumberTemplate(), edge, align,
            ...getTextAppearance('page-number'),
            color: parseTextColor(DOMCache.getElementById('page-number-color').value),
            skipFirst: DOMCache.getElementById('page-number-skip-first').checked });
    }
    for (const kind of ['header', 'footer']) {
        if (isTextLineEnabled(kind)) items.push({
            name: kind,
            styleId: kind,
            template: DOMCache.getElementById(`${kind}-text-template`).value,
            edge: kind === 'header' ? 'top' : 'bottom',
            align: DOMCache.getElementById(`${kind}-text-alignment`).value,
            ...getTextAppearance(kind),
            color: parseTextColor(DOMCache.getElementById(`${kind}-color`).value),
            skipFirst: DOMCache.getElementById(`${kind}-skip-first`).checked
        });
    }
    return items;
}

function getTextAppearance(kind) {
    return {
        margin: mmToPt(parseTextMargin(DOMCache.getElementById(`${kind}-margin`).value)),
        boxColor: DOMCache.getElementById(`${kind}-box`).checked
            ? parseTextColor(DOMCache.getElementById(`${kind}-box-color`).value, '#ffffff') : null
    };
}

function validateTextMargin(kind, focus = false) {
    const input = DOMCache.getElementById(`${kind}-margin`);
    const error = DOMCache.getElementById(`${kind}-margin-error`);
    const valid = parseTextMargin(input.value) !== null;
    input.setAttribute('aria-invalid', String(!valid));
    if (valid) input.removeAttribute('aria-describedby');
    else input.setAttribute('aria-describedby', error.id);
    error.hidden = valid;
    if (!valid && focus) { openSettingFor(input); input.focus(); }
    return valid;
}

function getSelectedImageMargins() {
    const custom = Object.fromEntries(['top', 'right', 'bottom', 'left'].map(side =>
        [side, DOMCache.getElementById(`image-margin-${side}`).value]));
    return getImagePageMargins(DOMCache.getElementById('image-margin-preset').value, custom);
}

function validateImageMargins(focus = false) {
    const custom = DOMCache.getElementById('image-margin-preset').value === 'custom';
    let firstInvalid = null;
    for (const side of ['top', 'right', 'bottom', 'left']) {
        const input = DOMCache.getElementById(`image-margin-${side}`);
        const error = DOMCache.getElementById(`image-margin-${side}-error`);
        const invalid = custom && parseTextMargin(input.value) === null;
        input.setAttribute('aria-invalid', String(invalid));
        input.setAttribute('aria-describedby', error.id);
        error.hidden = !invalid;
        if (invalid && !firstInvalid) firstInvalid = input;
    }
    if (firstInvalid && focus) { openSettingFor(firstInvalid); firstInvalid.focus(); }
    return !firstInvalid && getSelectedImageMargins() !== null;
}

function isDuplexPaddingEnabled() {
    return DOMCache.getElementById("duplex-padding").checked;
}

function validatePageNumberStart(focus = false) {
    const input = DOMCache.getElementById("page-number-start");
    const error = DOMCache.getElementById("page-number-start-error");
    const valid = parsePageNumberStart(input.value) !== null;
    input.setAttribute("aria-invalid", String(!valid));
    if (valid) input.removeAttribute("aria-describedby");
    else input.setAttribute("aria-describedby", error.id);
    error.hidden = valid;
    if (!valid && focus) { openSettingFor(input); input.focus(); }
    return valid;
}

function getPageNumberTemplate() {
    const format = DOMCache.getElementById('page-number-format').value;
    return format === 'custom' ? DOMCache.getElementById('page-number-template').value : format;
}

function validatePageNumberTemplate(focus = false) {
    const custom = DOMCache.getElementById('page-number-format').value === 'custom';
    return validateTemplate('page-number-template', getPageNumberTemplate(), custom, true, focus);
}

function validateTextTemplate(kind, focus = false) {
    const id = `${kind}-text-template`;
    return validateTemplate(id, DOMCache.getElementById(id).value, isTextLineEnabled(kind), false, focus);
}

function validateTemplate(id, template, showError, requireNumber, focus) {
    const input = DOMCache.getElementById(id);
    const error = DOMCache.getElementById(`${id}-error`);
    const result = parsePageNumberTemplate(template, { requireNumber });
    const valid = !result.error;
    if (focus) input.dataset.blurred = 'true';
    const displayError = showError && !valid &&
        (input.dataset.blurred === 'true' || (input.dataset.touched === 'true' && !!template.trim()));
    input.setAttribute('aria-invalid', String(displayError));
    if (displayError) input.setAttribute('aria-describedby', error.id);
    else input.removeAttribute('aria-describedby');
    error.textContent = displayError ? result.error : '';
    error.hidden = !displayError;
    if (displayError && focus) { openSettingFor(input); input.focus(); }
    return valid;
}

function getCurrentTextOverlap() {
    const position = isPageNumberingEnabled() ? DOMCache.getElementById('page-number-position').value : null;
    const header = isTextLineEnabled('header') ? DOMCache.getElementById('header-text-alignment').value : null;
    const footer = isTextLineEnabled('footer') ? DOMCache.getElementById('footer-text-alignment').value : null;
    return getTextOverlap(position, header, footer);
}

/**
 * Side-effect-free version of the merge-time checks, for the live preview:
 * it must not reveal untouched field errors or move focus while the user types.
 * @returns {string|null} what is invalid, or null when a build can proceed
 */
function getOutputSettingsProblem(files = selectedFiles) {
    if (getSelectedImageMargins() === null) return 'image margin';
    const enabled = { 'page-number': isPageNumberingEnabled(), header: isTextLineEnabled('header'),
        footer: isTextLineEnabled('footer') };
    if (needsNumberingStart(enabled['page-number'], enabled.header, enabled.footer) &&
        parsePageNumberStart(DOMCache.getElementById('page-number-start').value) === null) return 'start number';
    if (getTextItems().some(item =>
        parsePageNumberTemplate(item.template, { requireNumber: item.name === 'page number' }).error)) return 'template';
    if (Object.entries(enabled).some(([kind, on]) =>
        on && parseTextMargin(DOMCache.getElementById(`${kind}-margin`).value) === null)) return 'margin';
    if (getCurrentTextOverlap()) return 'overlap';
    if (isWatermarkEnabled() && getWatermarkType() === 'image' && !hasWatermarkImage()) return 'watermark image';
    if (files.some(file => file.pageRange?.trim() && Number.isInteger(file.pageCount) &&
        parsePageRangeSelection(file.pageRange, file.pageCount).invalidTokens.length)) return 'page range';
    return null;
}

function validateTextOverlap(focus = false) {
    const overlap = getCurrentTextOverlap();
    for (const kind of ['header', 'footer']) {
        const input = DOMCache.getElementById(`${kind}-text-alignment`);
        const error = DOMCache.getElementById(`${kind}-text-alignment-error`);
        const invalid = overlap === kind;
        input.setAttribute('aria-invalid', String(invalid));
        if (invalid) input.setAttribute('aria-describedby', error.id);
        else input.removeAttribute('aria-describedby');
        error.hidden = !invalid;
        if (invalid && focus) { openSettingFor(input); input.focus(); }
    }
    return !overlap;
}

function isWatermarkEnabled() {
    return DOMCache.getElementById("add-watermark").checked;
}

function getWatermarkText() {
    return DOMCache.getElementById("watermark-text").value || "PDFMerge";
}

/**
 * Parses a page range string (e.g. "1-3,5,8") into 0-based page indices.
 * @param {string} pageRangeValue - The raw page range input
 * @param {number} totalPages - Number of pages in the source PDF
 * @returns {{pageIndices: number[], invalidTokens: string[]}} Indices in the
 *   order typed (repeats kept) plus any tokens that could not be parsed or are
 *   out of range
 */
function getSelectedPageIndicesForFile(file, totalPages) {
    const pageRangeValue = (file.pageRange ?? '').trim();
    if (!pageRangeValue) {
        return null; // Empty input means use all pages
    }

    const { pageIndices, invalidTokens } = parsePageRangeSelection(pageRangeValue, totalPages);

    if (invalidTokens.length) throw new Error(`Invalid page range "${invalidTokens[0]}" for ${file.name}.`);

    return pageIndices;
}

export { convertToPDF, cancelPDFProcessing, normalizePageBoxes, resizePdfPageToOutputSize, formatExifGpsCoordinates, parsePageRangeSelection, validatePageNumberStart, validatePageNumberTemplate, validateTextTemplate, validateTextOverlap, validateTextMargin, validateImageMargins, getOutputSettingsProblem, isDuplexPaddingEnabled };
