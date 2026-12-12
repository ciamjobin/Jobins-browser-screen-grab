import {
  actionSequenceRecords,
  getSavedCaptureFolder,
  imageFileToDataUrl,
  removeCaptureFolderFiles,
  removeCaptureFolderManifestEntries,
  scanCaptureFolder,
  writeCaptureFolderManifest,
  writeCaptureFolderFile
} from './capture-folder.js';
import { LATE_IMAGE_MS, orderCaptureFlow, verifyStepLedger } from './capture-order.js';
import { handlers as localImageWorkerHandlers } from './image-worker.js';
import { outputBlob, outputHandlers, outputPages } from './output-build.js';
import { cleanFrameAvailable } from './page-fields.js';
import { getMemoryStatus, readRuntimeMemory } from './memory-monitor.js';
import {
  isDuplicateApiRow, isMobileApiNoise, isMobileMode, isMobileToastBox, mobileActionHeading, mobileCaptureSettings,
  mobileCaptureStep, mobileChangedBox, mobileDocumentName, mobilePageProbe, mobileScreenChanged, mobileSignature,
  mobileTapTarget, mobileSignatureSize, mobileFieldValue, mobileTypingRuns, MOBILE_POLL_MS, MOBILE_STATUS_BAR_FRACTION
} from './mobile-mode.js';
import {
  appendLogLine,
  appendSessionLogLine,
  beginSessionLog,
  clearFrames,
  clearLog,
  deleteFrames,
  getFrame,
  getFrameIndex,
  putFrame,
  readLog,
  listSessionLogs,
  readSessionLog
} from './evidence-store.js';

const STATE_KEY = 'flowRecorderState';
const PDF_EXCLUSIONS_KEY = 'flowRecorderPdfExcludedSequences';
const SESSION_CONTROL_KEY = 'flowRecorderSessionControl';
const SESSION_TRACKING_KEY = 'flowRecorderSessionTracking';
const SESSION_FOLDERS_KEY = 'jshotzSessionFolders';
// Where the current recording writes, saved when it starts so a crash can continue in that folder.
const RECOVERY_ANCHOR_KEY = 'jshotzRecoveryAnchor';
const DIAGNOSTIC_ERROR_KEY = 'jshotzDiagnosticLogError';
const DIAGNOSTIC_CHECKPOINT_KEY = 'jshotzDiagnosticCheckpoint';
const workerStartedAt = new Date().toISOString();
let diagnosticCheckpointChain = Promise.resolve();
let previousCheckpointLog = null;
const diagnosticOperations = new Map();
const diagnosticDownloads = new Map();
const ownDiagnosticDownloadIds = new Set();
let diagnosticDownloadSequence = 0;
const OFFSCREEN_PATH = 'offscreen.html';

// captureVisibleTab is rate limited; serialize captures and pace them.
let captureChain = Promise.resolve();
let pendingCaptureCount = 0;
// Bumped when a recording starts or resumes: queued work from an earlier session is detached so it
// cannot hold up, be counted against, or report errors into the new session.
let capturePipelineEpoch = 0;
// Start, resume and stop run one at a time; a repeated click joins the operation already running.
let lifecycleChain = Promise.resolve();
let lifecycleInFlight = null;
let screenMemorySnapshot = null;
let viewportBufferChain = Promise.resolve();
let pendingViewportBufferCount = 0;
let pendingTransitionBufferCount = 0;
let captureDrainInProgress = false;
let interimOutputChain = Promise.resolve();
let interimOutputRunning = false;
let queuedInterimOutputRequest = null;
let captureRequestSequence = 0;
let lastRawCaptureHash = '';
let lastManifestCheckpointAt = 0;
let lastDownloadsManifestAt = 0;
let lastTabTitles = new Map();
const pendingNavigationTabIds = new Set();
const captureCancellationSignals = new Map();
let sessionRecoveryPending = false;
let sessionRecoveryChain = Promise.resolve();
let browserRestartInterruptionChain = Promise.resolve();
let recoveredSessionId = null;
let outputRequestSequence = 0;
const pendingNewTabLinkTargets = new Map();
const recentNewTabLinkTargets = new Map();
const recentUnlinkedNewTabs = [];
const pendingUserActionCaptures = new Set();

// Held in memory rather than storage: concurrent API events would race a read-modify-write.
let apiQueue = [];
let apiHeaderRecords = [];

const API_HEADER_TTL_MS = 120000;
const DEVTOOLS_POPUP_CLOSE_GRACE_MS = 75;
const STOP_CAPTURE_DRAIN_MS = 1500;
const INTERIM_OUTPUT_CAPTURE_INTERVAL = 5;
const INTERIM_OUTPUT_FILENAME = 'JShotz-interim.pdf';
const EMPTY_CAPTURE_FOLDER_NOTICE =
  'No previous screenshots found in selected folder, JShotz is still capturing the current flows to the selected folder.';
const NO_READABLE_CAPTURE_FOLDER_NOTICE =
  'No readable screenshots found in selected folder. JShotz is still capturing the current flow in that folder.';

function skippedUnreadableCaptureNotice(count) {
  return `Skipped ${count} unreadable image file${count === 1 ? '' : 's'} while resuming the selected folder.`;
}

// Manifests keep a rolling log; the separate diagnostic archive retains every line for 20 sessions.
// Both use incremental persistent records so service-worker eviction does not lose the timeline.
let logChain = Promise.resolve();
let diagnosticSessionId = null;
let diagnosticLogWarning = null;

// A redirect loop can grow a URL without bound; long tokens would push the history that explains
// the problem out of the capped log.
function compactLogText(text) {
  return String(text)
    .replace(/([?&][^\s=&#]+)=([^&\s"']*)/g, '$1=[redacted]')
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/-]+=*/gi, '$1 [redacted]')
    .replace(/(["']?(?:password|passwd|authorization|cookie|access_token|refresh_token|api[_-]?key)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[redacted]')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\S{161,}/g, (token) =>
    `${token.slice(0, 110)}…(${token.length} chars)…${token.slice(-30)}`
  ).slice(0, 2400);
}

async function reportDiagnosticLogFailure(error) {
  const message = `Diagnostic logging failed: ${compactLogText(error?.message || error)}`;
  diagnosticLogWarning = message;
  console.error(message);
  try {
    await chrome.storage.local.set({ [DIAGNOSTIC_ERROR_KEY]: message });
  } catch (storageError) {
    console.error('Could not persist the diagnostic logging warning:', storageError);
  }
}

function sessionDiagnosticMetadata(state) {
  const target = state.interruptedRecording?.resumeTarget;
  return {
    extensionVersion: chrome.runtime.getManifest?.().version || 'unknown',
    browser: globalThis.navigator?.userAgent || 'unavailable',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    sessionFolderName: state.sessionFolderName || null,
    outputFolderName: state.outputFolder?.name || target?.outputFolderName || null,
    downloadDirectory: target?.downloadDirectory || sessionDownloadDirectory(state),
    captureMode: state.settings?.captureMode || null
  };
}

async function startSessionDiagnostics(sessionId, metadata) {
  await flushLog();
  diagnosticSessionId = sessionId;
  try {
    await beginSessionLog(sessionId, metadata);
  } catch (error) {
    await reportDiagnosticLogFailure(error);
  }
}

function logLine(text) {
  const line = `[${new Date().toISOString()}] ${compactLogText(text)}`;
  const requestedSessionId = diagnosticSessionId;
  logChain = logChain
    .then(async () => {
      let sessionId = requestedSessionId;
      if (!sessionId) {
        const state = await getState();
        sessionId = state.sessionId;
        if (sessionId && diagnosticSessionId !== sessionId) {
          await beginSessionLog(sessionId, sessionDiagnosticMetadata(state));
          diagnosticSessionId = sessionId;
        }
      }
      if (sessionId) await appendSessionLogLine(sessionId, line);
      await appendLogLine(line);
    })
    .catch(reportDiagnosticLogFailure);
}

function logFileSave(status, type, filename, destination) {
  logLine(`FILE_SAVE status=${status} type=${type} destination=${destination} filename=${filename}`);
}

function logPreviousWorkerCheckpoint() {
  if (!previousCheckpointLog) {
    previousCheckpointLog = (async () => {
      const previous = (await chrome.storage.local.get(DIAGNOSTIC_CHECKPOINT_KEY))[DIAGNOSTIC_CHECKPOINT_KEY];
      if (previous && previous.workerStartedAt !== workerStartedAt) {
        logLine(`PREVIOUS_WORKER_CHECKPOINT phase=${previous.lastOperation?.phase || 'unknown'} ${JSON.stringify(previous, null, 1)}`);
        for (const operation of previous.inFlight || []) {
          logLine(`PREVIOUS_IN_FLIGHT ${JSON.stringify(operation, null, 1)}`);
        }
        await flushLog();
      }
    })().catch(reportDiagnosticLogFailure);
  }
  return previousCheckpointLog;
}

function diagnosticCheckpoint(operation, phase, details = {}, finished = false) {
  diagnosticCheckpointChain = diagnosticCheckpointChain.then(async () => {
    await logPreviousWorkerCheckpoint();
    const state = await getState();
    const at = new Date().toISOString();
    const safeDetails = Object.fromEntries(Object.entries(details).map(([key, value]) => [
      key, typeof value === 'string'
        ? compactLogText(value.replace(/(?:data|blob):[^\s"']+/gi, '[omitted]')).slice(0, 500)
        : value
    ]));
    if (finished) diagnosticOperations.delete(operation);
    else diagnosticOperations.set(operation, { operation, phase, at, ...safeDetails });
    const checkpoint = {
      at, workerStartedAt, sessionId: state.sessionId,
      lastOperation: { operation, phase, ...safeDetails },
      inFlight: [...diagnosticOperations.values()].slice(-50),
      inFlightOmittedCount: Math.max(0, diagnosticOperations.size - 50),
      pendingCaptureCount,
      lifecycleBusy: lifecycleBusy(),
      memory: currentMemoryStatus()
    };
    await chrome.storage.local.set({ [DIAGNOSTIC_CHECKPOINT_KEY]: checkpoint });
    logLine(`OPERATION_CHECKPOINT phase=${phase} ${JSON.stringify(checkpoint, null, 1)}`);
    await flushLog();
  }).catch(reportDiagnosticLogFailure);
  return diagnosticCheckpointChain;
}

function rememberDiagnosticDownload(id, details) {
  if (!Number.isSafeInteger(id)) return;
  ownDiagnosticDownloadIds.add(id);
  if (ownDiagnosticDownloadIds.size > 256) {
    ownDiagnosticDownloadIds.delete(ownDiagnosticDownloadIds.values().next().value);
  }
  diagnosticDownloads.set(id, details);
}

async function acceptDiagnosticDownload(id, details) {
  rememberDiagnosticDownload(id, details);
  await diagnosticCheckpoint(details.operation, 'download-accepted', { ...details, id });
  try {
    const item = (await chrome.downloads.search({ id }))[0];
    if (item?.state === 'complete' || item?.state === 'interrupted') {
      await recordDownloadEvent('changed', { id, state: { current: item.state } });
    }
  } catch (error) {
    await reportDiagnosticLogFailure(error);
  }
}

async function recordDownloadEvent(kind, change) {
  try {
    const id = change.id;
    const item = change;
    if (!ownDiagnosticDownloadIds.has(id)) {
      // Chrome omits ownership from onCreated; search exposes the extension that requested it.
      const owner = kind === 'created' && item.byExtensionId
        ? item
        : (await chrome.downloads.search({ id }))[0];
      if (!owner || !chrome.runtime.id || owner.byExtensionId !== chrome.runtime.id) return;
      ownDiagnosticDownloadIds.add(id);
      if (ownDiagnosticDownloadIds.size > 256) {
        ownDiagnosticDownloadIds.delete(ownDiagnosticDownloadIds.values().next().value);
      }
    }
    const details = { id };
    const fields = ['state', 'error', 'danger', 'paused', 'canResume', 'exists', 'mime', 'totalBytes', 'fileSize', 'startTime', 'endTime'];
    for (const field of fields) {
      const value = kind === 'created' ? item[field] : change[field]?.current;
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        details[field] = value;
      }
    }
    const filename = kind === 'created' ? item.filename : change.filename?.current;
    if (filename) details.actualFilename = String(filename).split(/[\\/]/).pop().slice(0, 200);
    logLine(`DOWNLOAD_EVENT kind=${kind} data=${JSON.stringify(details, null, 1)}`);
    const request = diagnosticDownloads.get(id);
    if (request && (details.state === 'complete' || details.state === 'interrupted')) {
      await diagnosticCheckpoint(request.operation, details.state, {
        ...request, ...details, elapsedMs: Date.now() - request.startedAt
      }, true);
      diagnosticDownloads.delete(id);
    }
    await flushLog();
  } catch (error) {
    await reportDiagnosticLogFailure(error);
  }
}

function logCaptureRequest(sequence, captureRequest) {
  const { reason, label, target, expectedUrl, expectedTitle, bufferedViewportDataUrl, bufferedScreenFrameId } = captureRequest;
  logLine(
    `CAPTURE_REQUEST #${sequence} reason=${reason} label=${label ? `"${label}"` : '(none)'} ` +
    `expectedUrl=${shortUrl(expectedUrl)} expectedTitle=${expectedTitle || '(none)'} ` +
    `bufferedViewport=${Boolean(bufferedViewportDataUrl)} bufferedScreen=${Boolean(bufferedScreenFrameId)}`
  );
}

function logScreenshotFrame(sequence, title, url, reason, label, action) {
  logLine(
    `SCREENSHOT_FRAME #${sequence} action=${action} reason=${reason} label=${label ? `"${label}"` : '(none)'} ` +
    `title="${title}" url=${shortUrl(url)}`
  );
}

function logCaptureDedupe(sequence, reason, label, status) {
  logLine(`CAPTURE_DEDUPE #${sequence} ${reason}${label ? ` "${label}"` : ''} status=${status}`);
}

async function flushLog() {
  await logChain.catch(() => {});
}

async function readDebugLog() {
  await flushLog();
  return readLog();
}


const defaultState = {
  recording: false,
  paused: false,
  captureGeneration: 0,
  tabId: null,
  windowId: null,
  sessionId: null,
  sessionFolderName: null,
  sequence: 0,
  captures: [],
  pdfExcludedSequences: [],
  trackedTabIds: [],
  trackedWindowIds: [],
  downloadIds: [],
  outputFolder: null,
  pendingResumeFolder: null,
  completedEvidence: null,
  interruptedRecording: null,
  interimOutput: null,
  interimOutputError: null,
  folderWrittenFiles: [],
  folderAccessNeeded: false,
  apiSeen: 0,
  apiHookReady: false,
  streamActive: false,
  screenWindowId: null,
  mobileModeLocked: false,
  mobileCaptureError: null,
  // Why JShotz changed the capture source on its own (e.g. a cancelled share at Start).
  modeNotice: null,
  // The browser tab (and its window/DevTools) the user asked to share from the in-page banner.
  screenShareTarget: null,
  // A screen stream is usable only after the helper reports a newly selected, healthy share.
  // Do not infer this from the existence of a MediaStream: a stopped/blank stream can remain alive.
  screenShareStatus: 'not-required',
  screenShareId: null,
  screenDiagnostics: null,
  fullPageProgress: null,
  lastError: null,
  settings: {
    // 'tab' = viewport only, 'api' = viewport + API table, 'screen' = desktop stream (DevTools/taskbar)
    captureMode: 'tab',
    devToolsCaptureRequested: false,
    captureOnClick: true,
    captureOnScroll: true,
    // Record a screenshot after each edited field (field-edited / modal-edited steps).
    captureFieldEdits: true,
    captureApi: false,
    mobileApiTable: false,
    fullPage: true,
    savePng: true,
    savePdf: true,
    // Also write a Clean_ copy of the evidence made only of tab-viewport screenshots.
    cleanDocument: false,
    // Set when the user unchecks Clean Document by hand; blocks the automatic default until stop.
    cleanDocumentOptOut: false
  }
};

// API and Screen (DevTools) capture switch Clean Document on; it stays on until the recording stops.
const CLEAN_DOCUMENT_DEFAULT_MODES = new Set(['api', 'screen']);
const CLEAN_FILENAME_PREFIX = 'Clean_';

function resolveCleanDocumentSetting(merged, requested) {
  if (merged.captureMode === 'mobile') return;
  // A manual uncheck is remembered (cleanDocumentOptOut) so no automatic default turns it back on
  // until the recording stops.
  if (typeof requested?.cleanDocument === 'boolean') {
    merged.cleanDocument = requested.cleanDocument;
    merged.cleanDocumentOptOut = !requested.cleanDocument;
    return;
  }
  merged.cleanDocument = !merged.cleanDocumentOptOut &&
    (CLEAN_DOCUMENT_DEFAULT_MODES.has(merged.captureMode) || Boolean(merged.cleanDocument));
}

function captureApiEnabled(settings) {
  return settings?.captureMode === 'api' || (settings?.captureMode === 'mobile' && settings?.mobileApiTable === true);
}

function stoppedRecordingDefaults() {
  return {
    mobileModeLocked: false,
    mobileCaptureError: null,
    modeNotice: null,
    screenShareTarget: null,
    settings: { ...defaultState.settings }
  };
}

// Mobile Mode only locks a running (or browser-interrupted) flow; an idle selection can still change.
function mobileFlowLocked(state) {
  return Boolean(state?.recording || state?.interruptedRecording) &&
    (isMobileMode(state) || Boolean(state?.mobileModeLocked));
}

async function getState() {
  const stored = await chrome.storage.local.get([
    STATE_KEY,
    PDF_EXCLUSIONS_KEY,
    SESSION_CONTROL_KEY,
    SESSION_TRACKING_KEY
  ]);
  const state = stored[STATE_KEY] || {};
  const selection = stored[PDF_EXCLUSIONS_KEY];
  const control = stored[SESSION_CONTROL_KEY];
  const tracking = stored[SESSION_TRACKING_KEY];
  const hasCurrentSessionRecord = (record) => Boolean(state.sessionId) && record?.sessionId === state.sessionId;
  const pdfExcludedSequences = hasCurrentSessionRecord(selection)
    ? normalizeSequenceList(selection.sequences)
    : [];
  const hasCurrentControl = hasCurrentSessionRecord(control);
  const hasCurrentTracking = hasCurrentSessionRecord(tracking);
  const trackedTabIds = hasCurrentTracking
    ? normalizeIdList(tracking.tabIds)
    : normalizeIdList([state.tabId]);
  const trackedWindowIds = hasCurrentTracking
    ? normalizeIdList(tracking.windowIds)
    : normalizeIdList([state.windowId]);
  const screenShareStatus = normalizeScreenShareStatus(state.screenShareStatus, state.streamActive);
  return {
    ...defaultState,
    ...state,
    // Older releases treated a declined offer or missing DevTools signal as a capture error.
    lastError: typeof state.lastError === 'string' &&
      (state.lastError.startsWith('DevTools was opened but screen sharing was not started,') ||
        state.lastError === 'Open DevTools before enabling Screen / window capture.')
      ? null : state.lastError ?? null,
    screenShareStatus,
    screenShareId: typeof state.screenShareId === 'string' ? state.screenShareId : null,
    screenDiagnostics: sanitizeScreenDiagnostics(state.screenDiagnostics),
    pdfExcludedSequences,
    paused: hasCurrentControl ? Boolean(control.paused) : false,
    captureGeneration: hasCurrentControl ? normalizeCaptureGeneration(control.captureGeneration) : 0,
    trackedTabIds,
    trackedWindowIds,
    settings: { ...defaultState.settings, ...state.settings }
  };
}

// setState reads, merges and writes. Without ordering, two overlapping calls can both read the same
// old state and the later write silently discards the earlier one's changes, so writes run in turn.
let stateWriteChain = Promise.resolve();

function setState(patch) {
  const run = stateWriteChain.catch(() => {}).then(() => writeStatePatch(patch));
  stateWriteChain = run.catch(() => {});
  return run;
}

async function writeStatePatch(patch) {
  const current = await getState();
  const next = { ...current, ...patch, settings: { ...current.settings, ...patch.settings } };
  const storedState = { ...next };
  delete storedState.pdfExcludedSequences;
  delete storedState.paused;
  delete storedState.captureGeneration;
  delete storedState.trackedTabIds;
  delete storedState.trackedWindowIds;
  await chrome.storage.local.set({ [STATE_KEY]: storedState });
  syncPageClipboardButtons(next);
  return next;
}

// The floating "Paste screenshot" button in recorded pages follows the recording: visible in every
// mode (Mobile Mode included) and while automatic capture is paused, so manual screenshots can go on.
// Pages also ask for it on load and when they regain focus.
function pageClipboardButtonWanted(state, tabId) {
  return Boolean(
    state?.recording && Number.isSafeInteger(tabId) && (state.trackedTabIds || []).includes(tabId)
  );
}

// The floating button and its message sit at the vertical middle of the page's right edge (CSS pixels).
function pageOverlayOverlapsRegion(layout) {
  const region = layout?.region;
  const width = Number(layout?.viewportWidth);
  const height = Number(layout?.viewportHeight);
  if (!region || !width || !height) return true;
  const overlay = { left: width - 480, top: height / 2 - 70, right: width, bottom: height / 2 + 70 };
  return region.left < overlay.right && region.left + region.width > overlay.left &&
    region.top < overlay.bottom && region.top + region.height > overlay.top;
}

let pageClipboardSignature = null;
let pageClipboardTabIds = [];

function syncPageClipboardButtons(state) {
  const visibleTabIds = (state?.trackedTabIds || []).filter((tabId) => pageClipboardButtonWanted(state, tabId));
  const signature = visibleTabIds.join(',');
  if (pageClipboardSignature === null) {
    // The worker just started: pages already asked for their state when they loaded.
    pageClipboardSignature = signature;
    pageClipboardTabIds = visibleTabIds;
    return;
  }
  if (signature === pageClipboardSignature) return;
  const affected = [...new Set([...pageClipboardTabIds, ...visibleTabIds])];
  pageClipboardSignature = signature;
  pageClipboardTabIds = visibleTabIds;
  for (const tabId of affected) {
    try {
      Promise.resolve(chrome.tabs.sendMessage(tabId, { type: 'PAGE_CLIPBOARD_BUTTON', visible: visibleTabIds.includes(tabId) }))
        .catch(() => null);
    } catch {
      // The tab is gone.
    }
  }
}

function normalizeIdList(values) {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter((value) => Number.isSafeInteger(value) && value > 0))];
}

function normalizeSequenceList(sequences) {
  return normalizeIdList(sequences);
}

function normalizeCaptureGeneration(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

let trackingUpdateChain = Promise.resolve();

function replaceSessionTracking(sessionId, tabIds, windowIds) {
  trackingUpdateChain = trackingUpdateChain
    .catch(() => {})
    .then(() =>
      chrome.storage.local.set({
        [SESSION_TRACKING_KEY]: {
          sessionId,
          tabIds: normalizeIdList(tabIds),
          windowIds: normalizeIdList(windowIds)
        }
      })
    );
  return trackingUpdateChain;
}

function updateSessionTracking(sessionId, update) {
  trackingUpdateChain = trackingUpdateChain
    .catch(() => {})
    .then(async () => {
      const stored = await chrome.storage.local.get(SESSION_TRACKING_KEY);
      const current = stored[SESSION_TRACKING_KEY];
      if (current?.sessionId !== sessionId) return null;
      const next = update({
        tabIds: normalizeIdList(current.tabIds),
        windowIds: normalizeIdList(current.windowIds)
      });
      const tracking = {
        sessionId,
        tabIds: normalizeIdList(next.tabIds),
        windowIds: normalizeIdList(next.windowIds)
      };
      await chrome.storage.local.set({ [SESSION_TRACKING_KEY]: tracking });
      return tracking;
    });
  return trackingUpdateChain;
}

function clearSessionTracking() {
  trackingUpdateChain = trackingUpdateChain
    .catch(() => {})
    .then(() => chrome.storage.local.remove(SESSION_TRACKING_KEY));
  return trackingUpdateChain;
}

async function trackSessionTab(state, tab) {
  if (!state.sessionId || !Number.isSafeInteger(tab?.id)) return Promise.resolve();
  if (typeof tab.title === 'string') lastTabTitles.set(tab.id, tab.title);
  const tracking = await updateSessionTracking(state.sessionId, (tracking) => ({
    tabIds: [...tracking.tabIds, tab.id],
    windowIds: [...tracking.windowIds, tab.windowId]
  }));
  await configureApiHookForTab(tab.id, state.settings.captureApi);
  await configureDiagnosticHooks([tab.id], true);
  return tracking;
}

function untrackSessionTab(state, tabId) {
  if (!state.sessionId) return Promise.resolve();
  return updateSessionTracking(state.sessionId, (tracking) => ({
    tabIds: tracking.tabIds.filter((trackedTabId) => trackedTabId !== tabId),
    windowIds: tracking.windowIds
  }));
}

function sanitize(value, maxLength = 60) {
  return (value || 'untitled')
    .replace(/[\\/:*?"<>|#]+/g, '-')
    .replace(/\s+/g, '_')
    .replace(/-+/g, '-')
    .slice(0, maxLength);
}

function fileTimestamp(date) {
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}` +
    `-${pad(date.getMilliseconds(), 3)}`
  );
}

function defaultSessionFolderName(date = new Date()) {
  return `JShotz_${fileTimestamp(date)}`;
}

function sessionDownloadDirectory(state) {
  const folderName = sanitize(state?.sessionFolderName || state?.sessionId || defaultSessionFolderName(), 100);
  return `Jshotz/${folderName}`;
}

async function sessionFolderExists(requestedName) {
  const folderName = sanitize(requestedName, 100);
  const stored = await chrome.storage.local.get(SESSION_FOLDERS_KEY);
  const knownFolders = Array.isArray(stored[SESSION_FOLDERS_KEY]) ? stored[SESSION_FOLDERS_KEY] : [];
  const normalizedName = folderName.toLocaleLowerCase();
  const exists = knownFolders.some(
    (name) => String(name).toLocaleLowerCase() === normalizedName
  );
  return { exists, folderName };
}

async function rememberSessionFolder(folderName) {
  const stored = await chrome.storage.local.get(SESSION_FOLDERS_KEY);
  const knownFolders = Array.isArray(stored[SESSION_FOLDERS_KEY]) ? stored[SESSION_FOLDERS_KEY] : [];
  const withoutDuplicate = knownFolders.filter(
    (name) => String(name).toLocaleLowerCase() !== folderName.toLocaleLowerCase()
  );
  await chrome.storage.local.set({
    [SESSION_FOLDERS_KEY]: [...withoutDuplicate, folderName].slice(-500)
  });
}

function outputRequestId() {
  outputRequestSequence += 1;
  return `output_${Date.now()}_${outputRequestSequence}_${Math.random().toString(36).slice(2, 10)}`;
}

function stampText(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const abbreviation =
    new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' })
      .formatToParts(date)
      .find((part) => part.type === 'timeZoneName')?.value ?? '';

  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const offset = `UTC${sign}${pad(Math.floor(Math.abs(offsetMinutes) / 60))}:${pad(Math.abs(offsetMinutes) % 60)}`;

  const clock =
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;

  return `${clock}  ${abbreviation} (${offset})  |  ${zone}`;
}

function pruneApiHeaderRecords(now = Date.now()) {
  apiHeaderRecords = apiHeaderRecords.filter((record) => now - record.at < API_HEADER_TTL_MS).slice(-250);
}

function headerListValue(headers, name) {
  return headers?.find((header) => header.name?.toLowerCase() === name.toLowerCase())?.value || '';
}

function rememberApiRequestHeaders(details) {
  if (details.tabId < 0 || !/^https?:/i.test(details.url)) return;

  const record = {
    tabId: details.tabId,
    requestId: details.requestId,
    method: String(details.method || 'GET').toUpperCase(),
    url: details.url,
    requestUrl: details.url,
    origin: headerListValue(details.requestHeaders, 'origin'),
    referer: headerListValue(details.requestHeaders, 'referer'),
    // The complete set the browser actually sent, including headers page scripts cannot see.
    requestHeaders: Array.isArray(details.requestHeaders) ? details.requestHeaders : [],
    responseHeaders: null,
    statusLine: '',
    at: Date.now()
  };

  apiHeaderRecords.push(record);
  pruneApiHeaderRecords(record.at);
}

// Page scripts only see the CORS-exposed response headers; the browser sees all of them.
function rememberApiResponseHeaders(details) {
  if (!details.requestId) return;
  for (let index = apiHeaderRecords.length - 1; index >= 0; index -= 1) {
    const record = apiHeaderRecords[index];
    if (record.requestId !== details.requestId) continue;
    record.responseHeaders = Array.isArray(details.responseHeaders) ? details.responseHeaders : [];
    record.statusLine = String(details.statusLine || '');
    return;
  }
}

function addWebRequestListener(event, listener, extraInfo) {
  if (!event?.addListener) return;
  try {
    event.addListener(listener, { urls: ['<all_urls>'] }, [...extraInfo, 'extraHeaders']);
  } catch {
    event.addListener(listener, { urls: ['<all_urls>'] }, extraInfo);
  }
}

function registerWebRequestHeaderCapture() {
  addWebRequestListener(chrome.webRequest?.onBeforeSendHeaders, rememberApiRequestHeaders, ['requestHeaders']);
  addWebRequestListener(chrome.webRequest?.onHeadersReceived, rememberApiResponseHeaders, ['responseHeaders']);
}

registerWebRequestHeaderCapture();

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hashText(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return String(hash >>> 0);
}

// Page lifecycle signals can repeat while the user has not performed another action.
const DEDUPE_REASONS = new Set(['navigation', 'url-change', 'devtools-update']);
const PAGE_TRANSITION_REASONS = new Set(['navigation', 'url-change', 'title-change', 'refresh', 'history-navigation', 'typed-navigation']);
const USER_ACTION_REASONS = new Set([
  'click',
  'selection',
  'link',
  'link-action',
  'modal-click',
  'modal-selection',
  'modal-link',
  'modal-link-action'
]);

// A step is evidence of the page the user acted on, so these reasons capture their pixels and page
// details together at action time instead of re-reading either one after the queue catches up.
const ACTION_FRAME_REASONS = new Set([
  ...USER_ACTION_REASONS,
  'field-edited',
  'modal-edited',
  'toggle',
  'modal-toggle',
  'text-selected',
  // A scroll position is gone as soon as the user keeps scrolling; grab it when it is reported.
  'scrolled',
  'modal-scrolled',
  'message-shown'
]);
const NO_LAST_FRAME_FALLBACK_REASONS = new Set(['scrolled', 'modal-scrolled', 'message-shown']);

function shouldKeepDuplicate(reason, apiRows) {
  return apiRows.length > 0 || !DEDUPE_REASONS.has(reason);
}

function hasPendingUserActionCapture(tabId) {
  return [...pendingUserActionCaptures].some((target) => target.tabId === tabId);
}

// The download bubble overlays the page and would otherwise land in screen captures.
async function setDownloadUi(enabled) {
  if (typeof chrome.downloads?.setUiOptions !== 'function') return false;
  try {
    await chrome.downloads.setUiOptions({ enabled });
    return true;
  } catch (error) {
    console.warn('Could not toggle the download UI:', error.message);
    return false;
  }
}

// MV3 workers may be restarted between captures. Reassert the profile-level setting at the
// actual download boundary so a later PNG cannot reopen Chrome's Downloads bubble.
async function downloadWithHiddenUi(options) {
  const operation = `download:${++diagnosticDownloadSequence}`;
  const startedAt = Date.now();
  const details = {
    operation, startedAt, filename: options.filename,
    source: String(options.url || '').startsWith('data:') ? 'data-url' : 'blob-or-browser-url',
    dataUrlChars: String(options.url || '').startsWith('data:') ? options.url.length : null
  };
  await diagnosticCheckpoint(operation, 'download-request', details);
  await setDownloadUi(false);
  try {
    const id = await chrome.downloads.download(options);
    await acceptDiagnosticDownload(id, details);
    return id;
  } catch (error) {
    await diagnosticCheckpoint(operation, 'download-failed', { ...details, error: error.message }, true);
    throw error;
  }
}

function screenShareAlertNeeded(state) {
  return Boolean(
    state?.recording &&
      state.settings?.captureMode === 'screen' &&
      state.screenShareStatus !== 'healthy'
  );
}

async function updateBadge(state) {
  const paused = state.recording && state.paused;
  const shareNeeded = screenShareAlertNeeded(state);
  if (!shareNeeded) await clearScreenShareNotification();
  await chrome.action.setBadgeBackgroundColor({
    color: shareNeeded ? '#e65100' : paused ? '#f9a825' : state.recording ? '#c62828' : '#455a64'
  });
  await chrome.action.setBadgeText({
    text: shareNeeded ? '!' : paused ? '||' : state.recording ? String(state.sequence) : ''
  });
}

/* ------------------------------------------------------ screen share alerts */

const SCREEN_SHARE_NOTIFICATION_ID = 'jshotz-screen-share';
const MODE_NOTICE_NOTIFICATION_ID = 'jshotz-mode-notice';
const SCREEN_SHARE_CANCELLED_API_NOTICE =
  'Screen sharing was cancelled, so JShotz will continue recording in API mode (browser tab + API calls).';
const SCREEN_SHARE_NOTIFICATION_REPOP_MS = 5000;
const HAS_NOTIFICATIONS = typeof chrome.notifications?.create === 'function';
let screenShareNotificationShownAt = 0;
let screenShareNotificationVisible = false;
let missedScreenCaptureCount = 0;

async function createScreenShareNotification(options) {
  try {
    await chrome.notifications.create(SCREEN_SHARE_NOTIFICATION_ID, { ...options, requireInteraction: true });
  } catch {
    // Firefox rejects requireInteraction.
    await chrome.notifications.create(SCREEN_SHARE_NOTIFICATION_ID, options).catch(() => {});
  }
}

const SCREEN_HELPER_RERAISE_MS = 30000;
let screenHelperRaisedAt = 0;
let screenShareAlertShown = false;

async function messageTrackedTabs(state, message) {
  await Promise.all(
    (state?.trackedTabIds || []).map((tabId) => chrome.tabs.sendMessage(tabId, message).catch(() => null))
  );
}

// The helper window can sit behind the browser, so the recorded pages carry their own banner. It
// expires on its own, and every missed action refreshes it, so it can never outlive the problem.
async function showScreenShareAlertInPages(state, text) {
  screenShareAlertShown = true;
  await messageTrackedTabs(state, { type: 'SCREEN_SHARE_ALERT', text });
}

async function clearScreenShareAlertInPages() {
  if (!screenShareAlertShown) return;
  screenShareAlertShown = false;
  await messageTrackedTabs(await getState(), { type: 'SCREEN_SHARE_ALERT_CLEAR' });
}

// Brings the helper forward again while evidence keeps being missed, at most once per interval so
// it does not steal focus on every action.
async function raiseScreenHelperIfDue(state) {
  const now = Date.now();
  if (!Number.isSafeInteger(state.screenWindowId) || now - screenHelperRaisedAt < SCREEN_HELPER_RERAISE_MS) return;
  screenHelperRaisedAt = now;
  await restoreScreenWindow(state.screenWindowId);
}

// Screen evidence cannot be silently lost, so a missing healthy share must be loud: badge, in-page
// banner, desktop notification, and the helper window brought to the front.
async function notifyScreenShareNeeded(message, { missedCapture = false } = {}) {
  if (missedCapture) missedScreenCaptureCount += 1;
  const state = await getState();
  if (!screenShareAlertNeeded(state)) return;
  await updateBadge(state).catch(() => {});
  await showScreenShareAlertInPages(state, message).catch(() => {});
  if (missedCapture) await raiseScreenHelperIfDue(state).catch(() => {});
  if (!HAS_NOTIFICATIONS) return;
  const missed = missedScreenCaptureCount
    ? ` ${missedScreenCaptureCount} action(s) were not captured so far.`
    : '';
  const options = {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
    title: 'JShotz: select Entire Screen again',
    message: `${message}${missed} Click here to open the sharing helper.`.slice(0, 500),
    priority: 2
  };
  const now = Date.now();
  if (screenShareNotificationVisible && now - screenShareNotificationShownAt < SCREEN_SHARE_NOTIFICATION_REPOP_MS) {
    // Update in place so a burst of missed actions does not flood the desktop.
    if (typeof chrome.notifications.update === 'function') {
      await chrome.notifications.update(SCREEN_SHARE_NOTIFICATION_ID, options).catch(() => {});
    }
    return;
  }
  // Clearing first makes the browser pop the notification again instead of silently updating it.
  await chrome.notifications.clear(SCREEN_SHARE_NOTIFICATION_ID).catch(() => {});
  await createScreenShareNotification(options);
  screenShareNotificationShownAt = now;
  screenShareNotificationVisible = true;
  logLine(`SCREEN_SHARE_NOTIFIED missed=${missedScreenCaptureCount} message=${message}`);
}

// A one-off message about a mode JShotz chose for the user. The popup is usually closed by then (the
// share picker takes focus), so it is also kept in the state for the popup and shown on the desktop.
async function showModeNotice(text) {
  logLine(`MODE_NOTICE ${text}`);
  if (!HAS_NOTIFICATIONS) return;
  await chrome.notifications.clear(MODE_NOTICE_NOTIFICATION_ID).catch(() => {});
  await chrome.notifications.create(MODE_NOTICE_NOTIFICATION_ID, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
    title: 'JShotz: continuing in API mode',
    message: text.slice(0, 500),
    priority: 1
  }).catch(() => {});
}

async function clearScreenShareNotification() {
  missedScreenCaptureCount = 0;
  await clearScreenShareAlertInPages().catch(() => {});
  if (!screenShareNotificationVisible || !HAS_NOTIFICATIONS) return;
  screenShareNotificationVisible = false;
  await chrome.notifications.clear(SCREEN_SHARE_NOTIFICATION_ID).catch(() => {});
}

if (HAS_NOTIFICATIONS) {
  chrome.notifications.onClicked.addListener(async (notificationId) => {
    if (notificationId !== SCREEN_SHARE_NOTIFICATION_ID) return;
    const state = await getState();
    if (!screenShareAlertNeeded(state)) {
      await clearScreenShareNotification();
      return;
    }
    if (Number.isSafeInteger(state.screenWindowId)) {
      await restoreScreenWindow(state.screenWindowId);
    } else {
      await requestScreenReshare({ source: 'notification' });
    }
  });
  chrome.notifications.onClosed?.addListener((notificationId) => {
    if (notificationId === SCREEN_SHARE_NOTIFICATION_ID) screenShareNotificationVisible = false;
  });
}

/* ---------------------------------------------------------------- offscreen */

// Chromium runs the background as a DOM-less service worker and needs an offscreen document for
// canvas work. Firefox runs it as an event page that already has a DOM, so it renders in place.
const HAS_OFFSCREEN = typeof chrome.offscreen !== 'undefined';

function localImageWorker() {
  return { handlers: { ...localImageWorkerHandlers, ...outputHandlers } };
}

async function ensureOffscreen() {
  if (!HAS_OFFSCREEN) {
    await localImageWorker();
    return;
  }

  if (!(await chrome.offscreen.hasDocument())) {
    try {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_PATH,
        reasons: ['BLOBS'],
        justification: 'Stamp screenshots on a canvas and assemble the PDF export.'
      });
    } catch (error) {
      // A concurrent call may have created it already; anything else is fatal.
      if (!(await chrome.offscreen.hasDocument())) throw error;
    }
  }

  // The module script registers its listener asynchronously, so wait for it to answer.
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const pong = await chrome.runtime
      .sendMessage({ target: 'offscreen', type: 'OFFSCREEN_PING' })
      .catch(() => null);
    if (pong?.ok) return;
    await delay(100);
  }
  throw new Error('The offscreen worker did not start.');
}

async function closeOffscreen() {
  if (!HAS_OFFSCREEN) return;
  if (await chrome.offscreen.hasDocument()) {
    await chrome.offscreen.closeDocument();
  }
}

async function askOffscreen(type, payload = {}) {
  try {
    if (!HAS_OFFSCREEN) {
      const worker = await localImageWorker();
      return await worker.handlers[type]({ type, ...payload });
    }

    const response = await chrome.runtime.sendMessage({ target: 'offscreen', type, ...payload });
    return response ?? { error: `No response from offscreen worker for ${type}.` };
  } catch (error) {
    return { error: error.message };
  }
}

/* ------------------------------------------------------------ screen window */

function askScreen(type, payload = {}) {
  return chrome.runtime.sendMessage({ target: 'screen', type, ...payload }).catch((error) => ({ error: error.message }));
}

const SCREEN_SHARE_STATUSES = new Set([
  'not-required',
  'awaiting-share',
  'healthy',
  'recovery-required'
]);

function normalizeScreenShareStatus(value, streamActive = false) {
  if (SCREEN_SHARE_STATUSES.has(value)) return value;
  // Existing sessions created before this state existed retain their active stream, but a later
  // failure always moves them to recovery-required and can only be cleared by SCREEN_READY.
  return streamActive ? 'healthy' : 'not-required';
}

function sanitizeScreenDiagnostics(diagnostics) {
  if (!diagnostics || typeof diagnostics !== 'object') return null;
  try {
    const serialized = JSON.stringify(diagnostics);
    if (serialized.length <= 5000) return JSON.parse(serialized);
    return {
      reason: String(diagnostics.reason || 'screen-diagnostics').slice(0, 160),
      at: String(diagnostics.at || new Date().toISOString()).slice(0, 64),
      truncated: true,
      serializedLength: serialized.length
    };
  } catch {
    return { reason: 'screen-diagnostics-unserializable', at: new Date().toISOString() };
  }
}

function screenDiagnosticLog(event, diagnostics) {
  const safe = sanitizeScreenDiagnostics(diagnostics);
  if (!safe) return;
  let serialized = '';
  try {
    serialized = JSON.stringify(safe);
  } catch {}
  logLine(`SCREEN_DIAGNOSTICS event=${event} data=${serialized.slice(0, 1800)}`);
}

function isHealthyScreenReady(message) {
  return Boolean(
    message?.source === 'screen-window' &&
      message?.healthy === true &&
      typeof message?.shareId === 'string' &&
      message.shareId
  );
}

function screenSharePatch(message) {
  return {
    streamActive: true,
    screenShareStatus: 'healthy',
    screenShareId: message.shareId,
    screenDiagnostics: sanitizeScreenDiagnostics({ displaySurface: message.displaySurface, ...message.diagnostics }),
    lastError: null
  };
}

async function minimizeScreenWindow(windowId) {
  if (!Number.isSafeInteger(windowId)) return;
  await chrome.windows.update(windowId, { state: 'minimized' }).catch(() => {});
}

async function restoreScreenWindow(windowId) {
  if (!Number.isSafeInteger(windowId)) return;
  // Windows often refuses to hand focus to a window the user did not click, so also flash its
  // taskbar button until it is looked at.
  await chrome.windows.update(windowId, { drawAttention: true }).catch(() => {});
  await chrome.windows.update(windowId, { state: 'normal', focused: true }).catch(() => {});
}

// tabs.create() without a window lands in whichever window was focused last. That can be the small
// sharing helper (a popup), which then ends up hosting a stray tab; target a normal window instead.
async function normalWindowTarget(preferredWindowId = null) {
  if (typeof chrome.windows?.getLastFocused !== 'function') return {};
  const focused = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  const windowId = focused?.type === 'normal' || focused?.type === undefined ? focused?.id : null;
  if (Number.isSafeInteger(windowId)) return { windowId };
  return Number.isSafeInteger(preferredWindowId) ? { windowId: preferredWindowId } : {};
}

async function closeScreenWindow() {
  const { screenWindowId } = await getState();
  if (screenWindowId !== null) {
    // Clear the ID before closing so the global window-close listener does not treat an intentional
    // cleanup as an unexpected screen-share failure.
    await setState({ screenWindowId: null });
    await askScreen('SCREEN_STOP');
    knownHelperWindowIds.delete(screenWindowId);
    await chrome.windows.remove(screenWindowId).catch(() => {});
  }
  // Also any helper the session no longer tracks, so none is ever left open after capture ends.
  await closeStrayScreenWindows().catch(() => {});
  screenMemorySnapshot = null;
}

const SCREEN_HELPER_PAGE = 'capture-window.html';
const SCREEN_HELPER_REMINDER_MS = 10000;

// Every window currently showing the sharing helper, whether or not the session still knows it.
async function screenHelperWindowIds() {
  if (typeof chrome.windows?.getAll !== 'function') return [];
  const helperUrl = chrome.runtime.getURL(SCREEN_HELPER_PAGE);
  const windows = await chrome.windows.getAll({ populate: true }).catch(() => []);
  return (Array.isArray(windows) ? windows : [])
    .filter((win) => (win.tabs || []).some((tab) => String(tab.url || tab.pendingUrl || '').startsWith(helperUrl)))
    .map((win) => win.id)
    .filter(Number.isSafeInteger);
}

// Helper windows opened by this worker; one whose page was replaced (it no longer shows the helper
// URL) is still ours to close.
const knownHelperWindowIds = new Set();

// A second helper holds its own (usually stale) share and confuses which one the recording uses.
async function closeStrayScreenWindows(keepWindowId = null) {
  const ids = new Set([...(await screenHelperWindowIds()), ...knownHelperWindowIds]);
  for (const windowId of ids) {
    if (windowId === keepWindowId) continue;
    logLine(`SCREEN_HELPER_DUPLICATE_CLOSED windowId=${windowId}`);
    knownHelperWindowIds.delete(windowId);
    await chrome.windows.remove(windowId).catch(() => {});
  }
}

let screenWindowOpening = null;

const TARGET_HELPER_WIDTH = 820;
const TARGET_HELPER_HEIGHT = 680;

// With a "Capture this window + DevTools" target the helper opens the browser's picker by itself; it is
// centred over the recorded window so the picker appears right where the user clicked.
async function screenHelperBoundsForTarget(target) {
  if (!Number.isSafeInteger(target?.windowId) || typeof chrome.windows?.get !== 'function') return {};
  const win = await chrome.windows.get(target.windowId).catch(() => null);
  if (![win?.left, win?.top, win?.width, win?.height].every(Number.isFinite)) return {};
  const width = Math.min(TARGET_HELPER_WIDTH, Math.max(560, win.width));
  const height = Math.min(TARGET_HELPER_HEIGHT, Math.max(420, win.height));
  return {
    width,
    height,
    left: Math.round(win.left + Math.max(0, (win.width - width) / 2)),
    top: Math.round(win.top + Math.max(0, (win.height - height) / 2))
  };
}

// getDisplayMedia needs a real user click in a real window; a service worker cannot host the picker.
// Concurrent requests (DevTools opening, a reshare request, the popup) share one window.
function openScreenWindow() {
  if (screenWindowOpening) return screenWindowOpening;
  screenWindowOpening = openScreenWindowOnce().finally(() => {
    screenWindowOpening = null;
  });
  return screenWindowOpening;
}

async function openScreenWindowOnce() {
  // A share the helper still holds is reused; closing its window would throw the selection away.
  const existing = await getState();
  if (Number.isSafeInteger(existing.screenWindowId) && (await screenShareStillHeld(existing))) {
    const ping = await askScreen('SCREEN_PING').catch(() => null);
    logLine(`SCREEN_WINDOW_REUSED shareId=${existing.screenShareId}`);
    return {
      ok: true,
      screen: {
        source: 'screen-window',
        type: 'SCREEN_READY',
        healthy: true,
        shareId: existing.screenShareId,
        displaySurface: existing.screenDiagnostics?.displaySurface,
        diagnostics: ping?.diagnostics
      }
    };
  }
  await closeScreenWindow();
  await closeStrayScreenWindows();

  let win = null;
  let settled = false;
  let resolveResult;
  const earlyMessages = [];
  const removedWindows = new Set();
  const resultPromise = new Promise((resolve) => {
    resolveResult = resolve;
  });
  const finish = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (result.error) logLine(`SCREEN_SELECTION_FAILED windowId=${win?.id ?? 'pending'} error=${result.error}`);
    resolveResult(result);
  };
  const closedResult = () => ({ error: 'The sharing window was closed before sharing started.' });
  const onMessage = (message, sender) => {
    const ready = message?.type === 'SCREEN_READY' && isHealthyScreenReady(message);
    if (message?.source !== 'screen-window' ||
        !(ready || message.type === 'SCREEN_UNHEALTHY')) return;
    if (!win) {
      earlyMessages.push({ message, sender });
      return;
    }
    if (Number.isSafeInteger(sender?.tab?.windowId) && sender.tab.windowId !== win.id) return;
    if (ready) finish({ ok: true, screen: message });
    else finish({ error: `Screen sharing was not started: ${message.error || 'The selected source was not usable.'}` });
  };
  const onRemoved = (windowId) => {
    if (!win) removedWindows.add(windowId);
    else if (windowId === win.id) finish(closedResult());
  };
  const timer = setTimeout(
    () => finish({ error: 'Timed out waiting for screen sharing to start.' }),
    180000
  );

  // The user has to click inside the helper, and Chrome (or a DevTools panel taking focus) can leave
  // it behind the browser. While it waits during a recording, keep flashing its taskbar button and
  // show a reminder in the recorded page.
  const remindUser = async () => {
    if (settled || !win || !Number.isSafeInteger(win.id)) return;
    const current = await getState();
    if (!current.recording || current.settings.captureMode !== 'screen') return;
    await chrome.windows.update(win.id, { drawAttention: true }).catch(() => {});
    await showScreenShareAlertInPages(
      current,
      current.screenShareTarget
        ? `In the browser's share picker, pick the Chrome window "${current.screenShareTarget.title || 'with this tab'}" on the "Window" pane and click Share.`
        : 'Select Entire Screen in the JShotz sharing window so DevTools and the taskbar are captured.'
    ).catch(() => {});
  };
  let reminderTimer = 0;

  // The helper can close or report readiness before create() returns or storage finishes writing.
  chrome.runtime.onMessage.addListener(onMessage);
  chrome.windows.onRemoved.addListener(onRemoved);
  try {
    win = await chrome.windows.create({
      url: SCREEN_HELPER_PAGE,
      type: 'popup',
      width: 520,
      height: 340,
      ...(await screenHelperBoundsForTarget(existing.screenShareTarget)),
      focused: true
    });
    if (removedWindows.has(win.id)) {
      finish(closedResult());
    } else {
      knownHelperWindowIds.add(win.id);
      await setState({ screenWindowId: win.id });
      for (const { message, sender } of earlyMessages) onMessage(message, sender);
      void remindUser();
      reminderTimer = setInterval(() => void remindUser(), SCREEN_HELPER_REMINDER_MS);
    }

    const result = await resultPromise;
    if (result.ok) {
      await minimizeScreenWindow(win.id);
      await closeStrayScreenWindows(win.id);
    }
    return result;
  } catch (error) {
    finish({ error: error.message });
    throw error;
  } finally {
    clearTimeout(timer);
    clearInterval(reminderTimer);
    chrome.runtime.onMessage.removeListener(onMessage);
    chrome.windows.onRemoved.removeListener(onRemoved);
    await clearScreenShareAlertInPages().catch(() => {});
  }
}

/* ------------------------------------------------------------------ capture */

const CAPTURE_QUEUE_WATCHDOG_MS = 20000;
const FULL_PAGE_CAPTURE_QUEUE_WATCHDOG_MS = 330000;
const NEW_TAB_LINK_HANDOFF_MS = 800;
const MAX_PENDING_VIEWPORT_BUFFERS = 10;
const MAX_PREBUFFERED_CAPTURE_FRAMES = 10;
// An action captured live this long after it happened shows whatever page replaced it, which is
// worse evidence than no screenshot at all.
const MAX_LIVE_ACTION_CAPTURE_AGE_MS = 8000;
// One navigation fires several lifecycle events (navigation, url-change, history-navigation, ...).
// Only the newest queued transition for a tab is worth capturing unless a user action sits between them.
const latestTransitionTargetByTab = new Map();
// A committed navigation is on its way to a settled frame; shared-screen frames taken meanwhile still
// show the page being left.
const unsettledTransitionByTab = new Map();
const UNSETTLED_TRANSITION_MAX_AGE_MS = 15000;
// Superseding is meant for a short redirect chain. A page that keeps redirecting (e.g. an error
// page looping on itself) would otherwise supersede every frame and leave no evidence at all, so
// once a chain has run this long the next transition is captured as whatever the tab then shows.
const TRANSITION_CHAIN_SNAPSHOT_MS = 2500;
const TRANSITION_CHAIN_GAP_MS = 1500;
const TRANSITION_CHAIN_MIN_HOPS = 5;
const LOOP_SNAPSHOT_RENDER_MS = 300;
const transitionChainByTab = new Map();
// A plain click is sent the moment it happens; if it opens a dialog, the content script cancels it
// so the dialog's frame replaces the step. The queue holds such a click this long for that cancel.
const DIALOG_GRACE_WAIT_MS = 1000;
const pendingDialogGraceTargets = new Map();
const cancelledActionKeys = new Map();
// The newest good frame per tab (one image each). An action whose page had already been replaced
// when its frame was grabbed falls back to this when it shows that same page.
const lastFrameByTab = new Map();

function actionKey(tabId, actionAt) {
  return `${tabId}:${Number(actionAt) || 0}`;
}

function rememberTabFrame(tabId, frame) {
  if (!Number.isSafeInteger(tabId) || !frame?.dataUrl || !frame.url) return;
  lastFrameByTab.set(tabId, { dataUrl: frame.dataUrl, url: frame.url, title: frame.title || '', at: Date.now() });
}

function lastFrameForPage(tabId, pageUrl) {
  const frame = lastFrameByTab.get(tabId);
  return frame && pageUrl && frame.url && samePageUrl(pageUrl, frame.url) ? frame : null;
}

function cancelPendingAction(tabId, actionAt) {
  const key = actionKey(tabId, actionAt);
  const target = pendingDialogGraceTargets.get(key);
  if (target) {
    target.cancelled = true;
    target.resolveDialogGrace?.();
    return true;
  }
  const now = Date.now();
  for (const [staleKey, at] of cancelledActionKeys) {
    if (now - at > 5000) cancelledActionKeys.delete(staleKey);
  }
  cancelledActionKeys.set(key, now);
  return false;
}

function resetActionFrameState() {
  lastFrameByTab.clear();
  cancelledActionKeys.clear();
  for (const target of pendingDialogGraceTargets.values()) target.resolveDialogGrace?.();
  pendingDialogGraceTargets.clear();
}

function resetCapturePipeline(why) {
  const detached = pendingCaptureCount;
  capturePipelineEpoch += 1;
  for (const signals of captureCancellationSignals.values()) {
    for (const signal of signals) signal();
  }
  for (const target of latestTransitionTargetByTab.values()) {
    target.supersededBy = target.supersededBy || -1;
    target.interruptRenderWait?.();
  }
  latestTransitionTargetByTab.clear();
  transitionChainByTab.clear();
  resetActionFrameState();
  pendingUserActionCaptures.clear();
  pendingNavigationTabIds.clear();
  queuedInterimOutputRequest = null;
  captureChain = Promise.resolve();
  viewportBufferChain = Promise.resolve();
  pendingCaptureCount = 0;
  pendingViewportBufferCount = 0;
  pendingTransitionBufferCount = 0;
  captureDrainInProgress = false;
  if (detached) logLine(`CAPTURE_QUEUE_RESET ${why} detached=${detached} stale capture(s) from the previous session`);
}

function lifecycleBusy() {
  return lifecycleInFlight?.kind || null;
}

// Joins an identical operation already in flight (double-clicked Stop, Continue clicked again while
// a slow folder restore runs); anything else waits its turn so sessions never overlap.
function runLifecycle(kind, operation) {
  if (lifecycleInFlight?.kind === kind) {
    logLine(`LIFECYCLE_JOINED ${kind}: already in progress`);
    return lifecycleInFlight.promise;
  }
  const entry = { kind, promise: null };
  lifecycleInFlight = entry;
  const promise = lifecycleChain
    .catch(() => {})
    .then(() => operation())
    .finally(() => {
      if (lifecycleInFlight === entry) lifecycleInFlight = null;
    });
  entry.promise = promise;
  lifecycleChain = promise.then(() => {}, () => {});
  return promise;
}

function currentMemoryStatus() {
  const runtimeMemory = readRuntimeMemory();
  const screenMemory = screenMemorySnapshot;
  const memorySamples = [runtimeMemory, screenMemory].filter(
    (sample) => Number.isFinite(sample?.jsHeapUsedBytes) && Number.isFinite(sample?.jsHeapLimitBytes)
  );
  return getMemoryStatus({
    memorySamples,
    deviceMemoryGb: runtimeMemory.deviceMemoryGb ?? screenMemory?.deviceMemoryGb,
    screenBufferedBytes: screenMemory?.screenBufferedBytes,
    screenBufferedFrames: screenMemory?.screenBufferedFrames,
    pendingCaptureCount
  });
}

// However a single capture fails or hangs, the queue must keep moving - otherwise every capture
// requested after it (including the popup's own manual capture buttons) would wait
// behind a promise that never settles, which looks exactly like the extension has stopped responding.
const QUEUE_WATCHDOG_TOKEN = Symbol('queue-watchdog-timeout');
function captureActionTime(value) {
  const actionAt = Number(value);
  const date = new Date(actionAt);
  return Number.isFinite(actionAt) && actionAt > 0 && !Number.isNaN(date.getTime()) ? actionAt : Date.now();
}

function isLinkCaptureReason(reason) {
  return reason === 'link' || reason === 'modal-link';
}

// External links commonly use rel="noopener", so Chrome can create their tab without an opener ID.
// Retain one recent unlinked tab long enough for its originating content-script message to arrive.
function takeRecentUnlinkedNewTab() {
  pruneRecentNewTabs();
  return recentUnlinkedNewTabs.length === 1 ? recentUnlinkedNewTabs.pop() : null;
}

function pruneRecentNewTabs(now = Date.now()) {
  for (const [sourceTabId, recentTab] of recentNewTabLinkTargets) {
    if (now - recentTab.createdAt > NEW_TAB_LINK_HANDOFF_MS) {
      recentNewTabLinkTargets.delete(sourceTabId);
    }
  }
  for (let index = recentUnlinkedNewTabs.length - 1; index >= 0; index -= 1) {
    if (now - recentUnlinkedNewTabs[index].createdAt > NEW_TAB_LINK_HANDOFF_MS) {
      recentUnlinkedNewTabs.splice(index, 1);
    }
  }
}

function takeRecentNewTabForSource(sourceTabId) {
  const recentTab = recentNewTabLinkTargets.get(sourceTabId);
  recentNewTabLinkTargets.delete(sourceTabId);
  if (recentTab && Date.now() - recentTab.createdAt <= NEW_TAB_LINK_HANDOFF_MS) return recentTab;
  return takeRecentUnlinkedNewTab();
}

function prepareNewTabLinkTarget(target, reason) {
  if (!isLinkCaptureReason(reason) || !target?.opensNewTab || !Number.isSafeInteger(target.tabId)) return;
  let completeHandoff;
  target.sourceTabId = target.tabId;
  target.newTabHandoff = new Promise((resolve) => {
    completeHandoff = resolve;
  });
  target.completeNewTabHandoff = completeHandoff;
  target.newTabHandoffStartedAt = Date.now();
  pendingNewTabLinkTargets.set(target.sourceTabId, target);

  const recentTab = takeRecentNewTabForSource(target.sourceTabId);
  if (recentTab) {
    pendingNewTabLinkTargets.delete(target.sourceTabId);
    target.tabId = recentTab.tab.id;
    target.windowId = recentTab.tab.windowId;
    if (recentTab.needsTracking) target.preexistingNewTab = recentTab.tab;
    completeNewTabLinkHandoff(target);
  }
}

function completeNewTabLinkHandoff(target) {
  if (typeof target?.completeNewTabHandoff === 'function') {
    const completeHandoff = target.completeNewTabHandoff;
    target.completeNewTabHandoff = null;
    completeHandoff();
  }
}

function clearNewTabLinkTarget(target) {
  if (!target) return;
  if (pendingNewTabLinkTargets.get(target.sourceTabId) === target) {
    pendingNewTabLinkTargets.delete(target.sourceTabId);
  }
  completeNewTabLinkHandoff(target);
}

function claimNewTabLinkTarget(tab) {
  pruneRecentNewTabs();
  const hasOpener = Number.isSafeInteger(tab.openerTabId);
  let target = hasOpener ? pendingNewTabLinkTargets.get(tab.openerTabId) : null;
  if (!target && !hasOpener) {
    const pendingTargets = [...pendingNewTabLinkTargets.values()].filter(
      (candidate) => Date.now() - candidate.newTabHandoffStartedAt <= NEW_TAB_LINK_HANDOFF_MS
    );
    target = pendingTargets.length === 1 ? pendingTargets[0] : null;
  }
  if (!target) {
    if (hasOpener) {
      recentNewTabLinkTargets.set(tab.openerTabId, { tab, createdAt: Date.now() });
    } else {
      recentUnlinkedNewTabs.push({ tab, createdAt: Date.now(), needsTracking: true });
    }
    return null;
  }
  if (Date.now() - target.newTabHandoffStartedAt > NEW_TAB_LINK_HANDOFF_MS) {
    clearNewTabLinkTarget(target);
    return null;
  }
  pendingNewTabLinkTargets.delete(target.sourceTabId);
  recentNewTabLinkTargets.delete(target.sourceTabId);
  target.tabId = tab.id;
  target.windowId = tab.windowId;
  return target;
}

async function waitForNewTabLinkTarget(target) {
  if (!target?.newTabHandoff) return;
  await Promise.race([target.newTabHandoff, delay(NEW_TAB_LINK_HANDOFF_MS)]);
  clearNewTabLinkTarget(target);
}

function clearNewTabLinkTargets() {
  for (const target of pendingNewTabLinkTargets.values()) clearNewTabLinkTarget(target);
  recentNewTabLinkTargets.clear();
  recentUnlinkedNewTabs.length = 0;
}

function sanitizeHighlight(value) {
  if (!value || typeof value !== 'object') return null;
  const keys = [
    'left', 'top', 'width', 'height', 'viewportWidth', 'viewportHeight', 'dpr',
    'screenX', 'screenY', 'outerWidth', 'outerHeight', 'screenWidth', 'screenHeight'
  ];
  const clean = {};
  for (const key of keys) {
    const number = Number(value[key]);
    if (Number.isFinite(number)) clean[key] = number;
  }
  return clean.width > 0 && clean.height > 0 && clean.viewportWidth > 0 && clean.viewportHeight > 0 ? clean : null;
}

function createCaptureRequest(reason, label, state, modal, target, actionAt, requestSequence) {
  const captureTarget = target || {};
  if (!Number.isSafeInteger(captureTarget.tabId)) captureTarget.tabId = state.tabId;
  if (!Number.isSafeInteger(captureTarget.windowId)) captureTarget.windowId = state.windowId;
  return {
    reason,
    label,
    modal,
    actionAt,
    requestSequence,
    sessionId: state.sessionId,
    captureGeneration: state.captureGeneration,
    target: captureTarget,
    settings: { ...state.settings },
    streamActive: Boolean(state.streamActive),
    screenShareStatus: state.screenShareStatus,
    screenShareId: state.screenShareId,
    expectedUrl: typeof captureTarget.expectedUrl === 'string' ? captureTarget.expectedUrl : '',
    expectedTitle: typeof captureTarget.expectedTitle === 'string' ? captureTarget.expectedTitle : ''
  };
}

// The page can move between an action and the picture of it (a message appears above the button).
// Right after a picture is taken, the page is asked where the marked element is now, so the marker
// follows the element. A marked element that is no longer on screen gets no marker.
async function refreshActionHighlight(captureTarget) {
  if (!captureTarget?.highlight || !Number.isSafeInteger(captureTarget.tabId)) return;
  try {
    const answer = await chrome.tabs.sendMessage(
      captureTarget.tabId,
      { type: 'GET_ACTION_HIGHLIGHT', actionAt: captureTarget.actionAt },
      { frameId: 0 }
    );
    if (!answer?.found) return;
    const next = sanitizeHighlight(answer.highlight);
    if (!next) {
      logLine(`HIGHLIGHT_DROPPED actionAt=${captureTarget.actionAt}: the marked element is not on screen`);
      captureTarget.highlight = null;
      return;
    }
    const was = captureTarget.highlight;
    if (Math.abs(next.top - was.top) > 3 || Math.abs(next.left - was.left) > 3) {
      logLine(
        `HIGHLIGHT_MOVED actionAt=${captureTarget.actionAt} dx=${Math.round(next.left - was.left)} ` +
          `dy=${Math.round(next.top - was.top)}`
      );
    }
    captureTarget.highlight = next;
  } catch {
    // The page may be gone or have no recorder; the marker measured at the action stays.
  }
}

// A click inside a dialog often closes the dialog before a picture requested by the click can be
// taken. The page tells the recorder when the pointer goes down, so the picture can be taken then and
// used for the click that follows - but only if it was taken before that click.
const PRE_CLICK_MAX_AGE_MS = 2500;
const preClickGrabs = new Map();

function startPreClickGrab(tabId, windowId) {
  const grab = { startedAt: Date.now(), frame: null };
  grab.frame = viewportBufferChain
    .catch(() => {})
    .then(async () => {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab?.active || !tab.url) return null;
      const grabbedAt = Date.now();
      const dataUrl = await captureVisibleTabWithRetry(windowId ?? tab.windowId, 1).catch(() => null);
      if (!dataUrl) return null;
      const page = await getPageContext(tabId, tab).catch(() => null);
      return {
        dataUrl,
        url: tab.url,
        title: page && page.url === tab.url ? page.title : tab.title || '',
        at: grabbedAt,
        preClick: true
      };
    });
  viewportBufferChain = grab.frame.then(() => {}, () => {});
  preClickGrabs.set(tabId, grab);
  setTimeout(() => {
    if (preClickGrabs.get(tabId) === grab) preClickGrabs.delete(tabId);
  }, PRE_CLICK_MAX_AGE_MS + 500);
}

async function takePreClickFrame(captureTarget, reason) {
  if (!String(reason).startsWith('modal-')) return null;
  const grab = preClickGrabs.get(captureTarget.tabId);
  if (!grab) return null;
  preClickGrabs.delete(captureTarget.tabId);
  const actionAt = Number(captureTarget.actionAt) || 0;
  if (!actionAt || actionAt - grab.startedAt > PRE_CLICK_MAX_AGE_MS) return null;
  const frame = await grab.frame.catch(() => null);
  if (!frame || frame.at > actionAt) return null;
  if (captureTarget.pageUrl && !samePageUrl(captureTarget.pageUrl, frame.url)) return null;
  return frame;
}

function bufferActionViewport(captureState, captureTarget, reason) {
  if (pendingViewportBufferCount >= MAX_PENDING_VIEWPORT_BUFFERS) {
    logLine(`BUFFER_CAP_REACHED reason=${reason} pending=${pendingViewportBufferCount}: this step's picture is taken when the queue reaches it`);
    return Promise.resolve(null);
  }
  pendingViewportBufferCount += 1;
  const viewportEpoch = capturePipelineEpoch;
  const buffered = viewportBufferChain
    .catch(() => {})
    .then(async () => {
      const state = await captureState;
      if (
        !state.recording ||
        state.paused ||
        !ACTION_FRAME_REASONS.has(reason) ||
        // A new-tab link's frame belongs to the tab it opens, which does not exist yet.
        isLinkCaptureReason(reason) && captureTarget.opensNewTab ||
        state.settings.fullPage && FULL_PAGE_REASONS.has(reason) ||
        (state.settings.captureMode !== 'tab' && state.settings.captureMode !== 'api') ||
        !Number.isSafeInteger(captureTarget.windowId)
      ) return null;
      const tabId = captureTarget.tabId;
      const pageUrl = captureTarget.pageUrl || '';
      const preClick = await takePreClickFrame(captureTarget, reason);
      if (preClick) {
        logLine(
          `BUFFER_PRE_CLICK reason=${reason} url=${shortUrl(preClick.url)} ` +
            `beforeActionMs=${Math.round(Number(captureTarget.actionAt) - preClick.at)}`
        );
        rememberTabFrame(tabId, preClick);
        return preClick;
      }
      const fallback = (why) => {
        // An older frame of the page would show a different scroll position or a page without
        // the message being recorded; a live grab later is closer evidence than that.
        if (NO_LAST_FRAME_FALLBACK_REASONS.has(reason)) return null;
        const last = lastFrameForPage(tabId, pageUrl);
        if (!last) return null;
        logLine(
          `BUFFER_FALLBACK_LAST_FRAME reason=${reason} why=${why} pageUrl=${shortUrl(pageUrl)} ` +
            `frameAgeMs=${Date.now() - last.at}`
        );
        return { dataUrl: last.dataUrl, url: last.url, title: last.title, at: last.at, fallback: true };
      };
      const before = await chrome.tabs.get(tabId).catch(() => null);
      if (!before) return fallback('tab-gone');
      // The page the action happened on was already replaced (fast navigation or SPA route change):
      // a grab now would show the destination, not what the user clicked.
      if (pageUrl && !samePageUrl(pageUrl, before.url)) return fallback('page-replaced');
      if (!before.active) return fallback('tab-inactive');
      // Keep the retry ladder short (these run in bursts), but long enough to ride out the
      // captureVisibleTab per-second quota when the queue is grabbing frames at the same time.
      const dataUrl = await captureVisibleTabWithRetry(captureTarget.windowId, 2).catch(() => null);
      if (!dataUrl) return fallback('grab-failed');
      await refreshActionHighlight(captureTarget);
      const after = await chrome.tabs.get(tabId).catch(() => null);
      // Without the source page URL, a URL change during the grab makes the frame ambiguous. With it,
      // the tab still showed that page when the grab started, and Chrome keeps painting the old page
      // until the next one renders, so the frame is the page the action happened on.
      if (!after || (!pageUrl && before.url !== after.url)) return fallback('url-changed');
      const frameUrl = before.url;
      // The page heading describes the step; the tab title is often a generic site/host name.
      const page = after.url === frameUrl ? await getPageContext(tabId, after) : null;
      const title = page && page.url === frameUrl ? page.title : before.title || '';
      const frame = { dataUrl, url: frameUrl, title, at: Date.now() };
      rememberTabFrame(tabId, frame);
      return frame;
    })
    .finally(() => {
      if (viewportEpoch === capturePipelineEpoch) {
        pendingViewportBufferCount = Math.max(0, pendingViewportBufferCount - 1);
      }
    });
  viewportBufferChain = buffered.then(() => {}, () => {});
  
  // Log when viewport is buffered
  buffered.then(
    frame => {
      if (frame) {
        logLine(
          `BUFFER_VIEWPORT reason=${reason} url=${shortUrl(frame.url)} title="${frame.title}"` +
            `${frame.fallback ? ' source=last-frame' : ''}`
        );
      }
    },
    () => {} // Ignore errors
  );
  
  return buffered;
}

// A page transition's screenshot must show the page as it first rendered. Grabbing it only when the
// serial queue gets there let earlier slow captures push it past the user's next actions (e.g. the
// login page shot already showing the typed username), so the frame is taken here, at event time.
// Resolves to a frame, { skip } when the page is already gone, or null to fall back to a live grab.
function bufferTransitionViewport(captureState, captureTarget, reason, actionAt) {
  const loopSnapshot = Boolean(captureTarget.loopSnapshot);
  if (!PAGE_TRANSITION_REASONS.has(reason) || (!captureTarget.expectedUrl && !loopSnapshot)) {
    return Promise.resolve(null);
  }
  if (pendingTransitionBufferCount >= MAX_PENDING_VIEWPORT_BUFFERS) return Promise.resolve(null);
  pendingTransitionBufferCount += 1;
  const transitionEpoch = capturePipelineEpoch;
  let interrupt;
  const interrupted = new Promise((resolve) => {
    interrupt = resolve;
  });
  // Superseding transitions and user actions on the tab end the wait: a superseded transition will
  // be dropped anyway, and after a user action the page is as rendered as it will get before changing.
  captureTarget.interruptRenderWait = interrupt;
  const tabId = captureTarget.tabId;
  return (async () => {
    const state = await captureState;
    if (
      !state.recording ||
      state.paused ||
      (state.settings.captureMode !== 'tab' && state.settings.captureMode !== 'api') ||
      !Number.isSafeInteger(tabId)
    ) return null;
    const settle = loopSnapshot
      ? await Promise.race([delay(LOOP_SNAPSHOT_RENDER_MS), interrupted]).then(() => ({ aborted: 'loop-snapshot' }))
      : await waitForRenderedPage(tabId, reason, 0, {
        expectedUrl: captureTarget.expectedUrl,
        interrupted
      });
    if (transitionSuperseded(captureTarget)) return null;
    if (settle?.aborted === 'url-changed' || settle?.aborted === 'tab-closed') {
      return { skip: 'stale', url: settle.url || '' };
    }
    const grab = viewportBufferChain
      .catch(() => {})
      .then(async () => {
        if (transitionSuperseded(captureTarget)) return null;
        const before = await chrome.tabs.get(tabId).catch(() => null);
        if (!before) return { skip: 'stale', url: '' };
        if (!loopSnapshot && !samePageUrl(captureTarget.expectedUrl, before.url)) {
          return { skip: 'stale', url: before.url };
        }
        if (!before.active) return null;
        const dataUrl = await captureVisibleTabWithRetry(before.windowId, 2).catch(() => null);
        if (!dataUrl) return null;
        const after = await chrome.tabs.get(tabId).catch(() => null);
        if (!after || !after.active) return null;
        // The user already acted on this page, and the tab showed it when the grab started (Chrome
        // keeps painting the old page until the next one renders), so a navigation that committed
        // while the grab was running does not make the frame wrong.
        const leftDuringGrab = after.url !== before.url;
        if (leftDuringGrab && !loopSnapshot && !captureTarget.userInterrupted) return null;
        // In a redirect loop the page context may describe yet another hop; the tab's own data is
        // what was on screen when the frame was taken.
        const useTabData = loopSnapshot || leftDuringGrab;
        const page = useTabData ? { url: before.url, title: before.title } : await getPageContext(tabId, after);
        const frame = {
          dataUrl,
          at: Date.now(),
          url: useTabData ? before.url : after.url,
          title: page.url === (useTabData ? before.url : after.url) ? page.title : after.title || ''
        };
        // Remembered at once, so an action on this page that arrives while the page is being
        // replaced can still use this frame instead of a picture of the next page.
        rememberTabFrame(tabId, frame);
        return frame;
      });
    viewportBufferChain = grab.then(() => {}, () => {});
    const frame = await grab;
    if (frame?.dataUrl) {
      rememberTabFrame(tabId, frame);
      logLine(
        `BUFFER_TRANSITION reason=${reason} url=${shortUrl(frame.url)} title="${frame.title}" ` +
          `settle=${settle?.aborted || (settle?.settled ? 'settled' : 'timeout')} ` +
          `lagMs=${Date.now() - actionAt}`
      );
    }
    return frame;
  })()
    .catch(() => null)
    .finally(() => {
      if (transitionEpoch === capturePipelineEpoch) {
        pendingTransitionBufferCount = Math.max(0, pendingTransitionBufferCount - 1);
      }
      if (captureTarget.interruptRenderWait === interrupt) delete captureTarget.interruptRenderWait;
    });
}

// A newer transition normally replaces an older one (a redirect chain shows only its last page). A
// page the user already interacted with was seen and used, so it is kept even when a later page
// replaces it; only a pipeline reset (-1) drops it regardless.
function transitionSuperseded(target) {
  return Boolean(target?.supersededBy) && !(target.userInterrupted && target.supersededBy > 0);
}

// The page-load shot must not wait past the user's first interaction: the in-page settle script can
// miss it (or keep waiting on background DOM churn), and the frame would then show typed values.
function interruptTransitionWaitForInput(tabId, pageUrl, input) {
  const target = latestTransitionTargetByTab.get(tabId);
  if (!target?.interruptRenderWait || target.loopSnapshot) return false;
  if (target.expectedUrl && pageUrl && !samePageUrl(target.expectedUrl, pageUrl)) return false;
  logLine(`RENDER_SETTLE_USER_INPUT_REPORTED tabId=${tabId} input=${input} url=${shortUrl(pageUrl)}: taking the page-load shot now`);
  target.userInterrupted = true;
  target.interruptRenderWait();
  return true;
}

function captureNow(reason, label, requestedState, modal, target, allowDuringDrain = false) {
  if (isMobileMode(requestedState)) return Promise.resolve();
  if (captureDrainInProgress && !allowDuringDrain) return captureChain;
  const captureTarget = target ? { ...target } : {};
  prepareNewTabLinkTarget(captureTarget, reason);
  const ownsResultingNavigation = USER_ACTION_REASONS.has(reason);
  if (ownsResultingNavigation) pendingUserActionCaptures.add(captureTarget);
  const actionAt = captureActionTime(captureTarget.actionAt);
  const requestSequence = ++captureRequestSequence;
  if (PAGE_TRANSITION_REASONS.has(reason) && Number.isSafeInteger(captureTarget.tabId)) {
    unsettledTransitionByTab.set(captureTarget.tabId, {
      requestSequence,
      expectedUrl: captureTarget.expectedUrl || '',
      at: Date.now()
    });
  }
  const finishUnsettledTransition = () => {
    if (unsettledTransitionByTab.get(captureTarget.tabId)?.requestSequence === requestSequence) {
      unsettledTransitionByTab.delete(captureTarget.tabId);
    }
  };  if (captureTarget.dialogGrace && Number.isSafeInteger(captureTarget.tabId)) {
    const graceKey = actionKey(captureTarget.tabId, captureTarget.actionAt);
    if (cancelledActionKeys.delete(graceKey)) {
      captureTarget.cancelled = true;
    } else {
      captureTarget.dialogGraceKey = graceKey;
      captureTarget.dialogGraceWait = new Promise((resolve) => {
        captureTarget.resolveDialogGrace = resolve;
      });
      pendingDialogGraceTargets.set(graceKey, captureTarget);
    }
  }
  const prebufferLimit = Math.min(
    MAX_PREBUFFERED_CAPTURE_FRAMES,
    currentMemoryStatus().maxPrebufferedCaptureFrames
  );
  // Action frames must be taken at action time even when the queue is backed up - that is exactly
  // when a later live grab would show the wrong page. bufferActionViewport caps in-flight grabs itself.
  const shouldPrebufferViewportCapture =
    ACTION_FRAME_REASONS.has(reason) || pendingCaptureCount < MAX_PENDING_VIEWPORT_BUFFERS;
  if (Number.isSafeInteger(captureTarget.tabId)) {
    const previous = latestTransitionTargetByTab.get(captureTarget.tabId);
    if (PAGE_TRANSITION_REASONS.has(reason)) {
      const now = Date.now();
      const chain = transitionChainByTab.get(captureTarget.tabId);
      if (chain && now - chain.lastAt <= TRANSITION_CHAIN_GAP_MS) {
        chain.lastAt = now;
        chain.count += 1;
      } else {
        transitionChainByTab.set(captureTarget.tabId, { startedAt: now, lastAt: now, count: 1 });
      }
      const activeChain = transitionChainByTab.get(captureTarget.tabId);
      if (previous) previous.supersededBy = requestSequence;
      if (
        now - activeChain.startedAt >= TRANSITION_CHAIN_SNAPSHOT_MS &&
        activeChain.count >= TRANSITION_CHAIN_MIN_HOPS
      ) {
        captureTarget.loopSnapshot = true;
        // The URL keeps changing, so whatever the tab shows is the evidence; nothing to match against.
        captureTarget.expectedUrl = '';
        captureTarget.expectedTitle = '';
        logLine(
          `TRANSITION_LOOP_SNAPSHOT #${requestSequence} ${reason} transitions=${activeChain.count} ` +
            `overMs=${now - activeChain.startedAt}: capturing the page as shown instead of waiting for it to settle`
        );
        // Not registered as the latest transition, so the loop cannot supersede this snapshot.
        latestTransitionTargetByTab.delete(captureTarget.tabId);
        transitionChainByTab.set(captureTarget.tabId, { startedAt: now, lastAt: now, count: 0 });
      } else {
        latestTransitionTargetByTab.set(captureTarget.tabId, captureTarget);
      }
    } else {
      latestTransitionTargetByTab.delete(captureTarget.tabId);
      transitionChainByTab.delete(captureTarget.tabId);
    }
    previous?.interruptRenderWait?.();
  } else if (!PAGE_TRANSITION_REASONS.has(reason)) {
    for (const previous of latestTransitionTargetByTab.values()) previous.interruptRenderWait?.();
    latestTransitionTargetByTab.clear();
    transitionChainByTab.clear();
  }
  const shouldPrebufferScreenCapture = pendingCaptureCount < prebufferLimit;
  const captureState = requestedState
    ? Promise.resolve(requestedState)
    : recoverRecordingSession(captureTarget.tabId);
  const bufferedViewportFrame = PAGE_TRANSITION_REASONS.has(reason)
    ? bufferTransitionViewport(captureState, captureTarget, reason, actionAt)
    : shouldPrebufferViewportCapture
      ? bufferActionViewport(captureState, captureTarget, reason)
      : Promise.resolve(null);
  const bufferedScreenFrame = captureTarget.bufferedScreenFrameId
    ? Promise.resolve({ frameId: captureTarget.bufferedScreenFrameId })
    : shouldPrebufferScreenCapture
      ? captureState.then((state) => {
        if (
          state.settings.captureMode !== 'screen' ||
          !state.streamActive ||
          state.screenShareStatus !== 'healthy' ||
          PAGE_TRANSITION_REASONS.has(reason)
        ) return null;
        return askScreen('SCREEN_BUFFER_CAPTURE').then((frame) => (frame?.frameId ? { ...frame, at: Date.now() } : frame));
      })
      : Promise.resolve(null);
  pendingCaptureCount += 1;
  const pipelineEpoch = capturePipelineEpoch;
  // Screen frames include DevTools and browser chrome, so the tab's own pixels are what lets the
  // image worker find where the page sits inside the shared screen, and what Clean Document shows.
  // One grab serves both. Page transitions are grabbed once the live screen frame is taken instead.
  const tabViewportForScreen = captureState
    .then((state) => {
      if (state.settings.captureMode !== 'screen') return null;
      const windowId = Number.isSafeInteger(captureTarget.windowId) ? captureTarget.windowId : state.windowId;
      if (!Number.isSafeInteger(windowId)) return null;
      const needsReference = Boolean(captureTarget.highlight) && ACTION_FRAME_REASONS.has(reason);
      const needsClean = Boolean(state.settings.cleanDocument) && !PAGE_TRANSITION_REASONS.has(reason);
      if (!needsReference && !needsClean) return null;
      if (!needsReference && currentMemoryStatus().level === 'high') {
        logLine(`CLEAN_VIEWPORT_SKIPPED #${requestSequence} reason=memory-pressure`);
        return null;
      }
      return captureVisibleTabWithRetry(windowId, 2);
    })
    .catch(() => null);
  const highlightReference = captureTarget.highlight && ACTION_FRAME_REASONS.has(reason)
    ? tabViewportForScreen
    : Promise.resolve(null);
  // The shared-screen frame is taken now, so the title and URL on its header must be read now too;
  // a queued capture would otherwise label the old page's pixels with the page it navigated to.
  const screenActionPage = ACTION_FRAME_REASONS.has(reason) && Number.isSafeInteger(captureTarget.tabId)
    ? captureState
      .then(async (state) => {
        if (state.settings.captureMode !== 'screen') return null;
        const tab = await chrome.tabs.get(captureTarget.tabId).catch(() => null);
        if (!tab) return null;
        const page = await getPageContext(tab.id, tab);
        const actionUrl = captureTarget.pageUrl;
        if (!page?.url || (actionUrl && !samePageUrl(actionUrl, page.url))) return null;
        return { title: page.title, documentTitle: page.documentTitle || '', url: page.url };
      })
      .catch(() => null)
    : Promise.resolve(null);

  // Add the task to the queue before any asynchronous state recovery. This preserves the order in
  // which page actions arrive, rather than the order in which storage reads happen to complete.
  captureChain = captureChain
    .then(async () => {
      if (pipelineEpoch !== capturePipelineEpoch) {
        logLine(`CAPTURE_DROPPED_OLD_SESSION #${requestSequence} ${reason}${label ? ` "${label}"` : ''}`);
        return null;
      }
      const state = await captureState;
      if (!state.recording || state.paused) return state;
      if (captureTarget.dialogGraceWait && !captureTarget.cancelled) {
        const remainingGraceMs = actionAt + DIALOG_GRACE_WAIT_MS - Date.now();
        if (remainingGraceMs > 0) await Promise.race([captureTarget.dialogGraceWait, delay(remainingGraceMs)]);
      }
      if (captureTarget.dialogGraceKey) pendingDialogGraceTargets.delete(captureTarget.dialogGraceKey);
      if (captureTarget.cancelled) {
        logLine(
          `CAPTURE_CANCELLED #${requestSequence} ${reason}${label ? ` "${label}"` : ''} ` +
            `(the click opened a dialog; the dialog capture replaces this step)`
        );
        return state;
      }
      const bufferedFrame = await bufferedScreenFrame;
      if (captureTarget.preexistingNewTab) {
        const tab = await chrome.tabs.get(captureTarget.tabId).catch(() => captureTarget.preexistingNewTab);
        await trackAndFocusNewTab(state, tab);
      }
      const captureRequest = createCaptureRequest(
        reason,
        label,
        state,
        modal,
        captureTarget,
        actionAt,
        requestSequence
      );
      captureRequest.bufferedScreenFrameId = bufferedFrame?.frameId || null;
      captureRequest.bufferedScreenFrameAt = bufferedFrame?.at || 0;
      captureRequest.highlightReferenceDataUrl = await highlightReference;
      captureRequest.cleanViewportDataUrl = captureRequest.settings.cleanDocument &&
        captureRequest.settings.captureMode === 'screen' && !PAGE_TRANSITION_REASONS.has(reason)
        ? await tabViewportForScreen
        : null;
      captureRequest.screenActionPage = captureRequest.bufferedScreenFrameId ? await screenActionPage : null;
      // A superseded transition is dropped in performCapture; don't hold the queue for its frame.
      const bufferedViewport =
        PAGE_TRANSITION_REASONS.has(reason) && transitionSuperseded(captureTarget) ? null : await bufferedViewportFrame;
      captureRequest.transitionSkip = bufferedViewport?.skip || '';
      captureRequest.transitionSkipUrl = bufferedViewport?.skip ? bufferedViewport.url : '';
      captureRequest.bufferedViewportDataUrl = bufferedViewport?.dataUrl || null;
      captureRequest.bufferedViewportUrl = bufferedViewport?.dataUrl ? bufferedViewport.url : '';
      captureRequest.bufferedViewportTitle = bufferedViewport?.dataUrl ? bufferedViewport.title : '';
      captureRequest.bufferedViewportAt = bufferedViewport?.dataUrl ? bufferedViewport.at || 0 : 0;
      logCaptureRequest(requestSequence, captureRequest);
      const longCaptureLikely = captureRequest.settings.fullPage && FULL_PAGE_REASONS.has(reason);
      const captureWatchdogMs =
        longCaptureLikely
          ? FULL_PAGE_CAPTURE_QUEUE_WATCHDOG_MS
          : CAPTURE_QUEUE_WATCHDOG_MS;
      let watchdogTimer;
      try {
        const result = await Promise.race([
          performCapture(captureRequest),
          new Promise((resolve) => {
            watchdogTimer = setTimeout(() => resolve(QUEUE_WATCHDOG_TOKEN), captureWatchdogMs);
          })
        ]);
        if (result === QUEUE_WATCHDOG_TOKEN) {
          logLine(
            `QUEUE_WATCHDOG ${reason}${label ? ` "${label}"` : ''} exceeded ${captureWatchdogMs}ms, moving on`
          );
          await clearFullPageProgress(captureRequest.target.tabId);
        }
      } finally {
        clearTimeout(watchdogTimer);
        finishUnsettledTransition();
      }
    })
    .catch(async (error) => {
      finishUnsettledTransition();
      if (pipelineEpoch !== capturePipelineEpoch) {
        logLine(`CAPTURE_ERROR_OLD_SESSION ${reason}: ${error?.message || error}`);
        return;
      }
      if (isTabAccessDenied(error)) {
        logLine(`CAPTURE_SKIPPED ${reason}${label ? ` "${label}"` : ''}: ${error.message}`);
        await flushLog();
        const state = await getState();
        await clearFullPageProgress(captureTarget.tabId ?? state.tabId);
        if (state.recording) {
          await setState({
            lastError: 'Capture skipped: JShotz needs access to the current page. Open the JShotz popup on that page, then continue recording.'
          });
        }
        return;
      }
      if (needsFolderReconnect(error)) {
        logLine(`FOLDER_ACCESS_NEEDED ${reason}${label ? ` "${label}"` : ''}: ${error.message}`);
        await flushLog();
        const state = await getState();
        await clearFullPageProgress(captureTarget.tabId ?? state.tabId);
        if (state.recording) {
          await setState({ folderAccessNeeded: true, lastError: error.message });
        }
        return;
      }
      const errorName = error?.name || 'Error';
      const errorMessage = error?.message || String(error || 'Unknown capture error');
      const errorStack = typeof error?.stack === 'string'
        ? error.stack.split(/\r?\n/).slice(0, 4).join(' <- ').slice(0, 1200)
        : '';
      logLine(
        `ERROR ${reason}${label ? ` "${label}"` : ''}: ${errorName}: ${errorMessage}` +
          `${errorStack ? ` stack=${errorStack}` : ''}`
      );
      await flushLog();
      // A readback failure is Chrome failing to read the window, not a JShotz fault; it must not
      // pile up in the extension's Errors page, but the user does need to know a step is missing.
      const readbackFailure = isCaptureReadbackFailure(error);
      if (readbackFailure) {
        console.warn('Screenshot skipped:', errorMessage);
      } else {
        console.error('Capture failed:', errorName, errorMessage, errorStack || error);
      }
      const state = await getState();
      await clearFullPageProgress(captureTarget.tabId ?? state.tabId);
      await setState({
        folderAccessNeeded: needsFolderReconnect(error),
        lastError: readbackFailure
          ? 'A screenshot was skipped because Chrome could not read the tab image ("image readback failed"). ' +
            'Keep the Chrome window visible (not minimized or covered), then repeat the step.'
          : `Capture failed: ${errorMessage}`
      });
    })
    .finally(() => {
      if (ownsResultingNavigation) pendingUserActionCaptures.delete(captureTarget);
      if (
        captureTarget.dialogGraceKey &&
        pendingDialogGraceTargets.get(captureTarget.dialogGraceKey) === captureTarget
      ) {
        pendingDialogGraceTargets.delete(captureTarget.dialogGraceKey);
      }
      if (latestTransitionTargetByTab.get(captureTarget.tabId) === captureTarget) {
        latestTransitionTargetByTab.delete(captureTarget.tabId);
      }
      pendingCaptureCount = pipelineEpoch === capturePipelineEpoch
        ? Math.max(0, pendingCaptureCount - 1)
        : pendingCaptureCount;
      if (captureTarget.bufferedScreenFrameId) {
        askScreen('SCREEN_FRAME_PROCESSED', { frameId: captureTarget.bufferedScreenFrameId });
      } else {
        bufferedScreenFrame.then((frame) => {
          if (frame?.frameId) {
            askScreen('SCREEN_DISCARD_BUFFERED', { frameId: frame.frameId }).then((result) => {
              if (result?.discarded) logLine(`SCREEN_FRAME_DISCARDED ${reason} (capture did not use it)`);
            }, () => {});
          }
        }, () => {});
      }
      if (pendingCaptureCount === 0 && queuedInterimOutputRequest && !interimOutputRunning) {
        startInterimOutputWorker();
      }
    });
  return captureChain;
}

async function captureDevToolsAfterPopupCloses(state) {
  const returnToStandby = state.settings.captureMode !== 'screen';
  await askScreen('SCREEN_SET_ACTIVE', { active: true });
  try {
    const buffered = await askScreen('SCREEN_BUFFER_CAPTURE_DELAYED', {
      delayMs: DEVTOOLS_POPUP_CLOSE_GRACE_MS
    });
    if (!buffered?.frameId) {
      return setState({
        lastError: buffered?.error || 'Screen + DevTools capture is no longer available.'
      });
    }
    await captureNow('devtools-panel', undefined, { ...state, streamActive: true }, undefined, {
      tabId: state.tabId,
      windowId: state.windowId,
      actionAt: Date.now(),
      bufferedScreenFrameId: buffered.frameId
    });
    return getState();
  } finally {
    if (returnToStandby) await askScreen('SCREEN_SET_ACTIVE', { active: false });
  }
}

// "Failed to capture tab: image readback failed" is a transient compositor/GPU error - the frame
// simply was not readable at that instant (mid-paint, tab backgrounded, GPU process recycling).
// A short retry recovers it; without one, an otherwise valid screenshot is lost.
const CAPTURE_RETRY_DELAYS_MS = [150, 400, 900, 1500];

function isCaptureReadbackFailure(error) {
  return /image readback failed|failed to capture tab/i.test(String(error?.message || error || ''));
}

// captureVisibleTab reads the window's composited output, which fails while the window is covered,
// minimized or the GPU is busy. The debugger screenshot renders the page itself, so it still works.
async function captureTabViaDebugger(tabId) {
  if (!HAS_DEBUGGER || !Number.isSafeInteger(tabId)) return null;
  if (debuggerTabId !== null && debuggerTabId !== tabId) return null;
  const wasAttached = debuggerTabId === tabId;
  if (!(await attachDebugger(tabId))) return null;
  try {
    const result = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', { format: 'png' });
    return result?.data ? screenshotDataUrl(result.data, 'png') : null;
  } catch {
    return null;
  } finally {
    if (!wasAttached) await detachDebugger();
  }
}

function isTabAccessDenied(error) {
  const message = String(error?.message || error || '');
  return (
    /activeTab['"]?\s+permission is not in effect/i.test(message) ||
    /must request permission to access this host/i.test(message) ||
    /cannot access contents of url/i.test(message)
  );
}

async function captureVisibleTabWithRetry(windowId, maxRetries = CAPTURE_RETRY_DELAYS_MS.length) {
  let lastError = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
    } catch (error) {
      lastError = error;
      // Retrying cannot restore a revoked activeTab grant or a denied host permission.
      if (isTabAccessDenied(error)) break;
      const wait = attempt < maxRetries ? CAPTURE_RETRY_DELAYS_MS[attempt] : undefined;
      if (wait === undefined) break;
      await delay(wait);
    }
  }
  throw lastError;
}

const SCREEN_CAPTURE_RETRIES = 3;
const SCREEN_CAPTURE_RETRY_DELAY_MS = 350;

function hasConfirmedScreenShare(state) {
  return Boolean(
    state?.streamActive &&
      state?.screenShareStatus === 'healthy'
  );
}

function screenPingMatchesState(state, screen) {
  if (!screen?.ok || screen.healthy === false) return false;
  if (!state?.screenShareId || !screen.shareId) return false;
  return screen.shareId === state.screenShareId;
}

const SCREEN_PING_ATTEMPTS = 4;
const SCREEN_PING_RETRY_MS = 400;

// The helper is a minimized window that Chrome may throttle while the browser is busy (a new tab
// or window opening, for instance), so one missing answer is not evidence that the share is gone.
// Only a definite answer - a dead track, no stream, a different share - or a helper window that
// no longer exists means the handle is lost.
async function pingScreenShare(state) {
  let screen = null;
  for (let attempt = 0; attempt < SCREEN_PING_ATTEMPTS; attempt += 1) {
    screen = await askScreen('SCREEN_PING').catch(() => null);
    if (typeof screen?.ok === 'boolean') break;
    if (attempt < SCREEN_PING_ATTEMPTS - 1) await delay(SCREEN_PING_RETRY_MS);
  }
  if (typeof screen?.ok === 'boolean') return { screen, answered: true };
  let helperExists = false;
  if (Number.isSafeInteger(state?.screenWindowId)) {
    helperExists = Boolean(await chrome.windows.get(state.screenWindowId).catch(() => null));
  }
  return { screen, answered: false, helperExists };
}

function pingShowsShareHeld(state, ping) {
  if (!ping.answered) return Boolean(ping.helperExists);
  const { screen } = ping;
  return Boolean(
    screen.ok && screen.trackLive !== false && state.screenShareId && screen.shareId === state.screenShareId
  );
}

// The helper still holds the selected stream, even if the latest frame was blank or unstable.
async function screenShareStillHeld(state) {
  if (!hasConfirmedScreenShare(state)) return false;
  return pingShowsShareHeld(state, await pingScreenShare(state));
}

function screenMessageMatchesState(state, message) {
  if (message?.source !== 'screen-window' || !state?.screenShareId) return false;
  const messageShareId = message.shareId || message.diagnostics?.shareId;
  return typeof messageShareId === 'string' && messageShareId === state.screenShareId;
}

// Clean Document needs the tab's own viewport next to each shared-screen frame. Frames taken at
// action time bring theirs along; a live frame (a page transition, or a capture nothing buffered
// for) is paired with a grab made right after it.
async function grabCleanViewportBesideScreen(captureRequest, tab) {
  if (
    !captureRequest.settings.cleanDocument ||
    captureRequest.cleanViewportDataUrl ||
    (captureRequest.bufferedScreenFrameId && !PAGE_TRANSITION_REASONS.has(captureRequest.reason)) ||
    !Number.isSafeInteger(tab?.windowId) ||
    currentMemoryStatus().level === 'high'
  ) return;
  captureRequest.cleanViewportDataUrl = await captureVisibleTabWithRetry(tab.windowId, 2).catch(() => null);
}

async function grabPngDataUrl(captureRequest, tab) {
  // Once the action frame exists it stays authoritative. Falling back to a live frame here would
  // illustrate the action with whichever page the queue has since caught up to.
  if (captureRequest.bufferedViewportDataUrl) {
    const urlMatch = captureRequest.expectedUrl
      ? samePageUrl(captureRequest.expectedUrl, captureRequest.bufferedViewportUrl)
      : 'n/a';
    logLine(
      `GRAB_PNG #${captureRequest.requestSequence} source=buffered-viewport urlMatch=${urlMatch} ` +
        `url=${shortUrl(captureRequest.bufferedViewportUrl)}`
    );
    return captureRequest.bufferedViewportDataUrl;
  }
  const isScreenCapture = captureRequest.settings.captureMode === 'screen';
  const currentState = isScreenCapture ? await getState() : null;
  // Screen capture failures never lose the action: the tab is captured instead while the user is
  // prompted to share the screen again.
  let screenFailure = '';
  if (isScreenCapture && !hasConfirmedScreenShare(currentState)) {
    screenFailure = 'no healthy screen share is active';
    await notifyScreenShareNeeded(
      'A screenshot was captured from the browser tab because no healthy screen share is active.',
      { missedCapture: true }
    );
  }

  let bufferedScreenError = '';
  if (!screenFailure && captureRequest.bufferedScreenFrameId) {
    const buffered = await askScreen('SCREEN_TAKE_BUFFERED', {
      frameId: captureRequest.bufferedScreenFrameId
    });
    if (buffered?.dataUrl) {
      logLine(`GRAB_PNG #${captureRequest.requestSequence} source=buffered-screen`);
      return buffered.dataUrl;
    }
    bufferedScreenError = buffered?.error || '';
    console.warn('Buffered screen frame unavailable, using the live screen capture:', buffered?.error);
  }
  if (isScreenCapture && !screenFailure) {
    let result = await askScreen('SCREEN_CAPTURE');
    // A blank or late frame is transient while the helper still holds the stream, so retry before
    // falling back; the share itself is never discarded for a single failed frame.
    for (let retry = 0; !result?.dataUrl && retry < SCREEN_CAPTURE_RETRIES; retry += 1) {
      if (!(await screenShareStillHeld(await getState()))) break;
      await new Promise((resolve) => setTimeout(resolve, SCREEN_CAPTURE_RETRY_DELAY_MS));
      result = await askScreen('SCREEN_CAPTURE');
      if (result?.dataUrl) logLine(`GRAB_PNG #${captureRequest.requestSequence} screen-retry=${retry + 1}`);
    }
    if (result?.dataUrl) {
      logLine(`GRAB_PNG #${captureRequest.requestSequence} source=live-screen`);
      await grabCleanViewportBesideScreen(captureRequest, tab);
      return result.dataUrl;
    }
    screenFailure = result?.error || bufferedScreenError || 'the shared frame is unavailable';
    if (await screenShareStillHeld(await getState())) {
      logLine(`SCREEN_CAPTURE_FRAME_FAILED #${captureRequest.requestSequence} share=kept error=${screenFailure}`);
    } else {
      await markScreenUnavailable(
        `Screen capture stopped (${screenFailure}). Select Entire Screen again; screenshots are taken from the browser tab until then.`,
        result?.diagnostics || null,
        'capture-failed'
      );
    }
  }
  if (screenFailure) {
    captureRequest.tabFallbackFromScreen = true;
    logLine(`GRAB_PNG #${captureRequest.requestSequence} source=tab-fallback reason=${screenFailure}`);
  }
  logLine(`GRAB_PNG #${captureRequest.requestSequence} source=live-tab-capture`);
  // The reminder banner and the floating clipboard button must not end up in the evidence.
  if (!screenShareAlertShown && !pageClipboardTabIds.includes(tab?.id)) return captureTabFrame(captureRequest, tab);
  await chrome.tabs.sendMessage(tab.id, { type: 'SCREEN_SHARE_ALERT_VISIBILITY', hidden: true }).catch(() => null);
  try {
    return await captureTabFrame(captureRequest, tab);
  } finally {
    chrome.tabs.sendMessage(tab.id, { type: 'SCREEN_SHARE_ALERT_VISIBILITY', hidden: false }).catch(() => null);
  }
}

const CAMERA_SCREENSHOT_TITLE = 'Manual screenshot (Camera)';

// The floating Camera button: a hand-taken shot of what is visible now. A live, healthy screen share
// (Screen/DevTools mode) is used so DevTools shows; otherwise the visible tab. JShotz overlays are
// hidden for the shot. Works while automatic capture is paused.
async function grabCameraScreenshot(state, tab) {
  const hide = (hidden) => chrome.tabs.sendMessage(tab.id, { type: 'SCREEN_SHARE_ALERT_VISIBILITY', hidden }).catch(() => null);
  await hide(true);
  try {
    // Let the page repaint without the overlays before the frame is taken.
    await new Promise((resolve) => setTimeout(resolve, 120));
    if (!isMobileMode(state) && state.settings.captureMode === 'screen' && hasConfirmedScreenShare(state) &&
        (await screenShareStillHeld(state))) {
      const result = await askScreen('SCREEN_CAPTURE').catch(() => null);
      if (result?.dataUrl) return { dataUrl: result.dataUrl, source: 'screen' };
      logLine(`CAMERA_SCREEN_FRAME_UNAVAILABLE error=${result?.error || 'no frame'} fallback=tab`);
    }
    const dataUrl = await captureTabFrame({ requestSequence: 'camera' }, tab);
    if (!dataUrl) throw new Error('The visible screen could not be captured.');
    return { dataUrl, source: 'tab' };
  } finally {
    await hide(false);
  }
}

async function captureTabFrame(captureRequest, tab) {
  try {
    return await captureVisibleTabWithRetry(tab.windowId);
  } catch (error) {
    if (!isCaptureReadbackFailure(error)) throw error;
    logLine(`CAPTURE_READBACK_FALLBACK #${captureRequest.requestSequence} error=${error.message}`);
    const dataUrl = await captureTabViaDebugger(tab.id);
    if (!dataUrl) throw error;
    logLine(`GRAB_PNG #${captureRequest.requestSequence} source=debugger-fallback`);
    return dataUrl;
  }
}

async function markScreenUnavailable(message, diagnostics = null, reason = 'screen-unavailable') {
  const state = await getState();
  if (!state.recording || isMobileMode(state)) return state;
  const activeScreenMode = state.settings.captureMode === 'screen' || state.settings.devToolsCaptureRequested;
  const screenDiagnostics = sanitizeScreenDiagnostics(diagnostics) || state.screenDiagnostics;
  const next = await setState({
    streamActive: false,
    screenShareStatus: activeScreenMode ? 'recovery-required' : state.screenShareStatus,
    screenShareId: null,
    screenDiagnostics,
    // Outside Screen mode there is nothing to report, and writing back the value read above could
    // overwrite a message set by something else in the meantime.
    ...(activeScreenMode ? { lastError: message } : {})
  });
  screenDiagnosticLog(reason, screenDiagnostics);
  logLine(`SCREEN_RECOVERY_REQUIRED reason=${reason} message=${message}`);
  if (activeScreenMode && Number.isSafeInteger(state.screenWindowId)) {
    await restoreScreenWindow(state.screenWindowId);
    screenHelperRaisedAt = Date.now();
    // The helper keeps its last "Sharing…" text unless told otherwise, which hides why it reappeared.
    await askScreen('SCREEN_SHOW_STATUS', { text: message, kind: 'error' });
  }
  if (activeScreenMode) await notifyScreenShareNeeded(message);
  return next;
}

async function acceptHealthyScreenShare(message) {
  const state = await getState();
  if (!state.recording || isMobileMode(state) || !isHealthyScreenReady(message)) {
    if (message?.source === 'screen-window') {
      screenDiagnosticLog('screen-ready-rejected', message?.diagnostics || null);
    }
    return { accepted: false, state };
  }

  const next = await setState({
    ...screenSharePatch(message),
    // The "share this window" instruction is answered once the share is healthy.
    ...(state.screenShareTarget ? { modeNotice: null } : {})
  });
  screenDiagnosticLog('screen-ready', next.screenDiagnostics);
  logLine(
    `SCREEN_SHARE_READY id=${message.shareId} surface=${message.displaySurface || 'unknown'} ` +
      `mode=${next.settings.captureMode}`
  );
  await askScreen('SCREEN_SET_ACTIVE', { active: next.settings.captureMode === 'screen' });
  await minimizeScreenWindow(next.screenWindowId);
  if (Number.isSafeInteger(next.screenWindowId)) await closeStrayScreenWindows(next.screenWindowId);
  await updateBadge(next).catch(() => {});
  return { accepted: true, state: next };
}

async function grabSettledTransitionFrame(captureRequest, tab, firstDataUrl) {
  if (!PAGE_TRANSITION_REASONS.has(captureRequest.reason)) return firstDataUrl;
  // The buffered frame was already taken after the render wait; a second grab would only return it again.
  if (captureRequest.bufferedViewportDataUrl) return firstDataUrl;
  await ensureOffscreen();
  const firstScore = await askOffscreen('OFFSCREEN_SCORE_CAPTURE', { dataUrl: firstDataUrl });
  await delay(800);
  if (!(await isCaptureRequestActive(captureRequest))) return firstDataUrl;
  const secondDataUrl = await grabPngDataUrl(captureRequest, tab);
  const secondScore = await askOffscreen('OFFSCREEN_SCORE_CAPTURE', { dataUrl: secondDataUrl });
  const firstRatio = Number(firstScore?.paintedRatio) || 0;
  const secondRatio = Number(secondScore?.paintedRatio) || 0;
  if (secondRatio + 0.01 < firstRatio * 0.7) {
    logLine(`TRANSITION_FRAME #${captureRequest.requestSequence} kept=first firstRatio=${firstRatio.toFixed(3)} secondRatio=${secondRatio.toFixed(3)} reason=${captureRequest.reason}`);
    return firstDataUrl;
  }
  logLine(`TRANSITION_FRAME #${captureRequest.requestSequence} kept=second firstRatio=${firstRatio.toFixed(3)} secondRatio=${secondRatio.toFixed(3)} reason=${captureRequest.reason}`);
  return secondDataUrl;
}

// Navigation and title events often arrive before a client-rendered application has painted its
// real content. Wait for a bounded period of page activity to go quiet before recording them.
const RENDER_SETTLE_REASONS = new Set([
  'start',
  'link',
  'modal-link',
  'navigation',
  'url-change',
  'title-change',
  'refresh',
  'history-navigation',
  'typed-navigation'
]);
const RENDER_SETTLE_MIN_WAIT_MS = 900;
const RENDER_SETTLE_TITLE_MIN_WAIT_MS = 1800;
const RENDER_SETTLE_QUIET_MS = 700;
// Pages with constant background DOM churn (analytics, animated widgets) never go quiet; once the
// visible layout has not changed for this long the page counts as rendered anyway.
const RENDER_SETTLE_STABLE_LAYOUT_MS = 1500;
const RENDER_SETTLE_MAX_WAIT_MS = 9000;
const RENDER_SETTLE_TITLE_MAX_WAIT_MS = 12000;
const RENDER_SETTLE_POLL_MS = 120;
// Some applications keep a spinner/aria-busy element visible permanently. After this grace period
// a quiet DOM counts as rendered even if a busy indicator is still present.
const RENDER_SETTLE_BUSY_GRACE_MS = 2500;
// With other captures waiting, a long settle delays every one of them; cap it so the queue drains.
const RENDER_SETTLE_BACKLOG_MAX_WAIT_MS = 3500;
// A loaded page (DOM parsed, images done, no spinner) whose DOM keeps churning (clocks, polling,
// animations) never goes quiet; after this long it is as rendered as it gets.
const RENDER_SETTLE_VISUAL_READY_MS = 4000;

function renderSettleOptions(reason, backlog = 0) {
  if (!RENDER_SETTLE_REASONS.has(reason)) return null;
  const titleChange = reason === 'title-change';
  const maxWaitMs = titleChange ? RENDER_SETTLE_TITLE_MAX_WAIT_MS : RENDER_SETTLE_MAX_WAIT_MS;
  return {
    reason,
    minWaitMs: titleChange ? RENDER_SETTLE_TITLE_MIN_WAIT_MS : RENDER_SETTLE_MIN_WAIT_MS,
    quietMs: RENDER_SETTLE_QUIET_MS,
    stableLayoutMs: RENDER_SETTLE_STABLE_LAYOUT_MS,
    maxWaitMs: backlog > 0 ? Math.min(maxWaitMs, RENDER_SETTLE_BACKLOG_MAX_WAIT_MS) : maxWaitMs,
    busyGraceMs: RENDER_SETTLE_BUSY_GRACE_MS,
    visualReadyMs: RENDER_SETTLE_VISUAL_READY_MS,
    pollMs: RENDER_SETTLE_POLL_MS
  };
}

// executeScript never settles when its document is torn down by a navigation, which previously
// froze the whole capture queue until the watchdog fired.
function withTimeout(promise, ms, fallback) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

const RENDER_SETTLE_URL_POLL_MS = 250;
const PAGE_SCRIPT_TIMEOUT_MS = 2500;

// Resolves once the tab has left expectedUrl (or closed), so a render wait on a redirect page ends
// as soon as the redirect happens instead of running against a dead document.
function watchTabLeavesUrl(tabId, expectedUrl) {
  let timer;
  let disposed = false;
  const promise = new Promise((resolve) => {
    if (!expectedUrl) return;
    const poll = async () => {
      if (disposed) return;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (disposed) return;
      if (!tab) return resolve({ aborted: 'tab-closed', url: '' });
      if (tab.url && !samePageUrl(expectedUrl, tab.url)) return resolve({ aborted: 'url-changed', url: tab.url });
      timer = setTimeout(poll, RENDER_SETTLE_URL_POLL_MS);
    };
    timer = setTimeout(poll, RENDER_SETTLE_URL_POLL_MS);
  });
  return {
    promise,
    dispose() {
      disposed = true;
      clearTimeout(timer);
    }
  };
}

async function waitForRenderedPage(tabId, reason, backlog = 0, { expectedUrl = '', interrupted = null } = {}) {
  const options = renderSettleOptions(reason, backlog);
  if (!options) return null;

  const urlWatch = watchTabLeavesUrl(tabId, expectedUrl);
  const settled = chrome.scripting
    .executeScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [options],
      func: async ({ minWaitMs, quietMs, stableLayoutMs, maxWaitMs, busyGraceMs, visualReadyMs, pollMs }) => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const startedAt = performance.now();
        let lastActivityAt = startedAt;
        let lastLayoutChangeAt = startedAt;
        let userInput = '';
        let previousSignature = '';
        let previousResourceCount = performance.getEntriesByType('resource').length;
        let fontsReady = !document.fonts?.ready;
        const noteActivity = () => {
          lastActivityAt = performance.now();
        };
        // Once the user starts interacting, the page is already on screen; waiting longer would only
        // record their typing/clicks on top of the page-load shot.
        const inputEvents = ['pointerdown', 'mousedown', 'touchstart', 'keydown', 'wheel'];
        const noteInput = (event) => {
          if (event.isTrusted && !userInput) userInput = event.type;
        };
        for (const type of inputEvents) window.addEventListener(type, noteInput, { capture: true, passive: true });
        const mutationObserver = new MutationObserver(noteActivity);
        mutationObserver.observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true
        });

        let resourceObserver = null;
        try {
          if (typeof PerformanceObserver === 'function') {
            resourceObserver = new PerformanceObserver(noteActivity);
            resourceObserver.observe({ type: 'resource', buffered: false });
          }
        } catch {
          resourceObserver = null;
        }
        if (!fontsReady) {
          Promise.resolve(document.fonts.ready)
            .catch(() => {})
            .then(() => {
              fontsReady = true;
              noteActivity();
            });
        }

        const isVisible = (element) => {
          const rect = element.getBoundingClientRect();
          if (rect.width < 2 || rect.height < 2) return false;
          const style = getComputedStyle(element);
          return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
        };
        const hasBusyIndicator = () => {
          const selectors = [
            '[aria-busy="true"]',
            '[role="progressbar"]',
            '[class*="spinner" i]',
            '[class*="loading" i]',
            '[class*="loader" i]'
          ].join(',');
          return [...document.querySelectorAll(selectors)].some(isVisible);
        };
        const signature = () => {
          const root = document.documentElement;
          const body = document.body;
          const images = [...document.images];
          const incompleteImages = images.filter((image) => !image.complete).length;
          return {
            value: [
              document.readyState,
              root.scrollWidth,
              root.scrollHeight,
              root.clientWidth,
              root.clientHeight,
              body?.childElementCount || 0,
              body?.textContent?.length || 0,
              images.length,
              incompleteImages,
              hasBusyIndicator() ? 1 : 0
            ].join('|'),
            incompleteImages,
            busy: hasBusyIndicator()
          };
        };

        let current = signature();
        try {
          while (performance.now() - startedAt < maxWaitMs) {
            const resourceCount = performance.getEntriesByType('resource').length;
            if (resourceCount !== previousResourceCount) {
              previousResourceCount = resourceCount;
              noteActivity();
            }
            current = signature();
            if (previousSignature && current.value !== previousSignature) {
              noteActivity();
              lastLayoutChangeAt = performance.now();
            }
            previousSignature = current.value;

            const elapsedMs = performance.now() - startedAt;
            const busyBlocking = current.busy && elapsedMs < busyGraceMs;
            const ready = document.readyState !== 'loading' && fontsReady && !current.incompleteImages && !busyBlocking;
            if (userInput && document.readyState !== 'loading') {
              return { settled: true, waitedMs: Math.round(elapsedMs), busy: current.busy, userInput };
            }
            const now = performance.now();
            if (ready && elapsedMs >= minWaitMs && now - lastActivityAt >= quietMs) {
              return { settled: true, waitedMs: Math.round(elapsedMs), busy: current.busy };
            }
            if (ready && elapsedMs >= minWaitMs && now - lastLayoutChangeAt >= stableLayoutMs) {
              return { settled: true, waitedMs: Math.round(elapsedMs), busy: current.busy, stableLayout: true };
            }
            if (
              visualReadyMs &&
              elapsedMs >= visualReadyMs &&
              document.readyState !== 'loading' &&
              !current.incompleteImages &&
              !current.busy
            ) {
              return { settled: true, waitedMs: Math.round(elapsedMs), busy: false, visualReady: true };
            }
            await sleep(pollMs);
          }
          return {
            settled: false,
            waitedMs: Math.round(performance.now() - startedAt),
            readyState: document.readyState,
            incompleteImages: current.incompleteImages,
            busy: current.busy
          };
        } finally {
          mutationObserver.disconnect();
          resourceObserver?.disconnect();
          for (const type of inputEvents) window.removeEventListener(type, noteInput, { capture: true });
        }
      }
    })
    .then(([injected]) => injected?.result || null, () => null);
  let result;
  try {
    result = await withTimeout(
      Promise.race([
        settled,
        urlWatch.promise,
        ...(interrupted ? [interrupted.then(() => ({ aborted: 'interrupted' }))] : [])
      ]),
      options.maxWaitMs + 1500,
      { aborted: 'script-timeout' }
    );
  } finally {
    urlWatch.dispose();
  }
  if (result?.aborted) {
    logLine(
      `RENDER_SETTLE_ABORTED ${reason} cause=${result.aborted}` +
        (result.url ? ` url=${shortUrl(result.url)}` : '') +
        (expectedUrl ? ` expectedUrl=${shortUrl(expectedUrl)}` : '')
    );
    return result;
  }
  if (result && !result.settled) {
    logLine(
      `RENDER_SETTLE_TIMEOUT ${reason} waited=${result.waitedMs}ms max=${options.maxWaitMs}ms backlog=${backlog} ` +
        `ready=${result.readyState || 'unknown'} images=${result.incompleteImages ?? 'unknown'} busy=${Boolean(result.busy)}`
    );
  } else if (result?.settled && result.userInput) {
    logLine(`RENDER_SETTLE_USER_INPUT ${reason} waited=${result.waitedMs}ms input=${result.userInput}: capturing before the interaction changes the page`);
  } else if (result?.settled && result.visualReady) {
    logLine(`RENDER_SETTLE_VISUAL_READY ${reason} waited=${result.waitedMs}ms (page loaded, ignoring ongoing DOM activity)`);
  } else if (result?.settled && result.stableLayout) {
    logLine(`RENDER_SETTLE_STABLE_LAYOUT ${reason} waited=${result.waitedMs}ms (layout stable, background DOM activity ignored)`);
  } else if (result?.settled && result.busy) {
    logLine(`RENDER_SETTLE_BUSY_IGNORED ${reason} waited=${result.waitedMs}ms (busy indicator stayed visible)`);
  }
  return result;
}

/* ----------------------------------------------------------- full page */

const HAS_DEBUGGER = typeof chrome.debugger !== 'undefined';
const FULL_PAGE_WATCHDOG_MS = 75000;
const FULL_PAGE_SCROLLER_WATCHDOG_MAX_MS = 300000;
const FULL_PAGE_SCROLLER_FRAME_ESTIMATE_MS = 1200;
const FULL_PAGE_SCROLLER_WATCHDOG_OVERHEAD_MS = 30000;
const SCROLLER_FRAME_OVERLAP = 150;
const FULL_PAGE_IMAGE_POLLS = 6;
const FULL_PAGE_IMAGE_POLL_MS = 250;
const FULL_PAGE_LAYOUT_ATTEMPTS = 2;
const FULL_PAGE_LAYOUT_POLL_MS = 250;
const FULL_PAGE_LAYOUT_STABLE_POLLS = 2;
const FULL_PAGE_SINGLE_IMAGE_MAX_PIXELS = 10000000;
const FULL_PAGE_RASTER_MAX_PIXELS = 24000000;
const FULL_PAGE_RASTER_MAX_DIMENSION = 30000;
const FULL_PAGE_PART_MAX_PIXELS = 8000000;
const FULL_PAGE_PART_MAX_DIMENSION = 8192;
const FULL_PAGE_BASE_TILE_HEIGHT = 3000;
const FULL_PAGE_PREFERRED_MAX_PARTS = 8;
const FULL_PAGE_MAX_READABLE_PART_ASPECT_RATIO = 1.15;
const FULL_PAGE_MAX_READABLE_PARTS = 24;
const FULL_PAGE_TILE_JPEG_QUALITY = 94;
const SCROLLER_SETTLE_MAX_MS = 600;
// Full-document work is deliberately limited to manual capture actions.
const FULL_PAGE_REASONS = new Set(['manual-hotkey', 'manual']);
let debuggerTabId = null;
const devToolsPortsByTab = new Map();
const devToolsLastSeenByTab = new Map();
const devToolsObservedOpenByTab = new Set();
let modeSwitchGeneration = 0;
const devToolsExpiryTimersByTab = new Map();
const DEVTOOLS_PRESENCE_LEASE_MS = 3500;

function isDevToolsOpenForTab(tabId) {
  return Boolean(
    Number.isSafeInteger(tabId) && (
      devToolsPortsByTab.get(tabId)?.size ||
      Date.now() - (devToolsLastSeenByTab.get(tabId) || 0) <= DEVTOOLS_PRESENCE_LEASE_MS
    )
  );
}

async function markDevToolsPresence(tabId, open, { resumed = false } = {}) {
  if (!Number.isSafeInteger(tabId)) return;
  clearTimeout(devToolsExpiryTimersByTab.get(tabId));
  devToolsExpiryTimersByTab.delete(tabId);
  if (open) {
    devToolsObservedOpenByTab.add(tabId);
    devToolsLastSeenByTab.set(tabId, Date.now());
    if (resumed) devToolsResumedByTab.add(tabId);
    else devToolsResumedByTab.delete(tabId);
  }
  else devToolsLastSeenByTab.delete(tabId);
  await applyDevToolsPresence(tabId, open);
  if (open) {
    const state = await getState();
    if (!state.recording && /Open DevTools before enabling/.test(state.lastError || '')) {
      await setState({ lastError: null });
    }
  }
}

const devToolsAppliedByTab = new Map();
// DevTools sessions (one per open) already considered for an automatic switch to Screen mode, so
// a user who deliberately goes back to another mode is not switched again until DevTools reopens.
const devToolsEvaluatedByTab = new Set();
// Tabs whose DevTools page reconnected after a worker restart, i.e. was already open before it.
const devToolsResumedByTab = new Set();
let autoScreenSwitchInFlight = false;

// The mode a system (DevTools) switch to Screen came from. Declining the share or closing DevTools
// returns there instead of to a fixed mode; any other mode change forgets it.
let devToolsAutoSwitchFrom = null;

function devToolsAutoSwitchReturnMode(state, fallback) {
  return devToolsAutoSwitchFrom?.sessionId === state.sessionId ? devToolsAutoSwitchFrom.mode : fallback;
}

// The share prompt belongs to Screen + DevTools mode only, so the mode is switched first and the
// prompt follows from it. Until a share is confirmed, Screen mode takes each screenshot from the
// browser tab, so nothing is lost if the picker is ignored; declining it returns to the earlier mode.
async function autoSwitchToScreenForDevTools(tabId) {
  if (devToolsEvaluatedByTab.has(tabId) || autoScreenSwitchInFlight || !isDevToolsOpenForTab(tabId)) return;
  // Claimed before any await: the port connection and the heartbeat of one opening arrive together.
  autoScreenSwitchInFlight = true;
  let started = false;
  try {
    const state = await getState();
    // A tab that is not being recorded yet is considered once it becomes the recording tab.
    if (!state.recording || state.tabId !== tabId || isMobileMode(state) || state.mobileModeLocked) return;
    devToolsEvaluatedByTab.add(tabId);
    if (state.settings.captureMode === 'screen') return;
    // A DevTools page reconnecting after the worker restarted was open before; it was weighed then
    // (or when recording started) and must not switch the mode or prompt for a share now.
    if (devToolsResumedByTab.has(tabId)) {
      logLine(`DEVTOOLS_AUTO_SCREEN skipped reason=resumed mode=${state.settings.captureMode}`);
      return;
    }
    started = true;
    startDevToolsAutoSwitch(state, tabId);
  } finally {
    if (!started) autoScreenSwitchInFlight = false;
  }
}

function startDevToolsAutoSwitch(state, tabId) {
  const { sessionId } = state;
  const fromMode = state.settings.captureMode;
  const generation = modeSwitchGeneration;
  logLine(`DEVTOOLS_AUTO_SCREEN started from=${fromMode}`);
  void (async () => {
    try {
      settingsUpdateChain = settingsUpdateChain.catch(() => {}).then(async () => {
        const latest = await getState();
        if (!latest.recording || latest.sessionId !== sessionId || latest.tabId !== tabId ||
            generation !== modeSwitchGeneration || !isDevToolsOpenForTab(tabId) ||
            latest.settings.captureMode !== fromMode) {
          logLine('DEVTOOLS_AUTO_SCREEN not-switched reason=state-changed');
          return latest;
        }
        const switched = await switchCaptureMode('screen');
        devToolsAutoSwitchFrom = { sessionId, mode: fromMode };
        return switched;
      });
      const switched = await settingsUpdateChain;
      if (switched.settings.captureMode === 'screen') {
        logLine(`DEVTOOLS_AUTO_SCREEN switched to=screen reusedShare=${hasConfirmedScreenShare(switched)}`);
      }
      await flushLog();
    } catch (error) {
      logLine(`DEVTOOLS_AUTO_SCREEN failed error=${error?.message || error}`);
    } finally {
      autoScreenSwitchInFlight = false;
    }
  })();
}

// DevTools closing ends Screen + DevTools capture, so recording continues in Tab mode instead of
// leaving captures paused. The wait lets a brief reconnect (or a restarted service worker that has
// not yet heard the next DevTools heartbeat) pass without flipping the mode.
const DEVTOOLS_CLOSE_REVERT_GRACE_MS = 2500;
const devToolsRevertTimersByTab = new Map();

function cancelRevertToTab(tabId) {
  clearTimeout(devToolsRevertTimersByTab.get(tabId));
  devToolsRevertTimersByTab.delete(tabId);
}

function scheduleRevertToTab(tabId) {
  if (devToolsRevertTimersByTab.has(tabId)) return;
  devToolsRevertTimersByTab.set(tabId, setTimeout(() => {
    devToolsRevertTimersByTab.delete(tabId);
    revertToTabWhenDevToolsClosed(tabId).catch(console.error);
  }, DEVTOOLS_CLOSE_REVERT_GRACE_MS));
}

async function revertToTabWhenDevToolsClosed(tabId) {
  if (isDevToolsOpenForTab(tabId)) return;
  const state = await getState();
  if (!state.recording || state.tabId !== tabId || state.settings.captureMode !== 'screen') return;
  logLine(`DEVTOOLS_AUTO_TAB closed shareConfirmed=${hasConfirmedScreenShare(state)}`);
  // A confirmed share is kept (standby) for when DevTools reopens; one that was never confirmed has
  // nothing worth keeping, and its picker window would only be in the way.
  if (!hasConfirmedScreenShare(state)) await closeScreenWindow();
  const returnMode = devToolsAutoSwitchReturnMode(state, 'tab');
  settingsUpdateChain = settingsUpdateChain.catch(() => {}).then(() => switchCaptureMode(returnMode));
  await settingsUpdateChain;
}

async function applyDevToolsPresence(tabId, open) {
  const generation = modeSwitchGeneration;
  // A missing signal is not a close event: manual screen sharing must also work without DevTools.
  const wasOpen = devToolsObservedOpenByTab.has(tabId);
  if (open) {
    cancelRevertToTab(tabId);
    await autoSwitchToScreenForDevTools(tabId);
  } else {
    devToolsObservedOpenByTab.delete(tabId);
    devToolsEvaluatedByTab.delete(tabId);
    devToolsResumedByTab.delete(tabId);
  }
  const state = await getState();
  if (!open && wasOpen && generation === modeSwitchGeneration &&
      state.recording && state.tabId === tabId && state.settings.captureMode === 'screen') {
    scheduleRevertToTab(tabId);
  }
  if (!state.recording || state.tabId !== tabId || !state.settings.devToolsCaptureRequested) return;
  // Heartbeats arrive every second; only a real change may touch the helper, the log, or storage.
  const signature = `${open}:${state.settings.captureMode}:${state.screenShareStatus}:${state.sessionId}`;
  if (devToolsAppliedByTab.get(tabId) === signature) return;
  devToolsAppliedByTab.set(tabId, signature);
  // A failed share is never revived by DevTools opening or closing. Closing DevTools ends Screen
  // mode through revertToTabWhenDevToolsClosed once the grace period has passed.
  if (hasConfirmedScreenShare(state)) {
    await askScreen('SCREEN_SET_ACTIVE', { active: state.settings.captureMode === 'screen' });
  }
  logLine(
    `DEVTOOLS_${open ? 'OPENED' : wasOpen ? 'CLOSED' : 'NOT_REPORTED'} mode=${state.settings.captureMode} ` +
      `screenStatus=${state.screenShareStatus}`
  );
  await flushLog();
}

chrome.runtime.onConnect.addListener((port) => {
  const match = /^jshotz-devtools:(\d+)(:resumed)?$/.exec(port.name || '');
  if (!match) return;
  const tabId = Number(match[1]);
  let ports = devToolsPortsByTab.get(tabId);
  if (!ports) {
    ports = new Set();
    devToolsPortsByTab.set(tabId, ports);
  }
  ports.add(port);
  markDevToolsPresence(tabId, true, { resumed: Boolean(match[2]) }).catch(console.error);
  port.onDisconnect.addListener(() => {
    ports.delete(port);
    if (ports.size) return;
    devToolsPortsByTab.delete(tabId);
    clearTimeout(devToolsExpiryTimersByTab.get(tabId));
    devToolsExpiryTimersByTab.set(tabId, setTimeout(() => {
      devToolsExpiryTimersByTab.delete(tabId);
      if (!isDevToolsOpenForTab(tabId)) applyDevToolsPresence(tabId, false).catch(console.error);
    }, DEVTOOLS_PRESENCE_LEASE_MS + 100));
  });
});

// Unknown focus is treated as focused so a missing API can never mislabel browser evidence.
const OTHER_SCREEN_TITLE = 'Other application (browser not in focus)';
const OTHER_SCREEN_URL = '(not a browser page)';

async function anyBrowserWindowFocused() {
  if (typeof chrome.windows?.getAll !== 'function') return true;
  const windows = await chrome.windows.getAll().catch(() => null);
  return !Array.isArray(windows) || windows.some((win) => win.focused);
}

async function canCaptureSharedScreen(state) {
  if (!state.recording || !hasConfirmedScreenShare(state)) return false;
  const ping = await pingScreenShare(state);
  if (ping.answered && screenPingMatchesState(state, ping.screen)) return true;
  // A momentarily unhealthy frame, or a helper that is briefly silent, must not drop the share; the
  // capture itself validates frames.
  if (pingShowsShareHeld(state, ping)) {
    logLine(`SCREEN_PING_SOFT_UNHEALTHY share=kept answered=${ping.answered}`);
    return true;
  }
  await markScreenUnavailable(
    'Screen sharing is no longer healthy. Select Entire Screen again before recording more screen evidence.',
    ping.screen?.diagnostics || null,
    'screen-ping-failed'
  );
  return false;
}

async function withDevToolsStatus(state) {
  if (isMobileMode(state)) return { ...state, devToolsOpen: false, screenCaptureAvailable: false };
  let tabId = state.tabId;
  if (!state.recording) {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
    tabId = activeTab?.id;
  }
  const devToolsOpen = isDevToolsOpenForTab(tabId);
  if (!devToolsOpen && state.recording && state.settings.devToolsCaptureRequested) {
    await applyDevToolsPresence(tabId, false);
    state = await getState();
  }
  return {
    ...state,
    devToolsOpen,
    screenCaptureAvailable: await canCaptureSharedScreen(state)
  };
}

if (HAS_DEBUGGER) {
  chrome.debugger.onDetach.addListener((source) => {
    if (source.tabId === debuggerTabId) debuggerTabId = null;
  });
}

async function attachDebugger(tabId) {
  if (debuggerTabId === tabId) return true;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    debuggerTabId = tabId;
    return true;
  } catch (error) {
    // Already-attached DevTools owns the session and there is no way to share it.
    console.warn('Background capture unavailable, using the visible frame:', error.message);
    debuggerTabId = null;
    return false;
  }
}

async function detachDebugger() {
  if (debuggerTabId === null) return;
  const tabId = debuggerTabId;
  debuggerTabId = null;
  await chrome.debugger.detach({ tabId }).catch(() => {});
}

function pageMetadataText(value, maxLength = 120) {
  return String(value || '').trim().replace(/\s+/g, ' ').slice(0, maxLength);
}

function samePageUrl(left, right) {
  if (!left || !right) return true;
  try {
    return new URL(left).href === new URL(right).href;
  } catch {
    return left === right;
  }
}

function matchesExpectedPage(captureRequest, page) {
  return (
    (!captureRequest.expectedUrl || samePageUrl(captureRequest.expectedUrl, page.url)) &&
    (!captureRequest.expectedTitle || !page.documentTitle || captureRequest.expectedTitle === page.documentTitle)
  );
}

// Read title, URL, and the visible heading together. The heading is more useful than a generic
// site-wide browser title, while returning all three from one page execution keeps them coherent.
async function getPageContext(tabId, fallbackTab) {
  const [injected] = await withTimeout(chrome.scripting
    .executeScript({
      target: { tabId },
      world: 'ISOLATED',
      func: () => {
        const visible = (el) => {
          const rect = el.getBoundingClientRect();
          if (rect.width < 2 || rect.height < 2) return false;
          const style = getComputedStyle(el);
          return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
        };

        // A dialog's own heading describes the current step better than the page behind it.
        const dialog = [...document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]')]
          .filter(visible)
          .pop();
        const scope = dialog || document;

        for (const selector of ['h1', '[role="heading"][aria-level="1"]', 'h2']) {
          for (const el of scope.querySelectorAll(selector)) {
            if (!visible(el)) continue;
            const text = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
            if (text) {
              return {
                heading: text.slice(0, 120),
                title: document.title || '',
                url: location.href || ''
              };
            }
          }
        }
        return { heading: '', title: document.title || '', url: location.href || '' };
      }
    })
    .catch(() => [null]), PAGE_SCRIPT_TIMEOUT_MS, [null]);
  const result = injected?.result && typeof injected.result === 'object' ? injected.result : {};
  const url = String(result.url || fallbackTab?.url || '');
  const documentTitle = pageMetadataText(result.title || fallbackTab?.title || '');
  const heading = pageMetadataText(result.heading);
  return {
    title: heading || documentTitle || url || 'Untitled page',
    url,
    documentTitle
  };
}

async function isVisibleCaptureTarget(tab) {
  const activeTabs = await chrome.tabs.query({ active: true, windowId: tab.windowId }).catch(() => []);
  return !activeTabs.length || activeTabs.some((activeTab) => activeTab.id === tab.id);
}

// Plain document height only: does not look at inner scroll panes, so it never suggests forcing the
// viewport taller for a page whose real height lives inside a scrollable child instead.
async function measureDocument(tabId) {
  const [injected] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'ISOLATED',
    func: () => {
      const de = document.documentElement;
      const b = document.body;
      const docHeight = Math.max(de.scrollHeight, de.offsetHeight, b?.scrollHeight || 0, b?.offsetHeight || 0);
      const docWidth = Math.max(de.scrollWidth, de.offsetWidth, b?.scrollWidth || 0, b?.offsetWidth || 0, innerWidth);
      const meaningfulTags = /^(A|BUTTON|CANVAS|EMBED|HR|IFRAME|IMG|INPUT|OBJECT|PICTURE|SELECT|SVG|TABLE|TEXTAREA|VIDEO)$/;
      let meaningfulBottom = 0;
      const visibleBoxes = [];
      for (const el of b?.querySelectorAll('*') || []) {
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1) continue;
        const top = rect.top + scrollY;
        const bottom = Math.min(docHeight, rect.bottom + scrollY);
        if (bottom <= 0 || top >= docHeight) continue;
        visibleBoxes.push({ top, bottom });
        const directText = [...el.childNodes].some(
          (node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim()
        );
        const lazyMedia = el.hasAttribute('data-src') || el.hasAttribute('data-lazy-src');
        const painted =
          meaningfulTags.test(el.tagName) ||
          directText ||
          lazyMedia ||
          style.backgroundImage !== 'none' ||
          el.matches('footer,[role="contentinfo"]');
        if (painted && style.position !== 'fixed') meaningfulBottom = Math.max(meaningfulBottom, bottom);
      }

      // Preserve modest padding/background space around the final content, but do not let a giant
      // empty app wrapper extend the screenshot by several viewports.
      const paddingLimit = Math.min(320, Math.max(32, innerHeight / 3));
      for (const box of visibleBoxes) {
        if (box.top <= meaningfulBottom + 4 && box.bottom <= meaningfulBottom + paddingLimit) {
          meaningfulBottom = Math.max(meaningfulBottom, box.bottom);
        }
      }
      const contentHeight = meaningfulBottom > 0
        ? Math.min(docHeight, Math.max(innerHeight, Math.ceil(meaningfulBottom)))
        : docHeight;
      return {
        width: Math.ceil(docWidth),
        viewportWidth: innerWidth,
        viewportHeight: innerHeight,
        dpr: window.devicePixelRatio || 1,
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        docHeight: Math.ceil(docHeight),
        contentHeight
      };
    }
  });
  return injected?.result || null;
}

const SCROLLER_MARK_ATTR = 'data-jshotz-scroll-root';
const SCROLLER_EXPANDED_ATTR = 'data-jshotz-expanded-scroll-root';
const SCROLLER_ANCESTOR_ATTR = 'data-jshotz-expanded-scroll-ancestor';
const SCROLLER_EXPANSION_STYLE_ID = 'jshotz-expanded-scroll-style';

// App-shell layouts keep the document at viewport height and scroll a large child pane instead; find
// the biggest such pane so its own content can be scrolled and stitched without moving anything else.
async function findScroller(tabId) {
  const [injected] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'ISOLATED',
    args: [SCROLLER_MARK_ATTR],
    func: (markAttr) => {
      let best = null;
      for (const el of document.querySelectorAll('body *')) {
        if (el.scrollHeight <= el.clientHeight + 4) continue;
        if (!/auto|scroll/.test(getComputedStyle(el).overflowY)) continue;
        const rect = el.getBoundingClientRect();
        if (el.clientHeight < innerHeight * 0.3 || rect.width < innerWidth * 0.4) continue;
        if (!best || el.clientHeight * rect.width > best.el.clientHeight * best.rect.width) {
          best = { el, rect };
        }
      }
      if (!best) return null;
      document.querySelectorAll(`[${markAttr}]`).forEach((el) => el.removeAttribute(markAttr));
      best.el.setAttribute(markAttr, '1');
      return {
        rectTop: Math.round(best.rect.top),
        rectLeft: Math.round(best.rect.left),
        rectWidth: Math.round(best.rect.width),
        rectHeight: best.el.clientHeight,
        scrollHeight: best.el.scrollHeight,
        clientHeight: best.el.clientHeight,
        scrollTop: best.el.scrollTop,
        dpr: window.devicePixelRatio || 1,
        viewportHeight: innerHeight,
        viewportWidth: innerWidth
      };
    }
  });
  return injected?.result || null;
}

async function clearScrollerMark(tabId) {
  await chrome.scripting
    .executeScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [SCROLLER_MARK_ATTR],
      func: (markAttr) => document.querySelectorAll(`[${markAttr}]`).forEach((el) => el.removeAttribute(markAttr))
    })
    .catch(() => {});
}

async function expandScrollerForHeadless(tabId, scrollHeight) {
  const [injected] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'ISOLATED',
    args: [SCROLLER_MARK_ATTR, SCROLLER_EXPANDED_ATTR, SCROLLER_ANCESTOR_ATTR, SCROLLER_EXPANSION_STYLE_ID, scrollHeight],
    func: async (markAttr, expandedAttr, ancestorAttr, styleId, targetHeight) => {
      const target = document.querySelector(`[${markAttr}]`);
      if (!target) return false;
      document.getElementById(styleId)?.remove();
      document.querySelectorAll(`[${expandedAttr}],[${ancestorAttr}]`).forEach((el) => {
        el.removeAttribute(expandedAttr);
        el.removeAttribute(ancestorAttr);
      });
      target.setAttribute(expandedAttr, '1');
      for (let ancestor = target.parentElement; ancestor; ancestor = ancestor.parentElement) {
        ancestor.setAttribute(ancestorAttr, '1');
      }
      const style = document.createElement('style');
      style.id = styleId;
      style.textContent =
        `[${expandedAttr}]{height:${Math.ceil(targetHeight)}px!important;max-height:none!important;overflow:visible!important;}` +
        `[${ancestorAttr}]{height:auto!important;max-height:none!important;overflow:visible!important;}`;
      document.documentElement.append(style);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return true;
    }
  });
  return injected?.result === true;
}

async function restoreExpandedScroller(tabId) {
  await chrome.scripting
    .executeScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [SCROLLER_EXPANDED_ATTR, SCROLLER_ANCESTOR_ATTR, SCROLLER_EXPANSION_STYLE_ID],
      func: (expandedAttr, ancestorAttr, styleId) => {
        document.getElementById(styleId)?.remove();
        document.querySelectorAll(`[${expandedAttr}],[${ancestorAttr}]`).forEach((el) => {
          el.removeAttribute(expandedAttr);
          el.removeAttribute(ancestorAttr);
        });
      }
    })
    .catch(() => {});
  await clearScrollerMark(tabId);
}

const SCROLLBAR_STYLE_ID = 'jshotz-hide-scrollbars';

// The pane's own scrollbar sits at the same on-screen spot in every captured frame, so stacking
// several of them would repeat its track/thumb down the page the same way a fixed sidebar would.
async function hideScrollbars(tabId) {
  await chrome.scripting
    .executeScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [SCROLLBAR_STYLE_ID],
      func: (styleId) => {
        if (document.getElementById(styleId)) return;
        const style = document.createElement('style');
        style.id = styleId;
        style.textContent =
          '* { scrollbar-color: transparent transparent !important; }' +
          '*::-webkit-scrollbar { background: transparent !important; }' +
          '*::-webkit-scrollbar-thumb { background: transparent !important; border-color: transparent !important; }' +
          '*::-webkit-scrollbar-corner { background: transparent !important; }';
        document.documentElement.appendChild(style);
      }
    })
    .catch(() => {});
}

async function restoreScrollbars(tabId) {
  await chrome.scripting
    .executeScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [SCROLLBAR_STYLE_ID],
      func: (styleId) => document.getElementById(styleId)?.remove()
    })
    .catch(() => {});
}

// Scrolls only the marked pane (never the window), and waits for it to actually settle there -
// smooth-scroll CSS can otherwise leave the read-back scrollTop stale for a few frames. Uses a wall
// clock deadline rather than counting animation frames, since rAF can be throttled to roughly once a
// second for a tab that is not the focused window, which would otherwise stall the whole capture.
async function scrollScrollerTo(tabId, markAttr, top) {
  const [injected] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'ISOLATED',
    args: [markAttr, top, SCROLLER_SETTLE_MAX_MS],
    func: async (attr, targetTop, maxWaitMs) => {
      const el = document.querySelector(`[${attr}]`);
      if (!el) return { ok: false, scrollTop: 0 };
      const previousBehavior = el.style.scrollBehavior;
      el.style.scrollBehavior = 'auto';
      el.scrollTo({ top: targetTop, behavior: 'instant' });

      const deadline = Date.now() + maxWaitMs;
      while (Math.abs(el.scrollTop - targetTop) >= 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      el.style.scrollBehavior = previousBehavior;
      return { ok: true, scrollTop: el.scrollTop };
    }
  });
  return injected?.result || { ok: false, scrollTop: top };
}

// Let images already loading settle before rasterizing or stitching the document.
async function waitForImages(tabId) {
  for (let poll = 0; poll < FULL_PAGE_IMAGE_POLLS; poll += 1) {
    const [injected] = await chrome.scripting
      .executeScript({
        target: { tabId },
        world: 'ISOLATED',
        func: () => [...document.images].every((img) => !img.loading || img.complete)
      })
      .catch(() => [null]);
    if (injected?.result !== false) return;
    await delay(FULL_PAGE_IMAGE_POLL_MS);
  }
}

const BLANK_MARGIN_TOLERANCE = 10;
const BLANK_MARGIN_ROW_MATCH_RATIO = 0.97;
const BLANK_MARGIN_COLUMN_MATCH_RATIO = 0.995;
const BLANK_MARGIN_SCAN_CHUNK_ROWS = 256;
const BLANK_MARGIN_SCAN_CHUNK_COLUMNS = 64;
const BLANK_MARGIN_MIN_PADDING = 16;
const BLANK_MARGIN_MAX_PADDING = 48;
const BLANK_MARGIN_MIN_CONTENT_SIZE = 32;

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function findPaintedBounds(canvas) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const { width, height } = canvas;
  if (!width || !height) return null;

  const rowSampleStep = Math.max(1, Math.floor(width / 300));
  const samplesPerRow = Math.ceil(width / rowSampleStep);
  const referenceSamples = ctx.getImageData(0, Math.max(0, height - Math.min(8, height)), width, Math.min(8, height)).data;
  const colorCounts = new Map();
  for (let i = 0; i < referenceSamples.length; i += rowSampleStep * 4) {
    const key = `${referenceSamples[i] >> 3},${referenceSamples[i + 1] >> 3},${referenceSamples[i + 2] >> 3}`;
    colorCounts.set(key, (colorCounts.get(key) || 0) + 1);
  }
  const dominantLightColor = [...colorCounts.entries()]
    .filter(([key]) => key.split(',').every((value) => Number(value) >= 27))
    .sort((left, right) => right[1] - left[1])[0]?.[0];
  const reference = dominantLightColor
    ? dominantLightColor.split(',').map((value) => Number(value) << 3)
    : ctx.getImageData(width - 1, height - 1, 1, 1).data;
  const matchesReference = (data, i) =>
    Math.abs(data[i] - reference[0]) <= BLANK_MARGIN_TOLERANCE &&
    Math.abs(data[i + 1] - reference[1]) <= BLANK_MARGIN_TOLERANCE &&
    Math.abs(data[i + 2] - reference[2]) <= BLANK_MARGIN_TOLERANCE;

  let contentEnd = height;
  for (let bottom = height; bottom > 0; bottom -= BLANK_MARGIN_SCAN_CHUNK_ROWS) {
    const top = Math.max(0, bottom - BLANK_MARGIN_SCAN_CHUNK_ROWS);
    const { data } = ctx.getImageData(0, top, width, bottom - top);
    let stop = false;
    for (let row = bottom - top - 1; row >= 0; row -= 1) {
      const rowStart = row * width * 4;
      let mismatches = 0;
      for (let x = 0; x < width; x += rowSampleStep) {
        const i = rowStart + x * 4;
        if (!matchesReference(data, i)) mismatches += 1;
      }
      if (mismatches > samplesPerRow * (1 - BLANK_MARGIN_ROW_MATCH_RATIO)) {
        contentEnd = top + row + 1;
        stop = true;
        break;
      }
    }
    if (stop) break;
    contentEnd = top;
  }

  const scanHeight = Math.max(0, contentEnd);
  const columnSampleStep = Math.max(1, Math.floor(scanHeight / 600));
  const samplesPerColumn = Math.ceil(scanHeight / columnSampleStep);
  let contentRight = width;
  for (let right = width; right > 0 && scanHeight; right -= BLANK_MARGIN_SCAN_CHUNK_COLUMNS) {
    const left = Math.max(0, right - BLANK_MARGIN_SCAN_CHUNK_COLUMNS);
    const blockWidth = right - left;
    const { data } = ctx.getImageData(left, 0, blockWidth, scanHeight);
    let stop = false;
    for (let column = blockWidth - 1; column >= 0; column -= 1) {
      let mismatches = 0;
      for (let y = 0; y < scanHeight; y += columnSampleStep) {
        const i = (y * blockWidth + column) * 4;
        if (!matchesReference(data, i)) mismatches += 1;
      }
      if (mismatches > samplesPerColumn * (1 - BLANK_MARGIN_COLUMN_MATCH_RATIO)) {
        contentRight = left + column + 1;
        stop = true;
        break;
      }
      contentRight = left + column;
    }
    if (stop) break;
  }

  return { contentEnd, contentRight };
}

function cropBlankMargins(canvas) {
  const bounds = findPaintedBounds(canvas);
  if (!bounds) return null;
  const { width, height } = canvas;
  const { contentEnd, contentRight } = bounds;
  if (contentEnd < BLANK_MARGIN_MIN_CONTENT_SIZE || contentRight < BLANK_MARGIN_MIN_CONTENT_SIZE) return null;
  const padding = Math.max(
    BLANK_MARGIN_MIN_PADDING,
    Math.min(BLANK_MARGIN_MAX_PADDING, Math.round(Math.min(width, height) / 50))
  );
  const cropWidth = Math.min(width, contentRight + padding);
  const cropHeight = Math.min(height, contentEnd + padding);
  if (cropWidth === width && cropHeight === height) return null;

  const cropped = new OffscreenCanvas(cropWidth, cropHeight);
  cropped.getContext('2d').drawImage(canvas, 0, 0, cropWidth, cropHeight, 0, 0, cropWidth, cropHeight);
  return cropped;
}

async function inspectFullPagePart(dataUrl, trimBottom = false) {
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') {
    return { blank: false, dataUrl };
  }
  let bitmap;
  let canvas;
  let cropped;
  try {
    bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
    canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext('2d', { willReadFrequently: true }).drawImage(bitmap, 0, 0);
    const bounds = findPaintedBounds(canvas);
    if (!bounds || bounds.contentEnd < BLANK_MARGIN_MIN_CONTENT_SIZE || bounds.contentRight < BLANK_MARGIN_MIN_CONTENT_SIZE) {
      return { blank: true, dataUrl };
    }
    if (!trimBottom || bounds.contentEnd >= canvas.height) return { blank: false, dataUrl };
    const padding = Math.max(
      BLANK_MARGIN_MIN_PADDING,
      Math.min(BLANK_MARGIN_MAX_PADDING, Math.round(Math.min(canvas.width, canvas.height) / 50))
    );
    const cropHeight = Math.min(canvas.height, bounds.contentEnd + padding);
    if (cropHeight >= canvas.height) return { blank: false, dataUrl };
    cropped = new OffscreenCanvas(canvas.width, cropHeight);
    cropped.getContext('2d').drawImage(canvas, 0, 0, canvas.width, cropHeight, 0, 0, canvas.width, cropHeight);
    return { blank: false, dataUrl: await canvasToDataUrl(cropped, 'image/jpeg', FULL_PAGE_TILE_JPEG_QUALITY / 100) };
  } catch (error) {
    console.warn('Could not inspect full-page part, keeping it:', error.message);
    return { blank: false, dataUrl };
  } finally {
    bitmap?.close();
    if (cropped) {
      cropped.width = 1;
      cropped.height = 1;
    }
    if (canvas) {
      canvas.width = 1;
      canvas.height = 1;
    }
  }
}

async function removeTrailingBlankFullPageParts(parts) {
  if (parts.length <= 1) return parts;
  let lastRetainedIndex = parts.length - 1;
  while (lastRetainedIndex > 0) {
    const inspected = await inspectFullPagePart(parts[lastRetainedIndex].rawDataUrl);
    if (!inspected.blank) break;
    parts[lastRetainedIndex].rawDataUrl = null;
    lastRetainedIndex -= 1;
  }
  const retained = parts.slice(0, lastRetainedIndex + 1);
  const finalPart = retained.at(-1);
  const inspectedFinalPart = await inspectFullPagePart(finalPart.rawDataUrl, true);
  if (!inspectedFinalPart.blank) finalPart.rawDataUrl = inspectedFinalPart.dataUrl;
  return retained;
}

async function canvasToDataUrl(canvas, type = 'image/png', quality) {
  const buffer = await (await canvas.convertToBlob({ type, quality })).arrayBuffer();
  return `data:${type};base64,${arrayBufferToBase64(buffer)}`;
}

async function trimBlankMargins(dataUrl) {
  let bitmap;
  let canvas;
  let cropped;
  try {
    bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
    canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext('2d', { willReadFrequently: true }).drawImage(bitmap, 0, 0);
    cropped = cropBlankMargins(canvas);
    return cropped ? await canvasToDataUrl(cropped) : dataUrl;
  } catch (error) {
    console.warn('Could not trim blank space, using the capture as-is:', error.message);
    return dataUrl;
  } finally {
    bitmap?.close();
    if (cropped) {
      cropped.width = 1;
      cropped.height = 1;
    }
    if (canvas) {
      canvas.width = 1;
      canvas.height = 1;
    }
  }
}

function documentTiles(height, tileHeight) {
  const tiles = [];
  for (let top = 0; top < height; top += tileHeight) {
    tiles.push({ top, height: Math.min(tileHeight, height - top) });
  }
  return tiles;
}

function maximumDocumentPartScale(width, height, dpr) {
  const rasterWidth = Math.max(1, width * dpr);
  const rasterHeight = Math.max(1, height * dpr);
  return Math.min(
    1,
    FULL_PAGE_PART_MAX_DIMENSION / rasterWidth,
    FULL_PAGE_PART_MAX_DIMENSION / rasterHeight,
    Math.sqrt(FULL_PAGE_PART_MAX_PIXELS / (rasterWidth * rasterHeight))
  );
}

function readableDocumentPartCount(width, height) {
  const readableHeight = Math.max(1, Math.ceil(width * FULL_PAGE_MAX_READABLE_PART_ASPECT_RATIO));
  return Math.min(FULL_PAGE_MAX_READABLE_PARTS, Math.max(1, Math.ceil(height / readableHeight)));
}

function fullPageCapturePlan(width, height, dpr) {
  const safeWidth = Math.max(1, Math.ceil(Number(width) || 0));
  const safeHeight = Math.max(1, Math.ceil(Number(height) || 0));
  const safeDpr = Math.max(1, Number(dpr) || 1);
  const rasterWidth = safeWidth * safeDpr;
  const rasterHeight = safeHeight * safeDpr;
  const pagePixels = rasterWidth * rasterHeight;
  const readablePartCount = readableDocumentPartCount(safeWidth, safeHeight);
  const fitsSingleImage =
    readablePartCount === 1 &&
    pagePixels <= FULL_PAGE_SINGLE_IMAGE_MAX_PIXELS &&
    rasterWidth <= FULL_PAGE_PART_MAX_DIMENSION &&
    rasterHeight <= FULL_PAGE_PART_MAX_DIMENSION;

  if (fitsSingleImage) {
    return {
      captureScale: 1,
      format: 'png',
      tiles: [{ top: 0, height: safeHeight }]
    };
  }

  const capacityTileHeight = Math.min(
    safeHeight,
    Math.max(FULL_PAGE_BASE_TILE_HEIGHT, Math.ceil(safeHeight / FULL_PAGE_PREFERRED_MAX_PARTS))
  );
  const capacityPartCount = Math.ceil(safeHeight / capacityTileHeight);
  const partCount = Math.max(readablePartCount, capacityPartCount);
  const tileHeight = Math.ceil(safeHeight / partCount);
  const captureScale = maximumDocumentPartScale(safeWidth, tileHeight, safeDpr);
  if (!Number.isFinite(captureScale) || captureScale <= 0) {
    throw new Error('The page dimensions cannot be captured safely.');
  }

  return {
    captureScale,
    format: 'jpeg',
    tiles: documentTiles(safeHeight, tileHeight)
  };
}

function documentCapturePlan(documentInfo) {
  const viewportHeight = Math.max(1, Math.ceil(Number(documentInfo.viewportHeight) || 0));
  const documentHeight = Math.max(viewportHeight, Math.ceil(Number(documentInfo.docHeight) || 0));
  const measuredContentHeight = Math.ceil(Number(documentInfo.contentHeight) || 0);
  const captureHeight =
    measuredContentHeight >= viewportHeight && measuredContentHeight < documentHeight
      ? measuredContentHeight
      : documentHeight;
  return fullPageCapturePlan(documentInfo.width, captureHeight, documentInfo.dpr);
}

function screenshotDataUrl(data, format) {
  return `data:image/${format};base64,${data}`;
}

function createFullPagePart(tile, width, outputScale) {
  const canvas = new OffscreenCanvas(
    Math.max(1, Math.round(width * outputScale)),
    Math.max(1, Math.round(tile.height * outputScale))
  );
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  return { ...tile, canvas, ctx };
}

function drawBitmapIntoFullPagePart(part, bitmap, source, destination, outputScale) {
  const partBottom = part.top + part.height;
  const destinationBottom = destination.y + destination.height;
  const clippedTop = Math.max(part.top, destination.y);
  const clippedBottom = Math.min(partBottom, destinationBottom);
  if (
    clippedBottom <= clippedTop ||
    source.width <= 0 ||
    source.height <= 0 ||
    destination.width <= 0 ||
    destination.height <= 0
  ) {
    return;
  }

  const sourceTop = source.y + ((clippedTop - destination.y) / destination.height) * source.height;
  const sourceHeight = ((clippedBottom - clippedTop) / destination.height) * source.height;
  const destinationLeft = Math.round(destination.x * outputScale);
  const destinationRight = Math.round((destination.x + destination.width) * outputScale);
  const destinationTop = Math.round((clippedTop - part.top) * outputScale);
  const destinationBottomPixel = Math.round((clippedBottom - part.top) * outputScale);
  if (destinationRight <= destinationLeft || destinationBottomPixel <= destinationTop) return;

  part.ctx.drawImage(
    bitmap,
    source.x,
    sourceTop,
    source.width,
    sourceHeight,
    destinationLeft,
    destinationTop,
    destinationRight - destinationLeft,
    destinationBottomPixel - destinationTop
  );
}

function discardFullPagePart(part) {
  part.canvas.width = 1;
  part.canvas.height = 1;
}

async function reportFullPageProgress(tabId, label, completed, total) {
  const progress = {
    active: true,
    label,
    completed,
    total,
    percent: Math.max(0, Math.min(100, Math.round((completed / Math.max(total, 1)) * 100))),
    updatedAt: Date.now()
  };
  const state = await getState();
  if (state.recording) await setState({ fullPageProgress: progress });
  await chrome.action.setBadgeText({ text: `${progress.percent}%` }).catch(() => {});
  return progress;
}

async function setFullPageProgressVisibility(tabId, hidden) {
  if (!Number.isSafeInteger(tabId)) return;
  await chrome.tabs.sendMessage(tabId, { type: 'FULL_PAGE_PROGRESS_VISIBILITY', hidden }).catch(() => {});
}

async function clearFullPageProgress(tabId) {
  const state = await getState();
  if (state.fullPageProgress) await setState({ fullPageProgress: null });
  if (Number.isSafeInteger(tabId)) {
    await chrome.tabs.sendMessage(tabId, { type: 'FULL_PAGE_PROGRESS_CLEAR' }).catch(() => {});
  }
  await updateBadge(await getState());
}

function fullDocumentRasterScale(width, height, dpr) {
  const rasterWidth = Math.max(1, width * Math.max(1, dpr));
  const rasterHeight = Math.max(1, height * Math.max(1, dpr));
  return Math.min(
    1,
    FULL_PAGE_RASTER_MAX_DIMENSION / rasterWidth,
    FULL_PAGE_RASTER_MAX_DIMENSION / rasterHeight,
    Math.sqrt(FULL_PAGE_RASTER_MAX_PIXELS / (rasterWidth * rasterHeight))
  );
}

async function splitDocumentRaster(dataUrl, tiles, documentWidth, documentHeight, onPart) {
  if (tiles.length === 1 || typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') {
    return [{ rawDataUrl: dataUrl }];
  }

  const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const scaleX = bitmap.width / documentWidth;
  const scaleY = bitmap.height / documentHeight;
  const parts = [];
  try {
    for (const tile of tiles) {
      const sourceTop = Math.max(0, Math.round(tile.top * scaleY));
      const sourceBottom = Math.min(bitmap.height, Math.round((tile.top + tile.height) * scaleY));
      const sourceHeight = Math.max(1, sourceBottom - sourceTop);
      const canvas = new OffscreenCanvas(bitmap.width, sourceHeight);
      try {
        canvas.getContext('2d').drawImage(
          bitmap,
          0,
          sourceTop,
          bitmap.width,
          sourceHeight,
          0,
          0,
          Math.max(1, Math.round(documentWidth * scaleX)),
          sourceHeight
        );
        parts.push({
          rawDataUrl: await canvasToDataUrl(canvas, 'image/jpeg', FULL_PAGE_TILE_JPEG_QUALITY / 100)
        });
        await onPart?.(parts.length, tiles.length);
      } finally {
        canvas.width = 1;
        canvas.height = 1;
      }
    }
    return parts;
  } finally {
    bitmap.close();
  }
}

async function captureDocumentParts(tabId, documentInfo) {
  const plan = documentCapturePlan(documentInfo);
  const documentHeight = plan.tiles.at(-1).top + plan.tiles.at(-1).height;
  const captureScale = fullDocumentRasterScale(documentInfo.width, documentHeight, documentInfo.dpr);
  const captureProgressTotal = plan.tiles.length * 2 + 1;
  await reportFullPageProgress(tabId, 'Preparing full-page screenshot', 0, captureProgressTotal);

  await setFullPageProgressVisibility(tabId, true);
  try {
    const options = {
      format: 'jpeg',
      quality: FULL_PAGE_TILE_JPEG_QUALITY,
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: documentInfo.width, height: documentHeight, scale: captureScale }
    };
    const result = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', options);
    if (!result?.data) throw new Error('Chromium returned no full-page screenshot data.');
    await reportFullPageProgress(tabId, 'Captured full page', 1, captureProgressTotal);
    const parts = await splitDocumentRaster(
      screenshotDataUrl(result.data, 'jpeg'),
      plan.tiles,
      documentInfo.width,
      documentHeight,
      (completed, total) => reportFullPageProgress(
        tabId,
        `Preparing full page ${completed} of ${total}`,
        completed + 1,
        captureProgressTotal
      )
    );
    const retainedParts = await removeTrailingBlankFullPageParts(parts);
    const progressCompleted = plan.tiles.length + 1;
    const progressTotal = progressCompleted + retainedParts.length;
    await reportFullPageProgress(tabId, 'Preparing screenshots for saving', progressCompleted, progressTotal);
    return {
      parts: retainedParts,
      captureScale,
      progressTotal,
      progressCompleted,
      trimBlankMargins: false
    };
  } finally {
    await setFullPageProgressVisibility(tabId, false);
  }
}

async function waitForDocumentLayout(tabId, fallback) {
  let latest = fallback;
  let stablePolls = 0;
  for (let poll = 0; poll < FULL_PAGE_LAYOUT_STABLE_POLLS + 1; poll += 1) {
    await delay(FULL_PAGE_LAYOUT_POLL_MS);
    const next = await measureDocument(tabId).catch(() => null);
    if (!next) continue;
    const stable = Math.abs(next.docHeight - latest.docHeight) <= 4 && Math.abs(next.width - latest.width) <= 4;
    latest = next;
    stablePolls = stable ? stablePolls + 1 : 0;
    if (stablePolls >= FULL_PAGE_LAYOUT_STABLE_POLLS) break;
  }
  return latest;
}

async function restoreDocumentScroll(tabId, left, top) {
  await chrome.scripting
    .executeScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [left, top],
      func: (x, y) => {
        const previous = document.documentElement.style.scrollBehavior;
        document.documentElement.style.scrollBehavior = 'auto';
        window.scrollTo({ left: x, top: y, behavior: 'instant' });
        document.documentElement.style.scrollBehavior = previous;
      }
    })
    .catch(() => {});
}

function documentCaptureStops(documentInfo) {
  const viewportHeight = Math.max(1, Math.ceil(Number(documentInfo.viewportHeight) || 0));
  const totalTravel = Math.max(0, Math.ceil(Number(documentInfo.docHeight) || 0) - viewportHeight);
  const overlap = Math.min(SCROLLER_FRAME_OVERLAP, Math.floor(viewportHeight / 3));
  const step = Math.max(viewportHeight - overlap, 80);
  const stops = [];
  for (let top = 0; top < totalTravel; top += step) stops.push(top);
  if (!stops.length || stops[stops.length - 1] !== totalTravel) stops.push(totalTravel);
  return stops;
}

function documentCaptureWatchdogMs(documentInfo) {
  const estimate =
    documentCaptureStops(documentInfo).length * FULL_PAGE_SCROLLER_FRAME_ESTIMATE_MS +
    FULL_PAGE_SCROLLER_WATCHDOG_OVERHEAD_MS;
  return Math.max(FULL_PAGE_WATCHDOG_MS, Math.min(FULL_PAGE_SCROLLER_WATCHDOG_MAX_MS, estimate));
}

async function scrollDocumentTo(tabId, left, top) {
  const [injected] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'ISOLATED',
    args: [left, top, SCROLLER_SETTLE_MAX_MS],
    func: async (targetLeft, targetTop, maxWaitMs) => {
      const root = document.documentElement;
      const body = document.body;
      const previousRootBehavior = root.style.scrollBehavior;
      const previousBodyBehavior = body?.style.scrollBehavior;
      root.style.scrollBehavior = 'auto';
      if (body) body.style.scrollBehavior = 'auto';
      window.scrollTo({ left: targetLeft, top: targetTop, behavior: 'instant' });

      const deadline = Date.now() + maxWaitMs;
      while (
        (Math.abs(window.scrollX - targetLeft) >= 2 || Math.abs(window.scrollY - targetTop) >= 2) &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      root.style.scrollBehavior = previousRootBehavior;
      if (body) body.style.scrollBehavior = previousBodyBehavior;
      return { ok: true, scrollX: window.scrollX, scrollY: window.scrollY };
    }
  });
  return injected?.result || { ok: false, scrollX: left, scrollY: top };
}

async function captureDocumentStitch(tabId, windowId, documentInfo, captureRequest) {
  await waitForImages(tabId);
  if (captureRequest && !(await isCaptureRequestActive(captureRequest))) return null;
  const doc = await waitForDocumentLayout(tabId, documentInfo);
  if (captureRequest && !(await isCaptureRequestActive(captureRequest))) return null;
  const viewportWidth = Math.max(1, Math.ceil(Number(doc.viewportWidth || doc.width) || 0));
  const viewportHeight = Math.max(1, Math.ceil(Number(doc.viewportHeight) || 0));
  const docHeight = Math.max(viewportHeight, Math.ceil(Number(doc.docHeight) || 0));
  const stops = documentCaptureStops({ ...doc, viewportHeight, docHeight });
  const plan = fullPageCapturePlan(viewportWidth, docHeight, doc.dpr);
  const outputScale = Math.max(1, Number(doc.dpr) || 1) * plan.captureScale;
  const progressTotal = stops.length + plan.tiles.length * 2;
  const activeParts = new Map();
  const parts = [];
  let nextPartToCreate = 0;
  let nextPartToFinish = 0;
  let previousBottom = 0;

  const createPart = (index) => {
    activeParts.set(index, createFullPagePart(plan.tiles[index], viewportWidth, outputScale));
  };

  const ensurePartsThrough = (bottom) => {
    while (nextPartToCreate < plan.tiles.length && plan.tiles[nextPartToCreate].top < bottom) {
      createPart(nextPartToCreate);
      nextPartToCreate += 1;
    }
  };

  const finishPart = async (index) => {
    const part = activeParts.get(index);
    if (!part) return;
    const partNumber = parts.length + 1;
    await reportFullPageProgress(
      tabId,
      `Assembling full page ${partNumber} of ${plan.tiles.length}`,
      stops.length + parts.length,
      progressTotal
    );
    let rawDataUrl;
    try {
      rawDataUrl = await canvasToDataUrl(
        part.canvas,
        `image/${plan.format}`,
        plan.format === 'jpeg' ? FULL_PAGE_TILE_JPEG_QUALITY / 100 : undefined
      );
    } finally {
      discardFullPagePart(part);
      activeParts.delete(index);
    }
    parts.push({ rawDataUrl });
    await reportFullPageProgress(
      tabId,
      `Assembled full page ${partNumber} of ${plan.tiles.length}`,
      stops.length + parts.length,
      progressTotal
    );
  };

  const finishPartsBefore = async (top) => {
    while (nextPartToFinish < plan.tiles.length) {
      const part = activeParts.get(nextPartToFinish);
      if (!part || part.top + part.height > top) break;
      await finishPart(nextPartToFinish);
      nextPartToFinish += 1;
    }
  };

  try {
    await hideScrollbars(tabId);
    await reportFullPageProgress(tabId, 'Preparing scrollable page', 0, progressTotal);
    for (let index = 0; index < stops.length; index += 1) {
      if (captureRequest && !(await isCaptureRequestActive(captureRequest))) return null;
      const target = stops[index];
      await reportFullPageProgress(tabId, `Capturing full page ${index + 1} of ${stops.length}`, index, progressTotal);
      const { ok, scrollY } = await scrollDocumentTo(tabId, doc.scrollX, target);
      if (!ok || Math.abs(scrollY - target) > 2) throw new Error('Could not reach a document section.');
      await delay(450);
      if (captureRequest && !(await isCaptureRequestActive(captureRequest))) return null;

      let dataUrl;
      await setFullPageProgressVisibility(tabId, true);
      try {
        dataUrl = await captureVisibleTabWithRetry(windowId);
      } finally {
        await setFullPageProgressVisibility(tabId, false);
      }
      if (captureRequest && !(await isCaptureRequestActive(captureRequest))) return null;

      const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
      try {
        const sourceScaleX = bitmap.width / viewportWidth;
        const sourceScaleY = bitmap.height / viewportHeight;
        const contentBottom = Math.min(docHeight, scrollY + viewportHeight);
        const sourceTop = Math.max(0, Math.min(contentBottom - scrollY, previousBottom - scrollY));
        const destinationTop = scrollY + sourceTop;
        const destinationBottom = contentBottom;

        await finishPartsBefore(destinationTop);
        ensurePartsThrough(destinationBottom);
        for (const part of activeParts.values()) {
          drawBitmapIntoFullPagePart(
            part,
            bitmap,
            {
              x: 0,
              y: sourceTop * sourceScaleY,
              width: bitmap.width,
              height: (destinationBottom - destinationTop) * sourceScaleY
            },
            {
              x: 0,
              y: destinationTop,
              width: viewportWidth,
              height: destinationBottom - destinationTop
            },
            outputScale
          );
        }
        previousBottom = Math.max(previousBottom, destinationBottom);
      } finally {
        bitmap.close();
      }
      await reportFullPageProgress(tabId, `Captured full page ${index + 1} of ${stops.length}`, index + 1, progressTotal);
    }

    if (previousBottom < docHeight - 2) throw new Error('Could not capture the bottom of the document.');
    ensurePartsThrough(docHeight);
    await finishPartsBefore(Number.POSITIVE_INFINITY);
    return {
      parts,
      captureScale: plan.captureScale,
      progressTotal,
      progressCompleted: stops.length + plan.tiles.length,
      trimBlankMargins: false
    };
  } finally {
    for (const part of activeParts.values()) discardFullPagePart(part);
    await restoreDocumentScroll(tabId, doc.scrollX, doc.scrollY);
    await restoreScrollbars(tabId);
  }
}

// Chromium can rasterize a document outside the visible viewport directly. Do not use
// Emulation.setDeviceMetricsOverride here: enlarging the viewport visibly reflows responsive apps
// while the user-triggered capture is running.
async function captureDocumentHeadless(tabId, documentInfo) {
  if (!(await attachDebugger(tabId))) return null;

  try {
    await waitForImages(tabId);
    let stableDocumentInfo = await waitForDocumentLayout(tabId, documentInfo);
    let result = null;
    for (let attempt = 0; attempt < FULL_PAGE_LAYOUT_ATTEMPTS; attempt += 1) {
      result = await captureDocumentParts(tabId, stableDocumentInfo);

      const latest = await measureDocument(tabId).catch(() => null);
      if (
        !latest ||
        (latest.docHeight <= stableDocumentInfo.docHeight + 4 && latest.width <= stableDocumentInfo.width + 4)
      ) {
        return result;
      }
      result = null;
      stableDocumentInfo = await waitForDocumentLayout(tabId, latest);
    }
    return result;
  } catch (error) {
    console.warn('Full-page capture failed, using the visible frame:', error.message);
    return null;
  } finally {
    const currentDocumentInfo = await measureDocument(tabId).catch(() => null);
    if (
      currentDocumentInfo &&
      (Math.abs(currentDocumentInfo.scrollX - documentInfo.scrollX) >= 2 ||
        Math.abs(currentDocumentInfo.scrollY - documentInfo.scrollY) >= 2)
    ) {
      await restoreDocumentScroll(tabId, documentInfo.scrollX, documentInfo.scrollY);
    }
    // The debugger is only needed for the instant of the shot, so let go of it immediately - that
    // is what makes the "started debugging this browser" banner disappear right away.
    await detachDebugger();
  }
}

async function captureExpandedScrollerHeadless(tabId, scroller) {
  if (!(await attachDebugger(tabId))) return null;
  try {
    if (!(await expandScrollerForHeadless(tabId, scroller.scrollHeight))) return null;
    const expandedDocument = await waitForDocumentLayout(tabId, await measureDocument(tabId));
    return await captureDocumentHeadless(tabId, expandedDocument);
  } finally {
    await restoreExpandedScroller(tabId);
    await detachDebugger();
  }
}

function scrollerCaptureStops(scroller) {
  const totalTravel = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const overlap = Math.min(SCROLLER_FRAME_OVERLAP, Math.floor(Math.max(scroller.rectHeight, 1) / 3));
  const step = Math.max(scroller.rectHeight - overlap, 80);
  const stops = [];
  for (let top = 0; top < totalTravel; top += step) stops.push(top);
  if (!stops.length || stops[stops.length - 1] !== totalTravel) stops.push(totalTravel);
  return stops;
}

function scrollerCaptureWatchdogMs(scroller) {
  const estimate =
    scrollerCaptureStops(scroller).length * FULL_PAGE_SCROLLER_FRAME_ESTIMATE_MS +
    FULL_PAGE_SCROLLER_WATCHDOG_OVERHEAD_MS;
  return Math.max(FULL_PAGE_WATCHDOG_MS, Math.min(FULL_PAGE_SCROLLER_WATCHDOG_MAX_MS, estimate));
}

function drawScrollerChrome(part, firstBitmap, scroller, totalHeight, sourceScaleX, sourceScaleY, outputScale) {
  const { viewportWidth, viewportHeight, rectTop, rectLeft, rectWidth } = scroller;
  const topSourceHeight = Math.min(firstBitmap.height, rectTop * sourceScaleY);
  if (topSourceHeight > 0) {
    drawBitmapIntoFullPagePart(
      part,
      firstBitmap,
      { x: 0, y: 0, width: firstBitmap.width, height: topSourceHeight },
      { x: 0, y: 0, width: viewportWidth, height: rectTop },
      outputScale
    );
  }

  const railHeight = Math.max(0, viewportHeight - rectTop);
  const railSourceHeight = Math.min(firstBitmap.height - topSourceHeight, railHeight * sourceScaleY);
  const extendRail = (left, width) => {
    if (width <= 0 || railHeight <= 0 || railSourceHeight <= 0) return;
    const sourceLeft = left * sourceScaleX;
    drawBitmapIntoFullPagePart(
      part,
      firstBitmap,
      { x: sourceLeft, y: topSourceHeight, width: width * sourceScaleX, height: railSourceHeight },
      { x: left, y: rectTop, width, height: railHeight },
      outputScale
    );

    const extensionTop = rectTop + railHeight;
    if (extensionTop >= totalHeight) return;
    drawBitmapIntoFullPagePart(
      part,
      firstBitmap,
      { x: sourceLeft, y: topSourceHeight + railSourceHeight - 1, width: width * sourceScaleX, height: 1 },
      { x: left, y: extensionTop, width, height: totalHeight - extensionTop },
      outputScale
    );
  };

  extendRail(0, rectLeft);
  extendRail(rectLeft + rectWidth, Math.max(0, viewportWidth - (rectLeft + rectWidth)));
}

function drawScrollerBottom(part, lastBitmap, scroller, totalHeight, sourceScaleY, outputScale) {
  const sourceTop = Math.min(lastBitmap.height, (scroller.rectTop + scroller.rectHeight) * sourceScaleY);
  const sourceHeight = lastBitmap.height - sourceTop;
  if (sourceHeight <= 0) return;
  const height = sourceHeight / sourceScaleY;
  drawBitmapIntoFullPagePart(
    part,
    lastBitmap,
    { x: 0, y: sourceTop, width: lastBitmap.width, height: sourceHeight },
    { x: 0, y: totalHeight - height, width: scroller.viewportWidth, height },
    outputScale
  );
}

// App-shell content only exists while its pane is scrolled, so capture every overlapping viewport
// slice and encode bounded, adjacent output parts instead of building one unbounded canvas.
async function captureScrollerStitch(tabId, windowId, scroller) {
  const { viewportWidth, viewportHeight, rectTop, rectLeft, rectWidth, rectHeight, dpr } = scroller;
  const stops = scrollerCaptureStops(scroller);
  const belowHeight = Math.max(0, viewportHeight - (rectTop + rectHeight));
  const totalHeight = Math.ceil(rectTop + scroller.scrollHeight + belowHeight);
  const plan = fullPageCapturePlan(viewportWidth, totalHeight, dpr);
  const outputScale = Math.max(1, Number(dpr) || 1) * plan.captureScale;
  const progressTotal = stops.length + plan.tiles.length * 2;
  const activeParts = new Map();
  const parts = [];
  let firstBitmap = null;
  let lastBitmap = null;
  let sourceScaleX = 1;
  let sourceScaleY = 1;
  let nextPartToCreate = 0;
  let nextPartToFinish = 0;

  const createPart = (index) => {
    const part = createFullPagePart(plan.tiles[index], viewportWidth, outputScale);
    drawScrollerChrome(part, firstBitmap, scroller, totalHeight, sourceScaleX, sourceScaleY, outputScale);
    activeParts.set(index, part);
  };

  const ensurePartsThrough = (bottom) => {
    while (nextPartToCreate < plan.tiles.length && plan.tiles[nextPartToCreate].top < bottom) {
      createPart(nextPartToCreate);
      nextPartToCreate += 1;
    }
  };

  const finishPart = async (index) => {
    const part = activeParts.get(index);
    if (!part) return;
    const partNumber = parts.length + 1;
    await reportFullPageProgress(
      tabId,
      `Assembling full page ${partNumber} of ${plan.tiles.length}`,
      stops.length + parts.length,
      progressTotal
    );
    let rawDataUrl;
    try {
      rawDataUrl = await canvasToDataUrl(
        part.canvas,
        `image/${plan.format}`,
        plan.format === 'jpeg' ? FULL_PAGE_TILE_JPEG_QUALITY / 100 : undefined
      );
    } finally {
      discardFullPagePart(part);
      activeParts.delete(index);
    }
    parts.push({ rawDataUrl });
    await reportFullPageProgress(
      tabId,
      `Assembled full page ${partNumber} of ${plan.tiles.length}`,
      stops.length + parts.length,
      progressTotal
    );
  };

  const finishPartsBefore = async (top) => {
    while (nextPartToFinish < plan.tiles.length) {
      const part = activeParts.get(nextPartToFinish);
      if (!part || part.top + part.height > top) break;
      await finishPart(nextPartToFinish);
      nextPartToFinish += 1;
    }
  };

  try {
    await hideScrollbars(tabId);
    await reportFullPageProgress(tabId, 'Preparing scrollable page', 0, progressTotal);
    for (let index = 0; index < stops.length; index += 1) {
      const target = stops[index];
      await reportFullPageProgress(tabId, `Capturing full page ${index + 1} of ${stops.length}`, index, progressTotal);
      const { ok, scrollTop } = await scrollScrollerTo(tabId, SCROLLER_MARK_ATTR, target);
      if (!ok || Math.abs(scrollTop - target) > 2) throw new Error('Could not reach a scrollable page section.');
      await delay(450);

      let dataUrl;
      await setFullPageProgressVisibility(tabId, true);
      try {
        // Must target the recorded tab's own window explicitly - omitting it captures whatever
        // window the OS currently has focused, which can be a different one entirely.
        dataUrl = await captureVisibleTabWithRetry(windowId);
      } finally {
        await setFullPageProgressVisibility(tabId, false);
      }

      const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
      const isFirst = firstBitmap === null;
      const isLast = index === stops.length - 1;
      try {
        if (isFirst) {
          firstBitmap = bitmap;
          sourceScaleX = bitmap.width / viewportWidth;
          sourceScaleY = bitmap.height / viewportHeight;
        }
        if (isLast) lastBitmap = bitmap;

        const destinationTop = rectTop + scrollTop;
        const destinationBottom = destinationTop + rectHeight;
        await finishPartsBefore(destinationTop);
        ensurePartsThrough(destinationBottom);
        for (const part of activeParts.values()) {
          drawBitmapIntoFullPagePart(
            part,
            bitmap,
            {
              x: rectLeft * sourceScaleX,
              y: rectTop * sourceScaleY,
              width: rectWidth * sourceScaleX,
              height: rectHeight * sourceScaleY
            },
            { x: rectLeft, y: destinationTop, width: rectWidth, height: rectHeight },
            outputScale
          );
        }
      } finally {
        if (!isFirst && !isLast) bitmap.close();
      }
      await reportFullPageProgress(tabId, `Captured full page ${index + 1} of ${stops.length}`, index + 1, progressTotal);
    }

    if (!firstBitmap || !lastBitmap) return null;
    ensurePartsThrough(totalHeight);
    for (const part of activeParts.values()) {
      drawScrollerBottom(part, lastBitmap, scroller, totalHeight, sourceScaleY, outputScale);
    }
    await finishPartsBefore(Number.POSITIVE_INFINITY);
    return {
      parts,
      captureScale: plan.captureScale,
      progressTotal,
      progressCompleted: stops.length + plan.tiles.length,
      trimBlankMargins: parts.length === 1
    };
  } finally {
    if (lastBitmap && lastBitmap !== firstBitmap) lastBitmap.close();
    firstBitmap?.close();
    for (const part of activeParts.values()) discardFullPagePart(part);
    await scrollScrollerTo(tabId, SCROLLER_MARK_ATTR, scroller.scrollTop);
    await clearScrollerMark(tabId);
    await restoreScrollbars(tabId);
  }
}

// Direct Chromium rasterization does not alter the live viewport or scroll position. If it is not
// available, retain the ordinary visible frame rather than scrolling the user's document or pane.
async function captureFullPagePassive(tabId, documentInfo) {
  const doc = documentInfo || (await measureDocument(tabId).catch(() => null));
  if (!doc?.viewportHeight || !HAS_DEBUGGER) return null;
  const scroller = await findScroller(tabId).catch(() => null);
  if (scroller?.scrollHeight > doc.docHeight + 4) {
    return captureExpandedScrollerHeadless(tabId, scroller);
  }
  await clearScrollerMark(tabId);
  if (!(doc.docHeight > doc.viewportHeight + 4)) return null;
  return captureDocumentHeadless(tabId, doc);
}

// A page that never settles (throttled background tab, an element that keeps growing, a stalled
// network wait) must never be allowed to stall the whole recording - past the watchdog, give up and
// fall back to the ordinary visible frame instead. The badge shows "..." for the same reason: a
// multi-second full-page capture must not look identical to the extension having stopped responding.
async function captureFullPageWithWatchdog(tabId, captureRequest) {
  const state = await getState();
  await chrome.action.setBadgeText({ text: state.recording && !state.paused ? '\u2026' : '' });
  try {
    const documentInfo = await measureDocument(tabId).catch(() => null);
    const watchdogMs = FULL_PAGE_WATCHDOG_MS;
    const FULL_PAGE_TIMEOUT_TOKEN = Symbol('full-page-timeout');
    let timeoutId;
    const timeout = new Promise((resolve) => {
      timeoutId = setTimeout(() => resolve(FULL_PAGE_TIMEOUT_TOKEN), watchdogMs);
    });
    try {
      const captureWork = captureFullPagePassive(tabId, documentInfo).catch(() => null);
      const result = await Promise.race([
        waitForCaptureOperation(captureRequest, captureWork),
        timeout
      ]);
      if (result === FULL_PAGE_TIMEOUT_TOKEN) {
        logLine(`FULL_PAGE_WATCHDOG exceeded ${watchdogMs}ms, using the visible frame instead`);
        return null;
      }
      return result;
    } finally {
      clearTimeout(timeoutId);
    }
  } finally {
    await updateBadge(await getState());
  }
}

async function storeFrame(frame) {
  await putFrame(frame);
}

async function clearStoredFrames() {
  await clearFrames();
}

function completedEvidenceFor(state) {
  const evidence = state?.completedEvidence;
  return evidence && evidence.sessionId === state?.sessionId ? evidence : null;
}

function hasSelectedCaptureFolder(state) {
  return Boolean(state.outputFolder?.name);
}

function savesToSelectedFolder(state) {
  return hasSelectedCaptureFolder(state) && !state.folderAccessNeeded;
}

const FOLDER_PERMISSION_ERROR = 'JSHOTZ_FOLDER_PERMISSION_REQUIRED';

function folderPermissionError() {
  const error = new Error(
    'The selected capture folder needs permission again. Click "Reconnect capture folder" to continue.'
  );
  error.code = FOLDER_PERMISSION_ERROR;
  return error;
}

function needsFolderReconnect(error) {
  return error?.code === FOLDER_PERMISSION_ERROR;
}

function normalizeFolderAccessError(error) {
  if (needsFolderReconnect(error)) return error;
  if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') {
    return folderPermissionError();
  }
  return error;
}

async function writableCaptureFolder() {
  const directoryHandle = await getSavedCaptureFolder();
  if (!directoryHandle) throw folderPermissionError();
  return directoryHandle;
}

async function writableSelectedCaptureFolder(state) {
  const directoryHandle = await writableCaptureFolder();
  if (directoryHandle.name !== state.outputFolder?.name) throw folderPermissionError();
  return directoryHandle;
}

function recoveryAnchorFor(state) {
  const savedToFolder = hasSelectedCaptureFolder(state);
  return {
    sessionId: state.sessionId,
    sessionFolderName: state.sessionFolderName || null,
    destination: savedToFolder ? 'selected-folder' : 'downloads',
    outputFolderName: savedToFolder ? state.outputFolder.name : null,
    downloadDirectory: sessionDownloadDirectory(state),
    recordedAt: new Date().toISOString()
  };
}

async function saveRecoveryAnchor(state) {
  if (!state?.sessionId) return;
  const anchor = recoveryAnchorFor(state);
  await chrome.storage.local.set({ [RECOVERY_ANCHOR_KEY]: anchor }).catch(() => {});
  logLine(
    `RECOVERY_ANCHOR session=${anchor.sessionId} destination=${anchor.destination} ` +
    `folder=${anchor.outputFolderName || anchor.downloadDirectory}`
  );
}

async function recoveryAnchorForSession(state) {
  const stored = await chrome.storage.local.get(RECOVERY_ANCHOR_KEY).catch(() => ({}));
  const anchor = stored?.[RECOVERY_ANCHOR_KEY];
  if (anchor?.sessionId && anchor.sessionId === state.sessionId) return anchor;
  return recoveryAnchorFor(state);
}

// The recording a browser crash or restart ended, if it can still be continued in place.
function interruptedResumeTarget(state) {
  const interrupted = state?.interruptedRecording;
  if (state?.recording || !state?.sessionId || interrupted?.sessionId !== state.sessionId) return null;
  return interrupted.resumeTarget || null;
}

// A recording stopped normally into Downloads/Jshotz/<session> can be continued in that same
// folder, with the next screenshot number, until a new recording replaces it.
function finishedDownloadsResumeTarget(state) {
  const evidence = completedEvidenceFor(state);
  if (state?.recording || state?.interruptedRecording || !evidence || evidence.outputFolderName) return null;
  if (!evidence.downloadDirectory || !state.captures?.length) return null;
  return {
    sessionId: state.sessionId,
    sessionFolderName: state.sessionFolderName || null,
    destination: 'downloads',
    outputFolderName: null,
    downloadDirectory: evidence.downloadDirectory,
    finished: true
  };
}

function interruptedCompletedEvidence(state, target = recoveryAnchorFor(state)) {
  if (!state.sessionId || !state.captures.length) return null;
  const savedToFolder = target.destination === 'selected-folder' && Boolean(target.outputFolderName);
  return {
    sessionId: state.sessionId,
    captureCount: state.captures.length,
    outputFolderName: savedToFolder ? target.outputFolderName : null,
    downloadDirectory: savedToFolder ? null : target.downloadDirectory || sessionDownloadDirectory(state),
    completedAt: new Date().toISOString(),
    cleanDocument: !isMobileMode(state) && Boolean(state.settings?.cleanDocument),
    captureMode: state.settings?.captureMode,
    interrupted: true
  };
}

async function writableCompletedEvidenceFolder(evidence) {
  const directoryHandle = await writableCaptureFolder();
  if (directoryHandle.name !== evidence?.outputFolderName) throw folderPermissionError();
  return directoryHandle;
}

async function writeSelectedCaptureFolderFile(name, contents) {
  try {
    await writeCaptureFolderFile(await writableCaptureFolder(), name, contents);
  } catch (error) {
    throw normalizeFolderAccessError(error);
  }
}

async function cleanupCaptureResources({ restoreDownloadUi = true, clearFrames = true, clearSessionControl = true } = {}) {
  stopMobileWatcher();
  await closeScreenWindow().catch(() => {});
  await closeOffscreen().catch(() => {});
  await detachDebugger().catch(() => {});
  if (clearFrames) await clearStoredFrames().catch(() => {});
  if (clearSessionControl) await chrome.storage.local.remove(SESSION_CONTROL_KEY).catch(() => {});
  await clearSessionTracking().catch(() => {});
  if (restoreDownloadUi) await setDownloadUi(true).catch(() => {});
  apiQueue = [];
  apiHeaderRecords = [];
  clearNewTabLinkTargets();
  pendingUserActionCaptures.clear();
  pendingNavigationTabIds.clear();
  lastRawCaptureHash = '';
  lastTabTitles.clear();
  sessionRecoveryPending = false;
  recoveredSessionId = null;
}

async function interruptRecordingAfterBrowserRestart() {
  const state = await getState();
  if (!state.recording) {
    sessionRecoveryPending = false;
    return state;
  }

  logLine(`SESSION_INTERRUPTED browser-restart captures=${state.captures.length}`);
  const resumeTarget = await recoveryAnchorForSession(state);
  await configureDiagnosticHooks(state.trackedTabIds, false);
  await configureApiHooks(state.trackedTabIds, false);
  await cleanupCaptureResources({ clearFrames: false });
  const interruptedAt = new Date().toISOString();
  const next = await setState({
    recording: false,
    paused: false,
    captureGeneration: 0,
    tabId: null,
    windowId: null,
    streamActive: false,
    screenShareStatus: 'not-required',
    screenShareId: null,
    fullPageProgress: null,
    downloadIds: [],
    outputFolder: null,
    pendingResumeFolder: null,
    sessionFolderName: resumeTarget.sessionFolderName || state.sessionFolderName,
    completedEvidence: interruptedCompletedEvidence(state, resumeTarget),
    settings: { cleanDocument: false, cleanDocumentOptOut: false, captureApi: false, mobileApiTable: false },
    interruptedRecording: {
      sessionId: state.sessionId,
      captureCount: state.captures.length,
      interruptedAt,
      resumeTarget
    },
    folderWrittenFiles: [],
    folderAccessNeeded: false,
    lastError: null
  });
  await updateBadge(next);
  await flushLog();
  return next;
}

// Images the user adds by hand (clipboard paste, the floating Camera button) are not automatic capture.
const MANUAL_IMAGE_MODES = new Set(['clipboard', 'camera']);

// Clipboard screenshots are added by hand, so they stay allowed while automatic capture is paused
// (pausing bumps captureGeneration); they only need the same recording session.
function isClipboardSessionActive(state, sessionId) {
  return Boolean(state.recording && sessionId && state.sessionId === sessionId);
}

function isActiveCapture(state, sessionId, captureGeneration) {
  return (
    state.recording &&
    !state.paused &&
    state.sessionId === sessionId &&
    state.captureGeneration === captureGeneration
  );
}

function captureRequestKey(sessionId, captureGeneration) {
  return `${sessionId}:${captureGeneration}`;
}

function cancelCaptureRequest(sessionId, captureGeneration) {
  const signals = captureCancellationSignals.get(captureRequestKey(sessionId, captureGeneration));
  if (!signals) return;
  for (const signal of signals) signal();
}

function watchCaptureCancellation(captureRequest) {
  const key = captureRequestKey(captureRequest.sessionId, captureRequest.captureGeneration);
  let timer;
  let disposed = false;
  let resolveCancellation;
  const promise = new Promise((resolve) => {
    resolveCancellation = resolve;
  });
  const signals = captureCancellationSignals.get(key) || new Set();
  signals.add(resolveCancellation);
  captureCancellationSignals.set(key, signals);

  const checkState = async () => {
    if (disposed) return;
    if (!(await isCaptureRequestActive(captureRequest).catch(() => false))) {
      resolveCancellation();
      return;
    }
    timer = setTimeout(checkState, 250);
  };
  void checkState();

  return {
    promise,
    dispose() {
      disposed = true;
      clearTimeout(timer);
      signals.delete(resolveCancellation);
      if (!signals.size) captureCancellationSignals.delete(key);
    }
  };
}

async function waitForCaptureOperation(captureRequest, operation) {
  if (!captureRequest) return operation;
  const cancellation = watchCaptureCancellation(captureRequest);
  try {
    return await Promise.race([operation, cancellation.promise.then(() => null)]);
  } finally {
    cancellation.dispose();
  }
}

async function isCaptureRequestActive(captureRequest) {
  const state = await getState();
  return isActiveCapture(state, captureRequest.sessionId, captureRequest.captureGeneration);
}

function isSupersededTransition(captureRequest) {
  const supersededBy = captureRequest.target?.supersededBy;
  if (!PAGE_TRANSITION_REASONS.has(captureRequest.reason) || !transitionSuperseded(captureRequest.target)) return false;
  logLine(
    `CAPTURE_SUPERSEDED #${captureRequest.requestSequence} ${captureRequest.reason} ` +
      `by #${supersededBy} expectedUrl=${shortUrl(captureRequest.expectedUrl)}`
  );
  return true;
}

async function performCapture(captureRequest) {
  const startedAt = Date.now();
  const initialState = await getState();
  if (isMobileMode(initialState)) return;
  if (captureRequest.settings.captureMode === 'screen' && !hasConfirmedScreenShare(initialState)) {
    // The shared screen is not usable right now. Keep the screenshot from the browser tab instead of
    // losing the action, and keep prompting the user to select the screen again.
    logLine(
      `CAPTURE_TAB_FALLBACK #${captureRequest.requestSequence} ${captureRequest.reason}: ` +
        'screen share is not confirmed healthy'
    );
    captureRequest.settings = { ...captureRequest.settings, captureMode: 'tab' };
    captureRequest.screenActionPage = null;
    captureRequest.tabFallbackFromScreen = true;
    if (captureRequest.target) captureRequest.target = { ...captureRequest.target, highlight: null };
    await notifyScreenShareNeeded(
      'Screenshots are being captured from the browser tab until the screen is shared again.',
      { missedCapture: false }
    ).catch(() => {});
  }
  const {
    reason,
    label,
    sessionId,
    captureGeneration,
    target,
    settings,
    modal
  } = captureRequest;
  const state = await getState();
  const wantsFullPage = settings.fullPage && FULL_PAGE_REASONS.has(reason);
  if (!isActiveCapture(state, sessionId, captureGeneration)) return;
  if (isSupersededTransition(captureRequest)) return;
  if (captureRequest.transitionSkip) {
    logLine(
      `CAPTURE_SKIPPED_STALE #${captureRequest.requestSequence} ${reason} at-event ` +
        `expectedUrl=${shortUrl(captureRequest.expectedUrl)} actualUrl=${shortUrl(captureRequest.transitionSkipUrl)} ` +
        `(page was replaced before it finished rendering)`
    );
    return;
  }

  // An action frame already holds the pixels and page details from the moment of the action, so
  // there is nothing left to settle or render-wait for. Skipping both keeps the queue short enough
  // that later actions still get a frame of their own.
  const hasActionFrame = Boolean(captureRequest.bufferedViewportDataUrl);
  const actionAgeMs = Date.now() - captureRequest.actionAt;
  if (
    !hasActionFrame &&
    !captureRequest.bufferedScreenFrameId &&
    ACTION_FRAME_REASONS.has(reason) &&
    (settings.captureMode === 'tab' || settings.captureMode === 'api') &&
    actionAgeMs > MAX_LIVE_ACTION_CAPTURE_AGE_MS
  ) {
    logLine(
      `CAPTURE_SKIPPED_LATE #${captureRequest.requestSequence} ${reason}${label ? ` "${label}"` : ''} ` +
        `age=${actionAgeMs}ms: no action-time frame, a live grab would show a later page`
    );
    return;
  }
  // Let the page settle (navigation paint, click-driven UI updates) before grabbing the frame.
  const settle =
    hasActionFrame || captureRequest.bufferedScreenFrameId || reason === 'toggle' ||
    reason === 'modal-toggle'
      ? 0
      : reason === 'navigation'
        ? 600
        : reason === 'devtools-panel'
          ? 150
          : reason === 'dialog-opened'
            ? 550
            : 450;
  if (settle) await delay(settings.captureApi ? settle + 500 : settle);

  await waitForNewTabLinkTarget(target);
  const tabId = target?.tabId;
  if (!Number.isSafeInteger(tabId)) return;
  if (!hasActionFrame) {
    // Cheap URL check first: a transition whose page has already been replaced would only be
    // discarded after the render wait, holding up every capture queued behind it.
    if (captureRequest.expectedUrl) {
      const currentTab = await chrome.tabs.get(tabId).catch(() => null);
      if (currentTab?.url && !samePageUrl(captureRequest.expectedUrl, currentTab.url)) {
        logLine(
          `CAPTURE_SKIPPED_STALE #${captureRequest.requestSequence} ${reason} before-render-wait ` +
            `expectedUrl=${shortUrl(captureRequest.expectedUrl)} actualUrl=${shortUrl(currentTab.url)}`
        );
        return;
      }
    }
    const settled = await waitForRenderedPage(tabId, reason, Math.max(0, pendingCaptureCount - 1), {
      expectedUrl: captureRequest.expectedUrl
    });
    if (isSupersededTransition(captureRequest)) return;
    if (settled?.aborted === 'url-changed' || settled?.aborted === 'tab-closed') {
      logLine(
        `CAPTURE_SKIPPED_STALE #${captureRequest.requestSequence} ${reason} during-render-wait ` +
          `expectedUrl=${shortUrl(captureRequest.expectedUrl)} actualUrl=${shortUrl(settled.url || '')}`
      );
      return;
    }
  }
  const latest = await getState();
  if (!isActiveCapture(latest, sessionId, captureGeneration)) return;
  if (
    reason === 'devtools-update' &&
    (latest.settings.captureMode !== 'screen' || !hasConfirmedScreenShare(latest))
  ) {
    logLine('CAPTURE_SKIPPED devtools-update: screen mode is no longer confirmed healthy.');
    return;
  }

  // Refresh the tab after waiting. Its old title and URL may describe the page before the action.
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) {
    sessionRecoveryPending = true;
    await setState({ lastError: 'Recording target is unavailable. Open the popup to resume on the active tab.' });
    return;
  }

  // A buffered frame was taken while its page was visible and current. Re-validating it against the
  // live tab would drop correct evidence just because the user has already moved on.
  if (!hasActionFrame && !wantsFullPage && settings.captureMode !== 'screen' && !(await isVisibleCaptureTarget(tab))) {
    logLine(`CAPTURE_SKIPPED ${reason}${label ? ` "${label}"` : ''}: the action tab is no longer visible.`);
    return;
  }

  const page = hasActionFrame
    ? {
      title: captureRequest.bufferedViewportTitle || captureRequest.bufferedViewportUrl || 'Untitled page',
      documentTitle: '',
      url: captureRequest.bufferedViewportUrl
    }
    : target?.otherScreen
      ? { title: OTHER_SCREEN_TITLE, documentTitle: '', url: OTHER_SCREEN_URL }
      : target?.leavingPage
        ? { title: target.leavingPage.title, documentTitle: '', url: target.leavingPage.url }
        : settings.captureMode === 'screen' && captureRequest.screenActionPage
      ? captureRequest.screenActionPage
      : await getPageContext(tab.id, tab);
  if (!matchesExpectedPage(captureRequest, page)) {
    logLine(
      `CAPTURE_SKIPPED_STALE #${captureRequest.requestSequence} ${reason}${label ? ` "${label}"` : ''} ` +
        `expectedUrl=${shortUrl(captureRequest.expectedUrl)} actualUrl=${shortUrl(page.url)} ` +
        `expectedTitle=${captureRequest.expectedTitle || '(none)'} actualTitle=${page.documentTitle || '(none)'}`
    );
    return;
  }
  logLine(
    `PERFORM_CAPTURE #${captureRequest.requestSequence} page-settled ` +
    `reason=${reason} title="${page.title}" url=${shortUrl(page.url)}`
  );

  // Full-page capture renders the page itself, not whatever surface a mode normally captures - that
  // applies just as well in Screen/window and API mode as it does in Tab viewport mode. The queue
  // watchdog above is what actually guards against this hanging the rest of the recording, so this
  // no longer needs to be restricted to specific modes to stay safe.
  let fullPage = null;
  try {
    if (wantsFullPage) {
      await reportFullPageProgress(tab.id, 'Preparing full-page screenshot', 0, 1);
      fullPage = await captureFullPageWithWatchdog(tab.id, captureRequest);
    }
    if (!(await isActiveCapture(await getState(), sessionId, captureGeneration))) return;
    const fullPageInfo = wantsFullPage
      ? fullPage?.parts
        ? `parts=${fullPage.parts.length} scale=${Math.round(fullPage.captureScale * 100)}%`
        : fullPage
          ? 'ok'
          : 'fell back to visible frame'
      : 'n/a';
    // The title and URL have to describe the buffered frame, not the page that replaced it.
    const usesBufferedViewport = Boolean(captureRequest.bufferedViewportDataUrl);
    const capture = {
      title: usesBufferedViewport && captureRequest.bufferedViewportTitle
        ? captureRequest.bufferedViewportTitle
        : page.title,
      url: usesBufferedViewport ? captureRequest.bufferedViewportUrl : page.url,
      reason,
      label,
      startedAt,
      actionAt: captureRequest.actionAt,
      requestSequence: captureRequest.requestSequence,
      sessionId,
      captureGeneration,
      mode: settings.captureMode,
      fullPageInfo,
      // Screen/window and direct whole-page images do not share the page viewport coordinate system.
      modal: !wantsFullPage && (settings.captureMode === 'tab' || settings.captureMode === 'api') ? modal : null,
      highlight: wantsFullPage ? null : target?.highlight || null,
      highlightSurface: settings.captureMode === 'screen' ? 'screen' : 'viewport',
      highlightReference: wantsFullPage ? null : captureRequest.highlightReferenceDataUrl || null,
      // A full-page render is the page itself, so it is already a viewport-only image.
      viewportOnly: Boolean(fullPage)
    };

    if (fullPage?.parts?.length) {
      return await persistFullPageParts({
        ...capture,
        tabId: tab.id,
        parts: fullPage.parts,
        progressTotal: fullPage.progressTotal,
        progressCompleted: fullPage.progressCompleted,
        trimBlankMargins: fullPage.trimBlankMargins
      });
    }

    let rawDataUrl;
    if (typeof fullPage === 'string') {
      rawDataUrl = fullPage;
      logLine(`PERFORM_CAPTURE #${captureRequest.requestSequence} using-full-page-string`);
    } else {
      if (wantsFullPage) await setFullPageProgressVisibility(tab.id, true);
      try {
        logLine(`PERFORM_CAPTURE #${captureRequest.requestSequence} grab-start usesBufferedViewport=${usesBufferedViewport}`);
        rawDataUrl = await grabPngDataUrl(captureRequest, tab);
        rawDataUrl = await grabSettledTransitionFrame(captureRequest, tab, rawDataUrl);
        logLine(`PERFORM_CAPTURE #${captureRequest.requestSequence} grab-complete rawDataUrlLength=${rawDataUrl ? rawDataUrl.length : 0}`);
        if (!usesBufferedViewport && capture.highlight && settings.captureMode !== 'screen') {
          await refreshActionHighlight(target);
          capture.highlight = target?.highlight || null;
        }
      } finally {
        if (wantsFullPage) await setFullPageProgressVisibility(tab.id, false);
      }
    }
    // A transition frame is retaken once the page settles, so read the details off the frame that
    // was actually kept rather than the ones collected before the wait.
    const frameTakenAt = usesBufferedViewport && captureRequest.bufferedViewportAt
      ? captureRequest.bufferedViewportAt
      : captureRequest.bufferedScreenFrameId && captureRequest.bufferedScreenFrameAt
        ? captureRequest.bufferedScreenFrameAt
        : Date.now();
    const orderAt = PAGE_TRANSITION_REASONS.has(reason)
      ? Math.max(frameTakenAt, Number(captureRequest.actionAt) || 0)
      : null;
    // Signed: a picture grabbed just before the click (or an earlier frame of the same page) is
    // before the action, one grabbed after a backlog is later. Shown on every page of the document.
    const actionMs = Number(captureRequest.actionAt) || 0;
    const imageLagMs = actionMs ? Math.round(frameTakenAt - actionMs) : null;
    const settledPage = !usesBufferedViewport && PAGE_TRANSITION_REASONS.has(reason)
      ? await getPageContext(tab.id, await chrome.tabs.get(tab.id).catch(() => tab))
      : null;
    // A screen capture that fell back to the tab has no screen coordinates to draw highlights on.
    if (captureRequest.tabFallbackFromScreen) {
      capture.mode = 'tab';
      capture.highlight = null;
      capture.highlightSurface = 'viewport';
      capture.modal = null;
    }
    // An action with no picture from its own moment, grabbed after the page had already changed,
    // shows the page that loaded afterwards. The document says so instead of passing it off.
    const actionPageUrl = target?.pageUrl || '';
    const pageChanged = !usesBufferedViewport && ACTION_FRAME_REASONS.has(reason) &&
      settings.captureMode !== 'screen' && Boolean(actionPageUrl) && Boolean(capture.url) &&
      !samePageUrl(actionPageUrl, capture.url);
    return await persistCapture({
      ...capture,
      ...(settledPage ? { title: settledPage.title, url: settledPage.url } : {}),
      orderAt,
      imageLagMs,
      pageChanged,
      ...(pageChanged ? { highlight: null } : {}),
      rawDataUrl,
      cleanDataUrl: capture.mode === 'screen' && !capture.viewportOnly
        ? captureRequest.cleanViewportDataUrl || null
        : null,
      cleanModal: wantsFullPage ? null : modal
    });
  } finally {
    if (wantsFullPage) await clearFullPageProgress(tab.id);
  }
}

function fullPagePartTitle(title, index, count) {
  return count > 1 ? `${title} (part ${index + 1} of ${count})` : title;
}

function fullPagePartLabel(label, index, count) {
  if (count === 1) return label;
  const part = `part ${index + 1} of ${count}`;
  return label ? `${label} - ${part}` : part;
}

async function persistFullPageParts({
  tabId,
  parts,
  progressTotal,
  progressCompleted = parts.length,
  trimBlankMargins: shouldTrimBlankMargins,
  ...capture
}) {
  const apiRows = apiQueue;
  apiQueue = [];
  const entries = [];

  try {
    for (let index = 0; index < parts.length; index += 1) {
      await reportFullPageProgress(
        tabId,
        `Saving full page ${index + 1} of ${parts.length}`,
        progressCompleted + index,
        progressTotal
      );
      let rawDataUrl = parts[index].rawDataUrl;
      parts[index].rawDataUrl = null;
      if (shouldTrimBlankMargins && parts.length === 1) {
        rawDataUrl = await trimBlankMargins(rawDataUrl);
      }

      const entry = await persistCapture({
        ...capture,
        rawDataUrl,
        title: fullPagePartTitle(capture.title, index, parts.length),
        label: fullPagePartLabel(capture.label, index, parts.length),
        apiRows: index === 0 ? apiRows : [],
        titleBar: index === 0,
        jpegQuality: parts.length > 1 ? 0.9 : undefined
      });
      if (entry) entries.push(entry);
      await reportFullPageProgress(
        tabId,
        `Saved full page ${index + 1} of ${parts.length}`,
        progressCompleted + index + 1,
        progressTotal
      );
    }
  } catch (error) {
    if (!entries.length && apiRows.length) apiQueue = [...apiRows, ...apiQueue].slice(-12);
    throw error;
  } finally {
    for (const part of parts) part.rawDataUrl = null;
  }

  return entries;
}

// The manifest is a crash-recovery checkpoint that rewrites every entry, so it gets more expensive
// as a session grows. Write it once the queue has caught up, or periodically during a long burst,
// rather than making every screenshot wait for it. Stop always writes a final one.
const MANIFEST_CHECKPOINT_MAX_GAP_MS = 5000;
const DOWNLOADS_MANIFEST_MAX_GAP_MS = 30000;
const MANIFEST_FILENAME = 'flow-manifest.json';
const ACTIONS_FILENAME = 'flow-actions.json';

function shouldCheckpointManifest() {
  return pendingCaptureCount <= 1 ||
    Date.now() - lastManifestCheckpointAt >= MANIFEST_CHECKPOINT_MAX_GAP_MS;
}

function shouldCheckpointDownloadsManifest(sequence) {
  return shouldQueueInterimOutput(sequence) ||
    Date.now() - lastDownloadsManifestAt >= DOWNLOADS_MANIFEST_MAX_GAP_MS;
}

async function checkpointManifestMetadata(state, entries) {
  const earliest = orderCaptureFlow(entries)[0];
  return {
    startedAt: earliest?.actionAt ?? earliest?.capturedAt ?? new Date().toISOString(),
    endedAt: null,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    captureMode: state.settings.captureMode,
    debugLog: await readDebugLog()
  };
}

// Browser download ids are only meaningful in this browser session, so they stay out of the file.
function manifestEntry(capture) {
  const { downloadId, cleanDownloadId, ...entry } = capture;
  return entry;
}

function manifestDataUrl(manifest) {
  return 'data:application/json;base64,' +
    btoa(unescape(encodeURIComponent(JSON.stringify(manifest, null, 2))));
}

// In Downloads mode the manifest is a single file that every checkpoint overwrites. Checkpoints
// are coalesced and run one at a time so an older snapshot can never land after a newer one, and
// the finished download is erased from Chrome's list so hundreds of rewrites do not pile up there.
let manifestWriteChain = Promise.resolve();
let downloadsManifestQueued = false;

async function writeDownloadsManifestFile(state, manifest, { keepDownloadRecord = false } = {}) {
  const downloadId = await downloadWithHiddenUi({
    url: manifestDataUrl(manifest),
    filename: `${sessionDownloadDirectory(state)}/${MANIFEST_FILENAME}`,
    saveAs: false,
    conflictAction: 'overwrite'
  });
  const downloadState = await waitForDownloadCompletion(downloadId);
  if (!keepDownloadRecord && Number.isSafeInteger(downloadId)) {
    await chrome.downloads.erase?.({ id: downloadId })?.catch?.(() => {});
  }
  return { downloadId, downloadState };
}

// A finished recording that was saved to Downloads keeps its manifest there too.
function manifestLivesInDownloads(state) {
  if (state.recording) return !hasSelectedCaptureFolder(state);
  const evidence = completedEvidenceFor(state);
  return Boolean(evidence) && !evidence.outputFolderName;
}

function queueDownloadsManifestCheckpoint() {
  if (downloadsManifestQueued) return manifestWriteChain;
  downloadsManifestQueued = true;
  manifestWriteChain = manifestWriteChain
    .catch(() => {})
    .then(async () => {
      downloadsManifestQueued = false;
      const state = await getState();
      if (!manifestLivesInDownloads(state)) return;
      const screenshots = orderCaptureFlow(
        state.captures.filter((capture) => capture.filename).map(manifestEntry)
      );
      const evidence = completedEvidenceFor(state);
      await writeDownloadsManifestFile(state, {
        sessionId: state.sessionId,
        ...(await checkpointManifestMetadata(state, screenshots)),
        ...(state.recording ? {} : { endedAt: evidence?.completedAt || new Date().toISOString() }),
        screenshotCount: screenshots.length,
        screenshots
      });
    })
    .catch((error) => {
      downloadsManifestQueued = false;
      logLine(`CAPTURE_MANIFEST_CHECKPOINT_FAILED downloads error=${error?.message || error}`);
    });
  return manifestWriteChain;
}

// Written as soon as a recording begins so a crash before the first screenshot still leaves a manifest.
async function writeInitialManifest(state, entries = []) {
  try {
    if (savesToSelectedFolder(state)) {
      await writeCaptureFolderManifest(
        await writableSelectedCaptureFolder(state),
        state.sessionId,
        entries.filter((capture) => capture.filename),
        await checkpointManifestMetadata(state, entries)
      );
    } else {
      lastDownloadsManifestAt = Date.now();
      await queueDownloadsManifestCheckpoint();
    }
    logLine(`MANIFEST_INITIAL session=${state.sessionId}`);
  } catch (error) {
    logLine(`CAPTURE_MANIFEST_CHECKPOINT_FAILED initial error=${error?.message || error}`);
  }
}

// Screenshot numbers are the key of every stored frame, saved file and manifest entry, so each one
// is claimed exactly once per session, in a single synchronous step.
let sequenceReservation = { sessionId: null, value: 0 };

function reserveSequence(state, provisional) {
  if (sequenceReservation.sessionId !== state.sessionId) {
    sequenceReservation = { sessionId: state.sessionId, value: 0 };
  }
  const next = Math.max(provisional, state.sequence + 1, sequenceReservation.value + 1);
  sequenceReservation.value = next;
  return next;
}

// Counted per service-worker lifetime, so a step's arrival id stays comparable after a restart.
const requestEpoch = Date.now();


async function persistCapture({
  rawDataUrl,
  title,
  url,
  reason,
  label,
  startedAt,
  actionAt,
  requestSequence,
  sessionId,
  captureGeneration,
  mode,
  fullPageInfo,
  modal,
  highlight = null,
  highlightSurface = 'viewport',
  highlightReference = null,
  orderAt = null,
  apiRows: suppliedApiRows,
  titleBar = true,
  jpegQuality,
  viewportOnly = false,
  imageLagMs = null,
  pageChanged = false,
  cleanDataUrl = null,
  cleanModal = null
}) {
  const stillActive = (current) => MANUAL_IMAGE_MODES.has(mode)
    ? isClipboardSessionActive(current, sessionId)
    : isActiveCapture(current, sessionId, captureGeneration);
  const state = await getState();
  if (!stillActive(state)) return;

  const settings = mode === 'mobile' ? mobileCaptureSettings(state.settings) : state.settings;
  const operation = `capture:${requestSequence}`;
  const processingDetails = {
    requestSequence, captureSequence: state.sequence + 1, originSessionId: sessionId,
    mode, reason, inputChars: rawDataUrl.length
  };
  await diagnosticCheckpoint(operation, 'image-worker-prepare', processingDetails);
  try {
    await ensureOffscreen();
  } catch (error) {
    await diagnosticCheckpoint(operation, 'image-worker-failed', { ...processingDetails, error: error.message }, true);
    throw error;
  }
  if (!stillActive(await getState())) {
    await diagnosticCheckpoint(operation, 'image-worker-cancelled', processingDetails, true);
    return;
  }

  const capturedAt = new Date();
  const actionTime = new Date(actionAt);
  const actionOccurredAt = Number.isNaN(actionTime.getTime()) ? capturedAt : actionTime;
  let sequence = state.sequence + 1;
  const usesQueuedApiRows = suppliedApiRows === undefined;
  const apiRows = usesQueuedApiRows ? apiQueue : suppliedApiRows;
  if (usesQueuedApiRows) apiQueue = [];
  const restoreQueuedApiRows = () => {
    if (usesQueuedApiRows && apiRows.length) apiQueue = [...apiRows, ...apiQueue].slice(-12);
  };
  await diagnosticCheckpoint(operation, 'image-processing', processingDetails);
  const processingStartedAt = Date.now();
  const processed = await askOffscreen('OFFSCREEN_PROCESS', {
    dataUrl: rawDataUrl,
    titleBar: titleBar ? { title, url } : null,
    wantPng: settings.savePng,
    wantCleanPng: Boolean(settings.cleanDocument && settings.savePng && mode === 'api'),
    wantJpeg: true,
    apiRows,
    jpegQuality,
    modal,
    highlight,
    highlightSurface,
    highlightReference,
    trimBlankMargins: Boolean(fullPageInfo)
  });
  await diagnosticCheckpoint(operation, processed?.error ? 'image-processing-failed' : 'image-processed', {
    ...processingDetails,
    elapsedMs: Date.now() - processingStartedAt,
    width: processed?.jpeg?.width || 0,
    height: processed?.jpeg?.height || 0,
    jpegBase64Chars: processed?.jpeg?.base64?.length || 0,
    pngDataUrlChars: processed?.pngDataUrl?.length || 0,
    ...(processed?.error ? { error: processed.error } : {})
  }, true);
  const rawHash = hashText(rawDataUrl);
  logLine(
    `PERSIST_CAPTURE #${requestSequence} seq=${sequence} hash=${rawHash} ` +
    `reason=${reason} label=${label ? `"${label}"` : '(none)'} ` +
    `title="${title}" url=${shortUrl(url)}`
  );
  rawDataUrl = null;
  if (processed?.error) {
    restoreQueuedApiRows();
    throw new Error(processed.error);
  }
  if (!stillActive(await getState())) {
    restoreQueuedApiRows();
    return;
  }

  if (!shouldKeepDuplicate(reason, apiRows) && rawHash === lastRawCaptureHash) {
    restoreQueuedApiRows();
    logCaptureDedupe(sequence, reason, label, 'skipped_duplicate');
    logLine(`SKIP (duplicate) #${requestSequence} seq=${sequence} hash=${rawHash} lastHash=${lastRawCaptureHash} reason=${reason}${label ? ` "${label}"` : ''} mode=${mode} fullPage=${fullPageInfo}`);
    return null;
  }
  lastRawCaptureHash = rawHash;
  // Claimed here, in one synchronous step, so a capture that is still being saved after the queue
  // watchdog moved on can never hand its number to the next capture (two frames, one number).
  sequence = reserveSequence(state, sequence);
  logLine(`PERSIST_CAPTURE #${requestSequence} stored hash=${rawHash} newSequence=${sequence}`);

  let pngDataUrl = processed.pngDataUrl || rawDataUrl;
  let apiCleanPngDataUrl = processed.cleanPngDataUrl || null;
  const jpeg = processed.jpeg;

  // Clean Document naming: a step whose picture is the same in both documents is "Common"; one with
  // a richer picture (API table, or the shared screen) is "Detailed" and has a Clean twin beside it.
  const cleanFlow = Boolean(settings.cleanDocument);
  const role = !cleanFlow
    ? null
    : mode === 'api' && apiRows.length
      ? 'detailedAPI'
      : mode === 'screen' && !viewportOnly
        ? 'detailedDT'
        : 'common';
  const rolePrefix = { common: 'Common_', detailedAPI: 'DetailedAPI_', detailedDT: 'DetailedDT_' }[role] || '';
  const sequenceName = `${String(sequence).padStart(3, '0')}_${fileTimestamp(capturedAt)}_` +
    `${sanitize(label ? `${title}-${label}` : title)}.png`;

  logScreenshotFrame(sequence, title, url, reason, label, 'persisting');

  // One PNG to the capture folder (or Downloads), with the existing fall back to Downloads when the
  // folder cannot be written. Written one at a time so only one picture is ever held for saving.
  const writePng = async (imageFileName, dataUrl) => {
    const downloadsFilename = `${sessionDownloadDirectory(state)}/${imageFileName}`;
    let name = savesToSelectedFolder(state) ? imageFileName : downloadsFilename;
    let downloadId = null;
    if (savesToSelectedFolder(state)) {
      const pngBlob = await (await fetch(dataUrl)).blob();
      try {
        await writeSelectedCaptureFolderFile(name, pngBlob);
        logFileSave('completed', 'png', name, 'selected-folder');
        logScreenshotFrame(sequence, title, url, reason, label, 'stored_folder');
        const latest = await getState();
        await setState({ folderWrittenFiles: [...latest.folderWrittenFiles, name] });
      } catch (error) {
        logFileSave('failed', 'png', name, 'selected-folder');
        name = downloadsFilename;
        logFileSave('requested', 'png', name, 'downloads');
        logScreenshotFrame(sequence, title, url, reason, label, 'fallback_download');
        downloadId = await downloadWithHiddenUi({ url: dataUrl, filename: name, saveAs: false });
        const latest = await getState();
        await setState({
          downloadIds: [...latest.downloadIds, downloadId],
          folderAccessNeeded: true,
          lastError: null
        });
        logLine(`FOLDER_FALLBACK #${sequence} ${error.message}`);
      }
    } else {
      logFileSave('requested', 'png', name, 'downloads');
      logScreenshotFrame(sequence, title, url, reason, label, 'stored_downloads');
      downloadId = await downloadWithHiddenUi({ url: dataUrl, filename: name, saveAs: false });
      await setState({ downloadIds: [...(await getState()).downloadIds, downloadId] });
    }
    return { filename: name, downloadId };
  };

  let filename = savesToSelectedFolder(state)
    ? `${rolePrefix}${sequenceName}`
    : `${sessionDownloadDirectory(state)}/${rolePrefix}${sequenceName}`;
  let pngDownloadId = null;
  if (settings.savePng) {
    const written = await writePng(`${rolePrefix}${sequenceName}`, pngDataUrl);
    filename = written.filename;
    pngDownloadId = written.downloadId;
  }
  pngDataUrl = null;

  // Clean Document: this step's tab viewport, for the Clean copy of the evidence. API steps already
  // have it (the picture without its table); Screen steps get a second, small image-worker pass.
  let cleanJpeg = null;
  let cleanFilename = null;
  let cleanDownloadId = null;
  const savesCleanPng = settings.savePng && (role === 'detailedAPI' || role === 'detailedDT');
  if (role === 'detailedAPI' && apiCleanPngDataUrl && savesCleanPng) {
    const written = await writePng(`Clean_${sequenceName}`, apiCleanPngDataUrl);
    cleanFilename = written.filename;
    cleanDownloadId = written.downloadId;
  }
  apiCleanPngDataUrl = null;
  if (cleanDataUrl && jpeg) {
    try {
      const cleanProcessed = await askOffscreen('OFFSCREEN_PROCESS', {
        dataUrl: cleanDataUrl,
        titleBar: titleBar ? { title, url } : null,
        wantPng: savesCleanPng,
        wantJpeg: true,
        apiRows: [],
        jpegQuality,
        modal: cleanModal,
        highlight: null,
        highlightSurface: 'viewport',
        highlightReference: null,
        trimBlankMargins: false
      });
      cleanJpeg = cleanProcessed?.error ? null : cleanProcessed?.jpeg || null;
      if (cleanProcessed?.error) logLine(`CLEAN_VIEWPORT_FAILED #${requestSequence} error=${cleanProcessed.error}`);
      if (savesCleanPng && cleanJpeg && cleanProcessed.pngDataUrl) {
        const written = await writePng(`Clean_${sequenceName}`, cleanProcessed.pngDataUrl);
        cleanFilename = written.filename;
        cleanDownloadId = written.downloadId;
      }
    } catch (error) {
      logLine(`CLEAN_VIEWPORT_FAILED #${requestSequence} error=${error?.message || error}`);
    }
    cleanDataUrl = null;
  } else if (jpeg && mode === 'screen' && !viewportOnly && cleanFlow) {
    logLine(`CLEAN_VIEWPORT_MISSING #${requestSequence} seq=${sequence}: left out of the Clean Document`);
  }

  if (jpeg) {
    await storeFrame({
      sequence,
      title,
      note: '',
      url,
      time: `${stampText(actionOccurredAt)}  |  ${reason}${label ? ` "${label}"` : ''}  |  ${mode} mode`,
      action: `${reason}${label ? ` "${label}"` : ''}`,
      mode,
      actionAt: actionOccurredAt.toISOString(),
      ...(orderAt ? { orderAt: new Date(orderAt).toISOString() } : {}),
      requestSequence,
      requestEpoch,
      reason,
      ...(Number.isFinite(imageLagMs) ? { imageLagMs } : {}),
      ...(pageChanged ? { pageChanged: true } : {}),
      apiRows,
      base64: jpeg.base64,
      width: jpeg.width,
      height: jpeg.height,
      ...(viewportOnly ? { viewportOnly: true } : {}),
      ...(role ? { role } : {}),
      ...(cleanJpeg
        ? { cleanBase64: cleanJpeg.base64, cleanWidth: cleanJpeg.width, cleanHeight: cleanJpeg.height }
        : {})
    });
  }

  const entry = {
    sequence,
    reason,
    label: label || null,
    url,
    title,
    note: '',
    mode,
    apiCalls: apiRows.length,
    actionAt: actionOccurredAt.toISOString(),
    ...(orderAt ? { orderAt: new Date(orderAt).toISOString() } : {}),
    requestSequence,
    requestEpoch,
    action: `${reason}${label ? ` "${label}"` : ''}`,
    ...(Number.isFinite(imageLagMs) ? { imageLagMs } : {}),
      ...(pageChanged ? { pageChanged: true } : {}),
    capturedAt: capturedAt.toISOString(),
    filename: settings.savePng ? filename : null,
    ...(Number.isSafeInteger(pngDownloadId) ? { downloadId: pngDownloadId } : {}),
    ...(role ? { role } : {}),
    ...(cleanFilename ? { cleanFilename } : {}),
    ...(Number.isSafeInteger(cleanDownloadId) ? { cleanDownloadId } : {})
  };

  // Re-read the list: a screenshot deleted while this capture was being processed must stay deleted.
  const baseCaptures = (await getState()).captures;

  if (entry.filename && savesToSelectedFolder(state) && shouldCheckpointManifest()) {
    try {
      lastManifestCheckpointAt = Date.now();
      const checkpointEntries = [...baseCaptures, entry];
      await writeCaptureFolderManifest(
        await writableSelectedCaptureFolder(state),
        state.sessionId,
        checkpointEntries,
        {
          ...(await checkpointManifestMetadata(state, checkpointEntries)),
          startedAt: checkpointEntries[0]?.actionAt || entry.actionAt
        }
      );
    } catch (error) {
      logLine(`CAPTURE_MANIFEST_CHECKPOINT_FAILED #${sequence} error=${error.message}`);
    }
  }

  const next = await setState({
    sequence: Math.max(sequence, (await getState()).sequence),
    captures: [...(await getState()).captures, entry].slice(-300),
    lastError: null
  });
  // Every Downloads-mode checkpoint is a real browser download, and on a managed machine each one
  // goes through the OS download/antivirus pipeline. Folder mode writes files directly and stays
  // per-capture; here the manifest follows the interim-PDF cadence, or every 30 seconds at most.
  if (entry.filename && !hasSelectedCaptureFolder(state) && shouldCheckpointDownloadsManifest(sequence)) {
    lastDownloadsManifestAt = Date.now();
    await queueDownloadsManifestCheckpoint();
  }
  await updateBadge(next);
  logLine(
    `CAPTURE_STORED #${sequence} request=${requestSequence} reason=${reason}${label ? ` "${label}"` : ''} ` +
    `mode=${mode} fullPage=${fullPageInfo} title="${title}" url=${shortUrl(url)}` +
    `${apiRows.length ? ` apiCalls=${apiRows.length}` : ''} elapsed=${Date.now() - startedAt}ms`
  );
  if (shouldQueueInterimOutput(sequence)) {
    queueInterimOutput(state.sessionId, sequence);
  }
  return entry;
}

function captureClipboard(dataUrl, sessionId, {
  title = 'Relevant Screenshots from Clipboard',
  url = '',
  reason = 'clipboard',
  mode = 'clipboard',
  titleBar = false,
  kind = 'clipboard screenshot'
} = {}) {
  if (captureDrainInProgress || lifecycleBusy()) {
    throw new Error(`Wait for the current recording operation before adding a ${kind}.`);
  }
  if (typeof dataUrl !== 'string' || !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(dataUrl)) {
    throw new Error('The clipboard does not contain a supported screenshot image.');
  }
  const requestedState = getState();
  const pipelineEpoch = capturePipelineEpoch;
  const startedAt = Date.now();
  const requestSequence = ++captureRequestSequence;
  pendingCaptureCount += 1;
  const operation = captureChain.then(async () => {
    const requested = await requestedState;
    const state = await getState();
    if (
      pipelineEpoch !== capturePipelineEpoch ||
      !sessionId || requested.sessionId !== sessionId ||
      !isClipboardSessionActive(state, sessionId)
    ) {
      throw new Error(`The recording changed or stopped. Start or continue a recording, then add the ${kind} again.`);
    }
    const entry = await persistCapture({
      rawDataUrl: dataUrl,
      title,
      url,
      reason,
      startedAt,
      actionAt: startedAt,
      requestSequence,
      sessionId,
      captureGeneration: requested.captureGeneration,
      mode,
      apiRows: [],
      titleBar
    });
    if (!entry) throw new Error(`The recording changed before the ${kind} could be saved. Try again.`);
    return getState();
  });
  captureChain = operation.catch((error) => {
    logLine(`CLIPBOARD_CAPTURE_FAILED request=${requestSequence} error=${error.message}`);
  }).finally(() => {
    if (pipelineEpoch === capturePipelineEpoch) {
      pendingCaptureCount = Math.max(0, pendingCaptureCount - 1);
    }
    if (pendingCaptureCount === 0 && queuedInterimOutputRequest && !interimOutputRunning) {
      startInterimOutputWorker();
    }
  });
  return operation;
}

function shortUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

function diagnosticUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`.slice(0, 500);
  } catch {
    return '(unavailable)';
  }
}

async function recordBrowserEvent(kind, details) {
  try {
    const state = await getState();
    if (!state.recording || !state.trackedTabIds.includes(details.tabId)) return;
    logLine(`BROWSER_EVENT kind=${kind} data=${JSON.stringify(details)}`);
    await flushLog();
  } catch (error) {
    logLine(`BROWSER_EVENT_LOG_FAILED kind=${kind} error=${error?.message || error}`);
  }
}

function headerValue(headers, name) {
  const match = new RegExp(`^${name}\\s*:\\s*(.+)$`, 'im').exec(String(headers || ''));
  return match ? match[1].trim() : '';
}

function matchingRequestHeaders({ tabId, url, method }) {
  pruneApiHeaderRecords();
  const wantedMethod = String(method || 'GET').toUpperCase();
  for (let index = apiHeaderRecords.length - 1; index >= 0; index -= 1) {
    const record = apiHeaderRecords[index];
    if (record.tabId === tabId && record.method === wantedMethod && record.url === url) return record;
  }
  return null;
}

// Browser-added Origin/Referer headers are often hidden from page JavaScript; use page metadata as fallback.
function originDetails({ tabId, url, method, pageUrl, pageOrigin, requestHeaders }) {
  const observed = matchingRequestHeaders({ tabId, url, method });
  const lines = [
    `Request URL: ${observed?.requestUrl || url || '(unknown)'}`,
    `Origin: ${observed?.origin || headerValue(requestHeaders, 'origin') || pageOrigin || '(unknown)'}`,
    `Referer: ${observed?.referer || headerValue(requestHeaders, 'referer') || pageUrl || '(none)'}`
  ];

  return lines.join('\n');
}

const MAX_HEADER_TEXT = 12000;

function headerListText(headers) {
  return (Array.isArray(headers) ? headers : [])
    .map((header) => `${header.name}: ${header.value ?? ''}`)
    .join('\n');
}

function boundedHeaderText(text) {
  const value = String(text || '');
  return value.length > MAX_HEADER_TEXT
    ? `${value.slice(0, MAX_HEADER_TEXT)}\n... truncated (${value.length} chars total)`
    : value;
}

// Request URL, Origin and Referer first, then every request and response header. What the browser
// itself saw is preferred; the page-reported text is the fallback when it could not be observed.
function headerDetails({ tabId, url, method, pageUrl, pageOrigin, requestHeaders, responseHeaders, status }) {
  const observed = matchingRequestHeaders({ tabId, url, method });
  const request = observed?.requestHeaders?.length
    ? headerListText(observed.requestHeaders)
    : requestHeaders || '(none)';
  const response = observed?.responseHeaders?.length
    ? [observed.statusLine, headerListText(observed.responseHeaders)].filter(Boolean).join('\n')
    : responseHeaders || (status ? `HTTP ${status}` : '(none)');
  return [
    originDetails({ tabId, url, method, pageUrl, pageOrigin, requestHeaders }),
    '',
    'Request headers:',
    boundedHeaderText(request),
    '',
    'Response headers:',
    boundedHeaderText(response)
  ].join('\n');
}

// Calls are buffered and attached to the next screenshot rather than becoming pages of their own.
async function queueApiCall({
  outcome,
  tabId,
  url,
  method,
  status,
  pageUrl,
  pageOrigin,
  pageReferrer,
  targetOrigin,
  targetHost,
  requestHeaders,
  responseHeaders,
  payload,
  body,
  mobile = false
}) {
  const row = {
    outcome,
    name: `${method} ${shortUrl(url)}\n[${status || 'failed'}]`,
    origin: originDetails({
      tabId,
      url,
      method,
      pageUrl,
      pageOrigin,
      requestHeaders
    }),
    headers: headerDetails({
      tabId,
      url,
      method,
      pageUrl,
      pageOrigin,
      requestHeaders,
      responseHeaders,
      status
    }),
    payload: payload || '(no request body)',
    response: body || '(empty response)',
    ...(mobile ? { statusHighlight: true } : {})
  };
  // Mobile Mode: Perfecto repeats identical calls (retries, refreshes); one row per distinct call.
  if (mobile && isDuplicateApiRow(apiQueue, row)) {
    logLine(`MOBILE_API_DUPLICATE ${String(method || '').slice(0, 10)} ${shortUrl(String(url || ''))}`);
    return;
  }
  apiQueue.push(row);
  if (apiQueue.length > 12) apiQueue.shift();
  logLine(`API_CALL_QUEUED ${String(method || '').slice(0, 10)} ${shortUrl(String(url || ''))} status=${status || 'failed'} queued=${apiQueue.length}`);

  const state = await getState();
  await setState({ apiSeen: state.apiSeen + 1 });
}

/* ---------------------------------------------------------------- lifecycle */

// Neither the service worker (no blob URLs) nor an offscreen document (chrome.runtime only)
// can write browser downloads, so a short-lived extension page does it.
async function exportOutputsInWindow(outputFiles, excludedSequences) {
  const first = await exportOutputsInWindowOnce(outputFiles, excludedSequences);
  if (!first.hijacked) return first;
  // The user navigated the hidden export tab (bookmark, typed URL) before it finished. That tab is
  // theirs now; build the files again in a fresh one.
  logLine('OUTPUT_TAB_HIJACKED retrying the export in a new background tab');
  const retry = await exportOutputsInWindowOnce(outputFiles, excludedSequences);
  return retry.hijacked
    ? { error: 'The background output tab was navigated away before the files were written.' }
    : retry;
}

async function exportOutputsInWindowOnce(outputFiles, excludedSequences) {
  const requestId = outputRequestId();
  const params = new URLSearchParams({
    filename: outputFiles[0]?.filename || '',
    outputs: JSON.stringify(outputFiles),
    requestId
  });
  if (Array.isArray(excludedSequences)) {
    params.set('excluded', normalizeSequenceList(excludedSequences).join(','));
  }

  let outputTabId = null;
  let completeOutputRequest;
  const resultPromise = new Promise((resolve) => {
    let done = false;
    let closeGraceTimer = null;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (closeGraceTimer) clearTimeout(closeGraceTimer);
      chrome.runtime.onMessage.removeListener(onMessage);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      chrome.tabs.onUpdated?.removeListener?.(onUpdated);
      resolve(value);
    };
    const onUpdated = (tabId, changeInfo) => {
      if (tabId !== outputTabId || done || !changeInfo?.url) return;
      if (isOwnExtensionPage(changeInfo.url)) return;
      finish({ error: 'The background output tab was navigated away.', hijacked: true });
    };
    const onMessage = (message) => {
      if (message?.type !== 'OUTPUT_DONE' || message.requestId !== requestId) return;
      const downloadIds = normalizeIdList(
        Array.isArray(message.downloadIds)
          ? message.downloadIds
          : typeof message.downloadId === 'number'
            ? [message.downloadId]
            : []
      );
      finish(message.error ? { error: message.error } : { ok: true, downloadIds });
    };
    const onRemoved = (tabId) => {
      if (tabId !== outputTabId || done) return;
      // OUTPUT_DONE can still be in flight when the export tab closes. Give it a brief grace period.
      closeGraceTimer = setTimeout(async () => {
        const saved = await Promise.all(
          outputFiles.map(async (output) => downloadedOutputFileExists(output.filename))
        );
        if (saved.every(Boolean)) {
          finish({ ok: true, downloadIds: [] });
          return;
        }
        finish({ error: 'The background output task was closed early.' });
      }, 1500);
    };
    const timer = setTimeout(() => finish({ error: 'Timed out while writing output files.' }), 120000);

    chrome.runtime.onMessage.addListener(onMessage);
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.tabs.onUpdated?.addListener?.(onUpdated);
    completeOutputRequest = finish;
  });

  try {
    const tab = await chrome.tabs.create({
      url: `exporter.html?${params}`,
      active: false,
      ...(await normalWindowTarget())
    });
    outputTabId = tab?.id;
    if (!Number.isSafeInteger(outputTabId)) {
      completeOutputRequest({ error: 'The background output task could not be opened.' });
    }
  } catch (error) {
    completeOutputRequest({ error: `Could not start the background output task: ${error.message}` });
  }

  const result = await resultPromise;

  if (result.ok) {
    for (const output of outputFiles) {
      logFileSave('completed', output.format, output.filename, 'downloads');
    }
    if (Number.isSafeInteger(outputTabId)) {
      await chrome.tabs.remove(outputTabId).catch(() => {});
    }
  } else {
    for (const output of outputFiles) {
      logFileSave('failed', output.format, output.filename, 'downloads');
    }
    // A failed export must not leave its tab behind, where session recovery or the user could pick
    // it up. A hijacked tab now shows the user's page, so it is left alone.
    if (Number.isSafeInteger(outputTabId) && !result.hijacked) {
      const leftover = await chrome.tabs.get(outputTabId).catch(() => null);
      if (leftover && isOwnExtensionPage(leftover.url || leftover.pendingUrl || '')) {
        await chrome.tabs.remove(outputTabId).catch(() => {});
      }
    }
  }
  return result;
}

// Compares the saved steps with the stored frames the documents are built from and records any
// disagreement, so a step whose action and screenshot have drifted apart is visible, not silent.
async function auditStepLedger(state, when) {
  try {
    const result = verifyStepLedger(await getFrameIndex(), state.captures);
    logLine(
      result.problemCount
        ? `LEDGER_PROBLEMS ${when} steps=${result.steps} frames=${result.frames} ${result.problems.join('; ')}`
        : `LEDGER_OK ${when} steps=${result.steps} frames=${result.frames}`
    );
    if (result.lateSteps.length) logLine(`LEDGER_LATE_IMAGES ${when} steps=${result.lateSteps.join(',')}`);
    return result;
  } catch (error) {
    logLine(`LEDGER_CHECK_FAILED ${when} error=${error?.message || error}`);
    return null;
  }
}

// Metadata only, in capture-flow order. Reading every screenshot at once is what exhausts memory on
// long recordings; image data is read one frame at a time by outputPages().
async function storedFrames() {
  return orderCaptureFlow(await getFrameIndex());
}

function captureNote(value) {
  if (typeof value !== 'string') return null;
  const note = value.trim();
  return note.length <= 50 ? note : null;
}

async function setCaptureNote(sessionId, sequence, value) {
  const state = await getState();
  if ((!state.recording && !completedEvidenceFor(state)) || sessionId !== state.sessionId) return state;

  const normalizedSequence = Number(sequence);
  const note = captureNote(value);
  if (!Number.isSafeInteger(normalizedSequence) || normalizedSequence < 1) {
    return setState({ lastError: 'That screenshot is not available for a note.' });
  }
  if (note === null) {
    return setState({ lastError: 'Screenshot notes must be 50 characters or fewer.' });
  }

  const index = state.captures.findIndex((capture) => capture.sequence === normalizedSequence);
  if (index < 0) return setState({ lastError: 'That screenshot is not available for a note.' });

  const captures = [...state.captures];
  captures[index] = { ...captures[index], note };
  const frame = await getFrame(normalizedSequence);
  if (frame) await putFrame({ ...frame, note });
  return setState({ captures, lastError: null });
}

/* ------------------------------------------------------ deleting screenshots */

// A capture saved to a selected folder has a bare filename; one saved to Downloads (or that fell
// back to it) carries the Jshotz/<session>/ path.
const isFolderCapture = (capture) => Boolean(capture?.filename) && !/[\\/]/.test(capture.filename);

async function removeFolderFileStrict(directoryHandle, name) {
  try {
    await directoryHandle.removeEntry(name);
  } catch (error) {
    if (!missingFolderFile(error)) throw normalizeFolderAccessError(error);
  }
}

// Chrome erases screenshot download records when a recording stops, and removeFile needs a record.
// Without one, the same path is overwritten with an empty download, whose record can then be used
// to delete the file.
async function removeScreenshotDownload(capture) {
  if (Number.isSafeInteger(capture.downloadId)) {
    try {
      await chrome.downloads.removeFile(capture.downloadId);
      await chrome.downloads.erase({ id: capture.downloadId }).catch(() => {});
      return true;
    } catch {}
  }
  try {
    const downloadId = await downloadWithHiddenUi({
      url: 'data:application/octet-stream;base64,AA==',
      filename: capture.filename,
      saveAs: false,
      conflictAction: 'overwrite'
    });
    await waitForDownloadCompletion(downloadId);
    await chrome.downloads.removeFile(downloadId);
    await chrome.downloads.erase({ id: downloadId }).catch(() => {});
    return true;
  } catch (error) {
    logLine(`DELETE_CAPTURE_FILE_FAILED file=${capture.filename} error=${error?.message || error}`);
    return false;
  }
}

let captureDeleteChain = Promise.resolve();

function deleteCaptures(sessionId, sequences) {
  const run = captureDeleteChain.catch(() => {}).then(() => deleteCapturesNow(sessionId, sequences));
  captureDeleteChain = run.catch(() => {});
  return run;
}

// Removes screenshots from the capture list, the stored frames (which feed every PDF/Word output),
// the saved image files, the interim PDF and flow-manifest.json together, so the final output can
// never pair a heading with the wrong screen or list a screenshot that no longer exists.
async function deleteCapturesNow(sessionId, sequences) {
  const state = await getState();
  const evidence = completedEvidenceFor(state);
  if ((!state.recording && !evidence) || sessionId !== state.sessionId) return state;

  const wanted = new Set(normalizeSequenceList(sequences));
  const targets = state.captures.filter((capture) => wanted.has(capture.sequence));
  if (!targets.length) return setState({ lastError: 'The selected screenshots are no longer available.' });

  const folderName = state.recording ? state.outputFolder?.name || null : evidence.outputFolderName || null;
  let directory = null;
  if (folderName) {
    try {
      directory = state.recording
        ? await writableSelectedCaptureFolder(state)
        : await writableCompletedEvidenceFolder(evidence);
    } catch (error) {
      return setState({ lastError: `Could not delete screenshots: ${normalizeFolderAccessError(error).message}` });
    }
  }

  const removed = [];
  const leftoverFiles = [];
  let failure = null;
  const needsDownloads = targets.some((capture) => capture.filename && !isFolderCapture(capture));
  if (needsDownloads) await setDownloadUi(false);
  try {
    for (const capture of targets) {
      if (!capture.filename) {
        removed.push(capture);
      } else if (isFolderCapture(capture)) {
        if (!directory) {
          failure = new Error('The capture folder is not available. Reconnect it and try again.');
          break;
        }
        try {
          await removeFolderFileStrict(directory, capture.filename);
          if (capture.cleanFilename) await removeFolderFileStrict(directory, capture.cleanFilename);
          removed.push(capture);
        } catch (error) {
          failure = error;
          break;
        }
      } else {
        if (!(await removeScreenshotDownload(capture))) leftoverFiles.push(capture.filename);
        if (capture.cleanFilename) {
          const cleanTarget = { filename: capture.cleanFilename, downloadId: capture.cleanDownloadId };
          if (!(await removeScreenshotDownload(cleanTarget))) leftoverFiles.push(capture.cleanFilename);
        }
        removed.push(capture);
      }
    }

    if (!removed.length) {
      return setState({ lastError: `Could not delete screenshots: ${failure?.message || 'unknown error'}` });
    }

    const removedSequences = new Set(removed.map((capture) => capture.sequence));
    const removedFilenames = removed.map((capture) => capture.filename).filter(Boolean);
    const removedFiles = [...removedFilenames, ...removed.map((capture) => capture.cleanFilename).filter(Boolean)];
    const removedDownloadIds = new Set(
      removed.flatMap((capture) => [capture.downloadId, capture.cleanDownloadId]).filter(Number.isSafeInteger)
    );
    await deleteFrames(removedSequences);

    const latest = await getState();
    const remaining = latest.captures.filter((capture) => !removedSequences.has(capture.sequence));
    // The checkboxes were only used to choose what to delete, so everything left is included again;
    // otherwise Save would stay blocked with nothing selected.
    const excluded = [];
    await chrome.storage.local.set({
      [PDF_EXCLUSIONS_KEY]: { sessionId: latest.sessionId, sequences: excluded }
    });
    lastRawCaptureHash = '';
    let next = await setState({
      captures: remaining,
      downloadIds: latest.downloadIds.filter((id) => !removedDownloadIds.has(id)),
      folderWrittenFiles: latest.folderWrittenFiles.filter((name) => !removedFiles.includes(name)),
      ...(evidence
        ? { completedEvidence: remaining.length ? { ...evidence, captureCount: remaining.length } : null }
        : {}),
      lastError: null
    });
    logLine(
      `CAPTURES_DELETED count=${removed.length} sequences=${[...removedSequences].join(',')} remaining=${remaining.length}`
    );

    let manifestError = null;
    try {
      if (directory) {
        await removeCaptureFolderManifestEntries(directory, removedFilenames, { debugLog: await readDebugLog() });
      } else if (manifestLivesInDownloads(next)) {
        await queueDownloadsManifestCheckpoint();
      }
    } catch (error) {
      manifestError = error;
      logLine(`DELETE_MANIFEST_FAILED error=${error?.message || error}`);
    }

    // The interim PDF still shows the deleted pages; rebuild it, or drop it if nothing is left.
    const interim = next.interimOutput;
    if (interim) {
      try {
        if (next.recording && remaining.length) {
          next = await setState({ interimOutput: { ...interim, captureSequence: 0 } });
          void queueInterimOutput(next.sessionId, next.sequence);
        } else if (await removeInterimOutput(next, interim, directory)) {
          next = await setState({ interimOutput: null, interimOutputError: null });
        }
      } catch (error) {
        next = await setState({ interimOutputError: `Could not update the interim PDF: ${error.message}` });
      }
    }

    const problems = [
      failure && `Stopped early: ${failure.message}`,
      manifestError && `The manifest could not be updated: ${manifestError.message}`,
      leftoverFiles.length &&
        `${leftoverFiles.length} image file(s) could not be removed from Downloads and must be deleted manually.`
    ].filter(Boolean);
    next = await setState({ lastError: problems.length ? problems.join(' ') : null });
    return { ...next, deletedCount: removed.length };
  } finally {
    if (needsDownloads && !state.recording) await setDownloadUi(true);
  }
}

async function interimPdfFrames() {
  return orderCaptureFlow(await getFrameIndex()).map(({ apiRows, ...metadata }) => metadata);
}

async function downloadInterimPdf(url, filename) {
  const downloadId = await downloadWithHiddenUi({
    url,
    filename,
    conflictAction: 'overwrite',
    saveAs: false
  });
  const outcome = await waitForDownloadCompletion(downloadId);
  if (outcome && outcome !== 'complete') throw new Error(`PDF download ${outcome}.`);
  return Number.isSafeInteger(downloadId) ? [downloadId] : [];
}

// The interim PDF is rebuilt while the user is still recording, so it must never surface a tab or
// window. The offscreen document (Firefox: this event page) builds it into a Blob URL and the
// download is started from here.
async function exportInterimPdfInBackground(filename) {
  const frames = await interimPdfFrames();
  if (!frames.length) throw new Error('No frames were captured, so no output was written.');
  await ensureOffscreen();
  const built = await askOffscreen('OUTPUT_BUILD_URL', { format: 'pdf', frames });
  if (built?.error || !built?.url) {
    throw new Error(built?.error || 'The background PDF builder did not return a document.');
  }
  try {
    const downloadIds = await downloadInterimPdf(built.url, filename);
    logLine(`INTERIM_OUTPUT_BACKGROUND pages=${built.pageCount} bytes=${built.bytes}`);
    return { ok: true, downloadIds };
  } finally {
    await askOffscreen('OUTPUT_RELEASE_URL', { url: built.url });
  }
}

// Fallback when the offscreen builder is unavailable: the worker builds the PDF itself and hands it
// to the downloads API as a data URL (service workers cannot create Blob URLs). Still no tab.
async function exportInterimPdfInWorker(filename) {
  const frames = await interimPdfFrames();
  if (!frames.length) throw new Error('No frames were captured, so no output was written.');
  const blob = outputBlob('pdf', await outputPages(frames));
  const dataUrl = `data:application/pdf;base64,${arrayBufferToBase64(await blob.arrayBuffer())}`;
  const downloadIds = await downloadInterimPdf(dataUrl, filename);
  logLine(`INTERIM_OUTPUT_WORKER pages=${frames.length} bytes=${blob.size}`);
  return { ok: true, downloadIds };
}

async function writeInterimPdfToDownloads(state, filename) {
  try {
    return await exportInterimPdfInBackground(filename);
  } catch (error) {
    logLine(`INTERIM_OUTPUT_BACKGROUND_FAILED error=${error?.message || error}`);
    // Never fall back to an extension tab: it would surface mid-recording (and, in incognito, in
    // another window). A failed worker build is retried at the next interval.
    return exportInterimPdfInWorker(filename);
  }
}

function interimDownloadFilename(state) {
  return `${sessionDownloadDirectory(state)}/${mobileDocumentName(INTERIM_OUTPUT_FILENAME, isMobileMode(state))}`;
}

function shouldQueueInterimOutput(sequence) {
  // Every interim PDF re-reads the whole recording, so the interval grows with it.
  const interval = sequence <= 25
    ? INTERIM_OUTPUT_CAPTURE_INTERVAL
    : sequence <= 100 ? 10 : sequence <= 300 ? 25 : 50;
  return sequence % interval === 0;
}

async function recordInterimOutputError(sessionId, error) {
  logLine(`INTERIM_OUTPUT_FAILED session=${sessionId} error=${error.message}`);
  await flushLog();
  const state = await getState().catch(() => null);
  if (state?.recording && state.sessionId === sessionId) {
    await setState({ interimOutputError: `Could not update the interim PDF: ${error.message}` });
  }
}

function queueInterimOutput(sessionId, requestedSequence) {
  if (queuedInterimOutputRequest?.sessionId === sessionId) {
    queuedInterimOutputRequest.requestedSequence = Math.max(
      queuedInterimOutputRequest.requestedSequence,
      requestedSequence
    );
  } else {
    queuedInterimOutputRequest = { sessionId, requestedSequence };
  }
  if (interimOutputRunning || pendingCaptureCount > 1) return interimOutputChain;

  return startInterimOutputWorker();
}

function startInterimOutputWorker() {
  if (interimOutputRunning || !queuedInterimOutputRequest) return interimOutputChain;
  interimOutputRunning = true;
  interimOutputChain = interimOutputChain
    .catch(() => {})
    .then(async () => {
      try {
        while (queuedInterimOutputRequest) {
          const request = queuedInterimOutputRequest;
          queuedInterimOutputRequest = null;
          // The interim PDF is only a crash-safety copy; under memory pressure the captures
          // themselves take priority, and the next interval will write it again.
          if (currentMemoryStatus().level === 'high') {
            logLine(`INTERIM_OUTPUT_DEFERRED session=${request.sessionId} reason=memory-pressure`);
            continue;
          }
          try {
            await writeInterimOutput(request.sessionId, request.requestedSequence);
          } catch (error) {
            await recordInterimOutputError(request.sessionId, error).catch(() => {});
          }
        }
      } finally {
        interimOutputRunning = false;
      }
    });
  return interimOutputChain;
}

async function writeInterimOutput(sessionId, requestedSequence) {
  const state = await getState();
  if (!state.recording || state.sessionId !== sessionId || state.sequence < requestedSequence) return null;

  let latestFrameSequence = state.sequence;
  const previousSequence = Number(state.interimOutput?.captureSequence) || 0;
  if (state.interimOutput?.sessionId === sessionId && previousSequence >= latestFrameSequence) {
    return state.interimOutput;
  }

  const selectedFolder = savesToSelectedFolder(state)
    ? await writableSelectedCaptureFolder(state)
    : null;
  const interimName = mobileDocumentName(INTERIM_OUTPUT_FILENAME, isMobileMode(state));
  const filename = selectedFolder ? interimName : interimDownloadFilename(state);
  let captureCount = latestFrameSequence;
  logFileSave('requested', 'interim-pdf', filename, selectedFolder ? 'selected-folder' : 'downloads');
  try {
    let result;
    if (selectedFolder) {
      const frames = await storedFrames();
      if (!frames.length) return null;
      latestFrameSequence = Math.max(...frames.map(captureSequence));
      captureCount = frames.length;
      result = await writeCaptureFolderFile(selectedFolder, filename, outputBlob('pdf', await outputPages(frames)));
    } else {
      result = await writeInterimPdfToDownloads(state, filename);
    }
    if (result?.error) throw new Error(result.error);

    const latest = await getState();
    if (!latest.recording || latest.sessionId !== sessionId) return null;
    const next = await setState({
      interimOutput: {
        sessionId,
        filename: interimName,
        destination: selectedFolder ? 'selected-folder' : 'downloads',
        downloadFilename: selectedFolder ? null : filename,
        downloadId: selectedFolder ? null : result.downloadIds?.at(-1) ?? null,
        captureCount,
        captureSequence: latestFrameSequence,
        updatedAt: new Date().toISOString()
      },
      interimOutputError: null
    });
    logFileSave('completed', 'interim-pdf', filename, selectedFolder ? 'selected-folder' : 'downloads');
    logLine(`INTERIM_OUTPUT captures=${captureCount} file=${filename}`);
    return next.interimOutput;
  } catch (error) {
    logFileSave('failed', 'interim-pdf', filename, selectedFolder ? 'selected-folder' : 'downloads');
    throw error;
  }
}

async function exportOutputsToSelectedFolder(directoryHandle, outputFiles, excludedSequences) {
  const excluded = new Set(normalizeSequenceList(excludedSequences));
  const frames = (await storedFrames()).filter((frame) => !excluded.has(Number(frame.sequence)));
  if (!frames.length) return { error: 'No selected screenshots are available for the selected output.' };

  const regularFiles = outputFiles.filter((output) => !output.clean);
  const cleanFiles = outputFiles.filter((output) => output.clean);
  const cleanFrames = cleanFiles.length ? frames.filter(cleanFrameAvailable) : [];
  if (cleanFiles.length && !cleanFrames.length) {
    logLine('CLEAN_DOCUMENT_SKIPPED the selected screenshots have no tab-viewport version');
  }
  let currentOutput = null;
  const writeAll = async (files, framesToUse, clean) => {
    let pages = await outputPages(framesToUse, { clean });
    try {
      for (const [position, output] of files.entries()) {
        currentOutput = output;
        const blob = outputBlob(output.format, pages);
        // The decoded images are not needed once the last document of this kind is built.
        if (position === files.length - 1) pages = null;
        await writeCaptureFolderFile(directoryHandle, output.filename, blob);
        logFileSave('completed', output.format, output.filename, 'selected-folder');
      }
    } finally {
      pages = null;
    }
  };
  try {
    if (regularFiles.length) await writeAll(regularFiles, frames, false);
    if (cleanFiles.length && cleanFrames.length) await writeAll(cleanFiles, cleanFrames, true);
  } catch (error) {
    if (currentOutput) {
      logFileSave('failed', currentOutput.format, currentOutput.filename, 'selected-folder');
    }
    throw normalizeFolderAccessError(error);
  }
  return { ok: true };
}

// Switches capture source mid-recording without stopping. The mode is committed immediately, but
// Screen mode is never allowed to degrade into tab capture while a picker or recovery is pending.
let settingsUpdateChain = Promise.resolve();

// Mobile Mode watches the recorded Perfecto tab itself: no screen or window share is needed. The
// device display is sampled from the visible tab and a shot is saved when it settles on a new
// screen. Browser chrome, the mouse pointer and other tabs are never part of the comparison.
let mobileWatcher = null;

function stopMobileWatcher() {
  if (mobileWatcher?.timer) clearTimeout(mobileWatcher.timer);
  mobileWatcher = null;
}

async function mobileWatcherError(message) {
  const state = await getState();
  if (state.mobileCaptureError === message) return;
  if (message) logLine(`MOBILE_CAPTURE_WAITING reason=${message}`);
  await setState({ mobileCaptureError: message });
}

// Perfecto pauses its device stream and shows a static placeholder picture while its page is hidden
// (minimised, covered by another window). Frames are only compared while the page is really shown,
// and only after the stream has had time to resume.
const MOBILE_RESUME_MS = 3000;
const MOBILE_EDIT_KEYS = new Set(['Enter', 'Backspace', 'Delete', 'Tab', 'Escape']);

async function mobileProbe(tabId) {
  try {
    const [result] = await chrome.scripting.executeScript({ target: { tabId }, func: mobilePageProbe });
    return result?.result && typeof result.result === 'object' ? result.result : null;
  } catch {
    return null;
  }
}

async function mobileFrameSignature(dataUrl, layout) {
  const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
  try {
    const scaleX = layout?.viewportWidth ? bitmap.width / layout.viewportWidth : 1;
    const scaleY = layout?.viewportHeight ? bitmap.height / layout.viewportHeight : 1;
    const region = layout?.region || { left: 0, top: 0, width: bitmap.width / scaleX, height: bitmap.height / scaleY };
    const statusBar = region.height * MOBILE_STATUS_BAR_FRACTION;
    const crop = {
      sx: Math.max(0, Math.round(region.left * scaleX)),
      sy: Math.max(0, Math.round(region.top * scaleY))
    };
    crop.sw = Math.max(1, Math.min(bitmap.width - crop.sx, Math.round(region.width * scaleX)));
    crop.sh = Math.max(1, Math.min(bitmap.height - crop.sy, Math.round(region.height * scaleY)));
    const statusPx = Math.min(crop.sh - 1, Math.round(statusBar * scaleY));
    const { width, height } = mobileSignatureSize(region.width, region.height - statusBar);
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, crop.sx, crop.sy + statusPx, crop.sw, crop.sh - statusPx, 0, 0, width, height);
    return {
      signature: mobileSignature(context.getImageData(0, 0, width, height).data, width, height, {
        landscape: region.width > region.height
      }),
      width,
      crop,
      statusPx,
      scaleX,
      scaleY
    };
  } finally {
    bitmap.close?.();
  }
}

// Reads the text of a sampled device screen once; the result is shared by every tap made on it.
function mobileScreenText(frame) {
  if (!frame.text) {
    frame.text = (async () => {
      if (HAS_OFFSCREEN) await ensureOffscreen();
      const result = await askOffscreen('OFFSCREEN_OCR', { dataUrl: frame.dataUrl, crop: frame.crop });
      if (result?.error) {
        if (!mobileOcrFailureLogged) logLine(`MOBILE_OCR_UNAVAILABLE error=${String(result.error).slice(0, 160)}`);
        mobileOcrFailureLogged = true;
        return [];
      }
      return Array.isArray(result?.lines) ? result.lines : [];
    })().catch(() => []);
  }
  return frame.text;
}
let mobileOcrFailureLogged = false;

// Turns the raw page taps and key presses into actions, naming each tap from the screen the user
// was looking at when they made it.
async function resolveMobileInput(watcher, events, screen) {
  for (const event of events) {
    if (event.type === 'key') {
      if (event.key === 'char') watcher.actions.push({ kind: 'text', text: event.text ?? null, t: event.t });
      else if (MOBILE_EDIT_KEYS.has(event.key)) watcher.actions.push({ kind: 'key', key: event.key, t: event.t });
      continue;
    }
    if (event.type !== 'tap') continue;
    const x = screen ? event.x * screen.scaleX - screen.crop.sx : -1;
    const y = screen ? event.y * screen.scaleY - screen.crop.sy : -1;
    const onDevice = screen && x >= 0 && y >= 0 && x < screen.crop.sw && y < screen.crop.sh;
    if (!onDevice) {
      // Clicks on Perfecto's own controls (Home, Back, rotate...) outside the device picture.
      if (screen && event.control) watcher.actions.push({ kind: 'control', label: event.control, t: event.t });
      continue;
    }
    const lines = await mobileScreenText(screen);
    const target = mobileTapTarget(lines, { x, y }, { maxDistance: screen.crop.sh * 0.08 });
    watcher.actions.push(target.keyboard
      ? { kind: 'text', text: null, t: event.t }
      : { kind: 'tap', label: target.label, point: { x, y }, t: event.t });
  }
  if (watcher.actions.length > 200) watcher.actions.splice(0, watcher.actions.length - 200);
}

// Typing on the phone's own keyboard is invisible to the page: the value is read from the field the
// user tapped, on the screen shown after they typed.
async function fillMobileFieldValues(watcher, actions, screen) {
  let point = watcher.fieldPoint;
  let label = watcher.fieldLabel;
  let next = 0;
  const follow = (until) => {
    for (; next < until; next += 1) {
      if (actions[next].kind !== 'tap') continue;
      point = actions[next].point || point;
      label = actions[next].label || label;
    }
  };
  for (const run of mobileTypingRuns(actions)) {
    follow(run.start);
    if (run.reliable || !point) continue;
    const value = mobileFieldValue(await mobileScreenText(screen), point, { label, maxDistance: screen.crop.sh * 0.08 });
    if (value) actions[run.start].screenValue = value;
  }
  follow(actions.length);
  watcher.fieldPoint = point;
}

// The toast's own words, read from the part of the screen where it appeared.
async function mobileToastText(screen, box) {
  const usable = screen.crop.sh - screen.statusPx;
  const area = {
    x0: (box.left / box.width) * screen.crop.sw - 8,
    x1: ((box.right + 1) / box.width) * screen.crop.sw + 8,
    y0: screen.statusPx + (box.top / box.height) * usable - 8,
    y1: screen.statusPx + ((box.bottom + 1) / box.height) * usable + 8
  };
  const lines = (await mobileScreenText(screen)).filter((line) => {
    const cx = (line.x0 + line.x1) / 2;
    const cy = (line.y0 + line.y1) / 2;
    return (line.confidence ?? 100) >= 50 && cx >= area.x0 && cx <= area.x1 && cy >= area.y0 && cy <= area.y1;
  });
  const text = lines.map((line) => line.text).join(' ').replace(/\s+/g, ' ').trim();
  return text.length >= 2 ? text.slice(0, 160) : null;
}

function mobileMatchesAny(signatures, signature) {
  return signatures.some((item) => !mobileScreenChanged(item, signature));
}

async function mobileTabStillShown(tab) {
  const [active] = await chrome.tabs.query({ active: true, windowId: tab.windowId }).catch(() => []);
  if (active && active.id !== tab.id) return false;
  const probe = await mobileProbe(tab.id);
  if (probe?.events?.length && mobileWatcher) mobileWatcher.pendingEvents.push(...probe.events);
  return probe?.visible !== false;
}

function mobileWatcherPaused(watcher) {
  watcher.visibleSince = null;
}

async function mobileWatcherTick(watcher) {
  const state = await getState();
  if (mobileWatcher !== watcher) return;
  if (!state.recording || !isMobileMode(state) || state.sessionId !== watcher.sessionId) {
    stopMobileWatcher();
    return;
  }
  if (state.paused || pendingCaptureCount > 0 || captureDrainInProgress) return;
  const tab = await chrome.tabs.get(state.tabId).catch(() => null);
  if (!tab) return mobileWatcherError('The recorded Perfecto tab is not available.');
  const win = await chrome.windows.get(tab.windowId).catch(() => null);
  if (!tab.active || win?.state === 'minimized') {
    mobileWatcherPaused(watcher);
    return mobileWatcherError('Mobile Mode records only the Perfecto tab. Switch back to the Perfecto tab to continue capturing.');
  }
  const probe = await mobileProbe(tab.id);
  if (mobileWatcher !== watcher) return;
  if (probe) {
    watcher.pendingEvents.push(...(probe.events || []));
    watcher.layout = { viewportWidth: probe.viewportWidth, viewportHeight: probe.viewportHeight, region: probe.region };
    const r = probe.region;
    const regionKey = r ? `${r.tag || 'element'} ${Math.round(r.width)}x${Math.round(r.height)} at ${Math.round(r.left)},${Math.round(r.top)}` : 'whole page';
    if (regionKey !== watcher.regionKey) {
      watcher.regionKey = regionKey;
      logLine(`MOBILE_DEVICE_REGION ${regionKey} viewport=${probe.viewportWidth}x${probe.viewportHeight}`);
    }
  }
  const now = Date.now();
  // The floating clipboard button (and its message) must not count as a device screen change.
  const hideOverlay = pageClipboardTabIds.includes(tab.id) && pageOverlayOverlapsRegion(watcher.layout);
  let dataUrl;
  try {
    if (hideOverlay) {
      await chrome.tabs.sendMessage(tab.id, { type: 'SCREEN_SHARE_ALERT_VISIBILITY', hidden: true }).catch(() => null);
    }
    dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  } catch (error) {
    return mobileWatcherError(`Perfecto screen could not be read: ${error.message}`);
  } finally {
    if (hideOverlay) chrome.tabs.sendMessage(tab.id, { type: 'SCREEN_SHARE_ALERT_VISIBILITY', hidden: false }).catch(() => null);
  }
  const frame = { ...(await mobileFrameSignature(dataUrl, watcher.layout)), dataUrl, at: now };
  if (mobileWatcher !== watcher) return;

  // Taps and keys are named against the screen sampled before them: the one the user acted on.
  const events = watcher.pendingEvents.splice(0);
  if (events.length) await resolveMobileInput(watcher, events, watcher.lastFrame || frame);
  if (mobileWatcher !== watcher) return;

  if (probe?.visible === false) {
    // Whatever Perfecto paints while hidden is its placeholder; never save a screen that matches it.
    const known = [watcher.tracker?.baseline, watcher.tracker?.previous].filter(Boolean);
    if (!mobileMatchesAny(known, frame.signature) && !mobileMatchesAny(watcher.placeholders, frame.signature)) {
      watcher.placeholders = [...watcher.placeholders, frame.signature].slice(-4);
      logLine('MOBILE_PLACEHOLDER_LEARNED');
    }
    mobileWatcherPaused(watcher);
    return mobileWatcherError('The Perfecto page is hidden or covered by another window; bring it to the front to continue capturing.');
  }
  if (state.mobileCaptureError) await mobileWatcherError(null);
  watcher.lastFrame = frame;
  if (watcher.visibleSince === null) {
    watcher.visibleSince = now;
    logLine('MOBILE_WATCH_RESUMED waiting for the device stream');
  }
  if (!watcher.tracker && !watcher.captureFirst) {
    // Resumed after a worker restart or pause: the current screen was already saved.
    watcher.tracker = { baseline: frame.signature, previous: frame.signature };
    return;
  }
  if (now - watcher.visibleSince < MOBILE_RESUME_MS && !watcher.captureFirst) {
    watcher.tracker = { ...watcher.tracker, previous: frame.signature, changeStartedAt: null };
    return;
  }
  if (mobileMatchesAny(watcher.placeholders, frame.signature)) {
    watcher.tracker = { ...watcher.tracker, previous: frame.signature, changeStartedAt: null };
    return;
  }
  const before = watcher.tracker;
  const step = mobileCaptureStep(before, frame.signature, now);
  watcher.tracker = step.tracker;
  if (!step.capture) return;
  if (!(await mobileTabStillShown(tab))) {
    // The tab was switched or covered while the frame was taken: it may show something else.
    watcher.tracker = before;
    mobileWatcherPaused(watcher);
    logLine('MOBILE_FRAME_DISCARDED reason=perfecto-not-shown');
    return;
  }
  watcher.captureFirst = false;

  const actions = watcher.actions.splice(0);
  const box = before?.baseline ? mobileChangedBox(before.baseline, frame.signature, frame.width) : null;
  if (!actions.length && watcher.toastBaseline && !mobileScreenChanged(watcher.toastBaseline, frame.signature)) {
    // The toast went away and the screen is back to what it was: nothing new to record.
    watcher.toastBaseline = null;
    logLine('MOBILE_TOAST_CLEARED');
    return;
  }
  const toast = isMobileToastBox(box) ? await mobileToastText(frame, box) : null;
  watcher.toastBaseline = toast ? before.baseline : null;
  await fillMobileFieldValues(watcher, actions, frame);
  const { heading, fieldLabel } = mobileActionHeading(actions, { fieldLabel: watcher.fieldLabel, toast });
  watcher.fieldLabel = fieldLabel;
  await captureMobileFrame({
    dataUrl,
    heading: !before?.baseline && !actions.length ? 'Mobile recording started' : heading,
    actionAt: new Date(actions[0]?.t ?? step.actionAt).toISOString(),
    captureGeneration: state.captureGeneration
  }, state);
}

function scheduleMobileWatcher(watcher) {
  watcher.timer = setTimeout(async () => {
    try {
      await mobileWatcherTick(watcher);
    } catch (error) {
      logLine(`MOBILE_WATCH_FAILED error=${String(error?.message || error).slice(0, 200)}`);
    }
    if (mobileWatcher === watcher) scheduleMobileWatcher(watcher);
  }, MOBILE_POLL_MS);
  watcher.timer.unref?.();
}

function ensureMobileWatcher(state, { captureFirst = false } = {}) {
  if (!state?.recording || !isMobileMode(state)) return;
  if (mobileWatcher?.sessionId === state.sessionId) return;
  stopMobileWatcher();
  mobileWatcher = {
    sessionId: state.sessionId,
    tracker: null,
    captureFirst,
    layout: null,
    timer: null,
    visibleSince: 0,
    lastFrame: null,
    pendingEvents: [],
    actions: [],
    placeholders: [],
    fieldLabel: null,
    fieldPoint: null,
    toastBaseline: null
  };
  scheduleMobileWatcher(mobileWatcher);
  logLine(`MOBILE_WATCH_STARTED tabId=${state.tabId} captureFirst=${captureFirst}`);
  // Load the text reader now so the first tap does not wait for it.
  mobileScreenText({ dataUrl: null, crop: null }).catch(() => {});
}

async function beginMobileCapture({ captureFirst = false } = {}) {
  const state = await getState();
  ensureMobileWatcher(state, { captureFirst });
  return state;
}

function captureMobileFrame(message, requested) {
  const epoch = capturePipelineEpoch;
  const requestSequence = ++captureRequestSequence;
  pendingCaptureCount += 1;
  const operation = captureChain.then(async () => {
    const state = await getState();
    if (epoch !== capturePipelineEpoch || !isMobileMode(state) ||
        !isActiveCapture(state, requested.sessionId, message.captureGeneration)) {
      logLine(`MOBILE_FRAME_SKIPPED request=${requestSequence} reason=recording-paused-or-changed`);
      return { skipped: true };
    }
    const entry = await persistCapture({
      rawDataUrl: message.dataUrl,
      title: 'Perfecto mobile screen',
      url: '',
      reason: message.heading || 'Screen changed',
      startedAt: Date.now(),
      actionAt: message.actionAt,
      requestSequence,
      sessionId: state.sessionId,
      captureGeneration: message.captureGeneration,
      mode: 'mobile',
      titleBar: false
    });
    if (!entry) throw new Error('Mobile screenshot was not saved; recording changed during capture.');
    return { ok: true };
  });
  captureChain = operation.catch(async (error) => {
    logLine(`MOBILE_CAPTURE_FAILED error=${error.message}`);
    await setState({ mobileCaptureError: `Mobile screenshot failed: ${error.message}` });
  }).finally(() => {
    if (epoch === capturePipelineEpoch) pendingCaptureCount = Math.max(0, pendingCaptureCount - 1);
    if (!pendingCaptureCount && queuedInterimOutputRequest && !interimOutputRunning) startInterimOutputWorker();
  });
  return operation;
}

async function switchCaptureMode(newMode) {
  const switchGeneration = ++modeSwitchGeneration;
  devToolsAutoSwitchFrom = null;
  const state = await getState();
  const previousMode = state.settings.captureMode;
  if ((isMobileMode(state) || state.mobileModeLocked) && newMode !== 'mobile') {
    throw new Error('Mobile Mode is locked for this flow. Stop recording before selecting another mode.');
  }
  if (newMode === 'mobile') {
    // Let already accepted evidence finish before changing capture ownership.
    await captureChain;
    await closeScreenWindow();
    await configureApiHooks(state.trackedTabIds, false);
    await configureDiagnosticHooks(state.trackedTabIds, false);
    apiQueue = [];
    resetActionFrameState();
    await setState({
      mobileModeLocked: true,
      settings: { captureMode: 'mobile', captureApi: true, mobileApiTable: true, devToolsCaptureRequested: false }
    });
    await injectRecordingScripts(state.tabId, true);
    return beginMobileCapture({ captureFirst: true });
  }
  const reusableScreenStream = hasConfirmedScreenShare(state) && Number.isSafeInteger(state.screenWindowId);
  logLine(`MODE_SWITCH ${previousMode} -> ${newMode}`);
  await flushLog();
  const next = await setState({
    modeNotice: null,
    ...(newMode === 'screen' ? {} : { screenShareTarget: null }),
    streamActive: newMode === 'screen' ? reusableScreenStream : state.streamActive,
    screenShareStatus:
      newMode === 'screen'
        ? reusableScreenStream
          ? 'healthy'
          : state.screenShareStatus === 'recovery-required'
            ? 'recovery-required'
            : 'awaiting-share'
        : state.streamActive ? state.screenShareStatus : 'not-required',
    screenShareId: newMode === 'screen' && !reusableScreenStream ? null : state.screenShareId,
    lastError:
      newMode === 'screen' && !reusableScreenStream
        ? 'Select Entire Screen again before recording screen evidence.'
        : null,
    settings: {
      ...state.settings,
      captureMode: newMode,
      captureApi: captureApiEnabled({ ...state.settings, captureMode: newMode }),
      devToolsCaptureRequested: newMode === 'screen',
      ...(CLEAN_DOCUMENT_DEFAULT_MODES.has(newMode) && !state.settings.cleanDocumentOptOut
        ? { cleanDocument: true }
        : {})
    }
  });
  await configureApiHooks(next.trackedTabIds, next.settings.captureApi);
  await updateBadge(next).catch(() => {});

  if (reusableScreenStream) {
    await askScreen('SCREEN_SET_ACTIVE', { active: newMode === 'screen' });
  }

  if (newMode !== 'screen') {
    // Continuing in another mode answers the share prompt: a picker that never got a share is
    // closed together with its reminder. A confirmed share stays on standby, minimized.
    if (!reusableScreenStream && Number.isSafeInteger(state.screenWindowId)) {
      logLine(`SCREEN_HELPER_DISMISSED mode=${newMode}`);
      await closeScreenWindow();
    }
    await clearScreenShareNotification();
  }

  if (newMode === 'screen') {
    if (reusableScreenStream) {
      await askScreen('SCREEN_SET_ACTIVE', { active: true });
      await minimizeScreenWindow(state.screenWindowId);
      return next;
    }
    void requestScreenReshare({ source: `mode-switch:${previousMode}`, switchGeneration });
  }

  return next;
}

async function requestScreenReshare({ source = 'user', switchGeneration = null } = {}) {
  const state = await getState();
  if (!state.recording || state.settings.captureMode !== 'screen') return state;
  // A newer mode switch (e.g. back to Tab) must not be overwritten by this stale screen prompt.
  if (switchGeneration !== null && switchGeneration !== modeSwitchGeneration) return state;

  const awaitingShare = await setState({
    streamActive: false,
    screenShareStatus: 'awaiting-share',
    screenShareId: null,
    lastError: 'Select the screen or window again. Screen evidence remains paused until a healthy share is confirmed.'
  });

  if (Number.isSafeInteger(awaitingShare.screenWindowId)) {
    await restoreScreenWindow(awaitingShare.screenWindowId);
    logLine(`SCREEN_RESHARE_HELPER_RESTORED source=${source}`);
    return getState();
  }

  // The picker needs to be visible to receive a click. Once SCREEN_READY confirms the new share,
  // the normal handler minimizes it again.
  await chrome.windows.update(state.windowId, { focused: true }).catch(() => {});
  await chrome.tabs.update(state.tabId, { active: true }).catch(() => {});
  logLine(`SCREEN_RESHARE_HELPER_OPENING source=${source}`);

  void ensureOffscreen()
    .then(async () => {
      const latest = await getState();
      if (
        !latest.recording ||
        latest.settings.captureMode !== 'screen' ||
        (switchGeneration !== null && switchGeneration !== modeSwitchGeneration)
      ) {
        return { stale: true };
      }
      return openScreenWindow();
    })
    .then(async (result) => {
      if (result?.stale || (switchGeneration !== null && switchGeneration !== modeSwitchGeneration)) return;
      if (result?.ok && isHealthyScreenReady(result.screen)) {
        await acceptHealthyScreenShare(result.screen);
      } else if (result?.error) {
        const latest = await getState();
        if (latest.recording && latest.settings.captureMode === 'screen') {
          const diagnostics = { reason: 'reshare-open-failed', error: result.error, at: new Date().toISOString() };
          await setState({
            streamActive: false,
            screenShareStatus: 'recovery-required',
            screenShareId: null,
            screenDiagnostics: diagnostics,
            lastError: `Screen sharing still needs recovery: ${result.error}`
          });
          screenDiagnosticLog('reshare-open-failed', diagnostics);
          await notifyScreenShareNeeded(`Screen sharing still needs recovery: ${result.error}`);
        }
        logLine(`SCREEN_RESHARE_FAILED source=${source} error=${result.error}`);
      }
    })
    .catch(async (error) => {
      const latest = await getState();
      if (latest.recording && latest.settings.captureMode === 'screen') {
        const diagnostics = { reason: 'reshare-open-error', error: error.message, at: new Date().toISOString() };
        await setState({
          streamActive: false,
          screenShareStatus: 'recovery-required',
          screenShareId: null,
          screenDiagnostics: diagnostics,
          lastError: `Could not reopen screen sharing: ${error.message}`
        });
        screenDiagnosticLog('reshare-open-error', diagnostics);
        await notifyScreenShareNeeded(`Could not reopen screen sharing: ${error.message}`);
      }
      logLine(`SCREEN_RESHARE_FAILED source=${source} error=${error.message}`);
    });
  return getState();
}

const RECORDING_SCRIPT_TARGETS = [
  { files: ['page-hook.js'], world: 'MAIN' },
  { files: ['content.js'], world: 'ISOLATED' }
];

async function configureApiHookForTab(tabId, enabled) {
  if (!Number.isSafeInteger(tabId)) return;
  await chrome.tabs
    .sendMessage(tabId, { type: 'API_HOOK_CONFIG', enabled: Boolean(enabled) })
    .catch(() => {});
}

async function configureApiHooks(tabIds, enabled) {
  await Promise.all(normalizeIdList(tabIds).map((tabId) => configureApiHookForTab(tabId, enabled)));
}

async function configureDiagnosticHooks(tabIds, enabled) {
  await Promise.all(normalizeIdList(tabIds).map(async (tabId) => {
    try {
      await chrome.tabs.sendMessage(tabId, { type: 'DIAGNOSTIC_HOOK_CONFIG', enabled });
    } catch (error) {
      logLine(`BROWSER_DIAGNOSTIC_HOOK_UNAVAILABLE tabId=${tabId} enabled=${enabled} error=${error.message}`);
    }
  }));
}

async function injectRecordingScripts(tabId, captureApi = false) {
  if (!Number.isSafeInteger(tabId)) return;
  const state = await getState();
  // Mobile Mode takes no page-driven captures, but the API table still needs content.js: it is the
  // only bridge from page-hook.js to the extension, and tabs opened before JShotz loaded lack it.
  const mobile = isMobileMode(state);
  if (mobile && !captureApi) {
    await configureApiHookForTab(tabId, false);
    return;
  }
  for (const script of RECORDING_SCRIPT_TARGETS) {
    await chrome.scripting
      .executeScript({ target: { tabId }, ...script })
      .catch(() => {
        /* Restricted pages (chrome://, Web Store) cannot be instrumented. */
      });
  }
  await chrome.tabs
    .sendMessage(tabId, { type: 'RECORDING_SESSION_STARTED' })
    .catch(() => {});
  if (!mobile) await configureDiagnosticHooks([tabId], true);
  await configureApiHookForTab(tabId, captureApi);
}

// JShotz's own pages (exporter, folder viewer, screen window) are never part of a recorded flow.
function isOwnExtensionPage(url) {
  if (!url) return false;
  try {
    const base = chrome.runtime.getURL('');
    if (base && String(url).startsWith(base)) return true;
  } catch {
    // Fall through to the scheme check.
  }
  return /^(chrome|moz|ms-browser)-extension:\/\/[^/]+\/(exporter|folder-viewer|screen|offscreen)\.html/i.test(
    String(url)
  );
}

async function findRecoveryTab(preferredTabId) {
  if (Number.isSafeInteger(preferredTabId)) {
    const preferred = await chrome.tabs.get(preferredTabId).catch(() => null);
    if (preferred?.active && !isOwnExtensionPage(preferred.url || preferred.pendingUrl)) return preferred;
  }
  const usable = (tab) => tab && !isOwnExtensionPage(tab.url || tab.pendingUrl);
  const lastFocused = (await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => [])).find(usable);
  if (lastFocused) return lastFocused;
  const anyActive = (await chrome.tabs.query({ active: true }).catch(() => [])).find(usable);
  return anyActive || null;
}

async function refreshRecoveredFolderAccess(state) {
  if (!savesToSelectedFolder(state) || state.folderAccessNeeded) return state;

  try {
    const directoryHandle = await getSavedCaptureFolder();
    if (directoryHandle?.name === state.outputFolder.name) return state;
  } catch {
    // The reconnect action gives the user a fresh native folder grant.
  }

  const next = await setState({
    folderAccessNeeded: true,
    lastError: folderPermissionError().message
  });
  logLine(`FOLDER_ACCESS_NEEDED folder=${state.outputFolder.name}`);
  return next;
}

// Chrome preserves extension storage across a browser restart, but tab and window IDs belong to
// the old browser process. Rebind the active recording to a live tab before accepting new captures.
async function recoverRecordingSession(preferredTabId, force = false) {
  await browserRestartInterruptionChain;
  sessionRecoveryChain = sessionRecoveryChain
    .catch(() => {})
    .then(async () => {
      const state = await getState();
      if (!state.recording) {
        sessionRecoveryPending = false;
        recoveredSessionId = null;
        return state;
      }

      const shouldCheckTarget = force || sessionRecoveryPending || recoveredSessionId !== state.sessionId;
      if (!shouldCheckTarget) return state;

      const currentTab = sessionRecoveryPending
        ? null
        : await chrome.tabs.get(state.tabId).catch(() => null);
      if (currentTab) {
        recoveredSessionId = state.sessionId;
        return refreshRecoveredFolderAccess(state);
      }

      const tab = await findRecoveryTab(preferredTabId);
      if (!Number.isSafeInteger(tab?.id) || !state.sessionId) {
        sessionRecoveryPending = true;
        return state;
      }

      const captureGeneration = state.captureGeneration + 1;
      await chrome.storage.local.set({
        [SESSION_CONTROL_KEY]: {
          sessionId: state.sessionId,
          paused: state.paused,
          captureGeneration
        }
      });
      await replaceSessionTracking(state.sessionId, [tab.id], [tab.windowId]);
      // The share belongs to the helper window, not to the recorded tab: retargeting the session
      // (the tab closed, a popup or new tab took over) must not discard a share that is still held.
      const keepShare = state.settings.captureMode === 'screen' &&
        Number.isSafeInteger(state.screenWindowId) &&
        await screenShareStillHeld(state);
      await setState({
        tabId: tab.id,
        windowId: tab.windowId,
        apiHookReady: false,
        fullPageProgress: null,
        ...(keepShare
          ? {}
          : {
            streamActive: false,
            screenWindowId: null,
            screenShareStatus: state.settings.captureMode === 'screen' ? 'recovery-required' : 'not-required',
            screenShareId: null,
            lastError: state.settings.captureMode === 'screen'
              ? 'Screen sharing must be selected again before recording more screen evidence.'
              : null
          })
      });
      await injectRecordingScripts(tab.id, state.settings.captureApi);
      sessionRecoveryPending = false;
      recoveredSessionId = state.sessionId;
      logLine(`SESSION_RECOVERED tabId=${tab.id} url=${shortUrl(tab.url || '')} shareKept=${keepShare}`);
      if (state.settings.captureMode === 'screen' && !keepShare) {
        await notifyScreenShareNeeded('Screen sharing must be selected again before recording more screen evidence.');
      }
      return refreshRecoveredFolderAccess(await getState());
    });
  return sessionRecoveryChain;
}

async function startRecording(tab, settings, outputFolderName = null, requestedSessionFolderName = null) {
  const previous = await getState();
  if (settings?.captureMode === 'mobile' && !previous.mobileModeLocked) {
    throw new Error('Confirm the Mobile Mode warning before starting.');
  }
  if (mobileFlowLocked(previous) && settings?.captureMode && settings.captureMode !== 'mobile') {
    throw new Error('Mobile Mode is locked until this recording stops.');
  }
  if (previous.mobileModeLocked && settings?.captureMode && settings.captureMode !== 'mobile') {
    await setState({ mobileModeLocked: false });
  }
  await interimOutputChain.catch(() => {});
  const startedAt = new Date();
  const sessionId = `session_${fileTimestamp(startedAt)}`;
  const sessionFolderName = sanitize(requestedSessionFolderName || defaultSessionFolderName(startedAt), 100);
  await startSessionDiagnostics(sessionId, sessionDiagnosticMetadata({
    sessionId, sessionFolderName, outputFolder: outputFolderName ? { name: outputFolderName } : null, settings
  }));
  await clearLog().catch(() => {});
  logLine(`SESSION_START_REQUEST folder=${outputFolderName || sessionFolderName} tabId=${tab.id}`);
  await chrome.storage.local.remove(PDF_EXCLUSIONS_KEY).catch(() => {});
  await chrome.storage.local.remove(SESSION_CONTROL_KEY).catch(() => {});
  await clearSessionTracking();
  await clearStoredFrames();
  resetCapturePipeline('start');
  captureRequestSequence = 0;
  await setState({
    lastError: null,
    screenShareStatus: 'not-required',
    screenShareId: null,
    screenDiagnostics: null,
    pendingResumeFolder: null,
    completedEvidence: null,
    interruptedRecording: null,
    interimOutput: null,
    interimOutputError: null
  });
  await setDownloadUi(false);
  apiQueue = [];
  lastRawCaptureHash = '';
  lastManifestCheckpointAt = 0;
  lastDownloadsManifestAt = 0;
  lastTabTitles.clear();
  pendingUserActionCaptures.clear();
  pendingNavigationTabIds.clear();
  lastTabTitles.set(tab.id, tab.title || '');

  const merged = { ...defaultState.settings, ...(await getState()).settings, ...settings };
  merged.devToolsCaptureRequested = merged.captureMode === 'screen';
  resolveCleanDocumentSetting(merged, settings);
  // DevTools already open when recording starts was weighed in the mode the user chose (the popup
  // preselects Screen); only a DevTools that opens later should trigger an automatic switch.
  if (isDevToolsOpenForTab(tab.id)) devToolsEvaluatedByTab.add(tab.id);
  merged.captureApi = captureApiEnabled(merged);
  let screenShare = null;
  let modeNotice = null;

  try {
    await ensureOffscreen();

    if (merged.captureMode === 'screen') {
      const result = await openScreenWindow();
      if (result.error || !isHealthyScreenReady(result.screen)) {
        // A cancelled or unusable share must not leave Start waiting or failed: the recording goes
        // on in API mode (tab viewport + API calls) and the user is told so.
        const reason = result.error || 'The selected screen did not produce healthy video frames.';
        logLine(`SESSION_START_SCREEN_FALLBACK to=api error=${reason}`);
        await closeScreenWindow();
        merged.captureMode = 'api';
        merged.devToolsCaptureRequested = false;
        merged.captureApi = captureApiEnabled(merged);
        resolveCleanDocumentSetting(merged, {});
        modeNotice = SCREEN_SHARE_CANCELLED_API_NOTICE;
      } else {
        screenShare = result.screen;
      }
    }
  } catch (error) {
    logLine(`SESSION_START_FAILED error=${error.message}`);
    await closeScreenWindow();
    await closeOffscreen();
    await setDownloadUi(true);
    return await setState({
      recording: false,
      streamActive: false,
      screenShareStatus: merged.captureMode === 'screen' ? 'recovery-required' : 'not-required',
      screenShareId: null,
      lastError: error.message
    });
  }

  await chrome.storage.local.set({
    [SESSION_CONTROL_KEY]: { sessionId, paused: false, captureGeneration: 0 }
  });
  await replaceSessionTracking(sessionId, [tab.id], [tab.windowId]);
  const state = await setState({
    recording: true,
    paused: false,
    captureGeneration: 0,
    tabId: tab.id,
    windowId: tab.windowId,
    sessionId,
    sessionFolderName,
    sequence: 0,
    captures: [],
    pdfExcludedSequences: [],
    trackedTabIds: [tab.id],
    trackedWindowIds: [tab.windowId],
    downloadIds: [],
    outputFolder: outputFolderName ? { name: outputFolderName } : null,
    folderWrittenFiles: [],
    folderAccessNeeded: false,
    apiSeen: 0,
    apiHookReady: false,
    ...(screenShare
      ? screenSharePatch(screenShare)
      : { streamActive: false, screenShareStatus: 'not-required', screenShareId: null }),
    fullPageProgress: null,
    lastError: null,
    completedEvidence: null,
    interruptedRecording: null,
    interimOutput: null,
    interimOutputError: null,
    modeNotice,
    settings: merged
  });
  sessionRecoveryPending = false;
  recoveredSessionId = sessionId;
  await rememberSessionFolder(sessionFolderName);
  await saveRecoveryAnchor(state);

  // The declared content scripts only load on navigation, so seed the already-open page.
  await injectRecordingScripts(tab.id, merged.captureApi);

  await updateBadge(state);
  resetActionFrameState();
  logLine(
    `SESSION_START mode=${merged.captureMode} folder=${outputFolderName || sessionFolderName} url=${shortUrl(tab.url || '')}`
  );
  await writeInitialManifest(state);
  if (isMobileMode(state)) return beginMobileCapture({ captureFirst: true });
  else await captureNow('start');
  if (modeNotice) {
    await showModeNotice(modeNotice);
    return { ...(await getState()), notice: modeNotice };
  }
  return getState();
}

async function restoreFolderFrames(captures) {
  const restoredCaptures = [];
  const skippedFiles = [];
  for (const { fileHandle, cleanFileHandle, entry } of captures) {
    let dataUrl;
    let processed;
    let cleanJpeg = null;
    try {
      dataUrl = await imageFileToDataUrl(fileHandle);
      processed = await askOffscreen('OFFSCREEN_PROCESS', {
        dataUrl,
        titleBar: null,
        wantPng: false,
        wantJpeg: true,
        apiRows: []
      });
      if (processed?.error || !processed?.jpeg) {
        throw new Error(processed?.error || `Could not load ${fileHandle.name}.`);
      }
    } catch (error) {
      skippedFiles.push(fileHandle.name);
      logLine(`FOLDER_RESTORE_SKIPPED file=${fileHandle.name} error=${error?.message || 'unreadable image'}`);
      continue;
    } finally {
      dataUrl = null;
    }

    // The Clean twin of a Detailed screenshot, loaded after the main one so only one is in memory.
    if (cleanFileHandle) {
      try {
        let cleanUrl = await imageFileToDataUrl(cleanFileHandle);
        const cleanProcessed = await askOffscreen('OFFSCREEN_PROCESS', {
          dataUrl: cleanUrl,
          titleBar: null,
          wantPng: false,
          wantJpeg: true,
          apiRows: []
        });
        cleanUrl = null;
        cleanJpeg = cleanProcessed?.error ? null : cleanProcessed?.jpeg || null;
      } catch (error) {
        logLine(`FOLDER_RESTORE_CLEAN_SKIPPED file=${cleanFileHandle.name} error=${error?.message || 'unreadable image'}`);
      }
    }

    const restoredAt = new Date(entry.actionAt || entry.capturedAt);
    await storeFrame({
      sequence: entry.sequence,
      title: entry.title,
      note: entry.note || '',
      url: entry.url,
      time: `${stampText(Number.isNaN(restoredAt.getTime()) ? new Date() : restoredAt)}  |  ${entry.reason}  |  folder mode`,
      action: entry.reason,
      mode: 'folder',
      actionAt: entry.actionAt || entry.capturedAt,
      requestSequence: entry.requestSequence || entry.sequence,
      ...(entry.requestEpoch ? { requestEpoch: entry.requestEpoch } : {}),
      ...(entry.orderAt ? { orderAt: entry.orderAt } : {}),
      ...(entry.reason ? { reason: entry.reason } : {}),
      ...(Number.isFinite(entry.imageLagMs) ? { imageLagMs: entry.imageLagMs } : {}),
      ...(entry.pageChanged ? { pageChanged: true } : {}),
      apiRows: [],
      base64: processed.jpeg.base64,
      width: processed.jpeg.width,
      height: processed.jpeg.height,
      ...(entry.role ? { role: entry.role } : {}),
      ...(cleanJpeg
        ? { cleanBase64: cleanJpeg.base64, cleanWidth: cleanJpeg.width, cleanHeight: cleanJpeg.height }
        : {})
    });
    restoredCaptures.push({ fileHandle, entry });
  }
  return { captures: restoredCaptures, skippedFiles };
}

function captureFileIdentity(capture) {
  const sequence = Number(capture?.sequence);
  const filename = String(capture?.filename || '').split(/[\\/]/).pop()?.toLowerCase();
  return Number.isSafeInteger(sequence) && sequence > 0 && filename
    ? `${sequence}:${filename}`
    : null;
}

async function mergeStoredFolderCaptureMetadata(folder, restored, sourceState) {
  if (!restored.sessionId || sourceState?.sessionId !== restored.sessionId) return restored;

  const storedCaptures = new Map(
    (sourceState.captures || [])
      .map((capture) => [captureFileIdentity(capture), capture])
      .filter(([identity]) => Boolean(identity))
  );
  if (!storedCaptures.size) return restored;

  const metadataFields = [
    'reason', 'label', 'url', 'title', 'note', 'mode', 'apiCalls',
    'capturedAt', 'actionAt', 'requestSequence', 'requestEpoch', 'orderAt'
  ];
  let changed = false;
  const captures = restored.captures.map((capture) => {
    const stored = storedCaptures.get(captureFileIdentity(capture.entry));
    if (!stored) return capture;

    const entry = { ...capture.entry };
    for (const field of metadataFields) {
      const value = stored[field];
      if (value === undefined || value === null || value === '') continue;
      if (field === 'reason' && value === 'resumed' && entry.reason !== 'resumed') continue;
      if (entry[field] !== value) {
        entry[field] = value;
        changed = true;
      }
    }
    return { ...capture, entry };
  });

  if (changed) {
    try {
      await writeCaptureFolderManifest(
        folder,
        restored.sessionId,
        captures.map(({ entry }) => entry)
      );
    } catch (error) {
      logLine(`FOLDER_METADATA_REPAIR_FAILED error=${error.message}`);
    }
  }
  return { ...restored, captures };
}

async function prepareResumeFromFolder() {
  const state = await recoverRecordingSession(undefined, true);
  if (state.recording) return setState({ lastError: 'Stop the current recording before selecting a resume folder.' });

  const folder = await writableCaptureFolder();
  const interruptedTarget = interruptedResumeTarget(state);
  if (
    interruptedTarget?.destination === 'selected-folder' &&
    folder.name === interruptedTarget.outputFolderName
  ) {
    // Re-granting the original folder keeps the interrupted session (and its stored frames) intact.
    return setState({ pendingResumeFolder: { name: folder.name }, lastError: null });
  }
  const restored = await mergeStoredFolderCaptureMetadata(folder, await scanCaptureFolder(folder), state);
  const pendingResumeFolder = { name: restored.folderName };
  if (!restored.captures.length) {
    return setState({ pendingResumeFolder, lastError: null });
  }

  const sessionId = restored.sessionId || `folder_${fileTimestamp(new Date())}`;
  await clearStoredFrames();
  return setState({
    recording: false,
    outputFolder: null,
    pendingResumeFolder,
    sessionId,
    sequence: restored.nextSequence - 1,
    captures: restored.captures.map(({ entry }) => entry).slice(-300),
    pdfExcludedSequences: [],
    completedEvidence: {
      sessionId,
      captureCount: restored.captures.length,
      outputFolderName: restored.folderName,
      downloadDirectory: null,
      completedAt: new Date().toISOString()
    },
    interruptedRecording: null,
    folderAccessNeeded: false,
    lastError: null
  });
}

async function resumeRecordingFromFolder(tab, settings) {
  const currentMode = await getState();
  if (mobileFlowLocked(currentMode) && settings?.captureMode !== 'mobile') {
    throw new Error('Mobile Mode is locked until this recording stops.');
  }
  if (currentMode.mobileModeLocked && settings?.captureMode !== 'mobile') {
    await setState({ mobileModeLocked: false });
  }
  await interimOutputChain.catch(() => {});
  const folder = await writableCaptureFolder();
  const previousState = await getState();
  const restored = await mergeStoredFolderCaptureMetadata(
    folder,
    await scanCaptureFolder(folder),
    previousState
  );
  if (!restored.captures.length) {
    const started = await startRecording(tab, { ...settings, savePng: true }, restored.folderName);
    return started.recording ? { ...started, notice: EMPTY_CAPTURE_FOLDER_NOTICE } : started;
  }

  const sessionId = String(restored.sessionId || '').trim() || `resumed_${fileTimestamp(new Date())}`;
  const merged = {
    ...defaultState.settings,
    ...previousState.settings,
    ...settings,
    captureMode: settings?.captureMode || 'tab',
    savePng: true,
    savePdf: true
  };
  merged.devToolsCaptureRequested = merged.captureMode === 'screen';
  resolveCleanDocumentSetting(merged, settings);
  if (isDevToolsOpenForTab(tab.id)) devToolsEvaluatedByTab.add(tab.id);
  merged.captureApi = captureApiEnabled(merged);
  let screenShare = null;
  let restoredFrames;

  await startSessionDiagnostics(sessionId, sessionDiagnosticMetadata({
    ...previousState, sessionFolderName: restored.folderName, outputFolder: { name: restored.folderName }, settings: merged
  }));
  await clearLog().catch(() => {});
  logLine(`SESSION_RESUME_REQUEST folder=${restored.folderName} tabId=${tab.id}`);
  await chrome.storage.local.remove(PDF_EXCLUSIONS_KEY).catch(() => {});
  await chrome.storage.local.remove(SESSION_CONTROL_KEY).catch(() => {});
  await clearSessionTracking();
  await clearStoredFrames();
  resetCapturePipeline('resume');
  await setState({
    lastError: null,
    screenShareStatus: 'not-required',
    screenShareId: null,
    screenDiagnostics: null,
    completedEvidence: null,
    interruptedRecording: null,
    interimOutput: null,
    interimOutputError: null
  });
  await setDownloadUi(false);
  apiQueue = [];
  lastRawCaptureHash = '';
  lastTabTitles.clear();
  lastTabTitles.set(tab.id, tab.title || '');

  try {
    await ensureOffscreen();
    if (merged.captureMode === 'screen') {
      const result = await openScreenWindow();
      if (result.error || !isHealthyScreenReady(result.screen)) {
        throw new Error(result.error || 'The selected screen did not produce healthy video frames.');
      }
      screenShare = result.screen;
    }
    restoredFrames = await restoreFolderFrames(restored.captures);
  } catch (error) {
    await closeScreenWindow();
    await closeOffscreen();
    await clearStoredFrames();
    await setDownloadUi(true);
    return setState({
      recording: false,
      streamActive: false,
      screenShareStatus: merged.captureMode === 'screen' ? 'recovery-required' : 'not-required',
      screenShareId: null,
      outputFolder: null,
      pendingResumeFolder: null,
      folderWrittenFiles: [],
      folderAccessNeeded: false,
      lastError: error.message
    });
  }

  if (!restoredFrames.captures.length) {
    await closeScreenWindow();
    await closeOffscreen();
    const started = await startRecording(tab, { ...settings, savePng: true }, restored.folderName);
    return started.recording ? { ...started, notice: NO_READABLE_CAPTURE_FOLDER_NOTICE } : started;
  }

  await chrome.storage.local.set({
    [SESSION_CONTROL_KEY]: { sessionId, paused: false, captureGeneration: 0 }
  });
  await replaceSessionTracking(sessionId, [tab.id], [tab.windowId]);
  captureRequestSequence = Math.max(
    captureRequestSequence,
    ...restoredFrames.captures.map(({ entry }) => Number(entry.requestSequence) || Number(entry.sequence) || 0)
  );
  const state = await setState({
    recording: true,
    paused: false,
    captureGeneration: 0,
    tabId: tab.id,
    windowId: tab.windowId,
    sessionId,
    // Downloads fallback (while folder permission is renewed) must land beside this folder's name.
    sessionFolderName: sanitize(restored.folderName, 100),
    sequence: restored.nextSequence - 1,
    captures: restoredFrames.captures.map(({ entry }) => entry).slice(-300),
    pdfExcludedSequences: [],
    trackedTabIds: [tab.id],
    trackedWindowIds: [tab.windowId],
    downloadIds: [],
    outputFolder: { name: restored.folderName },
    pendingResumeFolder: null,
    completedEvidence: null,
    interruptedRecording: null,
    interimOutput: null,
    interimOutputError: null,
    folderWrittenFiles: [],
    folderAccessNeeded: false,
    apiSeen: 0,
    apiHookReady: false,
    ...(screenShare
      ? screenSharePatch(screenShare)
      : { streamActive: false, screenShareStatus: 'not-required', screenShareId: null }),
    fullPageProgress: null,
    lastError: null,
    settings: merged
  });
  sessionRecoveryPending = false;
  recoveredSessionId = sessionId;

  await injectRecordingScripts(tab.id, merged.captureApi);
  await updateBadge(state);
  resetActionFrameState();
  await saveRecoveryAnchor(state);
  logLine(`SESSION_RESUMED folder=${restored.folderName} captures=${restoredFrames.captures.length}`);
  await writeInitialManifest(state, state.captures);
  if (isMobileMode(state)) await beginMobileCapture();
  else await captureNow('start');
  const resumed = await getState();
  return restoredFrames.skippedFiles.length
    ? { ...resumed, notice: skippedUnreadableCaptureNotice(restoredFrames.skippedFiles.length) }
    : resumed;
}

// Continues the recording a browser crash or restart ended: same session, same folder (or the same
// Downloads/Jshotz directory), same screenshots and numbering, so final evidence covers the whole flow.
async function continueInterruptedRecording(tab, settings) {
  await interimOutputChain.catch(() => {});
  const previousState = await getState();
  if (previousState.mobileModeLocked && settings?.captureMode && settings.captureMode !== 'mobile') {
    throw new Error('Mobile Mode is locked until this recording stops.');
  }
  const target = interruptedResumeTarget(previousState) || finishedDownloadsResumeTarget(previousState);
  if (!target) throw new Error('There is no interrupted recording to continue.');
  await startSessionDiagnostics(previousState.sessionId, sessionDiagnosticMetadata({
    ...previousState,
    outputFolder: target.destination === 'selected-folder' ? { name: target.outputFolderName } : null
  }));

  const savesToFolder = target.destination === 'selected-folder' && Boolean(target.outputFolderName);
  if (savesToFolder) {
    const folder = await getSavedCaptureFolder().catch(() => null);
    if (folder?.name !== target.outputFolderName) {
      throw new Error(`Choose the original "${target.outputFolderName}" capture folder to continue the interrupted recording.`);
    }
  }

  const { sessionId } = previousState;
  const merged = {
    ...defaultState.settings,
    ...previousState.settings,
    ...settings,
    captureMode: settings?.captureMode || previousState.settings.captureMode || 'tab',
    ...(savesToFolder ? { savePng: true } : {})
  };
  merged.devToolsCaptureRequested = merged.captureMode === 'screen';
  resolveCleanDocumentSetting(merged, settings);
  if (isDevToolsOpenForTab(tab.id)) devToolsEvaluatedByTab.add(tab.id);
  merged.captureApi = captureApiEnabled(merged);
  let screenShare = null;

  await chrome.storage.local.remove(SESSION_CONTROL_KEY).catch(() => {});
  await clearSessionTracking();
  resetCapturePipeline(target.finished ? 'continue-finished' : 'continue-after-restart');
  await setDownloadUi(false);
  apiQueue = [];
  lastRawCaptureHash = '';
  lastTabTitles.clear();
  pendingUserActionCaptures.clear();
  pendingNavigationTabIds.clear();
  lastTabTitles.set(tab.id, tab.title || '');

  try {
    await ensureOffscreen();
    if (merged.captureMode === 'screen') {
      const result = await openScreenWindow();
      if (result.error || !isHealthyScreenReady(result.screen)) {
        throw new Error(result.error || 'The selected screen did not produce healthy video frames.');
      }
      screenShare = result.screen;
    }
  } catch (error) {
    await closeScreenWindow();
    await closeOffscreen();
    await setDownloadUi(true);
    return setState({
      screenShareStatus: merged.captureMode === 'screen' ? 'recovery-required' : 'not-required',
      screenShareId: null,
      streamActive: false,
      lastError: error.message
    });
  }

  await chrome.storage.local.set({
    [SESSION_CONTROL_KEY]: { sessionId, paused: false, captureGeneration: 0 }
  });
  await replaceSessionTracking(sessionId, [tab.id], [tab.windowId]);
  captureRequestSequence = Math.max(
    captureRequestSequence,
    ...previousState.captures.map((capture) => Number(capture.requestSequence) || Number(capture.sequence) || 0)
  );
  const state = await setState({
    recording: true,
    paused: false,
    captureGeneration: 0,
    tabId: tab.id,
    windowId: tab.windowId,
    sessionFolderName: target.sessionFolderName || previousState.sessionFolderName,
    trackedTabIds: [tab.id],
    trackedWindowIds: [tab.windowId],
    downloadIds: [],
    outputFolder: savesToFolder ? { name: target.outputFolderName } : null,
    pendingResumeFolder: null,
    completedEvidence: null,
    interruptedRecording: null,
    folderWrittenFiles: [],
    folderAccessNeeded: false,
    apiSeen: 0,
    apiHookReady: false,
    ...(screenShare
      ? screenSharePatch(screenShare)
      : { streamActive: false, screenShareStatus: 'not-required', screenShareId: null }),
    fullPageProgress: null,
    lastError: null,
    settings: merged
  });
  sessionRecoveryPending = false;
  recoveredSessionId = sessionId;

  await injectRecordingScripts(tab.id, merged.captureApi);
  await updateBadge(state);
  resetActionFrameState();
  await saveRecoveryAnchor(state);
  logLine(
    `${target.finished ? 'SESSION_CONTINUED_AFTER_STOP' : 'SESSION_CONTINUED_AFTER_RESTART'} folder=${target.outputFolderName || target.downloadDirectory} ` +
    `captures=${state.captures.length} next=${state.sequence + 1}`
  );
  await writeInitialManifest(state, state.captures);
  if (isMobileMode(state)) return beginMobileCapture();
  else await captureNow('start');
  return getState();
}

async function reconnectCaptureFolder() {
  const state = await recoverRecordingSession();
  if (!state.recording || !hasSelectedCaptureFolder(state)) {
    return setState({ lastError: 'There is no folder-backed recording to reconnect.' });
  }

  const directoryHandle = await writableCaptureFolder();
  if (directoryHandle.name !== state.outputFolder.name) {
    return setState({
      folderAccessNeeded: true,
      lastError: `Choose the original "${state.outputFolder.name}" capture folder to continue.`
    });
  }

  const restored = await scanCaptureFolder(directoryHandle).catch(() => null);
  const next = await setState({ folderAccessNeeded: false, lastError: null });
  logLine(`FOLDER_RECONNECTED folder=${directoryHandle.name}`);
  return restored && !restored.captures.length
    ? { ...next, notice: EMPTY_CAPTURE_FOLDER_NOTICE }
    : next;
}

async function deleteSessionDownloads(ids) {
  for (const id of ids) {
    await chrome.downloads.removeFile(id).catch(() => {
      /* Already gone or never written. */
    });
    await chrome.downloads.erase({ id }).catch(() => {});
  }
}

async function removeInterimOutput(state, interimOutput, directoryHandle = null) {
  if (!interimOutput || interimOutput.sessionId !== state.sessionId) return false;
  if (interimOutput.destination === 'selected-folder') {
    await removeCaptureFolderFiles(
      directoryHandle || await writableSelectedCaptureFolder(state),
      [interimOutput.filename]
    );
  } else if (interimOutput.destination === 'downloads' && Number.isSafeInteger(interimOutput.downloadId)) {
    await deleteSessionDownloads([interimOutput.downloadId]);
  } else {
    return false;
  }
  logLine(`INTERIM_OUTPUT_REMOVED session=${state.sessionId}`);
  return true;
}

function normalizeOutputFormats(value, settings = {}) {
  if (Array.isArray(value)) {
    const formats = new Set(value.map((format) => String(format).toLowerCase()));
    return { pdf: formats.has('pdf'), docx: formats.has('docx') };
  }
  if (value && typeof value === 'object') {
    return { pdf: value.pdf === true, docx: value.docx === true };
  }
  return { pdf: settings.captureMode === 'mobile' || settings.savePdf !== false, docx: false };
}

function hasOutputFormat(formats) {
  return formats.pdf || formats.docx;
}

function outputLabel(formats) {
  if (formats.pdf && formats.docx) return 'output files';
  return formats.docx ? 'Word document' : 'PDF';
}

function requestedOutputLabel(value) {
  const formats = normalizeOutputFormats(value, { savePdf: true });
  return hasOutputFormat(formats) ? outputLabel(formats) : 'output files';
}

function outputFilenameBase(value, fallback) {
  const base = String(value || fallback)
    .trim()
    .replace(/\.(?:pdf|docx)$/i, '');
  return sanitize(base, 120) || sanitize(fallback, 120);
}

function outputFilesFor(value, fallback, formats) {
  const base = outputFilenameBase(value, fallback);
  return [
    ...(formats.pdf ? [{ format: 'pdf', filename: `${base}.pdf` }] : []),
    ...(formats.docx ? [{ format: 'docx', filename: `${base}.docx` }] : [])
  ];
}

function missingFolderFile(error) {
  return error?.name === 'NotFoundError' || /(?:no file named|not found)/i.test(String(error?.message || ''));
}

async function folderOutputFileExists(directoryHandle, filename) {
  try {
    await directoryHandle.getFileHandle(filename);
    return true;
  } catch (error) {
    if (missingFolderFile(error)) return false;
    throw normalizeFolderAccessError(error);
  }
}

async function downloadedOutputFileExists(filename) {
  if (typeof chrome.downloads?.search !== 'function') return false;
  try {
    const relativeFilename = String(filename || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!relativeFilename) return false;
    const downloads = await chrome.downloads.search({});
    return downloads.some((download) => {
      const downloadedName = String(download?.filename || '').replace(/\\/g, '/');
      return downloadedName.toLowerCase() === relativeFilename.toLowerCase() ||
        downloadedName.toLowerCase().endsWith(`/${relativeFilename.toLowerCase()}`);
    });
  } catch {
    return false;
  }
}

function versionedEvidenceBase(base, timestamp, index) {
  const suffix = `_${timestamp}${index ? `_${index + 1}` : ''}`;
  return `${base.slice(0, Math.max(1, 120 - suffix.length))}${suffix}`;
}

function evidenceDownloadDirectory(evidence) {
  return evidence.downloadDirectory || sessionDownloadDirectory(evidence);
}

function evidenceFolderName(directory) {
  return String(directory || '').replace(/\\/g, '/').split('/').filter(Boolean).at(-1) || 'evidence';
}

async function chooseOutputFiles(
  requestedFilename, folderName, formats, directoryHandle, downloadDirectory, withClean = false, mobile = false
) {
  const customName = typeof requestedFilename === 'string' && requestedFilename.trim().length > 0;
  const base = mobileDocumentName(
    customName ? outputFilenameBase(requestedFilename, folderName) : sanitize(folderName, 100), mobile
  );
  const timestamp = fileTimestamp(new Date());
  for (let index = 0; index < 100; index += 1) {
    const candidate = customName && index === 0
      ? base
      : versionedEvidenceBase(base, timestamp, customName ? index - 1 : index);
    const regularFiles = outputFilesFor(candidate, base, formats);
    // The Clean copy carries the same name behind a prefix, and must not overwrite an older one.
    const outputFiles = withClean ? [...regularFiles, ...regularFiles.map(cleanOutputFile)] : regularFiles;
    const exists = await Promise.all(outputFiles.map((output) => (
      directoryHandle
        ? folderOutputFileExists(directoryHandle, output.filename)
        : downloadedOutputFileExists(`${downloadDirectory}/${output.filename}`)
    )));
    if (!exists.some(Boolean)) return outputFiles;
  }
  throw new Error('Could not choose an unused evidence document name.');
}

function cleanOutputFile(output) {
  return { ...output, filename: `${CLEAN_FILENAME_PREFIX}${output.filename}`, clean: true };
}

// A Clean Document needs at least one tab-viewport screenshot to be worth writing.
function cleanDocumentWanted(enabled, frames) {
  if (!enabled) return false;
  if (frames.some(cleanFrameAvailable)) return true;
  logLine('CLEAN_DOCUMENT_SKIPPED no tab-viewport screenshots are available');
  return false;
}

async function evidenceOutputFiles(evidence, formats, directoryHandle, requestedFilename, withClean = false) {
  const downloadDirectory = evidenceDownloadDirectory(evidence);
  return chooseOutputFiles(
    requestedFilename,
    directoryHandle?.name || evidence.outputFolderName || evidenceFolderName(downloadDirectory),
    formats,
    directoryHandle,
    downloadDirectory,
    withClean,
    evidence.captureMode === 'mobile'
  );
}

function savedOutputFields(outputFiles) {
  const savedOutputFilenames = outputFiles.map((output) => output.filename);
  const savedPdfFilename = outputFiles.find((output) => output.format === 'pdf')?.filename;
  return {
    savedOutputFilenames,
    ...(savedPdfFilename ? { savedPdfFilename } : {})
  };
}

async function revealSavedFiles(downloadId) {
  let showError = null;
  try {
    if (Number.isSafeInteger(downloadId) && typeof chrome.downloads?.show === 'function') {
      await chrome.downloads.show(downloadId);
      return { opened: true, fallback: false };
    }
  } catch (error) {
    showError = error;
    console.warn('Could not open the downloaded file location:', error.message);
  }
  try {
    if (typeof chrome.downloads?.showDefaultFolder !== 'function') {
      throw showError || new Error('The browser cannot open the Downloads folder.');
    }
    await chrome.downloads.showDefaultFolder();
    return { opened: true, fallback: true };
  } catch (error) {
    console.warn('Could not open the download folder:', error.message);
    return { opened: false, fallback: Boolean(showError), error: error.message };
  }
}

async function openSelectedCaptureFolder() {
  try {
    await chrome.tabs.create({
      url: chrome.runtime.getURL('folder-viewer.html'),
      ...(await normalWindowTarget())
    });
    return { opened: true, fallback: false };
  } catch (error) {
    const message = error?.message || String(error);
    console.warn('Could not open the selected capture folder viewer:', message);
    return { opened: false, fallback: false, error: message };
  }
}

async function waitForDownloadCompletion(downloadId) {
  if (
    !Number.isSafeInteger(downloadId) ||
    typeof chrome.downloads?.onChanged?.addListener !== 'function'
  ) {
    return null;
  }

  return new Promise((resolve) => {
    let finished = false;
    let timer = 0;
    const finish = (state = null) => {
      if (finished) return;
      finished = true;
      chrome.downloads.onChanged.removeListener(onChanged);
      clearTimeout(timer);
      resolve(state);
    };
    const onChanged = (change) => {
      const downloadState = change?.state?.current;
      if (change?.id === downloadId && downloadState && downloadState !== 'in_progress') {
        finish(downloadState);
      }
    };
    chrome.downloads.onChanged.addListener(onChanged);
    timer = setTimeout(() => finish('timed_out'), 120000);

    if (typeof chrome.downloads.search === 'function') {
      chrome.downloads.search({ id: downloadId }).then((items) => {
        if (items[0]?.state && items[0].state !== 'in_progress') finish(items[0].state);
      }).catch(() => {});
    }
  });
}

// Writes selected document formats from whatever has been captured so far without stopping the recording - a checkpoint
// the user can hand off or review while the same session keeps adding to the same numbered sequence.
// Unlike the final export, the folder is not opened here - only the final save should interrupt the
// user, since this can happen many times over the course of one recording.
async function exportOutputNow(requestedOutputFilename, outputFormats, excludedSequences) {
  if (apiQueue.length) await captureNow('final-api-calls');
  await captureChain.catch(() => {});

  const state = await getState();
  if (!state.recording) return setState({ lastError: 'Not currently recording.' });
  if (!state.captures.length) return setState({ lastError: 'Nothing captured yet.' });
  const excluded = Array.isArray(excludedSequences)
    ? normalizeSequenceList(excludedSequences)
    : normalizeSequenceList(state.pdfExcludedSequences);
  const formats = normalizeOutputFormats(outputFormats, state.settings);
  if (!hasOutputFormat(formats)) {
    return setState({ lastError: 'Choose PDF, Word, or both before saving.' });
  }
  logLine(`OUTPUT_EXPORT checkpoint formats=${Object.entries(formats).filter(([, enabled]) => enabled).map(([format]) => format).join(',')} excluded=${excluded.length} captures=${state.captures.length}`);

  const selectedFolder = hasSelectedCaptureFolder(state)
    ? await writableSelectedCaptureFolder(state)
    : null;
  const downloadDirectory = sessionDownloadDirectory(state);
  const outputFiles = await chooseOutputFiles(
    requestedOutputFilename,
    selectedFolder?.name || evidenceFolderName(downloadDirectory),
    formats,
    selectedFolder,
    downloadDirectory,
    false,
    isMobileMode(state)
  );
  const result = selectedFolder
    ? await exportOutputsToSelectedFolder(selectedFolder, outputFiles, excluded)
    : await exportOutputsInWindow(
      outputFiles.map((output) => ({
        ...output,
        filename: `${downloadDirectory}/${output.filename}`
      })),
      excluded
    );
  await flushLog();
  if (result.error) {
    return setState({ lastError: `${outputLabel(formats)} export failed: ${result.error}` });
  }
  return {
    ...(await setState({ lastError: null, ...(selectedFolder ? { folderAccessNeeded: false } : {}) })),
    ...savedOutputFields(outputFiles)
  };
}

async function saveFlow(requestedOutputFilename, excludedSequences, outputFormats) {
  const state = await recoverRecordingSession(undefined, true);
  if (!state.recording) return setState({ lastError: 'Not currently recording.' });
  return exportOutputNow(
    requestedOutputFilename,
    outputFormats,
    excludedSequences
  );
}

async function generateEvidence(requestedOutputFilename, excludedSequences, outputFormats) {
  const state = await getState();
  if (state.recording) {
    return setState({ lastError: 'Stop the recording before generating evidence documents.' });
  }
  const evidence = completedEvidenceFor(state);
  if (!evidence) {
    return setState({ lastError: 'There is no completed recording available for evidence generation.' });
  }
  const formats = normalizeOutputFormats(outputFormats, state.settings);
  await auditStepLedger(state, 'evidence');
  if (!hasOutputFormat(formats)) {
    return setState({ lastError: 'Choose PDF, Word, or both before generating evidence.' });
  }
  const excluded = Array.isArray(excludedSequences)
    ? normalizeSequenceList(excludedSequences)
    : normalizeSequenceList(state.pdfExcludedSequences);
  const selectedFolder = evidence.outputFolderName
    ? await writableCompletedEvidenceFolder(evidence)
    : null;
  let frames = await storedFrames();
  if (selectedFolder) {
    const restored = await mergeStoredFolderCaptureMetadata(
      selectedFolder,
      await scanCaptureFolder(selectedFolder),
      state
    );
    const folderSequences = restored.captures.map(({ entry }) => entry.sequence);
    const storedSequences = frames.map((frame) => frame.sequence);
    const storedSequenceSet = new Set(storedSequences);
    // Frames saved before a crash (or while the folder needed permission) may never have reached
    // the folder; a folder holding a subset of them must not shrink the evidence.
    const framesCoverFolder =
      storedSequences.length >= folderSequences.length &&
      folderSequences.every((sequence) => storedSequenceSet.has(sequence));
    if (restored.captures.length && !framesCoverFolder) {
      await clearStoredFrames();
      await ensureOffscreen();
      const restoredFrames = await restoreFolderFrames(restored.captures);
      frames = await storedFrames();
      const captures = restoredFrames.captures.map(({ entry }) => entry);
      const nextEvidence = { ...evidence, captureCount: captures.length };
      await setState({
        sequence: restored.nextSequence - 1,
        captures: captures.slice(-300),
        completedEvidence: nextEvidence
      });
    }
  }
  if (!frames.length) {
    return setState({ lastError: 'The completed screenshots are no longer available for evidence generation.' });
  }

  const outputFiles = await evidenceOutputFiles(
    evidence,
    formats,
    selectedFolder,
    requestedOutputFilename,
    cleanDocumentWanted(Boolean(evidence.cleanDocument), frames)
  );
  logLine(`EVIDENCE_EXPORT formats=${Object.entries(formats).filter(([, enabled]) => enabled).map(([format]) => format).join(',')} excluded=${excluded.length}`);

  // Evidence is generated after the recording ended, when the normal recording-level download
  // suppression has already been restored. Keep Chrome's download UI hidden until the exporter
  // confirms every requested document is complete; the popup toast is the user-facing feedback.
  if (!selectedFolder) await setDownloadUi(false);
  try {
    const result = selectedFolder
      ? await exportOutputsToSelectedFolder(selectedFolder, outputFiles, excluded)
      : await exportOutputsInWindow(
        outputFiles.map((output) => ({
          ...output,
          filename: `${evidenceDownloadDirectory(evidence)}/${output.filename}`
        })),
        excluded
      );
    await flushLog();
    if (result.error) {
      return setState({ lastError: `${outputLabel(formats)} evidence generation failed: ${result.error}` });
    }
    let interimOutput = state.interimOutput;
    let interimOutputError = state.interimOutputError;
    try {
      if (await removeInterimOutput(state, interimOutput, selectedFolder)) {
        interimOutput = null;
        interimOutputError = null;
      }
    } catch (error) {
      interimOutputError = `Could not remove the interim PDF: ${error.message}`;
      logLine(`INTERIM_OUTPUT_REMOVE_FAILED error=${error.message}`);
    }
    return {
      ...(await setState({
        lastError: null,
        interimOutput,
        interimOutputError,
        ...(selectedFolder ? { folderAccessNeeded: false } : {})
      })),
      ...savedOutputFields(outputFiles)
    };
  } finally {
    if (!selectedFolder) await setDownloadUi(true);
  }
}

async function setRecordingPaused(paused) {
  const state = await recoverRecordingSession(undefined, true);
  if (!state.recording) return setState({ lastError: 'Not currently recording.' });
  if (state.paused === paused) return state;

  await chrome.storage.local.set({
    [SESSION_CONTROL_KEY]: {
      sessionId: state.sessionId,
      paused,
      captureGeneration: paused ? state.captureGeneration + 1 : state.captureGeneration
    }
  });
  if (paused) {
    logLine(`SESSION_PAUSED captures=${state.captures.length}`);
  } else {
    logLine(`SESSION_CONTINUED captures=${state.captures.length}`);
  }

  const next = await setState({ lastError: null });
  if (!paused) ensureMobileWatcher(next);
  await updateBadge(next);
  await flushLog();
  return next;
}

async function stopRecording(
  keepFiles = true,
  requestedOutputFilename,
  excludedSequences,
  reveal = false,
  createPdf = true,
  outputFormats
) {
  const stateBeforeStop = await getState();
  stopMobileWatcher();
  const capturesWerePending = pendingCaptureCount > 0;
  captureDrainInProgress = Boolean(keepFiles && stateBeforeStop.recording);
  if (!keepFiles && capturesWerePending && stateBeforeStop.recording && stateBeforeStop.sessionId) {
    await chrome.storage.local.set({
      [SESSION_CONTROL_KEY]: {
        sessionId: stateBeforeStop.sessionId,
        paused: true,
        captureGeneration: stateBeforeStop.captureGeneration + 1
      }
    });
    cancelCaptureRequest(stateBeforeStop.sessionId, stateBeforeStop.captureGeneration);
    logLine(`CAPTURE_CANCELLED stop pending=${pendingCaptureCount}`);
    await clearFullPageProgress(stateBeforeStop.tabId);
  }

  // Anything still queued would be lost, so give it a final frame to sit under.
  if (keepFiles && apiQueue.length && !capturesWerePending) {
    await captureNow('final-api-calls', undefined, undefined, undefined, undefined, true);
  }
  if (capturesWerePending && keepFiles) {
    logLine(`CAPTURE_DRAIN_STARTED stop pending=${pendingCaptureCount}`);
    await captureChain.catch(() => {});
    logLine(`CAPTURE_DRAIN_COMPLETED stop pending=${pendingCaptureCount}`);
  } else if (capturesWerePending) {
    let drainTimer;
    try {
      const drained = await Promise.race([
        captureChain.then(() => true, () => true),
        new Promise((resolve) => {
          drainTimer = setTimeout(() => resolve(false), STOP_CAPTURE_DRAIN_MS);
        })
      ]);
      if (!drained) logLine(`CAPTURE_DRAIN_TIMEOUT stop after=${STOP_CAPTURE_DRAIN_MS}ms`);
    } finally {
      clearTimeout(drainTimer);
    }
  } else {
    await captureChain.catch(() => {});
  }
  if (stateBeforeStop.recording && stateBeforeStop.sessionId) {
    await chrome.storage.local.set({
      [SESSION_CONTROL_KEY]: {
        sessionId: stateBeforeStop.sessionId,
        paused: true,
        captureGeneration: stateBeforeStop.captureGeneration + 1
      }
    });
  }
  captureDrainInProgress = false;
  await interimOutputChain.catch(() => {});
  const state = await getState();
  if (keepFiles) await setDownloadUi(false);
  logLine(`SESSION_END keepFiles=${keepFiles} createPdf=${createPdf} captures=${state.captures.length}`);
  resetActionFrameState();
  await configureDiagnosticHooks(state.trackedTabIds, false);
  await configureApiHooks(state.trackedTabIds, false);
  const excluded = Array.isArray(excludedSequences)
    ? normalizeSequenceList(excludedSequences)
    : normalizeSequenceList(state.pdfExcludedSequences);
  const savedToFolder = hasSelectedCaptureFolder(state);
  const completedEvidence = state.recording && keepFiles && state.captures.length
    ? {
        sessionId: state.sessionId,
        captureCount: state.captures.length,
        outputFolderName: savedToFolder ? state.outputFolder?.name || null : null,
        downloadDirectory: savedToFolder ? null : sessionDownloadDirectory(state),
        completedAt: new Date().toISOString(),
        captureMode: state.settings.captureMode,
        cleanDocument: !isMobileMode(state) && Boolean(state.settings.cleanDocument)
      }
    : null;
  const deletedFileCount = savedToFolder ? state.folderWrittenFiles.length : state.downloadIds.length;
  let lastError = isMobileMode(state) ? state.mobileCaptureError : null;
  let revealId = state.downloadIds[state.downloadIds.length - 1];
  let outputFiles = [];
  let fileLocationResult = null;
  let interimOutput = state.interimOutput;
  let interimOutputError = state.interimOutputError;

  if (!keepFiles) {
    if (savedToFolder) {
      try {
        await removeCaptureFolderFiles(await writableSelectedCaptureFolder(state), state.folderWrittenFiles);
      } catch (error) {
        lastError = `Could not remove new screenshots: ${error.message}`;
      }
    } else {
      await deleteSessionDownloads(state.downloadIds);
    }
    try {
      if (await removeInterimOutput(state, interimOutput)) {
        interimOutput = null;
        interimOutputError = null;
      }
    } catch (error) {
      interimOutputError = `Could not remove the interim PDF: ${error.message}`;
      logLine(`INTERIM_OUTPUT_REMOVE_FAILED error=${error.message}`);
    }
  } else {
    const formats = normalizeOutputFormats(outputFormats, state.settings);
    if (createPdf && hasOutputFormat(formats) && state.captures.length) {
      logLine(`OUTPUT_EXPORT final formats=${Object.entries(formats).filter(([, enabled]) => enabled).map(([format]) => format).join(',')} excluded=${excluded.length} captures=${state.captures.length}`);
      const selectedFolder = savedToFolder ? await writableSelectedCaptureFolder(state) : null;
      const downloadDirectory = sessionDownloadDirectory(state);
      outputFiles = await chooseOutputFiles(
        requestedOutputFilename,
        selectedFolder?.name || evidenceFolderName(downloadDirectory),
        formats,
        selectedFolder,
        downloadDirectory,
        cleanDocumentWanted(!isMobileMode(state) && Boolean(state.settings.cleanDocument), await storedFrames()),
        isMobileMode(state)
      );
      const result = selectedFolder
        ? await exportOutputsToSelectedFolder(selectedFolder, outputFiles, excluded)
        : await exportOutputsInWindow(
          outputFiles.map((output) => ({
            ...output,
            filename: `${downloadDirectory}/${output.filename}`
          })),
          excluded
        );
      if (result.error) {
        lastError = `${outputLabel(formats)} export failed: ${result.error}`;
        console.error(lastError);
        outputFiles = [];
      } else if (typeof result.downloadIds?.at(-1) === 'number') {
        revealId = result.downloadIds.at(-1);
      }
    }

    if (state.captures.length) {
      const manifestFilename = savedToFolder
        ? 'flow-manifest.json'
        : `${sessionDownloadDirectory(state)}/flow-manifest.json`;
      const manifestDestination = savedToFolder ? 'selected-folder' : 'downloads';
      logFileSave('requested', 'manifest', manifestFilename, manifestDestination);
      // An in-flight checkpoint must finish first or it could overwrite this final manifest.
      await manifestWriteChain.catch(() => {});
      const manifestCaptures = orderCaptureFlow(state.captures).map(manifestEntry);
      const manifest = {
        sessionId: state.sessionId,
        startedAt: manifestCaptures[0]?.actionAt ?? manifestCaptures[0]?.capturedAt ?? null,
        endedAt: new Date().toISOString(),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        captureMode: state.settings.captureMode,
        screenShareStatus: state.screenShareStatus,
        screenDiagnostics: state.screenDiagnostics,
        screenshotCount: state.captures.length,
        screenshots: manifestCaptures,
        ledger: await auditStepLedger(state, 'stop'),
        debugLog: await readDebugLog()
      };
      const manifestUrl =
        'data:application/json;base64,' +
        btoa(unescape(encodeURIComponent(JSON.stringify(manifest, null, 2))));
      if (savedToFolder) {
        try {
          await writeCaptureFolderManifest(
            await writableSelectedCaptureFolder(state),
            state.sessionId,
            manifestCaptures,
            manifest
          );
          logFileSave('completed', 'manifest', manifestFilename, manifestDestination);
        } catch (error) {
          logFileSave('failed', 'manifest', manifestFilename, manifestDestination);
          throw error;
        }
      } else {
        const manifestDownloadId = await downloadWithHiddenUi({
          url: manifestUrl,
          filename: manifestFilename,
          saveAs: false,
          conflictAction: 'overwrite'
        });
        const downloadState = await waitForDownloadCompletion(manifestDownloadId);
        logFileSave(
          downloadState === 'complete' ? 'completed' : downloadState || 'requested',
          'manifest',
          manifestFilename,
          manifestDestination
        );
        if (typeof revealId !== 'number') revealId = manifestDownloadId;
        if (manifestCaptures.some((entry) => entry.role)) {
          try {
            const actionsBody = { version: 1, sessionId: state.sessionId, actions: actionSequenceRecords(manifestCaptures) };
            // Wait for it like the manifest: the download UI is restored right after, and a download
            // still finishing at that moment makes Chrome open its download bubble.
            const actionsDownloadId = await downloadWithHiddenUi({
              url: manifestDataUrl(actionsBody),
              filename: `${sessionDownloadDirectory(state)}/${ACTIONS_FILENAME}`,
              saveAs: false,
              conflictAction: 'overwrite'
            });
            await waitForDownloadCompletion(actionsDownloadId);
          } catch (error) {
            logLine(`ACTIONS_FILE_FAILED downloads error=${error?.message || error}`);
          }
        }
      }
    }
  }

  if (keepFiles && createPdf && outputFiles.length && !lastError) {
    try {
      if (await removeInterimOutput(state, interimOutput)) {
        interimOutput = null;
        interimOutputError = null;
      }
    } catch (error) {
      interimOutputError = `Could not remove the interim PDF: ${error.message}`;
      logLine(`INTERIM_OUTPUT_REMOVE_FAILED error=${error.message}`);
    }
  }

  // Keep the browser download UI hidden until the final document has been revealed.
  await cleanupCaptureResources({
    restoreDownloadUi: false,
    clearFrames: !completedEvidence,
    clearSessionControl: false
  });

  await flushLog();
  const shouldRevealSavedFiles = keepFiles && reveal && state.captures.length;

  const next = await setState({
    recording: false,
    ...stoppedRecordingDefaults(),
    paused: false,
    captureGeneration: 0,
    tabId: null,
    windowId: null,
    streamActive: false,
    screenShareStatus: 'not-required',
    screenShareId: null,
    fullPageProgress: null,
    downloadIds: [],
    outputFolder: null,
    pendingResumeFolder: null,
    completedEvidence,
    interruptedRecording: null,
    interimOutput,
    interimOutputError,
    folderWrittenFiles: [],
    folderAccessNeeded: false,
    lastError:
      lastError ?? (keepFiles ? null : `Deleted ${deletedFileCount} file(s) from this session.`)
  });
  await chrome.storage.local.remove(SESSION_CONTROL_KEY).catch(() => {});
  try {
    await updateBadge(next);
    if (shouldRevealSavedFiles) {
      fileLocationResult = savedToFolder
        ? await openSelectedCaptureFolder()
        : await revealSavedFiles(revealId);
    }
    return {
      ...next,
      ...(outputFiles.length ? savedOutputFields(outputFiles) : {}),
      ...(fileLocationResult
        ? {
            fileLocationOpened: fileLocationResult.opened,
            fileLocationFallback: fileLocationResult.fallback,
            ...(fileLocationResult.error ? { fileLocationError: fileLocationResult.error } : {})
          }
        : {})
    };
  } finally {
    if (keepFiles && !savedToFolder) await eraseScreenshotDownloadHistory(state);
    await setDownloadUi(true);
  }
}

// Hundreds of finished PNG entries in Chrome's download list can destabilize its download bubble; the files stay on disk.
async function eraseScreenshotDownloadHistory(state) {
  try {
    const folder = sanitize(state.sessionFolderName || state.sessionId || '', 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!folder || typeof chrome.downloads?.erase !== 'function') return;
    await chrome.downloads.erase({ filenameRegex: `Jshotz[\\\\/]${folder}[\\\\/][^\\\\/]+\\.png$` });
  } catch (error) {
    logLine(`DOWNLOAD_HISTORY_ERASE_FAILED error=${error.message}`);
  }
}

async function openOutputDialog(mode) {
  const state = await recoverRecordingSession(undefined, true);
  if (!state.recording) return setState({ lastError: 'Not currently recording.' });
  if (!state.captures.length) return setState({ lastError: 'Nothing captured yet.' });

  const acceptedMode = ['checkpoint', 'final'].includes(mode)
    ? mode
    : 'checkpoint';
  const params = new URLSearchParams({ mode: acceptedMode });
  await chrome.windows.create({
    url: `output-dialog.html?${params}`,
    type: 'popup',
    width: 390,
    height: 370,
    focused: true
  });
  return state;
}

/* ---------------------------------------------------------------- listeners */

async function isRecordedTab(tabId) {
  const state = await recoverRecordingSession(tabId);
  return Boolean(state.recording && Number.isSafeInteger(tabId) && state.trackedTabIds.includes(tabId));
}

function isTrackableFlowTab(tab) {
  // New helper tabs can activate before url commits; pendingUrl already identifies the extension UI.
  const urls = [tab?.url, tab?.pendingUrl].filter(Boolean);
  return urls.every((url) => /^(?:https?:|chrome:\/\/newtab|edge:\/\/newtab|about:(?:blank|newtab))/i.test(String(url)));
}

// Whichever of the session's tabs the user is actually looking at is the one background-driven
// captures (navigation, title changes, the manual hotkey, "Capture now") should act on - this is
// what lets switching back and forth between a parent tab and a child tab it opened keep capturing
// from both, instead of staying stuck on whichever tab the recording happened to start on.
async function adoptActiveTab(tabId) {
  const state = await getState();
  if (!state.recording || tabId === state.tabId) return;
  // Mobile Mode stays on the Perfecto tab it started on; other tabs and windows are never recorded.
  if (isMobileMode(state)) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !isTrackableFlowTab(tab)) return;
  if (Number.isSafeInteger(state.screenWindowId) && tab.windowId === state.screenWindowId) {
    logLine(`SCREEN_HELPER_TAB_IGNORED tabId=${tabId} windowId=${tab.windowId}`);
    return;
  }
  logLine(`ACTIVE_TAB now tabId=${tabId} url=${shortUrl(tab.url || '')}`);
  await trackSessionTab(state, tab);
  const next = await setState({ tabId, windowId: tab.windowId });
  if (next.settings.devToolsCaptureRequested) {
    await applyDevToolsPresence(tabId, isDevToolsOpenForTab(tabId));
  } else {
    // DevTools may already be open on the tab being switched to.
    await autoSwitchToScreenForDevTools(tabId);
  }
}

async function getActiveRecordingState() {
  let state = await recoverRecordingSession(undefined, true);
  const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  if (state.recording && isTrackableFlowTab(activeTab)) {
    await adoptActiveTab(activeTab.id);
    state = await getState();
  }
  return state;
}

async function trackAndFocusNewTab(state, tab) {
  await trackSessionTab(state, tab);
  logLine(`NEW_TAB opened from recorded tab (tabId=${tab.id}), bringing it into focus`);
  await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
}

async function captureRecordedPageEvent(details, reason, label, expectedTitle = '') {
  await trackingUpdateChain.catch(() => {});
  const state = await recoverRecordingSession(details.tabId);
  if (!state.recording || !state.trackedTabIds.includes(details.tabId)) return;
  if (isMobileMode(state) && details.tabId !== state.tabId) return;
  const capture = captureNow(reason, label, state, undefined, {
    tabId: details.tabId,
    actionAt: Date.now(),
    expectedUrl: details.url || '',
    expectedTitle
  });
  await adoptActiveTab(details.tabId);
  await capture;
}

async function captureCommittedNavigation(details, reason = 'navigation') {
  if (hasPendingUserActionCapture(details.tabId)) {
    logLine(`NAVIGATION_FOLLOWUP tabId=${details.tabId} reason=${reason} url=${shortUrl(details.url || '')}`);
  }
  pendingNavigationTabIds.add(details.tabId);
  try {
    await captureRecordedPageEvent(details, reason);
  } finally {
    pendingNavigationTabIds.delete(details.tabId);
  }
}

// Queue a real document transition as soon as Chrome commits its URL. Waiting for onCompleted can
// miss the transition behind a long full-page capture, and can also report a late completion for
// the page that was already captured manually.
chrome.webNavigation.onCommitted.addListener(async (details) => {
  if (details.frameId !== 0) return;
  const qualifiers = Array.isArray(details.transitionQualifiers) ? details.transitionQualifiers : [];
  const reason = details.transitionType === 'reload'
    ? 'refresh'
    : qualifiers.includes('forward_back')
      ? 'history-navigation'
      : ['typed', 'generated', 'auto_bookmark', 'keyword', 'keyword_generated'].includes(details.transitionType) ||
          qualifiers.includes('from_address_bar')
        ? 'typed-navigation'
        : 'navigation';
  logLine(
    `NAVIGATION_COMMITTED tabId=${details.tabId} transition=${details.transitionType || 'unknown'} ` +
      `qualifiers=${qualifiers.join(',') || 'none'} reason=${reason} url=${shortUrl(details.url || '')}`
  );
  await captureCommittedNavigation(details, reason);
});

// Single-page apps change routes without a full page load.
chrome.webNavigation.onHistoryStateUpdated.addListener(async (details) => {
  if (details.frameId === 0) await captureCommittedNavigation(details, 'url-change');
});

chrome.webNavigation.onReferenceFragmentUpdated.addListener(async (details) => {
  if (details.frameId === 0) await captureCommittedNavigation(details, 'url-change');
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (changeInfo.status || 'discarded' in changeInfo || 'frozen' in changeInfo) {
    await recordBrowserEvent('tab-updated', {
      tabId, status: changeInfo.status, discarded: changeInfo.discarded, frozen: changeInfo.frozen
    });
  }
  if (!changeInfo.title || changeInfo.title === lastTabTitles.get(tabId)) return;
  lastTabTitles.set(tabId, changeInfo.title);
  if (pendingNavigationTabIds.has(tabId)) return;
  const state = await recoverRecordingSession(tabId);
  if (!state.recording || !state.trackedTabIds.includes(tabId)) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const capture = captureNow('title-change', changeInfo.title, state, undefined, {
    tabId,
    actionAt: Date.now(),
    expectedUrl: tab?.url || '',
    expectedTitle: changeInfo.title
  });
  await adoptActiveTab(tabId);
  await capture;
});

// Manually switching back to a tab the recording already knows about (the original tab, or a child
// tab it opened) should resume capturing there too, not leave the recording pointed at whichever one
// last had activity.
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  await adoptActiveTab(tabId);
});

chrome.tabs.onRemoved.addListener(async (tabId, removeInfo) => {
  await recordBrowserEvent('tab-removed', { tabId, windowClosing: Boolean(removeInfo?.isWindowClosing) });
  lastTabTitles.delete(tabId);
  lastFrameByTab.delete(tabId);
  const state = await recoverRecordingSession();
  if (!state.recording) return;
  await untrackSessionTab(state, tabId);
  const latest = await getState();
  if (tabId === latest.tabId) {
    if (isMobileMode(latest)) {
      // Never fall back to another tab: only the Perfecto tab may be recorded in Mobile Mode.
      logLine(`MOBILE_PERFECTO_TAB_CLOSED tabId=${tabId}`);
      return;
    }
    // The active tab closed (a popup or sign-in window that finished, for instance) but the session
    // has other known tabs - follow to whichever one is on screen, or any remaining one, instead of
    // ending the recording and dropping the shared screen with it.
    const activeTabs = await chrome.tabs.query({ active: true }).catch(() => []);
    const fallback = activeTabs.find((candidate) => latest.trackedTabIds.includes(candidate.id));
    if (fallback) {
      await adoptActiveTab(fallback.id);
      return;
    }
    for (const candidateId of latest.trackedTabIds) {
      if (candidateId === tabId) continue;
      if (await chrome.tabs.get(candidateId).catch(() => null)) {
        await adoptActiveTab(candidateId);
        return;
      }
    }
    await stopRecording();
  }
});

// A flow that opens a new tab from the recorded page (an OAuth/sign-in redirect, for instance) can
// easily leave the user unsure which tab to look at, and in Screen/window mode sharing the whole
// display it also determines what actually shows up in the capture. Bring the new tab forward, and
// treat it as part of the same recording so switching between it and its opener keeps capturing.
chrome.tabs.onCreated.addListener(async (tab) => {
  if (!isTrackableFlowTab(tab)) return;
  const linkTarget = claimNewTabLinkTarget(tab);
  try {
    const sourceTabId = linkTarget?.sourceTabId ?? tab.openerTabId;
    const state = await recoverRecordingSession(sourceTabId);
    if (!state.recording) return;
    if (isMobileMode(state)) {
      logLine(`MOBILE_OTHER_TAB_IGNORED tabId=${tab.id}`);
      return;
    }
    if (Number.isSafeInteger(state.screenWindowId) && tab.windowId === state.screenWindowId) return;
    if (state.trackedTabIds.includes(sourceTabId)) {
      await trackAndFocusNewTab(state, tab);
    } else if (tab.active && isTrackableFlowTab(tab)) {
      await adoptActiveTab(tab.id);
      logLine(`NEW_ACTIVE_TAB now tabId=${tab.id} url=${shortUrl(tab.url || '')}`);
    }
  } finally {
    completeNewTabLinkHandoff(linkTarget);
  }
});

chrome.tabs.onAttached.addListener(async (tabId, attachInfo) => {
  const state = await recoverRecordingSession(tabId);
  if (!state.recording || !state.trackedTabIds.includes(tabId)) return;
  await trackSessionTab(state, { id: tabId, windowId: attachInfo.newWindowId });
});

// Browser APIs do not expose DevTools panel content. The retained shared-screen helper handles
// automatic pixel changes, while these commands provide explicit instant and Screen + DevTools shots.
chrome.commands.onCommand.addListener(async (command) => {
  const state = await getActiveRecordingState();
  if (!state.recording || state.paused || isMobileMode(state)) return;

  const target = { tabId: state.tabId, windowId: state.windowId };
  if (command === 'capture-panel') await captureNow('instant-screenshot', undefined, state, undefined, target);
  if (command === 'capture-whole-page') {
    await chrome.action.openPopup?.().catch(() => {});
    await captureNow('manual-hotkey', undefined, state, undefined, target);
  }
  if (command === 'capture-later' && (await canCaptureSharedScreen(state))) {
    await captureDevToolsAfterPopupCloses(await getState());
  }
});

chrome.windows.onRemoved.addListener(async (windowId) => {
  const state = await getState();
  if (state.recording && state.trackedWindowIds.includes(windowId)) {
    logLine(`BROWSER_EVENT kind=window-removed windowId=${windowId}`);
  }
  if (state.recording && state.screenWindowId === windowId) {
    // Only an actual close of the helper window reaches this point; the extension's own cleanup
    // clears screenWindowId before it closes the window.
    const screenSelected = state.settings.captureMode === 'screen' || state.settings.devToolsCaptureRequested;
    logLine(`SCREEN_HELPER_CLOSED windowId=${windowId} mode=${state.settings.captureMode}`);
    await setState({
      screenWindowId: null,
      streamActive: false,
      screenShareStatus: 'not-required',
      screenShareId: null,
      lastError: null
    });
    if (!screenSelected) return;
    // A new pick needs a click in the helper, so keep capturing in the mode DevTools switched away
    // from (API + Screenshot otherwise) rather than waiting for a share the user just dismissed.
    cancelRevertToTab(state.tabId);
    const returnMode = devToolsAutoSwitchReturnMode(state, 'api');
    settingsUpdateChain = settingsUpdateChain.catch(() => {}).then(() => switchCaptureMode(returnMode));
    await settingsUpdateChain;
    logLine(`SCREEN_HELPER_CLOSED switched to=${returnMode}`);
  }
});

chrome.webNavigation.onErrorOccurred?.addListener((details) => recordBrowserEvent('navigation-error', {
  tabId: details.tabId,
  frameId: details.frameId,
  url: diagnosticUrl(details.url),
  error: String(details.error || '').slice(0, 200)
}));

chrome.webRequest?.onCompleted?.addListener((details) => recordBrowserEvent('request-completed', {
  tabId: details.tabId,
  requestId: details.requestId,
  type: details.type,
  method: details.method,
  url: diagnosticUrl(details.url),
  status: details.statusCode,
  fromCache: details.fromCache
}), { urls: ['<all_urls>'] });

chrome.webRequest?.onErrorOccurred?.addListener((details) => recordBrowserEvent('request-error', {
  tabId: details.tabId,
  requestId: details.requestId,
  type: details.type,
  method: details.method,
  url: diagnosticUrl(details.url),
  error: String(details.error || '').slice(0, 200)
}), { urls: ['<all_urls>'] });

chrome.debugger?.onDetach?.addListener((source, reason) => recordBrowserEvent('debugger-detached', {
  tabId: source.tabId, reason: String(reason || '').slice(0, 100)
}));

chrome.downloads?.onCreated?.addListener((item) => recordDownloadEvent('created', item));
chrome.downloads?.onChanged?.addListener((change) => {
  if (!['state', 'error', 'danger', 'paused', 'canResume', 'exists', 'filename', 'mime', 'totalBytes', 'fileSize', 'endTime'].some((key) => change[key])) return;
  return recordDownloadEvent('changed', change);
});

globalThis.addEventListener?.('error', (event) => {
  logLine(`EXTENSION_ERROR message=${event.message} source=${diagnosticUrl(event.filename)} line=${event.lineno || 0}`);
});
globalThis.addEventListener?.('unhandledrejection', (event) => {
  logLine(`EXTENSION_UNHANDLED_REJECTION message=${event.reason?.message || String(event.reason)}`);
});

async function exportSessionDiagnostics() {
  await logPreviousWorkerCheckpoint();
  await diagnosticCheckpointChain;
  logLine('DIAGNOSTICS_EXPORT_REQUEST');
  await flushLog();
  const sessions = await listSessionLogs();
  if (!sessions.length) throw new Error('No session diagnostics have been recorded yet.');
  const exportedSessions = [];
  for (const session of sessions) {
    exportedSessions.push({ ...session, lines: await readSessionLog(session.sessionId) });
  }
  const warning = (await chrome.storage.local.get(DIAGNOSTIC_ERROR_KEY))[DIAGNOSTIC_ERROR_KEY] || diagnosticLogWarning;
  const report = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    retention: 'latest 20 sessions',
    warning,
    workerStartedAt,
    lastOperationCheckpoint: (await chrome.storage.local.get(DIAGNOSTIC_CHECKPOINT_KEY))[DIAGNOSTIC_CHECKPOINT_KEY] || null,
    browserLogScope: 'Recorded-tab console warnings/errors, exceptions, resource/network/navigation failures and lifecycle events; JShotz download lifecycle/security changes and clipboard/image/output operation checkpoints. Browser-process crash logs are unavailable.',
    sessions: exportedSessions
  };
  const filename = `Jshotz/diagnostics/JShotz-session-logs-${fileTimestamp(new Date())}.json`;
  const downloadId = await downloadWithHiddenUi({
    url: manifestDataUrl(report), filename, saveAs: false, conflictAction: 'uniquify'
  });
  const status = await waitForDownloadCompletion(downloadId);
  if (status !== 'complete') throw new Error(`Diagnostic log download did not complete (${status || 'unknown'}).`);
  await diagnosticCheckpointChain;
  logLine(`DIAGNOSTICS_EXPORT_COMPLETED sessions=${sessions.length} filename=${filename}`);
  return { ok: true, filename, sessionCount: sessions.length, warning };
}

async function recoverAfterBrowserRestart() {
  sessionRecoveryPending = true;
  browserRestartInterruptionChain = browserRestartInterruptionChain
    .catch(() => {})
    .then(async () => {
      try {
        await logPreviousWorkerCheckpoint();
        const state = await interruptRecordingAfterBrowserRestart();
        if (!state.recording && state.pendingResumeFolder?.name) {
          await setState({ pendingResumeFolder: null });
        }
      } catch (error) {
        console.error('Could not preserve the interrupted recording:', error);
      }
    });
  return browserRestartInterruptionChain;
}

chrome.runtime.onStartup.addListener(recoverAfterBrowserRestart);
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'update') recoverAfterBrowserRestart();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target === 'offscreen' || message?.target === 'screen') return false;
  const activityTypes = new Set([
    'START', 'STOP', 'RESUME_FROM_FOLDER', 'PREPARE_RESUME_FROM_FOLDER', 'SET_PAUSED',
    'SET_SETTINGS', 'CAPTURE_NOW', 'CAPTURE_PANEL', 'CAPTURE_WHOLE_PAGE', 'CAPTURE_LATER', 'CAPTURE_CLIPBOARD',
    'CAPTURE_CLIPBOARD_FROM_PAGE', 'CAPTURE_CAMERA_FROM_PAGE', 'GENERATE_EVIDENCE',
    'SAVE_FLOW', 'DELETE_CAPTURES', 'SET_PDF_EXCLUSIONS', 'RECONNECT_CAPTURE_FOLDER',
    'DETACH_CAPTURE_FOLDER', 'RESET_RECORDING', 'REOPEN_SCREEN_SHARE', 'EXPORT_SESSION_LOGS',
    'SET_CAPTURE_NOTE', 'OPEN_OUTPUT_DIALOG', 'CANCEL_ACTION'
  ]);
  const recordsActivity = activityTypes.has(message?.type);
  if (recordsActivity && message.type !== 'START') {
    logLine(`ACTIVITY_REQUEST type=${message.type} tabId=${sender.tab?.id ?? 'popup'}`);
  }
  const reply = sendResponse;
  sendResponse = (response) => {
    if (recordsActivity) {
      logLine(`ACTIVITY_RESULT type=${message.type} recording=${response?.recording ?? 'n/a'} ` +
        `paused=${response?.paused ?? 'n/a'} sequence=${response?.sequence ?? 'n/a'} ` +
        `mode=${response?.settings?.captureMode || 'n/a'} error=${response?.error || response?.lastError || 'none'}`);
    }
    Promise.all([flushLog(), diagnosticCheckpointChain]).then(() => reply(response)).catch((error) => {
      console.warn('Could not return the recorded activity result:', error);
    });
  };

  (async () => {
    if (['CAPTURE_NOW', 'CAPTURE_PANEL', 'CAPTURE_WHOLE_PAGE', 'CAPTURE_LATER'].includes(message.type) &&
        isMobileMode(await getState())) {
      throw new Error('Manual and other capture features are disabled in Mobile Mode.');
    }
    switch (message.type) {
      case 'GET_STATE':
        {
          await logPreviousWorkerCheckpoint();
          const state = await withDevToolsStatus(await recoverRecordingSession());
          ensureMobileWatcher(state);
          await flushLog();
          const diagnosticLogError = (await chrome.storage.local.get(DIAGNOSTIC_ERROR_KEY))[DIAGNOSTIC_ERROR_KEY] || diagnosticLogWarning;
          const outputFolderName = state.outputFolder?.name || state.completedEvidence?.outputFolderName ||
            evidenceFolderName(state.completedEvidence?.downloadDirectory || sessionDownloadDirectory(state));
          sendResponse({
            ...state,
            suggestedOutputFilename: mobileDocumentName(
              versionedEvidenceBase(sanitize(outputFolderName, 100), fileTimestamp(new Date()), 0),
              isMobileMode(state) || state.completedEvidence?.captureMode === 'mobile'
            ),
            diagnosticLogError,
            pendingCaptureCount,
            lifecycleBusy: lifecycleBusy(),
            memoryStatus: currentMemoryStatus()
          });
        }
        break;

      case 'EXPORT_SESSION_LOGS':
        sendResponse(await exportSessionDiagnostics());
        break;

      case 'BROWSER_DIAGNOSTIC': {
        const state = await getState();
        const kinds = ['console-warn', 'console-error', 'page-error', 'resource-error', 'unhandled-rejection', 'suppressed'];
        if (state.recording && Number.isSafeInteger(sender.tab?.id) &&
            state.trackedTabIds.includes(sender.tab.id) && kinds.includes(message.detail?.kind)) {
          const detail = message.detail;
          logLine(`BROWSER_DIAGNOSTIC ${JSON.stringify({
            kind: detail.kind,
            tabId: sender.tab.id,
            frameId: sender.frameId ?? 0,
            pageUrl: diagnosticUrl(sender.url || sender.tab.url),
            sourceUrl: diagnosticUrl(detail.sourceUrl),
            line: Number(detail.line) || 0,
            column: Number(detail.column) || 0,
            occurredAt: String(detail.occurredAt || '').slice(0, 40),
            message: String(detail.message || '').slice(0, 2000)
          })}`);
          await flushLog();
        }
        sendResponse({ ok: true });
        break;
      }

      case 'RECORDER_ACTIVITY': {
        const state = await getState();
        if (state.recording && message.activity === 'stop-cancelled') {
          logLine('ACTIVITY stop-cancelled recording-continues');
          await flushLog();
        }
        const phases = ['clipboard-read-start', 'clipboard-image-found', 'clipboard-image-ready', 'clipboard-read-failed', 'clipboard-import-failed'];
        if (state.recording && message.sessionId === state.sessionId && phases.includes(message.activity)) {
          const details = { elapsedMs: Math.max(0, Number(message.elapsedMs) || 0) };
          if (['image/png', 'image/jpeg', 'image/webp'].includes(message.mime)) details.mime = message.mime;
          if (Number.isSafeInteger(message.bytes) && message.bytes >= 0) details.bytes = message.bytes;
          if (message.activity.endsWith('failed')) {
            details.error = String(message.error || '').slice(0, 300);
          }
          await diagnosticCheckpoint(`clipboard-read:${state.sessionId}`, message.activity, details,
            message.activity === 'clipboard-image-ready' || message.activity.endsWith('failed'));
        }
        sendResponse({ ok: true });
        break;
      }

      case 'DOWNLOAD_DIAGNOSTIC': {
        if (!['building', 'request', 'accepted', 'completed', 'failed'].includes(message.phase) ||
            !['pdf', 'docx'].includes(message.format) ||
            sender.url && !sender.url.startsWith(chrome.runtime.getURL('exporter.html'))) {
          sendResponse({ error: 'Invalid output diagnostic event.' });
          break;
        }
        const details = {
          operation: `export:${String(message.requestId || '').slice(0, 100)}:${message.format}`,
          filename: String(message.filename || '').slice(0, 300),
          format: message.format,
          startedAt: Number(message.startedAt) || Date.now(),
          bytes: Math.max(0, Number(message.bytes) || 0),
          elapsedMs: Math.max(0, Number(message.elapsedMs) || 0)
        };
        if (message.phase === 'failed') details.error = String(message.error || '').slice(0, 300);
        if (message.phase === 'accepted' && Number.isSafeInteger(message.downloadId)) {
          await acceptDiagnosticDownload(message.downloadId, details);
        } else {
          await diagnosticCheckpoint(details.operation, `output-${message.phase}`, details,
            message.phase === 'completed' || message.phase === 'failed');
        }
        sendResponse({ ok: true, warning: diagnosticLogWarning });
        break;
      }

      case 'DEVTOOLS_HEARTBEAT':
        if (message.source === 'devtools-page') {
          await markDevToolsPresence(Number(message.tabId), true, { resumed: message.resumed === true });
        }
        sendResponse({ ok: true });
        break;

      case 'DEVTOOLS_CLOSED':
        if (message.source === 'devtools-page') {
          const tabId = Number(message.tabId);
          devToolsPortsByTab.delete(tabId);
          await markDevToolsPresence(tabId, false);
        }
        sendResponse({ ok: true });
        break;

      case 'CHECK_SESSION_FOLDER':
        sendResponse(await sessionFolderExists(message.sessionFolderName));
        break;

      case 'SCREEN_READY': {
        const result = await acceptHealthyScreenShare(message);
        sendResponse({ ok: true, accepted: result.accepted });
        break;
      }

      case 'SCREEN_ENDED': {
        const state = await getState();
        const accepted = Boolean(
          screenMessageMatchesState(state, message) &&
          state.recording &&
          hasConfirmedScreenShare(state)
        );
        if (accepted) {
          await markScreenUnavailable(
            'Screen sharing stopped. Select Entire Screen again before recording more screen evidence.',
            message.diagnostics || null,
            'screen-ended'
          );
        }
        sendResponse({ ok: true, accepted });
        break;
      }

      case 'SCREEN_UNHEALTHY': {
        const state = await getState();
        const accepted = Boolean(
          screenMessageMatchesState(state, message) &&
          state.recording &&
          hasConfirmedScreenShare(state)
        );
        // The helper rejected a fresh pick (e.g. a Chrome tab, or a blank surface) before any share
        // was confirmed. Without this, the session stays "awaiting-share" and silently drops actions.
        const pendingSelectionRejected = Boolean(
          !accepted &&
          message?.source === 'screen-window' &&
          state.recording &&
          state.settings.captureMode === 'screen' &&
          !hasConfirmedScreenShare(state) &&
          (!Number.isSafeInteger(state.screenWindowId) || sender?.tab?.windowId === undefined ||
            sender.tab.windowId === state.screenWindowId)
        );
        if (accepted && await screenShareStillHeld(state)) {
          // The stream is still held and recovers on its own once frames are healthy again, so the
          // share stays confirmed and each capture validates its own frame (with retries).
          logLine('SCREEN_UNHEALTHY_SOFT share=kept');
        } else if (accepted) {
          await markScreenUnavailable(
            'Screen evidence is blank or incomplete. Select Entire Screen again; captures are paused until the shared screen is healthy.',
            message.diagnostics || null,
            'screen-unhealthy'
          );
        } else if (pendingSelectionRejected) {
          const reason = String(message.error || message.diagnostics?.error || 'the selection was not usable');
          await markScreenUnavailable(
            `The selected share was rejected (${reason}). Select Entire Screen (or the Chrome window when DevTools is docked) in the JShotz sharing helper.`,
            message.diagnostics || null,
            'share-selection-rejected'
          );
        }
        sendResponse({ ok: true, accepted: accepted || pendingSelectionRejected });
        break;
      }

      case 'SCREEN_MEMORY_STATUS': {
        if (message.source === 'screen-window') {
          screenMemorySnapshot = {
            jsHeapUsedBytes: message.jsHeapUsedBytes,
            jsHeapLimitBytes: message.jsHeapLimitBytes,
            deviceMemoryGb: message.deviceMemoryGb,
            screenBufferedBytes: message.screenBufferedBytes,
            screenBufferedFrames: message.screenBufferedFrames
          };
        }
        sendResponse({ ok: true });
        break;
      }

      case 'SCREEN_FRAME_BUFFERED': {
        const state = await recoverRecordingSession(undefined, true);
        // Switching to another app (a spreadsheet, a mail client) also changes the shared pixels;
        // the frame is kept, but its heading must not claim it is the recorded page.
        const browserFocused = await anyBrowserWindowFocused();
        const accepted = Boolean(
          screenMessageMatchesState(state, message) &&
          state.recording &&
          !captureDrainInProgress &&
          !state.paused &&
          state.settings.captureMode === 'screen' &&
          hasConfirmedScreenShare(state) &&
          !hasPendingUserActionCapture(state.tabId) &&
          message.frameId
        );
        if (accepted) {
          const unsettled = unsettledTransitionByTab.get(state.tabId);
          const leavingPage = unsettled && Date.now() - unsettled.at <= UNSETTLED_TRANSITION_MAX_AGE_MS
            ? [...state.captures].reverse().find((capture) =>
              capture.url && !(unsettled.expectedUrl && samePageUrl(unsettled.expectedUrl, capture.url)))
            : null;
          captureNow('devtools-update', message.label || 'DevTools panel updated', state, undefined, {
            tabId: state.tabId,
            windowId: state.windowId,
            actionAt: message.actionAt,
            bufferedScreenFrameId: message.frameId,
            // A frame taken before the new page rendered still shows the page being left.
            leavingPage: leavingPage ? { title: leavingPage.title, url: leavingPage.url } : null,
            // A shared window can never show another app, so only an entire-screen share may.
            otherScreen: !browserFocused && state.screenDiagnostics?.displaySurface === 'monitor'
          });
        }
        sendResponse({ ok: true, accepted });
        break;
      }

      case 'PAGE_VISUAL_ACTIVITY': {
        const state = await getState();
        if (state.recording && state.settings.captureMode === 'screen' && hasConfirmedScreenShare(state)) {
          await askScreen('SCREEN_SUPPRESS_MONITOR', { durationMs: 1000 });
        }
        sendResponse({ ok: true });
        break;
      }

      case 'PDF_DONE':
      case 'OUTPUT_DONE':
        sendResponse({ ok: true });
        break;

      case 'START': {
        sendResponse(await runLifecycle('starting', async () => {
          const current = await getState();
          if (current.recording) return recoverRecordingSession();
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab) return setState({ lastError: 'No active tab found.' });
          try {
            return await startRecording(tab, message.settings, null, message.sessionFolderName);
          } catch (error) {
            return setState({
              recording: false,
              pendingResumeFolder: null,
              folderAccessNeeded: false,
              lastError: error.message
            });
          }
        }));
        break;
      }

      case 'PREPARE_RESUME_FROM_FOLDER':
        sendResponse(await runLifecycle('preparing', async () => {
          try {
            return await prepareResumeFromFolder();
          } catch (error) {
            return setState({ pendingResumeFolder: null, lastError: error.message });
          }
        }));
        break;

      case 'RESUME_FROM_FOLDER': {
        sendResponse(await runLifecycle('resuming', async () => {
          const current = await getState();
          if (current.recording) return recoverRecordingSession();
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab) return setState({ lastError: 'No active tab found.' });
          const continuesFinished = !interruptedResumeTarget(current) &&
            Boolean(finishedDownloadsResumeTarget(current)) &&
            !(await getSavedCaptureFolder().catch(() => null));
          if (interruptedResumeTarget(current) || continuesFinished) {
            try {
              return await continueInterruptedRecording(tab, message.settings);
            } catch (error) {
              // Keep the interrupted session so the user can grant the right folder and retry.
              return setState({ lastError: error.message });
            }
          }
          try {
            return await resumeRecordingFromFolder(tab, message.settings);
          } catch (error) {
            return setState({
              recording: false,
              outputFolder: null,
              pendingResumeFolder: null,
              folderWrittenFiles: [],
              folderAccessNeeded: false,
              lastError: error.message
            });
          }
        }));
        break;
      }

      case 'DETACH_CAPTURE_FOLDER': {
        const state = await getState();
        // A folder in use, or one the finished recording still needs for "Generate evidences",
        // must stay attached; the popup only forgets a folder that nothing depends on.
        if (state.recording || completedEvidenceFor(state)?.outputFolderName) {
          sendResponse(state);
          break;
        }
        logLine('CAPTURE_FOLDER_DETACHED');
        sendResponse(await setState({ pendingResumeFolder: null, lastError: null }));
        break;
      }

      case 'RECONNECT_CAPTURE_FOLDER':
        try {
          sendResponse(await reconnectCaptureFolder());
        } catch (error) {
          sendResponse(await setState({
            folderAccessNeeded: true,
            lastError: error.message
          }));
        }
        break;

      case 'SCREEN_SHARE_CONTINUE_TAB': {
        // "Capture this window + DevTools": the page the banner was clicked in becomes the recording tab and
        // the Chrome window holding it (with any docked DevTools) becomes the share target. Screen +
        // DevTools mode is kept and the helper opens the browser's share picker straight away (no click
        // inside the helper). Browsers never let an extension select a share source silently, so the
        // user still confirms the window once in that picker.
        const state = await getState();
        const tab = sender?.tab;
        if (!state.recording || isMobileMode(state) || state.mobileModeLocked || !Number.isSafeInteger(tab?.id)) {
          sendResponse({ ok: false });
          break;
        }
        devToolsEvaluatedByTab.add(tab.id);
        await adoptActiveTab(tab.id);
        cancelRevertToTab(tab.id);
        const target = {
          tabId: tab.id,
          windowId: Number.isSafeInteger(tab.windowId) ? tab.windowId : state.windowId,
          title: String(tab.title || '').slice(0, 160),
          devToolsOpen: isDevToolsOpenForTab(tab.id)
        };
        logLine(`SCREEN_SHARE_CONTINUE_TAB tabId=${target.tabId} windowId=${target.windowId} devTools=${target.devToolsOpen}`);
        settingsUpdateChain = settingsUpdateChain.catch(() => {}).then(async () => {
          await setState({ screenShareTarget: target });
          const latest = await getState();
          if (latest.settings.captureMode !== 'screen') {
            await switchCaptureMode('screen');
          } else {
            // Raises the waiting helper, or opens one; an existing healthy share is re-picked.
            await requestScreenReshare({ source: 'page-banner-tab' });
          }
          const helper = await getState();
          if (Number.isSafeInteger(helper.screenWindowId)) {
            const bounds = await screenHelperBoundsForTarget(target);
            if (Object.keys(bounds).length) {
              await chrome.windows.update(helper.screenWindowId, { state: 'normal' }).catch(() => {});
              await chrome.windows.update(helper.screenWindowId, { ...bounds, focused: true }).catch(() => {});
            }
          }
          await askScreen('SCREEN_SET_TARGET', { shareTarget: target, pick: true }).catch(() => null);
          return setState({
            modeNotice: `Pick the Chrome window "${target.title || 'this tab'}" in the share picker to capture this tab` +
              `${target.devToolsOpen ? ' with its DevTools' : ''}.`
          });
        });
        await settingsUpdateChain;
        sendResponse({ ok: true, target });
        break;
      }

      case 'SCREEN_GET_TARGET': {
        const state = await getState();
        sendResponse({ shareTarget: state.recording ? state.screenShareTarget || null : null });
        break;
      }

      case 'SCREEN_SHARE_ALERT_ACTION': {
        const state = await getState();
        if (Number.isSafeInteger(state.screenWindowId)) {
          await restoreScreenWindow(state.screenWindowId);
          sendResponse({ ok: true });
        } else {
          await requestScreenReshare({ source: 'page-banner' });
          sendResponse({ ok: true });
        }
        break;
      }

      case 'REOPEN_SCREEN_SHARE':
        try {
          sendResponse(await requestScreenReshare({
            source: message.source === 'popup-reshare' ? 'popup-reshare' : 'popup-recovery'
          }));
        } catch (error) {
          sendResponse(await setState({ lastError: `Could not reopen screen sharing: ${error.message}` }));
        }
        break;

      case 'RESET_RECORDING':
        sendResponse(await runLifecycle('resetting', async () => {
          const state = await getState();
          if (!state.recording) return state;
          const reset = await stopRecording(true, undefined, undefined, false, false);
          logLine(`SESSION_RESET_FOR_RECOVERY captures=${reset.captures.length}`);
          return { ...reset, notice: 'Recording reset safely. Existing screenshots were kept; start a new recording or resume the capture folder.' };
        }));
        break;

      case 'SET_PAUSED':
        try {
          sendResponse(await setRecordingPaused(Boolean(message.paused)));
        } catch (error) {
          sendResponse(await setState({ lastError: error.message }));
        }
        break;

      case 'SET_PDF_EXCLUSIONS': {
        const state = await getState();
        if ((!state.recording && !completedEvidenceFor(state)) || message.sessionId !== state.sessionId) {
          sendResponse(state);
          break;
        }
        const excluded = normalizeSequenceList(message.excludedSequences);
        await chrome.storage.local.set({
          [PDF_EXCLUSIONS_KEY]: { sessionId: state.sessionId, sequences: excluded }
        });
        logLine(`PDF_SELECTION excluded=${excluded.length}`);
        sendResponse({ ...state, pdfExcludedSequences: excluded });
        break;
      }

      case 'GENERATE_EVIDENCE':
        try {
          sendResponse(
            await generateEvidence(
              message.outputFilename || message.pdfFilename,
              message.excludedSequences,
              message.outputFormats
            )
          );
        } catch (error) {
          sendResponse(await setState({
            lastError: `${requestedOutputLabel(message.outputFormats)} evidence generation failed: ${error.message}`
          }));
        }
        break;

      case 'SET_CAPTURE_NOTE':
        try {
          sendResponse(await setCaptureNote(message.sessionId, message.sequence, message.note));
        } catch (error) {
          sendResponse(await setState({ lastError: error.message }));
        }
        break;

      case 'DELETE_CAPTURES':
        try {
          sendResponse(await deleteCaptures(message.sessionId, message.sequences));
        } catch (error) {
          sendResponse(await setState({ lastError: `Could not delete screenshots: ${error.message}` }));
        }
        break;

      case 'OPEN_OUTPUT_DIALOG':
        try {
          sendResponse(await openOutputDialog(message.mode));
        } catch (error) {
          sendResponse(await setState({ lastError: error.message }));
        }
        break;

      case 'STOP':
        sendResponse(await runLifecycle('stopping', async () => {
          try {
            return await stopRecording(
              message.keepFiles !== false,
              message.outputFilename || message.pdfFilename,
              message.excludedSequences,
              Boolean(message.reveal),
              message.createPdf !== false,
              message.outputFormats
            );
          } catch (error) {
            const failedState = await getState();
            await cleanupCaptureResources({ clearFrames: message.keepFiles === false });
            captureDrainInProgress = false;
            await chrome.storage.local.remove(SESSION_CONTROL_KEY);
            return setState({
              recording: false,
              ...stoppedRecordingDefaults(),
              paused: false,
              captureGeneration: 0,
              tabId: null,
              windowId: null,
              streamActive: false,
              screenShareStatus: 'not-required',
              screenShareId: null,
              fullPageProgress: null,
              pendingResumeFolder: null,
              completedEvidence: message.keepFiles === false
                ? null
                : interruptedCompletedEvidence(failedState),
              folderAccessNeeded: needsFolderReconnect(error),
              lastError: error.message
            });
          }
        }));
        break;

      case 'SAVE_FLOW':
        try {
          sendResponse(
            await saveFlow(
              message.outputFilename || message.pdfFilename,
              message.excludedSequences,
              message.outputFormats
            )
          );
        } catch (error) {
          sendResponse(await setState({
            folderAccessNeeded: needsFolderReconnect(error),
            lastError: `${requestedOutputLabel(message.outputFormats)} export failed: ${error.message}`
          }));
        }
        break;

      case 'CAPTURE_NOW':
        await captureNow('manual', undefined, await getActiveRecordingState());
        sendResponse(await getState());
        break;

      case 'CAPTURE_CLIPBOARD':
        try {
          sendResponse(await captureClipboard(message.dataUrl, message.sessionId));
        } catch (error) {
          logLine(`CLIPBOARD_CAPTURE_REJECTED error=${error.message}`);
          sendResponse({ ...await getState(), error: `Clipboard screenshot failed: ${error.message}` });
        }
        break;

      case 'CAPTURE_PANEL':
        await captureNow('instant-screenshot', undefined, await getActiveRecordingState());
        sendResponse(await getState());
        break;

      case 'CAPTURE_WHOLE_PAGE': {
        const state = await getActiveRecordingState();
        if (state.recording && !state.paused) {
          const queuedState = await setState({
            fullPageProgress: {
              active: true,
              label: 'Preparing full-page screenshot',
              percent: 0,
              tabId: state.tabId
            }
          });
          const wholePageState = {
            ...queuedState,
            settings: { ...queuedState.settings, fullPage: true }
          };
          captureNow('manual-hotkey', undefined, wholePageState, undefined, {
            tabId: state.tabId,
            windowId: state.windowId,
            actionAt: Date.now()
          });
          sendResponse(queuedState);
          break;
        }
        sendResponse(state);
        break;
      }

      case 'CAPTURE_LATER': {
        const state = await getActiveRecordingState();
        const screenCaptureAvailable = !state.paused && await canCaptureSharedScreen(state);
        if (!screenCaptureAvailable) {
          sendResponse({ ...state, screenCaptureAvailable: false });
          break;
        }
        sendResponse({
          ...await captureDevToolsAfterPopupCloses(await getState()),
          screenCaptureAvailable: true
        });
        break;
      }

      case 'SET_SETTINGS': {
        settingsUpdateChain = settingsUpdateChain
          .catch(() => {})
          .then(async () => {
            const state = await recoverRecordingSession();
            const { captureMode, ...rest } = message.settings;
            if (mobileFlowLocked(state) && captureMode && captureMode !== 'mobile') {
              throw new Error('Mobile Mode is locked for this flow. Stop recording before selecting another mode.');
            }
            if (captureMode === 'mobile' && !state.mobileModeLocked && !isMobileMode(state) &&
                message.mobileConfirmed !== true) {
              throw new Error('Confirm the Mobile Mode warning before switching.');
            }
            const restKeys = Object.keys(rest);
            if (state.recording && isMobileMode(state)) {
              const invalidMobileKeys = restKeys.filter((key) => key !== 'mobileApiTable');
              if (invalidMobileKeys.length) {
                throw new Error('Only "Mobile API mode" can be changed while Mobile Mode is active.');
              }
            }
            // Re-selecting the current mode also invalidates an older automatic share offer.
            if (captureMode) {
              ++modeSwitchGeneration;
              cancelRevertToTab(state.tabId);
            }
            const next =
              state.recording && captureMode && (
                captureMode !== state.settings.captureMode ||
                (captureMode !== 'screen' && state.settings.devToolsCaptureRequested)
              )
                ? await switchCaptureMode(captureMode)
                : state;
            const switchedModeSettings =
              captureMode && captureMode !== state.settings.captureMode &&
              CLEAN_DOCUMENT_DEFAULT_MODES.has(captureMode) && !state.settings.cleanDocumentOptOut
                ? { cleanDocument: true }
                : {};
            const optOutSettings = typeof message.settings.cleanDocument === 'boolean'
              ? { cleanDocumentOptOut: !message.settings.cleanDocument }
              : {};
            const requestedSettingsBase = state.recording ? rest : message.settings;
            const requestedSettings =
              captureMode === 'mobile' && !Object.prototype.hasOwnProperty.call(requestedSettingsBase, 'mobileApiTable')
                ? { ...requestedSettingsBase, mobileApiTable: true }
                : requestedSettingsBase;
            const withDerivedCaptureApi = {
              ...next.settings,
              ...switchedModeSettings,
              ...requestedSettings,
              ...optOutSettings
            };
            const mergedSettings = {
              ...withDerivedCaptureApi,
              captureApi: captureApiEnabled(withDerivedCaptureApi)
            };
            const updated = await setState({
              settings: {
                ...mergedSettings
              },
              ...(captureMode === 'mobile'
                ? { mobileModeLocked: true }
                : captureMode && !state.recording ? { mobileModeLocked: false } : {})
            });
            if (isMobileMode(updated) && restKeys.includes('mobileApiTable')) {
              await injectRecordingScripts(updated.tabId, updated.settings.captureApi);
              await configureApiHooks(updated.trackedTabIds, updated.settings.captureApi);
            }
            return updated;
          });
        sendResponse(await settingsUpdateChain);
        break;
      }

      case 'CLICK_CAPTURE': {
        const state = await recoverRecordingSession(sender.tab?.id);
        const reason = message.reason || 'click';
        const isFieldEdit = reason === 'field-edited' || reason === 'modal-edited';
        const allowed =
          reason === 'manual-hotkey' ||
          (reason === 'scrolled' || reason === 'modal-scrolled'
            ? state.settings.captureOnScroll
            : state.settings.captureOnClick && (!isFieldEdit || state.settings.captureFieldEdits !== false));
        const tabId = sender.tab?.id;
        if (state.recording && !isMobileMode(state) && allowed && tabId !== undefined && state.trackedTabIds.includes(tabId)) {
          const capture = !state.paused
            ? captureNow(reason, message.label, state, message.modal, {
              tabId,
              windowId: sender.tab?.windowId,
              actionAt: message.actionAt,
              opensNewTab: Boolean(message.opensNewTab),
              dialogGrace: Boolean(message.dialogGrace),
              highlight: sanitizeHighlight(message.highlight),
              pageUrl: typeof message.pageUrl === 'string' && message.pageUrl ? message.pageUrl : sender.url || ''
            })
            : null;
          await adoptActiveTab(tabId);
          if (capture) await capture;
        }
        sendResponse({ ok: true });
        break;
      }

      case 'PRE_CLICK_GRAB': {
        const tabId = sender.tab?.id;
        const state = await getState();
        if (
          state.recording && !state.paused && Number.isSafeInteger(tabId) &&
          (sender.frameId ?? 0) === 0 && state.trackedTabIds.includes(tabId) &&
          state.settings.captureOnClick &&
          (state.settings.captureMode === 'tab' || state.settings.captureMode === 'api')
        ) {
          startPreClickGrab(tabId, sender.tab?.windowId);
        }
        sendResponse({ ok: true });
        break;
      }

      case 'CANCEL_ACTION': {
        const tabId = sender.tab?.id;
        if (Number.isSafeInteger(tabId)) {
          const found = cancelPendingAction(tabId, message.actionAt);
          logLine(
            `ACTION_CANCEL_REQUEST tabId=${tabId} "${String(message.label || '').slice(0, 80)}" ` +
              `actionAt=${message.actionAt} pending=${found}`
          );
        }
        sendResponse({ ok: true });
        break;
      }

      case 'USER_INPUT_STARTED': {
        const tabId = sender.tab?.id;
        if (Number.isSafeInteger(tabId) && (sender.frameId ?? 0) === 0) {
          interruptTransitionWaitForInput(tabId, String(message.pageUrl || sender.url || ''), String(message.input || 'input'));
        }
        sendResponse({ ok: true });
        break;
      }

      case 'EDIT_TRACE': {
        const tabId = sender.tab?.id;
        const state = await getState();
        if (state.recording && Number.isSafeInteger(tabId) && state.trackedTabIds.includes(tabId)) {
          logLine(
            `CONTENT_EDIT tabId=${tabId} decision=${String(message.decision || '').slice(0, 60)} ` +
              `tag=${String(message.tag || '').slice(0, 20)} type=${String(message.inputType || '').slice(0, 20)} ` +
              `url=${shortUrl(String(message.pageUrl || sender.url || ''))}`
          );
        }
        sendResponse({ ok: true });
        break;
      }

      case 'ACTION_TRACE': {
        const tabId = sender.tab?.id;
        if (Number.isSafeInteger(tabId) && (sender.frameId ?? 0) === 0) {
          interruptTransitionWaitForInput(tabId, String(message.pageUrl || sender.url || ''), 'click');
        }
        const state = await getState();
        if (state.recording && Number.isSafeInteger(tabId) && state.trackedTabIds.includes(tabId)) {
          logLine(
            `CONTENT_CLICK tabId=${tabId} decision=${String(message.decision || '').slice(0, 60)} ` +
              `"${String(message.label || '').slice(0, 80)}" tag=${String(message.tag || '').slice(0, 40)} ` +
              `url=${shortUrl(String(message.pageUrl || sender.url || ''))}`
          );
        }
        sendResponse({ ok: true });
        break;
      }

      case 'API_HOOK_READY': {
        const state = await recoverRecordingSession(sender.tab?.id);
        if (state.recording && (await isRecordedTab(sender.tab?.id)) && !state.apiHookReady) {
          await setState({ apiHookReady: true });
        }
        sendResponse({ ok: true });
        break;
      }

      case 'API_HOOK_CONFIG_REQUEST': {
        const state = await recoverRecordingSession(sender.tab?.id);
        const enabled = Boolean(
          state.recording &&
            state.settings.captureApi &&
            Number.isSafeInteger(sender.tab?.id) &&
            state.trackedTabIds.includes(sender.tab.id)
        );
        await configureDiagnosticHooks([sender.tab?.id], Boolean(
          state.recording && Number.isSafeInteger(sender.tab?.id) && state.trackedTabIds.includes(sender.tab.id)
        ));
        await configureApiHookForTab(sender.tab?.id, enabled);
        sendResponse({ ok: true, pageClipboardButton: pageClipboardButtonWanted(state, sender.tab?.id) });
        break;
      }

      case 'PAGE_CLIPBOARD_STATE_REQUEST': {
        const state = await getState();
        sendResponse({ ok: true, visible: pageClipboardButtonWanted(state, sender.tab?.id) });
        break;
      }

      case 'CAPTURE_CAMERA_FROM_PAGE': {
        const state = await getState();
        if (!pageClipboardButtonWanted(state, sender.tab?.id)) {
          sendResponse({ ok: false, error: 'Screenshots can be added only while this tab is being recorded.' });
          break;
        }
        try {
          const shot = await grabCameraScreenshot(state, sender.tab);
          logLine(`CAMERA_CAPTURE_FROM_PAGE tabId=${sender.tab.id} source=${shot.source}`);
          await captureClipboard(shot.dataUrl, state.sessionId, {
            title: CAMERA_SCREENSHOT_TITLE,
            url: shot.source === 'tab' ? String(sender.tab.url || '') : '',
            reason: 'camera',
            mode: 'camera',
            titleBar: shot.source === 'tab',
            kind: 'screenshot'
          });
          sendResponse({ ok: true, source: shot.source });
        } catch (error) {
          logLine(`CAMERA_CAPTURE_REJECTED error=${error.message}`);
          sendResponse({ ok: false, error: error.message });
        }
        break;
      }

      case 'CAPTURE_CLIPBOARD_FROM_PAGE': {
        const state = await getState();
        if (!pageClipboardButtonWanted(state, sender.tab?.id)) {
          sendResponse({ ok: false, error: 'Clipboard screenshots can be added only while this tab is being recorded.' });
          break;
        }
        try {
          logLine(`CLIPBOARD_CAPTURE_FROM_PAGE tabId=${sender.tab.id}`);
          await captureClipboard(message.dataUrl, state.sessionId);
          sendResponse({ ok: true });
        } catch (error) {
          logLine(`CLIPBOARD_CAPTURE_REJECTED source=page error=${error.message}`);
          sendResponse({ ok: false, error: error.message });
        }
        break;
      }

      case 'API_CAPTURE': {
        const state = await recoverRecordingSession(sender.tab?.id);
        if (state.recording && state.settings.captureApi && (await isRecordedTab(sender.tab?.id))) {
          if (!state.apiHookReady) await setState({ apiHookReady: true });
          const mobile = isMobileMode(state);
          if (mobile && sender.tab.id !== state.tabId) {
            logLine(`MOBILE_API_OTHER_TAB tabId=${sender.tab.id} ${shortUrl(String(message.detail?.url || ''))}`);
          } else if (mobile && isMobileApiNoise(message.detail?.url)) {
            logLine(`MOBILE_API_IGNORED ${String(message.detail?.method || '').slice(0, 10)} ${shortUrl(String(message.detail?.url || ''))}`);
          } else if (!state.paused) {
            await queueApiCall({ ...message.detail, tabId: sender.tab.id, mobile });
          }
        }
        sendResponse({ ok: true });
        break;
      }

      default:
        sendResponse({ error: `Unknown message type: ${message.type}` });
    }
  })().catch((error) => {
    // An unhandled handler failure would otherwise drop the message silently (this is how API
    // capture once broke without a trace), so record it and still answer the sender.
    logLine(`MESSAGE_HANDLER_FAILED type=${String(message?.type || '').slice(0, 40)} error=${String(error?.message || error).slice(0, 200)}`);
    try {
      sendResponse({ error: String(error?.message || error) });
    } catch {}
  });

  return true;
});

// The worker can be restarted mid-recording; resume watching the Perfecto tab when it wakes.
getState().then((state) => ensureMobileWatcher(state)).catch(() => {});