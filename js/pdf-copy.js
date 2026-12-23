import { createResourceFilter } from './page-resources.js?v=1.6.0';

// pdf-lib traverses every child before returning a page count, even shared subtrees.
export function validatePageTree(doc) {
    const pending = [doc.catalog.Pages()];
    const seen = new Set();
    while (pending.length) {
        const node = pending.pop();
        // Missing children of a damaged tree are skipped, as pdf-lib does.
        if (!node) continue;
        if (seen.has(node)) throw new Error('Repeated PDF page tree node.');
        seen.add(node);
        if (node instanceof PDFLib.PDFPageTree) {
            const kids = node.Kids();
            for (let i = 0; i < kids.size(); i++) pending.push(kids.lookup(i));
        }
    }
}

const key = name => PDFLib.PDFName.of(name);

// Broken entries are skipped: a damaged name tree must not fail the whole file.
function namedDestinations(catalog) {
    const { PDFArray, PDFDict } = PDFLib;
    const destinations = new Map();
    const legacy = catalog.lookup(key('Dests'));
    for (const [name, value] of legacy?.entries?.() ?? []) {
        destinations.set(name.decodeText(), catalog.context.lookup(value));
    }
    const pending = [catalog.lookup(key('Names'))?.lookup?.(key('Dests'))];
    const seen = new Set();
    while (pending.length) {
        const node = pending.pop();
        if (!(node instanceof PDFDict) || seen.has(node)) continue;
        seen.add(node);
        const names = node.lookup(key('Names'));
        for (let i = 0; names instanceof PDFArray && i < names.size(); i += 2) {
            const name = names.lookup(i)?.decodeText?.();
            if (name !== undefined) destinations.set(name, names.lookup(i + 1));
        }
        const kids = node.lookup(key('Kids'));
        for (let i = 0; kids instanceof PDFArray && i < kids.size(); i++) pending.push(kids.lookup(i));
    }
    return destinations;
}

// Pages, annotations, form fields, article beads and structure elements hold
// the content of one page, or lead to other pages. Type is often missing, and
// resource dictionaries use free-form names, so check values as well as keys.
function isPageOwned(obj) {
    const { PDFArray, PDFDict, PDFHexString, PDFName, PDFPageLeaf, PDFPageTree, PDFCatalog, PDFString } = PDFLib;
    if (!(obj instanceof PDFDict)) return false;
    if (obj instanceof PDFPageLeaf || obj instanceof PDFPageTree || obj instanceof PDFCatalog) return true;
    const get = name => obj.lookup(key(name));
    const type = get('Type');
    if (['Annot', 'Bead', 'StructElem', 'StructTreeRoot'].some(name => type === key(name))) return true;
    const subtype = get('Subtype');
    if (subtype === key('Widget') || (subtype instanceof PDFName && get('Rect') instanceof PDFArray)) return true;
    // Beads and structure elements point at their page.
    const owner = get('P');
    if (owner instanceof PDFPageLeaf || get('Pg') instanceof PDFPageLeaf) return true;
    // A structure element is also a kid (K) of its parent element.
    if (get('S') instanceof PDFName && owner instanceof PDFDict && owner.has(key('K'))) return true;
    const parent = get('Parent');
    const title = get('T');
    return ['Btn', 'Tx', 'Ch', 'Sig'].some(name => get('FT') === key(name)) ||
        (parent instanceof PDFDict && parent.lookup(key('Kids')) instanceof PDFArray) ||
        ((title instanceof PDFString || title instanceof PDFHexString) && get('Kids') instanceof PDFArray);
}

// Article threads are not kept, so a jump to one has no target. The others can
// reach the whole form, which after a merge holds the fields of every file.
const DROPPED_ACTIONS = ['Thread', 'SubmitForm', 'ResetForm', 'ImportData', 'JavaScript'];

// The address when a script does nothing but open one web page.
function scriptedLink(action) {
    const script = action.lookup(key('JS'))?.decodeText?.() ?? '';
    return /^\s*app\.launchURL\(\s*(["'])(https?:\/\/[^"'\\\s()\u0080-\uffff]+)\1\s*(?:,\s*(?:true|false)\s*)?\)\s*;?\s*$/.exec(script)?.[2];
}

// Page and annotation references are local to a card. Copy only their owned
// data, then reconnect links once all successful cards have their final refs.
export function createPageCopy(source, output) {
    const { PDFArray, PDFDict, PDFNumber, PDFObjectCopier, PDFPage, PDFPageLeaf, PDFNull } = PDFLib;
    const { context } = output;
    const copier = PDFObjectCopier.for(source.context, context);
    // pdf-lib's recursive copier memoizes refs. Block even indirect back edges
    // through resources, actions, structure trees or private dictionaries.
    for (const [ref, obj] of source.context.enumerateIndirectObjects()) {
        if (isPageOwned(obj)) copier.traversedObjects.set(ref, PDFNull);
    }
    // Forms, patterns and Type 3 fonts can share the resources of omitted pages.
    const resourceFilter = createResourceFilter(source.context, isPageOwned);
    for (const method of ['copyPDFStream', 'copyPDFDict']) {
        const copyOriginal = copier[method];
        copier[method] = original => {
            if (copier.traversedObjects.has(original)) return copier.traversedObjects.get(original);
            const copy = copyOriginal(resourceFilter.forOwner(original));
            copier.traversedObjects.set(original, copy);
            return copy;
        };
    }
    let names;
    const targets = new Map();
    const links = [];
    const widgets = [];

    function copyPage(original, box) {
        const leaf = original.node.clone();
        for (const name of ['Annots', 'AA', 'B', 'DPart', 'StructParents', 'UserUnit']) leaf.delete(key(name));
        const value = original.node.lookup(key('Annots'));
        const annotations = value instanceof PDFArray ? value : null;
        const appearances = (annotations?.asArray() ?? []).map(item => source.context.lookup(item))
            .filter(annot => annot instanceof PDFDict).flatMap(annot => [annot.get(key('AP')), annot.get(key('MK'))]);
        const resources = resourceFilter.forPage(original.node, appearances);
        if (resources) leaf.set(key('Resources'), resources);
        const node = copier.copy(leaf);
        const page = PDFPage.of(node, context.register(node), output);
        if (!targets.has(original.ref)) targets.set(original.ref, page.ref);
        const copies = new Map();
        for (let i = 0; i < annotations?.size(); i++) {
            const annot = annotations.lookup(i);
            if (!(annot instanceof PDFDict)) continue;
            const rect = annot.lookup(key('Rect'));
            if (rect instanceof PDFArray) {
                const [x1, y1, x2, y2] = [0, 1, 2, 3].map(j => rect.lookup(j)?.asNumber?.());
                if (Math.max(x1, x2) <= box.x || Math.min(x1, x2) >= box.x + box.width ||
                    Math.max(y1, y2) <= box.y || Math.min(y1, y2) >= box.y + box.height) continue;
            }
            const clean = annot.clone();
            for (const name of ['P', 'Parent', 'Kids', 'Popup', 'IRT', 'AA', 'StructParent', 'Dest', 'A']) {
                clean.delete(key(name));
            }
            const action = annot.lookup(key('A'));
            const type = action instanceof PDFDict ? action.lookup(key('S')) : null;
            const goTo = type === key('GoTo');
            const address = type === key('JavaScript') ? scriptedLink(action) : null;
            if (address) {
                clean.set(key('A'), context.obj({ S: 'URI', URI: PDFLib.PDFString.of(address) }));
            } else if (type && !goTo && !DROPPED_ACTIONS.some(name => type === key(name))) {
                const copy = action.clone();
                // Media actions can carry a script of their own.
                for (const name of ['Next', 'JS']) copy.delete(key(name));
                clean.set(key('A'), copy);
            }
            const copy = copier.copy(clean);
            const ref = context.register(copy);
            if (goTo || annot.has(key('Dest'))) {
                let dest = goTo ? action.lookup(key('D')) ?? action.lookup(key('SD')) : annot.lookup(key('Dest'));
                if (dest?.decodeText) {
                    names ??= namedDestinations(source.catalog);
                    dest = names.get(dest.decodeText());
                }
                if (dest instanceof PDFDict) dest = dest.lookup(key('D'));
                const first = dest instanceof PDFArray ? dest.lookup(0) : null;
                // Some writers use a page index where the format asks for a reference.
                const target = first instanceof PDFNumber ? source.getPages()[first.asNumber()]?.ref
                    : first instanceof PDFPageLeaf ? dest.get(0) : first?.get?.(key('Pg'));
                if (target) {
                    const view = context.obj([]);
                    for (let j = 1; j < dest.size(); j++) view.push(copier.copy(dest.get(j)));
                    links.push({ page, copy, ref, goTo, target, view, self: target === original.ref });
                } else if (annot.lookup(key('Subtype')) === key('Link')) continue;
            }
            if (annot.has(key('P'))) copy.set(key('P'), page.ref);
            copies.set(annotations.get(i), { annot, copy, ref });
            if (annot.lookup(key('Subtype')) === key('Widget')) widgets.push({ annot, copy, ref });
        }
        // Popups, notes and replies point at each other; keep them on the copies.
        for (const { annot, copy } of copies.values()) {
            for (const name of ['Popup', 'Parent', 'IRT']) {
                const related = copies.get(annot.get(key(name)));
                if (related) copy.set(key(name), related.ref);
            }
        }
        if (annotations) node.set(key('Annots'), context.obj(Array.from(copies.values(), item => item.ref)));
        return page;
    }
    // Unreadable content keeps all its resources. True when these include an
    // image or form that a page outside `copied` also uses.
    function mayKeepOmitted(copied) {
        const kept = resourceFilter.unfilteredObjects();
        return kept.size > 0 && source.getPages().some((page, index) => {
            const resources = copied.has(index) ? null
                : source.context.lookup(page.node.getInheritableAttribute(key('Resources')));
            const xobjects = resources instanceof PDFDict ? resources.lookup(key('XObject')) : null;
            return xobjects instanceof PDFDict && xobjects.values().some(value => kept.has(source.context.lookup(value)));
        });
    }
    return { copyPage, card: { targets, links, widgets, source, copier, mayKeepOmitted } };
}

// Adding the same PDF twice gives two File objects, so cards of one source are
// matched by content, and only when that matters.
async function isSameSource(a, b, getSourceMetadata) {
    if (a.file === b.file) return true;
    if (a.file.size !== b.file.size) return false;
    const [first, second] = [await getSourceMetadata(a), await getSourceMetadata(b)];
    return Boolean(first.hash) && first.hash === second.hash;
}

/** Names of files that may still hold images of pages that no card includes. */
export async function findUnreadableFiles(cards, getSourceMetadata) {
    const names = new Set();
    for (const card of cards) {
        if (!card.mayKeepOmitted(new Set(card.pageIndices))) continue;
        const copied = new Set();
        for (const other of cards) {
            if (await isSameSource(card.fileEntry, other.fileEntry, getSourceMetadata)) {
                other.pageIndices.forEach(index => copied.add(index));
            }
        }
        if (card.mayKeepOmitted(copied)) names.add(card.fileEntry.name);
    }
    return [...names];
}

export async function resolvePageLinks(cards, getSourceMetadata) {
    for (const card of cards) {
        let siblings;
        for (const { page, copy, ref, goTo, target, view, self } of card.links) {
            let output = self ? page.ref : card.targets.get(target);
            if (!output) {
                if (!siblings) {
                    siblings = [];
                    for (const other of cards) {
                        if (other !== card && await isSameSource(card.fileEntry, other.fileEntry, getSourceMetadata)) siblings.push(other);
                    }
                }
                output = siblings.find(other => other.targets.has(target))?.targets.get(target);
            }
            if (!output) {
                // A button or note stays visible without its jump.
                if (copy.get(key('Subtype')) === key('Link')) page.node.removeAnnot(ref);
                continue;
            }
            view.insert(0, output);
            if (goTo) copy.set(key('A'), page.doc.context.obj({ S: 'GoTo', D: view }));
            else copy.set(key('Dest'), view);
        }
    }
}

// Resource names are free-form (an image can be called "Metadata"), so the
// value must look like metadata before the entry is dropped.
function isMetadataEntry(name, value) {
    if (name === key('Metadata')) {
        if (!(value instanceof PDFLib.PDFStream)) return false;
        const { dict } = value;
        if (dict.has(key('PatternType')) || dict.has(key('ShadingType'))) return false;
        const kind = dict.lookup(key('Type')) ?? dict.lookup(key('Subtype'));
        return !kind || kind === key('Metadata') || kind === key('XML');
    }
    return name === key('PieceInfo') && value instanceof PDFLib.PDFDict && !value.has(key('Type'));
}

// pdf-lib serializes all registered objects, including unused copies.
export function pruneOutput(context, removeMetadata) {
    const pending = Object.values(context.trailerInfo);
    const seen = new Set();
    while (pending.length) {
        const value = pending.pop();
        if (!value || seen.has(value)) continue;
        seen.add(value);
        if (value instanceof PDFLib.PDFRef) pending.push(context.lookup(value));
        else if (value instanceof PDFLib.PDFStream) pending.push(value.dict);
        else if (value instanceof PDFLib.PDFArray) {
            for (const child of value.asArray()) pending.push(child);
        } else if (value instanceof PDFLib.PDFDict) {
            for (const [name, child] of value.entries()) {
                if (removeMetadata && isMetadataEntry(name, context.lookup(child))) value.delete(name);
                else pending.push(child);
            }
        }
    }
    for (const [ref] of context.enumerateIndirectObjects()) {
        if (!seen.has(ref)) context.delete(ref);
    }
}
