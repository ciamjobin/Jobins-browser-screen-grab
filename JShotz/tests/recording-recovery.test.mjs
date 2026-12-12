import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  isDuplicateApiRow, isMobileApiNoise, isMobileToastBox, mobileActionHeading, mobileCaptureStep, mobileChangedBox,
  mobileFieldValue, mobileScreenChanged, mobileSignature, mobileSignatureSize, mobileTapTarget
} from '../flow-screenshot-extension/mobile-mode.js';
import {
  requestReadWritePermissionFromUserGesture,
  saveCaptureFolder,
  scanCaptureFolder,
  writeCaptureFolderManifest
} from '../flow-screenshot-extension/capture-folder.js';

let backgroundImportSequence = 0;

async function loadBackground() {
  backgroundImportSequence += 1;
  await import(`${pathToFileURL(resolve('flow-screenshot-extension/background.js')).href}?test=${backgroundImportSequence}`);
}

function createEvent() {
  const listeners = [];
  return {
    listeners,
    addListener(listener) {
      listeners.push(listener);
    },
    removeListener(listener) {
      const index = listeners.indexOf(listener);
      if (index >= 0) listeners.splice(index, 1);
    }
  };
}

async function waitForCondition(check, message, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  throw new Error(message);
}

function createStorage(values) {
  const data = structuredClone(values);
  return {
    async get(keys) {
      if (keys === null) return structuredClone(data);
      const names = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(
        names.filter((name) => Object.hasOwn(data, name)).map((name) => [name, structuredClone(data[name])])
      );
    },
    async set(patch) {
      Object.assign(data, structuredClone(patch));
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key];
    },
    snapshot() {
      return structuredClone(data);
    }
  };
}

function createIndexedDb() {
  const stores = new Map();
  return {
    open(name) {
      const request = { error: null };
      if (name === 'jshotz-evidence') {
        queueMicrotask(() => request.onerror?.());
        return request;
      }
      queueMicrotask(() => {
        const database = {
          objectStoreNames: {
            contains(name) {
              return stores.has(name);
            }
          },
          createObjectStore(name) {
            if (!stores.has(name)) stores.set(name, new Map());
          },
          transaction(name, mode = 'readonly') {
            const values = stores.get(name);
            const transaction = {
              error: null,
              objectStore() {
                return {
                  get(key) {
                    const read = { error: null };
                    queueMicrotask(() => {
                      read.result = values.get(key);
                      read.onsuccess?.();
                    });
                    return read;
                  },
                  put(value, key) {
                    values.set(key, value);
                  }
                };
              }
            };
            if (mode === 'readwrite') queueMicrotask(() => transaction.oncomplete?.());
            return transaction;
          },
          close() {}
        };
        request.result = database;
        if (!stores.has('folders')) request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    }
  };
}

function createResumeFolder({ withPreviousCapture = true } = {}) {
  const imageName = '001_2026-09-12_10-00-00-000_Previous_step.png';
  const manifest = JSON.stringify({
    sessionId: 'session_before_crash',
    screenshots: [{
      sequence: 1,
      title: 'Previous step',
      note: 'Restored note',
      url: 'https://example.test/previous',
      reason: 'click',
      mode: 'tab',
      capturedAt: '2026-09-12T10:00:00.000Z',
      actionAt: '2026-09-12T09:59:59.000Z',
      requestSequence: 9,
      filename: `flow-captures/session_before_crash/${imageName}`
    }]
  });
  const files = new Map();
  if (withPreviousCapture) {
    files.set(imageName, { contents: Uint8Array.from([112, 114, 111, 98, 101]), type: 'image/png' });
    files.set('flow-manifest.json', { contents: manifest, type: 'application/json' });
  }
  const written = new Map();
  let permission = 'granted';
  let reportedPermission = null;

  const bytesFor = async (contents) => {
    if (typeof contents === 'string') return new TextEncoder().encode(contents);
    if (contents instanceof Uint8Array) return contents;
    if (contents instanceof ArrayBuffer) return new Uint8Array(contents);
    return new Uint8Array(await contents.arrayBuffer());
  };
  const fileHandle = (name) => ({
    kind: 'file',
    name,
    async getFile() {
      const stored = files.get(name);
      if (!stored) throw new Error(`No file named ${name}`);
      const bytes = await bytesFor(stored.contents);
      return {
        name,
        type: stored.type,
        lastModified: Date.parse('2026-09-12T10:00:00.000Z'),
        async arrayBuffer() {
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        },
        async text() {
          return new TextDecoder().decode(bytes);
        }
      };
    },
    async createWritable() {
      if (permission !== 'granted') {
        const error = new Error('Permission denied');
        error.name = 'NotAllowedError';
        throw error;
      }
      return {
        async write(contents) {
          if (typeof Blob !== 'undefined' && contents instanceof Blob) {
            contents = new Uint8Array(await contents.arrayBuffer());
          }
          written.set(name, contents);
          files.set(name, { contents, type: files.get(name)?.type || 'application/octet-stream' });
        },
        async close() {},
        async abort() {}
      };
    }
  });
  return {
    written,
    addFile(name, contents, type = 'application/octet-stream') {
      files.set(name, { contents, type });
    },
    directoryHandle: {
      kind: 'directory',
      name: 'session_before_crash',
      async queryPermission() {
        return reportedPermission ?? permission;
      },
      async requestPermission() {
        permission = 'granted';
        reportedPermission = null;
        return permission;
      },
      async *values() {
        for (const name of files.keys()) yield fileHandle(name);
      },
      async getFileHandle(name, options = {}) {
        if (!files.has(name) && !options.create) throw new Error(`No file named ${name}`);
        if (!files.has(name)) files.set(name, { contents: new Uint8Array(), type: 'application/octet-stream' });
        return fileHandle(name);
      },
      async removeEntry(name) {
        files.delete(name);
        written.delete(name);
      }
    },
    setPermission(value) {
      permission = value;
    },
    setReportedPermission(value) {
      reportedPermission = value;
    }
  };
}

test('requests folder write permission immediately from a user gesture', async () => {
  let queryCalls = 0;
  let requestCalls = 0;
  const directoryHandle = {
    async queryPermission() {
      queryCalls += 1;
      return 'prompt';
    },
    requestPermission(options) {
      requestCalls += 1;
      assert.deepEqual(options, { mode: 'readwrite' });
      return Promise.resolve('granted');
    }
  };

  assert.equal(await requestReadWritePermissionFromUserGesture(directoryHandle), true);
  assert.equal(requestCalls, 1);
  assert.equal(queryCalls, 0);
});

function createChrome() {
  const sessionId = 'session_before_crash';
  const liveTab = {
    id: 7,
    windowId: 11,
    active: true,
    title: 'Recovered page',
    url: 'https://example.test/recovered'
  };
  const storage = createStorage({
    flowRecorderState: {
      recording: true,
      tabId: 99,
      windowId: 100,
      sessionId,
      sequence: 40,
      captures: Array.from({ length: 40 }, (_, index) => ({ sequence: index + 1 })),
      settings: {
        captureMode: 'tab',
        captureOnClick: true,
        captureOnScroll: true,
        captureApi: false,
        stampTimestamp: false,
        fullPage: false,
        savePng: false,
        savePdf: false
      }
    },
    flowRecorderSessionControl: { sessionId, paused: false, captureGeneration: 4 },
    flowRecorderSessionTracking: { sessionId, tabIds: [99], windowIds: [100] }
  });
  // The port that is already connected when the worker loads stands for a DevTools that stayed open
  // while the worker restarted; connectDevTools() simulates a newly opened DevTools.
  const createDevToolsPort = (resumed = false) => ({
    name: `jshotz-devtools:${liveTab.id}${resumed ? ':resumed' : ''}`,
    onDisconnect: createEvent()
  });
  let devToolsPort = createDevToolsPort(true);
  const runtimeOnConnect = createEvent();
  const addRuntimeConnectListener = runtimeOnConnect.addListener.bind(runtimeOnConnect);
  runtimeOnConnect.addListener = (listener) => {
    addRuntimeConnectListener(listener);
    queueMicrotask(() => listener(devToolsPort));
  };
  const injectedFiles = [];
  const downloadRequests = [];
  const offscreenMessages = [];
  const screenMessages = [];
  const exportRequests = [];
  const outputBuildRequests = [];
  let outputBuildFailure = null;
  let windowsIncognito = false;
  const outputReleaseRequests = [];
  const outputDialogRequests = [];
  const screenWindowRequests = [];
  const revealedDownloads = [];
  const folderViewerRequests = [];
  const revealRecordingStates = [];
  const downloadUiEvents = [];
  const downloadLifecycleEvents = [];
  const downloadActivity = [];
  const tabMessages = [];
  const windowUpdates = [];
  let strayHelperWindows = [];
  const removedWindowIds = [];
  const removedDownloads = [];
  const erasedDownloads = [];
  const badgeTexts = [];
  const existingDownloadFilenames = new Set();
  const downloadSearchQueries = [];
  let activeScreenShareId = 'screen-fixture-0';
  let screenShareSequence = 0;
  let screenPingOverride = null;
  let captureError = null;
  let tabMessageResponder = null;
  let screenFrameError = null;
  let downloadShowError = null;
  let offscreenProcessFailure = null;
  let offscreenProcessGate = null;
  let releaseOffscreenProcess = null;
  let captureCount = 0;
  let nextExportWindowId = 1000;
  let completeOutputDuringWindowCreate = false;
  let sendUnrelatedOutputBeforeCompletion = false;
  let outputCompletionDelayMs = 0;
  const captureTimeline = [];
  let renderSettlePending = false;
  let resolveRenderSettle = null;
  let markRenderSettleStarted = null;
  let renderSettleStarted = new Promise((resolve) => {
    markRenderSettleStarted = resolve;
  });
  let executeScriptHandler = null;
  let offscreenOcr = null;

  const screenDiagnostics = (reason = 'healthy') => ({
    reason,
    at: new Date().toISOString(),
    shareId: activeScreenShareId,
    displaySurface: 'monitor',
    video: { width: 1920, height: 1080, sharedWidth: 1920, sharedHeight: 1080, stableDimensions: true },
    track: { readyState: 'live', enabled: true, muted: false },
    sample: { usable: true, detailRatio: 0.1, dominantColorRatio: 0.2, changedPixelRatio: 0.01 },
    monitor: { captureActive: true, missedSampleCount: 0, unhealthySampleCount: 0 },
    buffer: { frames: 0, bytes: 0 }
  });

  const normalizeScreenState = (patch) => {
    const state = patch.flowRecorderState;
    if (!state?.streamActive || state.settings?.captureMode !== 'screen') return patch;
    if (state.screenShareStatus === 'recovery-required') return patch;
    return {
      ...patch,
      flowRecorderState: {
        ...state,
        screenShareStatus: 'healthy',
        screenShareId: state.screenShareId || activeScreenShareId
      }
    };
  };

  const chrome = {
    storage: { local: storage },
    action: {
      async setBadgeBackgroundColor() {},
      async setBadgeText({ text }) {
        badgeTexts.push(text);
      }
    },
    downloads: {
      async search(query = {}) {
        downloadSearchQueries.push(query);
        if (Number.isSafeInteger(query.id)) return [];
        return [...existingDownloadFilenames].map((filename, index) => ({
          id: 9000 + index,
          filename: `C:\\Users\\tester\\Downloads\\${filename.replace(/\//g, '\\')}`,
          state: 'complete'
        }));
      },
      async download(options) {
        downloadActivity.push({ type: 'download', filename: options.filename });
        downloadRequests.push(options);
        const downloadId = downloadRequests.length;
        setTimeout(() => {
          for (const listener of chrome.downloads.onChanged.listeners) {
            listener({ id: downloadId, bytesReceived: { current: 1 } });
          }
          downloadLifecycleEvents.push(`complete:${downloadId}`);
          for (const listener of chrome.downloads.onChanged.listeners) {
            listener({ id: downloadId, state: { current: 'complete' } });
          }
        }, 0);
        return downloadId;
      },
      async setUiOptions({ enabled }) {
        downloadActivity.push({ type: 'ui', enabled });
        downloadUiEvents.push(`ui:${enabled}`);
        downloadLifecycleEvents.push(`ui:${enabled}`);
      },
      async removeFile(downloadId) {
        removedDownloads.push(downloadId);
      },
      async erase(query) {
        erasedDownloads.push(query);
      },
      async show(downloadId) {
        if (downloadShowError) throw downloadShowError;
        revealedDownloads.push(downloadId);
        revealRecordingStates.push(storage.snapshot().flowRecorderState?.recording);
        downloadUiEvents.push(`show:${downloadId}`);
        downloadLifecycleEvents.push(`show:${downloadId}`);
      },
      async showDefaultFolder() {
        revealedDownloads.push('default-folder');
        revealRecordingStates.push(storage.snapshot().flowRecorderState?.recording);
        downloadUiEvents.push('show:default-folder');
        downloadLifecycleEvents.push('show:default-folder');
      },
      onChanged: createEvent()
    },
    offscreen: {
      async hasDocument() {
        return true;
      },
      async createDocument() {},
      async closeDocument() {}
    },
    runtime: {
      onMessage: createEvent(),
      onConnect: runtimeOnConnect,
      onStartup: createEvent(),
      onInstalled: createEvent(),
      getURL(path) {
        return `chrome-extension://jshotz-test/${path}`;
      },
      async sendMessage(message) {
        if (message.target === 'screen') {
          screenMessages.push(message);
          if (message.type === 'SCREEN_BUFFER_CAPTURE') return { frameId: `frame-${screenMessages.length}` };
          if (message.type === 'SCREEN_BUFFER_CAPTURE_DELAYED') {
            return { frameId: `delayed-frame-${screenMessages.length}` };
          }
          if (message.type === 'SCREEN_CAPTURE') {
            if (screenFrameError) {
              return { error: screenFrameError, diagnostics: screenDiagnostics('capture-frame-unavailable') };
            }
            return { dataUrl: `data:image/png;base64,${Buffer.from(`live-${screenMessages.length}`).toString('base64')}` };
          }
          if (message.type === 'SCREEN_PING') {
            if (screenPingOverride) return screenPingOverride;
            const state = storage.snapshot().flowRecorderState;
            return {
              ok: Boolean(state?.streamActive),
              trackLive: Boolean(state?.streamActive),
              healthy: state?.screenShareStatus === 'healthy',
              shareId: state?.screenShareId || activeScreenShareId,
              diagnostics: screenDiagnostics(state?.screenShareStatus === 'healthy' ? 'healthy' : 'screen-not-healthy')
            };
          }
          if (message.type === 'SCREEN_TAKE_BUFFERED') {
            if (screenFrameError) {
              return { error: screenFrameError, diagnostics: screenDiagnostics('buffered-frame-unavailable') };
            }
            return { dataUrl: `data:image/png;base64,${Buffer.from(message.frameId).toString('base64')}` };
          }
          if (message.type === 'SCREEN_SUPPRESS_MONITOR') return { ok: true };
          if (message.type === 'SCREEN_SET_ACTIVE') return { ok: true, active: Boolean(message.active) };
          if (message.type === 'SCREEN_FRAME_PROCESSED') return { ok: true };
          if (message.type === 'SCREEN_DISCARD_BUFFERED') return { ok: true, discarded: true };
          if (message.type === 'SCREEN_STOP') {
            downloadLifecycleEvents.push('screen-stop');
            return { ok: true };
          }
          throw new Error(`Unexpected screen message: ${message.type}`);
        }
        if (message.target !== 'offscreen') throw new Error(`Unexpected runtime message: ${message.type}`);
        if (message.type === 'OFFSCREEN_PING') return { ok: true };
        if (message.type === 'OFFSCREEN_SCORE_CAPTURE') return { paintedRatio: 0.5 };
        if (message.type === 'OFFSCREEN_OCR') return offscreenOcr ? offscreenOcr(message) : { ok: true, lines: [] };
        if (message.type === 'OFFSCREEN_PROCESS') {
          offscreenMessages.push(message);
          if (offscreenProcessGate) await offscreenProcessGate;
          const processingFailure = offscreenProcessFailure?.(message);
          if (processingFailure) {
            return { error: processingFailure.message || String(processingFailure) };
          }
          return {
            pngDataUrl: message.wantPng ? message.dataUrl : null,
            cleanPngDataUrl: message.wantCleanPng ? message.dataUrl : null,
            jpeg: message.wantJpeg ? { base64: 'cHJvYmU=', width: 1, height: 1 } : null
          };
        }
        if (message.type === 'OUTPUT_BUILD_URL') {
          outputBuildRequests.push(message);
          if (outputBuildFailure) return { ok: false, error: outputBuildFailure };
          return { ok: true, url: `blob:chrome-extension://jshotz-test/output-${outputBuildRequests.length}`, bytes: 10, pageCount: 1 };
        }
        if (message.type === 'OUTPUT_RELEASE_URL') {
          outputReleaseRequests.push(message.url);
          return { ok: true };
        }
        throw new Error(`Unexpected offscreen message: ${message.type}`);
      }
    },
    tabs: {
      onUpdated: createEvent(),
      onActivated: createEvent(),
      onRemoved: createEvent(),
      onCreated: createEvent(),
      onAttached: createEvent(),
      async get(tabId) {
        if (tabId !== liveTab.id) throw new Error(`No tab with id: ${tabId}`);
        return { ...liveTab };
      },
      async query() {
        return [{ ...liveTab }];
      },
      async create(options) {
        const tab = { id: nextExportWindowId++, active: false };
        if (options.url === chrome.runtime.getURL('folder-viewer.html')) {
          folderViewerRequests.push(options);
          return tab;
        }
        exportRequests.push(options);
        const requestId = new URL(options.url, 'https://extension.test').searchParams.get('requestId');
        const complete = () => {
          for (const listener of chrome.runtime.onMessage.listeners) {
            listener({
              type: 'OUTPUT_DONE',
              requestId,
              downloadId: 5000 + exportRequests.length
            }, {}, () => {});
          }
        };
        const completeUnrelated = () => {
          for (const listener of chrome.runtime.onMessage.listeners) {
            listener({
              type: 'OUTPUT_DONE',
              requestId: 'unrelated-output-request',
              error: 'An unrelated output task failed.'
            }, {}, () => {});
          }
        };
        const sendCompletion = () => {
          if (sendUnrelatedOutputBeforeCompletion) completeUnrelated();
          complete();
        };
        if (completeOutputDuringWindowCreate) sendCompletion();
        else setTimeout(sendCompletion, outputCompletionDelayMs);
        return tab;
      },
      async remove(tabId) {
        await Promise.all(chrome.tabs.onRemoved.listeners.map((listener) => listener(tabId)));
      },
      async update(tabId, changes) {
        assert.equal(tabId, liveTab.id);
        Object.assign(liveTab, changes);
        return { ...liveTab };
      },
      async sendMessage(tabId, message) {
        tabMessages.push({ tabId, message });
        return tabMessageResponder?.(tabId, message) ?? {};
      },
      async captureVisibleTab(windowId) {
        assert.equal(windowId, liveTab.windowId);
        if (captureError) throw captureError;
        captureTimeline.push('capture-visible-tab');
        captureCount += 1;
        return 'data:image/png;base64,cHJvYmU=';
      }
    },
    windows: {
      onRemoved: createEvent(),
      async get(windowId) {
        return { id: windowId, incognito: windowsIncognito };
      },
      async getAll() {
        return strayHelperWindows.map((id) => ({
          id,
          tabs: [{ url: `chrome-extension://jshotz-test/capture-window.html` }]
        }));
      },
      async update(windowId, changes) {
        windowUpdates.push({ windowId, changes });
        return { id: windowId, ...changes };
      },
      async create(options) {
        const win = { id: nextExportWindowId++ };
        if (options.url === 'capture-window.html') {
          screenWindowRequests.push({ ...options, id: win.id });
          activeScreenShareId = `screen-fixture-${++screenShareSequence}`;
          setTimeout(() => {
            for (const listener of chrome.runtime.onMessage.listeners) {
              listener(
                {
                  type: 'SCREEN_READY',
                  source: 'screen-window',
                  healthy: true,
                  shareId: activeScreenShareId,
                  displaySurface: 'monitor',
                  diagnostics: screenDiagnostics()
                },
                {},
                () => {}
              );
            }
          }, 0);
          return win;
        }
        if (String(options.url).startsWith('output-dialog.html?')) {
          outputDialogRequests.push(options);
          return win;
        }
        throw new Error(`Unexpected window: ${options.url}`);
      },
      async remove(windowId) {
        removedWindowIds.push(windowId);
        await Promise.all(chrome.windows.onRemoved.listeners.map((listener) => listener(windowId)));
      }
    },
    webNavigation: {
      onCommitted: createEvent(),
      onCompleted: createEvent(),
      onHistoryStateUpdated: createEvent(),
      onReferenceFragmentUpdated: createEvent(),
      onErrorOccurred: createEvent()
    },
    webRequest: {
      onCompleted: createEvent(),
      onErrorOccurred: createEvent(),
      onBeforeSendHeaders: createEvent(),
      onHeadersReceived: createEvent()
    },
    commands: { onCommand: createEvent() },
    scripting: {
      async executeScript(details) {
        if (details.files) injectedFiles.push(details.files[0]);
        const handled = await executeScriptHandler?.(details);
        if (handled !== undefined) return handled;
        if (details.args?.[0]?.reason) {
          captureTimeline.push('render-settle-start');
          markRenderSettleStarted?.();
          if (renderSettlePending) {
            return new Promise((resolve) => {
              resolveRenderSettle = () => {
                captureTimeline.push('render-settle-complete');
                resolve([{ result: { settled: true, waitedMs: details.args[0].minWaitMs } }]);
              };
            });
          }
          captureTimeline.push('render-settle-complete');
          return [{ result: { settled: true, waitedMs: details.args[0].minWaitMs } }];
        }
        return [{ result: '' }];
      }
    }
  };

  return {
    chrome,
    captureTimeline: () => [...captureTimeline],
    captureCount: () => captureCount,
    downloadLifecycleEvents,
    downloadActivity,
    downloadRequests,
    downloadSearchQueries,
    downloadUiEvents,
    erasedDownloads,
    exportRequests,
    outputBuildRequests,
    failOutputBuild(error) {
      outputBuildFailure = error;
    },
    setIncognito(value) {
      windowsIncognito = value;
    },
    outputReleaseRequests,
    screenWindowRequests,
    injectedFiles,
    liveTab,
    offscreenMessages,
    outputDialogRequests,
    folderViewerRequests,
    screenMessages,
    storage,
    revealRecordingStates,
    revealedDownloads,
    removedDownloads,
    sessionId,
    tabMessages,
    windowUpdates,
    badgeTexts,
    connectDevTools() {
      devToolsPort = createDevToolsPort();
      for (const listener of runtimeOnConnect.listeners) listener(devToolsPort);
    },
    dropDevToolsPort() {
      for (const listener of devToolsPort.onDisconnect.listeners) listener();
    },
    disconnectDevTools() {
      for (const listener of devToolsPort.onDisconnect.listeners) listener();
      for (const listener of chrome.runtime.onMessage.listeners) {
        listener(
          { type: 'DEVTOOLS_CLOSED', tabId: liveTab.id, source: 'devtools-page' },
          {},
          () => {}
        );
      }
    },
    heartbeatDevTools() {
      for (const listener of chrome.runtime.onMessage.listeners) {
        listener(
          { type: 'DEVTOOLS_HEARTBEAT', tabId: liveTab.id, source: 'devtools-page' },
          {},
          () => {}
        );
      }
    },
    setTabMessageResponder(responder) {
      tabMessageResponder = responder;
    },
    setCaptureError(error) {
      captureError = error;
    },
    setScreenFrameError(error) {
      screenFrameError = error;
    },
    setScreenPingResponse(response) {
      screenPingOverride = response;
    },
    setHelperWindows(ids) {
      strayHelperWindows = ids;
    },
    removedWindowIds,
    setRenderSettlePending(value) {
      renderSettlePending = value;
      if (value) {
        renderSettleStarted = new Promise((resolve) => {
          markRenderSettleStarted = resolve;
        });
      }
    },
    async waitForRenderSettle() {
      await renderSettleStarted;
    },
    resolveRenderSettle() {
      resolveRenderSettle?.();
    },
    setDownloadShowError(error) {
      downloadShowError = error;
    },
    setCompleteOutputDuringWindowCreate(value) {
      completeOutputDuringWindowCreate = value;
    },
    setUnrelatedOutputBeforeCompletion(value) {
      sendUnrelatedOutputBeforeCompletion = value;
    },
    setOutputCompletionDelayMs(value) {
      outputCompletionDelayMs = value;
    },
    addExistingDownload(filename) {
      existingDownloadFilenames.add(filename);
    },
    setOffscreenProcessFailure(failure) {
      offscreenProcessFailure = failure;
    },
    blockOffscreenProcessing() {
      offscreenProcessGate = new Promise((resolve) => {
        releaseOffscreenProcess = resolve;
      });
    },
    releaseOffscreenProcessing() {
      releaseOffscreenProcess?.();
      offscreenProcessGate = null;
      releaseOffscreenProcess = null;
    },
    setExecuteScriptHandler(handler) {
      executeScriptHandler = handler;
    },
    setOffscreenOcr(handler) {
      offscreenOcr = handler;
    },
    setStorage(patch) {
      return storage.set(normalizeScreenState(patch));
    },
    storageSnapshot: () => storage.snapshot()
  };
}

function sendMessage(listener, message, sender = {}) {
  return new Promise((resolveMessage, reject) => {
    const timeout = setTimeout(() => reject(new Error(`No response for ${message.type}`)), 10000);
    const keepChannelOpen = listener(message, sender, (response) => {
      clearTimeout(timeout);
      resolveMessage(response);
    });
    if (keepChannelOpen !== true) {
      clearTimeout(timeout);
      reject(new Error(`Message channel closed for ${message.type}`));
    }
  });
}

function mobileTestScreen(value, changedCells = 0, size = 4000) {
  const screen = new Uint8Array(size).fill(value);
  for (let index = 0; index < changedCells; index += 1) screen[index] = value + 100;
  return screen;
}

test('mobile API rows skip Perfecto console polling and exact repeats', () => {
  for (const url of [
    'https://acme.app.perfectomobile.com/services/usageInfo/usageCache/accountInfo',
    'https://acme.app.perfectomobile.com/devices-webapp/rest/v1/clients/active',
    'https://acme.app.perfectomobile.com/devices-webapp/rest/v2/devices/tasks?id=1',
    'https://auth.perfectomobile.com/auth/realms/acme/protocol/openid-connect/token'
  ]) assert.equal(isMobileApiNoise(url), true, url);
  assert.equal(isMobileApiNoise('https://api.bank.test/v1/login'), false);
  const rows = [{ name: 'POST /login\n[200]', payload: '{}', response: 'ok' }];
  assert.equal(isDuplicateApiRow(rows, { ...rows[0] }), true);
  assert.equal(isDuplicateApiRow(rows, { ...rows[0], response: 'locked' }), false);
});

test('mobile headings show the value entered in each field, including passwords', () => {
  const lines = [
    { text: 'Login ID', confidence: 90, x0: 20, y0: 100, x1: 120, y1: 120 },
    { text: 'Ab12cd34', confidence: 90, x0: 20, y0: 130, x1: 120, y1: 150 },
    { text: 'q w e r t y u i o p', confidence: 80, x0: 0, y0: 600, x1: 400, y1: 630 }
  ];
  assert.deepEqual(mobileTapTarget(lines, { x: 60, y: 140 }, { maxDistance: 60 }), { keyboard: false, label: 'Login ID' });
  assert.equal(mobileTapTarget(lines, { x: 200, y: 615 }).keyboard, true);
  const keys = (text) => text.split('').map((character) => ({ kind: 'text', text: character }));
  assert.deepEqual(mobileActionHeading([{ kind: 'tap', label: 'Login ID' }, ...keys('RPS25')]),
    { heading: 'Login ID entered: "RPS25"', fieldLabel: 'Login ID' });
  const corrected = [...keys('jonh'), { kind: 'key', key: 'Backspace' }, { kind: 'key', key: 'Backspace' }, ...keys('hn')];
  assert.equal(mobileActionHeading(corrected, { fieldLabel: 'Login ID' }).heading, 'Login ID entered: "john"');
  assert.equal(mobileActionHeading([{ kind: 'tap', label: 'Enter your PIN' }, ...keys('1234')]).heading, 'Password entered: "1234"');
  assert.equal(mobileActionHeading([{ kind: 'tap', label: 'Login ID' }, ...keys('ab'), { kind: 'tap', label: 'Password' }, ...keys('Secret1!'),
    { kind: 'tap', label: 'Sign in' }]).heading, 'Login ID entered: "ab"; Password entered: "Secret1!"; Sign in button clicked');
  // Typing on the phone's own keyboard: the value read from the field on screen is shown.
  const onScreen = [{ kind: 'tap', label: 'Login ID' }, { kind: 'text', text: null, screenValue: 'RPS251744904' }, { kind: 'text', text: null }];
  assert.equal(mobileActionHeading(onScreen).heading, 'Login ID entered: "RPS251744904"');
  assert.equal(mobileActionHeading([{ kind: 'text', text: null, screenValue: '??????' }], { fieldLabel: 'Memorable word' }).heading,
    'Memorable word entered (hidden on the device)');
  assert.equal(mobileActionHeading([{ kind: 'text', text: null }], { fieldLabel: 'Login ID' }).heading, 'Login ID entered');
  assert.equal(mobileFieldValue([
    { text: 'Username', confidence: 96, x0: 72, y0: 215, x1: 106, y1: 222 },
    { text: 'RPS251744904', confidence: 91, x0: 72, y0: 237, x1: 155, y1: 246 },
    { text: 'q w e r t y u i o p', confidence: 80, x0: 0, y0: 600, x1: 400, y1: 630 }
  ], { x: 120, y: 240 }, { label: 'Username', maxDistance: 60 }), 'RPS251744904');
  assert.equal(mobileActionHeading([{ kind: 'tap', label: 'Sign In' }]).heading, 'Sign In button clicked');
  assert.equal(mobileActionHeading([{ kind: 'tap', label: 'Retirement' }]).heading, '"Retirement" tapped');
  assert.equal(mobileActionHeading([{ kind: 'control', label: 'Home' }]).heading, 'Perfecto Home button clicked');
  assert.equal(mobileActionHeading([]).heading, 'Screen changed');
  assert.equal(mobileActionHeading([], { toast: 'Invalid password' }).heading, 'Toast message shown: "Invalid password"');
});

test('phones, tablets and desktop VMs are compared at the same detail per displayed pixel', () => {
  assert.deepEqual(mobileSignatureSize(400, 800), { width: 121, height: 242 });
  assert.deepEqual(mobileSignatureSize(300, 620), { width: 120, height: 248 });
  const tablet = mobileSignatureSize(1000, 700);
  assert.equal(tablet.width, 303);
  assert.equal(tablet.height, 212);
  assert.deepEqual(mobileSignatureSize(1600, 900), { width: 485, height: 273 });
  assert.equal(mobileSignatureSize(1920, 1080).width, 582, 'a full HD VM keeps phone-level detail');
  assert.equal(mobileSignatureSize(2600, 1400).width, 600, 'very large pictures are capped');
  assert.equal(mobileSignatureSize(700, 1000).height, 303, 'a portrait tablet keeps its shape');

  // A 10x10 cell change (about one word on screen) is seen on a large tablet and a desktop VM as well as on a phone.
  for (const { width, height } of [tablet, mobileSignatureSize(1920, 1080)]) {
    const blank = mobileSignature(new Uint8ClampedArray(width * height * 4), width, height, { landscape: true });
    const word = Uint8Array.from(blank);
    for (let y = 50; y < 60; y += 1) for (let x = 100; x < 110; x += 1) word[y * width + x] = 200;
    assert.equal(mobileScreenChanged(blank, word), true, `${width}x${height}`);
  }
});

test('a desktop VM taskbar clock never counts as a screen change, but the same corner does on a phone', () => {
  const draw = (width, height, clock) => {
    const rgba = new Uint8ClampedArray(width * height * 4);
    if (clock) {
      for (let y = height - 8; y < height - 1; y += 1) {
        for (let x = width - 30; x < width - 4; x += 1) rgba.fill(255, (y * width + x) * 4, (y * width + x) * 4 + 3);
      }
    }
    return rgba;
  };
  const vm = mobileSignatureSize(1600, 900);
  const sign = (clock, landscape, size) => mobileSignature(draw(size.width, size.height, clock), size.width, size.height, { landscape });
  assert.equal(mobileScreenChanged(sign(false, true, vm), sign(true, true, vm)), false);
  const phone = mobileSignatureSize(400, 800);
  assert.equal(mobileScreenChanged(sign(false, false, phone), sign(true, false, phone)), true);
});

test('a small centred change in the lower screen is recognised as a toast', () => {
  const width = 20;
  const before = new Uint8Array(width * 40);
  const toast = Uint8Array.from(before);
  for (let y = 30; y < 34; y += 1) for (let x = 5; x < 15; x += 1) toast[y * width + x] = 200;
  assert.equal(isMobileToastBox(mobileChangedBox(before, toast, width)), true);
  const page = Uint8Array.from(before).fill(200, 0, width * 30);
  assert.equal(isMobileToastBox(mobileChangedBox(before, page, width)), false);
});

test('mobile comparison ignores cursor-sized noise but keeps small real device changes', () => {
  const screen = mobileTestScreen(40);
  assert.equal(mobileScreenChanged(null, screen), true);
  assert.equal(mobileScreenChanged(screen, mobileTestScreen(40, 10)), false);
  assert.equal(mobileScreenChanged(screen, mobileTestScreen(45)), false, 'compression jitter is ignored');
  assert.equal(mobileScreenChanged(screen, mobileTestScreen(40, 20)), true);
  assert.equal(mobileScreenChanged(screen, new Uint8Array(10)), true);
});

test('mobile capture saves one shot per settled screen and never loops on an animation', () => {
  const home = mobileTestScreen(40);
  const settingsScreen = mobileTestScreen(200);
  let step = mobileCaptureStep(null, home, 0);
  assert.equal(step.capture, false, 'the first sample waits for the screen to settle');
  step = mobileCaptureStep(step.tracker, home, 800);
  assert.equal(step.capture, true);
  assert.equal(step.actionAt, 0);
  for (const at of [1600, 2400]) {
    step = mobileCaptureStep(step.tracker, mobileTestScreen(40, 10), at);
    assert.equal(step.capture, false, 'an unchanged screen is never captured again');
  }
  step = mobileCaptureStep(step.tracker, mobileTestScreen(120), 3200);
  assert.equal(step.capture, false, 'a transition in progress is not captured');
  step = mobileCaptureStep(step.tracker, settingsScreen, 4000);
  assert.equal(step.capture, false);
  step = mobileCaptureStep(step.tracker, settingsScreen, 4800);
  assert.equal(step.capture, true);
  assert.equal(step.actionAt, 3200);

  let captures = 0;
  for (let at = 5600; at < 30000; at += 800) {
    step = mobileCaptureStep(step.tracker, mobileTestScreen(at % 1600 ? 20 : 120), at);
    if (step.capture) captures += 1;
  }
  assert.equal(captures, 1, 'a screen that never settles is captured once, not in a loop');
  step = mobileCaptureStep(step.tracker, settingsScreen, 30400);
  step = mobileCaptureStep(step.tracker, settingsScreen, 31200);
  assert.equal(step.capture, true, 'capturing resumes once the device settles on a new screen');
});

test('Mobile startup bypasses legacy capture flags, needs no sharing window, and installs the API bridge', async () => {
  const originalChrome = globalThis.chrome;
  try {
    const fixture = createChrome();
    globalThis.chrome = fixture.chrome;
    await fixture.setStorage({
      flowRecorderState: {
        recording: false, sequence: 0, captures: [],
        settings: { captureMode: 'tab', fullPage: true, savePng: false, savePdf: false }
      }
    });
    fixture.chrome.windows.create = async () => { throw new Error('Mobile Mode must not open a window'); };
    await loadBackground();
    const listener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(listener, {
      type: 'SET_SETTINGS', settings: { captureMode: 'mobile' }, mobileConfirmed: true
    });
    const started = await sendMessage(listener, {
      type: 'START', settings: { captureMode: 'mobile', savePng: false, savePdf: false, fullPage: true }
    });
    assert.equal(started.recording, true);
    assert.equal(started.settings.captureMode, 'mobile');
    assert.equal(started.settings.captureApi, true);
    assert.equal(started.settings.mobileApiTable, true);
    assert.equal(fixture.captureCount(), 0);
    assert.deepEqual(fixture.injectedFiles, ['page-hook.js', 'content.js']);
    assert.ok(fixture.tabMessages.some(({ message }) => message.type === 'API_HOOK_CONFIG' && message.enabled));
    assert.ok(!fixture.tabMessages.some(({ message }) => message.type === 'DIAGNOSTIC_HOOK_CONFIG' && message.enabled));
    assert.deepEqual(started.captures, []);
    assert.equal(started.mobileCaptureError, null);
    const stopped = await sendMessage(listener, { type: 'STOP', keepFiles: false });
    assert.equal(stopped.recording, false);
    assert.equal(stopped.mobileModeLocked, false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('completed Mobile sessions unlock after both normal stop and stop failure', async () => {
  const originalChrome = globalThis.chrome;
  try {
    for (const outcome of ['normal', 'failure']) {
      const fixture = createChrome();
      globalThis.chrome = fixture.chrome;
      const sessionId = 'mobile-stop-reset';
      await fixture.setStorage({
        flowRecorderState: {
          recording: true, sessionId, tabId: 7, windowId: 11,
          mobileModeLocked: true, sequence: 1,
          captures: [{ sequence: 1, title: 'Mobile screen', mode: 'mobile' }],
          settings: {
            captureMode: 'mobile', mobileApiTable: true, captureApi: true,
            devToolsCaptureRequested: true, fullPage: false, savePng: false, savePdf: false
          }
        },
        flowRecorderSessionControl: { sessionId, paused: false, captureGeneration: 0 },
        flowRecorderSessionTracking: { sessionId, tabIds: [7], windowIds: [11] }
      });
      if (outcome === 'failure') {
        fixture.chrome.downloads.download = async () => { throw new Error('Final manifest write denied'); };
      }
      await loadBackground();
      const listener = fixture.chrome.runtime.onMessage.listeners[0];
      const stopped = await sendMessage(listener, { type: 'STOP', keepFiles: true, createPdf: false });
      assert.equal(stopped.recording, false);
      assert.equal(stopped.mobileModeLocked, false);
      assert.equal(stopped.settings.captureMode, 'tab');
      assert.equal(stopped.settings.devToolsCaptureRequested, false);
      assert.equal(stopped.settings.mobileApiTable, false);
      assert.equal(stopped.settings.captureApi, false);
      assert.equal(stopped.settings.fullPage, true);
      assert.equal(stopped.settings.savePng, true);
      assert.equal(stopped.settings.savePdf, true);
      assert.equal(stopped.captures.length, 1);
      assert.equal(stopped.completedEvidence.captureMode, 'mobile');
      if (outcome === 'failure') assert.match(stopped.lastError, /Final manifest write denied/);
      const chosen = await sendMessage(listener, { type: 'SET_SETTINGS', settings: { captureMode: 'api' } });
      assert.equal(chosen.settings.captureMode, 'api');
    }
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('an idle Mobile selection stays changeable until recording starts', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  try {
    await fixture.setStorage({ flowRecorderState: { recording: false, settings: { captureMode: 'tab' } } });
    await loadBackground();
    const listener = fixture.chrome.runtime.onMessage.listeners[0];
    const selected = await sendMessage(listener, {
      type: 'SET_SETTINGS', settings: { captureMode: 'mobile' }, mobileConfirmed: true
    });
    assert.equal(selected.settings.captureMode, 'mobile');
    assert.equal(selected.mobileModeLocked, true);
    const reselected = await sendMessage(listener, { type: 'GET_STATE' });
    assert.equal(reselected.settings.captureMode, 'mobile');
    const switched = await sendMessage(listener, { type: 'SET_SETTINGS', settings: { captureMode: 'api' } });
    assert.equal(switched.settings.captureMode, 'api');
    assert.equal(switched.mobileModeLocked, false);
    assert.equal(switched.settings.captureApi, true);
    const unconfirmed = await sendMessage(listener, { type: 'SET_SETTINGS', settings: { captureMode: 'mobile' } });
    assert.match(unconfirmed.error, /Confirm the Mobile Mode warning/);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('Mobile Mode requires confirmation, locks mode and flags, captures settled device screens from the tab, and prefixes all document exports', async () => {
  const originalChrome = globalThis.chrome;
  const originalCreateImageBitmap = globalThis.createImageBitmap;
  const originalOffscreenCanvas = globalThis.OffscreenCanvas;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  let deviceScreen = 'home';
  const screenShade = { home: 30, settings: 180, paused: 90 };
  fixture.chrome.tabs.captureVisibleTab = async (windowId) => {
    assert.equal(windowId, fixture.liveTab.windowId);
    return `data:image/png;base64,${Buffer.from(deviceScreen).toString('base64')}`;
  };
  globalThis.createImageBitmap = async (blob) => ({
    width: 400, height: 800, screen: Buffer.from(await blob.arrayBuffer()).toString()
  });
  globalThis.OffscreenCanvas = class {
    getContext() {
      let drawn = null;
      return {
        drawImage(bitmap) { drawn = bitmap.screen; },
        getImageData(x, y, width, height) {
          return { data: new Uint8ClampedArray(width * height * 4).fill(screenShade[drawn]) };
        }
      };
    }
  };
  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: true, sessionId: 'mobile-flow', tabId: 7, windowId: 11,
        sequence: 0, captures: [],
        settings: {
          captureMode: 'tab', captureOnClick: false, captureOnScroll: false, captureFieldEdits: false,
          savePng: false, savePdf: false, fullPage: true, cleanDocument: true
        }
      },
      flowRecorderSessionControl: { sessionId: 'mobile-flow', paused: false, captureGeneration: 0 },
      flowRecorderSessionTracking: { sessionId: 'mobile-flow', tabIds: [7], windowIds: [11] }
    });
    await loadBackground();
    let listener = fixture.chrome.runtime.onMessage.listeners[0];
    const unconfirmed = await sendMessage(listener, { type: 'SET_SETTINGS', settings: { captureMode: 'mobile' } });
    assert.match(unconfirmed.error, /Confirm/);
    const selected = await sendMessage(listener, {
      type: 'SET_SETTINGS', settings: { captureMode: 'mobile' }, mobileConfirmed: true
    });
    assert.equal(selected.settings.captureMode, 'mobile');
    assert.equal(selected.mobileModeLocked, true);
    const mobileApiEnabled = await sendMessage(listener, { type: 'SET_SETTINGS', settings: { mobileApiTable: true } });
    assert.equal(mobileApiEnabled.settings.mobileApiTable, true);
    assert.equal(mobileApiEnabled.settings.captureApi, true);
    await sendMessage(listener, {
      type: 'API_CAPTURE',
      detail: {
        method: 'GET',
        url: 'https://api.example.test/mobile',
        path: '/mobile',
        requestBody: '{"input":"mobile"}',
        responseBody: '{"ok":true}',
        statusCode: 200
      }
    }, { tab: { id: fixture.liveTab.id, windowId: fixture.liveTab.windowId } });
    for (const mode of ['tab', 'api', 'screen']) {
      const rejected = await sendMessage(listener, { type: 'SET_SETTINGS', settings: { captureMode: mode } });
      assert.match(rejected.error, /locked/);
    }
    const flags = await sendMessage(listener, { type: 'SET_SETTINGS', settings: { captureOnClick: true } });
    assert.match(flags.error, /Mobile API mode/);
    const manual = await sendMessage(listener, { type: 'CAPTURE_NOW' });
    assert.match(manual.error, /disabled/);
    // Clipboard screenshots are not blocked by Mobile Mode (this one only lacks its session id).
    const clipboard = await sendMessage(listener, { type: 'CAPTURE_CLIPBOARD', dataUrl: 'data:image/png;base64,cHJvYmU=' });
    assert.doesNotMatch(clipboard.error, /disabled/);
    const captures = () => fixture.storageSnapshot().flowRecorderState.captures;
    await waitForCondition(() => captures().length === 1, 'the first device screen is captured from the tab', 4000);
    let state = fixture.storageSnapshot().flowRecorderState;
    assert.equal(state.captures[0].mode, 'mobile');
    assert.equal(state.captures[0].apiCalls, 1);
    assert.equal(state.captures[0].role, undefined);
    assert.match(state.captures[0].filename, /\.png$/);
    assert.equal(state.settings.savePng, false, 'Mobile Mode must not overwrite existing feature flag choices');
    assert.equal(fixture.offscreenMessages.find((message) => message.type === 'OFFSCREEN_PROCESS').wantPng, true);
    await new Promise((resolveWait) => setTimeout(resolveWait, 2000));
    assert.equal(captures().length, 1, 'an unchanged device screen is not captured again');
    deviceScreen = 'settings';
    await waitForCondition(() => captures().length === 2, 'a new device screen is captured once it settles', 4000);
    await new Promise((resolveWait) => setTimeout(resolveWait, 2000));
    assert.equal(captures().length, 2);
    await sendMessage(listener, { type: 'SET_PAUSED', paused: true });
    deviceScreen = 'paused';
    await new Promise((resolveWait) => setTimeout(resolveWait, 2000));
    assert.equal(captures().length, 2, 'a paused recording does not capture device changes');
    await loadBackground();
    listener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    const reloadMode = await sendMessage(listener, { type: 'SET_SETTINGS', settings: { captureMode: 'api' } });
    assert.match(reloadMode.error, /locked/);
    state = await sendMessage(listener, { type: 'GET_STATE' });
    assert.equal(state.settings.captureMode, 'mobile');
    assert.equal(state.mobileCaptureError, null);
    const checkpoint = await sendMessage(listener, {
      type: 'SAVE_FLOW', outputFilename: 'custom', outputFormats: ['pdf', 'docx']
    });
    assert.deepEqual(checkpoint.savedOutputFilenames, ['MobileTest-custom.pdf', 'MobileTest-custom.docx']);
    const stopped = await sendMessage(listener, {
      type: 'STOP', keepFiles: true, outputFilename: 'MobileTest-final', outputFormats: ['pdf', 'docx']
    });
    assert.equal(stopped.recording, false);
    assert.equal(stopped.mobileModeLocked, false);
    assert.equal(stopped.settings.captureMode, 'tab');
    assert.equal(stopped.settings.mobileApiTable, false);
    assert.deepEqual(stopped.savedOutputFilenames, ['MobileTest-final.pdf', 'MobileTest-final.docx']);
    const generated = await sendMessage(listener, {
      type: 'GENERATE_EVIDENCE', outputFilename: 'later', outputFormats: ['pdf']
    });
    assert.deepEqual(generated.savedOutputFilenames, ['MobileTest-later.pdf']);
    const unlocked = await sendMessage(listener, { type: 'SET_SETTINGS', settings: { captureMode: 'api' } });
    assert.equal(unlocked.settings.captureMode, 'api');
    // Let watchers from the reloaded worker see the stopped recording and exit.
    await new Promise((resolveWait) => setTimeout(resolveWait, 1200));
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.createImageBitmap = originalCreateImageBitmap;
    globalThis.OffscreenCanvas = originalOffscreenCanvas;
  }
});

test('Mobile Mode names device actions with the values entered, including passwords, and never saves Perfecto\'s hidden-page placeholder', async () => {
  const originalChrome = globalThis.chrome;
  const originalCreateImageBitmap = globalThis.createImageBitmap;
  const originalOffscreenCanvas = globalThis.OffscreenCanvas;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  let deviceScreen = 'login';
  let pageVisible = true;
  let pendingEvents = [];
  const screenShade = { login: 30, typed: 60, typed2: 90, placeholder: 220, home: 150 };
  fixture.chrome.tabs.captureVisibleTab = async () =>
    `data:image/png;base64,${Buffer.from(deviceScreen).toString('base64')}`;
  globalThis.createImageBitmap = async (blob) => ({
    width: 400, height: 800, screen: Buffer.from(await blob.arrayBuffer()).toString()
  });
  globalThis.OffscreenCanvas = class {
    getContext() {
      let drawn = null;
      return {
        drawImage(bitmap) { drawn = bitmap.screen; },
        getImageData(x, y, width, height) {
          return { data: new Uint8ClampedArray(width * height * 4).fill(screenShade[drawn]) };
        }
      };
    }
  };
  fixture.setExecuteScriptHandler((details) => {
    if (details.func?.name !== 'mobilePageProbe') return undefined;
    const events = pendingEvents;
    pendingEvents = [];
    return [{ result: {
      visible: pageVisible, viewportWidth: 400, viewportHeight: 800,
      region: { left: 0, top: 0, width: 400, height: 800 }, events
    } }];
  });
  fixture.setOffscreenOcr(() => ({
    ok: true,
    lines: [
      { text: 'Username', confidence: 90, x0: 40, y0: 200, x1: 180, y1: 230 },
      { text: 'Password', confidence: 90, x0: 40, y0: 300, x1: 180, y1: 330 },
      { text: 'Sign in', confidence: 90, x0: 150, y0: 500, x1: 250, y1: 530 }
    ]
  }));
  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: true, sessionId: 'mobile-actions', tabId: 7, windowId: 11, sequence: 0, captures: [],
        settings: { captureMode: 'tab', savePng: false, savePdf: false, fullPage: true, cleanDocument: true }
      },
      flowRecorderSessionControl: { sessionId: 'mobile-actions', paused: false, captureGeneration: 0 },
      flowRecorderSessionTracking: { sessionId: 'mobile-actions', tabIds: [7], windowIds: [11] }
    });
    await loadBackground();
    const listener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(listener, { type: 'SET_SETTINGS', settings: { captureMode: 'mobile' }, mobileConfirmed: true });
    const captures = () => fixture.storageSnapshot().flowRecorderState.captures;
    await waitForCondition(() => captures().length === 1, 'the first device screen is captured', 4000);
    assert.equal(captures()[0].reason, 'Mobile recording started');

    pageVisible = false;
    deviceScreen = 'placeholder';
    await new Promise((resolveWait) => setTimeout(resolveWait, 2000));
    assert.equal(captures().length, 1, 'the placeholder shown while Perfecto is hidden is never saved');
    assert.match(fixture.storageSnapshot().flowRecorderState.mobileCaptureError, /hidden/);
    pageVisible = true;
    await new Promise((resolveWait) => setTimeout(resolveWait, 4500));
    assert.equal(captures().length, 1, 'a placeholder still on screen after returning is not a device change');

    deviceScreen = 'login';
    await new Promise((resolveWait) => setTimeout(resolveWait, 2000));
    const typing = (text) => text.split('').map((character) => ({ type: 'key', key: 'char', text: character, t: Date.now() }));
    pendingEvents = [{ type: 'tap', x: 100, y: 215, t: Date.now() }, ...typing('RPS251744904')];
    deviceScreen = 'typed';
    await waitForCondition(() => captures().length === 2, 'typing into the username field is captured', 5000);
    assert.equal(captures()[1].reason, 'Username entered: "RPS251744904"');

    pendingEvents = [{ type: 'tap', x: 100, y: 315, t: Date.now() }, ...typing('secret-value-1')];
    deviceScreen = 'typed2';
    await waitForCondition(() => captures().length === 3, 'typing into the password field is captured', 5000);
    assert.equal(captures()[2].reason, 'Password entered: "secret-value-1"');

    pendingEvents = [{ type: 'tap', x: 200, y: 512, t: Date.now() }];
    deviceScreen = 'home';
    await waitForCondition(() => captures().length === 4, 'the sign in tap is captured', 5000);
    assert.equal(captures()[3].reason, 'Sign in button clicked');
    await sendMessage(listener, { type: 'STOP', keepFiles: false });
    await new Promise((resolveWait) => setTimeout(resolveWait, 1200));
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.createImageBitmap = originalCreateImageBitmap;
    globalThis.OffscreenCanvas = originalOffscreenCanvas;
  }
});

test('Mobile Mode stays on the Perfecto tab when the user opens or switches to other tabs', async () => {
  const originalChrome = globalThis.chrome;
  const originalCreateImageBitmap = globalThis.createImageBitmap;
  const originalOffscreenCanvas = globalThis.OffscreenCanvas;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  let deviceScreen = 'login';
  let perfectoActive = true;
  const screenShade = { login: 30, home: 150, other: 220 };
  const otherTab = { id: 8, windowId: fixture.liveTab.windowId, openerTabId: fixture.liveTab.id, active: true, url: 'https://contacts.example.test/' };
  const originalGet = fixture.chrome.tabs.get;
  fixture.chrome.tabs.get = async (id) => id === otherTab.id ? { ...otherTab } : { ...(await originalGet(id)), active: perfectoActive };
  fixture.chrome.tabs.captureVisibleTab = async () =>
    `data:image/png;base64,${Buffer.from(perfectoActive ? deviceScreen : 'other').toString('base64')}`;
  globalThis.createImageBitmap = async (blob) => ({
    width: 400, height: 800, screen: Buffer.from(await blob.arrayBuffer()).toString()
  });
  globalThis.OffscreenCanvas = class {
    getContext() {
      let drawn = null;
      return {
        drawImage(bitmap) { drawn = bitmap.screen; },
        getImageData(x, y, width, height) {
          return { data: new Uint8ClampedArray(width * height * 4).fill(screenShade[drawn]) };
        }
      };
    }
  };
  const apiFrom = (tab, path) => ({
    type: 'API_CAPTURE',
    detail: { outcome: 'success', url: `https://api.example.test${path}`, method: 'GET', status: 200, body: '{}' }
  });
  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: true, sessionId: 'mobile-pin', tabId: fixture.liveTab.id, windowId: fixture.liveTab.windowId, sequence: 0, captures: [],
        settings: { captureMode: 'tab', savePng: false, savePdf: false, fullPage: true, cleanDocument: true }
      },
      flowRecorderSessionControl: { sessionId: 'mobile-pin', paused: false, captureGeneration: 0 },
      // The other tab was already part of the session before Mobile Mode was chosen.
      flowRecorderSessionTracking: { sessionId: 'mobile-pin', tabIds: [fixture.liveTab.id, otherTab.id], windowIds: [fixture.liveTab.windowId] }
    });
    await loadBackground();
    const listener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(listener, { type: 'SET_SETTINGS', settings: { captureMode: 'mobile' }, mobileConfirmed: true });
    await sendMessage(listener, { type: 'SET_SETTINGS', settings: { mobileApiTable: true } });
    const captures = () => fixture.storageSnapshot().flowRecorderState.captures;
    await waitForCondition(() => captures().length === 1, 'the first device screen is captured', 4000);

    perfectoActive = false;
    await fixture.chrome.tabs.onCreated.listeners.at(-1)({ ...otherTab });
    await fixture.chrome.tabs.onActivated.listeners.at(-1)({ tabId: otherTab.id, windowId: otherTab.windowId });
    await sendMessage(listener, apiFrom(otherTab, '/other-page'), { tab: { ...otherTab }, url: otherTab.url });
    await new Promise((resolveWait) => setTimeout(resolveWait, 2000));
    let state = fixture.storageSnapshot().flowRecorderState;
    assert.equal(state.tabId, fixture.liveTab.id, 'the Perfecto tab stays the recorded tab');
    assert.equal(captures().length, 1, 'nothing is captured from the other tab');
    assert.match(state.mobileCaptureError, /Switch back to the Perfecto tab/);

    perfectoActive = true;
    await fixture.chrome.tabs.onActivated.listeners.at(-1)({ tabId: fixture.liveTab.id, windowId: fixture.liveTab.windowId });
    await sendMessage(listener, apiFrom(fixture.liveTab, '/login'), { tab: { id: fixture.liveTab.id, windowId: fixture.liveTab.windowId } });
    await new Promise((resolveWait) => setTimeout(resolveWait, 3500));
    deviceScreen = 'home';
    await waitForCondition(() => captures().length === 2, 'the next Perfecto screen is captured', 6000);
    state = fixture.storageSnapshot().flowRecorderState;
    assert.equal(state.tabId, fixture.liveTab.id);
    assert.equal(captures()[1].apiCalls, 1, 'only the Perfecto tab\'s API call is in the table');
    assert.equal(state.mobileCaptureError, null);
    await sendMessage(listener, { type: 'STOP', keepFiles: false });
    await new Promise((resolveWait) => setTimeout(resolveWait, 1200));
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.createImageBitmap = originalCreateImageBitmap;
    globalThis.OffscreenCanvas = originalOffscreenCanvas;
  }
});

test('recovers a recording after stale tab IDs, then pauses, continues, and captures', async () => {
  const originalChrome = globalThis.chrome;
  const originalConsoleError = console.error;
  const fixture = createChrome();
  const consoleErrors = [];
  globalThis.chrome = fixture.chrome;
  console.error = (...args) => consoleErrors.push(args.join(' '));

  try {
    await loadBackground();

    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const recovered = await sendMessage(messageListener, { type: 'GET_STATE' });

    assert.equal(recovered.tabId, fixture.liveTab.id);
    assert.deepEqual(recovered.trackedTabIds, [fixture.liveTab.id]);
    assert.equal(recovered.captureGeneration, 5);
    assert.equal(recovered.captures.length, 40);
    assert.deepEqual(fixture.injectedFiles, ['page-hook.js', 'content.js']);
    assert.deepEqual(fixture.tabMessages.at(-1), {
      tabId: fixture.liveTab.id,
      message: { type: 'API_HOOK_CONFIG', enabled: false }
    });

    const apiMode = await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { captureMode: 'api' } });
    assert.equal(apiMode.settings.captureApi, true);
    assert.deepEqual(fixture.tabMessages.at(-1), {
      tabId: fixture.liveTab.id,
      message: { type: 'API_HOOK_CONFIG', enabled: true }
    });

    const tabMode = await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { captureMode: 'tab' } });
    assert.equal(tabMode.settings.captureApi, false);
    assert.deepEqual(fixture.tabMessages.at(-1), {
      tabId: fixture.liveTab.id,
      message: { type: 'API_HOOK_CONFIG', enabled: false }
    });

    const paused = await sendMessage(messageListener, { type: 'SET_PAUSED', paused: true });
    assert.equal(paused.paused, true);
    assert.equal(paused.lastError, null);
    const continued = await sendMessage(messageListener, { type: 'SET_PAUSED', paused: false });
    assert.equal(continued.paused, false);
    assert.equal(continued.lastError, null);
    assert.equal(fixture.downloadRequests.length, 0);
    const debugLog = fixture.storageSnapshot().flowRecorderLog;
    assert.ok(debugLog.some((line) => line.includes('SESSION_PAUSED')));
    assert.ok(debugLog.some((line) => line.includes('SESSION_CONTINUED')));

    fixture.setCaptureError(new Error("The 'activeTab' permission is not in effect because this extension has not been invoked."));
    const skipped = await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    assert.equal(skipped.recording, true);
    assert.equal(skipped.sequence, 40);
    assert.match(skipped.lastError, /^Capture skipped: JShotz needs access to the current page\./);
    assert.equal(fixture.captureCount(), 0);
    assert.equal(fixture.downloadRequests.length, 0);
    assert.equal(consoleErrors.length, 0);
    assert.ok(fixture.storageSnapshot().flowRecorderLog.some((line) => line.includes('CAPTURE_SKIPPED manual')));

    fixture.setCaptureError(null);
    const captured = await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    assert.equal(captured.sequence, 41);
    assert.equal(captured.captures.length, 41);
    assert.equal(captured.lastError, null);
    assert.equal(fixture.captureCount(), 1);

    const clickResult = await sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: 'Continue' },
      { tab: fixture.liveTab }
    );
    assert.deepEqual(clickResult, { ok: true });
    const afterClick = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(afterClick.sequence, 42);
    assert.equal(afterClick.captures.length, 42);
    assert.equal(fixture.captureCount(), 2);

    const modal = {
      left: 120,
      top: 90,
      width: 760,
      height: 480,
      viewportWidth: 1280,
      viewportHeight: 720,
      compact: false
    };
    const modalScrollResult = await sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'modal-scrolled', label: 'Terms 50% down', modal },
      { tab: fixture.liveTab }
    );
    assert.deepEqual(modalScrollResult, { ok: true });
    assert.equal(fixture.captureCount(), 3);
    assert.deepEqual(fixture.offscreenMessages.at(-1).modal, modal);

    const stopped = await sendMessage(messageListener, { type: 'STOP', keepFiles: true });
    assert.equal(stopped.recording, false);
    assert.deepEqual(fixture.revealedDownloads, []);
    assert.equal(fixture.downloadRequests.length, 2);
    assert.equal(fixture.downloadRequests[0].filename.endsWith('/flow-manifest.json'), true);
    assert.equal(fixture.downloadRequests[1].filename.endsWith('/flow-actions.json'), true);
    assert.equal(fixture.downloadRequests.some((request) => request.filename.endsWith('/debug-log.txt')), false);
    const manifest = JSON.parse(Buffer.from(fixture.downloadRequests[0].url.split(',')[1], 'base64').toString('utf8'));
    const actions = JSON.parse(Buffer.from(fixture.downloadRequests[1].url.split(',')[1], 'base64').toString('utf8'));
    assert.ok(manifest.ledger && manifest.ledger.steps === manifest.screenshots.length, 'the manifest carries the step-ledger audit');
    assert.equal(actions.actions.length, manifest.screenshots.length);
    assert.ok(actions.actions.slice(-3).every((record) => record.role === 'common'));
    assert.equal(fixture.downloadRequests.some((request) => request.filename.endsWith('/debug-log.txt')), false);
    assert.ok(manifest.debugLog.some((line) => line.includes('SESSION_PAUSED')));
    assert.ok(manifest.debugLog.some((line) => line.includes('SESSION_CONTINUED')));
    assert.ok(manifest.debugLog.some((line) => line.includes('CAPTURE_SKIPPED manual')));
  } finally {
    console.error = originalConsoleError;
    globalThis.chrome = originalChrome;
  }
});

test('captures after every combination of tab, API, and screen mode changes', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    let state = await sendMessage(messageListener, { type: 'GET_STATE' });
    let expectedSequence = state.sequence;
    let screenStreamStarted = false;
    const transitions = [
      ['tab', 'api'],
      ['api', 'screen'],
      ['screen', 'tab'],
      ['tab', 'screen'],
      ['screen', 'api'],
      ['api', 'tab']
    ];

    for (const [fromMode, toMode] of transitions) {
      assert.equal(state.settings.captureMode, fromMode);
      state = await sendMessage(messageListener, {
        type: 'SET_SETTINGS',
        settings: { captureMode: toMode }
      });
      assert.equal(state.settings.captureMode, toMode);
      assert.equal(state.settings.captureApi, toMode === 'api');

      if (toMode === 'screen') {
        await waitForCondition(
          async () => (await sendMessage(messageListener, { type: 'GET_STATE' })).streamActive,
          `Screen sharing did not become active after ${fromMode} -> ${toMode}`
        );
        screenStreamStarted = true;
      } else {
        assert.equal(state.streamActive, screenStreamStarted);
      }

      state = await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
      expectedSequence += 1;
      assert.equal(state.sequence, expectedSequence, `Capture failed after ${fromMode} -> ${toMode}`);
      assert.equal(state.lastError, null);
    }

    assert.equal(fixture.screenWindowRequests.length, 1);
    // Clean Document is on after the first API/Screen switch, so each of the two Screen captures
    // also grabs the tab's own viewport for it.
    assert.equal(fixture.captureCount(), 6);
    assert.equal(
      fixture.screenMessages.filter(({ type }) => type === 'SCREEN_BUFFER_CAPTURE').length,
      2
    );
    assert.equal(
      fixture.screenMessages.filter(({ type }) => type === 'SCREEN_TAKE_BUFFERED').length,
      2
    );

    const rapidSwitches = [
      sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { captureMode: 'screen' } }),
      sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { captureMode: 'tab' } }),
      sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { captureMode: 'api' } })
    ];
    await Promise.all(rapidSwitches);
    state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.settings.captureMode, 'api');
    assert.equal(state.settings.captureApi, true);
    assert.equal(state.streamActive, true);

    state = await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    expectedSequence += 1;
    assert.equal(state.sequence, expectedSequence, 'Capture failed after overlapping mode changes');
    assert.equal(state.lastError, null);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

function holdScreenReady(fixture) {
  const originalCreate = fixture.chrome.windows.create;
  const held = { release: null, windowId: null };
  fixture.chrome.windows.create = (options) => {
    if (options.url !== 'capture-window.html') return originalCreate(options);
    // The fixture confirms the share on a 0ms timer; capture that callback so the test decides when.
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (callback) => {
      held.release = callback;
      return 0;
    };
    const created = originalCreate(options);
    globalThis.setTimeout = realSetTimeout;
    return created.then((win) => {
      held.windowId = win.id;
      return win;
    });
  };
  return held;
}

for (const closeAt of ['before create returns', 'during state publication', 'after listeners are installed', 'selection rejected']) {
  const title = closeAt === 'selection rejected'
    ? 'continues in API mode promptly when the Screen source selection is rejected'
    : `continues in API mode promptly when the Screen helper closes ${closeAt}`;
  test(title, async () => {
    const originalChrome = globalThis.chrome;
    const fixture = createChrome();
    globalThis.chrome = fixture.chrome;
    const held = holdScreenReady(fixture);
    await fixture.setStorage({
      flowRecorderState: { ...fixture.storageSnapshot().flowRecorderState, recording: false, sequence: 0, captures: [] }
    });
    const create = fixture.chrome.windows.create;
    const set = fixture.chrome.storage.local.set;
    let closed = false;
    fixture.chrome.windows.create = async (options) => {
      const win = await create(options);
      if (options.url === 'capture-window.html' && closeAt === 'before create returns' && !closed) {
        closed = true;
        await fixture.chrome.windows.remove(win.id);
      }
      return win;
    };
    fixture.chrome.storage.local.set = async (patch) => {
      if (closeAt === 'during state publication' && !closed &&
          Number.isSafeInteger(held.windowId) && patch.flowRecorderState?.screenWindowId === held.windowId) {
        closed = true;
        await fixture.chrome.windows.remove(held.windowId);
      }
      return set(patch);
    };
    let listener;
    let startup;
    let response;
    try {
      await loadBackground();
      listener = fixture.chrome.runtime.onMessage.listeners[0];
      await sendMessage(listener, { type: 'GET_STATE' });
      startup = sendMessage(listener, {
        type: 'START', sessionFolderName: 'Cancelled Screen selection',
        settings: { captureMode: 'screen', fullPage: false, savePng: true, savePdf: false }
      }).then((state) => { response = state; return state; });
      await waitForCondition(() => Number.isSafeInteger(held.windowId), 'The helper did not open');
      if (closeAt === 'after listeners are installed') {
        await waitForCondition(() => fixture.chrome.windows.onRemoved.listeners.length > 1,
          'The selection listener was not installed');
        await fixture.chrome.windows.remove(held.windowId);
      }
      if (closeAt === 'selection rejected') {
        for (const handler of [...fixture.chrome.runtime.onMessage.listeners]) {
          handler({
            type: 'SCREEN_UNHEALTHY', source: 'screen-window', error: 'Selection cancelled by the user.'
          }, { tab: { windowId: held.windowId } }, () => {});
        }
      }
      await waitForCondition(() => Boolean(response), 'Closing the helper left startup blocked', 1000);
      // A cancelled or closed share no longer fails the start: the flow continues in API mode.
      assert.equal(response.recording, true);
      assert.equal(response.settings.captureMode, 'api');
      assert.equal(response.settings.captureApi, true);
      assert.equal(response.settings.cleanDocument, true);
      assert.equal(response.settings.devToolsCaptureRequested, false);
      assert.match(response.modeNotice, /continue recording in API mode/i);
      assert.match(response.notice, /continue recording in API mode/i);
      const running = await sendMessage(listener, { type: 'GET_STATE' });
      assert.equal(running.lifecycleBusy, null);
      assert.equal(running.screenWindowId, null);
      assert.equal(running.recording, true);
      assert.equal(fixture.chrome.windows.onRemoved.listeners.length, 1);
      await sendMessage(listener, { type: 'STOP', keepFiles: false, createPdf: false });
      const idle = await sendMessage(listener, { type: 'GET_STATE' });
      assert.equal(idle.modeNotice, null);
      const retried = await sendMessage(listener, {
        type: 'START', sessionFolderName: 'Retried capture',
        settings: { captureMode: 'api', fullPage: false, savePng: true, savePdf: false }
      });
      assert.equal(retried.recording, true);
      assert.equal(retried.settings.captureMode, 'api');
      assert.equal(retried.lastError, null);
    } finally {
      if (startup) {
        if (!response) held.release?.();
        await startup;
      }
      if (listener) await sendMessage(listener, { type: 'STOP', keepFiles: false, createPdf: false });
      globalThis.chrome = originalChrome;
    }
  });
}

test('API mode start without an explicit Clean choice keeps Clean files on', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  await fixture.setStorage({
    flowRecorderState: { ...fixture.storageSnapshot().flowRecorderState, recording: false, sequence: 0, captures: [] }
  });
  let listener;
  try {
    await loadBackground();
    listener = fixture.chrome.runtime.onMessage.listeners[0];
    const started = await sendMessage(listener, {
      type: 'START', sessionFolderName: 'Clean default',
      settings: { captureMode: 'api', fullPage: false, savePng: true, savePdf: true }
    });
    assert.equal(started.recording, true);
    assert.equal(started.settings.cleanDocument, true);
  } finally {
    if (listener) await sendMessage(listener, { type: 'STOP', keepFiles: false, createPdf: false });
    globalThis.chrome = originalChrome;
  }
});

test('"Capture this window + DevTools" makes the clicked tab\'s window the Screen share target', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  await fixture.setStorage({
    flowRecorderState: { ...fixture.storageSnapshot().flowRecorderState, recording: false, sequence: 0, captures: [] }
  });
  let listener;
  try {
    await loadBackground();
    listener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(listener, {
      type: 'START', sessionFolderName: 'Continue tab',
      settings: { captureMode: 'api', fullPage: false, savePng: true, savePdf: false }
    });
    const switched = await sendMessage(listener, { type: 'SET_SETTINGS', settings: { captureMode: 'screen' } });
    assert.equal(switched.settings.captureMode, 'screen');
    const before = await sendMessage(listener, { type: 'GET_STATE' });
    const screenMessages = [];
    const send = fixture.chrome.runtime.sendMessage;
    fixture.chrome.runtime.sendMessage = async (message) => {
      if (message?.target === 'screen') screenMessages.push(message);
      return send(message);
    };
    const result = await new Promise((resolve) => {
      listener({ type: 'SCREEN_SHARE_CONTINUE_TAB' },
        { tab: { id: before.tabId, windowId: before.windowId, title: 'Sign in to your retirement plan' } }, resolve);
    });
    assert.equal(result.ok, true);
    const after = await sendMessage(listener, { type: 'GET_STATE' });
    assert.equal(after.recording, true);
    assert.equal(after.settings.captureMode, 'screen');
    assert.equal(after.settings.devToolsCaptureRequested, true);
    assert.equal(after.tabId, before.tabId);
    assert.deepEqual(
      { tabId: after.screenShareTarget.tabId, windowId: after.screenShareTarget.windowId, title: after.screenShareTarget.title },
      { tabId: before.tabId, windowId: before.windowId, title: 'Sign in to your retirement plan' }
    );
    assert.match(after.modeNotice, /Pick the Chrome window "Sign in to your retirement plan" in the share picker/);
    const pushed = screenMessages.find((message) => message.type === 'SCREEN_SET_TARGET');
    assert.equal(pushed?.shareTarget?.tabId, before.tabId);
    assert.equal(pushed?.pick, true, 'the helper opens the share picker itself');
    const asked = await sendMessage(listener, { type: 'SCREEN_GET_TARGET', source: 'screen-window' });
    assert.equal(asked.shareTarget.windowId, before.windowId);

    const back = await sendMessage(listener, { type: 'SET_SETTINGS', settings: { captureMode: 'api' } });
    assert.equal(back.screenShareTarget, null);
  } finally {
    if (listener) await sendMessage(listener, { type: 'STOP', keepFiles: false, createPdf: false });
    globalThis.chrome = originalChrome;
  }
});

test('accepts a healthy selection sent before screen-window state is published', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  const held = holdScreenReady(fixture);
  const create = fixture.chrome.windows.create;
  fixture.chrome.windows.create = async (options) => {
    const win = await create(options);
    if (options.url === 'capture-window.html') held.release();
    return win;
  };
  await fixture.setStorage({
    flowRecorderState: { ...fixture.storageSnapshot().flowRecorderState, recording: false, sequence: 0, captures: [] }
  });
  let listener;
  let startup;
  let response;
  try {
    await loadBackground();
    listener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(listener, { type: 'GET_STATE' });
    startup = sendMessage(listener, {
      type: 'START', sessionFolderName: 'Early healthy share',
      settings: { captureMode: 'screen', fullPage: false, savePng: true, savePdf: false }
    }).then((state) => { response = state; return state; });
    await waitForCondition(() => Boolean(response), 'An early healthy selection left startup blocked');
    assert.equal(response.recording, true);
    assert.equal(response.screenShareStatus, 'healthy');
    assert.equal(response.lastError, null);
    assert.equal((await sendMessage(listener, { type: 'GET_STATE' })).lifecycleBusy, null);
  } finally {
    if (startup) {
      if (!response) held.release?.();
      await startup;
    }
    if (listener) await sendMessage(listener, { type: 'STOP', keepFiles: false, createPdf: false });
    globalThis.chrome = originalChrome;
  }
});

test('does not adopt a screen helper tab while its extension URL is still pending', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  const helperTab = {
    id: 70, windowId: 71, active: true, openerTabId: fixture.liveTab.id,
    url: '', pendingUrl: fixture.chrome.runtime.getURL('capture-window.html')
  };
  const originalGet = fixture.chrome.tabs.get;
  const originalUpdate = fixture.chrome.tabs.update;
  fixture.chrome.tabs.get = (id) => id === helperTab.id ? Promise.resolve(helperTab) : originalGet(id);
  fixture.chrome.tabs.update = (id, changes) =>
    id === helperTab.id ? Promise.resolve({ ...helperTab, ...changes }) : originalUpdate(id, changes);
  try {
    await loadBackground();
    const listener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    const before = await sendMessage(listener, { type: 'GET_STATE' });
    await fixture.chrome.tabs.onCreated.listeners.at(-1)(helperTab);
    await fixture.chrome.tabs.onActivated.listeners.at(-1)({ tabId: helperTab.id });
    const after = await sendMessage(listener, { type: 'GET_STATE' });
    assert.equal(after.tabId, fixture.liveTab.id);
    assert.equal(after.windowId, fixture.liveTab.windowId);
    assert.deepEqual(after.trackedTabIds, before.trackedTabIds);
    assert.equal(after.recording, true);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('keeps the screen selection helper open when clicked before choosing a shared surface', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  const held = holdScreenReady(fixture);
  const removedWindows = [];
  const originalGet = fixture.chrome.tabs.get;
  const originalRemove = fixture.chrome.windows.remove;
  fixture.chrome.tabs.get = (id) => id === 70
    ? Promise.resolve({ id, windowId: held.windowId, active: true, url: '' })
    : originalGet(id);
  fixture.chrome.windows.remove = (id) => {
    removedWindows.push(id);
    return originalRemove(id);
  };
  let listener;
  try {
    await loadBackground();
    listener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    await sendMessage(listener, { type: 'GET_STATE' });
    await sendMessage(listener, { type: 'SET_SETTINGS', settings: { captureMode: 'screen' } });
    await waitForCondition(() => Number.isSafeInteger(held.windowId) &&
      held.windowId === fixture.storageSnapshot().flowRecorderState.screenWindowId,
      'The screen helper did not open');
    await fixture.chrome.tabs.onActivated.listeners.at(-1)({ tabId: 70 });
    let state = await sendMessage(listener, { type: 'GET_STATE' });
    assert.equal(state.tabId, fixture.liveTab.id);
    assert.equal(state.devToolsOpen, true);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    state = await sendMessage(listener, { type: 'GET_STATE' });
    assert.equal(state.screenWindowId, held.windowId);
    assert.equal(state.screenShareStatus, 'awaiting-share');
    assert.equal(state.settings.captureMode, 'screen');
    assert.ok(!removedWindows.includes(held.windowId));
    assert.ok(!fixture.windowUpdates.some(({ windowId, changes }) =>
      windowId === held.windowId && changes.state === 'minimized'));

    held.release();
    await waitForCondition(async () => (await sendMessage(listener, { type: 'GET_STATE' })).streamActive,
      'The selected screen did not become active');
    const captured = await sendMessage(listener, { type: 'CAPTURE_NOW' });
    assert.equal(captured.tabId, fixture.liveTab.id);
    assert.equal(captured.captures.at(-1).mode, 'screen');
    assert.equal(captured.lastError, null);
    assert.ok(fixture.windowUpdates.some(({ windowId, changes }) =>
      windowId === held.windowId && changes.state === 'minimized'));
  } finally {
    if (listener) await sendMessage(listener, { type: 'STOP', keepFiles: false, createPdf: false });
    globalThis.chrome = originalChrome;
  }
});

for (const initialMode of ['tab', 'api']) {
  test(`switches ${initialMode} to Screen + DevTools when DevTools opens, then asks for the share`, async () => {
    const originalChrome = globalThis.chrome;
    const fixture = createChrome();
    globalThis.chrome = fixture.chrome;
    const held = holdScreenReady(fixture);
    await fixture.setStorage({
      flowRecorderState: { ...fixture.storageSnapshot().flowRecorderState, recording: false, sequence: 0, captures: [] }
    });

    try {
      await loadBackground();
      const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
      await sendMessage(messageListener, { type: 'GET_STATE' });
      fixture.disconnectDevTools();
      await waitForCondition(
        async () => !(await sendMessage(messageListener, { type: 'GET_STATE' })).devToolsOpen,
        'DevTools did not report closed'
      );
      const started = await sendMessage(messageListener, {
        type: 'START',
        sessionFolderName: 'Auto Screen',
        settings: { captureMode: initialMode, fullPage: false, savePng: true, savePdf: false }
      });
      assert.equal(started.recording, true);
      assert.equal(started.settings.captureMode, initialMode);
      assert.equal(fixture.screenWindowRequests.length, 0);

      fixture.connectDevTools();
      await waitForCondition(() => held.release !== null, 'DevTools opening did not open the share helper');
      assert.equal(fixture.screenWindowRequests.length, 1);

      // The prompt belongs to Screen + DevTools mode, so the mode changes before it appears, and
      // capture continues from the tab until the share is confirmed.
      let state = await sendMessage(messageListener, { type: 'GET_STATE' });
      assert.equal(state.settings.captureMode, 'screen');
      assert.equal(state.settings.devToolsCaptureRequested, true);
      assert.equal(state.screenShareStatus, 'awaiting-share');
      const before = state.sequence;
      await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
      state = await sendMessage(messageListener, { type: 'GET_STATE' });
      assert.equal(state.sequence, before + 1, 'Capture continues while the share is pending');

      held.release();
      await waitForCondition(
        async () => (await sendMessage(messageListener, { type: 'GET_STATE' })).streamActive,
        'The share was not confirmed'
      );
      state = await sendMessage(messageListener, { type: 'GET_STATE' });
      assert.equal(state.settings.captureMode, 'screen');
      assert.equal(state.settings.devToolsCaptureRequested, true);
      assert.equal(state.screenShareStatus, 'healthy');
      assert.equal(state.recording, true);
      assert.equal(fixture.screenWindowRequests.length, 1, 'one share request, not one per heartbeat');

      const log = fixture.storageSnapshot().flowRecorderLog || [];
      assert.equal(log.filter((line) => line.includes(`DEVTOOLS_AUTO_SCREEN started from=${initialMode}`)).length, 1);
      assert.ok(log.some((line) => line.includes(`MODE_SWITCH ${initialMode} -> screen`)));
      assert.ok(log.some((line) => line.includes('DEVTOOLS_AUTO_SCREEN switched to=screen')));
    } finally {
      globalThis.chrome = originalChrome;
    }
  });
}

for (const entry of ['start', 'switch from API']) {
  test(`${entry} keeps healthy Screen capture without a DevTools presence signal`, async () => {
    const originalChrome = globalThis.chrome;
    const fixture = createChrome();
    globalThis.chrome = fixture.chrome;
    await fixture.setStorage({
      flowRecorderState: { ...fixture.storageSnapshot().flowRecorderState, recording: false, sequence: 0, captures: [] }
    });
    let listener;
    try {
      await loadBackground();
      listener = fixture.chrome.runtime.onMessage.listeners[0];
      await sendMessage(listener, { type: 'GET_STATE' });
      fixture.disconnectDevTools();
      await waitForCondition(async () => !(await sendMessage(listener, { type: 'GET_STATE' })).devToolsOpen,
        'DevTools did not report disconnected');
      await sendMessage(listener, { type: 'SET_SETTINGS', settings: { captureMode: 'screen' } });
      let state = await sendMessage(listener, {
        type: 'START', sessionFolderName: 'Screen without DevTools signal',
        settings: { captureMode: entry === 'start' ? 'screen' : 'api', fullPage: false, savePng: true, savePdf: false }
      });
      if (entry !== 'start') {
        state = await sendMessage(listener, { type: 'SET_SETTINGS', settings: { captureMode: 'screen' } });
        await waitForCondition(async () =>
          (await sendMessage(listener, { type: 'GET_STATE' })).screenShareStatus === 'healthy',
          'Screen sharing did not become healthy');
        state = await sendMessage(listener, { type: 'GET_STATE' });
      }
      assert.equal(state.recording, true);
      assert.equal(state.settings.captureMode, 'screen');
      assert.equal(state.lastError, null);
      await new Promise(resolve => setTimeout(resolve, 3000));
      state = await sendMessage(listener, { type: 'GET_STATE' });
      assert.equal(state.devToolsOpen, false);
      assert.equal(state.settings.captureMode, 'screen');
      assert.equal(state.screenShareStatus, 'healthy');
      state = await sendMessage(listener, { type: 'CAPTURE_NOW' });
      assert.equal(state.captures.at(-1).mode, 'screen');
      assert.equal(state.lastError, null);
    } finally {
      if (listener) await sendMessage(listener, { type: 'STOP', keepFiles: false, createPdf: false });
      globalThis.chrome = originalChrome;
    }
  });
}

test('keeps capturing in Tab mode after DevTools closes during Screen recording', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { captureMode: 'screen' } });
    await waitForCondition(
      async () => (await sendMessage(messageListener, { type: 'GET_STATE' })).streamActive,
      'Screen sharing did not become active'
    );

    fixture.disconnectDevTools();
    await waitForCondition(
      async () => (await sendMessage(messageListener, { type: 'GET_STATE' })).settings.captureMode === 'tab',
      'Closing DevTools did not switch back to Tab mode',
      5000
    );
    const before = await sendMessage(messageListener, { type: 'GET_STATE' });
    const tabCapturesBefore = fixture.captureCount();
    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    const after = await sendMessage(messageListener, { type: 'GET_STATE' });

    assert.equal(after.sequence, before.sequence + 1, 'the next screenshot is still taken');
    assert.equal(fixture.captureCount(), tabCapturesBefore + 1, 'it is a tab viewport capture');
    assert.equal(after.captures.at(-1).mode, 'tab');
    assert.equal(after.lastError, null);
    const log = fixture.storageSnapshot().flowRecorderLog || [];
    assert.ok(log.some((line) => line.includes('DEVTOOLS_AUTO_TAB closed shareConfirmed=true')));
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('does not leave Screen mode for a brief DevTools reconnect', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { captureMode: 'screen' } });
    await waitForCondition(
      async () => (await sendMessage(messageListener, { type: 'GET_STATE' })).streamActive,
      'Screen sharing did not become active'
    );

    // Docking or undocking DevTools closes and reopens it within moments.
    fixture.disconnectDevTools();
    fixture.connectDevTools();
    await new Promise((resolveWait) => setTimeout(resolveWait, 3200));

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.settings.captureMode, 'screen');
    assert.equal(state.devToolsOpen, true);
    assert.equal(state.screenShareStatus, 'healthy');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('closes a share helper that was never confirmed when DevTools closes, and resumes Tab capture', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  const held = holdScreenReady(fixture);
  const removedWindows = [];
  const originalRemove = fixture.chrome.windows.remove;
  fixture.chrome.windows.remove = (windowId) => {
    removedWindows.push(windowId);
    return originalRemove(windowId);
  };

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { captureMode: 'screen' } });
    await waitForCondition(() => held.windowId !== null, 'The share helper did not open');
    let state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.settings.captureMode, 'screen');
    assert.equal(state.screenShareStatus, 'awaiting-share');

    fixture.disconnectDevTools();
    await waitForCondition(
      async () => (await sendMessage(messageListener, { type: 'GET_STATE' })).settings.captureMode === 'tab',
      'Closing DevTools did not switch back to Tab mode',
      5000
    );
    state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.ok(removedWindows.includes(held.windowId), 'the unconfirmed picker window is closed');
    assert.equal(state.screenShareStatus, 'not-required');
    assert.equal(state.streamActive, false);

    const before = state.sequence;
    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    assert.equal((await sendMessage(messageListener, { type: 'GET_STATE' })).sequence, before + 1);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

for (const mode of ['tab', 'api']) {
  test(`returns to ${mode} capture without an error when the automatic DevTools share is declined`, async () => {
    const originalChrome = globalThis.chrome;
    const fixture = createChrome();
    globalThis.chrome = fixture.chrome;
    const held = holdScreenReady(fixture);
    await fixture.setStorage({
      flowRecorderState: { ...fixture.storageSnapshot().flowRecorderState, recording: false, sequence: 0, captures: [] }
    });

    try {
      await loadBackground();
      const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
      await sendMessage(messageListener, { type: 'GET_STATE' });
      fixture.disconnectDevTools();
      await waitForCondition(
        async () => !(await sendMessage(messageListener, { type: 'GET_STATE' })).devToolsOpen,
        'DevTools did not report closed'
      );
      await sendMessage(messageListener, {
        type: 'START',
        sessionFolderName: 'Auto Screen Declined',
        settings: { captureMode: mode, fullPage: false, savePng: true, savePdf: false }
      });

      fixture.connectDevTools();
      await waitForCondition(() => held.windowId !== null, 'DevTools opening did not open the share helper');
      // The user closes the helper without choosing a screen.
      await fixture.chrome.windows.remove(held.windowId);
      await waitForCondition(
        () => (fixture.storageSnapshot().flowRecorderLog || []).some((line) =>
          line.includes(`SCREEN_HELPER_CLOSED switched to=${mode}`)),
        'The declined share did not return to the earlier mode'
      );
      const state = await sendMessage(messageListener, { type: 'GET_STATE' });
      assert.equal(state.settings.captureMode, mode);
      assert.equal(state.settings.captureApi, mode === 'api');
      assert.equal(state.lastError, null);
      assert.equal(state.recording, true);
      const before = state.sequence;
      await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
      assert.equal((await sendMessage(messageListener, { type: 'GET_STATE' })).sequence, before + 1);
      assert.equal(fixture.screenWindowRequests.length, 1, 'it does not ask again until DevTools is reopened');
    } finally {
      globalThis.chrome = originalChrome;
    }
  });
}

test('choosing API while the DevTools share prompt is open closes the prompt and keeps API capture', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  const held = holdScreenReady(fixture);
  await fixture.setStorage({
    flowRecorderState: { ...fixture.storageSnapshot().flowRecorderState, recording: false, sequence: 0, captures: [] }
  });
  let listener;
  try {
    await loadBackground();
    listener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(listener, { type: 'GET_STATE' });
    fixture.disconnectDevTools();
    await waitForCondition(async () => !(await sendMessage(listener, { type: 'GET_STATE' })).devToolsOpen,
      'DevTools did not report closed');
    await sendMessage(listener, {
      type: 'START', sessionFolderName: 'Explicit API',
      settings: { captureMode: 'api', fullPage: false, savePng: true, savePdf: false }
    });
    fixture.connectDevTools();
    await waitForCondition(() => held.windowId !== null, 'The automatic helper did not open');
    fixture.tabMessages.length = 0;
    await sendMessage(listener, { type: 'SET_SETTINGS', settings: { captureMode: 'api' } });
    let state = await sendMessage(listener, { type: 'GET_STATE' });
    assert.ok(fixture.removedWindowIds.includes(held.windowId), 'the unanswered share prompt is closed');
    assert.equal(state.screenWindowId, null);
    assert.ok(fixture.tabMessages.some(({ message }) => message.type === 'SCREEN_SHARE_ALERT_CLEAR'),
      'the in-page share reminder is removed');
    assert.equal(state.settings.captureMode, 'api');
    assert.equal(state.settings.captureApi, true);
    assert.equal(state.lastError, null);
    const log = fixture.storageSnapshot().flowRecorderLog || [];
    assert.ok(log.some((line) => line.includes('SCREEN_HELPER_DISMISSED mode=api')));
    await sendMessage(listener, {
      type: 'API_CAPTURE',
      detail: { outcome: 'success', url: 'https://example.test/api/check', method: 'GET', status: 200, body: '{}' }
    }, { tab: fixture.liveTab, url: fixture.liveTab.url });
    state = await sendMessage(listener, { type: 'CAPTURE_NOW' });
    assert.equal(state.captures.at(-1).mode, 'api');
    assert.equal(state.captures.at(-1).apiCalls, 1);
    assert.equal(fixture.screenWindowRequests.length, 1, 'the prompt is not reopened in API mode');
  } finally {
    if (listener) await sendMessage(listener, { type: 'STOP', keepFiles: false, createPdf: false });
    globalThis.chrome = originalChrome;
  }
});

test('a DevTools page reconnecting after a worker restart never switches the mode or prompts for a share', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  await fixture.setStorage({
    flowRecorderState: {
      ...fixture.storageSnapshot().flowRecorderState,
      settings: { ...fixture.storageSnapshot().flowRecorderState.settings, captureMode: 'api', captureApi: true }
    }
  });
  try {
    // The fixture's DevTools port connects as soon as the restarted worker listens, flagged resumed.
    await loadBackground();
    const listener = fixture.chrome.runtime.onMessage.listeners[0];
    let state = await sendMessage(listener, { type: 'GET_STATE' });
    for (const listenerFn of fixture.chrome.runtime.onMessage.listeners) {
      listenerFn({ type: 'DEVTOOLS_HEARTBEAT', tabId: fixture.liveTab.id, resumed: true, source: 'devtools-page' }, {}, () => {});
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    state = await sendMessage(listener, { type: 'GET_STATE' });
    assert.equal(state.devToolsOpen, true);
    assert.equal(state.settings.captureMode, 'api');
    assert.equal(fixture.screenWindowRequests.length, 0);
    const log = fixture.storageSnapshot().flowRecorderLog || [];
    assert.ok(!log.some((line) => line.includes('DEVTOOLS_AUTO_SCREEN started')));
    assert.ok(log.some((line) => line.includes('DEVTOOLS_AUTO_SCREEN skipped reason=resumed')));
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('clears the obsolete DevTools fallback warning without hiding real capture failures', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  const staleWarning = 'DevTools was opened but screen sharing was not started, so JShotz is still ' +
    'capturing in Tab mode. Choose Screen / window to switch.';
  try {
    await loadBackground();
    const listener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(listener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: { ...fixture.storageSnapshot().flowRecorderState, lastError: staleWarning }
    });
    const state = await sendMessage(listener, { type: 'SET_SETTINGS', settings: { captureMode: 'tab' } });
    assert.equal(state.lastError, null);
    assert.equal(fixture.storageSnapshot().flowRecorderState.lastError, null);
    await fixture.setStorage({
      flowRecorderState: { ...fixture.storageSnapshot().flowRecorderState, lastError: 'Screenshot download failed' }
    });
    assert.equal((await sendMessage(listener, { type: 'GET_STATE' })).lastError, 'Screenshot download failed');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('does not override Tab mode chosen while DevTools was already open at the start', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  const held = holdScreenReady(fixture);
  await fixture.setStorage({
    flowRecorderState: { ...fixture.storageSnapshot().flowRecorderState, recording: false, sequence: 0, captures: [] }
  });

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const state0 = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state0.recording, false);
    assert.equal(state0.devToolsOpen, true);

    const started = await sendMessage(messageListener, {
      type: 'START',
      sessionFolderName: 'Explicit Tab',
      settings: { captureMode: 'tab', fullPage: false, savePng: true, savePdf: false }
    });
    assert.equal(started.recording, true);
    fixture.heartbeatDevTools();
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.settings.captureMode, 'tab');
    assert.equal(held.release, null);
    assert.equal(fixture.screenWindowRequests.length, 0);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('returns to Tab mode when DevTools closes and back to Screen when it reopens, reusing the share', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  const stateOf = (listener) => sendMessage(listener, { type: 'GET_STATE' });
  // The revert waits out a short grace period, so these waits are longer than the default.
  const REVERT_WAIT_MS = 5000;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, {
      type: 'SET_SETTINGS',
      settings: { captureMode: 'screen' }
    });
    await waitForCondition(
      async () => (await stateOf(messageListener)).streamActive,
      'Screen sharing did not become active'
    );
    const screenWindowCount = fixture.screenWindowRequests.length;

    // A dropped port that the heartbeat restores is not a close.
    fixture.dropDevToolsPort();
    let state = await stateOf(messageListener);
    assert.equal(state.devToolsOpen, true);
    assert.equal(state.settings.captureMode, 'screen');
    fixture.heartbeatDevTools();
    await waitForCondition(
      async () => (await stateOf(messageListener)).devToolsOpen,
      'DevTools heartbeat did not restore presence after its port dropped'
    );

    // Closing DevTools switches to Tab mode, keeping the healthy share on standby.
    fixture.disconnectDevTools();
    await waitForCondition(
      async () => (await stateOf(messageListener)).settings.captureMode === 'tab',
      'Closing DevTools did not switch back to Tab mode',
      REVERT_WAIT_MS
    );
    state = await stateOf(messageListener);
    assert.equal(state.recording, true);
    assert.equal(state.devToolsOpen, false);
    assert.equal(state.settings.devToolsCaptureRequested, false);
    assert.equal(state.streamActive, true, 'the share stays on standby');
    assert.equal(state.screenShareStatus, 'healthy');

    // Reopening DevTools returns to Screen mode on the same share, without asking again.
    fixture.connectDevTools();
    await waitForCondition(
      async () => (await stateOf(messageListener)).settings.captureMode === 'screen',
      'Reopening DevTools did not return to Screen + DevTools',
      REVERT_WAIT_MS
    );
    state = await stateOf(messageListener);
    assert.equal(state.settings.devToolsCaptureRequested, true);
    assert.equal(state.screenShareStatus, 'healthy');
    assert.equal(state.devToolsOpen, true);
    assert.equal(fixture.screenWindowRequests.length, screenWindowCount, 'no new share request');

    // With DevTools closed, Screen remains available and reuses the healthy share.
    fixture.disconnectDevTools();
    await waitForCondition(
      async () => (await stateOf(messageListener)).settings.captureMode === 'tab',
      'Closing DevTools again did not switch back to Tab mode',
      REVERT_WAIT_MS
    );
    state = await sendMessage(messageListener, {
      type: 'SET_SETTINGS',
      settings: { captureMode: 'screen' }
    });
    assert.equal(state.settings.captureMode, 'screen');
    assert.equal(state.settings.devToolsCaptureRequested, true);
    assert.equal(state.lastError, null);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('does not silently switch to tab after a dropped DevTools lease', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, {
      type: 'SET_SETTINGS',
      settings: { captureMode: 'screen' }
    });
    await waitForCondition(
      async () => fixture.storageSnapshot().flowRecorderState?.streamActive,
      'Screen sharing did not become active'
    );

    fixture.dropDevToolsPort();
    await waitForCondition(
      async () => !(await sendMessage(messageListener, { type: 'GET_STATE' })).devToolsOpen,
      'DevTools lease did not expire',
      5000
    );
    const state = fixture.storageSnapshot().flowRecorderState;
    assert.equal(state.settings.captureMode, 'screen');
    assert.equal(state.streamActive, true);
    assert.equal(state.settings.devToolsCaptureRequested, true);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('persists all live capture-option permutations without reconfiguring capture sources', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const initial = await sendMessage(messageListener, { type: 'GET_STATE' });
    const initialHookMessages = fixture.tabMessages.filter(
      ({ message }) => message.type === 'API_HOOK_CONFIG'
    ).length;

    for (let mask = 0; mask < 32; mask += 1) {
      const settings = {
        captureOnClick: Boolean(mask & 1),
        captureOnScroll: Boolean(mask & 2),
        fullPage: Boolean(mask & 4),
        savePng: Boolean(mask & 8),
        savePdf: Boolean(mask & 16)
      };
      const state = await sendMessage(messageListener, { type: 'SET_SETTINGS', settings });
      assert.equal(state.recording, true);
      assert.equal(state.captureGeneration, initial.captureGeneration);
      assert.deepEqual(
        Object.fromEntries(Object.keys(settings).map((key) => [key, state.settings[key]])),
        settings
      );
    }

    assert.equal(
      fixture.tabMessages.filter(({ message }) => message.type === 'API_HOOK_CONFIG').length,
      initialHookMessages
    );
    assert.equal(fixture.screenWindowRequests.length, 0);
    assert.equal(fixture.captureCount(), 0);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('writes flow-manifest.json at the start of a Downloads recording and keeps overwriting it', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  const initialState = fixture.storageSnapshot().flowRecorderState;
  await fixture.setStorage({
    flowRecorderState: { ...initialState, recording: false, sequence: 0, captures: [] }
  });
  globalThis.chrome = fixture.chrome;
  const manifestFrom = (request) => JSON.parse(
    Buffer.from(request.url.split(',')[1], 'base64').toString('utf8')
  );
  const realDateNow = Date.now;
  let clockOffsetMs = 0;
  Date.now = () => realDateNow() + clockOffsetMs;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const started = await sendMessage(messageListener, {
      type: 'START',
      sessionFolderName: 'Manifest Early',
      settings: { captureMode: 'tab', fullPage: false, savePng: true, savePdf: false }
    });
    assert.equal(started.recording, true);

    const manifestRequests = () => fixture.downloadRequests.filter(({ filename }) =>
      filename === 'Jshotz/Manifest_Early/flow-manifest.json'
    );
    const first = manifestRequests()[0];
    assert.ok(first, 'a manifest is downloaded as soon as the recording starts');
    assert.equal(first.conflictAction, 'overwrite');
    assert.equal(manifestFrom(first).sessionId, started.sessionId);
    assert.ok(Array.isArray(manifestFrom(first).debugLog));

    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    assert.equal(manifestRequests().length, 1, 'a capture soon after the start does not add another download');

    // Past the 30 second gap the next capture refreshes the manifest (and only then).
    clockOffsetMs = 31000;
    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    assert.equal(manifestRequests().length, 2);
    const latest = manifestFrom(manifestRequests().at(-1));
    assert.equal(latest.screenshotCount, started.sequence + 2);
    assert.ok(latest.screenshots.every((capture) => !('downloadId' in capture)));
    assert.ok(latest.screenshots.every((capture) => capture.filename.startsWith('Jshotz/Manifest_Early/')));

    await sendMessage(messageListener, { type: 'STOP', keepFiles: true, createPdf: false });
    const final = manifestRequests().at(-1);
    assert.equal(final.conflictAction, 'overwrite');
    assert.notEqual(manifestFrom(final).endedAt, null);
    assert.equal(manifestFrom(final).screenshotCount, started.sequence + 2);
  } finally {
    Date.now = realDateNow;
    globalThis.chrome = originalChrome;
  }
});

test('stores a newly named session under Downloads Jshotz', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  const initialState = fixture.storageSnapshot().flowRecorderState;
  await fixture.setStorage({
    flowRecorderState: {
      ...initialState,
      recording: false,
      sequence: 0,
      captures: []
    }
  });
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const started = await sendMessage(messageListener, {
      type: 'START',
      sessionFolderName: 'Retirement Plan Evidence',
      settings: { captureMode: 'tab', fullPage: false, savePng: true, savePdf: true }
    });

    assert.equal(started.recording, true);
    assert.equal(started.sessionFolderName, 'Retirement_Plan_Evidence');
    assert.ok(
      fixture.downloadRequests.some(({ filename }) =>
        filename.startsWith('Jshotz/Retirement_Plan_Evidence/') && filename.endsWith('.png')
      )
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('checks existing session folders without opening or searching browser downloads', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await fixture.setStorage({ jshotzSessionFolders: ['Claims_Evidence'] });
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];

    const existing = await sendMessage(messageListener, {
      type: 'CHECK_SESSION_FOLDER',
      sessionFolderName: 'claims evidence'
    });
    const available = await sendMessage(messageListener, {
      type: 'CHECK_SESSION_FOLDER',
      sessionFolderName: 'New evidence'
    });

    assert.deepEqual(existing, { exists: true, folderName: 'claims_evidence' });
    assert.deepEqual(available, { exists: false, folderName: 'New_evidence' });
    assert.deepEqual(fixture.downloadSearchQueries, []);
    assert.deepEqual(fixture.downloadUiEvents, []);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('buffers screen frames before earlier screenshots finish processing', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  let first;
  let second;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: true,
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'screen',
          savePng: false,
          savePdf: false
        }
      }
    });
    fixture.blockOffscreenProcessing();

    first = sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: 'Headers' },
      { tab: fixture.liveTab }
    );
    await new Promise((resolve) => setImmediate(resolve));
    second = sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: 'Payload' },
      { tab: fixture.liveTab }
    );
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const buffered = fixture.screenMessages.filter(({ type }) => type === 'SCREEN_BUFFER_CAPTURE').length;
      const taken = fixture.screenMessages.filter(({ type }) => type === 'SCREEN_TAKE_BUFFERED').length;
      if (buffered === 2 && taken === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.equal(fixture.screenMessages.filter(({ type }) => type === 'SCREEN_BUFFER_CAPTURE').length, 2);
    assert.equal(fixture.screenMessages.filter(({ type }) => type === 'SCREEN_TAKE_BUFFERED').length, 1);

    fixture.releaseOffscreenProcessing();
    await Promise.all([first, second]);
    assert.equal(fixture.screenMessages.filter(({ type }) => type === 'SCREEN_TAKE_BUFFERED').length, 2);
    assert.equal(fixture.offscreenMessages.length, 2);
    assert.notEqual(fixture.offscreenMessages[0].dataUrl, fixture.offscreenMessages[1].dataUrl);
  } finally {
    fixture.releaseOffscreenProcessing();
    await Promise.allSettled([first, second].filter(Boolean));
    globalThis.chrome = originalChrome;
  }
});

test('uses a conservative prebuffer ceiling when memory telemetry is unavailable', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  let captures = [];

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    const initialSequence = fixture.storageSnapshot().flowRecorderState.sequence;
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: true,
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'screen',
          savePng: false,
          savePdf: false
        }
      }
    });
    fixture.blockOffscreenProcessing();
    captures = Array.from({ length: 15 }, (_, index) => sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: `Queued action ${index + 1}` },
      { tab: fixture.liveTab }
    ));

    await waitForCondition(
      () => fixture.screenMessages.filter(({ type }) => type === 'SCREEN_BUFFER_CAPTURE').length > 0,
      'No screen frames were prebuffered for the pending capture queue.'
    );
    const prebufferedCount = fixture.screenMessages.filter(({ type }) => type === 'SCREEN_BUFFER_CAPTURE').length;
    assert.ok(prebufferedCount <= 4);

    fixture.releaseOffscreenProcessing();
    await Promise.all(captures);
    assert.equal(fixture.screenMessages.filter(({ type }) => type === 'SCREEN_BUFFER_CAPTURE').length, prebufferedCount);
    assert.equal(fixture.storageSnapshot().flowRecorderState.sequence, initialSequence + 15);
    await sendMessage(messageListener, { type: 'STOP', keepFiles: false, createPdf: false });
  } finally {
    fixture.releaseOffscreenProcessing();
    await Promise.allSettled(captures);
    globalThis.chrome = originalChrome;
  }
});

test('reduces speculative screen prebuffering when heap pressure is high', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  let captures = [];

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    const initialSequence = fixture.storageSnapshot().flowRecorderState.sequence;
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: true,
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'screen',
          savePng: false,
          savePdf: false
        }
      }
    });
    const report = await sendMessage(messageListener, {
      type: 'SCREEN_MEMORY_STATUS',
      source: 'screen-window',
      jsHeapUsedBytes: 920 * 1024 * 1024,
      jsHeapLimitBytes: 1000 * 1024 * 1024,
      deviceMemoryGb: 8,
      screenBufferedBytes: 0,
      screenBufferedFrames: 0
    });
    assert.deepEqual(report, { ok: true });

    const memoryState = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(memoryState.memoryStatus.level, 'high');
    assert.equal(memoryState.memoryStatus.maxPrebufferedCaptureFrames, 1);
    assert.equal(memoryState.memoryStatus.estimatedHeapHeadroomBytes, 80 * 1024 * 1024);

    fixture.blockOffscreenProcessing();
    captures = Array.from({ length: 2 }, (_, index) => sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: `High pressure ${index + 1}` },
      { tab: fixture.liveTab }
    ));
    await waitForCondition(
      () => fixture.screenMessages.filter(({ type }) => type === 'SCREEN_BUFFER_CAPTURE').length === 1,
      'The high-pressure capture policy did not limit prebuffering to one frame.'
    );

    fixture.releaseOffscreenProcessing();
    await Promise.all(captures);
    const finalState = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(finalState.sequence, initialSequence + 2);
    assert.equal(fixture.screenMessages.filter(({ type }) => type === 'SCREEN_BUFFER_CAPTURE').length, 1);
    await sendMessage(messageListener, { type: 'STOP', keepFiles: false, createPdf: false });
  } finally {
    fixture.releaseOffscreenProcessing();
    await Promise.allSettled(captures);
    globalThis.chrome = originalChrome;
  }
});

test('keeps rapid tab action labels paired with their request-time frames', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  let visibleFrame = 0;
  let captures = [];

  try {
    fixture.chrome.tabs.captureVisibleTab = async () => {
      visibleFrame += 1;
      return `data:image/png;base64,${Buffer.from(`action-frame-${visibleFrame}`).toString('base64')}`;
    };
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    fixture.blockOffscreenProcessing();

    captures = Array.from({ length: 10 }, (_, index) => sendMessage(
      messageListener,
      {
        type: 'CLICK_CAPTURE',
        reason: 'click',
        label: `Action ${index + 1}`,
        actionAt: (index + 1) * 1000
      },
      { tab: fixture.liveTab }
    ));

    await waitForCondition(() => visibleFrame === 10, 'Ten action-time viewport frames were not buffered.');
    fixture.liveTab.title = 'Later page state';
    await waitForCondition(() => fixture.offscreenMessages.length === 1, 'The first action did not begin processing.');
    assert.equal(fixture.offscreenMessages.length, 1);
    fixture.releaseOffscreenProcessing();
    await Promise.all(captures);

    assert.equal(fixture.offscreenMessages.length, 10);
    assert.deepEqual(
      fixture.offscreenMessages.map(({ dataUrl }) =>
        Buffer.from(dataUrl.split(',')[1], 'base64').toString()
      ),
      Array.from({ length: 10 }, (_, index) => `action-frame-${index + 1}`)
    );
    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.deepEqual(
      state.captures.slice(-10).map(({ label }) => label),
      Array.from({ length: 10 }, (_, index) => `Action ${index + 1}`)
    );
    assert.deepEqual(state.captures.slice(-10).map(({ title }) => title), Array(10).fill('Recovered page'));
    assert.deepEqual(
      state.captures.slice(-10).map(({ actionAt }) => actionAt),
      Array.from({ length: 10 }, (_, index) => new Date((index + 1) * 1000).toISOString())
    );
    await waitForCondition(async () => {
      const latest = await sendMessage(messageListener, { type: 'GET_STATE' });
      return latest.interimOutput?.captureSequence === 50;
    }, 'Interim output did not finish after the ten-action burst.');
  } finally {
    fixture.releaseOffscreenProcessing();
    await Promise.allSettled(captures);
    globalThis.chrome = originalChrome;
  }
});

test('starts popup whole-page capture without waiting for the popup lifecycle', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const initial = await sendMessage(messageListener, { type: 'GET_STATE' });
    const accepted = await sendMessage(messageListener, { type: 'CAPTURE_WHOLE_PAGE' });
    assert.equal(accepted.recording, true);
    assert.equal(accepted.fullPageProgress.active, true);

    await waitForCondition(async () => {
      const state = await sendMessage(messageListener, { type: 'GET_STATE' });
      return state.sequence === initial.sequence + 1;
    }, 'The popup whole-page command did not complete a capture.', 3000);
    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.captures.at(-1).reason, 'manual-hotkey');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('waits for queued screen captures before stopping and creating evidence', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  let captures = [];
  let stopping;
  const totalCaptureCount = 300;
  const queuedCaptureCount = 2;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const initialState = await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: true,
        screenWindowId: 71,
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'screen',
          savePng: false
        }
      }
    });
    for (let index = 0; index < totalCaptureCount - queuedCaptureCount; index += 1) {
      await sendMessage(
        messageListener,
        { type: 'CLICK_CAPTURE', reason: 'click', label: `Queued action ${index + 1}` },
        { tab: fixture.liveTab }
      );
    }

    fixture.blockOffscreenProcessing();
    captures = Array.from({ length: queuedCaptureCount }, (_, index) => sendMessage(
      messageListener,
      {
        type: 'CLICK_CAPTURE',
        reason: 'click',
        label: `Queued action ${totalCaptureCount - queuedCaptureCount + index + 1}`
      },
      { tab: fixture.liveTab }
    ));
    await waitForCondition(async () => {
      const state = await sendMessage(messageListener, { type: 'GET_STATE' });
      return state.pendingCaptureCount === queuedCaptureCount;
    }, 'The complete screenshot backlog was not visible before stop.');

    let stopResolved = false;
    stopping = sendMessage(messageListener, {
      type: 'STOP',
      keepFiles: true,
      createPdf: false
    }).then((state) => {
      stopResolved = true;
      return state;
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(stopResolved, false);

    fixture.releaseOffscreenProcessing();
    const [stopped] = await Promise.all([stopping, ...captures]);
    assert.equal(stopped.recording, false);
    assert.equal(stopped.sequence, initialState.sequence + totalCaptureCount);
    assert.equal(stopped.captures.length, totalCaptureCount);
    assert.deepEqual(
      stopped.captures.map(({ label }) => label),
      Array.from({ length: totalCaptureCount }, (_, index) => `Queued action ${index + 1}`)
    );
    assert.equal(stopped.completedEvidence.captureCount, totalCaptureCount);
    const drained = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(drained.pendingCaptureCount, 0);
    const manifestDownloadId = fixture.downloadRequests.length;
    assert.ok(
      fixture.downloadLifecycleEvents.indexOf(`complete:${manifestDownloadId}`) <
        fixture.downloadLifecycleEvents.indexOf('screen-stop')
    );
  } finally {
    fixture.releaseOffscreenProcessing();
    await Promise.allSettled([...captures, stopping].filter(Boolean));
    globalThis.chrome = originalChrome;
  }
});

test('defers interim PDF assembly until a capture burst drains', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    const initialState = fixture.storageSnapshot().flowRecorderState;
    await fixture.setStorage({
      flowRecorderState: {
        ...initialState,
        sequence: 4,
        captures: initialState.captures.slice(0, 4)
      }
    });
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    fixture.blockOffscreenProcessing();

    const firstCapture = sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    const secondCapture = sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    await waitForCondition(
      () => fixture.offscreenMessages.length === 1,
      'The first capture did not begin processing.'
    );
    assert.equal(fixture.outputBuildRequests.length, 0);

    fixture.releaseOffscreenProcessing();
    await Promise.all([firstCapture, secondCapture]);
    await waitForCondition(
      () => fixture.outputBuildRequests.length === 1,
      'The deferred interim PDF did not start after captures drained.'
    );
    // Built in the background: no exporter tab or window is opened while recording.
    assert.equal(fixture.exportRequests.length, 0);
    assert.equal(fixture.outputDialogRequests.length, 0);
    await waitForCondition(async () => {
      const state = await sendMessage(messageListener, { type: 'GET_STATE' });
      return state.interimOutput?.captureSequence === 6;
    }, 'The deferred interim PDF did not finish.');
    const completedState = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(completedState.interimOutput.captureCount, 6);
    assert.equal(completedState.interimOutputError, null);
  } finally {
    fixture.releaseOffscreenProcessing();
    globalThis.chrome = originalChrome;
  }
});

for (const incognito of [true, false]) {
  test(`an interim PDF that cannot be built offscreen is built in the worker without a tab (${incognito ? 'incognito' : 'normal window'})`, async () => {
    const originalChrome = globalThis.chrome;
    const fixture = createChrome();
    globalThis.chrome = fixture.chrome;

    try {
      const initialState = fixture.storageSnapshot().flowRecorderState;
      await fixture.setStorage({
        flowRecorderState: { ...initialState, sequence: 4, captures: initialState.captures.slice(0, 4) }
      });
      fixture.setIncognito(incognito);
      fixture.failOutputBuild('offscreen unavailable');
      await loadBackground();
      const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
      await sendMessage(messageListener, { type: 'GET_STATE' });
      await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
      await waitForCondition(
        () => (fixture.storageSnapshot().flowRecorderLog || []).some((line) =>
          line.includes('INTERIM_OUTPUT_BACKGROUND_FAILED')),
        'The background interim failure was not logged.'
      );
      await waitForCondition(
        () => fixture.downloadRequests.some(({ filename, url }) =>
          filename.endsWith('/JShotz-interim.pdf') && url.startsWith('data:application/pdf;base64,')),
        'The worker-built interim PDF was not downloaded.'
      );
      assert.equal(fixture.exportRequests.length, 0, 'no exporter tab is opened');
      const state = await sendMessage(messageListener, { type: 'GET_STATE' });
      assert.equal(state.recording, true);
    } finally {
      globalThis.chrome = originalChrome;
    }
  });
}

test('queues an automatically buffered DevTools visual update', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: true,
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'screen',
          savePng: false
        }
      }
    });

    const rejected = await sendMessage(messageListener, {
      type: 'SCREEN_FRAME_BUFFERED',
      frameId: 'untrusted-frame',
      actionAt: 1200
    });
    assert.deepEqual(rejected, { ok: true, accepted: false });

    const result = await sendMessage(messageListener, {
      type: 'SCREEN_FRAME_BUFFERED',
      source: 'screen-window',
      shareId: 'screen-fixture-0',
      frameId: 'visual-frame-1',
      actionAt: 1234,
      label: 'DevTools panel updated'
    });
    assert.deepEqual(result, { ok: true, accepted: true });

    const pageActivity = await sendMessage(messageListener, { type: 'PAGE_VISUAL_ACTIVITY' });
    assert.deepEqual(pageActivity, { ok: true });
    assert.ok(fixture.screenMessages.some(
      ({ type, durationMs }) => type === 'SCREEN_SUPPRESS_MONITOR' && durationMs === 1000
    ));

    let state;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      state = await sendMessage(messageListener, { type: 'GET_STATE' });
      if (state.captures.at(-1)?.reason === 'devtools-update') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(fixture.screenMessages.some(
      ({ type, frameId }) => type === 'SCREEN_TAKE_BUFFERED' && frameId === 'visual-frame-1'
    ));
    assert.ok(fixture.screenMessages.some(
      ({ type, frameId }) => type === 'SCREEN_FRAME_PROCESSED' && frameId === 'visual-frame-1'
    ));
    assert.equal(fixture.offscreenMessages.at(-1).dataUrl.includes('dmlzdWFsLWZyYW1lLTE='), true);
    assert.equal(state.captures.at(-1).reason, 'devtools-update');
    assert.equal(state.captures.at(-1).label, 'DevTools panel updated');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

for (const surface of ['monitor', 'window']) {
test(`${surface === 'monitor' ? 'labels' : 'does not relabel'} a visual change while the browser is unfocused on a shared ${surface}`, async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  fixture.chrome.windows.getAll = async () => [{ id: 11, focused: false }];
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: true,
        screenDiagnostics: { reason: 'healthy', displaySurface: surface },
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'screen',
          savePng: false
        }
      }
    });

    const result = await sendMessage(messageListener, {
      type: 'SCREEN_FRAME_BUFFERED',
      source: 'screen-window',
      shareId: 'screen-fixture-0',
      frameId: 'excel-frame',
      actionAt: 1234,
      label: 'DevTools panel updated'
    });
    assert.deepEqual(result, { ok: true, accepted: true });

    let state;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      state = await sendMessage(messageListener, { type: 'GET_STATE' });
      if (state.captures.at(-1)?.reason === 'devtools-update') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const otherTitle = 'Other application (browser not in focus)';
    if (surface === 'monitor') {
      assert.equal(state.captures.at(-1).title, otherTitle);
      assert.equal(state.captures.at(-1).url, '(not a browser page)');
      assert.equal(fixture.offscreenMessages.at(-1).titleBar.title, otherTitle);
    } else {
      assert.notEqual(state.captures.at(-1).title, otherTitle);
      assert.notEqual(state.captures.at(-1).url, '(not a browser page)');
    }
  } finally {
    globalThis.chrome = originalChrome;
  }
});
}

test('drops a queued DevTools update after switching to tab mode', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: true,
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'screen',
          savePng: false
        }
      }
    });

    const existingProcessCount = fixture.offscreenMessages.length;
    fixture.blockOffscreenProcessing();
    const blockingCapture = sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    await waitForCondition(
      () => fixture.offscreenMessages.length > existingProcessCount,
      'Blocking capture did not reach image processing'
    );

    const buffered = await sendMessage(messageListener, {
      type: 'SCREEN_FRAME_BUFFERED',
      source: 'screen-window',
      shareId: 'screen-fixture-0',
      frameId: 'stale-visual-frame',
      actionAt: 1234,
      label: 'DevTools panel updated'
    });
    assert.deepEqual(buffered, { ok: true, accepted: true });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'tab'
        }
      }
    });
    fixture.releaseOffscreenProcessing();
    await blockingCapture;
    await waitForCondition(
      () => fixture.screenMessages.some(
        ({ type, frameId }) => type === 'SCREEN_FRAME_PROCESSED' && frameId === 'stale-visual-frame'
      ),
      'Stale buffered frame was not released'
    );

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.notEqual(state.captures.at(-1)?.reason, 'devtools-update');
    assert.equal(fixture.screenMessages.some(
      ({ type, frameId }) => type === 'SCREEN_TAKE_BUFFERED' && frameId === 'stale-visual-frame'
    ), false);
  } finally {
    fixture.releaseOffscreenProcessing();
    globalThis.chrome = originalChrome;
  }
});

test('keeps the shared screen handle when a frame stays blank but the stream is still live', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  fixture.setScreenFrameError('The shared screen frame is blank or unavailable.');
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: true,
        screenShareStatus: 'healthy',
        screenShareId: 'screen-fixture-0',
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'screen',
          savePng: false
        }
      }
    });

    await sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: 'Continue', actionAt: Date.now() },
      { tab: fixture.liveTab }
    );

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.streamActive, true);
    assert.equal(state.screenShareStatus, 'healthy');
    assert.equal(state.screenShareId, 'screen-fixture-0');
    assert.equal(fixture.captureCount(), 1, 'the action is kept from the tab while the screen frame is blank');
    assert.equal(
      fixture.screenMessages.filter(({ type }) => type === 'SCREEN_CAPTURE').length > 1,
      true,
      'expected the blank frame to be retried'
    );

    fixture.setScreenFrameError(null);
    await sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: 'Next', actionAt: Date.now() },
      { tab: fixture.liveTab }
    );
    assert.equal(fixture.captureCount(), 1, 'a healthy screen frame is used again without a tab capture');
    const recovered = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(recovered.screenShareStatus, 'healthy');
    assert.equal(recovered.screenShareId, 'screen-fixture-0');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('keeps the screenshot from the tab and asks for a new share when the screen stream is gone', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  fixture.setScreenFrameError('The shared screen frame is blank or unavailable.');
  fixture.setScreenPingResponse({ ok: false, trackLive: false, healthy: false, shareId: null });
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: true,
        screenShareStatus: 'healthy',
        screenShareId: 'screen-fixture-0',
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'screen',
          savePng: false
        }
      }
    });

    await sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: 'Continue', actionAt: Date.now() },
      { tab: fixture.liveTab }
    );

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.streamActive, false);
    assert.equal(state.screenShareStatus, 'recovery-required');
    assert.equal(state.screenShareId, null);
    assert.equal(state.screenDiagnostics?.reason, 'capture-frame-unavailable');
    assert.equal(state.screenDiagnostics?.shareId, 'screen-fixture-0');
    assert.equal(state.sequence, 41);
    assert.equal(fixture.captureCount(), 1);
    assert.ok(
      fixture.storageSnapshot().flowRecorderLog?.some((line) => /GRAB_PNG #\d+ source=tab-fallback/.test(line)),
      'expected the tab fallback to be logged'
    );
    assert.ok(
      fixture.storageSnapshot().flowRecorderLog?.some((line) => /SCREEN_RECOVERY_REQUIRED/.test(line)),
      'expected the recovery transition to be logged'
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('keeps a manual whole-page capture from the tab while screen recovery is pending', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: false,
        screenShareStatus: 'recovery-required',
        screenShareId: null,
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'screen',
          fullPage: true
        }
      }
    });

    const queued = await sendMessage(messageListener, { type: 'CAPTURE_WHOLE_PAGE' });
    assert.equal(queued.fullPageProgress?.active, true);
    await waitForCondition(async () => {
      const state = await sendMessage(messageListener, { type: 'GET_STATE' });
      return state.fullPageProgress === null;
    }, 'The whole-page capture did not clear its progress state');

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.sequence, 41);
    assert.equal(state.screenShareStatus, 'recovery-required');
    assert.ok(
      fixture.storageSnapshot().flowRecorderLog?.some((line) =>
        /CAPTURE_TAB_FALLBACK #\d+ manual-hotkey: screen share is not confirmed healthy/.test(line)
      )
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('does not move a buffered screen frame under the heading of the page it navigated to', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  let pageReads = 0;
  fixture.setExecuteScriptHandler((details) => {
    if (!String(details.func).includes('const visible')) return undefined;
    pageReads += 1;
    return [{
      result: {
        heading: pageReads === 1 ? 'Sign in page' : 'Verify page',
        title: 'Tab title',
        url: fixture.liveTab.url
      }
    }];
  });
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: true,
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'screen',
          savePng: false
        }
      }
    });

    await sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'field-edited', label: 'Password edited', pageUrl: fixture.liveTab.url, actionAt: Date.now() },
      { tab: fixture.liveTab }
    );

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.captures.at(-1).title, 'Sign in page');
    assert.equal(fixture.offscreenMessages.at(-1).titleBar.title, 'Sign in page');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('records capture exception details in the debug log', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  fixture.setOffscreenProcessFailure(() => new Error('Injected image processing failure.'));
  globalThis.chrome = fixture.chrome;

  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: true,
        tabId: fixture.liveTab.id,
        windowId: fixture.liveTab.windowId,
        sessionId: fixture.sessionId,
        sequence: 0,
        captures: [],
        settings: {
          captureMode: 'tab',
          captureOnClick: true,
          captureOnScroll: true,
          captureApi: false,
          fullPage: false,
          savePng: false,
          savePdf: false
        }
      }
    });
    await loadBackground();

    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const state = await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    assert.equal(state.lastError, 'Capture failed: Injected image processing failure.');
    const log = fixture.storageSnapshot().flowRecorderLog || [];
    assert.ok(log.some((line) =>
      line.includes('ERROR manual: Error: Injected image processing failure.') &&
      line.includes('stack=')
    ));
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('ends an interrupted recording on browser startup without deleting its stored session', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    const initialState = fixture.storageSnapshot().flowRecorderState;
    await fixture.setStorage({
      flowRecorderState: {
        ...initialState,
        interimOutput: {
          sessionId: fixture.sessionId,
          filename: 'JShotz-interim.pdf',
          destination: 'downloads',
          downloadFilename: `flow-captures/${fixture.sessionId}/JShotz-interim.pdf`,
          downloadId: 44,
          captureCount: 40,
          captureSequence: 40,
          updatedAt: '2026-09-15T13:00:00.000Z'
        }
      }
    });
    await loadBackground();
    await fixture.chrome.runtime.onStartup.listeners[0]();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const interrupted = await sendMessage(messageListener, { type: 'GET_STATE' });

    assert.equal(interrupted.recording, false);
    assert.equal(interrupted.paused, false);
    assert.equal(interrupted.tabId, null);
    assert.deepEqual(interrupted.trackedTabIds, []);
    assert.equal(interrupted.captures.length, 40);
    assert.deepEqual(interrupted.completedEvidence && {
      sessionId: interrupted.completedEvidence.sessionId,
      captureCount: interrupted.completedEvidence.captureCount,
      interrupted: interrupted.completedEvidence.interrupted
    }, {
      sessionId: fixture.sessionId,
      captureCount: 40,
      interrupted: true
    });
    assert.deepEqual(interrupted.interruptedRecording && {
      sessionId: interrupted.interruptedRecording.sessionId,
      captureCount: interrupted.interruptedRecording.captureCount
    }, {
      sessionId: fixture.sessionId,
      captureCount: 40
    });
    assert.deepEqual(interrupted.interimOutput && {
      filename: interrupted.interimOutput.filename,
      destination: interrupted.interimOutput.destination,
      downloadId: interrupted.interimOutput.downloadId,
      captureSequence: interrupted.interimOutput.captureSequence
    }, {
      filename: 'JShotz-interim.pdf',
      destination: 'downloads',
      downloadId: 44,
      captureSequence: 40
    });
    assert.equal(interrupted.lastError, null);
    assert.equal(fixture.captureCount(), 0);
    assert.deepEqual(fixture.injectedFiles, []);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('archives browser failures and recorder activities per session, including after a worker reload', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  const decodeReport = (request) => JSON.parse(Buffer.from(request.url.split(',')[1], 'base64').toString('utf8'));

  try {
    await loadBackground();
    let listener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    await sendMessage(listener, { type: 'GET_STATE' });
    const diagnostic = {
      type: 'BROWSER_DIAGNOSTIC',
      detail: {
        kind: 'console-error',
        message: 'Request failed password=secret123 Bearer abc.def.ghi',
        sourceUrl: 'https://example.test/app.js?token=urlsecret',
        line: 27
      }
    };
    await sendMessage(listener, diagnostic, { tab: { ...fixture.liveTab, id: 999 } });
    await sendMessage(listener, diagnostic, { tab: fixture.liveTab, frameId: 0 });
    await fixture.chrome.webRequest.onErrorOccurred.listeners.at(-1)({
      tabId: fixture.liveTab.id, requestId: 'request-7', type: 'xmlhttprequest', method: 'GET',
      url: 'https://example.test/api/orders?token=urlsecret', error: 'net::ERR_CONNECTION_RESET'
    });
    await fixture.chrome.webRequest.onCompleted.listeners.at(-1)({
      tabId: fixture.liveTab.id, requestId: 'request-8', type: 'xmlhttprequest', method: 'GET',
      url: 'https://example.test/api/orders', statusCode: 503
    });
    await fixture.chrome.webNavigation.onErrorOccurred.listeners.at(-1)({
      tabId: fixture.liveTab.id, frameId: 0, url: fixture.liveTab.url, error: 'net::ERR_ABORTED'
    });
    await sendMessage(listener, { type: 'RECORDER_ACTIVITY', activity: 'stop-cancelled' });
    await sendMessage(listener, { type: 'STOP', keepFiles: false, createPdf: false });
    await sendMessage(listener, diagnostic, { tab: fixture.liveTab });

    const newSession = await sendMessage(listener, {
      type: 'START', sessionFolderName: 'Diagnostic flow',
      settings: { captureMode: 'tab', fullPage: false, savePng: false, savePdf: false }
    });
    await loadBackground();
    listener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    const exported = await sendMessage(listener, { type: 'EXPORT_SESSION_LOGS' });
    assert.equal(exported.ok, true);
    assert.equal(exported.sessionCount, 2);
    const report = decodeReport(fixture.downloadRequests.find(({ filename }) => filename === exported.filename));
    const oldSession = report.sessions.find(({ sessionId }) => sessionId === 'session_before_crash');
    assert.equal(oldSession.lines.filter((line) => line.includes('BROWSER_DIAGNOSTIC')).length, 1);
    assert.ok(oldSession.lines.some((line) => line.includes('ERR_CONNECTION_RESET')));
    assert.ok(oldSession.lines.some((line) => line.includes('"status":503')));
    assert.ok(oldSession.lines.some((line) => line.includes('navigation-error')));
    assert.ok(oldSession.lines.some((line) => line.includes('stop-cancelled')));
    assert.ok(oldSession.lines.some((line) => line.includes('ACTIVITY_RESULT type=STOP')));
    assert.ok(!oldSession.lines.join('\n').includes('secret123'));
    assert.ok(!oldSession.lines.join('\n').includes('abc.def.ghi'));
    assert.ok(!oldSession.lines.join('\n').includes('urlsecret'));
    const latest = report.sessions.find(({ sessionId }) => sessionId === newSession.sessionId);
    assert.equal(latest.sessionFolderName, 'Diagnostic_flow');
    assert.ok(latest.lines.some((line) => line.includes('SESSION_START')));
    assert.ok(!latest.lines.some((line) => line.includes('ERR_CONNECTION_RESET')));
    assert.ok(fixture.tabMessages.some(({ message }) => message.type === 'DIAGNOSTIC_HOOK_CONFIG' && !message.enabled));
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('surfaces diagnostic persistence failures without ending the recording', async () => {
  const originalChrome = globalThis.chrome;
  const originalConsoleError = console.error;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  const setStorage = fixture.chrome.storage.local.set.bind(fixture.chrome.storage.local);
  fixture.chrome.storage.local.set = async (patch) => {
    if (Object.keys(patch).some((key) => key.startsWith('flowRecorderDiagnostic'))) throw new Error('Diagnostic storage quota exceeded');
    return setStorage(patch);
  };
  const errors = [];
  console.error = (...args) => errors.push(args.join(' '));

  try {
    await loadBackground();
    const listener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    await sendMessage(listener, { type: 'GET_STATE' });
    await sendMessage(listener, {
      type: 'BROWSER_DIAGNOSTIC', detail: { kind: 'page-error', message: 'Test failure' }
    }, { tab: fixture.liveTab });
    const state = await sendMessage(listener, { type: 'GET_STATE' });
    assert.equal(state.recording, true);
    assert.match(state.diagnosticLogError, /Diagnostic storage quota exceeded/);
    assert.ok(errors.some((line) => line.includes('Diagnostic logging failed')));
  } finally {
    globalThis.chrome = originalChrome;
    console.error = originalConsoleError;
  }
});

test('exports the durable image-processing crash checkpoint after a worker and browser restart without image contents', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  fixture.chrome.runtime.onConnect = createEvent();
  globalThis.chrome = fixture.chrome;
  const dataUrl = `data:image/png;base64,${Buffer.from('private clipboard pixels'.repeat(20)).toString('base64')}`;
  let capture;
  try {
    await loadBackground();
    let listener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    await sendMessage(listener, { type: 'GET_STATE' });
    await sendMessage(listener, {
      type: 'RECORDER_ACTIVITY', activity: 'clipboard-read-start', sessionId: fixture.sessionId,
      dataUrl, clipboardText: 'private clipboard text'
    });
    await sendMessage(listener, {
      type: 'RECORDER_ACTIVITY', activity: 'clipboard-image-ready', sessionId: fixture.sessionId,
      mime: 'image/png', bytes: 24
    });
    await sendMessage(listener, {
      type: 'RECORDER_ACTIVITY', activity: 'clipboard-read-failed', sessionId: fixture.sessionId,
      error: `Decoder rejected ${dataUrl}`
    });
    fixture.blockOffscreenProcessing();
    capture = sendMessage(listener, { type: 'CAPTURE_CLIPBOARD', sessionId: fixture.sessionId, dataUrl });
    await waitForCondition(() => fixture.offscreenMessages.length === 1, 'Image processing did not start');
    const beforeCrash = fixture.storageSnapshot().jshotzDiagnosticCheckpoint;
    assert.equal(beforeCrash.lastOperation.phase, 'image-processing');
    assert.equal(beforeCrash.lastOperation.mode, 'clipboard');
    assert.equal(beforeCrash.lastOperation.captureSequence, 41);
    assert.equal(beforeCrash.lastOperation.originSessionId, fixture.sessionId);
    assert.equal(beforeCrash.lastOperation.inputChars, dataUrl.length);
    assert.equal(beforeCrash.pendingCaptureCount, 1);
    assert.ok(beforeCrash.inFlight.some(({ phase }) => phase === 'image-processing'));
    assert.ok(!JSON.stringify(beforeCrash).includes(dataUrl.split(',')[1]));
    fixture.releaseOffscreenProcessing();
    assert.equal((await capture).error, undefined);
    const finished = fixture.storageSnapshot().jshotzDiagnosticCheckpoint;
    assert.equal(finished.lastOperation.phase, 'image-processed');
    assert.equal(finished.lastOperation.width, 1);
    assert.equal(finished.lastOperation.jpegBase64Chars, 8);
    assert.equal(finished.inFlight.length, 0);

    await fixture.setStorage({ jshotzDiagnosticCheckpoint: beforeCrash });
    await loadBackground();
    await fixture.chrome.runtime.onStartup.listeners.at(-1)();
    listener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    assert.equal((await sendMessage(listener, { type: 'GET_STATE' })).recording, false);
    const exported = await sendMessage(listener, { type: 'EXPORT_SESSION_LOGS' });
    const request = fixture.downloadRequests.find(({ filename }) => filename === exported.filename);
    const report = JSON.parse(Buffer.from(request.url.split(',')[1], 'base64').toString('utf8'));
    assert.deepEqual(report.lastOperationCheckpoint, beforeCrash);
    const logs = report.sessions.flatMap(({ lines }) => lines).join('\n');
    assert.match(logs, /PREVIOUS_WORKER_CHECKPOINT/);
    assert.match(logs, /image-processing/);
    assert.ok(!logs.includes(dataUrl.split(',')[1]));
    assert.ok(!logs.includes(dataUrl.slice(-30)));
    assert.ok(!logs.includes('private clipboard text'));
  } finally {
    fixture.releaseOffscreenProcessing();
    if (capture) await capture;
    globalThis.chrome = originalChrome;
  }
});

test('logs own download completion, delayed security changes, interruption and rejection without unrelated downloads', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  fixture.chrome.runtime.onConnect = createEvent();
  globalThis.chrome = fixture.chrome;
  fixture.chrome.runtime.id = 'jshotz-test';
  fixture.chrome.downloads.onCreated = createEvent();
  const items = new Map();
  let failNextDownload = false;
  const emit = async (event, details) => {
    await Promise.all(event.listeners.map((listener) => listener(details)));
  };
  fixture.chrome.downloads.search = async ({ id } = {}) => items.has(id) ? [items.get(id)] : [];
  fixture.chrome.downloads.download = async (options) => {
    assert.equal(fixture.storageSnapshot().jshotzDiagnosticCheckpoint.lastOperation.phase, 'download-request');
    if (failNextDownload) {
      failNextDownload = false;
      throw new Error('Browser rejected the download');
    }
    fixture.downloadRequests.push(options);
    const id = fixture.downloadRequests.length;
    const item = {
      id, byExtensionId: 'jshotz-test', state: 'in_progress', danger: 'safe',
      filename: `C:\\Downloads\\${options.filename.replace(/\//g, '\\')}`,
      url: options.url, mime: options.filename.endsWith('.png') ? 'image/png' : 'application/json',
      startTime: new Date().toISOString(), totalBytes: 100
    };
    items.set(id, item);
    const { byExtensionId, ...created } = item;
    await emit(fixture.chrome.downloads.onCreated, created);
    if (!options.filename.endsWith('.png')) {
      item.state = 'complete';
      await emit(fixture.chrome.downloads.onChanged, { id, state: { current: 'complete' } });
    }
    return id;
  };
  try {
    await loadBackground();
    let listener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    await sendMessage(listener, { type: 'GET_STATE' });
    const state = fixture.storageSnapshot().flowRecorderState;
    await fixture.setStorage({ flowRecorderState: { ...state, settings: { ...state.settings, savePng: true } } });
    const dataUrl = `data:image/png;base64,${Buffer.from('private clipboard pixels').toString('base64')}`;
    const pasted = await sendMessage(listener, { type: 'CAPTURE_CLIPBOARD', sessionId: fixture.sessionId, dataUrl });
    assert.equal(pasted.error, undefined);
    const id = pasted.captures.at(-1).downloadId;
    assert.ok(fixture.storageSnapshot().jshotzDiagnosticCheckpoint.inFlight.some((operation) => operation.id === id));
    items.get(id).state = 'complete';
    await emit(fixture.chrome.downloads.onChanged, {
      id, state: { current: 'complete' }, fileSize: { current: 100 }, danger: { current: 'safe' }
    });
    assert.ok(!fixture.storageSnapshot().jshotzDiagnosticCheckpoint.inFlight.some((operation) => operation.id === id));

    // Attribution must also work when in-memory download IDs were lost on worker restart.
    await loadBackground();
    listener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    await sendMessage(listener, { type: 'GET_STATE' });
    await fixture.chrome.downloads.onChanged.listeners.at(-1)({
      id, danger: { current: 'deepScannedSafe' }, exists: { current: true }
    });
    const unrelated = { id: 999, byExtensionId: 'another-extension', filename: 'unrelated-private-file.txt' };
    items.set(unrelated.id, unrelated);
    await fixture.chrome.downloads.onCreated.listeners.at(-1)(unrelated);
    await fixture.chrome.downloads.onChanged.listeners.at(-1)({ id: 999, error: { current: 'UNRELATED_PRIVATE_FAILURE' } });
    await fixture.chrome.downloads.onChanged.listeners.at(-1)({ id, bytesReceived: { current: 987654321 } });

    items.set(77, { id: 77, byExtensionId: 'jshotz-test', state: 'in_progress' });
    const output = { type: 'DOWNLOAD_DIAGNOSTIC', requestId: 'evidence', format: 'pdf', filename: 'review.pdf' };
    await sendMessage(listener, { ...output, phase: 'request' });
    await sendMessage(listener, { ...output, phase: 'accepted', downloadId: 77 });
    await fixture.chrome.downloads.onChanged.listeners.at(-1)({
      id: 77, state: { current: 'interrupted' }, error: { current: 'FILE_FAILED' }
    });
    assert.equal(fixture.storageSnapshot().jshotzDiagnosticCheckpoint.lastOperation.phase, 'interrupted');
    assert.ok(!fixture.storageSnapshot().jshotzDiagnosticCheckpoint.inFlight.some(({ id }) => id === 77));
    failNextDownload = true;
    const failed = await sendMessage(listener, { type: 'CAPTURE_CLIPBOARD', sessionId: fixture.sessionId, dataUrl });
    assert.match(failed.error, /Browser rejected the download/);
    assert.equal(failed.recording, true);
    assert.equal(fixture.storageSnapshot().jshotzDiagnosticCheckpoint.lastOperation.phase, 'download-failed');

    const exported = await sendMessage(listener, { type: 'EXPORT_SESSION_LOGS' });
    const request = fixture.downloadRequests.find(({ filename }) => filename === exported.filename);
    const report = JSON.parse(Buffer.from(request.url.split(',')[1], 'base64').toString('utf8'));
    const logs = report.sessions.flatMap(({ lines }) => lines).join('\n');
    assert.match(logs, /DOWNLOAD_EVENT kind=created/);
    assert.match(logs, /deepScannedSafe/);
    assert.match(logs, /FILE_FAILED/);
    assert.ok(!logs.includes('unrelated-private-file'));
    assert.ok(!logs.includes('UNRELATED_PRIVATE_FAILURE'));
    assert.ok(!logs.includes('bytesReceived'));
    assert.ok(!logs.includes(dataUrl.split(',')[1]));
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('reports checkpoint persistence failure and continues recording', async () => {
  const originalChrome = globalThis.chrome;
  const originalConsoleError = console.error;
  const fixture = createChrome();
  fixture.chrome.runtime.onConnect = createEvent();
  globalThis.chrome = fixture.chrome;
  const set = fixture.chrome.storage.local.set.bind(fixture.chrome.storage.local);
  fixture.chrome.storage.local.set = async (patch) => {
    if (Object.hasOwn(patch, 'jshotzDiagnosticCheckpoint')) throw new Error('Checkpoint storage unavailable');
    return set(patch);
  };
  const errors = [];
  console.error = (...args) => errors.push(args.join(' '));
  try {
    await loadBackground();
    const listener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    await sendMessage(listener, { type: 'GET_STATE' });
    await sendMessage(listener, {
      type: 'RECORDER_ACTIVITY', activity: 'clipboard-read-failed', sessionId: fixture.sessionId,
      error: 'NotAllowedError: Clipboard access denied'
    });
    const pasted = await sendMessage(listener, {
      type: 'CAPTURE_CLIPBOARD', sessionId: fixture.sessionId, dataUrl: 'data:image/png;base64,YQ=='
    });
    assert.equal(pasted.error, undefined);
    assert.equal(pasted.recording, true);
    const state = await sendMessage(listener, { type: 'GET_STATE' });
    assert.match(state.diagnosticLogError, /Checkpoint storage unavailable/);
    assert.ok(errors.some((line) => line.includes('Diagnostic logging failed')));
  } finally {
    console.error = originalConsoleError;
    globalThis.chrome = originalChrome;
  }
});

test('continues an interrupted Downloads recording in the same session folder after a browser crash', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  const initialState = fixture.storageSnapshot().flowRecorderState;
  await fixture.setStorage({
    flowRecorderState: { ...initialState, recording: false, sequence: 0, captures: [] }
  });
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const started = await sendMessage(fixture.chrome.runtime.onMessage.listeners.at(-1), {
      type: 'START',
      sessionFolderName: 'Auth flow life',
      settings: { captureMode: 'tab', fullPage: false, savePng: true, savePdf: false }
    });
    assert.equal(started.recording, true);
    assert.deepEqual(
      (({ sessionId, destination, outputFolderName, downloadDirectory }) =>
        ({ sessionId, destination, outputFolderName, downloadDirectory }))(
        fixture.storageSnapshot().jshotzRecoveryAnchor
      ),
      {
        sessionId: started.sessionId,
        destination: 'downloads',
        outputFolderName: null,
        downloadDirectory: 'Jshotz/Auth_flow_life'
      }
    );
    const beforeCrash = await sendMessage(fixture.chrome.runtime.onMessage.listeners.at(-1), { type: 'CAPTURE_NOW' });
    const capturedBeforeCrash = beforeCrash.sequence;
    assert.ok(capturedBeforeCrash >= 2);

    // Browser crash: a fresh service worker starts and the startup handler ends the recording.
    await loadBackground();
    await fixture.chrome.runtime.onStartup.listeners.at(-1)();
    const messageListener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    const interrupted = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(interrupted.recording, false);
    assert.equal(interrupted.interruptedRecording.resumeTarget.destination, 'downloads');
    assert.equal(interrupted.interruptedRecording.resumeTarget.downloadDirectory, 'Jshotz/Auth_flow_life');

    const downloadsBeforeContinue = fixture.downloadRequests.length;
    const continued = await sendMessage(messageListener, {
      type: 'RESUME_FROM_FOLDER',
      settings: { captureMode: 'tab', fullPage: false, savePng: true, savePdf: false }
    });
    assert.equal(continued.recording, true);
    assert.equal(continued.lastError, null);
    assert.equal(continued.sessionId, started.sessionId);
    assert.equal(continued.sessionFolderName, 'Auth_flow_life');
    assert.equal(continued.outputFolder, null);
    assert.equal(continued.interruptedRecording, null);
    assert.equal(continued.sequence, capturedBeforeCrash + 1);
    assert.equal(continued.captures.length, capturedBeforeCrash + 1);

    const newImages = fixture.downloadRequests
      .slice(downloadsBeforeContinue)
      .filter(({ filename }) => filename.endsWith('.png'));
    assert.equal(newImages.length, 1);
    assert.ok(newImages[0].filename.startsWith('Jshotz/Auth_flow_life/'));
    assert.match(newImages[0].filename.split('/').pop(), new RegExp(`^${String(capturedBeforeCrash + 1).padStart(3, '0')}_`));

    const stopped = await sendMessage(messageListener, { type: 'STOP', keepFiles: true, createPdf: false });
    assert.equal(stopped.recording, false);
    const manifestRequest = fixture.downloadRequests
      .filter(({ filename }) => filename === 'Jshotz/Auth_flow_life/flow-manifest.json')
      .at(-1);
    const manifest = JSON.parse(Buffer.from(manifestRequest.url.split(',')[1], 'base64').toString('utf8'));
    assert.equal(manifest.sessionId, started.sessionId);
    assert.deepEqual(
      manifest.screenshots.map((capture) => capture.sequence),
      Array.from({ length: capturedBeforeCrash + 1 }, (_, index) => index + 1)
    );
    const exported = await sendMessage(messageListener, { type: 'EXPORT_SESSION_LOGS' });
    assert.equal(exported.ok, true);
    assert.equal(exported.sessionCount, 1);
    const reportRequest = fixture.downloadRequests.find(({ filename }) => filename === exported.filename);
    const report = JSON.parse(Buffer.from(reportRequest.url.split(',')[1], 'base64').toString('utf8'));
    assert.equal(report.sessions[0].sessionId, started.sessionId);
    assert.ok(report.sessions[0].lines.some((line) => line.includes('SESSION_START')));
    assert.ok(report.sessions[0].lines.some((line) => line.includes('SESSION_INTERRUPTED')));
    assert.ok(report.sessions[0].lines.some((line) => line.includes('SESSION_CONTINUED_AFTER_RESTART')));
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('Continue recording resumes a stopped Downloads recording in its own session folder', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  const initialState = fixture.storageSnapshot().flowRecorderState;
  await fixture.setStorage({
    flowRecorderState: { ...initialState, recording: false, sequence: 0, captures: [] }
  });
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const listener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    const settings = { captureMode: 'tab', fullPage: false, savePng: true, savePdf: false };
    const started = await sendMessage(listener, { type: 'START', sessionFolderName: 'Stopped flow', settings });
    const beforeStop = (await sendMessage(listener, { type: 'CAPTURE_NOW' })).sequence;
    const stopped = await sendMessage(listener, { type: 'STOP', keepFiles: true, createPdf: false });
    assert.equal(stopped.recording, false);
    assert.equal(stopped.completedEvidence.downloadDirectory, 'Jshotz/Stopped_flow');

    const downloadsBeforeContinue = fixture.downloadRequests.length;
    const continued = await sendMessage(listener, { type: 'RESUME_FROM_FOLDER', settings });
    assert.equal(continued.recording, true);
    assert.equal(continued.lastError, null);
    assert.equal(continued.sessionId, started.sessionId);
    assert.equal(continued.sessionFolderName, 'Stopped_flow');
    assert.equal(continued.outputFolder, null);
    assert.equal(continued.completedEvidence, null);
    assert.equal(continued.sequence, beforeStop + 1);
    const newImages = fixture.downloadRequests
      .slice(downloadsBeforeContinue)
      .filter(({ filename }) => filename.endsWith('.png'));
    assert.equal(newImages.length, 1);
    assert.ok(newImages[0].filename.startsWith('Jshotz/Stopped_flow/'));
    await sendMessage(listener, { type: 'STOP', keepFiles: true, createPdf: false });
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('continues an interrupted folder recording only in its original capture folder', async () => {
  const originalChrome = globalThis.chrome;
  const originalIndexedDb = globalThis.indexedDB;
  const fixture = createChrome();
  const folder = createResumeFolder();
  const otherFolder = createResumeFolder({ withPreviousCapture: false });
  otherFolder.directoryHandle.name = 'Unrelated captures';
  globalThis.chrome = fixture.chrome;
  globalThis.indexedDB = createIndexedDb();
  const settings = { captureMode: 'tab', fullPage: false, savePng: true, savePdf: false };

  try {
    await fixture.setStorage({
      flowRecorderState: { ...fixture.storageSnapshot().flowRecorderState, recording: false, sequence: 0, captures: [] }
    });
    await saveCaptureFolder(folder.directoryHandle);
    await loadBackground();
    const resumed = await sendMessage(fixture.chrome.runtime.onMessage.listeners.at(-1), {
      type: 'RESUME_FROM_FOLDER',
      settings
    });
    assert.equal(resumed.recording, true);
    assert.equal(resumed.sequence, 2);
    assert.equal(resumed.sessionFolderName, 'session_before_crash');
    assert.equal(fixture.storageSnapshot().jshotzRecoveryAnchor.outputFolderName, 'session_before_crash');

    await loadBackground();
    await fixture.chrome.runtime.onStartup.listeners.at(-1)();
    const messageListener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    const interrupted = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(interrupted.recording, false);
    assert.equal(interrupted.interruptedRecording.resumeTarget.outputFolderName, 'session_before_crash');
    assert.equal(interrupted.completedEvidence.outputFolderName, 'session_before_crash');

    // A different remembered folder must never receive the interrupted flow.
    await saveCaptureFolder(otherFolder.directoryHandle);
    const refused = await sendMessage(messageListener, { type: 'RESUME_FROM_FOLDER', settings });
    assert.equal(refused.recording, false);
    assert.match(refused.lastError, /original "session_before_crash" capture folder/);
    assert.equal(refused.interruptedRecording.sessionId, resumed.sessionId);
    assert.equal(otherFolder.written.size, 0);

    // Re-granting the original folder keeps the interrupted session instead of starting over.
    await saveCaptureFolder(folder.directoryHandle);
    const prepared = await sendMessage(messageListener, { type: 'PREPARE_RESUME_FROM_FOLDER' });
    assert.equal(prepared.sessionId, resumed.sessionId);
    assert.equal(prepared.interruptedRecording.sessionId, resumed.sessionId);

    const continued = await sendMessage(messageListener, { type: 'RESUME_FROM_FOLDER', settings });
    assert.equal(continued.recording, true);
    assert.equal(continued.lastError, null);
    assert.equal(continued.sessionId, resumed.sessionId);
    assert.deepEqual(continued.outputFolder, { name: 'session_before_crash' });
    assert.equal(continued.sequence, 3);
    assert.ok([...folder.written.keys()].some((name) => /^003_.*\.png$/.test(name)));
    assert.equal(fixture.downloadRequests.filter(({ filename }) => filename.endsWith('.png')).length, 0);

    await sendMessage(messageListener, { type: 'STOP', keepFiles: true, createPdf: false });
    const manifest = JSON.parse(folder.written.get('flow-manifest.json'));
    assert.deepEqual(manifest.screenshots.map((capture) => capture.sequence), [1, 2, 3]);
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.indexedDB = originalIndexedDb;
  }
});

test('reasserts hidden download UI immediately before each automatic screenshot download', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { savePng: true } });
    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });

    const screenshotDownloadIndex = fixture.downloadActivity.findIndex(
      (event) => event.type === 'download' && event.filename.endsWith('.png')
    );
    assert.ok(screenshotDownloadIndex > 0);
    assert.deepEqual(fixture.downloadActivity[screenshotDownloadIndex - 1], {
      type: 'ui',
      enabled: false
    });
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('keeps action time and recorder attribution outside captured image pixels', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { stampTimestamp: true } });
    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });

    const processed = fixture.offscreenMessages.at(-1);
    assert.equal(Object.hasOwn(processed, 'stampText'), false);
    assert.equal(Object.hasOwn(processed, 'watermarkText'), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('waits for the rendered page before capturing a title-driven SPA transition', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  fixture.setRenderSettlePending(true);
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    fixture.liveTab.title = 'ArchRunway Dashboard';

    const titleChanged = fixture.chrome.tabs.onUpdated.listeners[0](fixture.liveTab.id, {
      title: 'ArchRunway Dashboard'
    });
    await fixture.waitForRenderSettle();

    assert.equal(fixture.captureCount(), 0);
    assert.deepEqual(fixture.captureTimeline(), ['render-settle-start']);

    fixture.resolveRenderSettle();
    await titleChanged;

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.recording, true);
    assert.equal(state.sequence, 41);
    assert.equal(fixture.captureCount(), 1);
    assert.deepEqual(fixture.captureTimeline(), [
      'render-settle-start',
      'render-settle-complete',
      'capture-visible-tab'
    ]);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('skips a stale title change instead of labeling a later page with it', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  fixture.setRenderSettlePending(true);
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });

    fixture.liveTab.title = 'Account overview';
    const titleChanged = fixture.chrome.tabs.onUpdated.listeners[0](fixture.liveTab.id, {
      title: 'Account overview'
    });
    await fixture.waitForRenderSettle();

    fixture.liveTab.title = 'Security settings';
    fixture.liveTab.url = 'https://example.test/security';
    fixture.resolveRenderSettle();
    await titleChanged;

    let state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.sequence, 40);
    assert.equal(fixture.captureCount(), 0);

    fixture.setRenderSettlePending(false);
    await fixture.chrome.tabs.onUpdated.listeners[0](fixture.liveTab.id, {
      title: 'Security settings'
    });

    state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.sequence, 41);
    assert.equal(state.captures.at(-1).title, 'Security settings');
    assert.equal(state.captures.at(-1).url, 'https://example.test/security');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('captures a same-URL title change while an action screenshot is still processing', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  let actionCapture;
  let titleCapture;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    fixture.blockOffscreenProcessing();

    actionCapture = sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: 'Open account summary' },
      { tab: fixture.liveTab }
    );
    for (let attempt = 0; attempt < 100 && fixture.offscreenMessages.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(fixture.offscreenMessages.length, 1);

    fixture.liveTab.title = 'Account summary';
    titleCapture = fixture.chrome.tabs.onUpdated.listeners[0](fixture.liveTab.id, {
      title: fixture.liveTab.title
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fixture.offscreenMessages.length, 1);

    fixture.releaseOffscreenProcessing();
    await Promise.all([actionCapture, titleCapture]);

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.sequence, 42);
    assert.equal(state.captures.at(-1).reason, 'title-change');
    assert.equal(state.captures.at(-1).title, 'Account summary');
    assert.equal(state.captures.at(-1).url, fixture.liveTab.url);
  } finally {
    fixture.releaseOffscreenProcessing();
    await Promise.allSettled([actionCapture, titleCapture].filter(Boolean));
    globalThis.chrome = originalChrome;
  }
});

test('captures a navigation link from the page it was clicked on', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  fixture.setRenderSettlePending(true);
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    const actionAt = Date.UTC(2026, 8, 15, 13, 6, 10);
    const sourceUrl = fixture.liveTab.url;

    // The link step is evidence of the click, so its frame is grabbed at once, before the
    // destination renders; the destination is recorded by its own navigation capture.
    await sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'link', label: 'Privacy and security', actionAt, pageUrl: sourceUrl },
      { tab: fixture.liveTab }
    );

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.sequence, 41);
    assert.equal(fixture.captureCount(), 1);
    assert.equal(state.captures.at(-1).reason, 'link');
    assert.equal(state.captures.at(-1).url, sourceUrl);
    assert.equal(state.captures.at(-1).actionAt, new Date(actionAt).toISOString());
    assert.deepEqual(fixture.captureTimeline(), ['capture-visible-tab']);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('uses the last frame of the clicked page when a link navigated before its grab', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    const sourceUrl = fixture.liveTab.url;

    await sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: 'Open menu', pageUrl: sourceUrl },
      { tab: fixture.liveTab }
    );
    assert.equal(fixture.captureCount(), 1);

    fixture.liveTab.title = 'Privacy and security';
    fixture.liveTab.url = 'https://example.test/privacy';
    await sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'link', label: 'Privacy and security', pageUrl: sourceUrl },
      { tab: fixture.liveTab }
    );

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(fixture.captureCount(), 1);
    assert.equal(state.captures.at(-1).reason, 'link');
    assert.equal(state.captures.at(-1).url, sourceUrl);
    assert.ok(
      fixture.storageSnapshot().flowRecorderLog.some((line) =>
        line.includes('BUFFER_FALLBACK_LAST_FRAME reason=link why=page-replaced')
      )
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('releases the screen frame of a click that opened a dialog', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: true,
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'screen',
          savePng: false,
          savePdf: false
        }
      }
    });
    const actionAt = Date.now();
    const pending = sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: 'Delete', actionAt, dialogGrace: true },
      { tab: fixture.liveTab }
    );
    await new Promise((resolve) => setImmediate(resolve));
    await sendMessage(messageListener, { type: 'CANCEL_ACTION', actionAt, label: 'Delete' }, { tab: fixture.liveTab });
    await pending;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const log = fixture.storageSnapshot().flowRecorderLog || [];
      if (log.some((line) => line.includes('SCREEN_FRAME_DISCARDED click'))) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const buffered = fixture.screenMessages.find(({ type }) => type === 'SCREEN_BUFFER_CAPTURE');
    assert.ok(buffered);
    assert.equal(fixture.screenMessages.filter(({ type }) => type === 'SCREEN_TAKE_BUFFERED').length, 0);
    const discarded = fixture.screenMessages.filter(({ type }) => type === 'SCREEN_DISCARD_BUFFERED');
    assert.equal(discarded.length, 1);
    assert.match(discarded[0].frameId, /^frame-/);
    assert.ok(
      fixture.storageSnapshot().flowRecorderLog.some((line) => line.includes('SCREEN_FRAME_DISCARDED click'))
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('captures a navigation link from the clicked page in API mode', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { captureMode: 'api' } });
    const sourceUrl = fixture.liveTab.url;
    await sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: 'Open menu', pageUrl: sourceUrl },
      { tab: fixture.liveTab }
    );
    const before = fixture.captureCount();

    fixture.liveTab.title = 'Privacy and security';
    fixture.liveTab.url = 'https://example.test/privacy';
    await sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'link', label: 'Privacy and security', pageUrl: sourceUrl },
      { tab: fixture.liveTab }
    );

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(fixture.captureCount(), before);
    assert.equal(state.captures.at(-1).reason, 'link');
    assert.equal(state.captures.at(-1).url, sourceUrl);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('captures committed URL-bar navigation but ignores a late page completion', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });

    await fixture.chrome.webNavigation.onCompleted.listeners[0]?.({
      tabId: fixture.liveTab.id,
      frameId: 0,
      url: fixture.liveTab.url
    });
    assert.equal(fixture.captureCount(), 0);

    fixture.liveTab.title = 'Retirement news';
    fixture.liveTab.url = 'https://example.test/news';
    await fixture.chrome.webNavigation.onCommitted.listeners[0]({
      tabId: fixture.liveTab.id,
      frameId: 0,
      url: fixture.liveTab.url
    });

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(fixture.captureCount(), 1);
    assert.equal(state.captures.at(-1).reason, 'navigation');
    assert.equal(state.captures.at(-1).url, 'https://example.test/news');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('coalesces a navigation title update into its committed navigation capture', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  fixture.setRenderSettlePending(true);
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    fixture.liveTab.title = 'Latest news';
    fixture.liveTab.url = 'https://example.test/latest-news';

    const navigation = fixture.chrome.webNavigation.onCommitted.listeners[0]({
      tabId: fixture.liveTab.id,
      frameId: 0,
      url: fixture.liveTab.url
    });
    await fixture.waitForRenderSettle();
    await fixture.chrome.tabs.onUpdated.listeners[0](fixture.liveTab.id, { title: fixture.liveTab.title });
    fixture.resolveRenderSettle();
    await navigation;

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(fixture.captureCount(), 1);
    assert.equal(state.sequence, 41);
    assert.equal(state.captures.at(-1).reason, 'navigation');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('queues a settled navigation follow-up for a pending regular click capture', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  let visibleCaptureCount = 0;
  fixture.chrome.tabs.captureVisibleTab = async () => {
    visibleCaptureCount += 1;
    return `data:image/png;base64,${Buffer.from(`frame-of-${fixture.liveTab.url}`).toString('base64')}`;
  };

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });

    const clickCapture = sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: 'Continue', actionAt: Date.now() },
      { tab: fixture.liveTab }
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    fixture.liveTab.title = 'Confirmation';
    fixture.liveTab.url = 'https://example.test/confirmation';
    const navigation = fixture.chrome.webNavigation.onCommitted.listeners[0]({
      tabId: fixture.liveTab.id,
      frameId: 0,
      url: fixture.liveTab.url
    });
    await Promise.all([clickCapture, navigation]);

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(visibleCaptureCount, 2);
    // The click keeps the page it was performed on; the landing page becomes its own step.
    assert.equal(state.sequence, 42);
    assert.deepEqual(
      state.captures.slice(-2).map(({ reason, url }) => ({ reason, url })),
      [
        { reason: 'click', url: 'https://example.test/recovered' },
        { reason: 'navigation', url: 'https://example.test/confirmation' }
      ]
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('captures a slow redirected landing page after the action frame is saved', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  let visibleCaptureCount = 0;
  fixture.chrome.tabs.captureVisibleTab = async () => {
    visibleCaptureCount += 1;
    return `data:image/png;base64,${Buffer.from(fixture.liveTab.url).toString('base64')}`;
  };
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });

    await sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: 'Sign in', actionAt: Date.now() },
      { tab: fixture.liveTab }
    );
    const afterAction = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(afterAction.sequence, 41);
    assert.equal(afterAction.captures.at(-1).url, 'https://example.test/recovered');

    fixture.liveTab.title = 'Landing page';
    fixture.liveTab.url = 'https://landing.example.test/home';
    await fixture.chrome.webNavigation.onCommitted.listeners[0]({
      tabId: fixture.liveTab.id,
      frameId: 0,
      url: fixture.liveTab.url,
      transitionType: 'link',
      transitionQualifiers: ['server_redirect']
    });

    const landed = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(landed.sequence, 42);
    assert.equal(landed.captures.at(-1).reason, 'navigation');
    assert.equal(landed.captures.at(-1).url, 'https://landing.example.test/home');
    assert.equal(visibleCaptureCount, 2);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

// Captures are queued, so a burst of actions is processed well after the page has moved on.
for (const { reason, label } of [
  { reason: 'click', label: 'Sign in' },
  { reason: 'field-edited', label: 'username edited' },
  { reason: 'toggle', label: 'sms = checked' }
]) {
  test(`illustrates a queued ${reason} step with the page the user acted on`, async () => {
    const originalChrome = globalThis.chrome;
    const fixture = createChrome();
    globalThis.chrome = fixture.chrome;
    const actionUrl = fixture.liveTab.url;
    let bufferedFrames = 0;
    let queued = [];

    try {
      fixture.chrome.tabs.captureVisibleTab = async () => {
        bufferedFrames += 1;
        return `data:image/png;base64,${Buffer.from(`frame-of-${fixture.liveTab.url}`).toString('base64')}`;
      };
      await loadBackground();
      const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
      await sendMessage(messageListener, { type: 'GET_STATE' });
      fixture.blockOffscreenProcessing();

      queued = [
        sendMessage(
          messageListener,
          { type: 'CLICK_CAPTURE', reason: 'click', label: 'Earlier step', actionAt: Date.now() },
          { tab: fixture.liveTab }
        ),
        sendMessage(
          messageListener,
          { type: 'CLICK_CAPTURE', reason, label, actionAt: Date.now() + 1 },
          { tab: fixture.liveTab }
        )
      ];

      await waitForCondition(() => bufferedFrames === 2, 'Both action frames were not buffered.');
      // The queue is still draining when the submitted action lands on the next page.
      fixture.liveTab.url = 'https://example.test/next-step';
      fixture.liveTab.title = 'Next step';
      fixture.releaseOffscreenProcessing();
      await Promise.all(queued);

      assert.equal(
        Buffer.from(fixture.offscreenMessages.at(-1).dataUrl.split(',')[1], 'base64').toString(),
        `frame-of-${actionUrl}`
      );
      const state = await sendMessage(messageListener, { type: 'GET_STATE' });
      assert.deepEqual(
        state.captures.slice(-2).map(({ reason: storedReason, label: storedLabel, url, title }) =>
          ({ reason: storedReason, label: storedLabel, url, title })),
        [
          { reason: 'click', label: 'Earlier step', url: actionUrl, title: 'Recovered page' },
          { reason, label, url: actionUrl, title: 'Recovered page' }
        ]
      );
    } finally {
      fixture.releaseOffscreenProcessing();
      await Promise.allSettled(queued);
      globalThis.chrome = originalChrome;
    }
  });
}

test('gives every action in a burst its own frame without waiting on the page', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  const actions = [
    { reason: 'field-edited', label: 'username edited' },
    { reason: 'click', label: 'Continue' },
    { reason: 'field-edited', label: 'code edited' },
    { reason: 'toggle', label: 'sms = checked' },
    { reason: 'click', label: 'Verify' },
    { reason: 'field-edited', label: 'password edited' }
  ];
  let screen = 0;
  let queued = [];

  try {
    // Each action happens on a different screen of the same single-page flow.
    fixture.chrome.tabs.captureVisibleTab = async () => {
      screen += 1;
      return `data:image/png;base64,${Buffer.from(`screen-${screen}`).toString('base64')}`;
    };
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });

    queued = actions.map(({ reason, label }, index) => sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason, label, actionAt: (index + 1) * 1000 },
      { tab: fixture.liveTab }
    ));
    await Promise.all(queued);

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.deepEqual(
      state.captures.slice(-actions.length).map(({ label }) => label),
      actions.map(({ label }) => label)
    );
    // Distinct frames, in action order: no step reuses another step's screenshot.
    assert.deepEqual(
      fixture.offscreenMessages.map(({ dataUrl }) =>
        Buffer.from(dataUrl.split(',')[1], 'base64').toString()
      ),
      actions.map((_, index) => `screen-${index + 1}`)
    );
    assert.equal(fixture.captureTimeline().includes('render-settle-start'), false);
  } finally {
    await Promise.allSettled(queued);
    globalThis.chrome = originalChrome;
  }
});

test('uses post-render live screen frames for redirected landing pages', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: true,
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'screen',
          savePng: false
        }
      }
    });

    await sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: 'Continue', actionAt: Date.now() },
      { tab: fixture.liveTab }
    );
    fixture.liveTab.title = 'Redirected landing';
    fixture.liveTab.url = 'https://landing.example.test/redirected';
    await fixture.chrome.webNavigation.onCommitted.listeners[0]({
      tabId: fixture.liveTab.id,
      frameId: 0,
      url: fixture.liveTab.url,
      transitionType: 'link',
      transitionQualifiers: ['server_redirect']
    });

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.captures.at(-1).reason, 'navigation');
    assert.equal(state.captures.at(-1).url, fixture.liveTab.url);
    assert.equal(
      fixture.screenMessages.filter(({ type }) => type === 'SCREEN_BUFFER_CAPTURE').length,
      1
    );
    assert.equal(
      fixture.screenMessages.filter(({ type }) => type === 'SCREEN_CAPTURE').length,
      2
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('captures only the final landing page in an API-mode redirect chain', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  fixture.chrome.tabs.captureVisibleTab = async () =>
    `data:image/png;base64,${Buffer.from(fixture.liveTab.url).toString('base64')}`;
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'api',
          captureApi: true,
          savePng: false
        }
      }
    });

    fixture.liveTab.title = 'Authorizing';
    fixture.liveTab.url = 'https://example.test/authorize';
    const authorize = fixture.chrome.webNavigation.onCommitted.listeners[0]({
      tabId: fixture.liveTab.id,
      frameId: 0,
      url: fixture.liveTab.url,
      transitionType: 'link',
      transitionQualifiers: ['server_redirect']
    });
    fixture.liveTab.title = 'Plan home';
    fixture.liveTab.url = 'https://landing.example.test/plan-home';
    const landing = fixture.chrome.webNavigation.onCommitted.listeners[0]({
      tabId: fixture.liveTab.id,
      frameId: 0,
      url: fixture.liveTab.url,
      transitionType: 'link',
      transitionQualifiers: ['server_redirect']
    });
    await Promise.all([authorize, landing]);

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.sequence, 41);
    assert.equal(state.captures.at(-1).mode, 'api');
    assert.equal(state.captures.at(-1).reason, 'navigation');
    assert.equal(state.captures.at(-1).url, 'https://landing.example.test/plan-home');
    assert.ok(
      fixture.storageSnapshot().flowRecorderLog.some((line) =>
        /CAPTURE_(SKIPPED_STALE|SUPERSEDED) #\d+ navigation/.test(line) && line.includes('/authorize')
      )
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('captures a snapshot of an endless redirect loop instead of superseding every hop', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  fixture.chrome.tabs.captureVisibleTab = async () =>
    `data:image/png;base64,${Buffer.from(fixture.liveTab.url).toString('base64')}`;
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { captureMode: 'api' } });

    const hops = [];
    let path = '/auth/error';
    for (let hop = 0; hop < 12; hop += 1) {
      path += '/auth/error';
      fixture.liveTab.title = 'Error';
      fixture.liveTab.url = `https://example.test${path}`;
      hops.push(fixture.chrome.webNavigation.onCommitted.listeners[0]({
        tabId: fixture.liveTab.id,
        frameId: 0,
        url: fixture.liveTab.url,
        transitionType: 'link',
        transitionQualifiers: ['client_redirect']
      }));
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    await Promise.all(hops);

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.ok(state.sequence >= 41, `expected a capture of the loop, sequence=${state.sequence}`);
    assert.ok(state.captures.some((capture) => String(capture.url || '').includes('/auth/error/auth/error')));
    assert.ok(
      fixture.storageSnapshot().flowRecorderLog.some((line) => line.includes('TRANSITION_LOOP_SNAPSHOT'))
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('API mode puts the complete request and response headers in the API table row', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { captureMode: 'api' } });

    const url = 'https://example.test/api/send-code';
    for (const listener of fixture.chrome.webRequest.onBeforeSendHeaders.listeners) {
      listener({
        tabId: fixture.liveTab.id,
        requestId: 'req-1',
        method: 'POST',
        url,
        requestHeaders: [
          { name: 'Origin', value: 'https://example.test' },
          { name: 'Cookie', value: 'session=abc' },
          { name: 'User-Agent', value: 'Test/1.0' }
        ]
      });
    }
    for (const listener of fixture.chrome.webRequest.onHeadersReceived.listeners) {
      listener({
        requestId: 'req-1',
        statusLine: 'HTTP/1.1 200 OK',
        responseHeaders: [
          { name: 'Content-Type', value: 'application/json' },
          { name: 'Set-Cookie', value: 'session=new; HttpOnly' }
        ]
      });
    }
    await sendMessage(
      messageListener,
      {
        type: 'API_CAPTURE',
        detail: {
          outcome: 'success',
          url,
          method: 'POST',
          status: 200,
          payload: '{"to":"a@b.test"}',
          body: '{"sent":true}',
          requestHeaders: 'content-type: application/json',
          responseHeaders: 'content-type: application/json'
        }
      },
      { tab: fixture.liveTab, url: fixture.liveTab.url }
    );
    await sendMessage(messageListener, { type: 'CLICK_CAPTURE', reason: 'click', label: 'Send code' }, {
      tab: fixture.liveTab
    });
    await waitForCondition(
      () => fixture.offscreenMessages.some((message) => message.apiRows?.length),
      'The API rows never reached image processing.'
    );
    const row = fixture.offscreenMessages.find((message) => message.apiRows?.length).apiRows[0];
    assert.match(row.headers, /Request headers:/);
    assert.match(row.headers, /Cookie: session=abc/);
    assert.match(row.headers, /User-Agent: Test\/1\.0/);
    assert.match(row.headers, /Response headers:\nHTTP\/1\.1 200 OK/);
    assert.match(row.headers, /Set-Cookie: session=new; HttpOnly/);
    assert.equal(row.payload, '{"to":"a@b.test"}');
    assert.equal(row.response, '{"sent":true}');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('API mode attaches page API calls to the next capture', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { captureMode: 'api' } });

    const response = await sendMessage(
      messageListener,
      {
        type: 'API_CAPTURE',
        detail: {
          outcome: 'success',
          url: 'https://example.test/api/send-code',
          method: 'POST',
          status: 200,
          payload: '{}',
          body: '{"sent":true}'
        }
      },
      { tab: fixture.liveTab, url: fixture.liveTab.url }
    );
    assert.equal(response?.ok, true);
    assert.equal((await sendMessage(messageListener, { type: 'GET_STATE' })).apiSeen, 1);

    await sendMessage(messageListener, { type: 'CLICK_CAPTURE', reason: 'click', label: 'Send code' }, {
      tab: fixture.liveTab
    });
    let last;
    for (let attempt = 0; attempt < 40 && !last; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      last = (await sendMessage(messageListener, { type: 'GET_STATE' })).captures.find(
        (capture) => capture.label === 'Send code'
      );
    }
    assert.ok(last, 'click capture was stored');
    assert.equal(last.mode, 'api');
    assert.equal(last.apiCalls, 1);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('marks unhealthy or lost screen streams unavailable and restores them after sharing resumes', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: true,
        screenWindowId: 77,
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'screen'
        }
      }
    });

    fixture.setScreenPingResponse({ ok: true, trackLive: true, healthy: false, shareId: 'screen-fixture-0' });
    const softUnhealthy = await sendMessage(messageListener, {
      type: 'SCREEN_UNHEALTHY',
      source: 'screen-window',
      shareId: 'screen-fixture-0',
      diagnostics: { reason: 'unhealthy-sample-limit', video: { width: 1920, height: 1080 } }
    });
    assert.deepEqual(softUnhealthy, { ok: true, accepted: true });
    let state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.streamActive, true, 'a live stream must stay confirmed through an unhealthy sample');
    assert.equal(state.screenShareId, 'screen-fixture-0');

    fixture.setScreenPingResponse({ ok: true, trackLive: false, healthy: false, shareId: 'screen-fixture-0' });
    const unhealthy = await sendMessage(messageListener, {
      type: 'SCREEN_UNHEALTHY',
      source: 'screen-window',
      shareId: 'screen-fixture-0',
      diagnostics: { reason: 'unhealthy-sample-limit', video: { width: 1920, height: 1080 } }
    });
    fixture.setScreenPingResponse(null);
    assert.deepEqual(unhealthy, { ok: true, accepted: true });
    state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.streamActive, false);
    assert.equal(state.screenShareStatus, 'recovery-required');
    assert.equal(state.screenDiagnostics.reason, 'unhealthy-sample-limit');
    assert.match(state.lastError, /blank or incomplete/);
    assert.deepEqual(fixture.windowUpdates.at(-1), {
      windowId: 77,
      changes: { state: 'normal', focused: true }
    });

    const staleReadyAfterUnhealthy = await sendMessage(messageListener, {
      type: 'SCREEN_READY',
      source: 'screen-window',
      displaySurface: 'monitor'
    });
    assert.deepEqual(staleReadyAfterUnhealthy, { ok: true, accepted: false });

    const readyAfterUnhealthy = await sendMessage(messageListener, {
      type: 'SCREEN_READY',
      source: 'screen-window',
      healthy: true,
      shareId: 'fresh-after-unhealthy',
      displaySurface: 'monitor',
      diagnostics: { reason: 'healthy', video: { width: 1920, height: 1080 } }
    });
    assert.deepEqual(readyAfterUnhealthy, { ok: true, accepted: true });

    const staleEnded = await sendMessage(messageListener, {
      type: 'SCREEN_ENDED',
      source: 'screen-window',
      shareId: 'screen-fixture-0',
      diagnostics: { reason: 'track-ended', shareId: 'screen-fixture-0' }
    });
    assert.deepEqual(staleEnded, { ok: true, accepted: false });
    let healthyState = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(healthyState.streamActive, true);
    assert.equal(healthyState.screenShareStatus, 'healthy');
    assert.equal(healthyState.screenShareId, 'fresh-after-unhealthy');

    const staleUnhealthy = await sendMessage(messageListener, {
      type: 'SCREEN_UNHEALTHY',
      source: 'screen-window',
      shareId: 'screen-fixture-0',
      diagnostics: { reason: 'unhealthy-sample-limit', shareId: 'screen-fixture-0' }
    });
    assert.deepEqual(staleUnhealthy, { ok: true, accepted: false });
    healthyState = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(healthyState.screenShareStatus, 'healthy');
    assert.equal(healthyState.screenShareId, 'fresh-after-unhealthy');

    const ended = await sendMessage(messageListener, {
      type: 'SCREEN_ENDED',
      source: 'screen-window',
      shareId: 'fresh-after-unhealthy',
      diagnostics: { reason: 'track-ended' }
    });
    assert.deepEqual(ended, { ok: true, accepted: true });
    state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.streamActive, false);
    assert.match(state.lastError, /Screen sharing stopped/);
    assert.deepEqual(fixture.windowUpdates.at(-1), {
      windowId: 77,
      changes: { state: 'normal', focused: true }
    });

    const ready = await sendMessage(messageListener, {
      type: 'SCREEN_READY',
      source: 'screen-window',
      healthy: true,
      shareId: 'fresh-after-ended',
      displaySurface: 'monitor',
      diagnostics: { reason: 'healthy', video: { width: 1920, height: 1080 } }
    });
    assert.deepEqual(ready, { ok: true, accepted: true });
    state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.streamActive, true);
    assert.equal(state.lastError, null);
    assert.deepEqual(fixture.windowUpdates.at(-1), {
      windowId: 77,
      changes: { state: 'minimized' }
    });
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('alerts when the helper rejects a fresh pick (e.g. a Chrome tab) before any share is confirmed', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  const notifications = [];
  fixture.chrome.notifications = {
    async create(id, options) {
      notifications.push({ id, options });
    },
    async update() {},
    async clear() {},
    onClicked: { addListener() {} },
    onClosed: { addListener() {} }
  };
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: false,
        screenShareStatus: 'awaiting-share',
        screenShareId: null,
        screenWindowId: 77,
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'screen'
        }
      }
    });

    const rejected = await sendMessage(messageListener, {
      type: 'SCREEN_UNHEALTHY',
      source: 'screen-window',
      shareId: null,
      error: 'A Chrome tab cannot show DevTools.',
      diagnostics: { reason: 'share-request-failed', error: 'A Chrome tab cannot show DevTools.' }
    });
    assert.deepEqual(rejected, { ok: true, accepted: true });
    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.screenShareStatus, 'recovery-required');
    assert.match(state.lastError, /selected share was rejected \(A Chrome tab cannot show DevTools\.\)/);
    assert.deepEqual(fixture.windowUpdates.at(-1), {
      windowId: 77,
      changes: { state: 'normal', focused: true }
    });
    assert.equal(fixture.badgeTexts.at(-1), '!');
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].id, 'jshotz-screen-share');
    assert.match(notifications[0].options.message, /Chrome tab cannot show DevTools/);

    const ready = await sendMessage(messageListener, {
      type: 'SCREEN_READY',
      source: 'screen-window',
      healthy: true,
      shareId: 'fresh-after-rejected-tab',
      displaySurface: 'monitor',
      diagnostics: { reason: 'healthy', video: { width: 1920, height: 1080 } }
    });
    assert.deepEqual(ready, { ok: true, accepted: true });
    assert.notEqual(fixture.badgeTexts.at(-1), '!');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('does not let a healthy ping clear required screen recovery', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: false,
        screenShareStatus: 'recovery-required',
        screenShareId: null,
        screenDiagnostics: { reason: 'capture-failed', shareId: 'old-share' },
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'screen'
        }
      }
    });
    fixture.setScreenPingResponse({
      ok: true,
      healthy: true,
      shareId: 'ping-cannot-revive',
      diagnostics: { reason: 'healthy', shareId: 'ping-cannot-revive' }
    });

    const paused = await sendMessage(messageListener, { type: 'CAPTURE_LATER' });
    assert.equal(paused.screenCaptureAvailable, false);
    let state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.streamActive, false);
    assert.equal(state.screenShareStatus, 'recovery-required');
    assert.equal(state.screenShareId, null);
    assert.equal(
      fixture.screenMessages.some(({ type }) => type === 'SCREEN_PING'),
      false,
      'a recovery-required state must not be revived from a ping'
    );

    const freshReady = await sendMessage(messageListener, {
      type: 'SCREEN_READY',
      source: 'screen-window',
      healthy: true,
      shareId: 'newly-selected-share',
      displaySurface: 'monitor',
      diagnostics: { reason: 'healthy', shareId: 'newly-selected-share' }
    });
    assert.deepEqual(freshReady, { ok: true, accepted: true });
    fixture.setScreenPingResponse(null);
    state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.streamActive, true);
    assert.equal(state.screenShareStatus, 'healthy');
    assert.equal(state.screenShareId, 'newly-selected-share');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('falls back to API + Screenshot mode when the screen helper window closes', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: true,
        screenShareStatus: 'healthy',
        screenShareId: 'screen-fixture-0',
        screenWindowId: 77,
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'screen'
        }
      }
    });

    await Promise.all(
      fixture.chrome.windows.onRemoved.listeners.map((listener) => listener(77))
    );

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.streamActive, false);
    assert.equal(state.settings.captureMode, 'api');
    assert.equal(state.settings.captureApi, true);
    assert.equal(state.settings.devToolsCaptureRequested, false);
    assert.equal(state.screenShareId, null);
    assert.equal(state.screenWindowId, null);
    assert.equal(state.lastError, null);
    assert.ok(
      fixture.storageSnapshot().flowRecorderLog?.some((line) => /SCREEN_HELPER_CLOSED switched to=api/.test(line))
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('switches to API + Screenshot when the helper closes while waiting for a new share', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: false,
        screenShareStatus: 'awaiting-share',
        screenShareId: null,
        screenWindowId: 77,
        lastError: 'Select the screen or window again.',
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'screen',
          devToolsCaptureRequested: true
        }
      }
    });

    await Promise.all(fixture.chrome.windows.onRemoved.listeners.map((listener) => listener(77)));

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.settings.captureMode, 'api');
    assert.equal(state.settings.devToolsCaptureRequested, false);
    assert.equal(state.screenShareStatus, 'not-required');
    assert.equal(state.lastError, null);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('keeps Tab mode and shows no recovery prompt when a standby helper closes', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: true,
        screenShareStatus: 'healthy',
        screenShareId: 'screen-fixture-0',
        screenWindowId: 77,
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'tab',
          devToolsCaptureRequested: false
        }
      }
    });

    await Promise.all(fixture.chrome.windows.onRemoved.listeners.map((listener) => listener(77)));

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.settings.captureMode, 'tab');
    assert.equal(state.screenWindowId, null);
    assert.equal(state.screenShareStatus, 'not-required');
    assert.equal(state.lastError, null);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('keeps the shared screen when the session retargets after its recorded tab disappears', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        tabId: 99991,
        trackedTabIds: [99991],
        streamActive: true,
        screenShareStatus: 'healthy',
        screenShareId: 'screen-fixture-0',
        screenWindowId: 77,
        settings: { ...fixture.storageSnapshot().flowRecorderState.settings, captureMode: 'screen' }
      }
    });

    const state = await sendMessage(messageListener, { type: 'SET_PAUSED', paused: false });
    assert.equal(state.screenShareStatus, 'healthy');
    assert.equal(state.screenShareId, 'screen-fixture-0');
    assert.equal(state.screenWindowId, 77);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('keeps the share when the helper is briefly silent but its window still exists', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: true,
        screenShareStatus: 'healthy',
        screenShareId: 'screen-fixture-0',
        screenWindowId: 77,
        settings: { ...fixture.storageSnapshot().flowRecorderState.settings, captureMode: 'screen' }
      }
    });
    fixture.setScreenPingResponse({ error: 'Could not establish connection. Receiving end does not exist.' });

    const response = await sendMessage(messageListener, {
      type: 'SCREEN_UNHEALTHY',
      source: 'screen-window',
      shareId: 'screen-fixture-0',
      diagnostics: { reason: 'unhealthy-sample-limit' }
    });
    assert.deepEqual(response, { ok: true, accepted: true });
    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    fixture.setScreenPingResponse(null);
    assert.equal(state.streamActive, true);
    assert.equal(state.screenShareStatus, 'healthy');
    assert.equal(state.screenShareId, 'screen-fixture-0');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('closes duplicate sharing helper windows once a healthy share is confirmed', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: false,
        screenShareStatus: 'awaiting-share',
        screenWindowId: 77,
        settings: { ...fixture.storageSnapshot().flowRecorderState.settings, captureMode: 'screen' }
      }
    });
    fixture.setHelperWindows([77, 88, 99]);

    const ready = await sendMessage(messageListener, {
      type: 'SCREEN_READY',
      source: 'screen-window',
      healthy: true,
      shareId: 'fresh-share',
      displaySurface: 'monitor',
      diagnostics: { reason: 'healthy' }
    });
    assert.deepEqual(ready, { ok: true, accepted: true });
    assert.deepEqual(fixture.removedWindowIds.sort(), [88, 99]);
    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.screenWindowId, 77);
    assert.equal(state.screenShareStatus, 'healthy');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('shows a banner in the recorded page when screen sharing is needed and clears it afterwards', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: true,
        screenShareStatus: 'healthy',
        screenShareId: 'screen-fixture-0',
        screenWindowId: 77,
        settings: { ...fixture.storageSnapshot().flowRecorderState.settings, captureMode: 'screen' }
      }
    });

    await sendMessage(messageListener, {
      type: 'SCREEN_ENDED',
      source: 'screen-window',
      shareId: 'screen-fixture-0',
      diagnostics: { reason: 'track-ended' }
    });
    assert.ok(
      fixture.tabMessages.some(({ message }) => message.type === 'SCREEN_SHARE_ALERT'),
      'expected an in-page banner'
    );
    assert.ok(
      fixture.windowUpdates.some(({ changes }) => changes.drawAttention === true),
      'expected the helper taskbar button to flash'
    );

    await sendMessage(messageListener, {
      type: 'SCREEN_READY',
      source: 'screen-window',
      healthy: true,
      shareId: 'screen-fixture-1',
      displaySurface: 'monitor',
      diagnostics: { reason: 'healthy' }
    });
    assert.ok(fixture.tabMessages.some(({ message }) => message.type === 'SCREEN_SHARE_ALERT_CLEAR'));
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('opens a single sharing helper when several requests arrive together', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: false,
        screenShareStatus: 'recovery-required',
        screenShareId: null,
        screenWindowId: null,
        settings: { ...fixture.storageSnapshot().flowRecorderState.settings, captureMode: 'screen' }
      }
    });

    await Promise.all([
      sendMessage(messageListener, { type: 'REOPEN_SCREEN_SHARE' }),
      sendMessage(messageListener, { type: 'REOPEN_SCREEN_SHARE' }),
      sendMessage(messageListener, { type: 'REOPEN_SCREEN_SHARE' })
    ]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(fixture.screenWindowRequests.length, 1);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('closes every sharing helper window when recording stops', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: true,
        screenShareStatus: 'healthy',
        screenShareId: 'screen-fixture-0',
        screenWindowId: 71,
        settings: { ...fixture.storageSnapshot().flowRecorderState.settings, captureMode: 'screen', savePng: false }
      }
    });
    fixture.setHelperWindows([71, 88]);

    const stopped = await sendMessage(messageListener, { type: 'STOP', keepFiles: true, createPdf: false });
    assert.equal(stopped.recording, false);
    assert.equal(stopped.screenWindowId, null);
    assert.ok(fixture.removedWindowIds.includes(71), 'the tracked helper is closed');
    assert.ok(fixture.removedWindowIds.includes(88), 'an untracked helper is closed too');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('resets a failed screen recording without deleting its screenshots or diagnostics', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    const initial = fixture.storageSnapshot().flowRecorderState;
    await fixture.setStorage({
      flowRecorderState: {
        ...initial,
        streamActive: false,
        screenShareStatus: 'recovery-required',
        screenShareId: null,
        screenDiagnostics: {
          reason: 'capture-failed',
          shareId: 'failed-share',
          video: { width: 1920, height: 1080 }
        },
        settings: {
          ...initial.settings,
          captureMode: 'screen'
        }
      }
    });

    const reset = await sendMessage(messageListener, { type: 'RESET_RECORDING' });
    assert.equal(reset.recording, false);
    assert.equal(reset.captures.length, initial.captures.length);
    assert.equal(reset.screenShareStatus, 'not-required');
    assert.equal(reset.screenShareId, null);
    assert.equal(reset.screenDiagnostics?.reason, 'capture-failed');
    assert.match(reset.notice, /screenshots were kept/i);
    assert.equal(fixture.exportRequests.length, 0, 'reset must not generate a document automatically');
    assert.equal(fixture.downloadRequests.length, 1);
    assert.equal(fixture.downloadRequests[0].filename.endsWith('/flow-manifest.json'), true);

    const manifest = JSON.parse(Buffer.from(fixture.downloadRequests[0].url.split(',')[1], 'base64').toString('utf8'));
    assert.equal(manifest.screenshotCount, initial.captures.length);
    assert.equal(manifest.screenShareStatus, 'recovery-required');
    assert.equal(manifest.screenDiagnostics?.reason, 'capture-failed');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('captures refresh, browser history, and typed-address navigations with explicit reasons', async () => {
  const originalChrome = globalThis.chrome;
  const scenarios = [
    { transitionType: 'reload', transitionQualifiers: [], reason: 'refresh' },
    { transitionType: 'link', transitionQualifiers: ['forward_back'], reason: 'history-navigation' },
    { transitionType: 'typed', transitionQualifiers: ['from_address_bar'], reason: 'typed-navigation' }
  ];

  try {
    for (const [index, scenario] of scenarios.entries()) {
      const fixture = createChrome();
      globalThis.chrome = fixture.chrome;
      await loadBackground();
      const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
      await sendMessage(messageListener, { type: 'GET_STATE' });
      fixture.liveTab.title = `Destination ${index + 1}`;
      fixture.liveTab.url = `https://example.test/destination-${index + 1}`;

      await fixture.chrome.webNavigation.onCommitted.listeners[0]({
        tabId: fixture.liveTab.id,
        frameId: 0,
        url: fixture.liveTab.url,
        transitionType: scenario.transitionType,
        transitionQualifiers: scenario.transitionQualifiers
      });

      const state = await sendMessage(messageListener, { type: 'GET_STATE' });
      assert.equal(state.sequence, 41);
      assert.equal(state.captures.at(-1).reason, scenario.reason);
      assert.equal(state.captures.at(-1).url, fixture.liveTab.url);
    }
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('captures a bookmark-loaded page as soon as the user starts using it while it is still busy', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();

  try {
    globalThis.chrome = fixture.chrome;
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    fixture.liveTab.title = 'Register';
    fixture.liveTab.url = 'https://registration-uat.example.test/?appId=1104';
    fixture.setRenderSettlePending(true);

    const committed = fixture.chrome.webNavigation.onCommitted.listeners[0]({
      tabId: fixture.liveTab.id,
      frameId: 0,
      url: fixture.liveTab.url,
      transitionType: 'auto_bookmark',
      transitionQualifiers: []
    });
    await fixture.waitForRenderSettle();
    const capturesBeforeInput = fixture.captureCount();

    await sendMessage(
      messageListener,
      { type: 'USER_INPUT_STARTED', input: 'pointerdown', pageUrl: fixture.liveTab.url },
      { tab: { id: fixture.liveTab.id }, frameId: 0 }
    );
    await committed;

    let state = await sendMessage(messageListener, { type: 'GET_STATE' });
    for (let attempt = 0; attempt < 50 && state.sequence < 41; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      state = await sendMessage(messageListener, { type: 'GET_STATE' });
    }
    assert.ok(fixture.captureCount() > capturesBeforeInput, 'the page frame is grabbed after the input interrupt');
    assert.ok(!fixture.captureTimeline().includes('render-settle-complete'), 'did not wait for the busy page to settle');
    assert.equal(state.sequence, 41);
    assert.equal(state.captures.at(-1).reason, 'typed-navigation');
    assert.equal(state.captures.at(-1).url, fixture.liveTab.url);
    assert.ok(fixture.storageSnapshot().flowRecorderLog.some((line) => line.includes('RENDER_SETTLE_USER_INPUT_REPORTED')));
  } finally {
    fixture.resolveRenderSettle();
    globalThis.chrome = originalChrome;
  }
});

test('keeps the page-load frame of a page the user already used when the next page commits during the grab', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();

  try {
    globalThis.chrome = fixture.chrome;
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    const pageA = 'https://landing.example.test/us/en';
    const pageB = 'https://landing.example.test/auth/login';
    fixture.liveTab.title = 'Landing';
    fixture.liveTab.url = pageA;
    fixture.setRenderSettlePending(true);

    const originalCapture = fixture.chrome.tabs.captureVisibleTab;
    let leftPage = false;
    fixture.chrome.tabs.captureVisibleTab = async (windowId) => {
      const image = await originalCapture(windowId);
      if (!leftPage) {
        // The user's click navigates away while this grab is still running.
        leftPage = true;
        fixture.liveTab.url = pageB;
        fixture.liveTab.title = 'Sign in';
        fixture.chrome.webNavigation.onCommitted.listeners[0]({
          tabId: fixture.liveTab.id, frameId: 0, url: pageB, transitionType: 'link', transitionQualifiers: []
        });
      }
      return image;
    };

    const committed = fixture.chrome.webNavigation.onCommitted.listeners[0]({
      tabId: fixture.liveTab.id, frameId: 0, url: pageA, transitionType: 'link', transitionQualifiers: ['client_redirect']
    });
    await fixture.waitForRenderSettle();
    await sendMessage(
      messageListener,
      { type: 'USER_INPUT_STARTED', input: 'pointerdown', pageUrl: pageA },
      { tab: { id: fixture.liveTab.id }, frameId: 0 }
    );
    await committed;

    let state = await sendMessage(messageListener, { type: 'GET_STATE' });
    for (let attempt = 0; attempt < 100 && !state.captures.some(({ url }) => url === pageA); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      state = await sendMessage(messageListener, { type: 'GET_STATE' });
    }
    const kept = state.captures.find(({ url }) => url === pageA);
    assert.ok(kept, 'the page the user used is in the flow');
    assert.ok(leftPage, 'the page really changed during the grab');
    fixture.resolveRenderSettle();
    await sendMessage(messageListener, { type: 'STOP', keepFiles: false, createPdf: false });
  } finally {
    fixture.resolveRenderSettle();
    globalThis.chrome = originalChrome;
  }
});

test('uses one visible frame when a manual responsive capture cannot use CDP', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  const responsiveDocument = {
    width: 700,
    viewportWidth: 329,
    viewportHeight: 600,
    dpr: 1,
    scrollX: 0,
    scrollY: 0,
    docHeight: 900
  };
  const debuggerAttachments = [];
  let directCaptureCount = 0;
  let scrollOperationCount = 0;

  fixture.setExecuteScriptHandler((details) => {
    const source = String(details.func);
    if (source.includes('const docHeight')) return [{ result: responsiveDocument }];
    if (source.includes('window.scrollTo(') || source.includes('el.scrollTo(')) scrollOperationCount += 1;
    return undefined;
  });
  fixture.chrome.debugger = {
    onDetach: createEvent(),
    async attach(source) {
      debuggerAttachments.push(source);
      throw new Error('Another debugger is already attached to this tab.');
    },
    async detach() {},
    async sendCommand() {
      directCaptureCount += 1;
    }
  };
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { fullPage: true } });

    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    const captured = await sendMessage(messageListener, { type: 'GET_STATE' });

    assert.equal(captured.sequence, 41);
    assert.equal(fixture.captureCount(), 1);
    assert.deepEqual(debuggerAttachments, [{ tabId: fixture.liveTab.id }]);
    assert.equal(directCaptureCount, 0);
    assert.equal(scrollOperationCount, 0);
    assert.equal(captured.captures.at(-1).reason, 'manual');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('falls back to a debugger screenshot when Chrome keeps failing the tab image readback', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  const commands = [];
  let detached = 0;
  fixture.chrome.debugger = {
    onDetach: createEvent(),
    async attach() {},
    async detach() { detached += 1; },
    async sendCommand(source, method, options) {
      commands.push({ method, options });
      return { data: Buffer.from('debugger-frame').toString('base64') };
    }
  };
  fixture.chrome.tabs.captureVisibleTab = async () => {
    throw new Error('Failed to capture tab: image readback failed');
  };
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    const before = (await sendMessage(messageListener, { type: 'GET_STATE' })).sequence;

    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    const after = await sendMessage(messageListener, { type: 'GET_STATE' });

    assert.equal(after.sequence, before + 1, 'the screenshot was still saved');
    assert.equal(after.lastError, null);
    assert.deepEqual(commands, [{ method: 'Page.captureScreenshot', options: { format: 'png' } }]);
    assert.equal(detached, 1, 'the debugger is released so no infobar lingers');
    assert.ok(fixture.offscreenMessages.some(({ dataUrl }) =>
      dataUrl === `data:image/png;base64,${Buffer.from('debugger-frame').toString('base64')}`
    ));
    const log = fixture.storageSnapshot().flowRecorderLog || [];
    assert.ok(log.some((line) => line.includes('source=debugger-fallback')));
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('reports a skipped screenshot without an extension error when readback fails and nothing can recover it', async () => {
  const originalChrome = globalThis.chrome;
  const originalConsoleError = console.error;
  const originalConsoleWarn = console.warn;
  const fixture = createChrome();
  const errors = [];
  const warnings = [];
  fixture.chrome.tabs.captureVisibleTab = async () => {
    throw new Error('Failed to capture tab: image readback failed');
  };
  globalThis.chrome = fixture.chrome;
  console.error = (...args) => errors.push(args.join(' '));
  console.warn = (...args) => warnings.push(args.join(' '));

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    const before = (await sendMessage(messageListener, { type: 'GET_STATE' })).sequence;

    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    const after = await sendMessage(messageListener, { type: 'GET_STATE' });

    assert.equal(after.sequence, before);
    assert.match(after.lastError, /screenshot was skipped.*image readback failed/);
    assert.deepEqual(errors.filter((line) => line.includes('Capture failed')), []);
    assert.ok(warnings.some((line) => line.includes('Screenshot skipped')));
  } finally {
    console.error = originalConsoleError;
    console.warn = originalConsoleWarn;
    globalThis.chrome = originalChrome;
  }
});

test('does not create headless full-page parts below the last meaningful content', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  const documentInfo = {
    width: 1200,
    viewportWidth: 1200,
    viewportHeight: 800,
    dpr: 1,
    scrollX: 0,
    scrollY: 0,
    docHeight: 5000,
    contentHeight: 2300
  };
  const clips = [];
  let scrollOperationCount = 0;

  fixture.setExecuteScriptHandler((details) => {
    const source = String(details.func);
    if (source.includes('const docHeight')) return [{ result: documentInfo }];
    if (source.includes('[...document.images]')) return [{ result: true }];
    if (source.includes('window.scrollTo(') || source.includes('el.scrollTo(')) scrollOperationCount += 1;
    return undefined;
  });
  fixture.chrome.debugger = {
    onDetach: createEvent(),
    async attach() {},
    async detach() {},
    async sendCommand(_source, method, options) {
      assert.equal(method, 'Page.captureScreenshot');
      clips.push(options.clip);
      return { data: 'cHJvYmU=' };
    }
  };
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { fullPage: true } });

    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });

    assert.equal(clips.length, 1);
    assert.equal(clips[0].y, 0);
    assert.equal(clips[0].height, documentInfo.contentHeight);
    assert.equal(scrollOperationCount, 0);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('captures a taller app scroller by expansion without scrolling the visible page', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  const documentInfo = {
    width: 1200,
    viewportWidth: 1200,
    viewportHeight: 800,
    dpr: 1,
    scrollX: 0,
    scrollY: 0,
    docHeight: 1807,
    contentHeight: 1807
  };
  const expandedDocumentInfo = {
    ...documentInfo,
    docHeight: 7139,
    contentHeight: 7139
  };
  const scrollerInfo = {
    rectTop: 0,
    rectLeft: 0,
    rectWidth: 1200,
    rectHeight: 800,
    scrollHeight: 7139,
    clientHeight: 800,
    scrollTop: 0,
    dpr: 1,
    viewportHeight: 800,
    viewportWidth: 1200
  };
  let documentMeasurementCount = 0;
  let expansionCount = 0;
  let scrollOperationCount = 0;
  const clips = [];

  fixture.setExecuteScriptHandler((details) => {
    const source = String(details.func);
    if (source.includes('const docHeight')) {
      documentMeasurementCount += 1;
      return [{ result: documentMeasurementCount === 1 ? documentInfo : expandedDocumentInfo }];
    }
    if (source.includes('let best = null')) return [{ result: scrollerInfo }];
    if (source.includes('target.setAttribute(expandedAttr')) {
      expansionCount += 1;
      return [{ result: true }];
    }
    if (source.includes('window.scrollTo(') || source.includes('el.scrollTo(')) scrollOperationCount += 1;
    return undefined;
  });
  fixture.chrome.debugger = {
    onDetach: createEvent(),
    async attach() {},
    async detach() {},
    async sendCommand(_source, method, options) {
      assert.equal(method, 'Page.captureScreenshot');
      clips.push(options.clip);
      return { data: 'cHJvYmU=' };
    }
  };
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { fullPage: true } });

    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });

    assert.equal(expansionCount, 1);
    assert.equal(clips.length, 1);
    assert.equal(clips[0].height, scrollerInfo.scrollHeight);
    assert.equal(scrollOperationCount, 0);
    assert.equal(fixture.offscreenMessages.at(-1).trimBlankMargins, true);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('drops blank trailing CDP parts after the actual page content', async () => {
  const originalChrome = globalThis.chrome;
  const originalCreateImageBitmap = globalThis.createImageBitmap;
  const originalOffscreenCanvas = globalThis.OffscreenCanvas;
  const fixture = createChrome();
  const documentInfo = {
    width: 1600,
    viewportWidth: 1600,
    viewportHeight: 800,
    dpr: 1,
    scrollX: 0,
    scrollY: 0,
    docHeight: 9600
  };
  let screenshotIndex = 0;

  class PixelCanvas {
    constructor(width, height) {
      this.width = width;
      this.height = height;
      this.kind = 'blank';
    }

    getContext() {
      return {
        drawImage: (source, _sourceX, sourceY = 0) => {
          this.kind = source.kind === 'mixed'
            ? sourceY < source.height / 2 ? 'content' : 'blank'
            : source.kind;
        },
        getImageData: (x, y, width, height) => {
          const data = new Uint8ClampedArray(width * height * 4);
          const referencePixel = width === 1 && height === 1;
          for (let index = 0; index < data.length; index += 4) {
            const pixelX = (index / 4) % width;
            const rightEdge = x + pixelX === this.width - 1;
            const value = rightEdge ? 192 : this.kind === 'content' && !referencePixel ? 0 : 255;
            data[index] = value;
            data[index + 1] = value;
            data[index + 2] = value;
            data[index + 3] = 255;
          }
          return { data };
        }
      };
    }

    async convertToBlob() {
      return new Blob([this.kind]);
    }
  }

  globalThis.OffscreenCanvas = PixelCanvas;
  globalThis.createImageBitmap = async (blob) => ({
    width: 120,
    height: 120,
    kind: await blob.text(),
    close() {}
  });
  fixture.setExecuteScriptHandler((details) => {
    const source = String(details.func);
    if (source.includes('const docHeight')) return [{ result: documentInfo }];
    if (source.includes('[...document.images]')) return [{ result: true }];
    return undefined;
  });
  fixture.chrome.debugger = {
    onDetach: createEvent(),
    async attach() {},
    async detach() {},
    async sendCommand() {
      screenshotIndex += 1;
      return { data: Buffer.from('mixed').toString('base64') };
    }
  };
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { fullPage: true } });

    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    const state = await sendMessage(messageListener, { type: 'GET_STATE' });

    assert.equal(screenshotIndex, 1);
    assert.equal(fixture.offscreenMessages.length, 3);
    assert.equal(state.sequence, 43);
    assert.match(state.captures.at(-1).title, /part 3 of 3\)$/);
    assert.equal(fixture.badgeTexts.at(-1), '43');
    assert.equal(
      fixture.tabMessages.some(({ message }) => message.type === 'FULL_PAGE_PROGRESS'),
      false
    );
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.createImageBitmap = originalCreateImageBitmap;
    globalThis.OffscreenCanvas = originalOffscreenCanvas;
  }
});

test('captures an automatic responsive click as one visible frame', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  let documentMeasurementCount = 0;
  fixture.setExecuteScriptHandler((details) => {
    if (String(details.func).includes('const docHeight')) documentMeasurementCount += 1;
    return undefined;
  });
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { fullPage: true } });

    const result = await sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: 'Continue' },
      { tab: fixture.liveTab }
    );
    const state = await sendMessage(messageListener, { type: 'GET_STATE' });

    assert.deepEqual(result, { ok: true });
    assert.equal(state.sequence, 41);
    assert.equal(fixture.captureCount(), 1);
    assert.equal(state.captures.at(-1).reason, 'click');
    assert.equal(fixture.offscreenMessages.at(-1).fullPageInfo, undefined);
    assert.equal(documentMeasurementCount, 0);
    assert.equal(fixture.tabMessages.some(({ message }) => message.type === 'FULL_PAGE_PROGRESS'), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('stops promptly while an explicit direct full-page capture is still in progress', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  const documentInfo = {
    width: 1200,
    viewportWidth: 1200,
    viewportHeight: 800,
    dpr: 1,
    scrollX: 0,
    scrollY: 0,
    docHeight: 1600
  };
  let markDirectCaptureStarted;
  const directCaptureStarted = new Promise((resolve) => {
    markDirectCaptureStarted = resolve;
  });
  let resolveDirectCapture;
  const directCapture = new Promise((resolve) => {
    resolveDirectCapture = resolve;
  });

  fixture.setExecuteScriptHandler((details) => {
    const source = String(details.func);
    if (source.includes('const docHeight')) return [{ result: documentInfo }];
    if (source.includes('[...document.images]')) return [{ result: true }];
    return undefined;
  });
  fixture.chrome.debugger = {
    onDetach: createEvent(),
    async attach() {},
    async detach() {},
    async sendCommand(_source, method) {
      assert.equal(method, 'Page.captureScreenshot');
      markDirectCaptureStarted();
      return directCapture;
    }
  };
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { fullPage: true } });

    const pendingCapture = sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    await directCaptureStarted;

    const stoppedAt = Date.now();
    const stopped = await sendMessage(messageListener, { type: 'STOP', keepFiles: false });

    assert.ok(Date.now() - stoppedAt < 1000);
    assert.equal(stopped.recording, false);
    assert.equal(stopped.sequence, 40);
    assert.ok(!fixture.storageSnapshot().flowRecorderLog.some((line) => line.includes('CAPTURE_DRAIN_TIMEOUT stop')));

    resolveDirectCapture({ data: 'cHJvYmU=' });
    await pendingCapture;
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fixture.storageSnapshot().flowRecorderState.sequence, 40);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('captures a new-tab link from the page it opens', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  fixture.setRenderSettlePending(true);
  globalThis.chrome = fixture.chrome;

  try {
    const privacyTab = {
      id: 8,
      windowId: fixture.liveTab.windowId,
      active: false,
      openerTabId: fixture.liveTab.id,
      title: 'Privacy and security',
      url: 'https://example.test/privacy'
    };
    let activeTab = fixture.liveTab;
    let capturedTabId = null;
    const getTab = fixture.chrome.tabs.get;
    const captureVisibleTab = fixture.chrome.tabs.captureVisibleTab;
    fixture.chrome.tabs.get = async (tabId) =>
      tabId === privacyTab.id ? { ...privacyTab } : getTab(tabId);
    fixture.chrome.tabs.query = async (query = {}) => {
      if (query.active) return [{ ...activeTab }];
      return [{ ...fixture.liveTab }, { ...privacyTab }];
    };
    fixture.chrome.tabs.update = async (tabId, changes) => {
      const tab = tabId === privacyTab.id ? privacyTab : fixture.liveTab;
      Object.assign(tab, changes);
      if (changes.active) activeTab = tab;
      return { ...tab };
    };
    fixture.chrome.tabs.captureVisibleTab = async (windowId) => {
      capturedTabId = activeTab.id;
      return captureVisibleTab(windowId);
    };
    fixture.chrome.windows.update = async () => {};

    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });

    const linkClicked = sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'link', label: 'Privacy and security', opensNewTab: true },
      { tab: fixture.liveTab }
    );
    await new Promise((resolve) => setImmediate(resolve));
    await fixture.chrome.tabs.onCreated.listeners[0](privacyTab);
    await fixture.waitForRenderSettle();

    fixture.resolveRenderSettle();
    await linkClicked;
    fixture.setRenderSettlePending(false);
    const navigation = fixture.chrome.webNavigation.onCommitted.listeners[0]({
      tabId: privacyTab.id,
      frameId: 0,
      url: privacyTab.url
    });
    await fixture.chrome.tabs.onUpdated.listeners[0](privacyTab.id, { title: privacyTab.title });
    await navigation;

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.captures.at(-1).title, 'Privacy and security');
    assert.equal(state.captures.at(-1).url, 'https://example.test/privacy');
    assert.equal(capturedTabId, privacyTab.id);
    assert.equal(fixture.captureCount(), 2);
    assert.deepEqual(fixture.offscreenMessages.at(-1).titleBar, {
      title: 'Privacy and security',
      url: 'https://example.test/privacy'
    });
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('adopts a manually opened tab and captures typed navigation and the instant hotkey', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    const manualTab = {
      id: 8,
      windowId: fixture.liveTab.windowId,
      active: true,
      title: 'New tab',
      url: 'chrome://newtab/'
    };
    fixture.liveTab.active = false;
    const getTab = fixture.chrome.tabs.get;
    fixture.chrome.tabs.get = async (tabId) =>
      tabId === manualTab.id ? { ...manualTab } : getTab(tabId);
    fixture.chrome.tabs.query = async (query = {}) =>
      query.active ? [{ ...manualTab }] : [{ ...fixture.liveTab }, { ...manualTab }];

    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const commandListener = fixture.chrome.commands.onCommand.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.chrome.tabs.onCreated.listeners[0](manualTab);

    manualTab.url = 'https://example.test/manually-entered';
    manualTab.title = 'Manually entered page';
    await fixture.chrome.webNavigation.onCommitted.listeners[0]({
      tabId: manualTab.id,
      frameId: 0,
      transitionType: 'typed',
      transitionQualifiers: [],
      url: manualTab.url
    });

    let state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.tabId, manualTab.id);
    assert.ok(state.trackedTabIds.includes(manualTab.id));
    assert.equal(state.captures.at(-1).reason, 'typed-navigation');
    assert.equal(state.captures.at(-1).url, manualTab.url);

    const sequenceAfterNavigation = state.sequence;
    await commandListener('capture-panel');
    state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.sequence, sequenceAfterNavigation + 1);
    assert.equal(state.captures.at(-1).reason, 'instant-screenshot');
    assert.equal(state.captures.at(-1).url, manualTab.url);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('captures and tracks a new-tab link without an opener tab ID in either event order', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  fixture.setRenderSettlePending(true);
  globalThis.chrome = fixture.chrome;

  try {
    const privacyTab = {
      id: 8,
      windowId: fixture.liveTab.windowId,
      active: false,
      title: 'Privacy and security',
      url: 'https://example.test/privacy'
    };
    const termsTab = {
      id: 9,
      windowId: fixture.liveTab.windowId,
      active: false,
      title: 'Terms of service',
      url: 'https://example.test/terms'
    };
    const childTabs = new Map([[privacyTab.id, privacyTab], [termsTab.id, termsTab]]);
    let activeTab = fixture.liveTab;
    let capturedTabId = null;
    const getTab = fixture.chrome.tabs.get;
    const captureVisibleTab = fixture.chrome.tabs.captureVisibleTab;
    fixture.chrome.tabs.get = async (tabId) =>
      childTabs.has(tabId) ? { ...childTabs.get(tabId) } : getTab(tabId);
    fixture.chrome.tabs.query = async (query = {}) => {
      if (query.active) return [{ ...activeTab }];
      return [{ ...fixture.liveTab }, ...[...childTabs.values()].map((tab) => ({ ...tab }))];
    };
    fixture.chrome.tabs.update = async (tabId, changes) => {
      const tab = childTabs.get(tabId) || fixture.liveTab;
      Object.assign(tab, changes);
      if (changes.active) activeTab = tab;
      return { ...tab };
    };
    fixture.chrome.tabs.captureVisibleTab = async (windowId) => {
      capturedTabId = activeTab.id;
      return captureVisibleTab(windowId);
    };
    fixture.chrome.windows.update = async () => {};

    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });

    const linkClicked = sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'link', label: 'Privacy and security', opensNewTab: true },
      { tab: fixture.liveTab }
    );
    await new Promise((resolve) => setImmediate(resolve));
    await fixture.chrome.tabs.onCreated.listeners[0](privacyTab);
    await fixture.waitForRenderSettle();
    fixture.resolveRenderSettle();
    await linkClicked;

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.captures.at(-1).title, 'Privacy and security');
    assert.equal(state.captures.at(-1).url, 'https://example.test/privacy');
    assert.equal(capturedTabId, privacyTab.id);
    assert.ok(state.trackedTabIds.includes(privacyTab.id));

    activeTab = fixture.liveTab;
    await fixture.chrome.tabs.onActivated.listeners[0]({ tabId: fixture.liveTab.id });
    await fixture.chrome.tabs.onCreated.listeners[0](termsTab);
    fixture.setRenderSettlePending(true);
    const secondLinkClicked = sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'link', label: 'Terms of service', opensNewTab: true },
      { tab: fixture.liveTab }
    );
    await fixture.waitForRenderSettle();
    fixture.resolveRenderSettle();
    await secondLinkClicked;

    const secondState = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(secondState.captures.at(-1).title, 'Terms of service');
    assert.equal(secondState.captures.at(-1).url, 'https://example.test/terms');
    assert.equal(capturedTabId, termsTab.id);
    assert.ok(secondState.trackedTabIds.includes(termsTab.id));
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('captures sequential new-tab links opened from the same parent page', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  fixture.setRenderSettlePending(true);
  globalThis.chrome = fixture.chrome;

  try {
    const privacyTab = {
      id: 8,
      windowId: fixture.liveTab.windowId,
      active: false,
      openerTabId: fixture.liveTab.id,
      title: 'Privacy and security',
      url: 'https://example.test/privacy'
    };
    const termsTab = {
      id: 9,
      windowId: fixture.liveTab.windowId,
      active: false,
      openerTabId: fixture.liveTab.id,
      title: 'Terms of service',
      url: 'https://example.test/terms'
    };
    const childTabs = new Map([[privacyTab.id, privacyTab], [termsTab.id, termsTab]]);
    const capturedTabIds = [];
    let activeTab = fixture.liveTab;
    const getTab = fixture.chrome.tabs.get;
    const captureVisibleTab = fixture.chrome.tabs.captureVisibleTab;
    fixture.chrome.tabs.get = async (tabId) =>
      childTabs.has(tabId) ? { ...childTabs.get(tabId) } : getTab(tabId);
    fixture.chrome.tabs.query = async (query = {}) => {
      if (query.active) return [{ ...activeTab }];
      return [{ ...fixture.liveTab }, ...[...childTabs.values()].map((tab) => ({ ...tab }))];
    };
    fixture.chrome.tabs.update = async (tabId, changes) => {
      const tab = childTabs.get(tabId) || fixture.liveTab;
      Object.assign(tab, changes);
      if (changes.active) activeTab = tab;
      return { ...tab };
    };
    fixture.chrome.tabs.captureVisibleTab = async (windowId) => {
      capturedTabIds.push(activeTab.id);
      return captureVisibleTab(windowId);
    };
    fixture.chrome.windows.update = async () => {};

    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });

    const firstLink = sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'link', label: 'Privacy and security', opensNewTab: true },
      { tab: fixture.liveTab }
    );
    await new Promise((resolve) => setImmediate(resolve));
    await fixture.chrome.tabs.onCreated.listeners[0](privacyTab);
    await fixture.waitForRenderSettle();
    fixture.resolveRenderSettle();
    await firstLink;

    activeTab = fixture.liveTab;
    await fixture.chrome.tabs.onActivated.listeners[0]({ tabId: fixture.liveTab.id });
    fixture.setRenderSettlePending(true);
    const secondLink = sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'link', label: 'Terms of service', opensNewTab: true },
      { tab: fixture.liveTab }
    );
    await new Promise((resolve) => setImmediate(resolve));
    await fixture.chrome.tabs.onCreated.listeners[0](termsTab);
    await fixture.waitForRenderSettle();
    fixture.resolveRenderSettle();
    await secondLink;

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.deepEqual(state.captures.slice(-2).map((capture) => capture.title), [
      'Privacy and security',
      'Terms of service'
    ]);
    assert.deepEqual(capturedTabIds, [privacyTab.id, termsTab.id]);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('saves a checkpoint without stopping and continues the same recording', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { savePdf: true } });
    const captured = await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    const previousSessionId = captured.sessionId;
    assert.equal(captured.recording, true);
    assert.equal(fixture.captureCount(), 1);

    const saved = await sendMessage(
      messageListener,
      { type: 'SAVE_FLOW' },
      { tab: fixture.liveTab }
    );
    assert.equal(saved.recording, true);
    assert.equal(saved.sessionId, previousSessionId);
    assert.match(saved.savedPdfFilename, /^.+_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}\.pdf$/);
    assert.equal(fixture.exportRequests.length, 1);
    assert.equal(fixture.exportRequests[0].active, false);
    assert.equal(fixture.outputDialogRequests.length, 0);
    assert.match(
      new URL(fixture.exportRequests[0].url, 'https://extension.test').searchParams.get('filename'),
      new RegExp(`Jshotz/${previousSessionId}/`)
    );
    assert.equal(fixture.revealedDownloads.length, 0);
    assert.ok(
      fixture.storageSnapshot().flowRecorderLog.some((line) =>
        line.includes(`FILE_SAVE status=completed type=pdf destination=downloads filename=Jshotz/${previousSessionId}/`)
      )
    );

    const continued = await sendMessage(
      messageListener,
      { type: 'CAPTURE_NOW' },
      { tab: fixture.liveTab }
    );
    assert.equal(continued.recording, true);
    assert.equal(continued.sessionId, previousSessionId);
    assert.equal(continued.sequence, captured.sequence + 1);
    assert.equal(fixture.captureCount(), 2);
    assert.deepEqual(fixture.revealedDownloads, []);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('does not miss a checkpoint completion sent while the output window opens', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  fixture.setCompleteOutputDuringWindowCreate(true);
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });

    const saved = await sendMessage(messageListener, {
      type: 'SAVE_FLOW',
      outputFilename: 'fast-checkpoint',
      outputFormats: ['pdf', 'docx']
    });

    assert.equal(saved.recording, true);
    assert.equal(saved.lastError, null);
    assert.equal(saved.savedPdfFilename, 'fast-checkpoint.pdf');
    assert.deepEqual(saved.savedOutputFilenames, ['fast-checkpoint.pdf', 'fast-checkpoint.docx']);
    assert.equal(fixture.exportRequests.length, 1);
    assert.match(
      new URL(fixture.exportRequests[0].url, 'https://extension.test').searchParams.get('requestId'),
      /^output_/
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('ignores another output window completion while saving a checkpoint', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  fixture.setUnrelatedOutputBeforeCompletion(true);
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });

    const saved = await sendMessage(messageListener, {
      type: 'SAVE_FLOW',
      outputFilename: 'isolated-checkpoint',
      outputFormats: ['pdf']
    });

    assert.equal(saved.recording, true);
    assert.equal(saved.lastError, null);
    assert.equal(saved.savedPdfFilename, 'isolated-checkpoint.pdf');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('does not fail a checkpoint when the export tab closes before OUTPUT_DONE arrives', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  fixture.setOutputCompletionDelayMs(80);
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });

    const savePromise = sendMessage(messageListener, {
      type: 'SAVE_FLOW',
      outputFilename: 'close-race',
      outputFormats: ['pdf']
    });
    for (let attempt = 0; attempt < 20 && fixture.exportRequests.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(fixture.exportRequests.length, 1);
    await fixture.chrome.tabs.onRemoved.listeners[0](1000, { windowId: fixture.liveTab.windowId, isWindowClosing: false });

    const saved = await savePromise;
    assert.equal(saved.recording, true);
    assert.equal(saved.lastError, null);
    assert.equal(saved.savedPdfFilename, 'close-race.pdf');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('joins a repeated Stop click instead of exporting twice', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  fixture.setOutputCompletionDelayMs(60);
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });

    const stopMessage = { type: 'STOP', outputFilename: 'double-stop', outputFormats: ['pdf'] };
    const [first, second] = await Promise.all([
      sendMessage(messageListener, stopMessage),
      sendMessage(messageListener, stopMessage)
    ]);

    assert.equal(first.recording, false);
    assert.equal(second.recording, false);
    assert.equal(first.lastError, null);
    assert.equal(second.lastError, null);
    assert.equal(fixture.exportRequests.length, 1);
    assert.ok(
      fixture.storageSnapshot().flowRecorderLog.some((line) => line.includes('LIFECYCLE_JOINED stopping'))
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('retries the export when the hidden output tab is navigated away by a bookmark', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  fixture.setOutputCompletionDelayMs(80);
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });

    const savePromise = sendMessage(messageListener, {
      type: 'SAVE_FLOW',
      outputFilename: 'hijacked-export',
      outputFormats: ['pdf']
    });
    for (let attempt = 0; attempt < 20 && fixture.exportRequests.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(fixture.exportRequests.length, 1);
    const hijackedTabId = 1000;
    await Promise.all(
      fixture.chrome.tabs.onUpdated.listeners.map((listener) =>
        listener(hijackedTabId, { url: 'https://registration-uat.example/?appId=1104' }, {
          id: hijackedTabId,
          url: 'https://registration-uat.example/?appId=1104'
        })
      )
    );

    const saved = await savePromise;
    assert.equal(saved.recording, true);
    assert.equal(saved.lastError, null);
    assert.equal(fixture.exportRequests.length, 2);
    assert.ok(
      fixture.storageSnapshot().flowRecorderLog.some((line) => line.includes('OUTPUT_TAB_HIJACKED'))
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('keeps the recorder on the page tab instead of adopting a JShotz exporter tab', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  const exporterTab = {
    id: 777,
    windowId: fixture.liveTab.windowId,
    active: true,
    url: 'chrome-extension://jshotz-test/exporter.html?filename=Jshotz%2FJShotz-interim.pdf'
  };
  fixture.chrome.tabs.query = async () => [{ ...exporterTab }, { ...fixture.liveTab }];

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.notEqual(state.tabId, exporterTab.id);
    assert.equal(state.tabId, fixture.liveTab.id);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('keeps the interim PDF when stopping without a final document', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    const initialState = fixture.storageSnapshot().flowRecorderState;
    await fixture.setStorage({
      flowRecorderState: {
        ...initialState,
        sequence: 4,
        captures: initialState.captures.slice(0, 4)
      }
    });
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { savePdf: true } });
    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });

    const stopped = await sendMessage(messageListener, {
      type: 'STOP',
      keepFiles: true,
      createPdf: false
    });

    assert.equal(stopped.recording, false);
    assert.deepEqual(stopped.interimOutput && {
      filename: stopped.interimOutput.filename,
      destination: stopped.interimOutput.destination,
      captureSequence: stopped.interimOutput.captureSequence
    }, {
      filename: 'JShotz-interim.pdf',
      destination: 'downloads',
      captureSequence: 5
    });
    // The interim PDF is built in the background and downloaded without any tab or window.
    assert.equal(fixture.exportRequests.length, 0);
    assert.equal(fixture.outputDialogRequests.length, 0);
    assert.deepEqual(fixture.outputBuildRequests.map(({ format }) => format), ['pdf']);
    const interimRequests = fixture.downloadRequests.filter((request) => request.filename.endsWith('JShotz-interim.pdf'));
    assert.equal(interimRequests.length, 1);
    assert.equal(interimRequests[0].filename, `Jshotz/${fixture.sessionId}/JShotz-interim.pdf`);
    assert.match(interimRequests[0].url, /^blob:/);
    assert.equal(interimRequests[0].conflictAction, 'overwrite');
    assert.equal(interimRequests[0].saveAs, false);
    assert.deepEqual(fixture.outputReleaseRequests, [interimRequests[0].url]);
    assert.deepEqual(fixture.removedDownloads, []);
    const manifestRequest = fixture.downloadRequests.find((request) => request.filename.endsWith('/flow-manifest.json'));
    assert.ok(manifestRequest);
    assert.ok(!fixture.downloadLifecycleEvents.some((event) => event.startsWith('show:')));
    assert.equal(fixture.downloadLifecycleEvents.at(-1), 'ui:true');
    const manifest = JSON.parse(Buffer.from(manifestRequest.url.split(',')[1], 'base64').toString('utf8'));
    assert.ok(manifest.debugLog.some((line) => line.includes('FILE_SAVE status=requested type=manifest')));
    assert.ok(
      fixture.storageSnapshot().flowRecorderLog.some((line) =>
        line.includes('FILE_SAVE status=completed type=manifest')
      )
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('removes the interim PDF after a successful final document save', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    const initialState = fixture.storageSnapshot().flowRecorderState;
    await fixture.setStorage({
      flowRecorderState: {
        ...initialState,
        sequence: 4,
        captures: initialState.captures.slice(0, 4)
      }
    });
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });

    const stopped = await sendMessage(messageListener, {
      type: 'STOP',
      keepFiles: true,
      outputFilename: 'completed-flow',
      outputFormats: ['pdf']
    });

    assert.equal(stopped.recording, false);
    assert.equal(stopped.savedPdfFilename, 'completed-flow.pdf');
    assert.equal(stopped.interimOutput, null);
    // Only the final document uses the output tab; the interim PDF never did.
    assert.equal(fixture.exportRequests.length, 1);
    const interimId = fixture.downloadRequests.findIndex((request) => request.filename.endsWith('JShotz-interim.pdf')) + 1;
    assert.ok(interimId > 0);
    assert.deepEqual(fixture.removedDownloads, [interimId]);
    assert.deepEqual(fixture.erasedDownloads[0], { id: interimId });
    assert.match(fixture.erasedDownloads[1].filenameRegex, /Jshotz.*session_before_crash.*png\$$/);
    assert.equal(fixture.erasedDownloads.length, 2);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('deletes the interim PDF when the user discards the session', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    const initialState = fixture.storageSnapshot().flowRecorderState;
    await fixture.setStorage({
      flowRecorderState: {
        ...initialState,
        sequence: 4,
        captures: initialState.captures.slice(0, 4)
      }
    });
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });

    const stopped = await sendMessage(messageListener, { type: 'STOP', keepFiles: false });

    assert.equal(stopped.recording, false);
    assert.equal(stopped.completedEvidence, null);
    assert.equal(stopped.interimOutput, null);
    const interimId = fixture.downloadRequests.findIndex((request) => request.filename.endsWith('JShotz-interim.pdf')) + 1;
    assert.ok(interimId > 0);
    assert.deepEqual(fixture.removedDownloads, [interimId]);
    assert.deepEqual(fixture.erasedDownloads, [{ id: interimId }]);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('reveals a final output location only after an explicit request and recording stop', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { savePdf: true } });
    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });

    const stopped = await sendMessage(messageListener, {
      type: 'STOP',
      keepFiles: true,
      reveal: true,
      outputFilename: 'completed-flow',
      outputFormats: ['pdf']
    });

    assert.equal(stopped.recording, false);
    assert.equal(stopped.savedPdfFilename, 'completed-flow.pdf');
    assert.equal(stopped.fileLocationOpened, true);
    assert.equal(stopped.fileLocationFallback, false);
    assert.deepEqual(fixture.revealedDownloads, [5001]);
    assert.deepEqual(fixture.revealRecordingStates, [false]);
    assert.deepEqual(fixture.downloadUiEvents, ['ui:false', 'ui:false', 'show:5001', 'ui:true']);
    assert.deepEqual(fixture.downloadLifecycleEvents, ['ui:false', 'ui:false', 'complete:1', 'show:5001', 'ui:true']);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('falls back to Downloads when the output file location cannot be revealed directly', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    fixture.setDownloadShowError(new Error('The file manager did not accept the output file.'));
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { savePdf: true } });
    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });

    const stopped = await sendMessage(messageListener, {
      type: 'STOP',
      keepFiles: true,
      reveal: true,
      outputFilename: 'completed-flow',
      outputFormats: ['pdf']
    });

    assert.equal(stopped.recording, false);
    assert.equal(stopped.fileLocationOpened, true);
    assert.equal(stopped.fileLocationFallback, true);
    assert.deepEqual(fixture.revealedDownloads, ['default-folder']);
    assert.deepEqual(fixture.revealRecordingStates, [false]);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('runs a single resume when Continue recording is clicked repeatedly', async () => {
  const originalChrome = globalThis.chrome;
  const originalIndexedDb = globalThis.indexedDB;
  const fixture = createChrome();
  const folder = createResumeFolder();
  globalThis.chrome = fixture.chrome;
  globalThis.indexedDB = createIndexedDb();

  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: false,
        settings: {
          captureMode: 'tab',
          captureOnClick: true,
          captureOnScroll: true,
          captureApi: false,
          stampTimestamp: false,
          fullPage: false,
          savePng: false,
          savePdf: false
        }
      }
    });
    await saveCaptureFolder(folder.directoryHandle);
    await loadBackground();

    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const resumeMessage = {
      type: 'RESUME_FROM_FOLDER',
      settings: { captureMode: 'tab', fullPage: false, savePng: false, savePdf: false }
    };
    const results = await Promise.all([
      sendMessage(messageListener, resumeMessage),
      sendMessage(messageListener, resumeMessage),
      sendMessage(messageListener, resumeMessage)
    ]);

    for (const resumed of results) {
      assert.equal(resumed.recording, true);
      assert.equal(resumed.sequence, 2);
    }
    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.sequence, 2);
    assert.equal(state.captures.length, 2);
    const log = fixture.storageSnapshot().flowRecorderLog;
    assert.equal(log.filter((line) => line.includes('SESSION_RESUMED')).length, 1);
    assert.equal([...folder.written.keys()].filter((name) => /^00[2-9]_.*\.png$/.test(name)).length, 1);
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.indexedDB = originalIndexedDb;
  }
});

test('resumes a selected screenshot folder and writes the combined flow there', async () => {
  const originalChrome = globalThis.chrome;
  const originalIndexedDb = globalThis.indexedDB;
  const originalConsoleError = console.error;
  const fixture = createChrome();
  const folder = createResumeFolder();
  const consoleErrors = [];
  globalThis.chrome = fixture.chrome;
  globalThis.indexedDB = createIndexedDb();
  console.error = (...args) => consoleErrors.push(args.join(' '));

  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: false,
        settings: {
          captureMode: 'tab',
          captureOnClick: true,
          captureOnScroll: true,
          captureApi: false,
          stampTimestamp: false,
          fullPage: false,
          savePng: false,
          savePdf: false
        }
      }
    });
    await saveCaptureFolder(folder.directoryHandle);
    await loadBackground();

    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const resumed = await sendMessage(messageListener, {
      type: 'RESUME_FROM_FOLDER',
      settings: { captureMode: 'tab', fullPage: false, savePng: false, savePdf: false }
    });

    assert.equal(resumed.recording, true);
    assert.equal(resumed.sequence, 2);
    assert.equal(resumed.captures.length, 2);
    assert.equal(resumed.captures[0].title, 'Previous step');
    assert.equal(resumed.captures[0].note, 'Restored note');
    assert.equal(resumed.captures[0].actionAt, '2026-09-12T09:59:59.000Z');
    assert.equal(resumed.captures[0].requestSequence, 9);
    assert.ok(resumed.captures[1].requestSequence > resumed.captures[0].requestSequence);
    assert.equal(
      fixture.storageSnapshot()['flowRecorderFrames:1'].actionAt,
      '2026-09-12T09:59:59.000Z'
    );
    assert.match(resumed.captures[1].filename, /^002_/);
    assert.equal(fixture.downloadRequests.length, 0);
    assert.ok([...folder.written.keys()].some((name) => /^(Common_|DetailedDT_)?002_.*\.png$/.test(name)));

    folder.setPermission('denied');
    await loadBackground();
    const restartedMessageListener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    const unavailable = await sendMessage(restartedMessageListener, { type: 'GET_STATE' });
    assert.equal(unavailable.sequence, 2);
    assert.equal(unavailable.folderAccessNeeded, false);
    assert.equal(unavailable.lastError, null);
    assert.equal(consoleErrors.length, 0);

    const downloadedWhileDisconnected = await sendMessage(restartedMessageListener, { type: 'CAPTURE_NOW' });
    assert.equal(downloadedWhileDisconnected.recording, true);
    assert.equal(downloadedWhileDisconnected.sequence, 3);
    assert.equal(downloadedWhileDisconnected.folderAccessNeeded, true);
    assert.equal(downloadedWhileDisconnected.lastError, null);
    assert.equal(fixture.downloadRequests.length, 1);
    assert.match(fixture.downloadRequests[0].filename, /\/(Common_|DetailedDT_)?003_.*\.png$/);

    const secondDownloadedCapture = await sendMessage(restartedMessageListener, { type: 'CAPTURE_NOW' });
    assert.equal(secondDownloadedCapture.recording, true);
    assert.equal(secondDownloadedCapture.sequence, 4);
    assert.equal(secondDownloadedCapture.folderAccessNeeded, true);
    assert.equal(fixture.downloadRequests.filter(({ filename }) => !filename.includes('/Clean_')).length, 2);
    assert.match(fixture.downloadRequests[1].filename, /\/(Common_|DetailedDT_)?004_.*\.png$/);

    folder.setPermission('granted');
    const reconnected = await sendMessage(restartedMessageListener, { type: 'RECONNECT_CAPTURE_FOLDER' });
    assert.equal(reconnected.recording, true);
    assert.equal(reconnected.sequence, 4);
    assert.equal(reconnected.folderAccessNeeded, false);
    assert.equal(reconnected.lastError, null);

    const capturedAfterReconnect = await sendMessage(restartedMessageListener, { type: 'CAPTURE_NOW' });
    assert.equal(capturedAfterReconnect.sequence, 5);
    assert.equal(capturedAfterReconnect.folderAccessNeeded, false);

    const stopped = await sendMessage(restartedMessageListener, { type: 'STOP', keepFiles: true });
    assert.equal(stopped.recording, false);
    assert.equal(fixture.downloadRequests.filter(({ filename }) => !filename.includes('/Clean_')).length, 2);
    assert.ok([...folder.written.keys()].some((name) => name.endsWith('.pdf')));
    const manifest = JSON.parse(folder.written.get('flow-manifest.json'));
    assert.equal(manifest.screenshotCount, 5);    assert.deepEqual(manifest.screenshots.map((capture) => capture.sequence), [1, 2, 3, 4, 5]);
    assert.equal(manifest.screenshots[0].actionAt, '2026-09-12T09:59:59.000Z');
    assert.equal(folder.written.has('JShotz-interim.pdf'), false);
  } finally {
    console.error = originalConsoleError;
    globalThis.chrome = originalChrome;
    globalThis.indexedDB = originalIndexedDb;
  }
});

test('uses an empty selected folder for a new folder-backed recording', async () => {
  const originalChrome = globalThis.chrome;
  const originalIndexedDb = globalThis.indexedDB;
  const fixture = createChrome();
  const folder = createResumeFolder({ withPreviousCapture: false });
  globalThis.chrome = fixture.chrome;
  globalThis.indexedDB = createIndexedDb();

  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: false,
        settings: {
          captureMode: 'tab',
          captureOnClick: true,
          captureOnScroll: true,
          captureApi: false,
          stampTimestamp: false,
          fullPage: false,
          savePng: false,
          savePdf: false
        }
      }
    });
    await saveCaptureFolder(folder.directoryHandle);
    await loadBackground();

    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const started = await sendMessage(messageListener, {
      type: 'RESUME_FROM_FOLDER',
      settings: { captureMode: 'tab', fullPage: false, savePng: false, savePdf: false }
    });

    assert.equal(started.recording, true);
    assert.equal(started.outputFolder.name, 'session_before_crash');
    assert.equal(started.folderAccessNeeded, false);
    assert.equal(started.lastError, null);
    assert.equal(started.captures.length, 1);
    assert.equal(
      started.notice,
      'No previous screenshots found in selected folder, JShotz is still capturing the current flows to the selected folder.'
    );
    assert.equal(started.sequence, 1);
    assert.ok([...folder.written.keys()].some((name) => /^001_.*\.png$/.test(name)));
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.indexedDB = originalIndexedDb;
  }
});

test('skips unreadable previous images and continues recording in the selected folder', async () => {
  const originalChrome = globalThis.chrome;
  const originalIndexedDb = globalThis.indexedDB;
  const fixture = createChrome();
  const folder = createResumeFolder();
  folder.addFile(
    '002_2026-09-12_10-01-00-000_Unreadable_step.png',
    new TextEncoder().encode('corrupt'),
    'image/png'
  );
  fixture.setOffscreenProcessFailure((message) =>
    message.dataUrl.includes('Y29ycnVwdA==') ? new Error('The source image could not be decoded.') : null
  );
  globalThis.chrome = fixture.chrome;
  globalThis.indexedDB = createIndexedDb();

  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: false,
        settings: {
          captureMode: 'tab',
          captureOnClick: true,
          captureOnScroll: true,
          captureApi: false,
          stampTimestamp: false,
          fullPage: false,
          savePng: false,
          savePdf: false
        }
      }
    });
    await saveCaptureFolder(folder.directoryHandle);
    await loadBackground();

    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const resumed = await sendMessage(messageListener, {
      type: 'RESUME_FROM_FOLDER',
      settings: { captureMode: 'tab', fullPage: false, savePng: false, savePdf: false }
    });

    assert.equal(resumed.recording, true);
    assert.equal(resumed.lastError, null);
    assert.equal(resumed.outputFolder.name, 'session_before_crash');
    assert.equal(resumed.captures.length, 2);
    assert.equal(resumed.captures[0].sequence, 1);
    assert.equal(resumed.captures[1].sequence, 3);
    assert.equal(
      resumed.notice,
      'Skipped 1 unreadable image file while resuming the selected folder.'
    );
    assert.ok([...folder.written.keys()].some((name) => /^003_.*\.png$/.test(name)));
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.indexedDB = originalIndexedDb;
  }
});

test('starts a new folder-backed recording when all previous images are unreadable', async () => {
  const originalChrome = globalThis.chrome;
  const originalIndexedDb = globalThis.indexedDB;
  const fixture = createChrome();
  const folder = createResumeFolder({ withPreviousCapture: false });
  folder.addFile(
    '001_2026-09-12_10-00-00-000_Unreadable_step.png',
    new TextEncoder().encode('corrupt'),
    'image/png'
  );
  fixture.setOffscreenProcessFailure((message) =>
    message.dataUrl.includes('Y29ycnVwdA==') ? new Error('The source image could not be decoded.') : null
  );
  globalThis.chrome = fixture.chrome;
  globalThis.indexedDB = createIndexedDb();

  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: false,
        settings: {
          captureMode: 'tab',
          captureOnClick: true,
          captureOnScroll: true,
          captureApi: false,
          stampTimestamp: false,
          fullPage: false,
          savePng: false,
          savePdf: false
        }
      }
    });
    await saveCaptureFolder(folder.directoryHandle);
    await loadBackground();

    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const started = await sendMessage(messageListener, {
      type: 'RESUME_FROM_FOLDER',
      settings: { captureMode: 'tab', fullPage: false, savePng: false, savePdf: false }
    });

    assert.equal(started.recording, true);
    assert.equal(started.lastError, null);
    assert.equal(started.outputFolder.name, 'session_before_crash');
    assert.equal(started.sequence, 1);
    assert.equal(started.captures.length, 1);
    assert.equal(
      started.notice,
      'No readable screenshots found in selected folder. JShotz is still capturing the current flow in that folder.'
    );
    assert.ok([...folder.written.keys()].some((name) => /^001_.*\.png$/.test(name)));
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.indexedDB = originalIndexedDb;
  }
});

test('uses a prepared resume folder once, then starts fresh after stopping', async () => {
  const originalChrome = globalThis.chrome;
  const originalIndexedDb = globalThis.indexedDB;
  const fixture = createChrome();
  const folder = createResumeFolder({ withPreviousCapture: false });
  globalThis.chrome = fixture.chrome;
  globalThis.indexedDB = createIndexedDb();

  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: false,
        settings: {
          captureMode: 'tab',
          captureOnClick: true,
          captureOnScroll: true,
          captureApi: false,
          stampTimestamp: false,
          fullPage: false,
          savePng: false,
          savePdf: false
        }
      }
    });
    await saveCaptureFolder(folder.directoryHandle);
    await loadBackground();

    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const prepared = await sendMessage(messageListener, { type: 'PREPARE_RESUME_FROM_FOLDER' });
    assert.equal(prepared.recording, false);
    assert.deepEqual(prepared.pendingResumeFolder, { name: folder.directoryHandle.name });

    const resumed = await sendMessage(messageListener, {
      type: 'RESUME_FROM_FOLDER',
      settings: { captureMode: 'tab', fullPage: false, savePng: false, savePdf: false }
    });
    assert.equal(resumed.recording, true);
    assert.equal(resumed.outputFolder.name, folder.directoryHandle.name);
    assert.equal(resumed.pendingResumeFolder, null);
    assert.ok([...folder.written.keys()].some((name) => /^001_.*\.png$/.test(name)));
    const resumedManifest = JSON.parse(folder.written.get('flow-manifest.json'));
    assert.equal(resumedManifest.sessionId, resumed.sessionId);
    assert.ok(Array.isArray(resumedManifest.debugLog));
    assert.ok(resumedManifest.screenshotCount >= 1);

    const stopped = await sendMessage(messageListener, {
      type: 'STOP',
      keepFiles: true,
      createPdf: false
    });
    assert.equal(stopped.recording, false);
    assert.equal(stopped.pendingResumeFolder, null);

    const fresh = await sendMessage(messageListener, {
      type: 'START',
      settings: { captureMode: 'tab', fullPage: false, savePng: false, savePdf: false }
    });
    assert.equal(fresh.recording, true);
    assert.equal(fresh.outputFolder, null);
    assert.notEqual(fresh.sessionId, resumed.sessionId);
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.indexedDB = originalIndexedDb;
  }
});

test('detaching the capture folder clears a pending selection but never a folder that is in use', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  const base = {
    ...fixture.storageSnapshot().flowRecorderState,
    sessionId: fixture.sessionId,
    captures: [{ sequence: 1 }]
  };

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });

    await fixture.setStorage({
      flowRecorderState: { ...base, recording: false, pendingResumeFolder: { name: 'Old flow' }, completedEvidence: null }
    });
    const detached = await sendMessage(messageListener, { type: 'DETACH_CAPTURE_FOLDER' });
    assert.equal(detached.pendingResumeFolder, null);

    await fixture.setStorage({
      flowRecorderState: {
        ...base,
        recording: false,
        pendingResumeFolder: { name: 'Finished' },
        completedEvidence: { sessionId: fixture.sessionId, captureCount: 1, outputFolderName: 'Finished' }
      }
    });
    const keptForEvidence = await sendMessage(messageListener, { type: 'DETACH_CAPTURE_FOLDER' });
    assert.deepEqual(keptForEvidence.pendingResumeFolder, { name: 'Finished' });

    await fixture.setStorage({
      flowRecorderState: { ...base, recording: true, pendingResumeFolder: { name: 'In use' }, outputFolder: { name: 'In use' } }
    });
    const keptWhileRecording = await sendMessage(messageListener, { type: 'DETACH_CAPTURE_FOLDER' });
    assert.deepEqual(keptWhileRecording.outputFolder, { name: 'In use' });
    assert.deepEqual(keptWhileRecording.pendingResumeFolder, { name: 'In use' });
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('starts fresh instead of consuming a pending resume folder', async () => {
  const originalChrome = globalThis.chrome;
  const originalIndexedDb = globalThis.indexedDB;
  const fixture = createChrome();
  const folder = createResumeFolder();
  globalThis.chrome = fixture.chrome;
  globalThis.indexedDB = createIndexedDb();

  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: false,
        sessionId: fixture.sessionId,
        sequence: 1,
        captures: [{ sequence: 1, title: 'Old folder screenshot', url: 'https://example.test/old' }],
        pendingResumeFolder: { name: folder.directoryHandle.name },
        settings: {
          captureMode: 'tab',
          captureOnClick: true,
          captureOnScroll: true,
          captureApi: false,
          fullPage: false,
          savePng: false,
          savePdf: false
        }
      }
    });
    await saveCaptureFolder(folder.directoryHandle);
    await loadBackground();

    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const fresh = await sendMessage(messageListener, {
      type: 'START',
      sessionFolderName: 'Fresh_flow',
      settings: { captureMode: 'tab', fullPage: false, savePng: false, savePdf: false }
    });

    assert.equal(fresh.recording, true);
    assert.notEqual(fresh.sessionId, fixture.sessionId);
    assert.equal(fresh.sessionFolderName, 'Fresh_flow');
    assert.equal(fresh.outputFolder, null);
    assert.equal(fresh.pendingResumeFolder, null);
    assert.equal(fresh.captures.some(({ title }) => title === 'Old folder screenshot'), false);
    assert.equal(fresh.captures.length, 1);
    assert.equal(fresh.captures[0].title, fixture.liveTab.title);
    assert.equal(folder.written.has('flow-manifest.json'), false);
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.indexedDB = originalIndexedDb;
  }
});

test('strips the complete filename timestamp from inferred screenshot titles', async () => {
  const originalChrome = globalThis.chrome;
  const originalIndexedDb = globalThis.indexedDB;
  const fixture = createChrome();
  const folder = createResumeFolder({ withPreviousCapture: false });
  const imageName = '004_2026-10-03_08-52-16-926_Register_your_retirement_account.png';
  folder.addFile(imageName, Uint8Array.from([112, 114, 111, 98, 101]), 'image/png');
  folder.addFile('flow-manifest.json', JSON.stringify({
    sessionId: fixture.sessionId,
    screenshots: [{
      sequence: 4,
      filename: `flow-captures/${fixture.sessionId}/${imageName}`
    }]
  }), 'application/json');
  globalThis.chrome = fixture.chrome;
  globalThis.indexedDB = createIndexedDb();

  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: false,
        sessionId: fixture.sessionId,
        sequence: 4,
        captures: [],
        settings: {
          captureMode: 'tab',
          captureOnClick: true,
          captureOnScroll: true,
          captureApi: false,
          fullPage: false,
          savePng: true,
          savePdf: true
        }
      }
    });
    await saveCaptureFolder(folder.directoryHandle);
    await loadBackground();

    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const restored = await sendMessage(messageListener, { type: 'PREPARE_RESUME_FROM_FOLDER' });
    assert.equal(restored.captures[0].title, 'Register your retirement account');
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.indexedDB = originalIndexedDb;
  }
});

test('reattaches a populated folder with retained metadata and completed evidence', async () => {
  const originalChrome = globalThis.chrome;
  const originalIndexedDb = globalThis.indexedDB;
  const fixture = createChrome();
  const folder = createResumeFolder();
  const imageName = '001_2026-09-12_10-00-00-000_Previous_step.png';
  const storedCapture = {
    sequence: 1,
    filename: `flow-captures/${fixture.sessionId}/${imageName}`,
    reason: 'click',
    label: 'Open invoice',
    title: 'Billing confirmation',
    note: 'Verified retained metadata',
    url: 'https://example.test/billing',
    mode: 'tab',
    apiCalls: 3,
    capturedAt: '2026-09-12T10:00:01.000Z',
    actionAt: '2026-09-12T10:00:00.000Z',
    requestSequence: 9
  };
  folder.addFile('flow-manifest.json', JSON.stringify({
    sessionId: fixture.sessionId,
    screenshots: [{
      sequence: 1,
      reason: 'resumed',
      title: 'Inferred screenshot title',
      url: '',
      filename: `flow-captures/${fixture.sessionId}/${imageName}`
    }]
  }), 'application/json');
  globalThis.chrome = fixture.chrome;
  globalThis.indexedDB = createIndexedDb();

  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: false,
        sessionId: fixture.sessionId,
        sequence: 1,
        captures: [storedCapture],
        settings: {
          captureMode: 'tab',
          captureOnClick: true,
          captureOnScroll: true,
          captureApi: false,
          fullPage: false,
          savePng: true,
          savePdf: true
        }
      }
    });
    await saveCaptureFolder(folder.directoryHandle);
    await loadBackground();

    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const prepared = await sendMessage(messageListener, { type: 'PREPARE_RESUME_FROM_FOLDER' });
    assert.equal(prepared.recording, false);
    assert.deepEqual(prepared.pendingResumeFolder, { name: folder.directoryHandle.name });
    assert.deepEqual(prepared.completedEvidence && {
      sessionId: prepared.completedEvidence.sessionId,
      captureCount: prepared.completedEvidence.captureCount,
      outputFolderName: prepared.completedEvidence.outputFolderName
    }, {
      sessionId: fixture.sessionId,
      captureCount: 1,
      outputFolderName: folder.directoryHandle.name
    });
    assert.equal(prepared.captures[0].title, storedCapture.title);
    assert.equal(prepared.captures[0].url, storedCapture.url);
    assert.equal(prepared.captures[0].actionAt, storedCapture.actionAt);
    assert.equal(prepared.captures[0].reason, storedCapture.reason);

    const evidence = await sendMessage(messageListener, {
      type: 'GENERATE_EVIDENCE',
      outputFormats: ['pdf'],
      excludedSequences: []
    });
    assert.equal(evidence.lastError, null);
    assert.equal(evidence.completedEvidence.sessionId, fixture.sessionId);
    assert.ok(folder.written.has(evidence.savedPdfFilename));
    const repairedManifest = JSON.parse(folder.written.get('flow-manifest.json'));
    assert.equal(repairedManifest.screenshots[0].url, storedCapture.url);
    assert.equal(repairedManifest.screenshots[0].actionAt, storedCapture.actionAt);
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.indexedDB = originalIndexedDb;
  }
});

test('accepts capture and checkpoint shortcuts in a second recording on the same tab', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const commandListener = fixture.chrome.commands.onCommand.listeners[0];

    const stopped = await sendMessage(messageListener, {
      type: 'STOP',
      keepFiles: false,
      createPdf: false
    });
    assert.equal(stopped.recording, false);

    const secondSession = await sendMessage(messageListener, {
      type: 'START',
      settings: { captureMode: 'tab', fullPage: false, savePng: false, savePdf: false }
    });
    assert.equal(secondSession.recording, true);
    assert.deepEqual(secondSession.trackedTabIds, [fixture.liveTab.id]);
    assert.equal(secondSession.sequence, 1);

    await commandListener('capture-whole-page');
    const afterWholePageHotkey = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(afterWholePageHotkey.sequence, 2);

    await commandListener('capture-panel');
    const afterDevToolsHotkey = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(afterDevToolsHotkey.sequence, 3);

    const checkpoint = await sendMessage(messageListener, {
      type: 'OPEN_OUTPUT_DIALOG',
      mode: 'checkpoint'
    });
    assert.equal(checkpoint.recording, true);
    assert.match(
      new URL(fixture.outputDialogRequests.at(-1).url, 'https://extension.test').pathname,
      /output-dialog\.html$/
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('captures Alt+Shift+D with or without DevTools from a retained screen stream in tab mode', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  let devToolsAttached = false;
  fixture.chrome.debugger = {
    onDetach: createEvent(),
    async getTargets() {
      return [{ tabId: fixture.liveTab.id, attached: devToolsAttached }];
    },
    async attach() {},
    async detach() {},
    async sendCommand() {
      throw new Error('CDP capture is not expected for screen mode.');
    }
  };
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const commandListener = fixture.chrome.commands.onCommand.listeners[0];
    const recovered = await sendMessage(messageListener, { type: 'GET_STATE' });
    await commandListener('capture-later');
    let unavailable = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(unavailable.sequence, recovered.sequence);

    const unavailableFromPopup = await sendMessage(messageListener, { type: 'CAPTURE_LATER' });
    assert.equal(unavailableFromPopup.screenCaptureAvailable, false);
    assert.equal(unavailableFromPopup.sequence, recovered.sequence);

    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storage.snapshot().flowRecorderState,
        settings: { ...recovered.settings, captureMode: 'tab' },
        streamActive: true,
        screenShareStatus: 'healthy',
        screenShareId: 'retained-screen-1'
      }
    });
    await sendMessage(messageListener, {
      type: 'DEVTOOLS_CLOSED',
      source: 'devtools-page',
      tabId: fixture.liveTab.id
    });

    const available = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(available.devToolsOpen, false);
    assert.equal(available.screenCaptureAvailable, true);
    await commandListener('capture-later');
    let captured = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(captured.sequence, recovered.sequence + 1);

    const popupResponse = await sendMessage(messageListener, { type: 'CAPTURE_LATER' });
    assert.equal(popupResponse.screenCaptureAvailable, true);
    const capturedFromPopup = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(capturedFromPopup.sequence, recovered.sequence + 2);
    assert.deepEqual(
      fixture.screenMessages
        .filter(({ type }) => type === 'SCREEN_SET_ACTIVE')
        .slice(-4)
        .map(({ active }) => active),
      [true, false, true, false]
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('starts fresh after browser startup when a resume folder was only selected', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: false,
        pendingResumeFolder: { name: 'Previously selected captures' },
        settings: {
          captureMode: 'tab',
          captureOnClick: true,
          captureOnScroll: true,
          captureApi: false,
          stampTimestamp: false,
          fullPage: false,
          savePng: false,
          savePdf: false
        }
      }
    });
    await loadBackground();
    await fixture.chrome.runtime.onStartup.listeners[0]();

    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.pendingResumeFolder, null);

    const started = await sendMessage(messageListener, {
      type: 'START',
      settings: { captureMode: 'tab', fullPage: false, savePng: false, savePdf: false }
    });
    assert.equal(started.recording, true);
    assert.equal(started.outputFolder, null);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('checkpoints capture metadata to the selected folder before stop', async () => {
  const originalChrome = globalThis.chrome;
  const originalIndexedDb = globalThis.indexedDB;
  const fixture = createChrome();
  const folder = createResumeFolder({ withPreviousCapture: false });
  globalThis.chrome = fixture.chrome;
  globalThis.indexedDB = createIndexedDb();

  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: true,
        tabId: fixture.liveTab.id,
        windowId: fixture.liveTab.windowId,
        sessionId: fixture.sessionId,
        sequence: 0,
        captures: [],
        outputFolder: { name: folder.directoryHandle.name },
        settings: {
          captureMode: 'tab',
          captureOnClick: true,
          captureOnScroll: true,
          captureApi: false,
          fullPage: false,
          savePng: true,
          savePdf: false
        }
      }
    });
    await saveCaptureFolder(folder.directoryHandle);
    await loadBackground();

    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const captured = await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    const manifest = JSON.parse(folder.written.get('flow-manifest.json'));

    assert.equal(captured.recording, true);
    assert.equal(manifest.screenshotCount, 1);
    assert.equal(manifest.screenshots[0].url, fixture.liveTab.url);
    assert.equal(manifest.screenshots[0].title, fixture.liveTab.title);
    assert.equal(manifest.screenshots[0].reason, 'manual');
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.indexedDB = originalIndexedDb;
  }
});

test('writes the folder manifest once a capture burst has caught up', async () => {
  const originalChrome = globalThis.chrome;
  const originalIndexedDb = globalThis.indexedDB;
  const fixture = createChrome();
  const folder = createResumeFolder({ withPreviousCapture: false });
  globalThis.chrome = fixture.chrome;
  globalThis.indexedDB = createIndexedDb();
  let manifestWrites = 0;
  const realGetFileHandle = folder.directoryHandle.getFileHandle.bind(folder.directoryHandle);
  folder.directoryHandle.getFileHandle = async (name, options) => {
    if (name === 'flow-manifest.json') manifestWrites += 1;
    return realGetFileHandle(name, options);
  };
  let queued = [];

  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: true,
        tabId: fixture.liveTab.id,
        windowId: fixture.liveTab.windowId,
        sessionId: fixture.sessionId,
        sequence: 0,
        captures: [],
        trackedTabIds: [fixture.liveTab.id],
        outputFolder: { name: folder.directoryHandle.name },
        settings: {
          captureMode: 'tab',
          captureOnClick: true,
          captureOnScroll: true,
          captureApi: false,
          fullPage: false,
          savePng: true,
          savePdf: false
        }
      },
      flowRecorderSessionTracking: {
        sessionId: fixture.sessionId,
        tabIds: [fixture.liveTab.id],
        windowIds: [fixture.liveTab.windowId]
      }
    });
    await saveCaptureFolder(folder.directoryHandle);
    await loadBackground();

    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    queued = Array.from({ length: 6 }, (_, index) => sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: `Step ${index + 1}`, actionAt: (index + 1) * 1000 },
      { tab: fixture.liveTab }
    ));
    await Promise.all(queued);

    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.captures.length, 6);
    // Every screenshot is on disk, but the backlog did not pay to rewrite the manifest each time.
    assert.equal(state.captures.every(({ filename }) => folder.written.has(filename)), true);
    assert.ok(manifestWrites < 6, `manifest rewritten ${manifestWrites} times for 6 captures`);
    const manifest = JSON.parse(folder.written.get('flow-manifest.json'));
    assert.equal(manifest.screenshotCount, 6);
  } finally {
    await Promise.allSettled(queued);
    globalThis.chrome = originalChrome;
    globalThis.indexedDB = originalIndexedDb;
  }
});

test('deletes selected screenshots from a folder recording and keeps frames, manifest and selection in step', async () => {
  const originalChrome = globalThis.chrome;
  const originalIndexedDb = globalThis.indexedDB;
  const fixture = createChrome();
  const folder = createResumeFolder({ withPreviousCapture: false });
  globalThis.chrome = fixture.chrome;
  globalThis.indexedDB = createIndexedDb();

  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: true,
        tabId: fixture.liveTab.id,
        windowId: fixture.liveTab.windowId,
        sessionId: fixture.sessionId,
        sequence: 0,
        captures: [],
        trackedTabIds: [fixture.liveTab.id],
        outputFolder: { name: folder.directoryHandle.name },
        settings: {
          captureMode: 'tab', captureOnClick: true, captureOnScroll: true, captureApi: false,
          fullPage: false, savePng: true, savePdf: false
        }
      },
      flowRecorderSessionTracking: {
        sessionId: fixture.sessionId,
        tabIds: [fixture.liveTab.id],
        windowIds: [fixture.liveTab.windowId]
      }
    });
    await saveCaptureFolder(folder.directoryHandle);
    await loadBackground();

    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    for (let index = 1; index <= 3; index += 1) {
      await sendMessage(
        messageListener,
        { type: 'CLICK_CAPTURE', reason: 'click', label: `Step ${index}`, actionAt: index * 1000 },
        { tab: fixture.liveTab }
      );
    }
    const before = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.deepEqual(before.captures.map(({ sequence }) => sequence), [1, 2, 3]);
    const deletedName = before.captures[1].filename;
    await sendMessage(messageListener, { type: 'SET_PDF_EXCLUSIONS', sessionId: fixture.sessionId, excludedSequences: [2, 3] });

    const after = await sendMessage(messageListener, {
      type: 'DELETE_CAPTURES',
      sessionId: fixture.sessionId,
      sequences: [2]
    });
    assert.equal(after.lastError, null);
    assert.equal(after.deletedCount, 1);
    assert.deepEqual(after.captures.map(({ sequence }) => sequence), [1, 3]);
    assert.equal(after.sequence, 3, 'numbering keeps counting so a deleted number is never reused');
    assert.deepEqual(after.pdfExcludedSequences, [], 'remaining screenshots are included again');
    assert.equal(folder.written.has(deletedName), false);
    assert.equal(folder.written.has(before.captures[0].filename), true);

    const stored = fixture.storageSnapshot();
    assert.equal(stored['flowRecorderFrames:2'], undefined);
    assert.ok(stored['flowRecorderFrames:1'] && stored['flowRecorderFrames:3']);

    const manifest = JSON.parse(folder.written.get('flow-manifest.json'));
    assert.equal(manifest.screenshotCount, 2);
    assert.deepEqual(manifest.screenshots.map(({ sequence }) => sequence), [1, 3]);
    assert.ok(manifest.screenshots.every(({ filename }) => filename !== deletedName));
    assert.ok(manifest.debugLog.some((line) => line.includes('CAPTURES_DELETED count=1 sequences=2')));

    const stale = await sendMessage(messageListener, {
      type: 'DELETE_CAPTURES',
      sessionId: 'another-session',
      sequences: [1]
    });
    assert.deepEqual(stale.captures.map(({ sequence }) => sequence), [1, 3]);
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.indexedDB = originalIndexedDb;
  }
});

test('deletes Downloads screenshots by download id and rewrites the Downloads manifest', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  const initialState = fixture.storageSnapshot().flowRecorderState;
  await fixture.setStorage({
    flowRecorderState: { ...initialState, recording: false, sequence: 0, captures: [] }
  });
  globalThis.chrome = fixture.chrome;
  const manifestFrom = (request) => JSON.parse(
    Buffer.from(request.url.split(',')[1], 'base64').toString('utf8')
  );

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const started = await sendMessage(messageListener, {
      type: 'START',
      sessionFolderName: 'Delete Me',
      settings: { captureMode: 'tab', fullPage: false, savePng: true, savePdf: false }
    });
    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    const before = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.ok(before.captures.length >= 2);
    const doomed = before.captures[0];
    assert.ok(Number.isSafeInteger(doomed.downloadId));

    const after = await sendMessage(messageListener, {
      type: 'DELETE_CAPTURES',
      sessionId: started.sessionId,
      sequences: [doomed.sequence]
    });
    assert.equal(after.lastError, null);
    assert.ok(fixture.removedDownloads.includes(doomed.downloadId));
    assert.ok(!after.downloadIds.includes(doomed.downloadId));
    assert.ok(after.captures.every(({ sequence }) => sequence !== doomed.sequence));

    const manifestRequests = fixture.downloadRequests.filter(({ filename }) =>
      filename === 'Jshotz/Delete_Me/flow-manifest.json'
    );
    const latest = manifestFrom(manifestRequests.at(-1));
    assert.equal(latest.screenshotCount, before.captures.length - 1);
    assert.ok(latest.screenshots.every(({ filename }) => filename !== doomed.filename));
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('deletes screenshots after a recording stopped, recreating the record Chrome erased', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  const initialState = fixture.storageSnapshot().flowRecorderState;
  await fixture.setStorage({
    flowRecorderState: { ...initialState, recording: false, sequence: 0, captures: [] }
  });
  globalThis.chrome = fixture.chrome;
  const manifestFrom = (request) => JSON.parse(
    Buffer.from(request.url.split(',')[1], 'base64').toString('utf8')
  );

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const started = await sendMessage(messageListener, {
      type: 'START',
      sessionFolderName: 'Finished Flow',
      settings: { captureMode: 'tab', fullPage: false, savePng: true, savePdf: false }
    });
    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    const stopped = await sendMessage(messageListener, { type: 'STOP', keepFiles: true, createPdf: false });
    assert.equal(stopped.recording, false);
    assert.ok(stopped.completedEvidence);
    const doomed = stopped.captures[0];
    const doomedPath = doomed.filename;
    const staleId = doomed.downloadId;
    fixture.removedDownloads.length = 0;
    const requestsBefore = fixture.downloadRequests.length;
    // Chrome no longer has the record for this id once the screenshot history is erased.
    const realRemoveFile = fixture.chrome.downloads.removeFile;
    fixture.chrome.downloads.removeFile = async (id) => {
      if (id === staleId) throw new Error('Download file already deleted');
      return realRemoveFile(id);
    };

    const after = await sendMessage(messageListener, {
      type: 'DELETE_CAPTURES',
      sessionId: started.sessionId,
      sequences: [doomed.sequence]
    });
    assert.equal(after.lastError, null);
    assert.ok(after.captures.every(({ sequence }) => sequence !== doomed.sequence));
    assert.equal(after.completedEvidence.captureCount, stopped.captures.length - 1);

    const newRequests = fixture.downloadRequests.slice(requestsBefore);
    const overwrite = newRequests.find(({ filename }) => filename === doomedPath);
    assert.ok(overwrite, 'the screenshot path was overwritten so its new record could be removed');
    assert.equal(overwrite.conflictAction, 'overwrite');
    assert.equal(fixture.removedDownloads.length, 1);

    const manifestRequest = newRequests.find(({ filename }) => filename === 'Jshotz/Finished_Flow/flow-manifest.json');
    assert.ok(manifestRequest);
    const manifest = manifestFrom(manifestRequest);
    assert.equal(manifest.screenshotCount, stopped.captures.length - 1);
    assert.ok(manifest.screenshots.every(({ filename }) => filename !== doomedPath));
    assert.notEqual(manifest.endedAt, null);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('reconnects an active recording to an empty selected capture folder', async () => {
  const originalChrome = globalThis.chrome;
  const originalIndexedDb = globalThis.indexedDB;
  const fixture = createChrome();
  const folder = createResumeFolder({ withPreviousCapture: false });
  globalThis.chrome = fixture.chrome;
  globalThis.indexedDB = createIndexedDb();

  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: true,
        tabId: fixture.liveTab.id,
        windowId: fixture.liveTab.windowId,
        sessionId: fixture.sessionId,
        sequence: 0,
        captures: [],
        outputFolder: { name: folder.directoryHandle.name },
        folderAccessNeeded: true,
        settings: {
          captureMode: 'tab',
          captureOnClick: true,
          captureOnScroll: true,
          captureApi: false,
          stampTimestamp: false,
          fullPage: false,
          savePng: true,
          savePdf: true
        }
      }
    });
    await saveCaptureFolder(folder.directoryHandle);
    await loadBackground();

    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const reconnected = await sendMessage(messageListener, { type: 'RECONNECT_CAPTURE_FOLDER' });

    assert.equal(reconnected.recording, true);
    assert.equal(reconnected.folderAccessNeeded, false);
    assert.equal(reconnected.lastError, null);
    assert.equal(
      reconnected.notice,
      'No previous screenshots found in selected folder, JShotz is still capturing the current flows to the selected folder.'
    );

    const captured = await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    assert.equal(captured.sequence, 1);
    assert.ok([...folder.written.keys()].some((name) => /^(Common_|DetailedDT_)?001_.*\.png$/.test(name)));

    folder.setReportedPermission('prompt');    const saved = await sendMessage(messageListener, { type: 'SAVE_FLOW' });
    assert.equal(saved.lastError, null);
    assert.equal(saved.folderAccessNeeded, false);
    assert.match(saved.savedPdfFilename, /^session_before_crash_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}\.pdf$/);
    assert.ok([...folder.written.keys()].includes(saved.savedPdfFilename));
    assert.equal(fixture.exportRequests.length, 0);

    const continued = await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    assert.equal(continued.recording, true);
    assert.equal(continued.outputFolder.name, folder.directoryHandle.name);
    assert.equal(continued.sequence, 2);
    assert.ok([...folder.written.keys()].some((name) => /^(Common_|DetailedDT_)?002_.*\.png$/.test(name)));

    folder.setPermission('denied');
    const denied = await sendMessage(messageListener, { type: 'SAVE_FLOW' });
    assert.equal(denied.folderAccessNeeded, true);
    assert.match(denied.lastError, /^PDF export failed: The selected capture folder needs permission again\./);

    assert.equal(await requestReadWritePermissionFromUserGesture(folder.directoryHandle), true);
    const savedAfterRenewal = await sendMessage(messageListener, { type: 'SAVE_FLOW' });
    assert.equal(savedAfterRenewal.lastError, null);
    assert.equal(savedAfterRenewal.folderAccessNeeded, false);
    assert.ok(folder.written.has(savedAfterRenewal.savedPdfFilename));
    assert.equal(fixture.exportRequests.length, 0);
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.indexedDB = originalIndexedDb;
  }
});

test('inserts clipboard screenshots in sequence and includes their heading and images in PDF and Word evidence', async () => {
  const originalChrome = globalThis.chrome;
  const originalIndexedDb = globalThis.indexedDB;
  const fixture = createChrome();
  const folder = createResumeFolder({ withPreviousCapture: false });
  globalThis.chrome = fixture.chrome;
  globalThis.indexedDB = createIndexedDb();
  const title = 'Relevant Screenshots from Clipboard';
  const dataUrl = 'data:image/png;base64,Y2xpcGJvYXJk';

  try {
    const initial = fixture.storageSnapshot().flowRecorderState;
    await fixture.setStorage({
      flowRecorderState: {
        ...initial,
        tabId: fixture.liveTab.id,
        windowId: fixture.liveTab.windowId,
        sequence: 0,
        captures: [],
        outputFolder: { name: folder.directoryHandle.name },
        settings: { ...initial.settings, savePng: true }
      }
    });
    await saveCaptureFolder(folder.directoryHandle);
    await loadBackground();
    let messageListener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    const message = { type: 'CAPTURE_CLIPBOARD', sessionId: fixture.sessionId, dataUrl };
    const first = sendMessage(messageListener, message);
    const second = sendMessage(messageListener, message);
    const results = await Promise.all([first, second]);
    assert.ok(results.every((state) => !state.error));
    const continued = await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    assert.equal(continued.recording, true);
    assert.deepEqual(continued.captures.map(({ sequence }) => sequence), [1, 2, 3, 4]);
    assert.deepEqual(continued.captures.slice(1, 3).map(({ title: heading, reason, url, apiCalls }) =>
      ({ title: heading, reason, url, apiCalls })), [
      { title, reason: 'clipboard', url: '', apiCalls: 0 },
      { title, reason: 'clipboard', url: '', apiCalls: 0 }
    ]);
    assert.equal(fixture.offscreenMessages[1].titleBar, null);
    assert.deepEqual(fixture.offscreenMessages[1].apiRows, []);
    assert.equal(fixture.offscreenMessages[1].dataUrl, dataUrl);
    assert.equal([...folder.written.keys()].filter((name) => name.endsWith('.png') && !name.startsWith('Clean_')).length, 4);

    // A worker restart must retain clipboard frames and their heading before export.
    await loadBackground();
    messageListener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    await sendMessage(messageListener, { type: 'GET_STATE' });
    const saved = await sendMessage(messageListener, {
      type: 'SAVE_FLOW', outputFormats: ['pdf', 'docx']
    });
    assert.equal(saved.lastError, null);
    const pdf = Buffer.from(folder.written.get(saved.savedOutputFilenames.find((name) => name.endsWith('.pdf')))).toString('latin1');
    const docx = Buffer.from(folder.written.get(saved.savedOutputFilenames.find((name) => name.endsWith('.docx')))).toString('utf8');
    assert.ok(pdf.includes(title), 'the PDF prints the clipboard heading');
    assert.match(pdf, /\/Count 4\b/, 'the PDF includes all four screenshot pages');
    assert.match(docx, /<w:t[^>]*>Relevant Screenshots from Clipboard<\/w:t>/);
    assert.ok(docx.includes('word/media/image4.jpg'), 'Word includes all four screenshot images');
    const manifest = JSON.parse(folder.written.get('flow-manifest.json'));
    assert.equal(manifest.screenshots[1].title, title);
    assert.equal(manifest.screenshots[1].reason, 'clipboard');
    assert.equal(saved.sequence, 4);
    assert.equal(saved.recording, true);
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.indexedDB = originalIndexedDb;
  }
});

test('preserves a clipboard screenshot in the same Downloads flow after a browser crash', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  try {
    const initial = fixture.storageSnapshot().flowRecorderState;
    await fixture.setStorage({
      flowRecorderState: { ...initial, recording: false, sequence: 0, captures: [] }
    });
    await loadBackground();
    let messageListener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    const started = await sendMessage(messageListener, {
      type: 'START',
      sessionFolderName: 'Mixed application flow',
      settings: { captureMode: 'tab', fullPage: false, savePng: true, savePdf: false }
    });
    const pasted = await sendMessage(messageListener, {
      type: 'CAPTURE_CLIPBOARD',
      sessionId: started.sessionId,
      dataUrl: 'data:image/png;base64,Y2xpcGJvYXJk'
    });
    assert.equal(pasted.error, undefined);
    const clipboard = pasted.captures.at(-1);
    assert.equal(clipboard.sequence, started.sequence + 1);
    assert.ok(clipboard.filename.startsWith('Jshotz/Mixed_application_flow/'));
    assert.ok(fixture.downloadRequests.some(({ filename }) => filename === clipboard.filename));

    await loadBackground();
    await fixture.chrome.runtime.onStartup.listeners.at(-1)();
    messageListener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    await sendMessage(messageListener, { type: 'GET_STATE' });
    const resumed = await sendMessage(messageListener, {
      type: 'RESUME_FROM_FOLDER',
      settings: { captureMode: 'tab', fullPage: false, savePng: true, savePdf: false }
    });
    assert.equal(resumed.sessionId, started.sessionId);
    assert.equal(resumed.sequence, pasted.sequence + 1);
    assert.deepEqual(resumed.captures.find(({ sequence }) => sequence === clipboard.sequence), clipboard);
    assert.equal(
      fixture.storageSnapshot()[`flowRecorderFrames:${clipboard.sequence}`].title,
      'Relevant Screenshots from Clipboard'
    );
    const stopped = await sendMessage(messageListener, { type: 'STOP', keepFiles: true, createPdf: false });
    assert.equal(stopped.lastError, null);
    const manifestRequest = fixture.downloadRequests.filter(({ filename }) =>
      filename === 'Jshotz/Mixed_application_flow/flow-manifest.json').at(-1);
    const manifest = JSON.parse(Buffer.from(manifestRequest.url.split(',')[1], 'base64').toString('utf8'));
    assert.equal(manifest.screenshots.find(({ sequence }) => sequence === clipboard.sequence).title, clipboard.title);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('rejects invalid or stale clipboard screenshots and keeps the capture queue usable after image processing fails', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    const initial = await sendMessage(messageListener, { type: 'GET_STATE' });
    const message = {
      type: 'CAPTURE_CLIPBOARD',
      sessionId: initial.sessionId,
      dataUrl: 'data:image/png;base64,Y2xpcGJvYXJk'
    };
    for (const dataUrl of ['https://example.test/image.png', 'data:image/svg+xml;base64,YQ==', null]) {
      const rejected = await sendMessage(messageListener, { ...message, dataUrl });
      assert.match(rejected.error, /supported screenshot image/);
      assert.equal(rejected.sequence, initial.sequence);
    }
    const stale = await sendMessage(messageListener, { ...message, sessionId: 'old-session' });
    assert.match(stale.error, /recording changed or stopped/);

    fixture.setOffscreenProcessFailure(() => new Error('Invalid image bytes'));
    const failed = await sendMessage(messageListener, message);
    assert.match(failed.error, /Invalid image bytes/);
    assert.equal(failed.sequence, initial.sequence);
    assert.equal(fixture.storageSnapshot().jshotzDiagnosticCheckpoint.lastOperation.phase, 'image-processing-failed');
    assert.equal(fixture.storageSnapshot().jshotzDiagnosticCheckpoint.inFlight.length, 0);
    fixture.setOffscreenProcessFailure(null);
    const captured = await sendMessage(messageListener, message);
    assert.equal(captured.error, undefined);
    assert.equal(captured.sequence, initial.sequence + 1);
    assert.equal(captured.captures.at(-1).title, 'Relevant Screenshots from Clipboard');
    assert.ok(fixture.storageSnapshot().flowRecorderLog.some((line) => line.includes('CLIPBOARD_CAPTURE_FAILED')));
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('clipboard screenshots (popup and floating page button) work in every mode and while paused, only from recorded tabs', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  try {
    await loadBackground();
    const listener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    const initial = await sendMessage(listener, { type: 'GET_STATE' });
    const fromTab = (message, tabId) => new Promise((resolve) => listener(message, { tab: { id: tabId } }, resolve));
    const dataUrl = 'data:image/png;base64,Y2xpcGJvYXJk';

    assert.equal((await fromTab({ type: 'PAGE_CLIPBOARD_STATE_REQUEST' }, initial.tabId)).visible, true);
    assert.equal((await fromTab({ type: 'PAGE_CLIPBOARD_STATE_REQUEST' }, 999)).visible, false);
    const outsider = await fromTab({ type: 'CAPTURE_CLIPBOARD_FROM_PAGE', dataUrl }, 999);
    assert.equal(outsider.ok, false);

    const added = await fromTab({ type: 'CAPTURE_CLIPBOARD_FROM_PAGE', dataUrl }, initial.tabId);
    assert.equal(added.ok, true, added.error);
    const after = await sendMessage(listener, { type: 'GET_STATE' });
    assert.equal(after.sequence, initial.sequence + 1);
    assert.equal(after.captures.at(-1).reason, 'clipboard');

    fixture.tabMessages.length = 0;
    await sendMessage(listener, { type: 'SET_PAUSED', paused: true });
    assert.ok(!fixture.tabMessages.some(({ message }) => message.type === 'PAGE_CLIPBOARD_BUTTON' && message.visible === false),
      'pausing keeps the floating button');
    assert.equal((await fromTab({ type: 'PAGE_CLIPBOARD_STATE_REQUEST' }, initial.tabId)).visible, true);
    const paused = await fromTab({ type: 'CAPTURE_CLIPBOARD_FROM_PAGE', dataUrl }, initial.tabId);
    assert.equal(paused.ok, true, paused.error);
    const popupPaused = await sendMessage(listener, {
      type: 'CAPTURE_CLIPBOARD', sessionId: initial.sessionId, dataUrl: 'data:image/png;base64,cG9wdXA='
    });
    assert.equal(popupPaused.error, undefined);
    const pausedState = await sendMessage(listener, { type: 'GET_STATE' });
    assert.equal(pausedState.paused, true);
    assert.equal(pausedState.sequence, initial.sequence + 3);

    await sendMessage(listener, { type: 'SET_PAUSED', paused: false });
    const mobile = await sendMessage(listener, {
      type: 'SET_SETTINGS', settings: { captureMode: 'mobile' }, mobileConfirmed: true
    });
    assert.equal(mobile.settings.captureMode, 'mobile');
    assert.equal((await fromTab({ type: 'PAGE_CLIPBOARD_STATE_REQUEST' }, initial.tabId)).visible, true);
    const mobilePaste = await fromTab({ type: 'CAPTURE_CLIPBOARD_FROM_PAGE', dataUrl: 'data:image/png;base64,bW9iaWxl' }, initial.tabId);
    assert.equal(mobilePaste.ok, true, mobilePaste.error);
    const mobilePopup = await sendMessage(listener, {
      type: 'CAPTURE_CLIPBOARD', sessionId: initial.sessionId, dataUrl: 'data:image/png;base64,bW9iaWxlMg=='
    });
    assert.equal(mobilePopup.error, undefined);
    await sendMessage(listener, { type: 'STOP', keepFiles: false, createPdf: false });
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('the floating Camera button captures the visible screen in every mode and while paused, only from recorded tabs', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  try {
    await loadBackground();
    const listener = fixture.chrome.runtime.onMessage.listeners.at(-1);
    const initial = await sendMessage(listener, { type: 'GET_STATE' });
    const tab = { id: initial.tabId, windowId: 11, url: 'https://example.test/page' };
    const fromTab = (message, sender) => new Promise((resolve) => listener(message, { tab: sender }, resolve));

    const outsider = await fromTab({ type: 'CAPTURE_CAMERA_FROM_PAGE' }, { id: 999, windowId: 1 });
    assert.equal(outsider.ok, false);

    fixture.tabMessages.length = 0;
    const shot = await fromTab({ type: 'CAPTURE_CAMERA_FROM_PAGE' }, tab);
    assert.equal(shot.ok, true, shot.error);
    assert.equal(shot.source, 'tab');
    const visibility = fixture.tabMessages
      .filter(({ message }) => message.type === 'SCREEN_SHARE_ALERT_VISIBILITY')
      .map(({ message }) => message.hidden);
    assert.deepEqual(visibility, [true, false], 'JShotz overlays are hidden for the shot');
    const after = await sendMessage(listener, { type: 'GET_STATE' });
    assert.equal(after.sequence, initial.sequence + 1);
    assert.equal(after.captures.at(-1).reason, 'camera');
    assert.equal(after.captures.at(-1).title, 'Manual screenshot (Camera)');

    await sendMessage(listener, { type: 'SET_PAUSED', paused: true });
    const paused = await fromTab({ type: 'CAPTURE_CAMERA_FROM_PAGE' }, tab);
    assert.equal(paused.ok, true, paused.error);
    assert.equal((await sendMessage(listener, { type: 'GET_STATE' })).sequence, initial.sequence + 2);

    await sendMessage(listener, { type: 'SET_PAUSED', paused: false });
    await sendMessage(listener, { type: 'SET_SETTINGS', settings: { captureMode: 'mobile' }, mobileConfirmed: true });
    const mobile = await fromTab({ type: 'CAPTURE_CAMERA_FROM_PAGE' }, tab);
    assert.equal(mobile.ok, true, mobile.error);
    assert.equal((await sendMessage(listener, { type: 'GET_STATE' })).sequence, initial.sequence + 3);
    await sendMessage(listener, { type: 'STOP', keepFiles: false, createPdf: false });
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('suggests a complete timestamped filename within the filename limit for long evidence folders', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;
  try {
    const initial = fixture.storageSnapshot().flowRecorderState;
    await fixture.setStorage({
      flowRecorderState: { ...initial, sessionFolderName: 'A'.repeat(100) }
    });
    await loadBackground();
    const state = await sendMessage(fixture.chrome.runtime.onMessage.listeners.at(-1), { type: 'GET_STATE' });
    assert.equal(state.suggestedOutputFilename.length, 120);
    assert.match(state.suggestedOutputFilename, /^A{96}_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}$/);
    assert.equal(state.sessionFolderName, 'A'.repeat(100));
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('stops and saves PDF and Word documents with the same custom filename in the original evidence folder', async () => {
  const originalChrome = globalThis.chrome;
  const originalIndexedDb = globalThis.indexedDB;
  const fixture = createChrome();
  const folder = createResumeFolder({ withPreviousCapture: false });
  globalThis.chrome = fixture.chrome;
  globalThis.indexedDB = createIndexedDb();

  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: true,
        tabId: fixture.liveTab.id,
        windowId: fixture.liveTab.windowId,
        sessionId: fixture.sessionId,
        sequence: 1,
        captures: [{ sequence: 1, title: 'Recovered page', note: 'Check the confirmation' }],
        outputFolder: { name: folder.directoryHandle.name },
        settings: {
          captureMode: 'tab',
          captureOnClick: true,
          captureOnScroll: true,
          captureApi: false,
          stampTimestamp: false,
          fullPage: false,
          savePng: true,
          savePdf: true
        }
      },
      'flowRecorderFrames:1': {
        sequence: 1,
        title: 'Recovered page',
        note: 'Check the confirmation',
        url: 'https://example.test/recovered',
        time: '2026-09-13 10:00 UTC',
        base64: 'cHJvYmU=',
        width: 1,
        height: 1
      }
    });
    await saveCaptureFolder(folder.directoryHandle);
    await loadBackground();

    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.match(state.suggestedOutputFilename, /^session_before_crash_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}$/);
    const saved = await sendMessage(messageListener, {
      type: 'STOP',
      keepFiles: true,
      reveal: true,
      outputFilename: 'Review: sign off.docx',
      outputFormats: ['pdf', 'docx']
    });

    assert.equal(saved.recording, false);
    assert.equal(saved.fileLocationOpened, true);
    assert.equal(saved.fileLocationFallback, false);
    assert.equal(saved.savedOutputFilenames.length, 2);
    const pdfBase = saved.savedOutputFilenames[0].replace(/\.pdf$/, '');
    const docxBase = saved.savedOutputFilenames[1].replace(/\.docx$/, '');
    assert.equal(pdfBase, 'Review-_sign_off');
    assert.equal(docxBase, pdfBase);
    assert.equal(saved.savedPdfFilename, `${pdfBase}.pdf`);
    assert.ok(folder.written.has(`${pdfBase}.pdf`));
    assert.ok(folder.written.has(`${pdfBase}.docx`));
    assert.equal(fixture.exportRequests.length, 0);
    assert.deepEqual(fixture.folderViewerRequests, [{
      url: 'chrome-extension://jshotz-test/folder-viewer.html'
    }]);
    assert.deepEqual(fixture.revealedDownloads, []);
    const manifest = JSON.parse(folder.written.get('flow-manifest.json'));
    assert.ok(
      manifest.debugLog.some((line) =>
        line.includes(`FILE_SAVE status=completed type=pdf destination=selected-folder filename=${pdfBase}.pdf`)
      )
    );
    assert.ok(
      manifest.debugLog.some((line) =>
        line.includes(`FILE_SAVE status=completed type=docx destination=selected-folder filename=${pdfBase}.docx`)
      )
    );
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.indexedDB = originalIndexedDb;
  }
});

test('generates versioned evidence documents from a stopped selected-folder recording', async () => {
  const originalChrome = globalThis.chrome;
  const originalIndexedDb = globalThis.indexedDB;
  const fixture = createChrome();
  const folder = createResumeFolder({ withPreviousCapture: false });
  globalThis.chrome = fixture.chrome;
  globalThis.indexedDB = createIndexedDb();

  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: true,
        tabId: fixture.liveTab.id,
        windowId: fixture.liveTab.windowId,
        sessionId: fixture.sessionId,
        sequence: 1,
        captures: [{ sequence: 1, title: 'Recovered page', note: 'Evidence note' }],
        outputFolder: { name: folder.directoryHandle.name },
        settings: {
          captureMode: 'tab',
          captureOnClick: true,
          captureOnScroll: true,
          captureApi: false,
          stampTimestamp: false,
          fullPage: false,
          savePng: true,
          savePdf: true
        }
      },
      'flowRecorderFrames:1': {
        sequence: 1,
        title: 'Recovered page',
        note: 'Evidence note',
        url: 'https://example.test/recovered',
        time: '2026-09-14 20:00 UTC',
        base64: 'cHJvYmU=',
        width: 1,
        height: 1
      }
    });
    await saveCaptureFolder(folder.directoryHandle);
    await loadBackground();

    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const stopped = await sendMessage(messageListener, {
      type: 'STOP',
      keepFiles: true,
      outputFilename: 'review-package',
      outputFormats: ['pdf']
    });

    assert.equal(stopped.recording, false);
    assert.deepEqual(stopped.completedEvidence && {
      sessionId: stopped.completedEvidence.sessionId,
      captureCount: stopped.completedEvidence.captureCount,
      outputFolderName: stopped.completedEvidence.outputFolderName
    }, {
      sessionId: fixture.sessionId,
      captureCount: 1,
      outputFolderName: folder.directoryHandle.name
    });
    assert.ok(folder.written.has(stopped.savedPdfFilename));

    const evidence = await sendMessage(messageListener, {
      type: 'GENERATE_EVIDENCE',
      outputFilename: 'review-package',
      outputFormats: ['pdf', 'docx'],
      excludedSequences: []
    });

    assert.equal(evidence.recording, false);
    assert.equal(evidence.lastError, null);
    assert.equal(evidence.completedEvidence.sessionId, fixture.sessionId);
    assert.equal(evidence.savedOutputFilenames.length, 2);
    assert.match(evidence.savedOutputFilenames[0], /^review-package_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}(?:_\d+)?\.pdf$/);
    assert.match(evidence.savedOutputFilenames[1], /^review-package_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}(?:_\d+)?\.docx$/);
    assert.equal(evidence.savedOutputFilenames[0].replace(/\.pdf$/, ''), evidence.savedOutputFilenames[1].replace(/\.docx$/, ''));
    assert.ok(folder.written.has(evidence.savedOutputFilenames[0]));
    assert.ok(folder.written.has(evidence.savedOutputFilenames[1]));
    assert.deepEqual(
      Array.from(folder.written.get(evidence.savedOutputFilenames[1]).subarray(0, 4)),
      [0x50, 0x4b, 0x03, 0x04]
    );
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.indexedDB = originalIndexedDb;
  }
});

test('versions evidence documents in the prior Downloads session directory', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: false,
        sessionId: fixture.sessionId,
        sequence: 1,
        captures: [{ sequence: 1, title: 'Recovered page', note: '' }],
        completedEvidence: {
          sessionId: fixture.sessionId,
          captureCount: 1,
          outputFolderName: null,
          downloadDirectory: `flow-captures/${fixture.sessionId}`,
          completedAt: '2026-09-14T20:00:00.000Z'
        },
        settings: {
          captureMode: 'tab',
          captureOnClick: true,
          captureOnScroll: true,
          captureApi: false,
          stampTimestamp: false,
          fullPage: false,
          savePng: true,
          savePdf: true
        }
      },
      'flowRecorderFrames:1': {
        sequence: 1,
        title: 'Recovered page',
        note: '',
        url: 'https://example.test/recovered',
        time: '2026-09-14 20:00 UTC',
        base64: 'cHJvYmU=',
        width: 1,
        height: 1
      }
    });
    fixture.addExistingDownload(`flow-captures/${fixture.sessionId}/REVIEW-PACKAGE.DOCX`);
    await loadBackground();

    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const evidence = await sendMessage(messageListener, {
      type: 'GENERATE_EVIDENCE',
      outputFilename: 'review-package',
      outputFormats: ['pdf', 'docx']
    });

    assert.equal(evidence.lastError, null);
    assert.match(evidence.savedPdfFilename, /^review-package_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}\.pdf$/);
    assert.equal(evidence.savedOutputFilenames[1], evidence.savedPdfFilename.replace(/\.pdf$/, '.docx'));
    const outputRequest = fixture.exportRequests.at(-1);
    const output = JSON.parse(new URL(outputRequest.url, 'https://extension.test').searchParams.get('outputs'))[0];
    assert.equal(output.filename, `flow-captures/${fixture.sessionId}/${evidence.savedPdfFilename}`);
    assert.ok(fixture.downloadSearchQueries.some((query) => Object.keys(query).length === 0));
    assert.deepEqual(fixture.downloadUiEvents, ['ui:false', 'ui:true']);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

const CLEAN_TEST_SETTINGS = {
  captureMode: 'api',
  captureOnClick: true,
  captureOnScroll: true,
  captureApi: true,
  stampTimestamp: false,
  fullPage: false,
  savePng: true,
  savePdf: true,
  cleanDocument: true
};

// API frame (viewport + API table), a Screen frame with its own tab viewport, and a Screen frame without one.
function cleanTestFrames() {
  const base = { url: 'https://example.test/flow', note: '', base64: 'cHJvYmU=', width: 1, height: 1 };
  return {
    'flowRecorderFrames:1': {
      ...base, sequence: 1, title: 'Api step', mode: 'api', time: '2026-09-14 20:00 UTC',
      apiRows: [{ name: 'GET /a\n[200]', origin: 'Origin: x', headers: 'Accept: a', payload: 'p', response: 'r', outcome: 'success' }]
    },
    'flowRecorderFrames:2': {
      ...base, sequence: 2, title: 'Screen step', mode: 'screen', time: '2026-09-14 20:01 UTC',
      cleanBase64: 'Y2xlYW4=', cleanWidth: 2, cleanHeight: 2
    },
    'flowRecorderFrames:3': { ...base, sequence: 3, title: 'Screen without viewport', mode: 'screen', time: '2026-09-14 20:02 UTC' }
  };
}

function pdfPageCount(bytes) {
  return Number(/\/Count (\d+)/.exec(Buffer.from(bytes).toString('latin1'))?.[1]);
}

test('Clean Document turns on for API and Screen, survives a switch to Tab, and ends with the recording', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    let state = await sendMessage(messageListener, { type: 'GET_STATE' });
    assert.equal(state.settings.cleanDocument, false);

    state = await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { captureMode: 'api' } });
    assert.equal(state.settings.cleanDocument, true);
    state = await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { captureMode: 'tab' } });
    assert.equal(state.settings.cleanDocument, true, 'stays on after leaving API mode');

    const stopped = await sendMessage(messageListener, { type: 'STOP', keepFiles: true, createPdf: false });
    assert.equal(stopped.settings.cleanDocument, false);
    assert.equal(stopped.completedEvidence.cleanDocument, true);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('stop writes Clean_ PDF and Word copies made of tab-viewport screens, then evidence generation repeats them', async () => {
  const originalChrome = globalThis.chrome;
  const originalIndexedDb = globalThis.indexedDB;
  const fixture = createChrome();
  const folder = createResumeFolder({ withPreviousCapture: false });
  globalThis.chrome = fixture.chrome;
  globalThis.indexedDB = createIndexedDb();

  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: true,
        tabId: fixture.liveTab.id,
        windowId: fixture.liveTab.windowId,
        sessionId: fixture.sessionId,
        sequence: 3,
        captures: [1, 2, 3].map((sequence) => ({ sequence, title: `Step ${sequence}` })),
        outputFolder: { name: folder.directoryHandle.name },
        settings: CLEAN_TEST_SETTINGS
      },
      ...cleanTestFrames()
    });
    await saveCaptureFolder(folder.directoryHandle);
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];

    const stopped = await sendMessage(messageListener, {
      type: 'STOP', keepFiles: true, outputFilename: 'Review', outputFormats: ['pdf', 'docx']
    });
    assert.deepEqual(stopped.savedOutputFilenames, ['Review.pdf', 'Review.docx', 'Clean_Review.pdf', 'Clean_Review.docx']);
    assert.equal(pdfPageCount(folder.written.get('Review.pdf')), 3);
    const cleanPdf = Buffer.from(folder.written.get('Clean_Review.pdf')).toString('latin1');
    assert.equal(pdfPageCount(folder.written.get('Clean_Review.pdf')), 2, 'the screen frame without a viewport is left out');
    assert.ok(!cleanPdf.includes('API calls in this step'), 'no API table in the clean copy');
    assert.match(cleanPdf, /Tab \\\(viewport only\\\)/);
    assert.deepEqual(Array.from(folder.written.get('Clean_Review.docx').subarray(0, 4)), [0x50, 0x4b, 0x03, 0x04]);
    assert.equal(stopped.settings.cleanDocument, false);
    assert.equal(stopped.completedEvidence.cleanDocument, true);

    const evidence = await sendMessage(messageListener, {
      type: 'GENERATE_EVIDENCE', outputFilename: 'package', outputFormats: ['pdf']
    });
    assert.deepEqual(evidence.savedOutputFilenames, ['package.pdf', 'Clean_package.pdf']);
    assert.ok(folder.written.has('Clean_package.pdf'));
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.indexedDB = originalIndexedDb;
  }
});

test('Downloads evidence asks the exporter for Clean_ copies in the same session folder', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await fixture.setStorage({
      flowRecorderState: {
        recording: false,
        sessionId: fixture.sessionId,
        sequence: 3,
        captures: [1, 2, 3].map((sequence) => ({ sequence, title: `Step ${sequence}` })),
        completedEvidence: {
          sessionId: fixture.sessionId,
          captureCount: 3,
          outputFolderName: null,
          downloadDirectory: `flow-captures/${fixture.sessionId}`,
          completedAt: '2026-09-14T20:00:00.000Z',
          cleanDocument: true
        },
        settings: { ...CLEAN_TEST_SETTINGS, cleanDocument: false }
      },
      ...cleanTestFrames()
    });
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];

    const evidence = await sendMessage(messageListener, {
      type: 'GENERATE_EVIDENCE', outputFilename: 'review', outputFormats: ['pdf', 'docx']
    });
    assert.equal(evidence.lastError, null);
    const outputs = JSON.parse(
      new URL(fixture.exportRequests.at(-1).url, 'https://extension.test').searchParams.get('outputs')
    );
    const dir = `flow-captures/${fixture.sessionId}`;
    assert.deepEqual(outputs.filter((output) => !output.clean).map((output) => output.filename.replace(`${dir}/`, '')),
      evidence.savedOutputFilenames.filter((name) => !name.startsWith('Clean_')));
    assert.deepEqual(outputs.filter((output) => output.clean).map((output) => output.filename),
      evidence.savedOutputFilenames.filter((name) => name.startsWith('Clean_')).map((name) => `${dir}/${name}`));
    assert.equal(outputs.filter((output) => output.clean).length, 2);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('no Clean_ copy is made when no screenshot has a tab-viewport version', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    const frames = cleanTestFrames();
    await fixture.setStorage({
      flowRecorderState: {
        recording: false,
        sessionId: fixture.sessionId,
        sequence: 1,
        captures: [{ sequence: 3, title: 'Screen without viewport' }],
        completedEvidence: {
          sessionId: fixture.sessionId, captureCount: 1, outputFolderName: null,
          downloadDirectory: `flow-captures/${fixture.sessionId}`, completedAt: '2026-09-14T20:00:00.000Z',
          cleanDocument: true
        },
        settings: CLEAN_TEST_SETTINGS
      },
      'flowRecorderFrames:3': frames['flowRecorderFrames:3']
    });
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const evidence = await sendMessage(messageListener, {
      type: 'GENERATE_EVIDENCE', outputFilename: 'review', outputFormats: ['pdf']
    });
    assert.equal(evidence.savedOutputFilenames.length, 1);
    assert.ok(fixture.storageSnapshot().flowRecorderLog.some((line) => line.includes('CLEAN_DOCUMENT_SKIPPED')));
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('a Screen capture with Clean Document grabs and stores the tab viewport beside the screen frame', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await fixture.setStorage({
      flowRecorderState: {
        ...fixture.storageSnapshot().flowRecorderState,
        streamActive: true,
        screenShareStatus: 'healthy',
        screenShareId: 'screen-fixture-0',
        screenWindowId: 71,
        settings: {
          ...fixture.storageSnapshot().flowRecorderState.settings,
          captureMode: 'screen',
          savePng: false,
          cleanDocument: true
        }
      }
    });
    const before = fixture.captureCount();
    await sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: 'Continue', actionAt: Date.now() },
      { tab: fixture.liveTab }
    );
    await waitForCondition(
      () => fixture.storageSnapshot()['flowRecorderFrames:41'],
      'The Screen capture was not stored.'
    );
    assert.equal(fixture.captureCount(), before + 1, 'one extra tab-viewport grab');
    const frame = fixture.storageSnapshot()['flowRecorderFrames:41'];
    assert.equal(frame.mode, 'screen');
    assert.equal(frame.cleanBase64, 'cHJvYmU=');
    assert.equal(frame.cleanWidth, 1);
    const [screenCall, cleanCall] = fixture.offscreenMessages;
    assert.equal(cleanCall.wantPng, false);
    assert.deepEqual(cleanCall.apiRows, []);
    assert.equal(cleanCall.highlight, null);
    assert.ok(screenCall);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('a DevTools capture saves a DetailedDT and a Clean screenshot and deletes both together', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    const base = fixture.storageSnapshot().flowRecorderState;
    await fixture.setStorage({
      flowRecorderState: {
        ...base,
        streamActive: true,
        screenShareStatus: 'healthy',
        screenShareId: 'screen-fixture-0',
        screenWindowId: 71,
        settings: { ...base.settings, captureMode: 'screen', savePng: true, cleanDocument: true }
      }
    });
    await sendMessage(
      messageListener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: 'Continue', actionAt: Date.now() },
      { tab: fixture.liveTab }
    );
    await waitForCondition(
      () => fixture.storageSnapshot()['flowRecorderFrames:41'],
      'The Screen capture was not stored.'
    );
    const state = await sendMessage(messageListener, { type: 'GET_STATE' });
    const capture = state.captures.find(({ sequence }) => sequence === 41);
    const pngs = fixture.downloadRequests.map(({ filename }) => filename.split('/').pop()).filter((name) => name.endsWith('.png'));
    assert.deepEqual(pngs.map((name) => name.split('_')[0]), ['DetailedDT', 'Clean']);
    assert.equal(capture.role, 'detailedDT');
    assert.match(capture.filename, /\/DetailedDT_041_/);
    assert.match(capture.cleanFilename, /\/Clean_041_/);
    assert.ok(Number.isSafeInteger(capture.cleanDownloadId));
    assert.equal(fixture.storageSnapshot()['flowRecorderFrames:41'].role, 'detailedDT');
    const storedFrame = fixture.storageSnapshot()['flowRecorderFrames:41'];
    assert.equal(storedFrame.reason, 'click');
    assert.ok(Number.isSafeInteger(storedFrame.requestEpoch));
    assert.equal(capture.requestEpoch, storedFrame.requestEpoch);
    assert.equal(capture.requestSequence, storedFrame.requestSequence);

    const after = await sendMessage(messageListener, {
      type: 'DELETE_CAPTURES', sessionId: state.sessionId, sequences: [41]
    });
    assert.equal(after.lastError, null);
    assert.ok(fixture.removedDownloads.includes(capture.downloadId));
    assert.ok(fixture.removedDownloads.includes(capture.cleanDownloadId));
    assert.ok(!after.downloadIds.includes(capture.cleanDownloadId));
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('an API capture saves a DetailedAPI screenshot with its table and a Clean one without it', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { captureMode: 'api', savePng: true } });
    await sendMessage(messageListener, {
      type: 'API_CAPTURE',
      detail: { outcome: 'success', url: 'https://example.test/api/a', method: 'GET', status: 200, body: '{}' }
    }, { tab: fixture.liveTab, url: fixture.liveTab.url });
    await sendMessage(messageListener, { type: 'CLICK_CAPTURE', reason: 'click', label: 'Go' }, { tab: fixture.liveTab });
    await waitForCondition(() => fixture.storageSnapshot()['flowRecorderFrames:41'], 'The API capture was not stored.');
    const request = fixture.offscreenMessages.find((message) => message.apiRows?.length);
    assert.equal(request.wantCleanPng, true);
    const names = fixture.downloadRequests.map(({ filename }) => filename.split('/').pop()).filter((name) => name.endsWith('.png'));
    assert.deepEqual(names.map((name) => name.split('_')[0]), ['DetailedAPI', 'Clean']);
    assert.equal(fixture.storageSnapshot()['flowRecorderFrames:41'].role, 'detailedAPI');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('a manual Clean Document uncheck survives mode switches until the recording stops', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'GET_STATE' });
    let state = await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { captureMode: 'api' } });
    assert.equal(state.settings.cleanDocument, true);
    state = await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { cleanDocument: false } });
    assert.equal(state.settings.cleanDocument, false);
    assert.equal(state.settings.cleanDocumentOptOut, true);
    state = await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { captureMode: 'tab' } });
    state = await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { captureMode: 'api' } });
    assert.equal(state.settings.cleanDocument, false, 'switching modes does not re-enable it');

    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    const names = fixture.downloadRequests.map(({ filename }) => filename.split('/').pop()).filter((name) => name.endsWith('.png'));
    assert.ok(names.every((name) => /^\d{3}_/.test(name)), 'no prefixes without Clean Document');

    state = await sendMessage(messageListener, { type: 'SET_SETTINGS', settings: { cleanDocument: true } });
    assert.equal(state.settings.cleanDocumentOptOut, false);
    const stopped = await sendMessage(messageListener, { type: 'STOP', keepFiles: true, createPdf: false });
    assert.equal(stopped.settings.cleanDocumentOptOut, false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('a Detailed screenshot and its Clean twin resume as one step and the actions file records both', async () => {
  const folder = createResumeFolder({ withPreviousCapture: false });
  const png = Uint8Array.from([112, 114, 111, 98, 101]);
  const entries = [
    { sequence: 1, title: 'Home', reason: 'click', label: 'Open', mode: 'tab', role: 'common',
      actionAt: '2026-09-12T10:00:00.000Z', filename: 'Common_001_a_Home.png' },
    { sequence: 2, title: 'Form', reason: 'click', label: 'Save', mode: 'screen', role: 'detailedDT',
      actionAt: '2026-09-12T10:00:05.000Z', filename: 'DetailedDT_002_b_Form.png', cleanFilename: 'Clean_002_b_Form.png' }
  ];
  for (const name of ['Common_001_a_Home.png', 'DetailedDT_002_b_Form.png', 'Clean_002_b_Form.png']) {
    folder.addFile(name, png, 'image/png');
  }
  await writeCaptureFolderManifest(folder.directoryHandle, 'session_x', entries);

  const actions = JSON.parse(folder.written.get('flow-actions.json'));
  assert.deepEqual(actions.actions.map(({ order, role }) => [order, role]), [[1, 'common'], [2, 'detailedDT']]);
  assert.deepEqual(actions.actions[0].documents, { regular: 'Common_001_a_Home.png', clean: 'Common_001_a_Home.png' });
  assert.deepEqual(actions.actions[1].documents, { regular: 'DetailedDT_002_b_Form.png', clean: 'Clean_002_b_Form.png' });

  const restored = await scanCaptureFolder(folder.directoryHandle);
  assert.equal(restored.captures.length, 2, 'the Clean twin is not a separate step');
  assert.equal(restored.captures[1].entry.role, 'detailedDT');
  assert.equal(restored.captures[1].cleanFileHandle.name, 'Clean_002_b_Form.png');
  assert.equal(restored.captures[0].cleanFileHandle, null);
});

test('a modal click uses the picture taken when the pointer went down, but only if it was taken before the click', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const listener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(listener, { type: 'GET_STATE' });
    const tab = { tab: fixture.liveTab, url: fixture.liveTab.url };
    const modal = { left: 10, top: 10, width: 300, height: 200, viewportWidth: 1280, viewportHeight: 720, compact: true };
    const before = fixture.captureCount();

    await sendMessage(listener, { type: 'PRE_CLICK_GRAB', pageUrl: fixture.liveTab.url }, tab);
    await waitForCondition(() => fixture.captureCount() === before + 1, 'The pre-click picture was not taken.');
    await sendMessage(
      listener,
      { type: 'CLICK_CAPTURE', reason: 'modal-click', label: 'Done', modal, actionAt: Date.now() + 20, pageUrl: fixture.liveTab.url },
      tab
    );
    await waitForCondition(() => fixture.storageSnapshot()['flowRecorderFrames:41'], 'The modal click was not stored.');
    assert.equal(fixture.captureCount(), before + 1, 'the click reused the earlier picture instead of taking another');
    const used = fixture.storageSnapshot()['flowRecorderFrames:41'];
    assert.equal(used.reason, 'modal-click');
    assert.ok(used.imageLagMs <= 0, `taken before the click (lag ${used.imageLagMs})`);

    // A picture older than the window is not trusted: the click takes its own.
    await sendMessage(listener, { type: 'PRE_CLICK_GRAB', pageUrl: fixture.liveTab.url }, tab);
    await waitForCondition(() => fixture.captureCount() === before + 2, 'The second pre-click picture was not taken.');
    await sendMessage(
      listener,
      { type: 'CLICK_CAPTURE', reason: 'modal-click', label: 'Close', modal, actionAt: Date.now() - 9000, pageUrl: fixture.liveTab.url },
      tab
    );
    await waitForCondition(() => fixture.storageSnapshot()['flowRecorderFrames:42'], 'The second modal click was not stored.');
    assert.equal(fixture.captureCount(), before + 3);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('records how far from its action every screenshot was taken', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const listener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(listener, { type: 'GET_STATE' });
    await sendMessage(listener, { type: 'CLICK_CAPTURE', reason: 'click', label: 'Save', actionAt: Date.now() }, { tab: fixture.liveTab });
    await waitForCondition(() => fixture.storageSnapshot()['flowRecorderFrames:41'], 'The click was not stored.');
    const frame = fixture.storageSnapshot()['flowRecorderFrames:41'];
    assert.ok(Number.isFinite(frame.imageLagMs), 'a click records its lag');
    const state = await sendMessage(listener, { type: 'GET_STATE' });
    assert.equal(state.captures.find(({ sequence }) => sequence === 41).imageLagMs, frame.imageLagMs);
    await sendMessage(listener, { type: 'CAPTURE_NOW' });
    const manual = fixture.storageSnapshot()['flowRecorderFrames:42'];
    assert.ok(Number.isFinite(manual.imageLagMs), 'a manual capture records its lag');
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('the marker follows the clicked element to where the page moved it before the picture was taken', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const listener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(listener, { type: 'GET_STATE' });
    const rect = (top) => ({
      left: 300, top, width: 120, height: 32, viewportWidth: 1280, viewportHeight: 720, dpr: 1
    });
    fixture.setTabMessageResponder((_tabId, message) =>
      message.type === 'GET_ACTION_HIGHLIGHT' ? { found: true, highlight: rect(470) } : {});
    await sendMessage(
      listener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: 'Get a new code', actionAt: Date.now(), highlight: rect(400) },
      { tab: fixture.liveTab }
    );
    await waitForCondition(() => fixture.storageSnapshot()['flowRecorderFrames:41'], 'The click was not stored.');
    assert.equal(fixture.offscreenMessages.at(-1).highlight.top, 470);

    // An element that is no longer on screen gets no marker.
    fixture.setTabMessageResponder((_tabId, message) =>
      message.type === 'GET_ACTION_HIGHLIGHT' ? { found: true, highlight: null } : {});
    await sendMessage(
      listener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: 'Next', actionAt: Date.now(), highlight: rect(400) },
      { tab: fixture.liveTab }
    );
    await waitForCondition(() => fixture.storageSnapshot()['flowRecorderFrames:42'], 'The second click was not stored.');
    assert.equal(fixture.offscreenMessages.at(-1).highlight, null);

    // A page with no answer keeps the marker measured at the action.
    fixture.setTabMessageResponder(null);
    await sendMessage(
      listener,
      { type: 'CLICK_CAPTURE', reason: 'click', label: 'Save', actionAt: Date.now(), highlight: rect(400) },
      { tab: fixture.liveTab }
    );
    await waitForCondition(() => fixture.storageSnapshot()['flowRecorderFrames:43'], 'The third click was not stored.');
    assert.equal(fixture.offscreenMessages.at(-1).highlight.top, 400);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('Capture field edits is on by default and, when off, field edits are not recorded', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const listener = fixture.chrome.runtime.onMessage.listeners[0];
    let state = await sendMessage(listener, { type: 'GET_STATE' });
    assert.notEqual(state.settings.captureFieldEdits, false);
    const before = state.captures.length;

    await sendMessage(listener, { type: 'CLICK_CAPTURE', reason: 'field-edited', label: 'First name edited', actionAt: Date.now() }, { tab: fixture.liveTab });
    await waitForCondition(() => fixture.storageSnapshot()['flowRecorderFrames:41'], 'The field edit was not stored.');

    await sendMessage(listener, { type: 'SET_SETTINGS', settings: { captureFieldEdits: false } });
    await sendMessage(listener, { type: 'CLICK_CAPTURE', reason: 'field-edited', label: 'Last name edited', actionAt: Date.now() }, { tab: fixture.liveTab });
    await sendMessage(listener, { type: 'CLICK_CAPTURE', reason: 'modal-edited', label: 'Comment edited', actionAt: Date.now() }, { tab: fixture.liveTab });
    await sendMessage(listener, { type: 'CLICK_CAPTURE', reason: 'click', label: 'Continue', actionAt: Date.now() }, { tab: fixture.liveTab });
    await waitForCondition(() => fixture.storageSnapshot()['flowRecorderFrames:42'], 'The click was not stored.');
    state = await sendMessage(listener, { type: 'GET_STATE' });
    assert.deepEqual(state.captures.slice(before).map(({ reason }) => reason), ['field-edited', 'click']);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('a step that could only be grabbed after its page was replaced says so and carries no marker', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const listener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(listener, { type: 'GET_STATE' });
    const highlight = { left: 10, top: 10, width: 100, height: 30, viewportWidth: 1280, viewportHeight: 720, dpr: 1 };
    await sendMessage(
      listener,
      {
        type: 'CLICK_CAPTURE', reason: 'link', label: 'Sign in or register', actionAt: Date.now(), highlight,
        pageUrl: 'https://example.test/the-page-with-the-link'
      },
      { tab: fixture.liveTab }
    );
    await waitForCondition(() => fixture.storageSnapshot()['flowRecorderFrames:41'], 'The link step was not stored.');
    const frame = fixture.storageSnapshot()['flowRecorderFrames:41'];
    assert.equal(frame.pageChanged, true);
    assert.equal(fixture.offscreenMessages.at(-1).highlight, null);
    const state = await sendMessage(listener, { type: 'GET_STATE' });
    assert.equal(state.captures.find(({ sequence }) => sequence === 41).pageChanged, true);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('logs why the page ignored an edit', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const listener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(listener, { type: 'GET_STATE' });
    await sendMessage(
      listener,
      { type: 'EDIT_TRACE', decision: 'ignored-behind-dialog', tag: 'input', inputType: 'email', pageUrl: fixture.liveTab.url },
      { tab: fixture.liveTab, url: fixture.liveTab.url }
    );
    const log = fixture.storageSnapshot().flowRecorderLog || [];
    const state = await sendMessage(listener, { type: 'GET_STATE' });
    assert.equal(state.recording, true);
    assert.ok(
      log.some((line) => line.includes('CONTENT_EDIT') && line.includes('ignored-behind-dialog') && line.includes('type=email')),
      'the trace is in the debug log'
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('opens a non-revealing final-save output dialog without ending the recording', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    await sendMessage(messageListener, { type: 'CAPTURE_NOW' });

    const state = await sendMessage(messageListener, {
      type: 'OPEN_OUTPUT_DIALOG',
      mode: 'final',
      reveal: true
    });

    assert.equal(state.recording, true);
    assert.match(
      new URL(fixture.outputDialogRequests.at(-1).url, 'https://extension.test').pathname,
      /output-dialog\.html$/
    );
    assert.equal(
      new URL(fixture.outputDialogRequests.at(-1).url, 'https://extension.test').searchParams.get('mode'),
      'final'
    );
    assert.equal(
      new URL(fixture.outputDialogRequests.at(-1).url, 'https://extension.test').searchParams.has('reveal'), false
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('persists a 50-character screenshot note with its capture frame', async () => {
  const originalChrome = globalThis.chrome;
  const fixture = createChrome();
  globalThis.chrome = fixture.chrome;

  try {
    await loadBackground();
    const messageListener = fixture.chrome.runtime.onMessage.listeners[0];
    const captured = await sendMessage(messageListener, { type: 'CAPTURE_NOW' });
    const sequence = captured.sequence;
    const note = 'Verify that the confirmation message is visible.';

    const noted = await sendMessage(messageListener, {
      type: 'SET_CAPTURE_NOTE',
      sessionId: captured.sessionId,
      sequence,
      note
    });

    assert.equal(noted.captures.find((capture) => capture.sequence === sequence)?.note, note);
    assert.equal(fixture.storageSnapshot()[`flowRecorderFrames:${sequence}`]?.note, note);

    const rejected = await sendMessage(messageListener, {
      type: 'SET_CAPTURE_NOTE',
      sessionId: captured.sessionId,
      sequence,
      note: 'x'.repeat(51)
    });
    assert.match(rejected.lastError, /50 characters or fewer/);
    assert.equal(
      fixture.storageSnapshot()[`flowRecorderFrames:${sequence}`]?.note,
      note
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});
