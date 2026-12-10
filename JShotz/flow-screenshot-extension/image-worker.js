// Pure canvas work, shared by the Chromium offscreen document and the Firefox background page.
// Must not touch any extension API so both hosts can load it.

import { API_STATUS_COLORS, apiCellLines, wrapStyled } from './api-text.js';

function drawCapturedTitleBar(canvas, title, url) {
  const ctx = canvas.getContext('2d');
  const height = titleBarHeight(canvas.width);
  const pad = Math.max(14, Math.round(canvas.width / 95));
  const titleSize = Math.max(14, Math.round(canvas.width / 95));
  const urlSize = Math.max(10, Math.round(canvas.width / 135));

  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, canvas.width, height);
  ctx.fillStyle = '#e5e7eb';
  ctx.fillRect(0, height - 1, canvas.width, 1);
  ctx.fillStyle = '#8b0000';
  ctx.fillRect(0, 0, canvas.width, 4);

  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  ctx.font = `700 ${titleSize}px "Segoe UI", Arial, sans-serif`;
  ctx.fillStyle = '#111827';
  ctx.fillText(clipText(ctx, title || 'Untitled page', canvas.width - pad * 2), pad, 10);

  ctx.font = `${urlSize}px "Segoe UI", Arial, sans-serif`;
  ctx.fillStyle = '#4b5563';
  ctx.fillText(clipText(ctx, url || '', canvas.width - pad * 2), pad, 12 + titleSize + 4);
}

function titleBarHeight(width) {
  return Math.max(48, Math.round(width / 24));
}

function clipText(ctx, text, maxWidth) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (ctx.measureText(value).width <= maxWidth) return value;

  let clipped = value;
  while (clipped.length > 1 && ctx.measureText(`${clipped}...`).width > maxWidth) {
    clipped = clipped.slice(0, -1);
  }
  return `${clipped}...`;
}

function clamp(value, lower, upper) {
  return Math.min(upper, Math.max(lower, value));
}

// Capture-visible-tab returns bitmap pixels while dialog geometry arrives in CSS viewport pixels.
// Keep a small surrounding gutter so the modal still reads as a complete UI surface in the export.
function modalCropRect(modal, bitmapWidth, bitmapHeight) {
  if (!modal?.compact) return null;
  const numbers = [
    modal.left,
    modal.top,
    modal.width,
    modal.height,
    modal.viewportWidth,
    modal.viewportHeight,
    bitmapWidth,
    bitmapHeight
  ].map(Number);
  if (!numbers.every(Number.isFinite)) return null;

  const [left, top, width, height, viewportWidth, viewportHeight] = numbers;
  if (width < 2 || height < 2 || viewportWidth < 2 || viewportHeight < 2 || bitmapWidth < 2 || bitmapHeight < 2) {
    return null;
  }

  const scaleX = bitmapWidth / viewportWidth;
  const scaleY = bitmapHeight / viewportHeight;
  if (!Number.isFinite(scaleX) || !Number.isFinite(scaleY) || scaleX <= 0 || scaleY <= 0) return null;

  const gutter = Math.min(16, Math.max(8, Math.round(Math.min(width, height) * 0.035)));
  const startX = Math.floor(clamp(left - gutter, 0, viewportWidth) * scaleX);
  const startY = Math.floor(clamp(top - gutter, 0, viewportHeight) * scaleY);
  const endX = Math.ceil(clamp(left + width + gutter, 0, viewportWidth) * scaleX);
  const endY = Math.ceil(clamp(top + height + gutter, 0, viewportHeight) * scaleY);
  const x = clamp(startX, 0, bitmapWidth);
  const y = clamp(startY, 0, bitmapHeight);
  const right = clamp(endX, x, bitmapWidth);
  const bottom = clamp(endY, y, bitmapHeight);
  if (right - x < 2 || bottom - y < 2) return null;
  return { x, y, width: right - x, height: bottom - y };
}

function fullPageCropRect(ctx, width, height) {
  if (width < 32 || height < 32) return null;
  const { data } = ctx.getImageData(0, 0, width, height);
  const sampleStepX = Math.max(1, Math.floor(width / 400));
  const sampleStepY = Math.max(1, Math.floor(height / 800));
  const colorCounts = new Map();

  for (let y = Math.max(0, height - 8); y < height; y += 1) {
    for (let x = 0; x < width; x += sampleStepX) {
      const index = (y * width + x) * 4;
      const key = `${data[index] >> 3},${data[index + 1] >> 3},${data[index + 2] >> 3}`;
      colorCounts.set(key, (colorCounts.get(key) || 0) + 1);
    }
  }

  const backgroundKey = [...colorCounts.entries()]
    .filter(([key]) => key.split(',').every((value) => Number(value) >= 27))
    .sort((left, right) => right[1] - left[1])[0]?.[0];
  if (!backgroundKey) return null;
  const background = backgroundKey.split(',').map((value) => Number(value) << 3);
  const differs = (index) =>
    Math.abs(data[index] - background[0]) > 12 ||
    Math.abs(data[index + 1] - background[1]) > 12 ||
    Math.abs(data[index + 2] - background[2]) > 12;

  const rowSamples = Math.ceil(width / sampleStepX);
  let bottom = height;
  for (let y = height - 1; y >= 0; y -= 1) {
    let painted = 0;
    for (let x = 0; x < width; x += sampleStepX) {
      if (differs((y * width + x) * 4)) painted += 1;
    }
    if (painted > rowSamples * 0.03) {
      bottom = y + 1;
      break;
    }
  }

  const columnSamples = Math.ceil(bottom / sampleStepY);
  let right = width;
  let paintedColumnRun = 0;
  for (let x = width - 1; x >= 0; x -= 1) {
    let painted = 0;
    for (let y = 0; y < bottom; y += sampleStepY) {
      if (differs((y * width + x) * 4)) painted += 1;
    }
    if (painted > columnSamples * 0.01) {
      paintedColumnRun += 1;
      if (paintedColumnRun >= 4) {
        right = x + paintedColumnRun;
        break;
      }
    } else {
      paintedColumnRun = 0;
    }
  }

  const padding = Math.max(16, Math.min(48, Math.round(Math.min(width, height) / 50)));
  const cropWidth = Math.min(width, right + padding);
  const cropHeight = Math.min(height, bottom + padding);
  if (cropWidth >= width && cropHeight >= height) return null;
  if (cropWidth < 32 || cropHeight < 32) return null;
  return { x: 0, y: 0, width: cropWidth, height: cropHeight };
}

function paintedContentRatio(ctx, width, height) {
  if (width < 2 || height < 2) return 0;
  const stepX = Math.max(1, Math.floor(width / 160));
  const stepY = Math.max(1, Math.floor(height / 120));
  const { data } = ctx.getImageData(0, 0, width, height);
  const corners = [
    0,
    (width - 1) * 4,
    ((height - 1) * width) * 4,
    (height * width - 1) * 4
  ];
  const background = [0, 1, 2].map((channel) =>
    Math.round(corners.reduce((sum, index) => sum + data[index + channel], 0) / corners.length)
  );
  let painted = 0;
  let samples = 0;
  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      const index = (y * width + x) * 4;
      if (
        Math.abs(data[index] - background[0]) > 18 ||
        Math.abs(data[index + 1] - background[1]) > 18 ||
        Math.abs(data[index + 2] - background[2]) > 18
      ) painted += 1;
      samples += 1;
    }
  }
  return samples ? painted / samples : 0;
}

async function scoreCapture(dataUrl) {
  let bitmap;
  let canvas;
  try {
    bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
    canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    return { paintedRatio: paintedContentRatio(ctx, bitmap.width, bitmap.height) };
  } finally {
    bitmap?.close();
    if (canvas) {
      canvas.width = 1;
      canvas.height = 1;
    }
  }
}

const TABLE_FONT = 13;
const TABLE_LINE = 19;
const TABLE_PAD = 10;
const TABLE_TITLE_HEIGHT = 34;
const TABLE_HEADER_HEIGHT = 30;
const TABLE_TEXT_COLOR = '#000000';

function tableFont(bold) {
  return `${bold ? '700 ' : ''}${TABLE_FONT}px Verdana, Geneva, "Segoe UI", sans-serif`;
}

const TABLE_COLUMNS = [
  { title: 'API Name', key: 'name', ratio: 0.16 },
  { title: 'Headers', key: 'headers', ratio: 0.3 },
  { title: 'Payload', key: 'payload', ratio: 0.24 },
  { title: 'Response', key: 'response', ratio: 0.3 }
];

// Rows saved before full headers were captured only have the short origin/referer text.
function apiCell(row, key) {
  return row?.[key] ?? (key === 'headers' ? row?.origin : '');
}

const MAX_TABLE_HEIGHT = 14000;
const MAX_CELL_LINES = 120;

function layoutApiTable(rows, width) {
  const ctx = document.createElement('canvas').getContext('2d');

  let x = TABLE_PAD;
  const columns = TABLE_COLUMNS.map((column) => {
    const columnWidth = (width - TABLE_PAD * 2) * column.ratio;
    const laid = { ...column, x, width: columnWidth };
    x += columnWidth;
    return laid;
  });

  // Each cell is a list of lines; each line a list of styled segments (bold names, regular values).
  const measure = (text, bold) => {
    ctx.font = tableFont(bold);
    return ctx.measureText(text).width;
  };
  const wrapped = rows.map((row) => ({
    row,
    cells: columns.map((column) => wrapStyled(
      apiCellLines(row, column.key, apiCell(row, column.key)),
      measure,
      column.width - TABLE_PAD * 2
    ))
  }));
  // Browsers cannot draw a canvas past a fixed height, and complete headers can be long, so only
  // the Headers column of this picture is bounded (the PDF and Word documents carry every line).
  // Payload and response are never shortened.
  const lay = (lineCap) => wrapped.map(({ row, cells }) => {
    const capped = cells.map((lines, index) => (
      columns[index].key === 'headers' && lines.length > lineCap
        ? [...lines.slice(0, lineCap - 1), [{ text: '\u2026 (shortened here; complete in PDF/Word)', bold: false }]]
        : lines
    ));
    const lineCount = Math.max(...capped.map((lines) => lines.length));
    return { cells: capped, outcome: row.outcome, height: lineCount * TABLE_LINE + TABLE_PAD * 2 };
  });
  const tableHeight = (laid) =>
    TABLE_TITLE_HEIGHT + TABLE_HEADER_HEIGHT + laid.reduce((total, row) => total + row.height, 0) + TABLE_PAD * 2;

  let laidRows = lay(MAX_CELL_LINES);
  let height = tableHeight(laidRows);
  if (height > MAX_TABLE_HEIGHT) {
    laidRows = lay(Math.max(12, Math.floor((MAX_CELL_LINES * MAX_TABLE_HEIGHT) / height)));
    height = tableHeight(laidRows);
  }

  return { columns, rows: laidRows, height };
}

function drawApiTable(ctx, table, top, width) {
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';

  ctx.fillStyle = '#f5f7fa';
  ctx.fillRect(0, top, width, table.height);
  ctx.strokeStyle = '#cbd2d9';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, top + 0.5);
  ctx.lineTo(width, top + 0.5);
  ctx.stroke();

  ctx.fillStyle = '#1f2933';
  ctx.font = '700 16px "Segoe UI", Arial, sans-serif';
  ctx.fillText('API calls in this step', TABLE_PAD, top + TABLE_PAD);

  let y = top + TABLE_TITLE_HEIGHT;

  ctx.fillStyle = '#e4e7eb';
  ctx.fillRect(0, y, width, TABLE_HEADER_HEIGHT);
  ctx.fillStyle = '#243b53';
  ctx.font = '700 14px "Segoe UI", Arial, sans-serif';
  for (const column of table.columns) {
    ctx.fillText(column.title, column.x + TABLE_PAD, y + 7);
  }
  y += TABLE_HEADER_HEIGHT;

  const bodyTop = y;
  for (const row of table.rows) {
    if (row.outcome !== 'success') {
      ctx.fillStyle = '#fff59d';
      for (const index of [0, 3]) {
        const column = table.columns[index];
        ctx.fillRect(column.x, y, column.width, row.height);
      }
    }

    ctx.strokeStyle = '#cbd2d9';
    ctx.beginPath();
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(width, y + 0.5);
    ctx.stroke();

    // A red rail marks failed calls without needing an extra column.
    ctx.fillStyle = row.outcome === 'success' ? '#2e7d32' : '#c62828';
    ctx.fillRect(0, y, 4, row.height);

    row.cells.forEach((lines, index) => {
      const column = table.columns[index];
      ctx.fillStyle = TABLE_TEXT_COLOR;
      lines.forEach((line, lineIndex) => {
        let textX = column.x + TABLE_PAD;
        for (const part of line) {
          ctx.font = tableFont(part.bold);
          const partWidth = ctx.measureText(part.text).width;
          const textY = y + TABLE_PAD + lineIndex * TABLE_LINE;
          if (part.status) {
            ctx.fillStyle = API_STATUS_COLORS[part.status];
            ctx.fillRect(textX - 4, textY - 2, partWidth + 8, TABLE_LINE);
            ctx.fillStyle = TABLE_TEXT_COLOR;
          }
          ctx.fillText(part.text, textX, textY);
          textX += partWidth;
        }
      });
    });

    y += row.height;
  }

  ctx.strokeStyle = '#cbd2d9';
  ctx.beginPath();
  ctx.moveTo(0, y + 0.5);
  ctx.lineTo(width, y + 0.5);
  for (const column of table.columns) {
    ctx.moveTo(Math.round(column.x) + 0.5, bodyTop - TABLE_HEADER_HEIGHT);
    ctx.lineTo(Math.round(column.x) + 0.5, y);
  }
  ctx.stroke();
}

// Without a way to locate the page inside a shared screen, a wrong marker would mislead more than none.
const MAX_TOOLBAR_OFFSET_CSS_PX = 160;
const MAX_HIGHLIGHT_AREA_RATIO = 0.5;
const LOCATE_FACTOR = 4;
const LOCATE_MIN_GRADIENT = 24;

function grayFromRgba(rgba) {
  const gray = new Uint8Array(rgba.length / 4);
  for (let i = 0, p = 0; i < rgba.length; i += 4, p += 1) {
    gray[p] = (rgba[i] * 77 + rgba[i + 1] * 150 + rgba[i + 2] * 29) >> 8;
  }
  return gray;
}

function boxDownscale(image, factor) {
  const width = Math.floor(image.width / factor);
  const height = Math.floor(image.height / factor);
  const data = new Uint8Array(width * height);
  const area = factor * factor;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      for (let dy = 0; dy < factor; dy += 1) {
        const row = (y * factor + dy) * image.width + x * factor;
        for (let dx = 0; dx < factor; dx += 1) sum += image.data[row + dx];
      }
      data[y * width + x] = Math.round(sum / area);
    }
  }
  return { data, width, height };
}

function textureSamples(image, limit) {
  const points = [];
  const { data, width, height } = image;
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const index = y * width + x;
      const gradient = Math.abs(data[index + 1] - data[index - 1]) + Math.abs(data[index + width] - data[index - width]);
      if (gradient >= LOCATE_MIN_GRADIENT) points.push(index);
    }
  }
  const step = Math.max(1, Math.ceil(points.length / limit));
  const xs = [];
  const ys = [];
  const values = [];
  for (let i = 0; i < points.length; i += step) {
    xs.push(points[i] % width);
    ys.push(Math.floor(points[i] / width));
    values.push(data[points[i]]);
  }
  return { xs, ys, values, count: xs.length };
}

function scoreOffsets(screen, samples, xRange, yRange) {
  let best = { score: Infinity, x: 0, y: 0 };
  let total = 0;
  let candidates = 0;
  for (let oy = yRange[0]; oy <= yRange[1]; oy += 1) {
    for (let ox = xRange[0]; ox <= xRange[1]; ox += 1) {
      let score = 0;
      for (let i = 0; i < samples.count; i += 1) {
        score += Math.abs(screen.data[(oy + samples.ys[i]) * screen.width + ox + samples.xs[i]] - samples.values[i]);
      }
      total += score;
      candidates += 1;
      if (score < best.score) best = { score, x: ox, y: oy };
    }
  }
  return { ...best, mean: candidates ? total / candidates : Infinity };
}

// Finds where the tab's own viewport pixels sit inside a larger frame of the shared screen.
// Returns null when the match is not clearly better than chance (blank or changed page).
function locateViewportInFrame(screen, reference) {
  if (!screen?.width || !reference?.width || reference.width > screen.width || reference.height > screen.height) {
    return null;
  }
  const coarseScreen = boxDownscale(screen, LOCATE_FACTOR);
  const coarseReference = boxDownscale(reference, LOCATE_FACTOR);
  if (coarseReference.width > coarseScreen.width || coarseReference.height > coarseScreen.height) return null;
  const coarseSamples = textureSamples(coarseReference, 600);
  if (coarseSamples.count < 40) return null;
  const coarse = scoreOffsets(
    coarseScreen,
    coarseSamples,
    [0, coarseScreen.width - coarseReference.width],
    [0, coarseScreen.height - coarseReference.height]
  );
  if (!(coarse.score / coarseSamples.count <= 24) || !(coarse.score <= coarse.mean * 0.5)) return null;

  const fineSamples = textureSamples(reference, 2000);
  if (fineSamples.count < 40) return null;
  const centerX = coarse.x * LOCATE_FACTOR;
  const centerY = coarse.y * LOCATE_FACTOR;
  const fine = scoreOffsets(
    screen,
    fineSamples,
    [Math.max(0, centerX - LOCATE_FACTOR), Math.min(screen.width - reference.width, centerX + LOCATE_FACTOR)],
    [Math.max(0, centerY - LOCATE_FACTOR), Math.min(screen.height - reference.height, centerY + LOCATE_FACTOR)]
  );
  return fine.score / fineSamples.count <= 24 ? { x: fine.x, y: fine.y } : null;
}

function grayImageFromBitmap(bitmap) {
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    return { data: grayFromRgba(ctx.getImageData(0, 0, bitmap.width, bitmap.height).data), width: bitmap.width, height: bitmap.height };
  } finally {
    canvas.width = 1;
    canvas.height = 1;
  }
}

async function locateViewport(bitmap, referenceDataUrl, highlight) {
  let referenceBitmap;
  try {
    referenceBitmap = await createImageBitmap(await (await fetch(referenceDataUrl)).blob());
    const offset = locateViewportInFrame(grayImageFromBitmap(bitmap), grayImageFromBitmap(referenceBitmap));
    if (!offset || !(highlight?.viewportWidth > 0)) return null;
    return { ...offset, scale: referenceBitmap.width / highlight.viewportWidth };
  } catch {
    return null;
  } finally {
    referenceBitmap?.close();
  }
}

function highlightRectInBitmap(highlight, bitmapWidth, bitmapHeight, surface = 'viewport', located = null) {
  if (!highlight || !(highlight.width > 0) || !(highlight.height > 0)) return null;
  let x;
  let y;
  let scaleX;
  let scaleY;
  if (surface === 'screen' && located) {
    scaleX = located.scale;
    scaleY = located.scale;
    x = located.x + highlight.left * scaleX;
    y = located.y + highlight.top * scaleY;
  } else if (surface === 'screen') {
    const dpr = highlight.dpr || 1;
    const toolbar = highlight.outerHeight - highlight.viewportHeight;
    if (!(toolbar >= 0) || toolbar > MAX_TOOLBAR_OFFSET_CSS_PX) return null;
    const monitorShared =
      Math.abs(bitmapWidth - highlight.screenWidth * dpr) <= 4 &&
      Math.abs(bitmapHeight - highlight.screenHeight * dpr) <= 4;
    const windowShared = Math.abs(bitmapWidth - highlight.outerWidth * dpr) <= 4;
    if (!monitorShared && !windowShared) return null;
    const originX = monitorShared ? highlight.screenX : 0;
    const originY = monitorShared ? highlight.screenY : 0;
    if (monitorShared && (originX < 0 || originY < 0)) return null;
    x = (originX + highlight.left) * dpr;
    y = (originY + toolbar + highlight.top) * dpr;
    scaleX = dpr;
    scaleY = dpr;
  } else {
    scaleX = bitmapWidth / highlight.viewportWidth;
    scaleY = bitmapHeight / highlight.viewportHeight;
    x = highlight.left * scaleX;
    y = highlight.top * scaleY;
  }
  const pad = 3 * Math.max(scaleX, 1);
  const rect = {
    x: Math.max(0, x - pad),
    y: Math.max(0, y - pad),
    width: highlight.width * scaleX + pad * 2,
    height: highlight.height * scaleY + pad * 2
  };
  rect.width = Math.min(rect.width, bitmapWidth - rect.x);
  rect.height = Math.min(rect.height, bitmapHeight - rect.y);
  if (rect.width < 4 || rect.height < 4) return null;
  if (rect.width * rect.height > bitmapWidth * bitmapHeight * MAX_HIGHLIGHT_AREA_RATIO) return null;
  return rect;
}

function drawActionHighlight(ctx, rect, offsetX, offsetY) {
  const x = rect.x - offsetX;
  const y = rect.y - offsetY;
  ctx.save();
  ctx.fillStyle = 'rgba(255, 235, 59, 0.38)';
  ctx.fillRect(x, y, rect.width, rect.height);
  ctx.strokeStyle = 'rgba(255, 214, 0, 0.85)';
  ctx.lineWidth = Math.max(2, Math.round(Math.min(rect.width, rect.height) / 40));
  ctx.strokeRect(x, y, rect.width, rect.height);
  ctx.restore();
}

async function processCapture({
  dataUrl,
  wantPng,
  wantCleanPng = false,
  wantJpeg,
  apiRows,
  titleBar,
  jpegQuality,
  modal,
  highlight,
  highlightSurface,
  highlightReference,
  trimBlankMargins
}) {
  let bitmap;
  let sourceCanvas;
  let imageCanvas;
  let outputCanvas;
  try {
    const blob = await (await fetch(dataUrl)).blob();
    bitmap = await createImageBitmap(blob);
    let crop = modalCropRect(modal, bitmap.width, bitmap.height);
    if (!crop && trimBlankMargins) {
      sourceCanvas = document.createElement('canvas');
      sourceCanvas.width = bitmap.width;
      sourceCanvas.height = bitmap.height;
      const sourceCtx = sourceCanvas.getContext('2d', { willReadFrequently: true });
      sourceCtx.drawImage(bitmap, 0, 0);
      crop = fullPageCropRect(sourceCtx, bitmap.width, bitmap.height);
    }
    const imageWidth = crop?.width || bitmap.width;
    const imageHeight = crop?.height || bitmap.height;
    const titleHeight = titleBar ? titleBarHeight(imageWidth) : 0;

    const table = apiRows?.length ? layoutApiTable(apiRows, imageWidth) : null;
    imageCanvas = document.createElement('canvas');
    imageCanvas.width = imageWidth;
    imageCanvas.height = imageHeight + titleHeight;

    const imageCtx = imageCanvas.getContext('2d');
    imageCtx.fillStyle = '#ffffff';
    imageCtx.fillRect(0, 0, imageCanvas.width, imageCanvas.height);
    if (titleBar) drawCapturedTitleBar(imageCanvas, titleBar.title, titleBar.url);
    if (crop) {
      imageCtx.drawImage(bitmap, crop.x, crop.y, crop.width, crop.height, 0, titleHeight, imageWidth, imageHeight);
    } else {
      imageCtx.drawImage(bitmap, 0, titleHeight);
    }
    const located =
      highlight && highlightSurface === 'screen' && highlightReference
        ? await locateViewport(bitmap, highlightReference, highlight)
        : null;
    const highlightRect =
      highlightSurface === 'screen' && highlightReference && !located
        ? null
        : highlightRectInBitmap(highlight, bitmap.width, bitmap.height, highlightSurface, located);
    if (highlightRect) {
      drawActionHighlight(imageCtx, highlightRect, crop?.x || 0, (crop?.y || 0) - titleHeight);
    }

    if (table) {
      outputCanvas = document.createElement('canvas');
      outputCanvas.width = imageCanvas.width;
      outputCanvas.height = imageCanvas.height + table.height;

      const ctx = outputCanvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, outputCanvas.width, outputCanvas.height);
      ctx.drawImage(imageCanvas, 0, 0);
      drawApiTable(ctx, table, imageCanvas.height, outputCanvas.width);
    }

    const quality = Number.isFinite(jpegQuality) ? Math.max(0, Math.min(1, jpegQuality)) : 0.82;
    return {
      pngDataUrl: wantPng ? (outputCanvas || imageCanvas).toDataURL('image/png') : null,
      // The same picture without the API table, taken from the canvas already in memory.
      cleanPngDataUrl: wantCleanPng && outputCanvas ? imageCanvas.toDataURL('image/png') : null,
      jpeg: wantJpeg
        ? {
            base64: imageCanvas.toDataURL('image/jpeg', quality).split(',')[1],
            width: imageCanvas.width,
            height: imageCanvas.height
          }
        : null
    };
  } finally {
    bitmap?.close();
    if (sourceCanvas) {
      sourceCanvas.width = 1;
      sourceCanvas.height = 1;
    }
    if (imageCanvas) {
      imageCanvas.width = 1;
      imageCanvas.height = 1;
    }
    if (outputCanvas) {
      outputCanvas.width = 1;
      outputCanvas.height = 1;
    }
  }
}

function wrapLines(ctx, text, maxWidth) {
  const lines = [];
  const pushMeasured = (value) => {
    let current = '';
    for (const char of value) {
      const candidate = current + char;
      if (current && ctx.measureText(candidate).width > maxWidth) {
        lines.push(current);
        current = char;
      } else {
        current = candidate;
      }
    }
    return current;
  };

  for (const rawLine of String(text ?? '').split('\n')) {
    if (!rawLine) {
      lines.push('');
      continue;
    }
    let current = '';
    for (const word of rawLine.split(/(\s+)/)) {
      const candidate = current + word;
      if (ctx.measureText(candidate).width > maxWidth && current) {
        lines.push(current.trimEnd());
        current = pushMeasured(word.trimStart());
      } else {
        current = ctx.measureText(word).width > maxWidth ? pushMeasured(candidate) : candidate;
      }
    }
    if (current || !lines.length) lines.push(current);
  }
  return lines;
}

// Mobile Mode reads the device screen's text locally (no network) to name what was tapped and to
// report toast messages. The OCR engine is loaded on first use and then kept for the session.
const OCR_WIDTH = 1200;
let ocrEngine = null;

function ocrAssetUrl(file) {
  return globalThis.chrome?.runtime?.getURL?.(`vendor/tesseract/${file}`) ?? `vendor/tesseract/${file}`;
}

function loadOcrEngine() {
  if (!ocrEngine) {
    ocrEngine = (async () => {
      const { default: Tesseract } = await import(ocrAssetUrl('tesseract.esm.min.js'));
      const worker = await Tesseract.createWorker('eng', 1, {
        workerPath: ocrAssetUrl('worker.min.js'),
        corePath: ocrAssetUrl('tesseract-core-simd-lstm.wasm.js'),
        langPath: ocrAssetUrl('').replace(/\/$/, ''),
        workerBlobURL: false,
        gzip: true,
        cacheMethod: 'none'
      });
      // Sparse text: a phone screen is scattered labels, not a page of paragraphs.
      // A fixed DPI stops Tesseract printing "Estimating resolution as N" for every frame, which
      // the browser lists as extension errors.
      await worker.setParameters({ tessedit_pageseg_mode: '11', user_defined_dpi: '300', debug_file: '/dev/null' });
      return worker;
    })().catch((error) => {
      ocrEngine = null;
      throw error;
    });
  }
  return ocrEngine;
}

async function recognizeText({ dataUrl, crop }) {
  const worker = await loadOcrEngine();
  if (!dataUrl) return { ok: true, lines: [] };
  const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const canvas = document.createElement('canvas');
  try {
    const sx = Math.max(0, Math.round(crop?.sx ?? 0));
    const sy = Math.max(0, Math.round(crop?.sy ?? 0));
    const sw = Math.max(1, Math.min(bitmap.width - sx, Math.round(crop?.sw ?? bitmap.width)));
    const sh = Math.max(1, Math.min(bitmap.height - sy, Math.round(crop?.sh ?? bitmap.height)));
    // Phone text is small in the console view; enlarging it is what makes it readable.
    const scale = Math.min(4, Math.max(1, OCR_WIDTH / sw));
    canvas.width = Math.round(sw * scale);
    canvas.height = Math.round(sh * scale);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.filter = 'grayscale(1)';
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    const { data } = await worker.recognize(canvas, {}, { blocks: true, text: false });
    const lines = [];
    for (const block of data.blocks || []) {
      for (const paragraph of block.paragraphs || []) {
        for (const line of paragraph.lines || []) {
          const text = String(line.text || '').replace(/\s+/g, ' ').trim();
          if (!text) continue;
          lines.push({
            text,
            confidence: line.confidence,
            x0: line.bbox.x0 / scale,
            y0: line.bbox.y0 / scale,
            x1: line.bbox.x1 / scale,
            y1: line.bbox.y1 / scale
          });
        }
      }
    }
    return { ok: true, width: sw, height: sh, lines };
  } finally {
    bitmap.close?.();
    canvas.width = 1;
    canvas.height = 1;
  }
}

const handlers = {
  OFFSCREEN_PING: () => ({ ok: true }),
  OFFSCREEN_SCORE_CAPTURE: (message) => scoreCapture(message.dataUrl),
  OFFSCREEN_PROCESS: (message) => processCapture(message),
  OFFSCREEN_OCR: (message) => recognizeText(message)
};

export {
  processCapture,
  handlers,
  modalCropRect,
  fullPageCropRect,
  paintedContentRatio,
  highlightRectInBitmap,
  locateViewportInFrame
};
