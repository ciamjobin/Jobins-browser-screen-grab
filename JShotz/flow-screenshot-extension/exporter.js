import { buildDocx } from './docx.js';
import { buildPdf } from './pdf.js';
import { getFrames } from './evidence-store.js';
import { pageFieldsFor } from './page-fields.js';

const stateEl = document.getElementById('state');

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function hideDownloadUi() {
  if (typeof chrome.downloads?.setUiOptions !== 'function') return;
  try {
    await chrome.downloads.setUiOptions({ enabled: false });
  } catch {}
}

function waitForDownload(downloadId) {
  return new Promise((resolve) => {
    const onChanged = (progress) => {
      if (progress.id !== downloadId || !progress.state) return;
      if (progress.state.current === 'in_progress') return;
      chrome.downloads.onChanged.removeListener(onChanged);
      resolve(progress.state.current);
    };
    chrome.downloads.onChanged.addListener(onChanged);
  });
}

function sequencesFromParams(params, key) {
  if (!params.has(key)) return null;
  return new Set(
    params
      .get(key)
      .split(',')
      .map(Number)
      .filter((sequence) => Number.isSafeInteger(sequence) && sequence > 0)
  );
}

function outputFilesFromParams(params) {
  const encoded = params.get('outputs');
  if (!encoded) {
    const filename = params.get('filename');
    return filename ? [{ format: 'pdf', filename }] : [];
  }

  try {
    const outputs = JSON.parse(encoded);
    if (!Array.isArray(outputs)) return [];
    return outputs
      .filter(
        (output) =>
          output &&
          (output.format === 'pdf' || output.format === 'docx') &&
          typeof output.filename === 'string' &&
          output.filename.trim()
      )
      .map((output) => ({
        format: output.format,
        filename: output.filename,
        overwrite: output.overwrite === true
      }));
  } catch {
    return [];
  }
}

function buildOutput(format, pages) {
  return format === 'docx' ? buildDocx(pages) : buildPdf(pages);
}

function outputMimeType(format) {
  return format === 'docx'
    ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    : 'application/pdf';
}

function captureActionMilliseconds(capture) {
  const milliseconds = Date.parse(capture?.orderAt || capture?.actionAt || '');
  return Number.isFinite(milliseconds) ? milliseconds : null;
}

function captureSequence(capture) {
  const sequence = Number(capture?.sequence);
  return Number.isSafeInteger(sequence) && sequence > 0 ? sequence : 0;
}

function captureRequestOrder(capture) {
  const requestSequence = Number(capture?.requestSequence);
  return Number.isSafeInteger(requestSequence) && requestSequence > 0 ? requestSequence : null;
}

function compareCaptureFlow(left, right) {
  const leftActionAt = captureActionMilliseconds(left);
  const rightActionAt = captureActionMilliseconds(right);
  if (leftActionAt !== null && rightActionAt !== null && leftActionAt !== rightActionAt) {
    return leftActionAt - rightActionAt;
  }
  const leftRequestOrder = captureRequestOrder(left);
  const rightRequestOrder = captureRequestOrder(right);
  if (leftRequestOrder !== null && rightRequestOrder !== null && leftRequestOrder !== rightRequestOrder) {
    return leftRequestOrder - rightRequestOrder;
  }
  return captureSequence(left) - captureSequence(right);
}

// A real extension page is required here: offscreen documents expose only chrome.runtime,
// and service workers cannot create blob URLs.
async function run() {
  const params = new URLSearchParams(location.search);
  const requestId = params.get('requestId') || '';
  const outputFiles = outputFilesFromParams(params);
  const selectedSequences = sequencesFromParams(params, 'selected');
  const excludedSequences = sequencesFromParams(params, 'excluded');
  let currentOutput = null;
  let startedAt = 0;
  const recordOutput = async (phase, details = {}) => {
    if (!currentOutput) return;
    try {
      const response = await chrome.runtime.sendMessage({
        type: 'DOWNLOAD_DIAGNOSTIC', requestId, phase,
        format: currentOutput.format, filename: currentOutput.filename,
        startedAt, elapsedMs: Date.now() - startedAt, ...details
      });
      if (response?.error || response?.warning) {
        console.warn('Could not persist output diagnostics:', response.error || response.warning);
      }
    } catch (error) {
      console.warn('Could not record output diagnostics:', error);
    }
  };

  try {
    if (!outputFiles.length) throw new Error('Choose PDF, Word, or both before saving.');
    const frames = await getFrames();
    frames.sort(compareCaptureFlow);
    const includedFrames = selectedSequences
      ? frames.filter((frame) => selectedSequences.has(Number(frame.sequence)))
      : excludedSequences
        ? frames.filter((frame) => !excludedSequences.has(Number(frame.sequence)))
        : frames;
    if (!includedFrames.length) {
      throw new Error(
        selectedSequences || excludedSequences
          ? 'No selected screenshots are available for the requested output.'
          : 'No frames were captured, so no output was written.'
      );
    }

    stateEl.textContent = `Assembling ${includedFrames.length} page(s)\u2026`;
    const pages = includedFrames.map((frame) => {
      const page = {
        title: frame.title,
        note: frame.note,
        apiRows: frame.apiRows || [],
        ...pageFieldsFor(frame),
        width: frame.width,
        height: frame.height,
        jpeg: base64ToBytes(frame.base64)
      };
      frame.base64 = '';
      return page;
    });
    const downloadIds = [];
    for (const output of outputFiles) {
      currentOutput = output;
      startedAt = Date.now();
      await recordOutput('building');
      const bytes = buildOutput(output.format, pages);
      await recordOutput('request', { bytes: bytes.length });
      const objectUrl = URL.createObjectURL(new Blob([bytes], { type: outputMimeType(output.format) }));
      try {
        await hideDownloadUi();
        const downloadId = await chrome.downloads.download({
          url: objectUrl,
          filename: output.filename,
          ...(output.overwrite ? { conflictAction: 'overwrite' } : {}),
          saveAs: false
        });
        const completion = waitForDownload(downloadId);
        await recordOutput('accepted', { downloadId, bytes: bytes.length });
        const outcome = await completion;
        if (outcome !== 'complete') throw new Error(`${output.format.toUpperCase()} download ${outcome}.`);
        await recordOutput('completed', { downloadId, bytes: bytes.length });
        downloadIds.push(downloadId);
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
    }

    stateEl.textContent = `Saved ${includedFrames.length} page(s).`;
    // The background closes this window once it sees the message, avoiding a close/message race.
    chrome.runtime.sendMessage({
      type: 'OUTPUT_DONE',
      requestId,
      pageCount: includedFrames.length,
      downloadIds,
      savedOutputFilenames: outputFiles.map((output) => output.filename)
    });
  } catch (error) {
    await recordOutput('failed', { error: error.message });
    stateEl.textContent = error.message;
    stateEl.className = 'status error';
    chrome.runtime.sendMessage({ type: 'OUTPUT_DONE', requestId, error: error.message });
  }
}

run();
