export function needsDuplexPadding(pageCount, isFinalCard) {
    return !isFinalCard && pageCount % 2 === 1;
}

const DEFAULT_DATE_FORMATS = { date: 'YYYY-MM-DD', time: 'HH:mm', taken: 'YYYY-MM-DD HH:mm' };

export function parsePageNumberTemplate(template, { requireNumber = true } = {}) {
    if (!template?.trim() || template.length > 100) return { error: 'Enter a template of 1 to 100 characters.' };
    const tokens = [];
    let literal = '';
    let hasNumber = false;
    for (let i = 0; i < template.length;) {
        if (template.startsWith('{{', i) || template.startsWith('}}', i)) {
            literal += template[i];
            i += 2;
        } else if (template[i] === '{') {
            const end = template.indexOf('}', i + 1);
            const content = end < 0 ? '' : template.slice(i + 1, end);
            const match = /^(n|total|img)(?::([1-6]))?$|^(file|gps)$/.exec(content);
            const dateTime = /^(date|time|taken)(?::(.*))?$/.exec(content);
            const hash = /^hash(?::(\d{1,2}))?$/.exec(content);
            const hashLength = hash ? Number(hash[1] || 64) : 0;
            if (!match && !(hash && hashLength >= 4 && hashLength <= 64) &&
                (!dateTime || dateTime[2] === '' || dateTime[2]?.includes('{'))) {
                return { error: 'Use valid placeholders and formats; escape literal braces with {{ and }}.' };
            }
            if (literal) tokens.push(literal);
            literal = '';
            if (match) {
                tokens.push({ name: match[1] || match[3], width: Number(match[2] || 1) });
                hasNumber ||= match[1] === 'n';
            } else if (hash) {
                tokens.push({ name: 'hash', length: hashLength });
            } else {
                tokens.push({ name: dateTime[1], format: dateTime[2] || DEFAULT_DATE_FORMATS[dateTime[1]] });
            }
            i = end + 1;
        } else if (template[i] === '}') {
            return { error: 'Use {n}, {total}, {file}, or widths 1–6; escape braces with {{ and }}.' };
        } else {
            literal += template[i++];
        }
    }
    if (requireNumber && !hasNumber) return { error: 'Include {n} in the template.' };
    if (literal) tokens.push(literal);
    return { tokens };
}

export function formatDateTime(date, format) {
    const months = ['January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December'];
    const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const pad = value => String(value).padStart(2, '0');
    const hour = date.getHours();
    const values = {
        YYYY: date.getFullYear(), YY: pad(date.getFullYear() % 100),
        MMMM: months[date.getMonth()], MMM: months[date.getMonth()].slice(0, 3),
        MM: pad(date.getMonth() + 1), M: date.getMonth() + 1,
        DD: pad(date.getDate()), D: date.getDate(),
        dddd: weekdays[date.getDay()], ddd: weekdays[date.getDay()].slice(0, 3),
        HH: pad(hour), H: hour, hh: pad(hour % 12 || 12), h: hour % 12 || 12,
        mm: pad(date.getMinutes()), ss: pad(date.getSeconds()), A: hour < 12 ? 'AM' : 'PM'
    };
    let output = '';
    for (let i = 0; i < format.length;) {
        if (format[i] === '[' && format.indexOf(']', i + 1) !== -1) {
            const end = format.indexOf(']', i + 1);
            output += format.slice(i + 1, end);
            i = end + 1;
            continue;
        }
        const token = /^(YYYY|MMMM|dddd|MMM|ddd|YY|MM|DD|HH|hh|mm|ss|M|D|H|h|A)/.exec(format.slice(i))?.[0];
        output += token ? values[token] : format[i];
        i += token?.length || 1;
    }
    return output;
}

/**
 * Reads an EXIF date such as "2024:01:08 14:05:09" as local time, or null.
 */
export function parseExifDateTime(value) {
    const parts = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(String(value ?? ''));
    if (!parts) return null;
    const [year, month, day, hour, minute, second] = parts.slice(1).map(Number);
    const date = new Date(year, month - 1, day, hour, minute, second);
    return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * source is the page's source file name, or an object with file, taken
 * (Date), gps, hash, and img (image number). Missing values print nothing.
 */
export function formatPageNumber(number, total, tokens, source = '', date) {
    const { file = '', taken = null, gps = '', hash = '', img = null } =
        typeof source === 'string' ? { file: source } : source;
    return tokens.map(token => {
        if (typeof token === 'string') return token;
        switch (token.name) {
            case 'date':
            case 'time': return formatDateTime(date, token.format);
            case 'taken': return taken ? formatDateTime(taken, token.format) : '';
            case 'file': return file;
            case 'gps': return gps;
            case 'hash': return hash.slice(0, token.length);
            case 'img': return img ? String(img).padStart(token.width, '0') : '';
            default: return String(token.name === 'n' ? number : total).padStart(token.width, '0');
        }
    }).join('').replace(/\s+/g, ' ').trim();
}

export function fitPageNumberSize(visibleWidth, measureWidth, margin = 24) {
    const width = measureWidth(10);
    return width > visibleWidth - 2 * margin ? Math.max(6, 10 * (visibleWidth - 2 * margin) / width) : 10;
}

/** Shortens a label that is still too wide at the minimum size, so it is not cut off at the page edge. */
export function truncateLabel(label, maxWidth, measureWidth) {
    if (measureWidth(label) <= maxWidth) return label;
    const chars = Array.from(label);
    let low = 0;
    let high = chars.length;
    while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (measureWidth(`${chars.slice(0, middle).join('').trimEnd()}...`) <= maxWidth) low = middle;
        else high = middle - 1;
    }
    return `${chars.slice(0, low).join('').trimEnd()}...`;
}

export function mmToPt(mm) {
    return mm * 72 / 25.4;
}

export function parseTextMargin(value) {
    const text = String(value).trim();
    const number = Number(text);
    return /^\d+(?:\.\d+)?$/.test(text) && number >= 0 && number <= 50 &&
        Number.isInteger(number * 2) ? number : null;
}

export function getImagePageMargins(preset, custom = {}) {
    if (preset === 'default') return { top: 54, right: 54, bottom: 54, left: 54 };
    const mm = { narrow: 12.7, normal: 25.4, none: 0 }[preset];
    if (['narrow', 'normal', 'none'].includes(preset)) {
        return { top: mmToPt(mm), right: mmToPt(mm), bottom: mmToPt(mm), left: mmToPt(mm) };
    }
    if (preset !== 'custom') return null;
    const margins = {};
    for (const side of ['top', 'right', 'bottom', 'left']) {
        const value = parseTextMargin(custom[side]);
        if (value === null) return null;
        margins[side] = mmToPt(value);
    }
    return margins;
}

export function getImagePlacement(image, pageWidth, pageHeight, margins) {
    const availableWidth = pageWidth - margins.left - margins.right;
    const availableHeight = pageHeight - margins.top - margins.bottom;
    const { width, height } = image.scaleToFit(availableWidth, availableHeight);
    return { x: margins.left + (availableWidth - width) / 2,
        y: margins.bottom + (availableHeight - height) / 2, width, height };
}

export function parsePageNumberStart(value) {
    const text = String(value).trim();
    const number = Number(text);
    return /^\d+$/.test(text) && Number.isSafeInteger(number) && number >= 1 ? number : null;
}

export function needsNumberingStart(pageNumbers, header, footer) {
    return pageNumbers || header || footer;
}

export function shouldDrawOnPage(index, skipFirst) {
    return index > 0 || !skipFirst;
}

export function getTextOverlap(pageNumberPosition, headerAlignment, footerAlignment) {
    if (!pageNumberPosition) return null;
    if (pageNumberPosition === `top-${headerAlignment}`) return 'header';
    if (pageNumberPosition === `bottom-${footerAlignment}`) return 'footer';
    return null;
}

export function getTextPlacement(cropBox, angle, edge, align, textWidth, fontSize, margin = 24) {
    const rotation = ((angle % 360) + 360) % 360;
    const visibleWidth = rotation % 180 ? cropBox.height : cropBox.width;
    const visibleHeight = rotation % 180 ? cropBox.width : cropBox.height;
    const x = align === 'left' ? margin : align === 'centre'
        ? (visibleWidth - textWidth) / 2 : visibleWidth - margin - textWidth;
    const y = edge === 'top' ? visibleHeight - margin - fontSize : margin;

    switch (rotation) {
        case 90: return { x: cropBox.x + cropBox.width - y, y: cropBox.y + x, rotation };
        case 180: return { x: cropBox.x + cropBox.width - x, y: cropBox.y + cropBox.height - y, rotation };
        case 270: return { x: cropBox.x + y, y: cropBox.y + cropBox.height - x, rotation };
        default: return { x: cropBox.x + x, y: cropBox.y + y, rotation };
    }
}

export function getTextBox(placement, textWidth, fontSize) {
    const offset = {
        0: [-3, -3], 90: [3, -3], 180: [3, 3], 270: [-3, 3]
    }[placement.rotation];
    return {
        x: placement.x + offset[0], y: placement.y + offset[1],
        width: textWidth + 6, height: fontSize + 6, rotation: placement.rotation
    };
}

export function getPageNumberPlacement(cropBox, angle, position, textWidth, fontSize) {
    const [edge, align] = position.split('-');
    return getTextPlacement(cropBox, angle, edge, align, textWidth, fontSize);
}
