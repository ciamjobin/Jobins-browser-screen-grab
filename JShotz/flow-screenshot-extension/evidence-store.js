// Screenshot frames (megabytes each) and the debug log used to live in chrome.storage.local. That is
// one LevelDB shared by every extension and served by Chrome's browser process, so large reads and
// writes there stall the browser and, on managed machines with file-scanning agents, were in flight
// at every browser-process crash. IndexedDB keeps this data in the extension's own storage instead.
// Where IndexedDB is unavailable (or fails) everything falls back to chrome.storage.local.

export const FRAMES_KEY = 'flowRecorderFrames';
export const FRAME_PREFIX = `${FRAMES_KEY}:`;
export const LOG_KEY = 'flowRecorderLog';
export const MAX_LOG_LINES = 2000;
export const MAX_DIAGNOSTIC_SESSIONS = 20;

const DB_NAME = 'jshotz-evidence';
const DB_VERSION = 2;
const FRAME_STORE = 'frames';
const LOG_STORE = 'log';
const SESSION_STORE = 'diagnosticSessions';
const SESSION_LOG_STORE = 'diagnosticLines';
const SESSION_PREFIX = 'flowRecorderDiagnosticSession:';
const SESSION_LINE_PREFIX = 'flowRecorderDiagnosticLine:';
const LOG_TRIM_EVERY = 100;

let databasePromise = null;
let logAppendsSinceTrim = 0;
let diagnosticLineSequence = 0;

function openDatabase() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (!databasePromise) {
    databasePromise = new Promise((resolve) => {
      const failed = () => {
        databasePromise = null;
        resolve(null);
      };
      try {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(FRAME_STORE)) {
            db.createObjectStore(FRAME_STORE, { keyPath: 'sequence' });
          }
          if (!db.objectStoreNames.contains(LOG_STORE)) {
            db.createObjectStore(LOG_STORE, { autoIncrement: true });
          }
          if (!db.objectStoreNames.contains(SESSION_STORE)) {
            db.createObjectStore(SESSION_STORE, { keyPath: 'sessionId' });
          }
          if (!db.objectStoreNames.contains(SESSION_LOG_STORE)) {
            const store = db.createObjectStore(SESSION_LOG_STORE, { keyPath: 'id' });
            store.createIndex('sessionId', 'sessionId');
          }
        };
        request.onsuccess = () => {
          const db = request.result;
          const reset = () => {
            databasePromise = null;
            db.close();
          };
          db.onversionchange = reset;
          db.onclose = () => {
            databasePromise = null;
          };
          resolve(db);
        };
        request.onerror = failed;
        request.onblocked = failed;
      } catch {
        failed();
      }
    });
  }
  return databasePromise;
}

function transaction(db, storeName, mode, work) {
  return new Promise((resolve, reject) => {
    let result;
    const tx = db.transaction(storeName, mode);
    const request = work(tx.objectStore(storeName));
    if (request) request.onsuccess = () => { result = request.result; };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('The evidence database transaction was aborted.'));
  });
}

async function legacyStorageKeys(matches) {
  const local = chrome.storage.local;
  if (typeof local.getKeys === 'function') return (await local.getKeys()).filter(matches);
  return Object.keys(await local.get(null)).filter(matches);
}

const isLegacyFrameKey = (key) => key === FRAMES_KEY || key.startsWith(FRAME_PREFIX);

/* ------------------------------------------------------------------ frames */

export async function putFrame(frame) {
  const db = await openDatabase();
  if (db) {
    try {
      await transaction(db, FRAME_STORE, 'readwrite', (store) => store.put(frame));
      return;
    } catch {
      // Quota or a closing database must not lose evidence; fall through to extension storage.
    }
  }
  await chrome.storage.local.set({ [`${FRAME_PREFIX}${frame.sequence}`]: frame });
}

export async function getFrame(sequence) {
  const db = await openDatabase();
  if (db) {
    try {
      const frame = await transaction(db, FRAME_STORE, 'readonly', (store) => store.get(Number(sequence)));
      if (frame) return frame;
    } catch {}
  }
  const key = `${FRAME_PREFIX}${sequence}`;
  // Offscreen documents have no chrome.storage; there only IndexedDB frames are readable.
  const local = globalThis.chrome?.storage?.local;
  if (!local) return null;
  return (await local.get(key))[key] || null;
}

async function legacyFrames({ metadataOnly = false } = {}) {
  const local = globalThis.chrome?.storage?.local;
  if (!local) return [];
  if (typeof local.getKeys === 'function') {
    const keys = (await local.getKeys()).filter(isLegacyFrameKey);
    if (!keys.length) return [];
    if (metadataOnly) {
      // One record at a time keeps only its metadata alive once the image data is dropped.
      const frames = [];
      for (const key of keys.filter((entry) => entry.startsWith(FRAME_PREFIX))) {
        const { base64, cleanBase64, ...metadata } = (await local.get(key))[key] || {};
        frames.push(metadata);
      }
      if (frames.length) return frames;
    }
    const stored = await local.get(keys);
    const frames = keys.filter((key) => key.startsWith(FRAME_PREFIX)).map((key) => stored[key]);
    if (!frames.length && Array.isArray(stored[FRAMES_KEY])) frames.push(...stored[FRAMES_KEY]);
    return frames;
  }
  const stored = await local.get(null);
  const frames = Object.entries(stored)
    .filter(([key]) => key.startsWith(FRAME_PREFIX))
    .map(([, frame]) => frame);
  if (!frames.length && Array.isArray(stored[FRAMES_KEY])) frames.push(...stored[FRAMES_KEY]);
  return frames;
}

// Frame metadata without the image data. A recording can hold hundreds of multi-megabyte frames, so
// anything that only needs to order, count or filter them must not pull every image into memory at
// once; the image of one frame is then read with getFrame() only when it is needed.
export async function getFrameIndex() {
  const db = await openDatabase();
  const byIndexedSequence = new Map();
  if (db) {
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(FRAME_STORE, 'readonly');
        const request = tx.objectStore(FRAME_STORE).openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          const { base64, cleanBase64, ...metadata } = cursor.value;
          byIndexedSequence.set(Number(metadata.sequence), metadata);
          cursor.continue();
        };
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('The evidence database transaction was aborted.'));
      });
    } catch {
      byIndexedSequence.clear();
      try {
        const all = (await transaction(db, FRAME_STORE, 'readonly', (store) => store.getAll())) || [];
        for (const { base64, cleanBase64, ...metadata } of all) byIndexedSequence.set(Number(metadata.sequence), metadata);
      } catch {}
    }
  }
  const legacy = await legacyFrames({ metadataOnly: true });
  const merged = new Map();
  for (const frame of legacy) {
    const { base64, cleanBase64, ...metadata } = frame || {};
    merged.set(Number(metadata.sequence), metadata);
  }
  for (const [sequence, metadata] of byIndexedSequence) merged.set(sequence, metadata);
  return [...merged.values()];
}

// Unsorted. Frames written to extension storage by an earlier version or by the fallback path are
// merged in, with the IndexedDB copy winning for the same sequence.
export async function getFrames() {
  const db = await openDatabase();
  let indexed = [];
  if (db) {
    try {
      indexed = (await transaction(db, FRAME_STORE, 'readonly', (store) => store.getAll())) || [];
    } catch {}
  }
  const legacy = await legacyFrames();
  if (!indexed.length) return legacy;
  if (!legacy.length) return indexed;
  const bySequence = new Map(legacy.map((frame) => [Number(frame.sequence), frame]));
  for (const frame of indexed) bySequence.set(Number(frame.sequence), frame);
  return [...bySequence.values()];
}

// Removes specific frames everywhere they may live: IndexedDB, per-frame keys in extension storage
// from the fallback path, and the single-array format used by the oldest versions.
export async function deleteFrames(sequences) {
  const wanted = [...new Set([...sequences].map(Number).filter(Number.isSafeInteger))];
  if (!wanted.length) return;
  const db = await openDatabase();
  if (db) {
    await transaction(db, FRAME_STORE, 'readwrite', (store) => {
      let last;
      for (const sequence of wanted) last = store.delete(sequence);
      return last;
    }).catch(() => {});
  }
  const local = chrome.storage.local;
  await local.remove(wanted.map((sequence) => `${FRAME_PREFIX}${sequence}`));
  const stored = await local.get(FRAMES_KEY);
  if (Array.isArray(stored[FRAMES_KEY])) {
    const drop = new Set(wanted);
    await local.set({
      [FRAMES_KEY]: stored[FRAMES_KEY].filter((frame) => !drop.has(Number(frame?.sequence)))
    });
  }
}

export async function clearFrames() {
  const db = await openDatabase();
  if (db) {
    await transaction(db, FRAME_STORE, 'readwrite', (store) => store.clear()).catch(() => {});
  }
  const keys = await legacyStorageKeys(isLegacyFrameKey);
  if (keys.length) await chrome.storage.local.remove(keys);
}

/* --------------------------------------------------------------------- log */

async function appendLogToStorage(line) {
  const stored = await chrome.storage.local.get(LOG_KEY);
  const log = Array.isArray(stored[LOG_KEY]) ? stored[LOG_KEY] : [];
  log.push(line);
  if (log.length > MAX_LOG_LINES) log.splice(0, log.length - MAX_LOG_LINES);
  await chrome.storage.local.set({ [LOG_KEY]: log });
}

async function trimLog(db) {
  await new Promise((resolve) => {
    const tx = db.transaction(LOG_STORE, 'readwrite');
    const store = tx.objectStore(LOG_STORE);
    const counting = store.count();
    counting.onsuccess = () => {
      let excess = counting.result - MAX_LOG_LINES;
      if (excess <= 0) return;
      const cursorRequest = store.openCursor();
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor || excess <= 0) return;
        cursor.delete();
        excess -= 1;
        cursor.continue();
      };
    };
    tx.oncomplete = resolve;
    tx.onerror = resolve;
    tx.onabort = resolve;
  });
}

// Each line is its own tiny record; the old approach rewrote the whole log array for every line.
export async function appendLogLine(line) {
  const db = await openDatabase();
  if (db) {
    try {
      await transaction(db, LOG_STORE, 'readwrite', (store) => store.add(line));
      logAppendsSinceTrim += 1;
      if (logAppendsSinceTrim >= LOG_TRIM_EVERY) {
        logAppendsSinceTrim = 0;
        await trimLog(db);
      }
      return;
    } catch {}
  }
  await appendLogToStorage(line);
}

export async function readLog() {
  const db = await openDatabase();
  if (db) {
    try {
      const lines = (await transaction(db, LOG_STORE, 'readonly', (store) => store.getAll())) || [];
      if (lines.length) return lines;
    } catch {}
  }
  const stored = await chrome.storage.local.get(LOG_KEY);
  return Array.isArray(stored[LOG_KEY]) ? stored[LOG_KEY] : [];
}

export async function clearLog() {
  logAppendsSinceTrim = 0;
  const db = await openDatabase();
  if (db) {
    await transaction(db, LOG_STORE, 'readwrite', (store) => store.clear()).catch(() => {});
  }
  await chrome.storage.local.remove(LOG_KEY);
}

/* ------------------------------------------------------- session diagnostics */

function diagnosticStorageFallback(error) {
  console.warn('JShotz diagnostic database unavailable; using extension storage:', error);
}

async function readDiagnosticRecords(storeName, fallbackPrefix, sessionId) {
  const db = await openDatabase();
  let indexed = [];
  if (db) {
    try {
      indexed = await transaction(db, storeName, 'readonly', (store) =>
        sessionId ? store.index('sessionId').getAll(sessionId) : store.getAll()
      ) || [];
    } catch (error) {
      throw new Error(`Could not read stored session diagnostics: ${error?.message || error}`);
    }
  }
  const prefix = sessionId ? `${fallbackPrefix}${encodeURIComponent(sessionId)}:` : fallbackPrefix;
  const keys = await legacyStorageKeys((key) => key.startsWith(prefix));
  const stored = keys.length ? await chrome.storage.local.get(keys) : {};
  const keyField = storeName === SESSION_STORE ? 'sessionId' : 'id';
  const merged = new Map(Object.values(stored).map((record) => [record[keyField], record]));
  for (const record of indexed) {
    const fallback = merged.get(record[keyField]);
    if (storeName === SESSION_STORE && fallback?.lastOpenedOrder > record.lastOpenedOrder) continue;
    merged.set(record[keyField], record);
  }
  return [...merged.values()];
}

async function writeDiagnosticRecord(storeName, fallbackKey, record) {
  const db = await openDatabase();
  if (db) {
    try {
      await transaction(db, storeName, 'readwrite', (store) => store.put(record));
      if (storeName === SESSION_STORE) await chrome.storage.local.remove(fallbackKey);
      return;
    } catch (error) {
      diagnosticStorageFallback(error);
    }
  }
  await chrome.storage.local.set({ [fallbackKey]: record });
}

export async function listSessionLogs() {
  const sessions = await readDiagnosticRecords(SESSION_STORE, SESSION_PREFIX);
  return sessions.sort((a, b) => b.lastOpenedOrder - a.lastOpenedOrder);
}

async function deleteSessionLog(sessionId) {
  const db = await openDatabase();
  if (db) {
    const ids = await transaction(db, SESSION_LOG_STORE, 'readonly', (store) =>
      store.index('sessionId').getAllKeys(sessionId)
    );
    if (ids?.length) {
      await transaction(db, SESSION_LOG_STORE, 'readwrite', (store) => {
        let request;
        for (const id of ids) request = store.delete(id);
        return request;
      });
    }
    await transaction(db, SESSION_STORE, 'readwrite', (store) => store.delete(sessionId));
  }
  const linePrefix = `${SESSION_LINE_PREFIX}${encodeURIComponent(sessionId)}:`;
  const keys = await legacyStorageKeys((key) => key.startsWith(linePrefix));
  await chrome.storage.local.remove([`${SESSION_PREFIX}${encodeURIComponent(sessionId)}`, ...keys]);
}

export async function beginSessionLog(sessionId, metadata = {}) {
  if (!sessionId) throw new Error('A session id is required for diagnostic logging.');
  const sessions = await listSessionLogs();
  const existing = sessions.find((session) => session.sessionId === sessionId);
  const now = new Date().toISOString();
  const session = {
    ...existing,
    ...metadata,
    sessionId,
    createdAt: existing?.createdAt || now,
    lastOpenedAt: now,
    lastOpenedOrder: Math.max(Date.now(), ...sessions.map((entry) => entry.lastOpenedOrder || 0)) + 1
  };
  await writeDiagnosticRecord(SESSION_STORE, `${SESSION_PREFIX}${encodeURIComponent(sessionId)}`, session);
  const retained = [session, ...sessions.filter((entry) => entry.sessionId !== sessionId)];
  for (const expired of retained.slice(MAX_DIAGNOSTIC_SESSIONS)) {
    await deleteSessionLog(expired.sessionId);
  }
}

export async function appendSessionLogLine(sessionId, line) {
  if (!sessionId) throw new Error('A session id is required for diagnostic logging.');
  const id = `${Date.now()}-${String(diagnosticLineSequence++).padStart(10, '0')}-${Math.random().toString(36).slice(2)}`;
  const record = { id, sessionId, line };
  await writeDiagnosticRecord(
    SESSION_LOG_STORE,
    `${SESSION_LINE_PREFIX}${encodeURIComponent(sessionId)}:${id}`,
    record
  );
}

export async function readSessionLog(sessionId) {
  if (!sessionId) throw new Error('A session id is required for diagnostic logging.');
  const records = await readDiagnosticRecords(SESSION_LOG_STORE, SESSION_LINE_PREFIX, sessionId);
  return records.sort((a, b) => a.id.localeCompare(b.id)).map((record) => record.line);
}
