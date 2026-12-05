import { orderCaptureFlow } from './capture-order.js';

const DATABASE_NAME = 'jshotz-capture-folders';
const STORE_NAME = 'folders';
const ACTIVE_FOLDER_KEY = 'resume-capture';
const IMAGE_FILE_PATTERN = /\.(?:png|jpe?g)$/i;

function openFolderDatabase() {
  if (!globalThis.indexedDB) {
    throw new Error('This browser cannot keep access to a selected capture folder.');
  }

  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open capture-folder storage.'));
  });
}

async function readFolderRecord() {
  const database = await openFolderDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const request = database.transaction(STORE_NAME).objectStore(STORE_NAME).get(ACTIVE_FOLDER_KEY);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error || new Error('Could not read the selected capture folder.'));
    });
  } finally {
    database.close();
  }
}

async function writeFolderRecord(value) {
  const database = await openFolderDatabase();
  try {
    await new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, 'readwrite');
      transaction.objectStore(STORE_NAME).put(value, ACTIVE_FOLDER_KEY);
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error || new Error('Could not save the selected capture folder.'));
      transaction.onabort = () => reject(transaction.error || new Error('Could not save the selected capture folder.'));
    });
  } finally {
    database.close();
  }
}

export async function saveCaptureFolder(directoryHandle) {
  if (!directoryHandle || directoryHandle.kind !== 'directory') {
    throw new Error('Choose a screenshot folder before resuming a recording.');
  }
  await writeFolderRecord({ directoryHandle, name: directoryHandle.name || 'selected folder' });
}

export async function getSavedCaptureFolder() {
  return (await readFolderRecord())?.directoryHandle || null;
}

// The saved handle is what "Continue recording" and "Generate evidences" reopen, so it must be
// possible to forget it explicitly rather than have an old folder linger forever.
export async function clearSavedCaptureFolder() {
  const database = await openFolderDatabase();
  try {
    await new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, 'readwrite');
      transaction.objectStore(STORE_NAME).delete(ACTIVE_FOLDER_KEY);
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error || new Error('Could not clear the capture folder.'));
      transaction.onabort = () => reject(transaction.error || new Error('Could not clear the capture folder.'));
    });
  } finally {
    database.close();
  }
}

export async function requestReadWritePermission(directoryHandle) {
  if (!directoryHandle) return false;
  const options = { mode: 'readwrite' };
  if (typeof directoryHandle.queryPermission !== 'function') return true;
  if ((await directoryHandle.queryPermission(options)) === 'granted') return true;
  return typeof directoryHandle.requestPermission === 'function' &&
    (await directoryHandle.requestPermission(options)) === 'granted';
}

// Call this directly from a click handler. Awaiting queryPermission() first can lose the transient
// activation required for requestPermission() after a persisted folder handle becomes promptable.
export async function requestReadWritePermissionFromUserGesture(directoryHandle) {
  if (!directoryHandle) return false;
  if (typeof directoryHandle.requestPermission === 'function') {
    const permissionRequest = directoryHandle.requestPermission({ mode: 'readwrite' });
    return (await permissionRequest) === 'granted';
  }
  return hasReadWritePermission(directoryHandle);
}

export async function hasReadWritePermission(directoryHandle) {
  if (!directoryHandle) return false;
  if (typeof directoryHandle.queryPermission !== 'function') return true;
  return (await directoryHandle.queryPermission({ mode: 'readwrite' })) === 'granted';
}

function naturalCompare(left, right) {
  return left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });
}

const SCREENSHOT_KIND_PREFIX = /^(?:Common|Clean|DetailedAPI|DetailedDT)_/;

function fileSequence(name) {
  const match = /^(\d+)[_-]/.exec(name.replace(SCREENSHOT_KIND_PREFIX, ''));
  const sequence = Number(match?.[1]);
  return Number.isSafeInteger(sequence) && sequence > 0 ? sequence : null;
}

function validSequence(value) {
  const sequence = Number(value);
  return Number.isSafeInteger(sequence) && sequence > 0 ? sequence : null;
}

function filenameTail(value) {
  return String(value || '').split(/[\\/]/).pop() || '';
}

function titleFromFileName(rawName, sequence) {
  const name = rawName.replace(SCREENSHOT_KIND_PREFIX, '');
  const withoutExtension = name.replace(/\.[^.]+$/, '');
  const timestampPrefix = /^\d+_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d{3})?_/.exec(withoutExtension);
  const withoutPrefix = timestampPrefix
    ? withoutExtension.slice(timestampPrefix[0].length)
    : withoutExtension.replace(/^\d+_[^_]+_/, '');
  return withoutPrefix.replace(/[_-]+/g, ' ').trim() || `Screenshot ${sequence}`;
}

function capturedAtFromFile(file) {
  const time = Number(file?.lastModified);
  return Number.isFinite(time) && time > 0 ? new Date(time).toISOString() : new Date().toISOString();
}

function recordedActionAt(value, fallback) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : fallback;
}

async function readSessionManifest(directoryHandle) {
  try {
    const manifestHandle = await directoryHandle.getFileHandle('flow-manifest.json');
    const manifest = JSON.parse(await (await manifestHandle.getFile()).text());
    return manifest && typeof manifest === 'object' ? manifest : null;
  } catch {
    return null;
  }
}

const ACTIONS_FILENAME = 'flow-actions.json';

async function readSessionActions(directoryHandle) {
  try {
    const handle = await directoryHandle.getFileHandle(ACTIONS_FILENAME);
    const actions = JSON.parse(await (await handle.getFile()).text());
    return Array.isArray(actions?.actions) ? actions.actions : [];
  } catch {
    return [];
  }
}

// The action sequence: one record per step, in flow order, naming the action performed and the
// image file(s) that show it, and which document each image goes into. A resumed recording reads
// it back to pair every image with its action and to tell Clean copies from the detailed ones.
export function actionSequenceRecords(screenshots) {
  return screenshots.map((entry, index) => {
    const main = filenameTail(entry.filename) || null;
    const clean = filenameTail(entry.cleanFilename) || null;
    return {
      order: index + 1,
      sequence: entry.sequence,
      requestSequence: entry.requestSequence ?? null,
      actionId: `${entry.requestEpoch ?? 0}.${entry.requestSequence ?? entry.sequence}`,
      ...(Number.isFinite(entry.imageLagMs) ? { imageLagMs: entry.imageLagMs } : {}),
      action: entry.action || `${entry.reason || ''}${entry.label ? ` "${entry.label}"` : ''}`.trim(),
      reason: entry.reason ?? null,
      label: entry.label ?? null,
      title: entry.title ?? '',
      url: entry.url ?? '',
      actionAt: entry.actionAt ?? null,
      mode: entry.mode ?? null,
      role: entry.role ?? null,
      files: { main, clean },
      documents: {
        regular: main,
        clean: entry.role === 'common' ? main : clean
      }
    };
  });
}

export async function writeCaptureFolderActions(directoryHandle, sessionId, screenshots) {
  const body = { version: 1, sessionId: sessionId || null, actions: actionSequenceRecords(screenshots) };
  await writeCaptureFolderFile(directoryHandle, ACTIONS_FILENAME, JSON.stringify(body, null, 2));
}

function manifestEntries(manifest) {
  if (!Array.isArray(manifest?.screenshots)) return new Map();
  return new Map(
    manifest.screenshots
      .filter((entry) => entry && typeof entry === 'object')
      .map((entry) => [filenameTail(entry.filename), entry])
      .filter(([name]) => Boolean(name))
  );
}

export async function scanCaptureFolder(directoryHandle) {
  if (!directoryHandle || directoryHandle.kind !== 'directory' || typeof directoryHandle.values !== 'function') {
    throw new Error('The selected folder cannot be read by this browser.');
  }

  const manifest = await readSessionManifest(directoryHandle);
  const savedEntries = manifestEntries(manifest);
  // The action sequence fills in steps the manifest does not know and lists every Clean copy.
  const savedActions = await readSessionActions(directoryHandle);
  for (const action of savedActions) {
    const name = filenameTail(action?.files?.main);
    if (!name || savedEntries.has(name)) continue;
    savedEntries.set(name, {
      sequence: action.sequence,
      reason: action.reason,
      label: action.label,
      url: action.url,
      title: action.title,
      mode: action.mode,
      actionAt: action.actionAt,
      requestSequence: action.requestSequence,
      role: action.role,
      cleanFilename: action.files?.clean || null
    });
  }
  const cleanNames = new Set(
    [...savedEntries.values()].map((entry) => filenameTail(entry.cleanFilename)).filter(Boolean)
  );
  const imageHandles = [];
  const cleanHandles = new Map();
  for await (const entry of directoryHandle.values()) {
    if (entry.kind !== 'file' || !IMAGE_FILE_PATTERN.test(entry.name)) continue;
    // A Clean copy belongs to the step that lists it; it is not a screenshot of its own.
    if (cleanNames.has(entry.name)) cleanHandles.set(entry.name, entry);
    else imageHandles.push(entry);
  }
  imageHandles.sort((left, right) => naturalCompare(left.name, right.name));

  const usedSequences = new Set();
  let nextSequence = 1;
  const captures = [];
  for (const fileHandle of imageHandles) {
    const file = await fileHandle.getFile();
    const saved = savedEntries.get(fileHandle.name);
    const capturedAt = saved?.capturedAt || capturedAtFromFile(file);
    let sequence = validSequence(saved?.sequence) || fileSequence(fileHandle.name) || nextSequence;
    while (usedSequences.has(sequence)) sequence += 1;
    usedSequences.add(sequence);
    nextSequence = Math.max(nextSequence, sequence + 1);
    const cleanFilename = filenameTail(saved?.cleanFilename);

    captures.push({
      fileHandle,
      cleanFileHandle: cleanFilename ? cleanHandles.get(cleanFilename) || null : null,
      entry: {
        sequence,
        reason: saved?.reason || 'resumed',
        label: saved?.label || null,
        url: saved?.url || '',
        title: saved?.title || titleFromFileName(fileHandle.name, sequence),
        note: typeof saved?.note === 'string' ? saved.note.trim().slice(0, 50) : '',
        mode: saved?.mode || 'folder',
        apiCalls: Number.isSafeInteger(saved?.apiCalls) ? saved.apiCalls : 0,
        capturedAt,
        actionAt: recordedActionAt(saved?.actionAt, capturedAt),
        requestSequence: validSequence(saved?.requestSequence) || sequence,
        ...(validSequence(saved?.requestEpoch) ? { requestEpoch: saved.requestEpoch } : {}),
        ...(typeof saved?.orderAt === 'string' && Number.isFinite(Date.parse(saved.orderAt))
          ? { orderAt: saved.orderAt }
          : {}),
        ...(Number.isFinite(saved?.imageLagMs) ? { imageLagMs: saved.imageLagMs } : {}),
        ...(saved?.pageChanged ? { pageChanged: true } : {}),
        filename: fileHandle.name,
        ...(saved?.role ? { role: saved.role } : {}),
        ...(cleanFilename && cleanHandles.has(cleanFilename) ? { cleanFilename } : {})
      }
    });
  }
  const flowPosition = new Map(orderCaptureFlow(captures.map(({ entry }) => entry)).map((entry, index) => [entry, index]));
  captures.sort((left, right) => flowPosition.get(left.entry) - flowPosition.get(right.entry));

  return {
    folderName: directoryHandle.name || 'selected folder',
    sessionId: typeof manifest?.sessionId === 'string' ? manifest.sessionId : null,
    captures,
    nextSequence
  };
}

function base64FromBytes(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function imageMimeType(file) {
  if (/^image\/(png|jpeg)$/i.test(file.type)) return file.type;
  return /\.jpe?g$/i.test(file.name) ? 'image/jpeg' : 'image/png';
}

export async function imageFileToDataUrl(fileHandle) {
  const file = await fileHandle.getFile();
  const bytes = new Uint8Array(await file.arrayBuffer());
  return `data:${imageMimeType(file)};base64,${base64FromBytes(bytes)}`;
}

export async function writeCaptureFolderFile(directoryHandle, name, contents) {
  const fileHandle = await directoryHandle.getFileHandle(name, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(contents);
    await writable.close();
  } catch (error) {
    await writable.abort?.().catch(() => {});
    throw error;
  }
}

export async function writeCaptureFolderManifest(directoryHandle, sessionId, captures, metadata = {}) {
  const existing = await readSessionManifest(directoryHandle);
  const screenshots = new Map(manifestEntries(existing));
  for (const capture of captures) {
    const filename = filenameTail(capture?.filename);
    if (filename) screenshots.set(filename, capture);
  }
  const orderedScreenshots = orderCaptureFlow(screenshots.values());
  const manifest = {
    ...existing,
    ...metadata,
    sessionId: sessionId || existing?.sessionId || null,
    screenshotCount: orderedScreenshots.length,
    screenshots: orderedScreenshots
  };
  await writeCaptureFolderFile(directoryHandle, 'flow-manifest.json', JSON.stringify(manifest, null, 2));
  if (orderedScreenshots.some((entry) => entry?.role)) {
    await writeCaptureFolderActions(directoryHandle, manifest.sessionId, orderedScreenshots);
  }
  return manifest;
}

export async function removeCaptureFolderManifestEntries(directoryHandle, filenames, metadata = {}) {
  const existing = await readSessionManifest(directoryHandle);
  if (!existing) return null;
  const removed = new Set([...filenames].map(filenameTail).filter(Boolean));
  const screenshots = orderCaptureFlow(
    (Array.isArray(existing.screenshots) ? existing.screenshots : [])
      .filter((entry) => !removed.has(filenameTail(entry?.filename)))
  );
  const manifest = {
    ...existing,
    ...metadata,
    startedAt: screenshots[0]?.actionAt ?? screenshots[0]?.capturedAt ?? existing.startedAt ?? null,
    screenshotCount: screenshots.length,
    screenshots
  };
  await writeCaptureFolderFile(directoryHandle, 'flow-manifest.json', JSON.stringify(manifest, null, 2));
  if (screenshots.some((entry) => entry?.role)) {
    await writeCaptureFolderActions(directoryHandle, manifest.sessionId, screenshots);
  }
  return manifest;
}

export async function removeCaptureFolderFiles(directoryHandle, names) {
  for (const name of new Set(names)) {
    await directoryHandle.removeEntry(name).catch(() => {});
  }
}