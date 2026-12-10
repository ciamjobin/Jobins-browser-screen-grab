// Minimal PDF writer: one page per screenshot, each with a title heading and an embedded JPEG.

import { API_STATUS_COLORS, apiCellLines, verdanaWidth, wrapStyled } from './api-text.js';

const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
const MARGIN = 28;
const TITLE_SIZE = 14;
const META_SIZE = 9;
const FOOTER_SIZE = 8;
const HEADER_SIZE = 8;
const FOOTER_TEXT = "Captured by Jobin's Screenshots";
const IMAGE_META_GAP = 8;

function encodeLatin1(text) {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    bytes[i] = text.charCodeAt(i) & 0xff;
  }
  return bytes;
}

function concat(chunks) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function pdfText(value, maxLength) {
  const ascii = String(value ?? '')
    .replace(/[^\x20-\x7E]/g, '?')
    .slice(0, maxLength);
  return `(${ascii.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')})`;
}

function layoutImage(width, height, top, bottom) {
  const availableWidth = PAGE_WIDTH - MARGIN * 2;
  const availableHeight = Math.max(1, top - bottom);
  const scale = Math.min(availableWidth / width, availableHeight / height);
  const drawWidth = width * scale;
  const drawHeight = height * scale;
  return {
    width: drawWidth.toFixed(2),
    height: drawHeight.toFixed(2),
    x: (MARGIN + (availableWidth - drawWidth) / 2).toFixed(2),
    y: (top - drawHeight).toFixed(2)
  };
}

const API_FONT = 7.5;
const API_LINE = 9.5;
const API_GUTTER = 12;
const API_ROW_GAP = 5;
const API_HEADER_HEIGHT = 34;
const API_MIN_SPLIT_LINES = 4;
// Cap the table on the screenshot page so the image keeps a usable share; the rest spills over.
const API_FIRST_PAGE_HEIGHT = PAGE_HEIGHT * 0.4;
const API_COLUMNS = [
  { title: 'API Name', key: 'name', ratio: 0.16 },
  { title: 'Headers', key: 'headers', ratio: 0.3 },
  { title: 'Payload', key: 'payload', ratio: 0.24 },
  { title: 'Response', key: 'response', ratio: 0.3 }
];

// Rows saved before full headers were captured only have the short origin/referer text.
function apiCell(row, key) {
  return row?.[key] ?? (key === 'headers' ? row?.origin : '');
}

function apiColumns() {
  const usable = PAGE_WIDTH - MARGIN * 2;
  let x = MARGIN;
  return API_COLUMNS.map((column) => {
    const width = usable * column.ratio;
    const laid = { ...column, x, width, textWidth: width - API_GUTTER };
    x += width;
    return laid;
  });
}

// Cells are lists of lines, each line a list of styled segments (bold parameter names, regular values).
function wrapCell(row, width, key) {
  return wrapStyled(
    apiCellLines(row, key, apiCell(row, key)),
    (piece, bold) => verdanaWidth(piece, API_FONT, bold),
    width
  );
}

function wrapApiRows(rows, columns) {
  return rows.map((row) => {
    const cells = columns.map((column) => wrapCell(row, column.textWidth, column.key));
    return { cells, outcome: row.outcome, lineCount: Math.max(...cells.map((lines) => lines.length)) };
  });
}

/** Fills one page with as many wrapped rows as fit, splitting a tall row across pages rather than dropping it. */
function takeApiRows(wrapped, maxHeight) {
  const taken = [];
  let used = API_HEADER_HEIGHT;
  let index = 0;

  while (index < wrapped.length) {
    const row = wrapped[index];
    const rowHeight = row.lineCount * API_LINE + API_ROW_GAP;
    if (used + rowHeight <= maxHeight) {
      taken.push(row);
      used += rowHeight;
      index += 1;
      continue;
    }

    const availableLines = Math.floor((maxHeight - used - API_ROW_GAP) / API_LINE);
    if (availableLines >= API_MIN_SPLIT_LINES) {
      taken.push({
        cells: row.cells.map((lines) => lines.slice(0, availableLines)),
        outcome: row.outcome,
        lineCount: availableLines
      });
      used += availableLines * API_LINE + API_ROW_GAP;
      const rest = {
        cells: row.cells.map((lines) => lines.slice(availableLines)),
        outcome: row.outcome,
        lineCount: row.lineCount - availableLines
      };
      return { taken, remaining: [rest, ...wrapped.slice(index + 1)], height: used };
    }
    break;
  }

  return { taken, remaining: wrapped.slice(index), height: used };
}

function pdfColor(hex) {
  return [1, 3, 5].map((index) => (parseInt(hex.slice(index, index + 2), 16) / 255).toFixed(3)).join(' ');
}

function apiTableOps(table, bottom, heading) {
  const ops = [];
  const right = PAGE_WIDTH - MARGIN;
  const cellPad = 3;
  let y = bottom + table.height - 10;

  ops.push(`BT /F1 9 Tf 0 0 0 rg 1 0 0 1 ${MARGIN} ${y.toFixed(2)} Tm ${pdfText(heading, 60)} Tj ET`);
  y -= 8;

  const gridTop = y;
  const headerBaseline = y - API_LINE + 2.5;
  for (const column of table.columns) {
    ops.push(
      `BT /F1 ${API_FONT} Tf 1 0 0 1 ${(column.x + cellPad).toFixed(2)} ${headerBaseline.toFixed(2)} Tm ` +
        `${pdfText(column.title, 24)} Tj ET`
    );
  }
  y -= API_LINE + 3;

  const rules = [y];
  for (const row of table.rows) {
    const rowHeight = row.lineCount * API_LINE + API_ROW_GAP;
    if (row.outcome !== 'success') {
      ops.push('1 0.96 0.45 rg');
      for (const column of table.columns.filter((item) => item.key === 'name' || item.key === 'response')) {
        ops.push(`${column.x.toFixed(2)} ${(y - rowHeight).toFixed(2)} ${column.width.toFixed(2)} ${rowHeight.toFixed(2)} re f`);
      }
    }

    row.cells.forEach((lines, index) => {
      const column = table.columns[index];
      lines.forEach((line, lineIndex) => {
        if (!line.length) return;
        const baseline = y - (lineIndex + 1) * API_LINE + 2.5;
        let statusX = column.x + cellPad;
        for (const part of line) {
          const partWidth = verdanaWidth(part.text, API_FONT, part.bold);
          if (part.status) {
            ops.push(`${pdfColor(API_STATUS_COLORS[part.status])} rg ${(statusX - 1.5).toFixed(2)} ${(baseline - 2.2).toFixed(2)} ` +
              `${(partWidth + 3).toFixed(2)} ${API_LINE.toFixed(2)} re f`);
          }
          statusX += partWidth;
        }
        // One text object per line; switching fonts inside it lets the viewer place each piece
        // after the previous one with the real font metrics.
        const shown = line
          .map((part) => `/${part.bold ? 'F4' : 'F3'} ${API_FONT} Tf ${pdfText(part.text, 400)} Tj`)
          .join(' ');
        ops.push(
          `BT 0 0 0 rg 1 0 0 1 ${(column.x + cellPad).toFixed(2)} ${baseline.toFixed(2)} Tm ${shown} ET`
        );
      });
    });
    y -= rowHeight;
    rules.push(y);
  }

  ops.push('0.55 0.6 0.65 RG 0.4 w');
  ops.push(`${MARGIN} ${gridTop.toFixed(2)} m ${right.toFixed(2)} ${gridTop.toFixed(2)} l S`);
  for (const rule of rules) {
    ops.push(`${MARGIN} ${rule.toFixed(2)} m ${right.toFixed(2)} ${rule.toFixed(2)} l S`);
  }
  for (const column of table.columns) {
    ops.push(`${column.x.toFixed(2)} ${gridTop.toFixed(2)} m ${column.x.toFixed(2)} ${y.toFixed(2)} l S`);
  }
  ops.push(`${right.toFixed(2)} ${gridTop.toFixed(2)} m ${right.toFixed(2)} ${y.toFixed(2)} l S`);

  ops.push('0 0 0 RG 0 0 0 rg');
  return ops.join('\n');
}

const META_ROWS = [
  { label: 'URL:', field: 'url', missing: '(URL not recorded)', color: '0.1 0.25 0.6', maxLines: 4 },
  { label: 'Time of action:', field: 'time', missing: '(time not recorded)', color: '0.2 0.2 0.2', maxLines: 2 },
  { label: 'JShotz mode:', field: 'mode', missing: '(not recorded)', color: '0.2 0.2 0.2', maxLines: 2 }
];
const CARD_PAD = 7;
const META_ROW_GAP = 3;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;
const TITLE_LINE = TITLE_SIZE + 3;
const META_LINE = META_SIZE + 2;
const MAX_TITLE_LINES = 3;
const ACTION_SIZE = 10;
const ACTION_LINE = 13;
const ACTION_PAD = 4;

// Standard 14 font advance widths (1/1000 em) for ASCII 32..126; text is reduced to ASCII by pdfText.
const HELVETICA_WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556,
  556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778,
  722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278,
  278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584
];
const HELVETICA_BOLD_WIDTHS = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556,
  556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778,
  722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333,
  278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584
];

function asciiText(value) {
  return String(value ?? '').replace(/[^\x20-\x7E]/g, '?');
}

export function textWidth(text, size, bold = false) {
  const widths = bold ? HELVETICA_BOLD_WIDTHS : HELVETICA_WIDTHS;
  let total = 0;
  for (const char of asciiText(text)) total += widths[char.charCodeAt(0) - 32] ?? 556;
  return (total * size) / 1000;
}

/**
 * Word-wraps text to a width using the font's real metrics. Words longer than a line (URLs) are
 * broken at the last fitting character. The last allowed line is ellipsized if text remains.
 * Each line records whether it ended at a space so it can be justified.
 */
export function wrapText(text, size, bold, width, maxLines = Infinity) {
  const source = asciiText(text).replace(/\s+/g, ' ').trim();
  const lines = [];
  let rest = source;
  while (rest && lines.length < maxLines) {
    if (textWidth(rest, size, bold) <= width) {
      lines.push({ text: rest, wordBreak: false });
      rest = '';
      break;
    }
    let fit = 0;
    let used = 0;
    const widths = bold ? HELVETICA_BOLD_WIDTHS : HELVETICA_WIDTHS;
    while (fit < rest.length) {
      const advance = ((widths[rest.charCodeAt(fit) - 32] ?? 556) * size) / 1000;
      if (used + advance > width) break;
      used += advance;
      fit += 1;
    }
    fit = Math.max(1, fit);
    const space = rest.lastIndexOf(' ', fit);
    // Prefer breaking at a word boundary unless that would leave the line mostly empty (long URLs).
    if (rest[fit] === ' ' || (space > 0 && space >= fit * 0.5)) {
      const end = rest[fit] === ' ' ? fit : space;
      lines.push({ text: rest.slice(0, end), wordBreak: true });
      rest = rest.slice(end + 1);
    } else {
      lines.push({ text: rest.slice(0, fit), wordBreak: false });
      rest = rest.slice(fit);
    }
  }
  if (rest && lines.length) {
    const last = lines[lines.length - 1];
    let clipped = last.text;
    while (clipped && textWidth(`${clipped}...`, size, bold) > width) clipped = clipped.slice(0, -1);
    lines[lines.length - 1] = { text: `${clipped.trimEnd()}...`, wordBreak: false };
  }
  return lines.length ? lines : [{ text: '', wordBreak: false }];
}

// Draws wrapped lines top-down from baseline y; word-wrapped lines are justified to the full width.
function textLines(lines, { font, size, lineHeight, color = '', y, x = MARGIN, width = CONTENT_WIDTH }) {
  return lines
    .map((line, index) => {
      const spaces = line.wordBreak ? (line.text.match(/ /g) || []).length : 0;
      const spare = width - textWidth(line.text, size, font === 'F1');
      const wordSpacing = spaces && spare > 0 && spare / spaces <= size ? (spare / spaces).toFixed(3) : 0;
      return (
        `q BT /${font} ${size} Tf ${color ? `${color} rg ` : ''}${wordSpacing} Tw 1 0 0 1 ${x} ` +
        `${(y - index * lineHeight).toFixed(2)} Tm ${pdfText(line.text, 2000)} Tj ET Q`
      );
    })
    .join('\n');
}

function pageHeading(page) {
  const title = String(page.title || 'Untitled page').trim() || 'Untitled page';
  const note = String(page.note || '').trim().slice(0, 50);
  return note ? `${title} [${note}]` : title;
}

function documentFooter() {
  const width = FOOTER_TEXT.length * FOOTER_SIZE * 0.52;
  const x = PAGE_WIDTH - MARGIN - width;
  return (
    `BT /F2 ${FOOTER_SIZE} Tf 0.35 0.35 0.35 rg 1 0 0 1 ${x.toFixed(2)} ${(MARGIN / 2).toFixed(2)} Tm ` +
    `${pdfText(FOOTER_TEXT, 80)} Tj ET`
  );
}

function pageNumberHeader(pageNumber, pageCount) {
  const text = `Page ${pageNumber} of ${pageCount}`;
  const width = text.length * HEADER_SIZE * 0.52;
  const x = PAGE_WIDTH - MARGIN - width;
  return (
    `BT /F2 ${HEADER_SIZE} Tf 0.35 0.35 0.35 rg 1 0 0 1 ${x.toFixed(2)} ${(PAGE_HEIGHT - MARGIN + 4).toFixed(2)} Tm ` +
    `${pdfText(text, 40)} Tj ET`
  );
}

function contentStream(page, table, drawImage, pageNumber, pageCount) {
  const titleY = PAGE_HEIGHT - MARGIN - TITLE_SIZE;

  if (!drawImage) {
    const title = page.apiRows?.length && table?.firstPage
      ? pageHeading(page)
      : `${pageHeading(page)} | API calls (continued)`;
    const heading = table?.firstPage ? 'API calls in this step' : 'API calls (continued)';
    const titleLines = wrapText(title, TITLE_SIZE, true, CONTENT_WIDTH, MAX_TITLE_LINES);
    const titleBottom = titleY - (titleLines.length - 1) * TITLE_LINE;
    return [
      textLines(titleLines, {
        font: 'F1',
        size: TITLE_SIZE,
        lineHeight: TITLE_LINE,
        color: '0 0 0',
        y: titleY
      }),
      table ? apiTableOps(table, titleBottom - 10 - table.height, heading) : '',
      pageNumberHeader(pageNumber, pageCount),
      documentFooter()
    ].join('\n');
  }

  const titleLines = wrapText(pageHeading(page), TITLE_SIZE, true, CONTENT_WIDTH, MAX_TITLE_LINES);

  // URL / Time / mode sit in one tinted card: bold labels in a column, values aligned beside them.
  const labelWidth = Math.max(...META_ROWS.map(({ label }) => textWidth(label, META_SIZE, true))) + 8;
  const valueX = MARGIN + CARD_PAD + labelWidth;
  const valueWidth = CONTENT_WIDTH - CARD_PAD * 2 - labelWidth;
  const rows = META_ROWS.map(({ label, field, missing, color, maxLines }) => ({
    label,
    color,
    lines: wrapText(page[field] || missing, META_SIZE, false, valueWidth, maxLines)
      .map((line) => ({ ...line, wordBreak: false }))
  }));
  const rowsAdvance = rows.reduce((sum, row) => sum + row.lines.length * META_LINE, 0) +
    (rows.length - 1) * META_ROW_GAP;
  const cardHeight = rowsAdvance - META_LINE + META_SIZE + 2 + CARD_PAD * 2;
  const cardTop = titleY - (titleLines.length - 1) * TITLE_LINE - 9;
  const cardBottom = cardTop - cardHeight;
  let rowBaseline = cardTop - CARD_PAD - META_SIZE;
  const rowOps = rows.map((row) => {
    const ops = [
      `BT /F1 ${META_SIZE} Tf 0.1 0.2 0.4 rg 1 0 0 1 ${MARGIN + CARD_PAD} ${rowBaseline.toFixed(2)} Tm ` +
        `${pdfText(row.label, 40)} Tj ET`,
      textLines(row.lines, {
        font: 'F2',
        size: META_SIZE,
        lineHeight: META_LINE,
        color: row.color,
        y: rowBaseline,
        x: valueX,
        width: valueWidth
      })
    ].join('\n');
    rowBaseline -= row.lines.length * META_LINE + META_ROW_GAP;
    return ops;
  });

  const actionLines = page.action
    ? wrapText(`Action performed: ${page.action}`, ACTION_SIZE, true, CONTENT_WIDTH - ACTION_PAD * 2, 3)
    : [];
  const actionTop = cardBottom - 8;
  const actionHeight = actionLines.length ? actionLines.length * ACTION_LINE + ACTION_PAD * 2 : 0;
  const actionBaseline = actionTop - ACTION_PAD - ACTION_SIZE;
  const metaBottom = actionLines.length ? actionTop - actionHeight : cardBottom;

  const imageBottom = MARGIN + (table ? table.height + 10 : 0);
  const box = layoutImage(page.width, page.height, metaBottom - IMAGE_META_GAP, imageBottom);

  return [
    textLines(titleLines, { font: 'F1', size: TITLE_SIZE, lineHeight: TITLE_LINE, color: '0 0 0', y: titleY }),

    `q 0.94 0.96 0.99 rg ${MARGIN} ${cardBottom.toFixed(2)} ${CONTENT_WIDTH} ${cardHeight.toFixed(2)} re f Q`,
    `q 0.08 0.4 0.75 rg ${MARGIN} ${cardBottom.toFixed(2)} 3 ${cardHeight.toFixed(2)} re f Q`,
    ...rowOps,
    '0 0 0 rg',

    actionLines.length
      ? [
          `q 1 0.92 0.23 rg ${MARGIN} ${(actionTop - actionHeight).toFixed(2)} ${CONTENT_WIDTH} ${actionHeight.toFixed(2)} re f Q`,
          textLines(actionLines, {
            font: 'F1',
            size: ACTION_SIZE,
            lineHeight: ACTION_LINE,
            color: '0 0 0',
            y: actionBaseline,
            x: MARGIN + ACTION_PAD,
            width: CONTENT_WIDTH - ACTION_PAD * 2
          })
        ].join('\n')
      : '',

    '0 0 0 rg',
    `q ${box.width} 0 0 ${box.height} ${box.x} ${box.y} cm /Im0 Do Q`,
    table ? apiTableOps(table, MARGIN, 'API calls in this step') : '',
    pageNumberHeader(pageNumber, pageCount),
    documentFooter()
  ].join('\n');
}

/**
 * The document as an ordered list of chunks; JPEG data is referenced rather than copied, so a Blob
 * built from the chunks needs no second full-size copy of the document in memory.
 * @param {Array<{title: string, url: string, time: string, jpeg: Uint8Array, width: number, height: number}>} pages
 * @returns {Uint8Array[]}
 */
export function buildPdfParts(pages) {
  const columns = apiColumns();
  // Continuation sheets run from just under the title down to the bottom margin.
  const contPageHeight = PAGE_HEIGHT - MARGIN * 2 - TITLE_SIZE - 10;

  // Every screenshot yields one sheet plus however many continuation sheets its API rows need.
  const sheets = [];
  const imageNums = [];
  let next = 7;

  pages.forEach(() => imageNums.push(next++));

  pages.forEach((page, index) => {
    let remaining = page.apiRows?.length ? wrapApiRows(page.apiRows, columns) : [];
    let drawImage = true;
    let firstApiPage = Boolean(remaining.length);
    const extraTitleLines =
      wrapText(`${pageHeading(page)} | API calls (continued)`, TITLE_SIZE, true, CONTENT_WIDTH, MAX_TITLE_LINES).length - 1;
    const pageContHeight = contPageHeight - extraTitleLines * TITLE_LINE;

    do {
      const budget = drawImage ? API_FIRST_PAGE_HEIGHT : pageContHeight;
      const slice = remaining.length ? takeApiRows(remaining, budget) : { taken: [], remaining: [], height: 0 };
      const table = slice.taken.length ? { columns, rows: slice.taken, height: slice.height, firstPage: firstApiPage } : null;

      sheets.push({
        page,
        table,
        drawImage,
        imageNum: imageNums[index],
        pageNum: next++,
        contentNum: next++
      });

      // A continuation sheet that fits nothing would loop forever; drop the leftovers instead.
      remaining = table || drawImage ? slice.remaining : [];
      drawImage = false;
      firstApiPage = false;
    } while (remaining.length);
  });

  const objects = new Array(next - 1);
  objects[0] = encodeLatin1('<< /Type /Catalog /Pages 2 0 R >>');
  objects[1] = encodeLatin1(
    `<< /Type /Pages /Kids [${sheets.map((sheet) => `${sheet.pageNum} 0 R`).join(' ')}] /Count ${sheets.length} >>`
  );
  objects[2] = encodeLatin1('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  objects[3] = encodeLatin1('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  // Verdana is not one of the 14 built-in PDF fonts, so the viewer supplies it (with a similar
  // sans-serif if the system lacks it); API table text is laid out with Verdana metrics.
  objects[4] = encodeLatin1('<< /Type /Font /Subtype /TrueType /BaseFont /Verdana /Encoding /WinAnsiEncoding >>');
  objects[5] = encodeLatin1('<< /Type /Font /Subtype /TrueType /BaseFont /Verdana-Bold /Encoding /WinAnsiEncoding >>');

  pages.forEach((page, index) => {
    objects[imageNums[index] - 1] = [
      encodeLatin1(
        `<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} ` +
          `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpeg.length} >>\nstream\n`
      ),
      page.jpeg,
      encodeLatin1('\nendstream')
    ];
  });

  for (const [sheetIndex, sheet] of sheets.entries()) {
    const stream = encodeLatin1(
      contentStream(sheet.page, sheet.table, sheet.drawImage, sheetIndex + 1, sheets.length)
    );
    const xobject = sheet.drawImage ? `/XObject << /Im0 ${sheet.imageNum} 0 R >> ` : '';

    objects[sheet.pageNum - 1] = encodeLatin1(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] ` +
        `/Resources << ${xobject}/Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R /F4 6 0 R >> >> ` +
        `/Contents ${sheet.contentNum} 0 R >>`
    );

    objects[sheet.contentNum - 1] = concat([
      encodeLatin1(`<< /Length ${stream.length} >>\nstream\n`),
      stream,
      encodeLatin1('\nendstream')
    ]);
  }

  const chunks = [encodeLatin1('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n')];
  let offset = chunks[0].length;
  const offsets = [];

  objects.forEach((body, index) => {
    offsets.push(offset);
    const parts = [
      encodeLatin1(`${index + 1} 0 obj\n`),
      ...(Array.isArray(body) ? body : [body]),
      encodeLatin1('\nendobj\n')
    ];
    for (const part of parts) {
      chunks.push(part);
      offset += part.length;
    }
  });

  const xrefOffset = offset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const entry of offsets) {
    xref += `${String(entry).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(encodeLatin1(xref));

  return chunks;
}

/**
 * @returns {Uint8Array} the complete PDF document
 */
export function buildPdf(pages) {
  return concat(buildPdfParts(pages));
}
