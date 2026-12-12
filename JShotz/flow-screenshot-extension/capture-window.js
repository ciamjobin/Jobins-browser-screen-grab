const shareButton = document.getElementById('share');
const stateEl = document.getElementById('state');
const video = document.getElementById('preview');

let stream = null;
let monitorTimer = 0;
let memoryReportTimer = 0;
let settleTimer = 0;
let previousSample = null;
let lastAutomaticCaptureSample = null;
let lastVisualChangeAt = 0;
let visualChangeStartedAt = 0;
let suppressMonitorUntil = 0;
let missedSampleCount = 0;
let screenLossNotified = false;
let unhealthySampleCount = 0;
let unhealthyScreenNotified = false;
let captureActive = true;
let sharedWidth = 0;
let sharedHeight = 0;
let displaySurface = 'unknown';
let shareId = null;
let shareGeneration = 0;
let lastSampleHealth = null;
let lastSampleAt = 0;
let automaticFramePendingId = null;
let automaticFrameWatchdog = 0;
let visualChangePending = false;
let nextFrameId = 1;
let bufferedBytes = 0;
let frameEncodeChain = Promise.resolve();
const bufferedFrames = new Map();
const sampleCanvas = document.createElement('canvas');
const textSampleCanvas = document.createElement('canvas');
const sampleTextSources = new WeakMap();
const SAMPLE_WIDTH = 128;
const SAMPLE_HEIGHT = 72;
const MONITOR_INTERVAL_MS = 250;
const MEMORY_REPORT_INTERVAL_MS = 5000;
const MONITOR_SETTLE_MS = 350;
const MONITOR_MAX_SETTLE_MS = 1500;
const AUTOMATIC_FRAME_WATCHDOG_MS = 25000;
const MIN_CHANGED_PIXEL_RATIO = 0.0008;
const MIN_AUTOMATIC_CAPTURE_CHANGED_PIXEL_RATIO = 0.006;
const MIN_AUTOMATIC_CAPTURE_DETAIL_RATIO = 0.006;
const MAX_DOMINANT_COLOR_RATIO = 0.9;
// A near-white page with DevTools can exceed the dominant ratio; a header-only blank frame cannot spread its content.
const MIN_CONTENT_ROW_COVERAGE = 0.35;
// Thin text on a mostly white page averages away at the coarse sample size. A finer sample still shows
// its sharp edges; requiring them across several horizontal bands keeps blank and header-only frames out.
const TEXT_SAMPLE_WIDTH = 640;
const TEXT_SAMPLE_HEIGHT = 360;
const TEXT_EDGE_LUMA_DELTA = 40;
const MIN_TEXT_EDGES_PER_ROW = 4;
const TEXT_BAND_COUNT = 12;
const MIN_TEXT_BAND_COVERAGE = 0.3;
const UNHEALTHY_SAMPLE_LIMIT = 8;
// A small window (often the helper itself or a popup) cannot hold the page plus DevTools.
const MIN_SHARE_WIDTH = 800;
const MIN_SHARE_HEIGHT = 500;
const FRAME_HEAL_ATTEMPTS = 5;
const FRAME_HEAL_WAIT_MS = 250;
const MAX_BUFFERED_FRAMES = 100;
const MAX_BUFFERED_BYTES = 512 * 1024 * 1024;

function reportScreenMemoryStatus() {
  const memory = globalThis.performance?.memory;
  const bytes = (value) => Number.isFinite(value) && value >= 0 ? value : null;
  const deviceMemory = Number(globalThis.navigator?.deviceMemory);
  const status = {
    type: 'SCREEN_MEMORY_STATUS',
    source: 'screen-window',
    jsHeapUsedBytes: bytes(memory?.usedJSHeapSize),
    jsHeapLimitBytes: bytes(memory?.jsHeapSizeLimit),
    deviceMemoryGb: Number.isFinite(deviceMemory) && deviceMemory >= 0 ? deviceMemory : null,
    screenBufferedBytes: bufferedBytes,
    screenBufferedFrames: bufferedFrames.size
  };
  try {
    Promise.resolve(chrome.runtime.sendMessage(status)).catch(() => {});
  } catch {}
}

function setState(text, kind) {
  stateEl.textContent = text;
  stateEl.className = `status ${kind}`;
}

// Set by "Capture this window + DevTools" in the recorded page: the Chrome window holding that tab (and its
// docked DevTools) is what should be shared, so the picker opens on its Window pane.
let shareTarget = null;

function applyShareTarget(target) {
  if (!target || !Number.isSafeInteger(target.tabId)) return;
  shareTarget = {
    tabId: target.tabId,
    windowId: Number.isSafeInteger(target.windowId) ? target.windowId : null,
    title: String(target.title || '').slice(0, 160),
    devToolsOpen: target.devToolsOpen === true
  };
  const titleEl = document.getElementById('title');
  const hintEl = document.getElementById('hint');
  if (titleEl) titleEl.textContent = 'Share the window with your recorded tab';
  if (hintEl) {
    const name = document.createElement('strong');
    name.textContent = `"${shareTarget.title || 'the recorded tab'}"`;
    hintEl.replaceChildren(
      'Click the button, open the ',
      Object.assign(document.createElement('strong'), { textContent: 'Window' }),
      ' pane and pick the Chrome window showing ',
      name,
      shareTarget.devToolsOpen
        ? ' - its docked DevTools is captured with it. If DevTools is undocked, pick Entire Screen instead.'
        : '.'
    );
  }
}

try {
  Promise.resolve(chrome.runtime.sendMessage({ type: 'SCREEN_GET_TARGET', source: 'screen-window' }))
    .then((response) => {
      applyShareTarget(response?.shareTarget);
      if (!stream) startTargetedShare();
    })
    .catch(() => {});
} catch {}

function clearBufferedCaptureState() {
  clearInterval(monitorTimer);
  clearInterval(memoryReportTimer);
  clearTimeout(settleTimer);
  clearTimeout(automaticFrameWatchdog);
  monitorTimer = 0;
  memoryReportTimer = 0;
  settleTimer = 0;
  previousSample = null;
  lastAutomaticCaptureSample = null;
  visualChangeStartedAt = 0;
  automaticFramePendingId = null;
  automaticFrameWatchdog = 0;
  visualChangePending = false;
  missedSampleCount = 0;
  unhealthySampleCount = 0;
  unhealthyScreenNotified = false;
  sharedWidth = 0;
  sharedHeight = 0;
  lastSampleHealth = null;
  lastSampleAt = 0;
  bufferedFrames.clear();
  bufferedBytes = 0;
  reportScreenMemoryStatus();
}

// A held Web Lock marks this page as in use, so the browser does not discard or freeze the helper
// (and with it the shared stream) while it is minimized in the background.
let shareLockRelease = null;

function holdShareLock() {
  if (shareLockRelease || !navigator.locks?.request) return;
  const held = new Promise((resolve) => {
    shareLockRelease = resolve;
  });
  navigator.locks.request('jshotz-screen-share', () => held).catch(() => {});
}

function releaseShareLock() {
  shareLockRelease?.();
  shareLockRelease = null;
}

function handleShareEnded(sharedStream) {
  if (stream !== sharedStream) return;
  const diagnostics = screenDiagnostics('track-ended');
  stopStream();
  notifyScreenLoss(diagnostics);
  setState('Sharing stopped. Screen evidence is paused until a healthy screen is selected again.', 'error');
  shareButton.disabled = false;
  shareButton.textContent = 'Share again';
}

// Keeps the stream attached and playing, and catches a track that ended without its event firing.
function watchShareHandle() {
  const track = activeVideoTrack();
  if (!stream || !track) return;
  if (track.readyState === 'ended') {
    handleShareEnded(stream);
    return;
  }
  if (video.srcObject !== stream) video.srcObject = stream;
  if (video.paused) video.play().catch(() => {});
}

function stopStream() {
  releaseShareLock();
  clearBufferedCaptureState();
  if (stream) {
    stream.getTracks().forEach((track) => track.stop());
    stream = null;
  }
  video.srcObject = null;
  displaySurface = 'unknown';
  shareId = null;
}

function waitForFreshVideoFrame() {
  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      resolve();
    };
    const timeout = setTimeout(finish, FRAME_HEAL_WAIT_MS);
    if (typeof video.requestVideoFrameCallback === 'function') {
      video.requestVideoFrameCallback(() => {
        clearTimeout(timeout);
        finish();
      });
    }
  });
}

function drawCaptureCanvas() {
  if (!stream || !hasStableMonitorDimensions()) return null;
  const captureCanvas = document.createElement('canvas');
  captureCanvas.width = video.videoWidth;
  captureCanvas.height = video.videoHeight;
  captureCanvas.getContext('2d', { alpha: false }).drawImage(video, 0, 0);
  if (!isUsableScreenSample(sampleSource(captureCanvas, captureCanvas.width, captureCanvas.height))) {
    return null;
  }
  return captureCanvas;
}

async function captureHealthyCanvas() {
  for (let attempt = 0; attempt < FRAME_HEAL_ATTEMPTS; attempt += 1) {
    const captureCanvas = drawCaptureCanvas();
    if (captureCanvas) return captureCanvas;
    if (attempt < FRAME_HEAL_ATTEMPTS - 1) await waitForFreshVideoFrame();
  }
  return null;
}

async function frameDataUrl(type = 'image/png', quality) {
  return queueFrameEncode(async () => {
    const captureCanvas = await captureHealthyCanvas();
    if (!captureCanvas) return null;
    try {
      return captureCanvas.toDataURL(type, quality);
    } finally {
      captureCanvas.width = 0;
      captureCanvas.height = 0;
    }
  });
}

async function frameBlob(type = 'image/jpeg', quality = 0.82) {
  return queueFrameEncode(async () => {
    const captureCanvas = await captureHealthyCanvas();
    if (!captureCanvas) return null;
    try {
      return await new Promise((resolve) => captureCanvas.toBlob(resolve, type, quality));
    } finally {
      captureCanvas.width = 0;
      captureCanvas.height = 0;
    }
  });
}

function queueFrameEncode(task) {
  const result = frameEncodeChain.catch(() => {}).then(task);
  frameEncodeChain = result.then(() => {}, () => {});
  return result;
}

function blobDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('Could not read buffered screen frame.'));
    reader.readAsDataURL(blob);
  });
}

async function bufferFrame() {
  const blob = await frameBlob();
  if (!blob) {
    return { error: stream ? 'The shared screen frame is blank or unavailable.' : 'No active screen stream.' };
  }
  if (bufferedFrames.size >= MAX_BUFFERED_FRAMES || bufferedBytes + blob.size > MAX_BUFFERED_BYTES) {
    reportScreenMemoryStatus();
    return { error: 'The screen capture buffer is full. Wait for pending screenshots to finish.' };
  }
  const frameId = `screen-${Date.now()}-${nextFrameId++}`;
  bufferedFrames.set(frameId, blob);
  bufferedBytes += blob.size;
  reportScreenMemoryStatus();
  return { frameId };
}

function suppressVisualMonitor(durationMs = 1000) {
  suppressMonitorUntil = Math.max(suppressMonitorUntil, Date.now() + durationMs);
  clearTimeout(settleTimer);
  settleTimer = 0;
  visualChangeStartedAt = 0;
}

async function takeBufferedFrame(frameId) {
  const blob = bufferedFrames.get(frameId);
  if (!blob) return { error: 'Buffered screen frame expired.' };
  bufferedFrames.delete(frameId);
  bufferedBytes -= blob.size;
  reportScreenMemoryStatus();
  return { dataUrl: await blobDataUrl(blob) };
}

// Captures that are cancelled, skipped or fail never take their frame; free it so the buffer only
// holds frames that are still waiting in the capture queue.
function discardBufferedFrame(frameId) {
  const blob = bufferedFrames.get(frameId);
  if (!blob) return false;
  bufferedFrames.delete(frameId);
  bufferedBytes = Math.max(0, bufferedBytes - blob.size);
  reportScreenMemoryStatus();
  return true;
}

function sampleSource(source, width, height) {
  try {
    sampleCanvas.width = SAMPLE_WIDTH;
    sampleCanvas.height = SAMPLE_HEIGHT;
    const context = sampleCanvas.getContext('2d', { alpha: false, willReadFrequently: true });
    const sourceTop = Math.round(height * 0.1);
    const sourceHeight = Math.max(1, Math.round(height * 0.84));
    context.drawImage(source, 0, sourceTop, width, sourceHeight, 0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT);
    const sample = context.getImageData(0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT).data;
    sampleTextSources.set(sample, { source, width, height });
    return sample;
  } catch {
    return null;
  }
}

// Fraction of horizontal bands holding text-like edges, measured from the same region as the coarse
// sample. Only runs when the coarse check rejects a frame, so the monitor stays cheap on busy screens.
function textBandCoverage(sample) {
  const origin = sample && sampleTextSources.get(sample);
  if (!origin) return 0;
  try {
    textSampleCanvas.width = TEXT_SAMPLE_WIDTH;
    textSampleCanvas.height = TEXT_SAMPLE_HEIGHT;
    const context = textSampleCanvas.getContext('2d', { alpha: false, willReadFrequently: true });
    const sourceTop = Math.round(origin.height * 0.1);
    const sourceHeight = Math.max(1, Math.round(origin.height * 0.84));
    context.drawImage(
      origin.source, 0, sourceTop, origin.width, sourceHeight, 0, 0, TEXT_SAMPLE_WIDTH, TEXT_SAMPLE_HEIGHT
    );
    const data = context.getImageData(0, 0, TEXT_SAMPLE_WIDTH, TEXT_SAMPLE_HEIGHT).data;
    if (data?.length !== TEXT_SAMPLE_WIDTH * TEXT_SAMPLE_HEIGHT * 4) return 0;
    const bandsWithText = new Set();
    const rowsPerBand = TEXT_SAMPLE_HEIGHT / TEXT_BAND_COUNT;
    for (let row = 0; row < TEXT_SAMPLE_HEIGHT; row += 1) {
      const band = Math.floor(row / rowsPerBand);
      if (bandsWithText.has(band)) continue;
      let edges = 0;
      let previousLuma = -1;
      for (let column = 0; column < TEXT_SAMPLE_WIDTH; column += 1) {
        const index = (row * TEXT_SAMPLE_WIDTH + column) * 4;
        const luma = (data[index] * 299 + data[index + 1] * 587 + data[index + 2] * 114) / 1000;
        if (previousLuma >= 0 && Math.abs(luma - previousLuma) >= TEXT_EDGE_LUMA_DELTA) edges += 1;
        previousLuma = luma;
      }
      if (edges >= MIN_TEXT_EDGES_PER_ROW) bandsWithText.add(band);
    }
    return bandsWithText.size / TEXT_BAND_COUNT;
  } catch {
    return 0;
  }
}

function sampleFrame() {
  if (!stream || !video.videoWidth) return null;
  return sampleSource(video, video.videoWidth, video.videoHeight);
}

function activeVideoTrack() {
  return stream?.getVideoTracks?.()[0] || null;
}

function boundedTrackSettings(track) {
  try {
    const settings = track?.getSettings?.() || {};
    return {
      displaySurface: String(settings.displaySurface || displaySurface || 'unknown'),
      width: Number(settings.width) || null,
      height: Number(settings.height) || null,
      frameRate: Number(settings.frameRate) || null,
      cursor: String(settings.cursor || '') || null
    };
  } catch {
    return null;
  }
}

function screenSampleHealth(sample, reference = null) {
  const detailRatio = detailedPixelRatio(sample);
  const dominantRatio = dominantColorRatio(sample);
  const contentRowCoverage = dominantRatio < MAX_DOMINANT_COLOR_RATIO ? 1 : nonDominantRowCoverage(sample);
  const coarseUsable = Boolean(
    sample?.length &&
    detailRatio >= MIN_AUTOMATIC_CAPTURE_DETAIL_RATIO &&
    (dominantRatio < MAX_DOMINANT_COLOR_RATIO || contentRowCoverage >= MIN_CONTENT_ROW_COVERAGE)
  );
  const textCoverage = coarseUsable || !sample?.length ? null : textBandCoverage(sample);
  return {
    usable: coarseUsable || (textCoverage ?? 0) >= MIN_TEXT_BAND_COVERAGE,
    detailRatio,
    dominantColorRatio: dominantRatio,
    contentRowCoverage,
    textBandCoverage: textCoverage,
    changedPixelRatio: reference ? changedPixelRatio(reference, sample) : null
  };
}

function assessScreenSample(sample, reference = null) {
  const health = screenSampleHealth(sample, reference);
  lastSampleHealth = health;
  lastSampleAt = Date.now();
  return health;
}

function screenDiagnostics(reason, extra = {}) {
  const track = activeVideoTrack();
  return {
    reason,
    at: new Date().toISOString(),
    shareId,
    displaySurface,
    video: {
      width: Number(video.videoWidth) || 0,
      height: Number(video.videoHeight) || 0,
      sharedWidth,
      sharedHeight,
      stableDimensions: hasStableMonitorDimensions()
    },
    track: {
      readyState: String(track?.readyState || 'unknown'),
      enabled: track?.enabled !== false,
      muted: Boolean(track?.muted),
      settings: boundedTrackSettings(track)
    },
    sample: {
      ...lastSampleHealth,
      sampledAt: lastSampleAt ? new Date(lastSampleAt).toISOString() : null
    },
    monitor: {
      captureActive,
      missedSampleCount,
      unhealthySampleCount,
      unhealthyScreenNotified
    },
    buffer: {
      frames: bufferedFrames.size,
      bytes: bufferedBytes
    },
    ...extra
  };
}

function healthyCurrentScreen() {
  const track = activeVideoTrack();
  if (!stream || !track || track.readyState === 'ended' || track.enabled === false || track.muted) {
    return { healthy: false, diagnostics: screenDiagnostics('track-unavailable') };
  }
  if (!hasStableMonitorDimensions()) {
    return { healthy: false, diagnostics: screenDiagnostics('dimensions-unstable') };
  }
  const health = assessScreenSample(sampleFrame(), previousSample);
  return {
    healthy: health.usable && !unhealthyScreenNotified,
    diagnostics: screenDiagnostics(health.usable ? 'healthy' : 'sample-unusable')
  };
}

function currentShareHealth() {
  const track = activeVideoTrack();
  if (!stream || !track || track.readyState === 'ended' || track.enabled === false || track.muted) {
    return { healthy: false, diagnostics: screenDiagnostics('track-unavailable') };
  }
  if (!hasStableMonitorDimensions()) {
    return { healthy: false, diagnostics: screenDiagnostics('dimensions-unstable') };
  }
  // The visual monitor already requires several bad samples before it declares a source unhealthy.
  // A ping is only a liveness check; re-sampling here would turn one transient compositor frame
  // into an unnecessary recovery prompt while the monitor is still validating it.
  return {
    healthy: !unhealthyScreenNotified,
    diagnostics: screenDiagnostics(unhealthyScreenNotified ? 'screen-unhealthy' : 'healthy')
  };
}

function notifyScreenLoss(diagnostics = screenDiagnostics('stream-ended')) {
  if (screenLossNotified) return;
  screenLossNotified = true;
  chrome.runtime.sendMessage({
    type: 'SCREEN_ENDED',
    source: 'screen-window',
    shareId: diagnostics?.shareId || shareId,
    diagnostics
  }).catch(() => {});
}

function changedPixelRatio(previous, current) {
  if (!previous || !current || previous.length !== current.length) return 1;
  let changed = 0;
  const pixels = current.length / 4;
  for (let index = 0; index < current.length; index += 4) {
    const difference =
      Math.abs(current[index] - previous[index]) +
      Math.abs(current[index + 1] - previous[index + 1]) +
      Math.abs(current[index + 2] - previous[index + 2]);
    if (difference >= 48) changed += 1;
  }
  return changed / pixels;
}

function detailedPixelRatio(sample) {
  if (!sample?.length) return 0;
  const cornerIndexes = [0, SAMPLE_WIDTH - 1, (SAMPLE_HEIGHT - 1) * SAMPLE_WIDTH, SAMPLE_WIDTH * SAMPLE_HEIGHT - 1];
  const background = [0, 1, 2].map((channel) =>
    Math.round(cornerIndexes.reduce((sum, pixel) => sum + sample[pixel * 4 + channel], 0) / cornerIndexes.length)
  );
  let detailed = 0;
  for (let index = 0; index < sample.length; index += 4) {
    if (
      Math.abs(sample[index] - background[0]) > 18 ||
      Math.abs(sample[index + 1] - background[1]) > 18 ||
      Math.abs(sample[index + 2] - background[2]) > 18
    ) detailed += 1;
  }
  return detailed / (sample.length / 4);
}

function dominantColorRatio(sample) {
  if (!sample?.length) return 1;
  const buckets = new Map();
  let dominant = 0;
  for (let index = 0; index < sample.length; index += 4) {
    const key = `${sample[index] >> 4}:${sample[index + 1] >> 4}:${sample[index + 2] >> 4}`;
    const count = (buckets.get(key) || 0) + 1;
    buckets.set(key, count);
    dominant = Math.max(dominant, count);
  }
  return dominant / (sample.length / 4);
}

function nonDominantRowCoverage(sample) {
  if (!sample?.length) return 0;
  const keyAt = (index) => (sample[index] >> 4) * 256 + (sample[index + 1] >> 4) * 16 + (sample[index + 2] >> 4);
  const buckets = new Map();
  let dominantKey = -1;
  let dominantCount = 0;
  for (let index = 0; index < sample.length; index += 4) {
    const key = keyAt(index);
    const count = (buckets.get(key) || 0) + 1;
    buckets.set(key, count);
    if (count > dominantCount) {
      dominantCount = count;
      dominantKey = key;
    }
  }
  let rowsWithContent = 0;
  for (let row = 0; row < SAMPLE_HEIGHT; row += 1) {
    let different = 0;
    for (let column = 0; column < SAMPLE_WIDTH; column += 1) {
      if (keyAt((row * SAMPLE_WIDTH + column) * 4) !== dominantKey) different += 1;
    }
    if (different >= 2) rowsWithContent += 1;
  }
  return rowsWithContent / SAMPLE_HEIGHT;
}

function isUsableScreenSample(sample) {
  return assessScreenSample(sample).usable;
}

function hasStableMonitorDimensions() {
  return Boolean(
    video.videoWidth &&
    video.videoHeight &&
    sharedWidth &&
    sharedHeight &&
    Math.abs(video.videoWidth - sharedWidth) <= 2 &&
    Math.abs(video.videoHeight - sharedHeight) <= 2
  );
}

function notifyUnhealthyScreen(
  message = 'The shared screen is blank or incomplete. Select Entire Screen again.',
  reason = 'screen-unhealthy'
) {
  if (unhealthyScreenNotified) return;
  unhealthyScreenNotified = true;
  clearTimeout(settleTimer);
  settleTimer = 0;
  setState(message, 'error');
  shareButton.textContent = 'Share again';
  chrome.runtime.sendMessage({
    type: 'SCREEN_UNHEALTHY',
    source: 'screen-window',
    shareId,
    diagnostics: screenDiagnostics(reason)
  }).catch(() => {});
}

async function notifySettledVisualChange() {
  settleTimer = 0;
  visualChangeStartedAt = 0;
  if (automaticFramePendingId) {
    visualChangePending = true;
    return;
  }
  const settledSample = sampleFrame();
  if (!settledSample) return;
  if (!isUsableScreenSample(settledSample)) return;
  if (
    lastAutomaticCaptureSample &&
    changedPixelRatio(lastAutomaticCaptureSample, settledSample) <
      MIN_AUTOMATIC_CAPTURE_CHANGED_PIXEL_RATIO
  ) return;
  const buffered = await bufferFrame();
  if (!buffered.frameId) return;
  automaticFramePendingId = buffered.frameId;
  automaticFrameWatchdog = setTimeout(
    () => releaseAutomaticFrame(buffered.frameId),
    AUTOMATIC_FRAME_WATCHDOG_MS
  );
  const response = await chrome.runtime.sendMessage({
    type: 'SCREEN_FRAME_BUFFERED',
    source: 'screen-window',
    shareId,
    frameId: buffered.frameId,
    actionAt: lastVisualChangeAt,
    label: 'DevTools panel updated'
  }).catch(() => null);
  if (response?.accepted) {
    lastAutomaticCaptureSample = settledSample;
  } else {
    releaseAutomaticFrame(buffered.frameId);
  }
}

function releaseAutomaticFrame(frameId) {
  if (frameId !== automaticFramePendingId) return;
  clearTimeout(automaticFrameWatchdog);
  automaticFramePendingId = null;
  automaticFrameWatchdog = 0;
  if (!visualChangePending) return;
  visualChangePending = false;
  lastVisualChangeAt = Date.now();
  visualChangeStartedAt = lastVisualChangeAt;
  clearTimeout(settleTimer);
  settleTimer = setTimeout(notifySettledVisualChange, MONITOR_SETTLE_MS);
}

function monitorVisualChanges() {
  if (!captureActive) return;
  if (!hasStableMonitorDimensions()) {
    notifyUnhealthyScreen(
      'The shared source changed size and cannot include DevTools reliably. Select Entire Screen again.',
      'dimensions-changed'
    );
    return;
  }
  const current = sampleFrame();
  if (!current) {
    missedSampleCount += 1;
    if (missedSampleCount >= 8) notifyScreenLoss(screenDiagnostics('sample-missing'));
    return;
  }
  missedSampleCount = 0;
  const health = assessScreenSample(current, previousSample);
  if (!health.usable) {
    unhealthySampleCount += 1;
    if (unhealthySampleCount >= UNHEALTHY_SAMPLE_LIMIT) {
      notifyUnhealthyScreen(undefined, 'unhealthy-sample-limit');
    }
    return;
  }
  unhealthySampleCount = 0;
  unhealthyScreenNotified = false;
  const changed = health.changedPixelRatio ?? changedPixelRatio(previousSample, current);
  previousSample = current;
  if (Date.now() < suppressMonitorUntil) return;
  if (changed < MIN_CHANGED_PIXEL_RATIO) return;
  lastVisualChangeAt = Date.now();
  if (automaticFramePendingId) {
    visualChangePending = true;
    return;
  }
  if (!visualChangeStartedAt) visualChangeStartedAt = lastVisualChangeAt;
  const remainingBurstMs = Math.max(
    0,
    MONITOR_MAX_SETTLE_MS - (lastVisualChangeAt - visualChangeStartedAt)
  );
  clearTimeout(settleTimer);
  settleTimer = setTimeout(
    notifySettledVisualChange,
    Math.min(MONITOR_SETTLE_MS, remainingBurstMs)
  );
}

function startVisualMonitor() {
  clearInterval(monitorTimer);
  screenLossNotified = false;
  missedSampleCount = 0;
  previousSample = sampleFrame();
  lastAutomaticCaptureSample = previousSample;
  monitorTimer = setInterval(monitorVisualChanges, MONITOR_INTERVAL_MS);
}

function startMemoryMonitor() {
  clearInterval(memoryReportTimer);
  reportScreenMemoryStatus();
  memoryReportTimer = setInterval(() => {
    reportScreenMemoryStatus();
    watchShareHandle();
  }, MEMORY_REPORT_INTERVAL_MS);
}

function createShareId() {
  shareGeneration += 1;
  return `screen-${Date.now().toString(36)}-${shareGeneration.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

async function waitForHealthyInitialFrame() {
  for (let attempt = 0; attempt < FRAME_HEAL_ATTEMPTS; attempt += 1) {
    const health = healthyCurrentScreen();
    if (health.healthy) return health;
    if (attempt < FRAME_HEAL_ATTEMPTS - 1) await waitForFreshVideoFrame();
  }
  return { healthy: false, diagnostics: screenDiagnostics('initial-frame-unhealthy') };
}

// getDisplayMedia requires transient user activation, which only a real click provides.
function acquireDisplayStream() {
  // Hints only: Chromium preselects the Entire Screen pane (or the Window pane when a recorded tab's
  // window was chosen) and hides the helper's own tab, but cannot remove the Chrome Tab pane, so a
  // tab pick is still rejected below and reported.
  return navigator.mediaDevices.getDisplayMedia({
    audio: false,
    video: { cursor: 'never', displaySurface: shareTarget ? 'window' : 'monitor', frameRate: { ideal: 6, max: 8 } },
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'exclude',
    monitorTypeSurfaces: 'include',
    preferCurrentTab: false
  });
}

function desktopPickerAvailable() {
  return typeof chrome.desktopCapture?.chooseDesktopMedia === 'function';
}

// Chrome/Edge desktopCapture picker: unlike getDisplayMedia it needs no click inside this helper, so
// "Capture this window + DevTools" goes straight to the browser's picker on its Window pane. Browsers
// never allow a window to be shared without that one confirmation.
function acquireDesktopStream() {
  return new Promise((resolve, reject) => {
    chrome.desktopCapture.chooseDesktopMedia(['window', 'screen'], (streamId) => {
      if (!streamId) {
        const error = new Error(chrome.runtime.lastError?.message || 'Screen sharing was cancelled.');
        error.name = 'NotAllowedError';
        reject(error);
        return;
      }
      navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: streamId, maxFrameRate: 8 } }
      }).then(resolve, reject);
    });
  });
}

// A desktopCapture stream may not report its surface; a frame as large as the display is a screen.
function inferDesktopSurface(track) {
  const { width = 0, height = 0 } = track?.getSettings?.() || {};
  const ratio = window.devicePixelRatio || 1;
  const screenWidth = Math.round(screen.width * ratio);
  const screenHeight = Math.round(screen.height * ratio);
  return width >= screenWidth - 2 && height >= screenHeight - 2 ? 'monitor' : 'window';
}

let autoPickerRequested = false;

// Opens the picker once per target request; after a cancel the helper's own button takes over.
function startTargetedShare() {
  if (!shareTarget || !desktopPickerAvailable() || autoPickerRequested || shareButton.disabled) return false;
  autoPickerRequested = true;
  void startShare(acquireDesktopStream, true);
  return true;
}

shareButton.addEventListener('click', () => startShare(acquireDisplayStream, false));

async function startShare(acquire, desktopPicker) {
  shareButton.disabled = true;
  setState('Opening the share picker\u2026', 'idle');
  let nextStream = null;
  let previousStream = null;
  let previousShare = null;
  let shareErrorDiagnostics = null;

  previousStream = stream;
  previousShare = {
    displaySurface,
    shareId,
    sharedWidth,
    sharedHeight
  };

  try {
    nextStream = await acquire();

    const selectedTrack = nextStream.getVideoTracks()[0];
    const selectedDisplaySurface = selectedTrack?.getSettings?.().displaySurface ||
      (desktopPicker ? inferDesktopSurface(selectedTrack) : undefined);
    if (selectedDisplaySurface && selectedDisplaySurface !== 'monitor' && selectedDisplaySurface !== 'window') {
      throw new Error(
        selectedDisplaySurface === 'browser'
          ? 'A Chrome tab cannot show DevTools. Choose the "Entire screen" pane (or the Chrome window when DevTools is docked).'
          : 'Select Entire Screen, or select the Chrome window when DevTools is docked.'
      );
    }

    video.srcObject = nextStream;
    await video.play();
    for (let attempt = 0; attempt < 50 && !video.videoWidth; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!video.videoWidth) throw new Error('The shared surface produced no video frames.');
    if (video.videoWidth < MIN_SHARE_WIDTH || video.videoHeight < MIN_SHARE_HEIGHT) {
      throw new Error(
        `The selected source is only ${video.videoWidth}\u00d7${video.videoHeight}, too small to show the application. ` +
        'Choose Entire Screen (or the Chrome window when DevTools is docked).'
      );
    }

    clearBufferedCaptureState();
    stream = nextStream;
    nextStream = null;
    displaySurface = selectedDisplaySurface || 'unknown';
    shareId = createShareId();
    sharedWidth = video.videoWidth;
    sharedHeight = video.videoHeight;
    const initialHealth = await waitForHealthyInitialFrame();
    if (!initialHealth.healthy) {
      shareErrorDiagnostics = initialHealth.diagnostics;
      throw new Error('The selected screen is blank or incomplete. Select Entire Screen again.');
    }

    previousStream?.getTracks().forEach((track) => track.stop());
    const sharedStream = stream;
    stream.getVideoTracks()[0].addEventListener('ended', () => handleShareEnded(sharedStream));
    holdShareLock();

    setState(`Sharing ${video.videoWidth}\u00d7${video.videoHeight}. The helper will minimize while the screen is healthy.`, 'recording');
    shareButton.textContent = 'Change what is shared';
    shareButton.disabled = false;
    chrome.runtime.sendMessage({
      type: 'SCREEN_READY',
      source: 'screen-window',
      healthy: true,
      shareId,
      displaySurface,
      diagnostics: initialHealth.diagnostics
    }).catch(() => {});
    startVisualMonitor();
    startMemoryMonitor();
  } catch (error) {
    nextStream?.getTracks().forEach((track) => track.stop());
    const failedNewStream = stream && stream !== previousStream ? stream : null;
    failedNewStream?.getTracks().forEach((track) => track.stop());
    const rejectionMessage = String(error?.message || 'Screen sharing was cancelled.');
    const reportRejected = (diagnostics, rejectedShareId) => {
      chrome.runtime.sendMessage({
        type: 'SCREEN_UNHEALTHY',
        source: 'screen-window',
        shareId: rejectedShareId,
        error: rejectionMessage,
        diagnostics
      }).catch(() => {});
    };
    if (previousStream) {
      stream = previousStream;
      displaySurface = previousShare?.displaySurface || 'unknown';
      shareId = previousShare?.shareId || null;
      sharedWidth = previousShare?.sharedWidth || 0;
      sharedHeight = previousShare?.sharedHeight || 0;
      video.srcObject = stream;
      await video.play().catch(() => {});
      // The earlier share is kept either way, but the extension is told its real health; otherwise
      // a reshare request stays "awaiting-share" and silently drops every action.
      const previousHealth = shareId
        ? await waitForHealthyInitialFrame()
        : { healthy: false, diagnostics: screenDiagnostics('share-request-failed', { error: rejectionMessage }) };
      startVisualMonitor();
      startMemoryMonitor();
      if (previousHealth.healthy) {
        setState(
          `${rejectionMessage} The previous share (${video.videoWidth}\u00d7${video.videoHeight}) is still recording.`,
          'recording'
        );
        chrome.runtime.sendMessage({
          type: 'SCREEN_READY',
          source: 'screen-window',
          healthy: true,
          shareId,
          displaySurface,
          diagnostics: previousHealth.diagnostics
        }).catch(() => {});
      } else {
        setState(`${rejectionMessage} \u2014 press the button to try again. Screen evidence will remain paused.`, 'error');
        reportRejected({ ...previousHealth.diagnostics, error: rejectionMessage }, shareId);
      }
    } else {
      const diagnostics = shareErrorDiagnostics || screenDiagnostics('share-request-failed', {
        error: rejectionMessage
      });
      const rejectedShareId = diagnostics?.shareId || shareId;
      stopStream();
      setState(`${rejectionMessage} \u2014 press the button to try again. Screen evidence will remain paused.`, 'error');
      reportRejected(diagnostics, rejectedShareId);
    }
    shareButton.disabled = false;
  }
}

async function captureFrame() {
  const dataUrl = await frameDataUrl();
  return dataUrl ? { dataUrl } : { error: 'The shared screen frame is blank or unavailable.' };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== 'screen') return false;

  switch (message.type) {
    case 'SCREEN_PING': {
      const health = currentShareHealth();
      sendResponse({
        ok: Boolean(stream),
        // The handle itself is alive even when a frame is momentarily blank or the size is settling.
        trackLive: activeVideoTrack()?.readyState === 'live',
        healthy: health.healthy,
        shareId,
        diagnostics: health.diagnostics
      });
      break;
    }
    case 'SCREEN_CAPTURE':
      captureFrame().then(
        (result) => sendResponse({
          ...result,
          diagnostics: screenDiagnostics(result.error ? 'capture-frame-unavailable' : 'capture-frame')
        }),
        (error) => sendResponse({ error: error.message, diagnostics: screenDiagnostics('capture-frame-error') })
      );
      break;
    case 'SCREEN_BUFFER_CAPTURE':
      suppressVisualMonitor();
      bufferFrame().then(
        (result) => sendResponse({
          ...result,
          diagnostics: result.error ? screenDiagnostics('buffer-frame-unavailable') : undefined
        }),
        (error) => sendResponse({ error: error.message, diagnostics: screenDiagnostics('buffer-frame-error') })
      );
      break;
    case 'SCREEN_BUFFER_CAPTURE_DELAYED': {
      const delayMs = Math.max(0, Math.min(1000, Number(message.delayMs) || 0));
      suppressVisualMonitor(delayMs + 1000);
      new Promise((resolve) => setTimeout(resolve, delayMs))
        .then(bufferFrame)
        .then(
          (result) => sendResponse({
            ...result,
            diagnostics: result.error ? screenDiagnostics('buffer-frame-delayed-unavailable') : undefined
          }),
          (error) => sendResponse({ error: error.message, diagnostics: screenDiagnostics('buffer-frame-delayed-error') })
        );
      break;
    }
    case 'SCREEN_TAKE_BUFFERED':
      takeBufferedFrame(message.frameId).then(
        sendResponse,
        (error) => sendResponse({ error: error.message })
      );
      break;
    case 'SCREEN_FRAME_PROCESSED':
      discardBufferedFrame(message.frameId);
      releaseAutomaticFrame(message.frameId);
      sendResponse({ ok: true });
      break;
    case 'SCREEN_DISCARD_BUFFERED':
      sendResponse({ ok: true, discarded: discardBufferedFrame(message.frameId) });
      break;
    case 'SCREEN_SUPPRESS_MONITOR':
      suppressVisualMonitor(message.durationMs);
      sendResponse({ ok: true });
      break;
    case 'SCREEN_SET_ACTIVE':
      captureActive = Boolean(message.active);
      if (captureActive) {
        startVisualMonitor();
      } else {
        clearInterval(monitorTimer);
        clearTimeout(settleTimer);
        monitorTimer = 0;
        settleTimer = 0;
        visualChangeStartedAt = 0;
      }
      sendResponse({ ok: true, active: captureActive });
      break;
    case 'SCREEN_SHOW_STATUS':
      setState(String(message.text || '').slice(0, 300), message.kind === 'error' ? 'error' : 'idle');
      if (message.kind === 'error') shareButton.textContent = 'Share again';
      sendResponse({ ok: true });
      break;
    case 'SCREEN_SET_TARGET': {
      const previousTabId = shareTarget?.tabId;
      applyShareTarget(message.shareTarget);
      // A new "Capture this window + DevTools" click asks again, even after an earlier cancel.
      if (message.shareTarget && (message.pick === true || shareTarget?.tabId !== previousTabId)) autoPickerRequested = false;
      const pickerOpened = message.pick === true || !stream ? startTargetedShare() : false;
      sendResponse({ ok: true, target: shareTarget, pickerOpened });
      break;
    }
    case 'SCREEN_STOP':
      stopStream();
      sendResponse({ ok: true });
      break;
    default:
      sendResponse({ error: `Unknown screen message: ${message.type}` });
  }
  return true;
});

window.addEventListener('pagehide', stopStream);
