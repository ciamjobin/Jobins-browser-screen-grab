import {
  getSavedCaptureFolder,
  requestReadWritePermissionFromUserGesture
} from './capture-folder.js';

const folderNameElement = document.querySelector('#folderName');
const folderStatusElement = document.querySelector('#folderStatus');
const fileCountElement = document.querySelector('#fileCount');
const fileListElement = document.querySelector('#fileList');
const emptyMessageElement = document.querySelector('#emptyMessage');
const errorMessageElement = document.querySelector('#errorMessage');
const refreshButton = document.querySelector('#refreshFolder');
const reconnectButton = document.querySelector('#reconnectFolder');

let directoryHandle = null;
let objectUrls = [];

function clearFiles() {
  for (const objectUrl of objectUrls) URL.revokeObjectURL(objectUrl);
  objectUrls = [];
  fileListElement.replaceChildren();
}

function formatSize(size) {
  if (!Number.isFinite(size) || size < 0) return 'Size unavailable';
  if (size < 1024) return `${size} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = size;
  let unitIndex = -1;
  do {
    value /= 1024;
    unitIndex += 1;
  } while (value >= 1024 && unitIndex < units.length - 1);
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unitIndex]}`;
}

function formatModifiedAt(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Modified date unavailable' : date.toLocaleString();
}

function createFileRow(file) {
  const item = document.createElement('li');
  item.className = 'file-row';

  const main = document.createElement('div');
  main.className = 'file-main';
  const type = document.createElement('span');
  type.className = 'file-type';
  type.setAttribute('aria-hidden', 'true');
  type.textContent = file.name.includes('.') ? file.name.split('.').pop().slice(0, 5).toUpperCase() : 'FILE';

  const details = document.createElement('div');
  details.className = 'file-details';
  const openLink = document.createElement('a');
  const objectUrl = URL.createObjectURL(file);
  objectUrls.push(objectUrl);
  openLink.className = 'file-name';
  openLink.href = objectUrl;
  openLink.target = '_blank';
  openLink.rel = 'noopener';
  openLink.textContent = file.name;
  openLink.setAttribute('aria-label', `Open ${file.name}`);

  const metadata = document.createElement('span');
  metadata.className = 'file-meta';
  metadata.textContent = `${formatSize(file.size)} - ${formatModifiedAt(file.lastModified)}`;
  details.append(openLink, metadata);
  main.append(type, details);

  const downloadLink = document.createElement('a');
  downloadLink.className = 'file-download';
  downloadLink.href = objectUrl;
  downloadLink.download = file.name;
  downloadLink.textContent = 'Download';
  downloadLink.setAttribute('aria-label', `Download ${file.name}`);

  item.append(main, downloadLink);
  return item;
}

async function loadFolder() {
  refreshButton.disabled = true;
  reconnectButton.hidden = true;
  emptyMessageElement.hidden = true;
  errorMessageElement.hidden = true;
  fileCountElement.textContent = 'Loading';
  folderStatusElement.textContent = 'Loading files...';
  clearFiles();

  try {
    directoryHandle ||= await getSavedCaptureFolder();
    if (!directoryHandle) {
      folderNameElement.textContent = 'No attached folder';
      folderStatusElement.textContent = 'No attached capture folder is available.';
      fileCountElement.textContent = 'Unavailable';
      errorMessageElement.textContent = 'Choose a capture folder in JShotz, then save and stop again.';
      errorMessageElement.hidden = false;
      return;
    }

    folderNameElement.textContent = directoryHandle.name || 'Attached capture folder';
    const permission = typeof directoryHandle.queryPermission === 'function'
      ? await directoryHandle.queryPermission({ mode: 'read' })
      : 'granted';
    if (permission !== 'granted') {
      folderStatusElement.textContent = 'Folder access needs to be reconnected.';
      fileCountElement.textContent = 'Access needed';
      errorMessageElement.textContent = 'Reconnect access to let JShotz list files in this folder.';
      errorMessageElement.hidden = false;
      reconnectButton.hidden = false;
      return;
    }

    const files = [];
    for await (const entry of directoryHandle.values()) {
      if (entry.kind !== 'file') continue;
      files.push(await entry.getFile());
    }
    files.sort((left, right) => left.name.localeCompare(right.name, undefined, {
      numeric: true,
      sensitivity: 'base'
    }));

    for (const file of files) fileListElement.append(createFileRow(file));
    fileCountElement.textContent = `${files.length} ${files.length === 1 ? 'file' : 'files'}`;
    folderStatusElement.textContent = files.length
      ? `${files.length} ${files.length === 1 ? 'file is' : 'files are'} available.`
      : 'This folder is empty.';
    emptyMessageElement.hidden = files.length > 0;
  } catch (error) {
    folderStatusElement.textContent = 'Could not read the attached folder.';
    fileCountElement.textContent = 'Unavailable';
    errorMessageElement.textContent = error?.message || 'The browser could not read this folder.';
    errorMessageElement.hidden = false;
  } finally {
    refreshButton.disabled = false;
  }
}

refreshButton.addEventListener('click', loadFolder);
reconnectButton.addEventListener('click', async () => {
  reconnectButton.disabled = true;
  try {
    if (await requestReadWritePermissionFromUserGesture(directoryHandle)) {
      await loadFolder();
    } else {
      folderStatusElement.textContent = 'Folder access was not granted.';
    }
  } catch (error) {
    folderStatusElement.textContent = 'Could not reconnect folder access.';
    errorMessageElement.textContent = error?.message || 'The browser could not restore access.';
    errorMessageElement.hidden = false;
  } finally {
    reconnectButton.disabled = false;
  }
});

loadFolder();