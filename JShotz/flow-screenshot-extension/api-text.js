// Shared text styling for the API tables in the PNG, PDF and Word output: the name of every
// parameter (a header name, a JSON key, a form field) is bold, and its value is regular text.

const HEADER_LINE = /^(\s*)(:?[A-Za-z][A-Za-z0-9 _./-]{0,60}?:)(?=\s|$)([\s\S]*)$/;
const JSON_KEY = /"(?:[^"\\\n]|\\.)*"(?=\s*:)/g;
const FORM_LINE = /^[^\s=&{}[\]"]+=/;

function segment(text, bold) {
  return { text, bold };
}

function headerLine(line) {
  const match = HEADER_LINE.exec(line);
  if (!match) return [segment(line, false)];
  const [, indent, name, value] = match;
  return [segment(`${indent}${name}`, true), segment(value, false)].filter((part) => part.text);
}

function jsonLine(line) {
  const parts = [];
  let last = 0;
  for (const match of line.matchAll(JSON_KEY)) {
    const colon = line.indexOf(':', match.index + match[0].length);
    const end = colon === -1 ? match.index + match[0].length : colon + 1;
    if (match.index > last) parts.push(segment(line.slice(last, match.index), false));
    parts.push(segment(line.slice(match.index, end), true));
    last = end;
  }
  if (last < line.length) parts.push(segment(line.slice(last), false));
  return parts.length ? parts : [segment(line, false)];
}

function formLine(line) {
  const parts = [];
  line.split(/(&)/).forEach((piece) => {
    const equals = piece.indexOf('=');
    if (piece === '&' || equals === -1) {
      parts.push(segment(piece, false));
    } else {
      parts.push(segment(piece.slice(0, equals + 1), true), segment(piece.slice(equals + 1), false));
    }
  });
  return parts.filter((part) => part.text);
}

function bodyLine(line) {
  const trimmed = line.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || /"\s*:/.test(trimmed)) return jsonLine(line);
  if (FORM_LINE.test(trimmed)) return formLine(line);
  return [segment(line, false)];
}

function mergeNeighbours(parts) {
  const merged = [];
  for (const part of parts) {
    if (!part.text) continue;
    const previous = merged.at(-1);
    if (previous && previous.bold === part.bold) previous.text += part.text;
    else merged.push({ ...part });
  }
  return merged;
}

/**
 * @param {string} text
 * @param {'headers'|'body'|'plain'} kind
 * @returns {Array<Array<{text: string, bold: boolean}>>} one array of styled segments per logical line
 */
export function styledLines(text, kind = 'plain') {
  const lines = String(text ?? '').split('\n');
  const style = kind === 'headers' ? headerLine : kind === 'body' ? bodyLine : (line) => [segment(line, false)];
  return lines.map((line) => mergeNeighbours(style(line)));
}

// Mobile Mode rows mark their status code: a bold code on green for success, on bright red for a
// failure. Other modes keep their existing table styling.
export const API_STATUS_COLORS = { success: '#4ADE80', failure: '#FF2D2D' };
const STATUS_LINE = /^\[(\d{3}|failed)\]$/;

export function apiStatusTone(row) {
  if (!row?.statusHighlight) return null;
  const code = Number(STATUS_LINE.exec(String(row.name ?? '').split('\n').at(-1)?.trim() ?? '')?.[1]);
  return code >= 200 && code < 400 ? 'success' : 'failure';
}

/** Styled lines for a column of an API row, with the status line of a highlighted row tagged. */
export function apiCellLines(row, key, text) {
  const lines = styledLines(text, apiColumnKind(key));
  const tone = key === 'name' ? apiStatusTone(row) : null;
  if (!tone) return lines;
  return lines.map((segments) => {
    const value = segments.map((part) => part.text).join('').trim();
    return STATUS_LINE.test(value) ? [{ text: value, bold: true, status: tone }] : segments;
  });
}

export function apiColumnKind(key) {
  return key === 'headers' ? 'headers' : key === 'payload' || key === 'response' ? 'body' : 'plain';
}

/**
 * Wraps styled lines to a width, preferring to break between words and splitting only words that
 * are wider than a whole line. `measure(text, bold)` returns the rendered width of a piece of text.
 */
export function wrapStyled(lines, measure, maxWidth) {
  const out = [];
  for (const segments of lines) {
    let line = [];
    let width = 0;
    const add = (text, bold, status) => {
      const last = line.at(-1);
      if (last && last.bold === bold && last.status === status) last.text += text;
      else line.push(status ? { text, bold, status } : { text, bold });
    };
    const finishLine = () => {
      const last = line.at(-1);
      if (last) last.text = last.text.replace(/\s+$/, '');
      out.push(line.filter((part) => part.text));
      line = [];
      width = 0;
    };

    for (const { text, bold, status } of segments) {
      for (const token of text.split(/(\s+)/).filter(Boolean)) {
        const tokenWidth = measure(token, bold);
        const isSpace = /^\s+$/.test(token);
        if (width + tokenWidth <= maxWidth) {
          if (!(isSpace && !line.length)) {
            add(token, bold, status);
            width += tokenWidth;
          }
          continue;
        }
        if (isSpace) {
          finishLine();
          continue;
        }
        if (line.length) finishLine();
        if (tokenWidth <= maxWidth) {
          add(token, bold, status);
          width = tokenWidth;
          continue;
        }
        for (const char of token) {
          const charWidth = measure(char, bold);
          if (width + charWidth > maxWidth && line.length) finishLine();
          add(char, bold, status);
          width += charWidth;
        }
      }
    }
    finishLine();
  }
  return out.length ? out : [[]];
}

// Verdana advance widths in 1/1000 em for ASCII 32..126, used to size wrapped lines in the PDF,
// where the font itself is supplied by the viewer.
const VERDANA_WIDTHS = [
  352, 342, 459, 818, 636, 1076, 727, 269, 454, 454, 636, 818, 364, 454, 364, 454,
  636, 636, 636, 636, 636, 636, 636, 636, 636, 636, 454, 454, 818, 818, 818, 545,
  1000, 684, 686, 698, 770, 632, 575, 775, 752, 421, 455, 693, 557, 843, 748, 787,
  603, 787, 695, 684, 616, 732, 684, 990, 685, 615, 685, 454, 454, 454, 818, 636,
  636, 600, 623, 521, 623, 596, 352, 623, 633, 274, 344, 592, 274, 973, 633, 607,
  623, 623, 427, 521, 394, 633, 592, 818, 592, 592, 525, 636, 454, 636, 818
];

export function verdanaWidth(text, size, bold = false) {
  let total = 0;
  for (const char of String(text)) {
    const code = char.charCodeAt(0);
    total += code >= 32 && code <= 126 ? VERDANA_WIDTHS[code - 32] : 636;
  }
  // Bold glyphs are about a tenth wider; the margin keeps estimated lines inside their cell.
  return (total / 1000) * size * (bold ? 1.12 : 1) * 1.03;
}
