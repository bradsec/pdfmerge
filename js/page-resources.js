// Pages often share one Resources dictionary, so copying it whole would also
// save the images and forms of omitted pages. An entry is dropped only when its
// name appears nowhere in the content that could use it.

const key = name => PDFLib.PDFName.of(name);
// ColorSpace is left whole: DefaultRGB and similar entries apply without being named.
const CATEGORIES = ['XObject', 'Pattern', 'Font', 'ExtGState', 'Shading', 'Properties'];

// Both spellings of an escaped name must match, so decode until nothing changes.
function plainName(name) {
    let decoded = name;
    do {
        name = decoded;
        decoded = name.replace(/#([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    } while (decoded !== name);
    return name;
}

function decodeContent(stream) {
    const { dict } = stream;
    const params = dict.lookup(key('DecodeParms'));
    const list = params instanceof PDFLib.PDFArray ? params.asArray().map(item => dict.context.lookup(item)) : [params];
    // pdf-lib ignores predictors and external file data.
    if (!(stream instanceof PDFLib.PDFRawStream) || dict.has(key('F')) || dict.has(key('DP')) ||
        list.some(item => item instanceof PDFLib.PDFDict && item.has(key('Predictor')))) {
        throw new Error('Unreadable content stream.');
    }
    // TextDecoder has no plain byte mapping, and names are compared byte for byte.
    const bytes = PDFLib.decodePDFRawStream(stream).decode();
    let text = '';
    for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return text;
}

// Every name token counts, whatever its operator. Text inside strings and
// inline images can only add names, never hide one.
function nameTokens(text) {
    const names = new Set();
    for (const [, name] of text.matchAll(/\/([^\0\t\n\f\r ()<>[\]{}/%]*)/g)) names.add(plainName(name));
    return names;
}

function isContentStream(value) {
    return value instanceof PDFLib.PDFStream &&
        (value.dict.lookup(key('Subtype')) === key('Form') || value.dict.has(key('PatternType')));
}

/**
 * Filters resource dictionaries of one source document. `isPageOwned` marks
 * objects that are never copied and so are not followed.
 */
export function createResourceFilter(context, isPageOwned) {
    const { PDFArray, PDFDict, PDFStream } = PDFLib;
    const tokenCache = new Map();
    const indexCache = new Map();
    const ownerCache = new Map();
    const unfiltered = new Set();

    function tokens(stream) {
        if (!tokenCache.has(stream)) tokenCache.set(stream, nameTokens(decodeContent(stream)));
        return tokenCache.get(stream);
    }

    function entriesByName(category) {
        if (!indexCache.has(category)) {
            const index = new Map();
            for (const [name, value] of category.entries()) {
                const plain = plainName(name.asString().slice(1));
                index.set(plain, [...index.get(plain) ?? [], [name, value]]);
            }
            indexCache.set(category, index);
        }
        return indexCache.get(category);
    }

    // Returns the used entries of `resources`, and the names it does not define:
    // nested content without its own entry can fall back to the outer resources.
    function scan(resources, visit) {
        const kept = new Set();
        const free = new Map();
        const seen = new Set();

        const use = (category, name) => {
            const id = `${category}/${name}`;
            if (kept.has(id) || free.has(id)) return;
            const dict = resources?.lookup(key(category));
            const entries = dict instanceof PDFDict ? entriesByName(dict).get(name) : null;
            if (!entries) {
                free.set(id, [category, name]);
                return;
            }
            kept.add(id);
            for (const [, value] of entries) {
                const object = context.lookup(value);
                if (category === 'XObject' && object instanceof PDFStream && !isContentStream(object) &&
                    object.dict.lookup(key('Subtype')) !== key('Image')) throw new Error('Unknown XObject type.');
                walk(object);
            }
        };
        const useAll = names => {
            for (const name of names) for (const category of CATEGORIES) use(category, name);
        };
        const walkOwner = (owner, dict, streams) => {
            if (dict.lookup(key('Resources')) instanceof PDFDict) {
                for (const [category, name] of scanOwner(owner).free.values()) use(category, name);
            } else streams.forEach(stream => useAll(tokens(stream)));
        };
        // Appearance streams and soft mask groups are painted even without a Subtype.
        const walk = (value, painted = false) => {
            const object = context.lookup(value);
            if (!object || seen.has(object) || isPageOwned(object)) return;
            if (object instanceof PDFArray) {
                seen.add(object);
                object.asArray().forEach(item => walk(item));
            } else if (isContentStream(object) || (painted && object instanceof PDFStream)) {
                seen.add(object);
                walkOwner(object, object.dict, [object]);
            } else if (object instanceof PDFDict) {
                seen.add(object);
                const glyphs = glyphStreams(object);
                if (glyphs) walkOwner(object, object, glyphs);
                for (const [name, child] of object.entries()) {
                    if (name !== key('Resources') && name !== key('CharProcs')) walk(child, painted || name === key('G'));
                }
            }
        };
        visit({ useAll, walk });
        return { kept, free };
    }

    function glyphStreams(font) {
        const glyphs = font.lookup(key('CharProcs'));
        return glyphs instanceof PDFDict
            ? glyphs.values().map(value => context.lookup(value)).filter(value => value instanceof PDFStream) : null;
    }

    // A form, tiling pattern or Type 3 font that has its own resources.
    function scanOwner(owner) {
        if (!ownerCache.has(owner)) {
            ownerCache.set(owner, null); // Stays null for unreadable or self-referencing content.
            const dict = owner instanceof PDFStream ? owner.dict : owner;
            const streams = owner instanceof PDFStream ? [owner] : glyphStreams(owner);
            ownerCache.set(owner, scan(dict.lookup(key('Resources')), ({ useAll }) =>
                streams.forEach(stream => useAll(tokens(stream)))));
        }
        const result = ownerCache.get(owner);
        if (!result) throw new Error('Unreadable nested content.');
        return result;
    }

    // Returns the original dictionary when nothing can be dropped safely.
    function filter(resources, runScan) {
        let kept;
        try {
            ({ kept } = runScan());
        } catch {
            unfiltered.add(resources);
            return resources;
        }
        const filtered = resources.clone();
        let dropped = false;
        for (const category of CATEGORIES) {
            const dict = resources.lookup(key(category));
            if (!(dict instanceof PDFDict)) continue;
            const used = dict.clone();
            for (const [name, entries] of entriesByName(dict)) {
                if (kept.has(`${category}/${name}`)) continue;
                entries.forEach(([entry]) => used.delete(entry));
                dropped = true;
            }
            filtered.set(key(category), used);
        }
        return dropped ? filtered : resources;
    }

    return {
        /** Images and forms in the dictionaries that had to be kept whole. */
        unfilteredObjects() {
            return new Set([...unfiltered].flatMap(resources => {
                const xobjects = resources.lookup(key('XObject'));
                return xobjects instanceof PDFDict ? xobjects.values().map(value => context.lookup(value)) : [];
            }));
        },
        /** Resources for one page, given its annotation appearances. */
        forPage(page, appearances) {
            const resources = page.getInheritableAttribute(key('Resources'));
            const dict = context.lookup(resources);
            if (!(dict instanceof PDFDict)) return resources;
            const filtered = filter(dict, () => scan(dict, ({ useAll, walk }) => {
                const contents = page.lookup(key('Contents'));
                const streams = (contents instanceof PDFArray ? contents.asArray() : [contents])
                    .map(item => context.lookup(item)).filter(Boolean);
                if (streams.length === 1) useAll(tokens(streams[0]));
                else {
                    // Readers differ on whether a name may continue in the next stream.
                    const texts = streams.map(decodeContent);
                    useAll(nameTokens(texts.join('\n')));
                    useAll(nameTokens(texts.join('')));
                }
                appearances.forEach(appearance => walk(appearance, true));
            }));
            return filtered === dict ? resources : filtered;
        },
        /** A copy of a form, pattern or Type 3 font with only the resources it uses. */
        forOwner(owner) {
            const dict = owner instanceof PDFStream ? owner.dict : owner;
            const resources = dict.lookup(key('Resources'));
            if (!(resources instanceof PDFDict) || !(isContentStream(owner) || (owner === dict && glyphStreams(owner)))) return owner;
            const filtered = filter(resources, () => scanOwner(owner));
            if (filtered === resources) return owner;
            const copy = owner.clone();
            (copy instanceof PDFStream ? copy.dict : copy).set(key('Resources'), filtered);
            return copy;
        }
    };
}
