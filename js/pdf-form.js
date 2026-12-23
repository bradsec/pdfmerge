const key = name => PDFLib.PDFName.of(name);
const INHERITED = ['FT', 'Ff', 'V', 'DV', 'Q', 'MaxLen', 'TI', 'I', 'Opt'];

// A field and its parents, nearest first. A widget without its own name only
// shows the field above it.
function fieldChain(widget) {
    const { PDFDict } = PDFLib;
    const chain = [];
    let node = widget;
    while (node instanceof PDFDict && !chain.includes(node)) {
        chain.push(node);
        node = node.lookup(key('Parent'));
    }
    return chain;
}

function uniqueName(name, taken) {
    let candidate = name;
    for (let i = 2; taken.has(candidate); i++) candidate = `${name}_${i}`;
    taken.add(candidate);
    return candidate;
}

/**
 * Rebuilds the form for the copied widgets. Source field trees are not copied,
 * because they lead to omitted pages. Each card keeps its own fields, so equal
 * names in two files do not start sharing one value.
 */
export function buildForm(cards, output) {
    const { PDFArray, PDFDict, PDFHexString, PDFName, PDFNumber, PDFStream, PDFString } = PDFLib;
    const { context } = output;
    const isText = value => value instanceof PDFString || value instanceof PDFHexString;
    const fieldNames = new Set();
    const fontNames = new Set();
    const fonts = context.obj({});
    const fields = context.obj([]);
    // Redrawing would replace formatted values, so only when every form asks for it.
    let needAppearances = true;

    for (const { widgets, source, copier } of cards) {
        const form = source.catalog.lookup(key('AcroForm'));
        if (!widgets.length || !(form instanceof PDFDict)) continue;
        const resources = form.lookup(key('DR'));
        const sourceFonts = resources instanceof PDFDict ? resources.lookup(key('Font')) : null;
        const renamed = new Map();
        // PDFString keeps only the low byte, so U+0129 would become an unescaped ')'.
        const appearance = value => PDFString.of(value.decodeText().replace(/[\u0100-\uffff]/g, '?').replace(/[\\()]/g, '\\$&').replace(/\/([^\s/]+)(?=\s+[-+.\d]+\s+Tf)/g, (_, name) => {
            if (!renamed.has(name)) {
                // A name this file does not define must not pick up another file's font.
                const unique = uniqueName(name, fontNames);
                const font = sourceFonts instanceof PDFDict ? sourceFonts.get(PDFName.of(name)) : null;
                if (font) fonts.set(PDFName.of(unique), copier.copy(font));
                renamed.set(name, PDFName.of(unique).toString().slice(1));
            }
            return `/${renamed.get(name)}`;
        }));

        const groups = new Map();
        for (const widget of widgets) {
            const parents = fieldChain(widget.annot);
            const field = parents.find(node => node.has(key('T')));
            if (!field) continue;
            if (!groups.has(field)) groups.set(field, { chain: parents.slice(parents.indexOf(field)), kids: [] });
            groups.get(field).kids.push(widget);
        }
        const addField = ({ chain, kids }) => {
            // Some files store these on the widget only. Widgets keep their own DA and Q.
            const inherit = name => chain.map(node => node.lookup(key(name))).find(Boolean) ??
                (['DA', 'Q'].includes(name) ? undefined : kids[0].annot.lookup(key(name)));
            const type = inherit('FT');
            // A signature does not survive a merge, so only its picture stays.
            if (!(type instanceof PDFName) || type === key('Sig')) return;
            const parts = chain.map(node => node.lookup(key('T'))).filter(isText).map(text => text.decodeText());
            const field = context.obj({});
            field.set(key('T'), PDFHexString.fromText(uniqueName(parts.reverse().join('_').replaceAll('.', '_') || 'field', fieldNames)));
            const tooltip = inherit('TU');
            if (isText(tooltip)) field.set(key('TU'), PDFHexString.fromText(tooltip.decodeText()));
            for (const name of INHERITED) {
                // Button options are matched by position among all widgets, some of which may be omitted.
                if (name === 'Opt' && type === key('Btn')) continue;
                const value = inherit(name) ?? (name === 'Q' ? form.lookup(key('Q')) : null);
                if (isText(value) || value instanceof PDFName || value instanceof PDFNumber ||
                    value instanceof PDFArray || value instanceof PDFStream) field.set(key(name), copier.copy(value));
            }
            const style = inherit('DA') ?? form.lookup(key('DA'));
            if (isText(style)) field.set(key('DA'), appearance(style));
            const ref = context.register(field);
            const kidRefs = context.obj([]);
            for (const { copy, ref: kidRef } of kids) {
                for (const name of ['T', 'TU', 'TM', ...INHERITED]) if (name !== 'Q') copy.delete(key(name));
                const own = copy.lookup(key('DA'));
                if (isText(own)) copy.set(key('DA'), appearance(own));
                copy.set(key('Parent'), ref);
                kidRefs.push(kidRef);
            }
            field.set(key('Kids'), kidRefs);
            // A radio choice on an omitted page is not a valid value here.
            if (type === key('Btn')) {
                const normals = kids.map(({ copy }) => copy.lookup(key('AP'))?.lookup?.(key('N')));
                const states = kids.flatMap(({ copy }, i) =>
                    [copy.lookup(key('AS')), ...normals[i] instanceof PDFDict ? normals[i].keys() : []]);
                const isKnown = normals.every(normal => normal instanceof PDFDict);
                for (const name of ['V', 'DV']) {
                    const value = field.lookup(key(name));
                    if (isKnown && value && !states.includes(value)) field.delete(key(name));
                }
            }
            fields.push(ref);
            needAppearances &&= form.lookup(key('NeedAppearances')) === PDFLib.PDFBool.True;
        };
        for (const group of groups.values()) {
            try {
                addField(group);
            } catch (error) {
                // The widget still shows its appearance; only its field is lost.
                console.warn('Skipped a damaged form field:', error);
            }
        }
    }
    if (!fields.size()) return;
    const acroForm = context.obj({ Fields: fields, DR: { Font: fonts } });
    if (needAppearances) acroForm.set(key('NeedAppearances'), PDFLib.PDFBool.True);
    output.catalog.set(key('AcroForm'), context.register(acroForm));
}
