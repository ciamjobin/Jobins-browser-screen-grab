import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

// Each test gets its own module instance so the cached database handle is never shared.
let instance = 0;
async function loadStore() {
  return import(`../flow-screenshot-extension/evidence-store.js?case=${instance++}`);
}

// Just enough IndexedDB for evidence-store.js: keyPath / autoIncrement stores, put/add/get/getAll/
// clear/count/openCursor+delete, and transaction completion events.
function createFakeIndexedDb({ failWrites = false } = {}) {
  const stores = new Map();
  const defs = new Map();
  const db = {
    objectStoreNames: { contains: (name) => defs.has(name) },
    createObjectStore(name, options = {}) {
      defs.set(name, options);
      stores.set(name, { rows: new Map(), nextKey: 1 });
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
            if (mode === 'readwrite' && failWrites) throw new Error('quota exceeded');
            req.result = work();
            req.onsuccess?.();
          } catch (error) {
            tx.error = error;
          }
          settle();
        });
        return req;
      };
      const sortedKeys = () => [...state.rows.keys()].sort((a, b) => a - b);
      tx.objectStore = () => ({
        put: (value) => track(() => { state.rows.set(value[options.keyPath], structuredClone(value)); }),
        add: (value) => track(() => { state.rows.set(state.nextKey++, value); }),
        get: (key) => track(() => state.rows.get(key)),
        delete: (key) => track(() => { state.rows.delete(key); }),
        getAll: () => track(() => sortedKeys().map((key) => state.rows.get(key))),
        clear: () => track(() => { state.rows.clear(); }),
        count: () => track(() => state.rows.size),
        openCursor: () => {
          const keys = sortedKeys();
          let index = 0;
          pending += 1;
          const req = { result: null, onsuccess: null };
          const advance = () => {
            const key = keys[index];
            let continued = false;
            req.result = key === undefined ? null : {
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
