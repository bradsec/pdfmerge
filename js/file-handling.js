/**
 * @fileoverview File handling operations including upload, validation, and display
 * @author BRADSEC
 */

import { createIcon } from './icons.js?v=1.3.25';
import { formatFileSize, displayFlashMessage, getFormattedCurrentDate } from './utils.js?v=1.3.25';
import { CardDragManager } from './card-drag-manager.js?v=1.3.25';
import { CardExplosion } from './card-explosion.js?v=1.3.25';
import { DOMCache } from './dom-cache.js?v=1.3.25';
import { renderPdfThumbnail, isPdfEncrypted } from './pdf-thumbnail.js?v=1.3.25';
import { getPdfThumbnailPreviewState } from './thumbnail-orientation.js?v=1.3.25';
import { parsePageRangeSelection } from './page-range.js?v=1.3.25';

// File handling constants
const FILE_CONFIG = {
    MAX_FILE_SIZE: 50 * 1024 * 1024, // 50MB
    SUPPORTED_EXTENSIONS: ["pdf", "jpg", "jpeg", "png", "gif", "webp"],
    IMAGE_EXTENSIONS: [".jpg", ".jpeg", ".png", ".gif", ".webp"],
    IMAGE_LAYOUT_OPTIONS: [
        { value: "default", label: "Default Margins" },
        { value: "cover", label: "Cover" },
        { value: "fit", label: "Fit" }
    ]
};

// Application state
const selectedFiles = [];
let nextSelectedFileId = 0;
// Clearing the list invalidates imports that are still being read.
let selectionGeneration = 0;
let pendingListWork = Promise.resolve();

/**
 * Runs list changes that render cards one at a time. Overlapping imports would
 * otherwise append cards in a different order from selectedFiles.
 */
function enqueueListWork(task) {
    const run = pendingListWork.then(task);
    pendingListWork = run.catch(() => {});
    return run;
}

/**
 * Checks if a file entry is a blank page sentinel
 * @param {Object} file - The file or sentinel to check
 * @returns {boolean} True if it is a blank page sentinel
 */
function isBlankPage(fileEntry) {
    return fileEntry && fileEntry.type === 'blank';
}

function createFileFingerprint(file) {
    return [file.name, file.size, file.lastModified, file.type].join('::');
}

function createSelectedFileEntry(file) {
    const extension = file.name.split(".").pop().toLowerCase();
    return {
        id: `file-entry-${Date.now()}-${nextSelectedFileId++}`,
        type: 'file',
        file,
        name: file.name,
        size: file.size,
        mimeType: file.type,
        extension,
        imageLayout: FILE_CONFIG.IMAGE_EXTENSIONS.includes(`.${extension}`) ? getDefaultImageLayout() : null,
        imageRotation: 0,
        rotation: 0,
        // Held on the entry, not in storage, so two copies of the same file
        // can use different ranges and the value survives card re-renders
        pageRange: ''
    };
}

function createBlankPageEntry() {
    return {
        id: `blank-entry-${Date.now()}-${nextSelectedFileId++}`,
        type: 'blank',
        name: 'Blank Page',
        size: 0,
        rotation: 0
    };
}

function findSelectedFileIndexById(fileId) {
    return selectedFiles.findIndex((fileEntry) => fileEntry.id === fileId);
}

function getDefaultImageLayout() {
    return "default";
}

function getImageLayoutValue(fileEntry) {
    return normalizeImageLayoutValue(fileEntry?.imageLayout || getDefaultImageLayout());
}

function normalizeImageLayoutValue(layout) {
    if (!layout || typeof layout !== "string") {
        return "default";
    }
    // Migrate old value names (rotated variants collapse to their base; imageRotation defaults to 0)
    if (layout === "landscape") return "default";
    if (layout === "cover-landscape" || layout === "cover-rotated") return "cover";
    if (layout === "fit-landscape" || layout === "fit-rotated") return "fit";
    if (layout === "default-rotated") return "default";
    const validLayouts = FILE_CONFIG.IMAGE_LAYOUT_OPTIONS.map((opt) => opt.value);
    if (validLayouts.includes(layout)) {
        return layout;
    }
    return "default";
}

function getImagePageOrientation(rotation) {
    const normalizedRotation = ((rotation % 360) + 360) % 360;
    return normalizedRotation === 90 || normalizedRotation === 270 ? "landscape" : "portrait";
}

function getOrientationFromDimensions(width, height) {
    if (!width || !height) {
        return "unknown";
    }

    if (Math.abs(width - height) < 1) {
        return "square";
    }

    return width > height ? "landscape" : "portrait";
}

function getEffectiveOrientation(baseOrientation, rotation) {
    const normalizedRotation = ((rotation % 360) + 360) % 360;

    if (baseOrientation === "portrait" || baseOrientation === "landscape") {
        if (normalizedRotation === 90 || normalizedRotation === 270) {
            return baseOrientation === "portrait" ? "landscape" : "portrait";
        }

        return baseOrientation;
    }

    if (normalizedRotation === 90 || normalizedRotation === 270) {
        return "landscape";
    }

    return "portrait";
}

function describeOrientation(baseOrientation, rotation) {
    const effectiveOrientation = getEffectiveOrientation(baseOrientation, rotation);

    if (effectiveOrientation === "portrait") {
        return {
            key: "portrait",
            label: "Portrait",
            title: "Output page orientation is portrait"
        };
    }

    if (effectiveOrientation === "landscape") {
        return {
            key: "landscape",
            label: "Landscape",
            title: "Output page orientation is landscape"
        };
    }
}

function getNextRotationState(rotation) {
    const normalizedRotation = ((rotation % 360) + 360) % 360;
    const nextRotation = (normalizedRotation + 90) % 360;

    return {
        label: "Page Orientation",
        rotation: nextRotation,
        title: `Rotate page 90° clockwise (current: ${normalizedRotation}°, next: ${nextRotation}°)`
    };
}

function getVisualPageRotation(fileEntry) {
    if (typeof fileEntry?.rotationVisual === "number") {
        return fileEntry.rotationVisual;
    }

    return fileEntry?.rotation ?? 0;
}

function getThumbnailPreviewLayout(fileEntry) {
    const layout = getImageLayoutValue(fileEntry);
    const ir = fileEntry.imageRotation ?? 0;
    const sideways = ir === 90 || ir === 270;

    if (layout === "cover") return sideways ? "cover-rotated" : "cover";
    if (layout === "fit") return sideways ? "fit-rotated" : "fit";
    return sideways ? "default-rotated" : "default";
}

function getImageContentRotation(fileEntry) {
    if (typeof fileEntry?.imageRotationVisual === "number") {
        return fileEntry.imageRotationVisual;
    }

    return fileEntry?.imageRotation ?? 0;
}

function getImageLayoutScale(fileEntry) {
    const layout = getImageLayoutValue(fileEntry);
    const ir = fileEntry.imageRotation ?? 0;
    if (layout === "cover" && (ir === 90 || ir === 270)) return 4 / 3;
    return 1;
}

function getNextImageRotationState(imageRotation) {
    const normalized = ((imageRotation % 360) + 360) % 360;
    const next = (normalized + 90) % 360;
    return {
        label: "Image Rotation",
        imageRotation: next,
        title: `Rotate image 90° clockwise (current: ${normalized}°, next: ${next}°)`
    };
}

// PDF page count cache to avoid repeated parsing
const pdfPageCountCache = new Map();
const thumbnailUrlCache = new Map();
const pdfThumbnailPromiseCache = new Map();
const imageResolutionCache = new Map();

// Drag manager instance
let dragManager = null;
let sortControlBound = false;

function sortFileEntriesInPlace(entries, sortOrder) {
    const compare = {
        'name-asc': (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
        'name-desc': (a, b) => b.name.localeCompare(a.name, undefined, { numeric: true, sensitivity: 'base' }),
        oldest: (a, b) => a.file.lastModified - b.file.lastModified,
        newest: (a, b) => b.file.lastModified - a.file.lastModified
    }[sortOrder];
    if (!compare) return;

    const sortedFiles = entries.filter((entry) => !isBlankPage(entry)).sort(compare);
    let fileIndex = 0;
    entries.forEach((entry, index) => {
        if (!isBlankPage(entry)) entries[index] = sortedFiles[fileIndex++];
    });
}

function sortSelectedFiles(sortOrder) {
    return enqueueListWork(() => sortAndRender(sortOrder));
}

async function sortAndRender(sortOrder) {
    clearResultLink();
    sortFileEntriesInPlace(selectedFiles, sortOrder);
    await updateSelectedFilesList();
    const labels = { 'name-asc': 'name A-Z', 'name-desc': 'name Z-A', oldest: 'oldest first', newest: 'newest first' };
    if (labels[sortOrder]) displayFlashMessage(`Sorted by ${labels[sortOrder]}`, 'success');
}

/**
 * Handles file input change events
 * @param {Event} event - The file input change event
 */
async function handleFileInputChange(event) {
    const fileInput = event.target;
    const files = Array.from(fileInput.files);
    // Clear the input so selecting the same file again re-fires change
    fileInput.value = "";
    await addFiles(files);
}

let activeImports = 0;

async function addFiles(files) {
    const generation = selectionGeneration;
    const spinner = DOMCache.getElementById("spinner");
    DOMCache.getElementById("file-link").style.display = "none";
    spinner.style.display = "block";
    activeImports++;
    try {
        await enqueueListWork(async () => {
            const appendedEntries = await appendFilesToSelection(files, generation);
            await appendSelectedFileEntriesToList(appendedEntries);
            if (generation !== selectionGeneration || !appendedEntries.length) return;
            displayFlashMessage(appendedEntries.length === 1
                ? `Added ${appendedEntries[0].name}` : `Added ${appendedEntries.length} files`, 'success');
        });
    } catch (error) {
        console.error("Error adding files:", error);
        displayFlashMessage("Could not add the files. Please try again.", "danger");
    } finally {
        updateDropAreaState();
        if (--activeImports === 0) spinner.style.display = "none";
    }
}

async function handleDropArea(event) {
    event.preventDefault();
    DOMCache.getElementById("drop-area").classList.remove("drag");
    await addFiles(Array.from(event.dataTransfer.files));
}

async function addBlankPage() {
    const generation = selectionGeneration;
    await enqueueListWork(async () => {
        if (generation !== selectionGeneration) return;
        clearResultLink();
        const entry = createBlankPageEntry();
        selectedFiles.push(entry);
        try {
            await appendSelectedFileEntriesToList([entry]);
            displayFlashMessage(`Blank page added at position ${selectedFiles.indexOf(entry) + 1}`, 'success');
        } catch {
            // card rendering failed — entry is still in selectedFiles, full re-render recovers
            await updateSelectedFilesList();
        }
    });
}

/**
 * Checks if a file type is supported by the application
 * @param {File} file - The file to check
 * @returns {boolean} True if file type is supported
 */
function isSupportedFileType(file) {
    if (!file) return false;
    if (isBlankPage(file)) return true;
    const extension = file.extension || file.name.split(".").pop().toLowerCase();
    return FILE_CONFIG.SUPPORTED_EXTENSIONS.includes(extension);
}

function isPdfFileObject(file) {
    if (isBlankPage(file)) return false;
    const extension = file.extension || file.name.split(".").pop().toLowerCase();
    return file.type === "application/pdf" || extension === "pdf";
}

async function appendFilesToSelection(files, generation = selectionGeneration) {
    const appendedEntries = [];
    const blockedEncrypted = [];
    const skippedFiles = [];

    for (const file of files) {
        if (!file) {
            continue;
        }

        if (!isSupportedFileType(file)) {
            skippedFiles.push(`${file.name} (unsupported type)`);
            continue;
        }

        if (!isBlankPage(file) && file.size > FILE_CONFIG.MAX_FILE_SIZE && !isPdfFileObject(file)) {
            skippedFiles.push(`${file.name} (over the 50 MB image size limit)`);
            continue;
        }

        // Reject encrypted PDFs: they would merge as blank or garbled pages.
        const encrypted = isPdfFileObject(file) && await isPdfEncrypted(file);
        // The list was cleared while this file was being read.
        if (generation !== selectionGeneration) return [];
        if (encrypted) {
            blockedEncrypted.push(file.name);
            continue;
        }

        const fileEntry = createSelectedFileEntry(file);
        clearResultLink();
        selectedFiles.push(fileEntry);
        appendedEntries.push(fileEntry);
    }

    if (blockedEncrypted.length > 0) {
        const names = blockedEncrypted.join(", ");
        displayFlashMessage(
            `Protected PDF skipped: ${names}. Remove its protection first at pdfprotect.me, then add the file again.`,
            "warning",
            10000
        );
    }

    if (skippedFiles.length > 0) {
        displayFlashMessage(
            `Skipped: ${skippedFiles.join(", ")}.`,
            "warning",
            10000
        );
    }

    return appendedEntries;
}

/**
 * Creates a file card DOM element for display in the file list
 * @param {File} file - The file object
 * @param {number} index - The index of the file in the array
 * @returns {Promise<HTMLElement>} The created list item element
 */
async function createFileCard(fileEntry, index) {
    if (isBlankPage(fileEntry)) {
        const listItem = document.createElement("li");
        listItem.className = "flex-item";
        listItem.id = fileEntry.id;
        listItem.dataset.fileId = fileEntry.id;

        const fileInfoContainer = document.createElement("div");
        fileInfoContainer.className = "file-info-container";

        const cardHeader = document.createElement("div");
        cardHeader.className = "card-header";

        const cardMeta = document.createElement("div");
        cardMeta.className = "card-meta";

        const cardMetaTopRow = document.createElement("div");
        cardMetaTopRow.className = "card-meta-top-row";

        const orderNumber = createOrderButton(fileEntry, index);

        const typeBadge = document.createElement("span");
        typeBadge.className = "file-type-badge blank";
        typeBadge.textContent = "BLANK";

        const orientationBadge = document.createElement("span");
        orientationBadge.className = "orientation-badge orientation-badge--portrait";
        orientationBadge.textContent = "Portrait";
        orientationBadge.title = "Blank pages are added in portrait orientation";
        orientationBadge.hidden = true;

        cardMetaTopRow.appendChild(orderNumber);
        cardMeta.appendChild(cardMetaTopRow);
        cardMeta.appendChild(orientationBadge);

        const thumbnailWrapper = document.createElement("div");
        thumbnailWrapper.className = "card-thumbnail-wrapper blank-page-preview";
        thumbnailWrapper.appendChild(createIcon('file-text'));

        const blankCard = document.createElement("div");
        blankCard.className = "blank-page-card file-name";
        blankCard.innerHTML = `<span>Blank Page</span>`;

        const deleteButton = document.createElement("button");
        deleteButton.className = "delete-file-button";
        deleteButton.type = "button";
        deleteButton.appendChild(createIcon('trash-2'));
        deleteButton.title = "Remove blank page";
        deleteButton.setAttribute("aria-label", "Remove blank page");
        deleteButton.setAttribute("data-file-id", fileEntry.id);
        deleteButton.addEventListener("click", (e) => {
            e.stopPropagation();
            const currentFileId = e.currentTarget.getAttribute("data-file-id");
            removeFileFromList(currentFileId);
        });

        const rotationControls = document.createElement("div");
        rotationControls.className = "rotation-controls";
        rotationControls.appendChild(deleteButton);
        cardHeader.appendChild(cardMeta);
        cardHeader.appendChild(typeBadge);
        thumbnailWrapper.appendChild(cardHeader);
        fileInfoContainer.appendChild(thumbnailWrapper);
        fileInfoContainer.appendChild(rotationControls);
        fileInfoContainer.appendChild(blankCard);
        const blankMeta = document.createElement("div");
        blankMeta.className = "card-top-meta";
        fileInfoContainer.appendChild(blankMeta);
        const blankFooter = document.createElement("div");
        blankFooter.className = "card-footer";
        fileInfoContainer.appendChild(blankFooter);
        listItem.appendChild(fileInfoContainer);
        return listItem;
    }

    // Create the file card container
    const listItem = document.createElement("li");
    listItem.className = "flex-item";
    listItem.id = fileEntry.id;

    const fileExtension = fileEntry.extension || fileEntry.name.split(".").pop().toLowerCase();
    const fileSize = formatFileSize(fileEntry.size);
    const isImageFile = ["jpg", "jpeg", "webp", "gif", "png"].includes(fileExtension);
    
    // Create card header with order number and type badge
    const cardHeader = document.createElement("div");
    cardHeader.className = "card-header";

    const cardMeta = document.createElement("div");
    cardMeta.className = "card-meta";

    const cardMetaTopRow = document.createElement("div");
    cardMetaTopRow.className = "card-meta-top-row";
    
    const orderNumber = createOrderButton(fileEntry, index);

    const typeBadge = document.createElement("span");
    typeBadge.className = `file-type-badge ${isImageFile ? 'image' : 'pdf'}`;
    typeBadge.textContent = fileExtension.toUpperCase();

    const orientationBadge = document.createElement("span");
    orientationBadge.className = "orientation-badge orientation-badge--unknown";
    orientationBadge.hidden = true;
    
    cardMetaTopRow.appendChild(orderNumber);
    cardMeta.appendChild(cardMetaTopRow);
    cardMeta.appendChild(orientationBadge);
    cardHeader.appendChild(cardMeta);
    cardHeader.appendChild(typeBadge);
    
    // Create card body with file name
    const cardBody = document.createElement("div");
    cardBody.className = "card-body";
    const cardFooter = document.createElement("div");
    cardFooter.className = "card-footer";
    
    const fileNameSpan = document.createElement("div");
    fileNameSpan.className = "file-name";
    // Extract just the filename without extension for cleaner display
    const nameWithoutExt = fileEntry.name.substring(0, fileEntry.name.lastIndexOf('.')) || fileEntry.name;
    fileNameSpan.textContent = nameWithoutExt;
    fileNameSpan.title = nameWithoutExt; // Show full name on hover
    
    cardBody.appendChild(fileNameSpan);
    
    // Add page range input for PDF files or resolution display for images
    if (fileExtension === "pdf") {
        const pageRangeInput = document.createElement("input");
        pageRangeInput.type = "text";
        pageRangeInput.className = "pdf-page-range-input";
        pageRangeInput.placeholder = "All pages";
        pageRangeInput.setAttribute("data-file-id", fileEntry.id);
        pageRangeInput.title = "Ranges (1-5), individual pages (1,3,7), or mixed (1-3,5,8). Leave empty for all pages.";
        
        pageRangeInput.value = fileEntry.pageRange ?? '';
        const pageRangeError = document.createElement("p");
        pageRangeError.className = "pdf-page-range-error";
        pageRangeError.id = `${fileEntry.id}-range-error`;
        pageRangeError.hidden = true;
        const validateRange = () => {
            const invalidToken = pageRangeInput.value.trim()
                ? parsePageRangeSelection(pageRangeInput.value,
                    fileEntry.pageCount ?? Number.MAX_SAFE_INTEGER,
                    fileEntry.pageCount !== null && fileEntry.pageCount !== undefined).invalidTokens[0]
                : undefined;
            pageRangeInput.setAttribute("aria-invalid", invalidToken === undefined ? "false" : "true");
            if (invalidToken === undefined) {
                pageRangeInput.removeAttribute("aria-describedby");
                pageRangeError.hidden = true;
                pageRangeError.textContent = "";
                return true;
            }
            pageRangeInput.setAttribute("aria-describedby", pageRangeError.id);
            pageRangeError.textContent = `Invalid page range token: "${invalidToken || '(empty)'}".`;
            pageRangeError.hidden = false;
            return false;
        };
        pageRangeInput.addEventListener("input", () => {
            fileEntry.pageRange = pageRangeInput.value;
            validateRange();
        });
        pageRangeInput.addEventListener("blur", validateRange);
        validateRange();

        // A persistent label: the placeholder alone disappears once typed in
        // and is not a reliable accessible name.
        const pageRangeLabel = document.createElement("label");
        pageRangeLabel.className = "pdf-page-range-label";
        pageRangeLabel.append("Pages", pageRangeInput);

        cardFooter.appendChild(pageRangeLabel);
        cardFooter.appendChild(pageRangeError);
    } else if (isImageFile) {
        const imageLayoutSelect = document.createElement("select");
        imageLayoutSelect.className = "image-layout-card-select";
        imageLayoutSelect.title = "Choose how this image is placed on its output page";

        FILE_CONFIG.IMAGE_LAYOUT_OPTIONS.forEach((option) => {
            const optionElement = document.createElement("option");
            optionElement.value = option.value;
            optionElement.textContent = option.label;
            imageLayoutSelect.appendChild(optionElement);
        });

        imageLayoutSelect.value = getImageLayoutValue(fileEntry);

        const imageLayoutLabel = document.createElement("label");
        imageLayoutLabel.className = "image-layout-card-label";
        imageLayoutLabel.append("Margins", imageLayoutSelect);
        cardFooter.appendChild(imageLayoutLabel);
    }
    
    // Create card footer with metadata
    const cardTopMeta = document.createElement("div");
    cardTopMeta.className = "card-top-meta";

    const fileSizeSpan = document.createElement("span");
    fileSizeSpan.className = "file-size";
    fileSizeSpan.textContent = fileSize;
    cardTopMeta.appendChild(fileSizeSpan);

    if (fileExtension === "pdf") {
        try {
            const pageCount = await getPDFPageCount(fileEntry.file);
            fileEntry.pageCount = pageCount;
            const rangeInput = cardFooter.querySelector('.pdf-page-range-input');
            if (rangeInput) rangeInput.dispatchEvent(new Event('blur'));
            if (pageCount && pageCount > 0) {
                const filePagesSpan = document.createElement("span");
                filePagesSpan.className = "file-pages";
                filePagesSpan.textContent = `${pageCount} ${pageCount === 1 ? 'page' : 'pages'}`;
                cardTopMeta.prepend(filePagesSpan);
            }
        } catch (error) {
            console.error("Error getting PDF page count:", error);
        }
    } else if (isImageFile) {
        const resolutionSpan = document.createElement("span");
        resolutionSpan.className = "file-pages";
        getImageResolution(fileEntry.file).then(resolution => {
            if (resolution) resolutionSpan.textContent = `${resolution.width} × ${resolution.height}`;
        }).catch(() => {});
        cardTopMeta.prepend(resolutionSpan);
    }
    
    // Create file info container
    const fileInfoContainer = document.createElement("div");
    fileInfoContainer.className = "file-info-container";

    // Create delete button
    const deleteButton = document.createElement("button");
    deleteButton.className = "delete-file-button";
    deleteButton.type = "button";
    deleteButton.appendChild(createIcon('trash-2'));
    deleteButton.title = "Remove file";
    deleteButton.setAttribute("aria-label", `Remove ${fileEntry.name}`);
    deleteButton.setAttribute("data-file-id", fileEntry.id);
    deleteButton.addEventListener("click", (e) => {
        e.stopPropagation();
        removeFileFromList(e.currentTarget.getAttribute("data-file-id"));
    });

    // Add unique view transition name for smooth animations
    listItem.style.viewTransitionName = `card-${fileEntry.id}`;

    // Add unique ID for drag tracking
    listItem.dataset.fileId = fileEntry.id;

    // Thumbnail preview (image or PDF page 1) in an overflow-clip wrapper
    let thumbnail = null;
    let thumbnailContentElement = null;
    const isPdfFile = fileExtension === "pdf";
    // Size and page count read as a caption under the file name.
    fileNameSpan.after(cardTopMeta);

    const updateOrientationBadge = () => {
        const baseOrientation = isImageFile ? "portrait" : fileEntry.baseOrientation;
        const orientation = describeOrientation(baseOrientation, fileEntry.rotation);
        orientationBadge.className = `orientation-badge orientation-badge--${orientation.key}`;
        orientationBadge.textContent = orientation.label;
        orientationBadge.title = orientation.title;
    };

    if (isImageFile || isPdfFile) {
        const wrapper = document.createElement("div");
        wrapper.className = isPdfFile ? "card-thumbnail-wrapper card-thumbnail-wrapper--pdf" : "card-thumbnail-wrapper";

        const frame = document.createElement("div");
        frame.className = "card-thumbnail-frame";

        const page = document.createElement("div");
        page.className = "card-thumbnail-page";
        const pageSurface = document.createElement("div");
        pageSurface.className = "card-thumbnail-surface";
        if (isPdfFile) {
            pageSurface.classList.add("card-thumbnail-surface--pdf");
        }
        const thumbnailContent = document.createElement("div");
        thumbnailContent.className = "card-thumbnail-content";
        if (isPdfFile) {
            thumbnailContent.classList.add("card-thumbnail-content--pdf");
        } else {
            thumbnailContent.classList.add("card-thumbnail-content--image");
        }
        thumbnailContentElement = thumbnailContent;

        thumbnail = document.createElement("img");
        thumbnail.className = "card-thumbnail";
        if (isPdfFile) {
            thumbnail.classList.add("card-thumbnail--pdf");
        }
        thumbnail.alt = fileEntry.name;

        try {
            const thumbnailUrl = await getThumbnailUrl(fileEntry, isPdfFile);
            if (thumbnailUrl) {
                thumbnail.src = thumbnailUrl;
            }
        } catch {
            // Rendering failed — thumbnail stays blank
        }

        thumbnailContent.appendChild(thumbnail);
        pageSurface.appendChild(thumbnailContent);
        page.appendChild(pageSurface);
        frame.appendChild(page);
        wrapper.appendChild(frame);
        wrapper.appendChild(cardHeader);
        fileInfoContainer.appendChild(wrapper);
    }

    // Initialise rotation state
    if (fileEntry.rotation === undefined) fileEntry.rotation = 0;
    if (fileEntry.rotationVisual === undefined) {
        fileEntry.rotationVisual = ((fileEntry.rotation % 360) + 360) % 360;
    }

    const rotationControls = document.createElement("div");
    rotationControls.className = "rotation-controls";

    const orientationToggleBtn = document.createElement("button");
    orientationToggleBtn.type = "button";
    orientationToggleBtn.className = "orientation-toggle-btn";
    orientationToggleBtn.appendChild(createIcon('rotate-cw-square'));

    const syncPreviewFrameOrientation = () => {
        if (!fileInfoContainer) {
            return;
        }

        const baseOrientation = isImageFile ? "portrait" : fileEntry.baseOrientation;
        const effectiveOrientation = isImageFile
            ? getImagePageOrientation(fileEntry.rotation)
            : getEffectiveOrientation(baseOrientation, fileEntry.rotation);
        listItem.dataset.orientation = effectiveOrientation === "landscape" ? "landscape" : "portrait";
        if (isPdfFile) {
            const previewState = getPdfThumbnailPreviewState(baseOrientation, fileEntry.rotation, getVisualPageRotation(fileEntry));
            if (thumbnailContentElement) {
                thumbnailContentElement.dataset.pdfRotationMode = previewState.isSideways ? 'sideways' : 'upright';
            }
            listItem.style.setProperty('--thumbnail-rotation', `${previewState.shellRotation}deg`);
            listItem.style.setProperty('--thumbnail-pdf-content-rotation', `${previewState.contentRotation}deg`);
        } else {
            listItem.style.setProperty(
                '--thumbnail-rotation',
                `${getVisualPageRotation(fileEntry)}deg`
            );
            listItem.style.removeProperty('--thumbnail-pdf-content-rotation');
            if (thumbnailContentElement) {
                delete thumbnailContentElement.dataset.pdfRotationMode;
            }
        }
        listItem.style.setProperty('--thumbnail-page-scale', '1');
        if (isImageFile) {
            listItem.dataset.imageLayout = getThumbnailPreviewLayout(fileEntry);
            listItem.style.setProperty('--thumbnail-image-rotation', `${getImageContentRotation(fileEntry)}deg`);
            listItem.style.setProperty('--thumbnail-image-scale', `${getImageLayoutScale(fileEntry)}`);
        }
    };

    const syncOrientationUi = () => {
        updateOrientationBadge();
        syncPreviewFrameOrientation();

        const toggleState = getNextRotationState(fileEntry.rotation);
        orientationToggleBtn.title = toggleState.title;
        orientationToggleBtn.setAttribute('aria-label', toggleState.title);
    };

    syncOrientationUi();

    orientationToggleBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const toggleState = getNextRotationState(fileEntry.rotation);
        fileEntry.rotation = toggleState.rotation;
        fileEntry.rotationVisual = (fileEntry.rotationVisual ?? fileEntry.rotation) + 90;
        syncOrientationUi();
    });

    const imageLayoutSelect = isImageFile ? cardFooter.querySelector('.image-layout-card-select') : null;
    if (imageLayoutSelect) {
        imageLayoutSelect.addEventListener("click", (e) => e.stopPropagation());
        imageLayoutSelect.addEventListener("change", (e) => {
            fileEntry.imageLayout = e.currentTarget.value;
            syncOrientationUi();
        });
    }

    rotationControls.appendChild(orientationToggleBtn);

    if (isImageFile) {
        if (fileEntry.imageRotation === undefined) fileEntry.imageRotation = 0;
        if (fileEntry.imageRotationVisual === undefined) {
            fileEntry.imageRotationVisual = ((fileEntry.imageRotation % 360) + 360) % 360;
        }
        const imageRotationBtn = document.createElement("button");
        imageRotationBtn.type = "button";
        imageRotationBtn.className = "orientation-toggle-btn";
        imageRotationBtn.appendChild(createIcon('rotate-cw'));
        const syncImageRotationBtn = () => {
            const state = getNextImageRotationState(fileEntry.imageRotation);
            imageRotationBtn.title = state.title;
            imageRotationBtn.setAttribute('aria-label', state.title);
        };
        syncImageRotationBtn();
        imageRotationBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            const state = getNextImageRotationState(fileEntry.imageRotation);
            fileEntry.imageRotation = state.imageRotation;
            fileEntry.imageRotationVisual = (fileEntry.imageRotationVisual ?? 0) + 90;
            syncImageRotationBtn();
            syncPreviewFrameOrientation();
        });
        rotationControls.appendChild(imageRotationBtn);
    }

    if (isImageFile) {
        getImageResolution(fileEntry.file).then((resolution) => {
            if (resolution) {
                syncOrientationUi();
            }
        }).catch(() => {
            syncOrientationUi();
        });
    } else if (thumbnail) {
        const updatePdfOrientation = () => {
            fileEntry.baseOrientation = getOrientationFromDimensions(thumbnail.naturalWidth, thumbnail.naturalHeight);
            syncOrientationUi();
        };

        if (thumbnail.complete && thumbnail.naturalWidth > 0) {
            updatePdfOrientation();
        } else {
            thumbnail.addEventListener("load", updatePdfOrientation, { once: true });
        }
    } else {
        syncOrientationUi();
    }
    rotationControls.appendChild(deleteButton);
    fileInfoContainer.appendChild(rotationControls);
    fileInfoContainer.appendChild(cardBody);
    fileInfoContainer.appendChild(cardFooter);

    listItem.appendChild(fileInfoContainer);

    return listItem;
}

async function updateSelectedFilesList(skipDragReinit = false) {
    try {
        const fileList = DOMCache.getElementById("selected-files-list");
        if (!fileList) {
            console.error("File list element not found");
            return;
        }

        const fragment = document.createDocumentFragment();
        const validFiles = selectedFiles.filter((fileEntry) => isSupportedFileType(fileEntry));

        for (let index = 0; index < validFiles.length; index++) {
            const fileEntry = validFiles[index];
            const listItem = await createFileCard(fileEntry, index);
            fragment.appendChild(listItem);
        }

        // Entries can be removed while their cards are still rendering.
        for (const card of Array.from(fragment.children)) {
            if (findSelectedFileIndexById(card.dataset.fileId) < 0) card.remove();
        }

        fileList.innerHTML = "";
        fileList.appendChild(fragment);

        if (skipDragReinit) {
            if (dragManager) dragManager.makeDraggable();
        } else {
            initializeDragManager();
        }
        updateCardOrderLabels();

        updateButtonVisibility();
        updateToggleItemVisibility();
    } catch (error) {
        console.error("Error updating file list:", error);
        displayFlashMessage("Could not update the file list. Please try adding the files again.", "danger");
        if (selectedFiles.length > 0) {
            updateButtonVisibility();
        }
    }
}

async function appendSelectedFileEntriesToList(fileEntries) {
    if (!fileEntries.length) {
        updateButtonVisibility();
        updateToggleItemVisibility();
        return;
    }

    const fileList = DOMCache.getElementById("selected-files-list");
    if (!fileList) {
        console.error("File list element not found");
        return;
    }

    const fragment = document.createDocumentFragment();
    // Count only file cards; a drag placeholder li would skew the order numbers
    const startIndex = fileList.querySelectorAll('li[data-file-id]').length;

    for (let index = 0; index < fileEntries.length; index++) {
        const fileEntry = fileEntries[index];
        const listItem = await createFileCard(fileEntry, startIndex + index);
        // The entry may have been removed (delete/reset) while the card was
        // rendering; skip it so no ghost card is appended.
        if (findSelectedFileIndexById(fileEntry.id) < 0) {
            continue;
        }
        fragment.appendChild(listItem);
    }

    // Entries can also be removed while LATER cards are still rendering, so
    // re-filter the queued cards right before they hit the DOM.
    for (const queuedCard of Array.from(fragment.children)) {
        if (findSelectedFileIndexById(queuedCard.dataset.fileId) < 0) {
            queuedCard.remove();
        }
    }

    fileList.appendChild(fragment);

    if (dragManager) {
        dragManager.makeDraggable();
    } else {
        initializeDragManager();
    }

    updateCardOrderLabels();
    updateButtonVisibility();
    updateToggleItemVisibility();
}

/**
 * Moves a card to the end of the list (cycling through positions)
 * @param {number} cardIndex - Index of the card to move
 */
async function moveCardToEnd(cardIndex) {
    if (cardIndex < 0 || cardIndex >= selectedFiles.length) {
        return;
    }
    
    // Check for View Transition API support
    if (!document.startViewTransition) {
        // Fallback with simple CSS animation. Look the card up directly:
        // caching a positional selector would return the wrong card later.
        const fileList = DOMCache.getElementById("selected-files-list");
        const cardElement = fileList ? fileList.children[cardIndex] : null;
        if (cardElement) {
            cardElement.style.transform = 'scale(1.1)';
            cardElement.style.transition = 'transform 0.3s ease';
            
            setTimeout(() => {
                cardElement.style.transform = '';
                cardElement.style.transition = '';
            }, 300);
        }
        
        reorderSelectedFiles(cardIndex, selectedFiles.length - 1);
        syncCardDomOrder();
        return;
    }
    
    // Use View Transition API for smooth animation
    document.startViewTransition(() => {
        reorderSelectedFiles(cardIndex, selectedFiles.length - 1);
        syncCardDomOrder();
    });
}

function updateButtonVisibility() {
    const convertButton = DOMCache.getElementById("convert-button");
    const resetButton = DOMCache.getElementById("reset-button");

    const filenameContainer = DOMCache.getElementById("output-filename-container");
    const filenameInput = DOMCache.getElementById("output-filename");

    if (selectedFiles.length > 0) {
        convertButton.style.display = "inline-block";
        resetButton.style.display = "inline-block";
        if (filenameContainer && filenameContainer.style.display === "none") {
            filenameContainer.style.display = "block";
            if (filenameInput && !filenameInput.value) {
                filenameInput.value = `PDFMerge_${getFormattedCurrentDate()}`;
            }
        }
        const blankBtn = DOMCache.getElementById("blank-page-button");
        if (blankBtn) blankBtn.style.display = "inline-block";
    } else {
        convertButton.style.display = "none";
        resetButton.style.display = "none";
        if (filenameContainer) filenameContainer.style.display = "none";
        if (filenameInput) filenameInput.value = "";
        const blankBtn = DOMCache.getElementById("blank-page-button");
        if (blankBtn) blankBtn.style.display = "none";
    }
}

/**
 * Updates visibility of UI toggle items based on selected file types
 */
function updateToggleItemVisibility() {
    const toggleWatermarkItem = DOMCache.getElementById("watermark-details-toggle");
    const paperSizeSelection = DOMCache.getElementById("paper-size-selection");
    const outputOptions = DOMCache.getElementById("output-options");

    toggleWatermarkItem.hidden = selectedFiles.length === 0;
    paperSizeSelection.hidden = selectedFiles.length === 0;
    if (outputOptions) outputOptions.hidden = selectedFiles.length === 0;
}

/**
 * Removes a file from the selected files list with animation
 * @param {number} index - The index of the file to remove
 */
function removeFileFromList(fileId) {
    const index = findSelectedFileIndexById(fileId);
    if (index < 0) return;
    const fileEntry = selectedFiles[index];
    const cardElement = DOMCache.getElementById(fileId);
    const hadFocus = cardElement?.contains(document.activeElement);

    // Drop the file at once so a merge started during the animation excludes
    // it; only the outgoing card stays on screen until the effect ends.
    clearResultLink();
    selectedFiles.splice(index, 1);
    revokeThumbnailUrl(fileEntry);

    if (cardElement) {
        delete cardElement.dataset.fileId;
        cardElement.removeAttribute("id");
        cardElement.inert = true;
        if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
            cardElement.remove();
        } else {
            new CardExplosion().explodeElement(cardElement, () => cardElement.remove());
        }
    }
    if (dragManager) {
        dragManager.makeDraggable();
    }
    updateCardOrderLabels();
    updateDropAreaState();
    updateButtonVisibility();
    updateToggleItemVisibility();
    displayFlashMessage(`Removed ${isBlankPage(fileEntry) ? 'blank page' : fileEntry.name}`, 'info');

    if (hadFocus) {
        const nextEntry = selectedFiles[Math.min(index, selectedFiles.length - 1)];
        const nextButton = nextEntry &&
            DOMCache.getElementById(nextEntry.id)?.querySelector('.delete-file-button');
        (nextButton || DOMCache.getElementById("file-input")).focus();
    }
}

/**
 * Clears the files a finished merge used, keeping any added while it ran.
 */
function removeMergedFiles(mergedEntries) {
    dragManager?.cancelDrag();
    const merged = new Set(mergedEntries);
    if (selectedFiles.every((fileEntry) => merged.has(fileEntry))) {
        resetFiles(true);
        return;
    }
    for (const fileEntry of merged) {
        const index = selectedFiles.indexOf(fileEntry);
        if (index < 0) continue;
        selectedFiles.splice(index, 1);
        revokeThumbnailUrl(fileEntry);
        DOMCache.getElementById(fileEntry.id)?.remove();
    }
    updateCardOrderLabels();
}

function clearResultLink() {
    const fileLink = DOMCache.getElementById("file-link");
    if (fileLink?.dataset.blobUrl) URL.revokeObjectURL(fileLink.dataset.blobUrl);
    if (fileLink) {
        delete fileLink.dataset.blobUrl;
        fileLink.replaceChildren();
        fileLink.style.display = "none";
    }
}

function resetFiles(preserveResult = false) {
    // Safari and Firefox move focus to <body> when the focused convert button
    // is disabled during a merge, so treat <body> as focus to restore too.
    const active = document.activeElement;
    const hadFocus = !active || active === document.body ||
        active === DOMCache.getElementById("reset-button") ||
        active === DOMCache.getElementById("convert-button");
    const hadFiles = selectedFiles.length > 0;
    dragManager?.cancelDrag();
    if (!preserveResult) {
        clearResultLink();
        selectionGeneration++;
    }
    selectedFiles.forEach((fileEntry) => revokeThumbnailUrl(fileEntry));
    selectedFiles.length = 0;
    const fileList = DOMCache.getElementById("selected-files-list");
    fileList.innerHTML = "";
    const fileInput = DOMCache.getElementById("file-input");
    fileInput.value = "";

    updateDropAreaState();
    updateButtonVisibility();
    updateToggleItemVisibility();
    if (hadFiles && !preserveResult) displayFlashMessage('File list cleared', 'info');
    if (hadFocus) {
        const download = preserveResult ? DOMCache.getElementById("file-link")?.querySelector("a") : null;
        (download || DOMCache.getElementById("file-input")).focus();
    }
}

/**
 * Updates the visual state of the drop area based on whether files are selected
 */
function updateDropAreaState() {
    const dropArea = DOMCache.getElementById("drop-area");
    const dropIcon = dropArea.querySelector(".drop-icon");
    const dropText = dropArea.querySelector("p.bold");

    if (selectedFiles.length > 0) {
        dropArea.classList.add("has-files");
        if (dropIcon) dropIcon.style.display = "none";
        if (dropText) dropText.style.display = "none";
    } else {
        dropArea.classList.remove("has-files");
        dropArea.classList.remove("drag");
        if (dropIcon) dropIcon.style.display = "";
        if (dropText) dropText.style.display = "";
    }
}

/**
 * Gets the page count of a PDF file with caching
 * @param {File} file - The PDF file to analyze
 * @returns {Promise<number|null>} The number of pages or null if error
 */
async function getPDFPageCount(file) {
    // Create cache key from file properties
    const cacheKey = `${file.name}_${file.size}_${file.lastModified}`;

    // Check cache first (LRU: on hit, move to end by delete + re-set)
    if (pdfPageCountCache.has(cacheKey)) {
        const value = pdfPageCountCache.get(cacheKey);
        pdfPageCountCache.delete(cacheKey);
        pdfPageCountCache.set(cacheKey, value);
        return value;
    }

    try {
        const fileBytes = await file.arrayBuffer();
        const pdfDoc = await PDFLib.PDFDocument.load(fileBytes, {
            ignoreEncryption: true,
        });
        const pageCount = pdfDoc.getPageCount();

        // Limit cache size to prevent memory issues (evict BEFORE set)
        if (pdfPageCountCache.size >= 100) {
            const firstKey = pdfPageCountCache.keys().next().value;
            pdfPageCountCache.delete(firstKey);
        }

        // Cache the result
        pdfPageCountCache.set(cacheKey, pageCount);

        return pageCount;
    } catch (error) {
        console.error("Error reading PDF page count:", error);
        // Cache null result to avoid repeated failed attempts
        // Evict before set to maintain max size
        if (pdfPageCountCache.size >= 100) {
            const firstKey = pdfPageCountCache.keys().next().value;
            pdfPageCountCache.delete(firstKey);
        }
        pdfPageCountCache.set(cacheKey, null);
        return null;
    }
}

/**
 * Gets the resolution of an image file
 * @param {File} file - The image file to analyze
 * @returns {Promise<{width: number, height: number}>} The width and height of the image
 */
async function getImageResolution(file) {
    const cacheKey = createFileFingerprint(file);

    // Check cache first (LRU: on hit, move to end by delete + re-set)
    if (imageResolutionCache.has(cacheKey)) {
        const value = imageResolutionCache.get(cacheKey);
        imageResolutionCache.delete(cacheKey);
        imageResolutionCache.set(cacheKey, value);
        return value;
    }

    return new Promise((resolve, reject) => {
        const img = new Image();
        const objectURL = URL.createObjectURL(file);

        img.onload = function() {
            URL.revokeObjectURL(objectURL);
            const resolution = {
                width: this.naturalWidth,
                height: this.naturalHeight
            };
            // Limit cache size to prevent memory issues (evict BEFORE set)
            if (imageResolutionCache.size >= 100) {
                imageResolutionCache.delete(imageResolutionCache.keys().next().value);
            }
            imageResolutionCache.set(cacheKey, resolution);
            resolve(resolution);
        };
        img.onerror = function() {
            URL.revokeObjectURL(objectURL);
            reject(new Error('Failed to load image'));
        };
        img.src = objectURL;
    });
}

async function getThumbnailUrl(fileEntry, isPdfFile) {
    if (thumbnailUrlCache.has(fileEntry.id)) {
        return thumbnailUrlCache.get(fileEntry.id);
    }

    if (!isPdfFile) {
        const objectUrl = URL.createObjectURL(fileEntry.file);
        thumbnailUrlCache.set(fileEntry.id, objectUrl);
        return objectUrl;
    }

    if (!pdfThumbnailPromiseCache.has(fileEntry.id)) {
        pdfThumbnailPromiseCache.set(fileEntry.id, renderPdfThumbnail(fileEntry.file, 200));
    }

    let blobUrl;
    try {
        blobUrl = await pdfThumbnailPromiseCache.get(fileEntry.id);
    } finally {
        // Evict on rejection too, otherwise the failed promise is re-awaited
        // forever and the thumbnail can never be retried.
        pdfThumbnailPromiseCache.delete(fileEntry.id);
    }

    // The entry may have been removed (delete/reset) while rendering; never
    // cache a URL for a removed entry, it would leak the blob.
    if (findSelectedFileIndexById(fileEntry.id) < 0) {
        if (blobUrl) URL.revokeObjectURL(blobUrl);
        return null;
    }

    // Rendering can settle with null (e.g. canvas encoding failure); the
    // caller leaves the thumbnail blank, so never cache it as a URL.
    if (blobUrl) {
        thumbnailUrlCache.set(fileEntry.id, blobUrl);
    }
    return blobUrl;
}

function revokeThumbnailUrl(fileEntry) {
    const cachedUrl = thumbnailUrlCache.get(fileEntry.id);
    if (cachedUrl) {
        URL.revokeObjectURL(cachedUrl);
        thumbnailUrlCache.delete(fileEntry.id);
    }

    pdfThumbnailPromiseCache.delete(fileEntry.id);
}

// Guard to prevent recursive calls to initializeDragManager
let isInitializingDragManager = false;

/**
 * Initializes or updates the drag manager for file cards
 */
function initializeDragManager() {
    // Prevent recursive calls
    if (isInitializingDragManager) {
        console.warn('initializeDragManager: Preventing recursive call');
        return;
    }
    
    isInitializingDragManager = true;
    
    try {
        if (!sortControlBound) {
            const sortControl = DOMCache.getElementById("sort-files-select");
            if (sortControl) {
                sortControl.addEventListener("change", async () => {
                    const order = sortControl.value;
                    sortControl.value = "";
                    if (order) await sortSelectedFiles(order);
                });
                sortControlBound = true;
            }
        }
        // Destroy existing drag manager if it exists
        if (dragManager) {
            dragManager.destroy();
            dragManager = null;
        }

        // Only create drag manager if there are files
        if (selectedFiles.length > 0) {
            dragManager = new CardDragManager('#selected-files-list', handleCardReorder);
            dragManager.makeDraggable();
        }
    } finally {
        isInitializingDragManager = false;
    }
}

/**
 * Handle card reordering from drag manager
 * @param {number} fromIndex - Source index
 * @param {number} toIndex - Target index
 */
function handleCardReorder(fromIndex, toIndex) {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) {
        return;
    }

    reorderSelectedFiles(fromIndex, toIndex);
    syncCardDomOrder();
}


function reorderSelectedFiles(fromIndex, toIndex) {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= selectedFiles.length || toIndex >= selectedFiles.length) {
        return;
    }

    clearResultLink();
    const draggedFile = selectedFiles.splice(fromIndex, 1)[0];
    selectedFiles.splice(toIndex, 0, draggedFile);
}

function syncCardDomOrder() {
    const fileList = DOMCache.getElementById("selected-files-list");
    if (!fileList) {
        return;
    }

    const cardElements = selectedFiles.map((fileEntry) => DOMCache.getElementById(fileEntry.id)).filter(Boolean);
    if (cardElements.length !== selectedFiles.length) {
        enqueueListWork(() => updateSelectedFilesList(true));
        return;
    }

    cardElements.forEach((cardElement) => {
        fileList.appendChild(cardElement);
    });

    updateCardOrderLabels();
}

function updateCardOrderLabels() {
    const fileList = DOMCache.getElementById("selected-files-list");
    if (!fileList) {
        return;
    }

    Array.from(fileList.querySelectorAll('li[data-file-id]')).forEach((cardElement, index) => {
        const orderNumber = cardElement.querySelector('.order-number');
        if (!orderNumber) {
            return;
        }

        const fileEntry = selectedFiles[findSelectedFileIndexById(cardElement.dataset.fileId)];
        setOrderButtonLabel(orderNumber, fileEntry?.name ?? "file", index + 1);
    });

    // Reordering can rebuild or move the card, which drops focus; return it to
    // the moved card's order button and announce the new position.
    if (pendingOrderFocusId) {
        const movedButton = fileList.querySelector(`li[data-file-id="${CSS.escape(pendingOrderFocusId)}"] .order-number`);
        const movedEntry = selectedFiles[findSelectedFileIndexById(pendingOrderFocusId)];
        pendingOrderFocusId = null;
        if (movedButton && movedEntry) {
            movedButton.focus();
            announceToolStatus(`${movedEntry.name} moved to position ${selectedFiles.length} of ${selectedFiles.length}`);
        }
    }
}

let pendingOrderFocusId = null;

function announceToolStatus(message) {
    const status = DOMCache.getElementById("tool-status");
    if (status) status.textContent = message;
}

function setOrderButtonLabel(button, fileName, order) {
    button.textContent = order.toString();
    button.title = `Merge order: ${order}. Click to move to end. Alt+Arrow keys move; Alt+Home/End move to first/last.`;
    button.setAttribute("aria-label", `Merge order ${order}: ${fileName}. Click to move to end. Alt+Arrow keys move; Alt+Home or End move to first or last.`);
}

function getKeyboardMoveTarget(key, index, length) {
    return {
        ArrowLeft: Math.max(0, index - 1),
        ArrowUp: Math.max(0, index - 1),
        ArrowRight: Math.min(length - 1, index + 1),
        ArrowDown: Math.min(length - 1, index + 1),
        Home: 0,
        End: length - 1
    }[key];
}

function createOrderButton(fileEntry, index) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "order-number";
    setOrderButtonLabel(button, fileEntry.name, index + 1);
    button.addEventListener("keydown", (event) => {
        if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const currentIndex = findSelectedFileIndexById(fileEntry.id);
        if (currentIndex < 0) return;
        const targetIndex = getKeyboardMoveTarget(event.key, currentIndex, selectedFiles.length);
        if (targetIndex === undefined) return;
        event.preventDefault();
        if (targetIndex === currentIndex) return;
        reorderSelectedFiles(currentIndex, targetIndex);
        syncCardDomOrder();
        button.focus();
        announceToolStatus(`Moved ${fileEntry.name} to position ${targetIndex + 1} of ${selectedFiles.length}`);
    });
    button.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();

        const currentIndex = findSelectedFileIndexById(fileEntry.id);
        if (currentIndex < 0) return;
        if (currentIndex === selectedFiles.length - 1) {
            announceToolStatus(`${fileEntry.name} is already last`);
            return;
        }

        pendingOrderFocusId = fileEntry.id;
        // Use drag manager for smooth animation if available
        if (dragManager) {
            dragManager.animateClickReorder(currentIndex);
        } else {
            moveCardToEnd(currentIndex);
        }
    });
    return button;
}

async function validatePageRanges() {
    for (const fileEntry of selectedFiles) {
        if (fileEntry.extension !== 'pdf' || !fileEntry.pageRange?.trim()) continue;
        const pageCount = fileEntry.pageCount ?? await getPDFPageCount(fileEntry.file);
        fileEntry.pageCount = pageCount;
        if (!pageCount) return { fileEntry, reason: 'Could not read PDF page count' };
        const invalidToken = parsePageRangeSelection(
            fileEntry.pageRange, pageCount
        ).invalidTokens[0];
        if (invalidToken === undefined) continue;

        const input = DOMCache.getElementById(fileEntry.id)?.querySelector('.pdf-page-range-input');
        if (input) {
            input.dispatchEvent(new Event('blur'));
            input.focus();
        }
        return { fileEntry, token: invalidToken };
    }
    return null;
}




export {
    handleFileInputChange,
    handleDropArea,
    resetFiles,
    clearResultLink,
    removeMergedFiles,
    addBlankPage,
    selectedFiles,
    isSupportedFileType,
    updateButtonVisibility,
    updateToggleItemVisibility,
    updateDropAreaState,
    initializeDragManager,
    sortFileEntriesInPlace,
    sortSelectedFiles,
    validatePageRanges,
    getKeyboardMoveTarget,
};
