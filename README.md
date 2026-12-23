# PDFMerge

[![Tests](https://github.com/bradsec/pdfmerge/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/bradsec/pdfmerge/actions/workflows/tests.yml)
[![Version](https://img.shields.io/github/package-json/v/bradsec/pdfmerge)](package.json)
[![License: MIT](https://img.shields.io/github/license/bradsec/pdfmerge)](LICENCE.txt)
[![Live site](https://img.shields.io/website?url=https%3A%2F%2Fpdfmerge.me&label=pdfmerge.me)](https://pdfmerge.me)

PDFMerge is a free, privacy-first web app for merging PDFs and images into a single document. All processing runs entirely in your browser: nothing is uploaded to any server.

Live at [pdfmerge.me](https://pdfmerge.me)

![PDF Merge](images/ogimage.png)

## Features

### Files and pages

- Combine PDFs with JPG, PNG, WEBP, and GIF images, and insert blank pages.
- Drop files anywhere on the page or browse for them. The same file can be added more than once.
- Reorder cards by dragging (press and hold first on touch screens), with Alt+Arrow or Alt+Home/End on a focused card, or by sorting on name or date.
- Pick PDF pages per file: `1-5`, `1,3,7`, or `1-3,5,8`. Pages merge in the order typed, so `3,1,2` reorders and `1,1` repeats. An invalid range blocks the merge.
- Content from pages you leave out is not copied into the output. Internal links follow the selected pages, and links to omitted pages are removed.

### Images

- **Default** keeps the page margins set under Margins, **Cover** crops to fill the page, and **Fit** scales to the full page with letterboxing.
- Rotate the image or switch the page between portrait and landscape.
- Transparent areas become white.

### Output

- **Paper sizes**: A0 to A4, Letter, Legal, and Tabloid. PDF pages are scaled to fit.
- **Page numbers, header, and footer**: Each has its own template, position, colour, style, background, margin, and option to skip the first page. A merge stops if these texts would overlap.
- **Watermark**: Text or a PNG/JPG image, single or tiled, with opacity and rotation. An image watermark is kept only until the tab is reloaded.
- **Duplex padding**: Adds a blank page after each card with an odd page count, except the last.
- **Remove metadata**: On by default. Clears document properties, XMP, and private editor data (`PieceInfo`), and strips EXIF, XMP, and IPTC from JPG watermarks.
- **Live preview**: Uses the same code as the merge, with zoom up to 400%.

### Text templates

Page number, header, and footer templates hold up to 100 characters of text and placeholders:

| Placeholder | Output |
| --- | --- |
| `{n}`, `{total}` | Page number and total pages; `{n:3}` pads with zeros |
| `{file}` | Source filename without its extension |
| `{date}`, `{time}` | When the merge started; default `YYYY-MM-DD` and `HH:mm` |
| `{taken}`, `{gps}` | EXIF capture time and location; blank when there is none |
| `{img}` | Image number, counting images only; `{img:3}` pads with zeros |
| `{hash}` | SHA-256 of the source file; `{hash:8}` keeps the first 8 characters |
| `{{`, `}}` | Literal braces |

`{date}`, `{time}`, and `{taken}` accept a format after the colon, such as `{date:D MMM YYYY}`. Put literal letters in brackets: `{date:[Day] D}`.

| Token | Output |
| --- | --- |
| `YYYY`, `YY` | Year |
| `MMMM`, `MMM`, `MM`, `M` | Month as a full name, short name, padded number, or number |
| `DD`, `D` | Day of the month |
| `dddd`, `ddd` | Weekday, full or short |
| `HH`, `H`, `hh`, `h` | Hour, 24-hour or 12-hour |
| `mm`, `ss` | Minutes, seconds |
| `A` | `AM` or `PM` |

Example: `Page {n} of {total} - {date:D MMM YYYY}`

### Saving

- You can cancel until the browser starts finalizing the saved file. A merge also stops after 60 seconds without progress.
- If you cancel or the save fails, all files stay listed. After a successful save, only files that failed to merge stay listed.
- If the save picker is missing or refused, the browser downloads the file instead.
- Settings are remembered between sessions, with a **Reset to defaults** button.

## Privacy and security

- Files are processed in your browser and never uploaded.
- Application scripts, fonts, and images are self-hosted.
- The Content Security Policy allows one external service, Cloudflare Web Analytics: a script from `https://static.cloudflareinsights.com` and page-view reports to `https://cloudflareinsights.com`.

## Known limitations

- Form fields stay fillable, but form scripts, calculations, submit and reset buttons, XFA forms, and digital signatures are not kept. If files share field names, later ones are renamed.
- Content hidden by a PDF's crop box stays hidden but remains in the file.
- Some PDFs share one image list between pages. If a page cannot be read, or it uses the same name as an omitted item, that item may remain in the file. The app warns when a page cannot be read.
- Images are capped at 50 MB, and watermark images at 10 MB. Large merges depend on your device and browser.
- PDFs whose page tree repeats a node are rejected.
- A current browser with ES module, File API, and Web Crypto support is required.

## Development

A static app in vanilla JavaScript ES modules, with no build step or framework. Serve the folder over HTTP to run it.

```sh
npm ci
npm test
npm run lint
```

The version lives in `package.json`. After changing it, run `npm run version:sync` to update the footer and the `?v=` asset URLs; never edit those by hand. CI bumps the patch version on each push to `main` that changes app files. For a minor or major bump, run the Tests workflow on `main` and choose the type.

## Support

If pdfmerge is useful to you, please consider starring the repository to help others discover it.

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/C8G129FZKM)

## Credits and Third-Party Licensing

- **[pdf-lib](https://pdf-lib.js.org/)** v1.17.1 by Andrew Dillon | [MIT License](https://opensource.org/licenses/MIT)
- **[PDF.js](https://mozilla.github.io/pdf.js/)** v6.5.438 (legacy build) by Mozilla | [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0). Image decoder licences are in `js/vendor/pdfjs/`
- **[exif-js](https://github.com/exif-js/exif-js)** v2.3.0 | [MIT License](https://opensource.org/licenses/MIT)
- **[fontkit](https://github.com/foliojs/fontkit)** v1.1.1 | [MIT License](https://opensource.org/licenses/MIT)
- **Roboto Font** by Christian Robertson | [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0)
- **JetBrains Mono** by JetBrains | [SIL Open Font License 1.1](https://openfontlicense.org/)
- **[Lucide](https://lucide.dev/)** v1.61.0 | [ISC licence](js/vendor/lucide-LICENSE). Icons are self-hosted in `images/icons.svg`; no external icon requests
