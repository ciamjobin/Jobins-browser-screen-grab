// Builds PDF/Word documents from the stored screenshots. Shared by the background (selected-folder
// saves) and the offscreen document, which turns a document into a Blob URL that the background can
// download without opening a tab or window.
import { buildDocxParts } from './docx.js';
import { buildPdfParts } from './pdf.js';
import { orderCaptureFlow } from './capture-order.js';
import { getFrame, getFrameIndex } from './evidence-store.js';
import { cleanFrameView, pageFieldsFor } from './page-fields.js';

const BASE64_SLICE_CHARS = 1 << 20;

// atob() builds a binary string as large as the image; slicing keeps that transient copy small.
export function base64ToBytes(base64) {
  const text = String(base64 || '');
  if (!text || text.length % 4) {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  }
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  const bytes = new Uint8Array((text.length / 4) * 3 - padding);
  let offset = 0;
  for (let start = 0; start < text.length; start += BASE64_SLICE_CHARS) {
    const binary = atob(text.slice(start, start + BASE64_SLICE_CHARS));
    for (let index = 0; index < binary.length; index += 1) bytes[offset++] = binary.charCodeAt(index);
  }
  return bytes;
}

// Screenshots are read one at a time so only decoded images, never every encoded copy, are held.
export async function outputPages(frames, { clean = false } = {}) {
  const pages = [];
  for (const meta of frames) {
    const stored = await getFrame(meta.sequence);
    if (!stored) throw new Error(`Screenshot ${meta.sequence} is no longer available.`);
    const frame = clean ? cleanFrameView(stored) : stored;
    const jpeg = base64ToBytes(frame.base64);
    pages.push({
      title: frame.title,
      note: frame.note,
      apiRows: frame.apiRows || [],
      ...pageFieldsFor(frame),
      width: frame.width,
      height: frame.height,
      jpeg
    });
  }
  return pages;
}

// A Blob keeps the finished document in browser-managed storage instead of the JavaScript heap.
export function outputBlob(format, pages) {
  const parts = format === 'docx' ? buildDocxParts(pages) : buildPdfParts(pages);
  return new Blob(parts, {
    type: format === 'docx'
      ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      : 'application/pdf'
  });
}

const outputUrls = new Set();

async function buildOutputUrl(message) {
  const format = message.format === 'docx' ? 'docx' : 'pdf';
  // The worker passes the ordered frame list; the offscreen document cannot read extension storage.
  const frames = Array.isArray(message.frames) ? message.frames : orderCaptureFlow(await getFrameIndex());
  if (!frames.length) return { error: 'No frames were captured, so no output was written.' };
  const blob = outputBlob(format, await outputPages(frames, { clean: message.clean === true }));
  const url = URL.createObjectURL(blob);
  outputUrls.add(url);
  const captureSequence = Math.max(...frames.map((frame) => Number(frame.sequence) || 0));
  return { ok: true, url, bytes: blob.size, pageCount: frames.length, captureSequence };
}

function releaseOutputUrl(message) {
  if (outputUrls.delete(message.url)) URL.revokeObjectURL(message.url);
  return { ok: true };
}

export const outputHandlers = {
  OUTPUT_BUILD_URL: buildOutputUrl,
  OUTPUT_RELEASE_URL: releaseOutputUrl
};
