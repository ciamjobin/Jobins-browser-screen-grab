import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

// Each test gets its own module instance so the cached database handle is never shared.
let instance = 0;
async function loadStore() {
  return import(`../flow-screenshot-extension/evidence-store.js?case=${instance++}`);
}

// Just enough IndexedDB for evidence-store.js: keyPath / autoIncrement stores, put/add/get/getAll/
// clear/count/openCursor+delete, and transaction completion events.
function createFakeIndexedDb(databaseOptions = {}) {
  const stores = new Map();
  const defs = new Map();
  const db = {
    objectStoreNames: { contains: (name) => defs.has(name) },
    createObjectStore(name, options = {}) {
      defs.set(name, options);
      stores.set(name, { rows: new Map(), nextKey: 1 });
      return { createIndex() {} };
    },
    transaction(name, mode) {
      const state = stores.get(name);
      const options = defs.get(name);
      const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
      let pending = 0;
      let finished = false;
      // Like real IndexedDB, completion is only reported once every request, including ones issued
      // from another request's callback, has settled.
      const settle = () => {
        pending -= 1;
        setImmediate(() => {
          if (pending === 0 && !finished) {
            finished = true;
            if (tx.error) tx.onabort?.();
            else tx.oncomplete?.();
          }
        });
      };
      const track = (work) => {
        pending += 1;
        const req = { result: undefined, onsuccess: null };
        queueMicrotask(() => {
          try {
            if (mode === 'readwrite' && databaseOptions.failWrites) throw new Error('quota exceeded');
            req.result = work();
            req.onsuccess?.();
          } catch (error) {
            tx.error = error;
          }
          settle();
        });
        return req;
      };
      const sortedKeys = () => [...state.rows.keys()].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
      tx.objectStore = () => ({
        put: (value) => track(() => { state.rows.set(value[options.keyPath], structuredClone(value)); }),
        add: (value) => track(() => { state.rows.set(state.nextKey++, value); }),
        get: (key) => track(() => state.rows.get(key)),
        delete: (key) => track(() => { state.rows.delete(key); }),
        getAll: () => track(() => sortedKeys().map((key) => state.rows.get(key))),
        clear: () => track(() => { state.rows.clear(); }),
        count: () => track(() => state.rows.size),
        index: (keyPath) => ({
          getAll: (value) => track(() => sortedKeys()
            .map((key) => state.rows.get(key)).filter((row) => row[keyPath] === value)),
          getAllKeys: (value) => track(() => sortedKeys().filter((key) => state.rows.get(key)[keyPath] === value))
        }),
        openCursor: () => {
          const keys = sortedKeys();
          let index = 0;
          pending += 1;
          const req = { result: null, onsuccess: null };
          const advance = () => {
            const key = keys[index];
            let continued = false;
            req.result = key === undefined ? null : {
              value: state.rows.get(key),
              delete: () => { state.rows.delete(key); },
              continue: () => { continued = true; index += 1; queueMicrotask(advance); }
            };
            req.onsuccess?.();
            if (!continued) settle();
          };
          queueMicrotask(advance);
          return req;
        }
      });
      return tx;
    },
    close() {}
  };
  return {
    stores,
    open() {
      const req = { result: db, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      queueMicrotask(() => {
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    }
  };
}

function createChromeStorage(initial = {}, { withGetKeys = true } = {}) {
  const data = { ...initial };
  const local = {
    async get(keys) {
      if (keys === null || keys === undefined) return { ...data };
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((key) => key in data).map((key) => [key, data[key]]));
    },
    async set(values) { Object.assign(data, values); },
    async remove(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key]; }
  };
  if (withGetKeys) local.getKeys = async () => Object.keys(data);
  return { data, chrome: { storage: { local } } };
}

const originalChrome = globalThis.chrome;
const originalIndexedDb = globalThis.indexedDB;

afterEach(() => {
  globalThis.chrome = originalChrome;
  if (originalIndexedDb === undefined) delete globalThis.indexedDB;
  else globalThis.indexedDB = originalIndexedDb;
});

test('keeps frames out of chrome.storage.local when IndexedDB works', async () => {
  const store = await loadStore();
  const { data, chrome } = createChromeStorage();
  globalThis.chrome = chrome;
  globalThis.indexedDB = createFakeIndexedDb();

  await store.putFrame({ sequence: 2, base64: 'bb' });
  await store.putFrame({ sequence: 1, base64: 'aa' });

  assert.deepEqual(Object.keys(data), []);
  assert.deepEqual((await store.getFrames()).map((frame) => frame.sequence).sort(), [1, 2]);
  assert.equal((await store.getFrame(2)).base64, 'bb');

  await store.putFrame({ sequence: 2, base64: 'bb', note: 'edited' });
  assert.equal((await store.getFrame(2)).note, 'edited');

  await store.clearFrames();
  assert.deepEqual(await store.getFrames(), []);
});

test('merges frames left in extension storage by an earlier version, preferring the IndexedDB copy', async () => {
  const store = await loadStore();
  const { data, chrome } = createChromeStorage({
    'flowRecorderFrames:1': { sequence: 1, base64: 'legacy-1' },
    'flowRecorderFrames:2': { sequence: 2, base64: 'legacy-2' },
    unrelated: 'kept'
  });
  globalThis.chrome = chrome;
  globalThis.indexedDB = createFakeIndexedDb();

  await store.putFrame({ sequence: 2, base64: 'indexed-2' });
  const frames = (await store.getFrames()).sort((a, b) => a.sequence - b.sequence);
  assert.deepEqual(frames.map((frame) => frame.base64), ['legacy-1', 'indexed-2']);

  await store.clearFrames();
  assert.deepEqual(Object.keys(data), ['unrelated']);
});

test('reads legacy frames without getKeys by scanning storage', async () => {
  const store = await loadStore();
  const { chrome } = createChromeStorage({ 'flowRecorderFrames:1': { sequence: 1, base64: 'legacy' } }, { withGetKeys: false });
  globalThis.chrome = chrome;
  globalThis.indexedDB = createFakeIndexedDb();

  assert.deepEqual((await store.getFrames()).map((frame) => frame.base64), ['legacy']);
});

test('lists frame metadata without image data, merging legacy and indexed frames', async () => {
  const store = await loadStore();
  const { chrome } = createChromeStorage({
    'flowRecorderFrames:1': { sequence: 1, title: 'legacy', base64: 'legacy-1' },
    'flowRecorderFrames:2': { sequence: 2, title: 'legacy', base64: 'legacy-2' }
  });
  globalThis.chrome = chrome;
  globalThis.indexedDB = createFakeIndexedDb();

  await store.putFrame({ sequence: 2, title: 'indexed', base64: 'indexed-2' });
  await store.putFrame({ sequence: 3, title: 'indexed', base64: 'indexed-3' });
  const index = (await store.getFrameIndex()).sort((a, b) => a.sequence - b.sequence);

  assert.deepEqual(index.map((frame) => [frame.sequence, frame.title]), [[1, 'legacy'], [2, 'indexed'], [3, 'indexed']]);
  assert.equal(index.some((frame) => 'base64' in frame), false);
  assert.equal((await store.getFrame(3)).base64, 'indexed-3');
});

test('deletes chosen frames from IndexedDB, extension storage and the oldest array format', async () => {
  const store = await loadStore();
  const { data, chrome } = createChromeStorage({
    'flowRecorderFrames:7': { sequence: 7, base64: 'legacy-7' },
    flowRecorderFrames: [{ sequence: 8, base64: 'array-8' }, { sequence: 9, base64: 'array-9' }]
  });
  globalThis.chrome = chrome;
  globalThis.indexedDB = createFakeIndexedDb();

  await store.putFrame({ sequence: 1, base64: 'a' });
  await store.putFrame({ sequence: 2, base64: 'b' });
  await store.deleteFrames(new Set([2, 7, 8]));

  assert.deepEqual(data.flowRecorderFrames.map((frame) => frame.sequence), [9]);
  assert.equal('flowRecorderFrames:7' in data, false);
  assert.equal(await store.getFrame(2), null);
  assert.deepEqual((await store.getFrames()).map((frame) => frame.sequence).sort(), [1, 9]);
  await store.deleteFrames([]);
});

test('falls back to chrome.storage.local when IndexedDB is unavailable or rejects a write', async () => {
  const store = await loadStore();
  const { data, chrome } = createChromeStorage();
  globalThis.chrome = chrome;
  delete globalThis.indexedDB;

  await store.putFrame({ sequence: 1, base64: 'a' });
  assert.equal(data['flowRecorderFrames:1'].base64, 'a');
  assert.deepEqual((await store.getFrames()).map((frame) => frame.base64), ['a']);

  globalThis.indexedDB = createFakeIndexedDb({ failWrites: true });
  await store.putFrame({ sequence: 2, base64: 'b' });
  assert.equal(data['flowRecorderFrames:2'].base64, 'b');
  assert.equal((await store.getFrame(2)).base64, 'b');
});

test('appends log lines as separate records, caps them, and clears them', async () => {
  const store = await loadStore();
  const { data, chrome } = createChromeStorage();
  globalThis.chrome = chrome;
  globalThis.indexedDB = createFakeIndexedDb();

  for (let index = 1; index <= store.MAX_LOG_LINES + 100; index += 1) {
    await store.appendLogLine(`line ${index}`);
  }
  const lines = await store.readLog();
  assert.equal(lines.length, store.MAX_LOG_LINES);
  assert.equal(lines.at(-1), `line ${store.MAX_LOG_LINES + 100}`);
  assert.equal(lines[0], 'line 101');
  assert.equal(data[store.LOG_KEY], undefined);

  await store.clearLog();
  assert.deepEqual(await store.readLog(), []);
});

test('keeps the log in chrome.storage.local when IndexedDB is unavailable', async () => {
  const store = await loadStore();
  const { data, chrome } = createChromeStorage({ [store.LOG_KEY]: ['old'] });
  globalThis.chrome = chrome;
  delete globalThis.indexedDB;

  await store.appendLogLine('new');
  assert.deepEqual(data[store.LOG_KEY], ['old', 'new']);
  assert.deepEqual(await store.readLog(), ['old', 'new']);

  await store.clearLog();
  assert.equal(data[store.LOG_KEY], undefined);
});

for (const indexed of [true, false]) {
  test(`preserves complete session diagnostics across rollover and reload (${indexed ? 'IndexedDB' : 'storage fallback'})`, async () => {
    const store = await loadStore();
    const { chrome } = createChromeStorage();
    globalThis.chrome = chrome;
    if (indexed) globalThis.indexedDB = createFakeIndexedDb();
    else delete globalThis.indexedDB;

    await store.beginSessionLog('custom-session', { sessionFolderName: 'My_Custom_Flow' });
    for (let index = 0; index < store.MAX_LOG_LINES + 5; index += 1) {
      await store.appendSessionLogLine('custom-session', `activity ${index}`);
    }
    await store.clearLog();
    await store.beginSessionLog('next-session');
    await store.appendSessionLogLine('next-session', 'new flow');

    const reloaded = await loadStore();
    assert.deepEqual(await reloaded.readSessionLog('custom-session'),
      Array.from({ length: store.MAX_LOG_LINES + 5 }, (_, index) => `activity ${index}`));
    assert.deepEqual(await reloaded.readSessionLog('next-session'), ['new flow']);
    await reloaded.beginSessionLog('custom-session', { resumed: true });
    await reloaded.appendSessionLogLine('custom-session', 'continued after crash');
    assert.equal((await reloaded.readSessionLog('custom-session')).at(-1), 'continued after crash');
    const resumed = (await reloaded.listSessionLogs())[0];
    assert.equal(resumed.sessionId, 'custom-session');
    assert.equal(resumed.sessionFolderName, 'My_Custom_Flow');
    assert.equal(resumed.resumed, true);
  });

  test(`retains only the latest 20 diagnostic sessions without deleting screenshot evidence (${indexed ? 'IndexedDB' : 'storage fallback'})`, async () => {
    const store = await loadStore();
    const { chrome } = createChromeStorage();
    globalThis.chrome = chrome;
    if (indexed) globalThis.indexedDB = createFakeIndexedDb();
    else delete globalThis.indexedDB;

    await store.putFrame({ sequence: 1, base64: 'evidence' });
    for (let index = 0; index < 21; index += 1) {
      await store.beginSessionLog(`session-${index}`);
      await store.appendSessionLogLine(`session-${index}`, `activity ${index}`);
    }
    const sessions = await store.listSessionLogs();
    assert.equal(sessions.length, 20);
    assert.equal(sessions[0].sessionId, 'session-20');
    assert.equal(sessions.at(-1).sessionId, 'session-1');
    assert.deepEqual(await store.readSessionLog('session-0'), []);
    assert.deepEqual(await store.readSessionLog('session-1'), ['activity 1']);
    assert.equal((await store.getFrame(1)).base64, 'evidence');
  });
}

test('preserves diagnostic records in fallback storage when database writes fail', async () => {
  const store = await loadStore();
  const { chrome } = createChromeStorage();
  globalThis.chrome = chrome;
  const databaseOptions = {};
  globalThis.indexedDB = createFakeIndexedDb(databaseOptions);
  await store.beginSessionLog('failed-db', { sessionFolderName: 'Original' });
  await store.appendSessionLogLine('failed-db', 'before database failure');
  databaseOptions.failWrites = true;
  await store.beginSessionLog('failed-db', { sessionFolderName: 'Continued' });
  await store.appendSessionLogLine('failed-db', 'write failure recovered');
  const session = (await store.listSessionLogs())[0];
  assert.equal(session.sessionId, 'failed-db');
  assert.equal(session.sessionFolderName, 'Continued');
  assert.deepEqual(await store.readSessionLog('failed-db'), ['before database failure', 'write failure recovered']);
});
