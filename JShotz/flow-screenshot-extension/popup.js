import {
  clearSavedCaptureFolder,
  getSavedCaptureFolder,
  requestReadWritePermissionFromUserGesture,
  saveCaptureFolder
} from './capture-folder.js';

const statusEl = document.getElementById('status');
const memoryStatusEl = document.getElementById('memoryStatus');
const extensionVersionEl = document.getElementById('extensionVersion');
const toastEl = document.getElementById('toast');
const toggleEl = document.getElementById('toggle');
const continueRecordingEl = document.getElementById('continueRecording');
const pauseResumeEl = document.getElementById('pauseResume');
const captureInstantEl = document.getElementById('captureInstant');
const captureNowEl = document.getElementById('captureNow');
const captureLaterEl = document.getElementById('captureLater');
const captureClipboardEl = document.getElementById('captureClipboard');
const saveFlowEl = document.getElementById('saveFlow');
const screenRecoveryEl = document.getElementById('screenRecovery');
const screenRecoveryMessageEl = document.getElementById('screenRecoveryMessage');
const reopenScreenShareEl = document.getElementById('reopenScreenShare');
const reshareScreenEl = document.getElementById('reshareScreen');
const resetRecordingSafelyEl = document.getElementById('resetRecordingSafely');
const captureListEl = document.getElementById('captureList');
const settingsEl = document.querySelector('.settings');
const mainActionsEl = document.getElementById('mainActions');
const confirmEl = document.getElementById('confirm');
const filenamePromptEl = document.getElementById('filenamePrompt');
const deleteConfirmEl = document.getElementById('deleteConfirm');
const sessionFolderPromptEl = document.getElementById('sessionFolderPrompt');
const sessionFolderNameEl = document.getElementById('sessionFolderName');
const sessionFolderStartEl = document.getElementById('sessionFolderStart');
const sessionFolderCancelEl = document.getElementById('sessionFolderCancel');
const sessionFolderConflictEl = document.getElementById('sessionFolderConflict');
const uniqueSessionFolderNameEl = document.getElementById('uniqueSessionFolderName');
const folderConflictChoiceEls = [...document.querySelectorAll('input[name="folderConflictChoice"]')];
const captureOptionsSummaryEl = document.getElementById('captureOptionsSummary');
const outputFilenameEl = document.getElementById('outputFilename');
const evidenceFolderNameEl = document.getElementById('evidenceFolderName');
const outputPromptTitleEl = document.getElementById('outputPromptTitle');
const outputPdfEl = document.getElementById('outputPdf');
const outputDocxEl = document.getElementById('outputDocx');
const shortcutHintEl = document.getElementById('shortcutHint');
const captureModeStatusEl = document.getElementById('captureModeStatus');
const devToolsStatusEl = document.getElementById('devToolsStatus');
const selectAllCapturesEl = document.getElementById('selectAllCaptures');
const deleteCapturesEl = document.getElementById('deleteCaptures');
const deleteCapturesConfirmEl = document.getElementById('deleteCapturesConfirm');
const deleteCapturesMessageEl = document.getElementById('deleteCapturesMessage');
const deleteCapturesYesEl = document.getElementById('deleteCapturesYes');
const deleteCapturesNoEl = document.getElementById('deleteCapturesNo');
const captureSelectionSummaryEl = document.getElementById('captureSelectionSummary');
const saveWithNameEl = document.getElementById('saveWithName');
const saveWithNameAndOpenEl = document.getElementById('saveWithNameAndOpen');
const fullPageProgressEl = document.getElementById('fullPageProgress');
const fullPageProgressLabelEl = document.getElementById('fullPageProgressLabel');
const fullPageProgressPercentEl = document.getElementById('fullPageProgressPercent');
const fullPageProgressBarEl = document.getElementById('fullPageProgressBar');
const fullPageProgressTrackEl = fullPageProgressBarEl.parentElement;
const resumeCaptureFromFolderEl = document.getElementById('resumeCaptureFromFolder');
const detachCaptureFolderEl = document.getElementById('detachCaptureFolder');
const captureFolderNameEl = document.getElementById('captureFolderName');
const captureFolderHintEl = document.getElementById('captureFolderHint');
const completedEvidenceActionsEl = document.getElementById('completedEvidenceActions');
const generateEvidenceEl = document.getElementById('generateEvidence');
const exportSessionLogsEl = document.getElementById('exportSessionLogs');
const diagnosticLogWarningEl = document.getElementById('diagnosticLogWarning');
const extensionOnlyButtons = [...document.querySelectorAll('button')];
const CAPTURE_LIST_PAGE_SIZE = 50;

let awaitingChoice = false;
let stoppingRecording = false;
let stoppingKeepsFiles = false;
let stoppingStatusText = '';
let pendingOutputAction = null;
let returnToStopChoice = false;
let standalonePopup = false;
let selectedCaptureSequences = new Set();
let knownCaptureSequences = new Set();
let captureSelectionSessionId = null;
let currentCaptures = [];
let currentSettings = {};
let selectionUpdateChain = Promise.resolve();
let deleteCapturesInFlight = false;
let noteUpdateChain = Promise.resolve();
let captureListLimit = CAPTURE_LIST_PAGE_SIZE;
let renderedCaptureListKey = null;
let renderedState = null;
let toastTimer = 0;
let selectedCaptureFolderHandle = null;
let selectedCaptureFolderHandleLoad = null;
let captureModeChosenByUser = false;
// The capture source Clean Document was last defaulted for in the idle popup.
let cleanDocumentDefaultMode = '';
// Set only by a manual Clean Document change in this popup; START then forwards that choice.
let cleanDocumentChangedByUser = false;
let settingsChangeChain = Promise.resolve();
let clipboardCaptureInFlight = false;

const controls = {
  captureMode: document.getElementById('captureMode'),
  captureOnClick: document.getElementById('captureOnClick'),
  captureOnScroll: document.getElementById('captureOnScroll'),
  captureFieldEdits: document.getElementById('captureFieldEdits'),
  fullPage: document.getElementById('fullPage'),
  savePng: document.getElementById('savePng'),
  savePdf: document.getElementById('savePdf'),
  cleanDocument: document.getElementById('cleanDocument'),
  mobileApiTable: document.getElementById('mobileApiTable')
};

function hasExtensionRuntime() {
  try {
    return (
      typeof chrome !== 'undefined' &&
      typeof chrome.runtime?.id === 'string' &&
      Boolean(chrome.runtime.id) &&
      typeof chrome.runtime.sendMessage === 'function'
    );
  } catch {
    return false;
  }
}

async function getCurrentTabId() {
  try {
    const tabs = await globalThis.chrome?.tabs?.query?.({ active: true, currentWindow: true });
    const tabId = tabs?.[0]?.id;
    return Number.isSafeInteger(tabId) ? tabId : null;
  } catch {
    return null;
  }
}

function showExtensionVersion() {
  try {
    const version = chrome.runtime?.getManifest?.().version;
    if (!version) return;
    extensionVersionEl.textContent = `v${version}`;
    extensionVersionEl.hidden = false;
  } catch {}
}

function showRuntimeError() {
  statusEl.textContent = standalonePopup
    ? 'Open JShotz from the browser toolbar after loading the extension.'
    : 'JShotz is unavailable. Reload the extension, then reopen this popup.';
  statusEl.className = 'status error';
}

function showToast(message, tone = 'success') {
  clearTimeout(toastTimer);
  toastEl.textContent = message;
  toastEl.className = `toast${tone === 'error' ? ' error' : ''}`;
  toastEl.hidden = false;
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 5000);
}

function showActionError(action, error) {
  const message = error?.message || `${action} failed.`;
  showToast(message, 'error');
  statusEl.textContent = message;
  statusEl.className = 'status error';
}

function showSaveResult(state, { locationRequested = false, selectedFolderName = null } = {}) {
  const names = Array.isArray(state?.savedOutputFilenames)
    ? state.savedOutputFilenames
    : state?.savedPdfFilename
      ? [state.savedPdfFilename]
      : [];
  if (names.length) {
    if (locationRequested) {
      const message = selectedFolderName
        ? state?.fileLocationOpened === false
          ? `Saved as ${names.join(' and ')}, but could not open the attached folder in JShotz: ${state.fileLocationError || 'The folder viewer could not be opened.'}`
          : `Saved as ${names.join(' and ')} and opened the attached folder in JShotz.`
        : state?.fileLocationOpened === false
          ? `Saved as ${names.join(' and ')}, but could not open the file location: ${state.fileLocationError || 'Chrome did not provide a download location.'}`
          : state?.fileLocationFallback
            ? `Saved as ${names.join(' and ')} and opened Downloads.`
            : `Saved as ${names.join(' and ')} and opened the file location.`;
      statusEl.textContent = message;
      statusEl.className = state?.fileLocationOpened === false ? 'status error' : 'status idle';
      if (selectedFolderName) {
        showToast(message, state?.fileLocationOpened === false ? 'error' : 'success');
      }
      return;
    }
    showToast(`Saved as ${names.join(' and ')}`);
    return;
  }
  showToast(state?.lastError || 'Save failed: JShotz did not create an output file.', 'error');
}

function showStandalonePopup() {
  standalonePopup = true;
  for (const button of extensionOnlyButtons) button.disabled = true;
  for (const control of Object.values(controls)) control.disabled = true;
  selectAllCapturesEl.disabled = true;
  deleteCapturesEl.disabled = true;
  showRuntimeError();
}

function send(type, payload = {}) {
  if (!hasExtensionRuntime()) {
    return Promise.reject(new Error('JShotz must run from an installed extension popup.'));
  }
  try {
    return Promise.resolve(chrome.runtime.sendMessage({ type, ...payload }));
  } catch (error) {
    return Promise.reject(error);
  }
}

async function getPopupState() {
  const [state, currentTabId] = await Promise.all([send('GET_STATE'), getCurrentTabId()]);
  const trackedTabIds = Array.isArray(state?.trackedTabIds) ? state.trackedTabIds : [];
  return {
    ...state,
    recordingElsewhere: Boolean(
      state?.recording &&
        Number.isSafeInteger(currentTabId) &&
        trackedTabIds.length &&
        !trackedTabIds.includes(currentTabId)
    )
  };
}

function isRecordingHere(state) {
  return Boolean(state?.recording && !state?.recordingElsewhere);
}

function folderPermissionError() {
  return new Error(
    'The selected capture folder needs permission again. Click "Reconnect capture folder" to continue.'
  );
}

function rememberSelectedCaptureFolder(directoryHandle) {
  selectedCaptureFolderHandle = directoryHandle?.kind === 'directory' ? directoryHandle : null;
}

// A fresh Downloads recording abandons any remembered folder. Otherwise a folder chosen for some
// earlier flow would sit saved forever and "Continue recording" could reopen it, unasked, after a
// later crash or restart.
async function forgetRememberedCaptureFolder() {
  try {
    if (selectedCaptureFolderHandleLoad) await selectedCaptureFolderHandleLoad;
    await clearSavedCaptureFolder();
    rememberSelectedCaptureFolder(null);
  } catch {
    // Forgetting is best effort; the folder is still shown, so it is never silent.
  }
}

function preloadSelectedCaptureFolder() {
  if (selectedCaptureFolderHandleLoad) return selectedCaptureFolderHandleLoad;
  const handleBeforeLoad = selectedCaptureFolderHandle;
  selectedCaptureFolderHandleLoad = getSavedCaptureFolder()
    .then((directoryHandle) => {
      if (selectedCaptureFolderHandle === handleBeforeLoad) {
        rememberSelectedCaptureFolder(directoryHandle);
      }
      return selectedCaptureFolderHandle;
    })
    .catch(() => null)
    .finally(() => {
      selectedCaptureFolderHandleLoad = null;
    });
  return selectedCaptureFolderHandleLoad;
}

function renewSelectedCaptureFolderWritePermission(folderName = null) {
  const targetFolderName = folderName ?? (renderedState?.recording ? renderedState.outputFolder?.name : null);
  if (!targetFolderName) return Promise.resolve();

  const directoryHandle = selectedCaptureFolderHandle;
  if (directoryHandle?.name !== targetFolderName) {
    preloadSelectedCaptureFolder();
    return Promise.reject(folderPermissionError());
  }

  // requestPermission() must run in this click or key event, before awaiting a runtime message.
  return requestReadWritePermissionFromUserGesture(directoryHandle).then((granted) => {
    if (!granted) throw folderPermissionError();
  });
}

function readSettings() {
  return {
    captureMode: controls.captureMode.value,
    captureOnClick: controls.captureOnClick.checked,
    captureOnScroll: controls.captureOnScroll.checked,
    captureFieldEdits: controls.captureFieldEdits.checked,
    fullPage: controls.fullPage.checked,
    savePng: controls.savePng.checked,
    savePdf: controls.savePdf.checked,
    // An untouched checkbox may not have caught up with the API/Screen default yet; only a manual
    // change is sent, so the recorder applies (or keeps) the Clean Document default itself.
    ...(cleanDocumentChangedByUser ? { cleanDocument: controls.cleanDocument.checked } : {}),
    mobileApiTable: controls.mobileApiTable.checked
  };
}

function requireAvailableCaptureMode() {
  const option = controls.captureMode.selectedOptions[0];
  if (controls.captureMode.value && option && !option.disabled) return true;
  statusEl.textContent = 'Choose an available capture source before starting.';
  statusEl.className = 'status error';
  controls.captureMode.focus();
  return false;
}

function suggestedSessionFolderName(date = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  return (
    `JShotz_${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}-${pad(date.getMilliseconds(), 3)}`
  );
}

function timestampedConflictFolderName(folderName, date = new Date()) {
  const suffix = suggestedSessionFolderName(date).slice('JShotz_'.length);
  return `${folderName.slice(0, Math.max(1, 99 - suffix.length))}_${suffix}`;
}

function resetSessionFolderConflict() {
  sessionFolderConflictEl.hidden = true;
  uniqueSessionFolderNameEl.value = '';
  uniqueSessionFolderNameEl.disabled = true;
  folderConflictChoiceEls.find(({ value }) => value === 'reuse').checked = true;
}

async function checkedSessionFolderName(folderName) {
  const result = await send('CHECK_SESSION_FOLDER', { sessionFolderName: folderName });
  return {
    exists: Boolean(result?.exists),
    folderName: String(result?.folderName || folderName).trim()
  };
}

function updateCaptureOptionsSummary() {
  const optionControls = Object.values(controls).filter(
    (control) => control.type === 'checkbox' && !control.closest('.check')?.hidden
  );
  const selectedCount = optionControls.filter((control) => control.checked).length;
  captureOptionsSummaryEl.textContent = `${selectedCount} selected`;
  for (const control of optionControls) {
    control.closest('[role="option"]')?.setAttribute('aria-selected', String(control.checked));
  }
}

function setMobileFlagVisibility(mobile) {
  for (const [name, control] of Object.entries(controls)) {
    if (control.type !== 'checkbox') continue;
    const option = control.closest('.check');
    if (!option) continue;
    option.hidden = mobile && name !== 'mobileApiTable';
  }
}

async function beginRecording(sessionFolderName) {
  if (!requireAvailableCaptureMode()) return false;
  const started = await send('START', {
    settings: readSettings(),
    sessionFolderName
  });
  sessionFolderPromptEl.hidden = true;
  mainActionsEl.classList.remove('awaiting-session-folder');
  awaitingChoice = false;
  captureSelectionSessionId = null;
  knownCaptureSequences = new Set();
  selectedCaptureSequences = new Set();
  if (started.recording && !started.outputFolder?.name) await forgetRememberedCaptureFolder();
  render(started);
  if (started.notice) showToast(started.notice);
  else if (started.lastError) showToast(started.lastError, 'error');
  return Boolean(started.recording);
}

// The recording a browser crash or restart ended, if Continue recording can resume it in place.
function interruptedResumeTarget(state) {
  const interrupted = state?.interruptedRecording;
  if (state?.recording || !state?.sessionId || interrupted?.sessionId !== state.sessionId) return null;
  return interrupted.resumeTarget || null;
}

function finishedDownloadsFolder(state) {
  if (!hasCompletedEvidence(state) || state.interruptedRecording || !state.captures?.length) return null;
  return state.completedEvidence.outputFolderName ? null : state.completedEvidence.downloadDirectory || null;
}

async function continueFromAttachedFolder() {
  if (!requireAvailableCaptureMode()) return false;
  const interruptedTarget = interruptedResumeTarget(renderedState);
  const originalFolderName = interruptedTarget?.destination === 'selected-folder'
    ? interruptedTarget.outputFolderName
    : null;
  if (interruptedTarget && !originalFolderName) {
    // A Downloads session continues in its own Downloads/Jshotz folder; no folder is chosen.
    return sendContinueRecording(null);
  }
  // The saved folder handle loads asynchronously when the popup opens; a quick click must wait for
  // it rather than asking the user to pick the folder again.
  if (selectedCaptureFolderHandle?.kind !== 'directory') await preloadSelectedCaptureFolder();
  const directoryHandle = selectedCaptureFolderHandle;
  if (originalFolderName && directoryHandle?.name !== originalFolderName) {
    showToast(`Choose the original "${originalFolderName}" folder to continue the interrupted recording.`);
    const selectedFolder = await selectResumeCaptureFolder();
    if (!selectedFolder) return false;
    if (selectedFolder.name !== originalFolderName) {
      showToast(`That is not "${originalFolderName}". Choose the original capture folder to continue.`, 'error');
      return false;
    }
    return continueFromAttachedFolder();
  }
  if (directoryHandle?.kind !== 'directory' && finishedDownloadsFolder(renderedState)) {
    // A recording stopped into Downloads continues in that same folder; no folder is chosen.
    return sendContinueRecording(null);
  }
  if (directoryHandle?.kind !== 'directory') {
    showToast('Choose the folder containing earlier screenshots to continue.');
    const selectedFolder = await selectResumeCaptureFolder();
    if (!selectedFolder) return false;
    return continueFromAttachedFolder();
  }
  return sendContinueRecording(directoryHandle);
}

async function sendContinueRecording(directoryHandle) {
  continueRecordingEl.disabled = true;
  try {
    if (directoryHandle) await renewSelectedCaptureFolderWritePermission(directoryHandle.name);
    const resumed = await send('RESUME_FROM_FOLDER', { settings: readSettings() });
    awaitingChoice = false;
    captureSelectionSessionId = null;
    knownCaptureSequences = new Set();
    selectedCaptureSequences = new Set();
    render(resumed);
    if (resumed.notice) showToast(resumed.notice);
    else if (resumed.lastError) showToast(resumed.lastError, 'error');
    return Boolean(resumed.recording);
  } catch (error) {
    showActionError('Continue recording', error);
    return false;
  } finally {
    updateResumeCaptureButton(renderedState);
  }
}

function captureSequences(captures = currentCaptures) {
  return captures
    .map((capture) => capture.sequence)
    .filter((sequence) => Number.isSafeInteger(sequence) && sequence > 0);
}

function captureListKey(captures) {
  return captures
    .map((capture) => [capture.sequence, capture.actionAt, capture.capturedAt, capture.title, capture.note, capture.url, capture.reason].join('\u001f'))
    .join('\u001e');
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

function syncCaptureSelection(sessionId, captures, excludedSequences = []) {
  const sequences = new Set(captureSequences(captures));
  if (sessionId !== captureSelectionSessionId) {
    captureSelectionSessionId = sessionId;
    captureListLimit = CAPTURE_LIST_PAGE_SIZE;
    renderedCaptureListKey = null;
    const excluded = new Set(
      Array.isArray(excludedSequences)
        ? excludedSequences.filter((sequence) => sequences.has(sequence))
        : []
    );
    selectedCaptureSequences = new Set([...sequences].filter((sequence) => !excluded.has(sequence)));
  } else {
    for (const sequence of sequences) {
      if (!knownCaptureSequences.has(sequence)) selectedCaptureSequences.add(sequence);
    }
    selectedCaptureSequences = new Set(
      [...selectedCaptureSequences].filter((sequence) => sequences.has(sequence))
    );
  }
  knownCaptureSequences = sequences;
  currentCaptures = captures;
}

function selectedCaptureSequenceList() {
  return captureSequences().filter((sequence) => selectedCaptureSequences.has(sequence));
}

function excludedCaptureSequenceList() {
  return captureSequences().filter((sequence) => !selectedCaptureSequences.has(sequence));
}

function outputFormats() {
  return [outputPdfEl.checked && 'pdf', outputDocxEl.checked && 'docx'].filter(Boolean);
}

function persistCaptureSelection() {
  const sessionId = captureSelectionSessionId;
  if (!sessionId) return;
  const excludedSequences = excludedCaptureSequenceList();
  selectionUpdateChain = selectionUpdateChain
    .catch(() => {})
    .then(() => send('SET_PDF_EXCLUSIONS', { sessionId, excludedSequences }).catch(() => {}));
}

function persistCaptureNote(sequence, note) {
  const sessionId = captureSelectionSessionId;
  if (!sessionId) return Promise.resolve();
  noteUpdateChain = noteUpdateChain
    .catch(() => {})
    .then(async () => {
      const state = await send('SET_CAPTURE_NOTE', { sessionId, sequence, note });
      if (state?.lastError) throw new Error(state.lastError);
      render(state);
      return state;
    });
  return noteUpdateChain;
}

// Screenshots can be deleted while recording and from a finished recording that is still available
// for evidence generation; both are the same session as the list being shown.
function canDeleteCaptures() {
  const state = renderedState;
  if (!state || standalonePopup || state.lifecycleBusy || deleteCapturesInFlight) return false;
  return Boolean(state.recording) || state.completedEvidence?.sessionId === state.sessionId;
}

function updateDeleteCapturesControls(selected) {
  deleteCapturesEl.disabled = selected === 0 || !canDeleteCaptures();
  if (selected === 0 || !canDeleteCaptures()) deleteCapturesConfirmEl.hidden = true;
  if (!deleteCapturesConfirmEl.hidden) {
    deleteCapturesMessageEl.textContent =
      `Delete ${selected} selected screenshot${selected === 1 ? '' : 's'}? The image files are removed ` +
      'and they will no longer appear in the documents or flow-manifest.json. This cannot be undone.';
  }
}

function updateCaptureSelectionControls() {
  const total = captureSequences().length;
  const selected = selectedCaptureSequenceList().length;
  selectAllCapturesEl.disabled = !total;
  selectAllCapturesEl.checked = total > 0 && selected === total;
  selectAllCapturesEl.indeterminate = false;
  captureSelectionSummaryEl.textContent = total ? `${selected} of ${total} selected for output.` : '';
  updateDeleteCapturesControls(selected);

  const needsSelection = Boolean(pendingOutputAction);
  const saveDisabled =
    !filenamePromptEl.hidden &&
    (!outputFormats().length || (needsSelection && total > 0 && selected === 0));
  saveWithNameEl.disabled = saveDisabled;
  saveWithNameAndOpenEl.disabled = saveDisabled;
}

function renderCaptures(captures, force = false) {
  const renderKey = `${captureListLimit}\u001d${captureListKey(captures)}`;
  const activeElement = document.activeElement;
  if (
    !force &&
    activeElement instanceof HTMLInputElement &&
    activeElement.classList.contains('capture-note')
  ) {
    updateCaptureSelectionControls();
    return;
  }
  if (!force && renderKey === renderedCaptureListKey) {
    updateCaptureSelectionControls();
    return;
  }
  renderedCaptureListKey = renderKey;
  captureListEl.replaceChildren();

  if (!captures.length) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = 'No captures yet.';
    captureListEl.append(empty);
    updateCaptureSelectionControls();
    return;
  }

  const fragment = document.createDocumentFragment();
  const visibleCaptures = [...captures].sort(compareCaptureFlow).slice(-captureListLimit).reverse();
  for (const capture of visibleCaptures) {
    const item = document.createElement('li');

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = selectedCaptureSequences.has(capture.sequence);
    checkbox.setAttribute('aria-label', `Include screenshot ${capture.sequence} in output`);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) {
        selectedCaptureSequences.add(capture.sequence);
      } else {
        selectedCaptureSequences.delete(capture.sequence);
      }
      updateCaptureSelectionControls();
      persistCaptureSelection();
    });

    const title = document.createElement('span');
    title.className = 'capture-title';
    title.textContent = `${capture.sequence}. ${capture.title || capture.url}`;
    title.title = capture.url || '';

    const meta = document.createElement('span');
    meta.className = 'capture-meta';
    const actionTime = capture.actionAt || capture.capturedAt;
    meta.textContent = `${new Date(actionTime).toLocaleTimeString()} · ${capture.reason}`;

    const selection = document.createElement('label');
    selection.className = 'capture-select';
    selection.append(checkbox, title);

    const note = document.createElement('input');
    note.type = 'text';
    note.className = 'capture-note';
    note.maxLength = 50;
    note.value = typeof capture.note === 'string' ? capture.note : '';
    note.placeholder = 'Add a note (50 characters)';
    note.setAttribute('aria-label', `Note for screenshot ${capture.sequence}`);
    note.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') note.blur();
    });
    note.addEventListener('change', async () => {
      note.disabled = true;
      try {
        await persistCaptureNote(capture.sequence, note.value);
      } catch (error) {
        showActionError('Could not save screenshot note', error);
        note.disabled = false;
      }
    });

    item.append(selection, meta, note);
    fragment.append(item);
  }

  const remainingCaptureCount = captures.length - visibleCaptures.length;
  if (remainingCaptureCount > 0) {
    const item = document.createElement('li');
    const reveal = document.createElement('button');
    const revealCount = Math.min(CAPTURE_LIST_PAGE_SIZE, remainingCaptureCount);
    reveal.type = 'button';
    reveal.className = 'capture-more';
    reveal.textContent = `Show ${revealCount} older screenshot${revealCount === 1 ? '' : 's'}`;
    reveal.addEventListener('click', () => {
      captureListLimit = Math.min(currentCaptures.length, captureListLimit + CAPTURE_LIST_PAGE_SIZE);
      renderCaptures(currentCaptures, true);
    });
    item.append(reveal);
    fragment.append(item);
  }
  captureListEl.append(fragment);
  updateCaptureSelectionControls();
}

function renderFullPageProgress(progress) {
  const active = Boolean(progress?.active);
  fullPageProgressEl.hidden = !active;
  if (!active) return;

  const percent = Math.max(0, Math.min(100, Number(progress.percent) || 0));
  fullPageProgressLabelEl.textContent = progress.label || 'Capturing full page';
  fullPageProgressPercentEl.textContent = `${percent}%`;
  fullPageProgressBarEl.style.width = `${percent}%`;
  fullPageProgressTrackEl.setAttribute('aria-valuenow', String(percent));
}

function canReconnectCaptureFolder(state) {
  return Boolean(state?.recording && state?.outputFolder?.name && state?.folderAccessNeeded);
}

function isFolderReconnectNotice(state) {
  return Boolean(
    canReconnectCaptureFolder(state) &&
      /^The selected capture folder needs permission again\./.test(String(state?.lastError || ''))
  );
}

function screenRecoveryRequired(state, recording) {
  return Boolean(
    recording &&
      state?.settings?.captureMode === 'screen' &&
      (!state?.streamActive || state?.screenShareStatus !== 'healthy')
  );
}

function screenRecoveryMessage(state) {
  if (state?.screenShareStatus === 'awaiting-share') {
    return 'The sharing helper is open. Select the screen or window again; it will minimize automatically after a healthy frame is confirmed.';
  }
  const reason = String(state?.screenDiagnostics?.reason || '').replace(/[-_]+/g, ' ');
  return `A newly selected, healthy screen or window is required before more screenshots can be captured.${reason ? ` Last check: ${reason}.` : ''}`;
}

// What the "Capture folder" line shows. The saved handle is remembered across browser restarts, so
// it is always spelled out instead of being attached silently.
function describeCaptureFolder(state) {
  const savedName = selectedCaptureFolderHandle?.kind === 'directory' ? selectedCaptureFolderHandle.name : null;
  const downloadsFolder = `Downloads/Jshotz/${state?.sessionFolderName || state?.sessionId || ''}`;
  if (state?.recording) {
    if (state.outputFolder?.name) {
      return {
        name: state.outputFolder.name,
        hint: state.folderAccessNeeded
          ? `Permission is needed again. New screenshots are saved in ${downloadsFolder} until you reconnect.`
          : 'New screenshots are being saved in this folder.'
      };
    }
    return {
      name: downloadsFolder,
      hint: 'Browser download destination for this session; retained for crash recovery.'
    };
  }

  const interruptedTarget = interruptedResumeTarget(state);
  if (interruptedTarget?.destination === 'downloads') {
    return {
      name: `Downloads/${interruptedTarget.downloadDirectory || `Jshotz/${state.sessionFolderName || state.sessionId}`}`,
      hint: 'Interrupted recording. Continue recording resumes it in this folder with the next screenshot number.'
    };
  }
  if (interruptedTarget?.outputFolderName) {
    return {
      name: interruptedTarget.outputFolderName,
      hint: savedName === interruptedTarget.outputFolderName
        ? 'Interrupted recording. Continue recording resumes it in this folder with the next screenshot number.'
        : `Interrupted recording. Continue recording asks you to choose "${interruptedTarget.outputFolderName}" again, then resumes there.`
    };
  }

  const finishedFolder = state?.completedEvidence?.outputFolderName || null;
  const attachedName = savedName || state?.pendingResumeFolder?.name || null;
  if (finishedFolder && attachedName !== finishedFolder) {
    return {
      name: attachedName || finishedFolder,
      hint: `The finished recording used "${finishedFolder}". Choose that folder again before generating evidences.`
    };
  }
  if (attachedName) {
    return {
      name: attachedName,
      hint: finishedFolder
        ? 'Holds the finished screenshots; Generate evidences writes here.'
        : 'Continue recording resumes this folder. Choose a different folder or detach it to stop using it.'
    };
  }
  if (hasCompletedEvidence(state) && state.completedEvidence.downloadDirectory) {
    return {
      name: `Downloads/${state.completedEvidence.downloadDirectory}`,
      hint: 'Holds the finished screenshots. Continue recording adds to this folder; Generate evidences writes here.'
    };
  }
  return {
    name: 'None',
    hint: 'Choose a folder to record straight into it with no browser downloads, or start a new recording to save in Downloads.'
  };
}

function updateResumeCaptureButton(state) {
  const reconnecting = canReconnectCaptureFolder(state);
  const attachedName = state?.recording
    ? null
    : (selectedCaptureFolderHandle?.kind === 'directory' ? selectedCaptureFolderHandle.name : null) ||
      state?.pendingResumeFolder?.name ||
      null;
  const folderInfo = describeCaptureFolder(state);
  captureFolderNameEl.textContent = folderInfo.name;
  captureFolderNameEl.title = folderInfo.name;
  captureFolderHintEl.textContent = folderInfo.hint;
  // Choosing a folder is always possible when not recording; it must never be hidden behind a
  // folder that happens to be remembered.
  resumeCaptureFromFolderEl.hidden = false;
  resumeCaptureFromFolderEl.textContent = reconnecting
    ? 'Reconnect capture folder'
    : attachedName ? 'Choose a different folder' : 'Resume capture from folder';
  resumeCaptureFromFolderEl.disabled = Boolean(state?.recording) && !reconnecting;
  // A folder the finished recording still needs for "Generate evidences" cannot be detached.
  detachCaptureFolderEl.hidden = !attachedName || Boolean(state?.completedEvidence?.outputFolderName);
  detachCaptureFolderEl.disabled = standalonePopup || Boolean(state?.lifecycleBusy);
  continueRecordingEl.hidden = Boolean(state?.recording || state?.recordingElsewhere);
  continueRecordingEl.disabled =
    standalonePopup || Boolean(state?.recording || state?.recordingElsewhere || state?.lifecycleBusy);
}

function hasCompletedEvidence(state) {
  return Boolean(
    !state?.recording &&
      state?.completedEvidence?.sessionId &&
      state.completedEvidence.sessionId === state.sessionId
  );
}

function updateCompletedEvidenceButton(state) {
  const available = hasCompletedEvidence(state);
  completedEvidenceActionsEl.hidden = !available;
  generateEvidenceEl.disabled = !available || !state?.captures?.length;
}

function interruptedRecordingMessage(state) {
  const interrupted = state?.interruptedRecording;
  if (!interrupted || interrupted.sessionId !== state?.sessionId) return null;

  const captureCount = Number(interrupted.captureCount) || state?.captures?.length || 0;
  const interimOutput = state?.interimOutput;
  if (interimOutput?.sessionId === state.sessionId) {
    const interimCount = Number(interimOutput.captureCount) || captureCount;
    return `Recording ended after the browser restarted. Interim backup includes ${interimCount} screenshot(s).`;
  }
  return captureCount
    ? `Recording ended after the browser restarted. ${captureCount} screenshot(s) are kept; click Continue recording to resume in the same folder.`
    : 'Recording ended after the browser restarted.';
}

function formatMemoryBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return 'unknown';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function renderMemoryStatus(state) {
  if (!state?.recording && !(Number(state?.pendingCaptureCount) > 0)) {
    memoryStatusEl.hidden = true;
    return;
  }

  const memory = state?.memoryStatus;
  const level = memory?.level || 'unavailable';
  const label = { normal: 'Normal', elevated: 'Elevated', high: 'High' }[level] || 'Limited visibility';
  const details = memory?.memoryApiAvailable
    ? `JS heap headroom ~${formatMemoryBytes(memory.estimatedHeapHeadroomBytes)}`
    : 'JS heap unavailable';
  const bufferedFrames = Number(memory?.screenBufferedFrames) || 0;
  const bufferedBytes = Number(memory?.screenBufferedBytes) || 0;
  const prebufferLimit = Number(memory?.maxPrebufferedCaptureFrames) || 0;

  memoryStatusEl.textContent =
    `Memory estimate: ${label} · ${details} · free system RAM unavailable · ` +
    `screen buffer ${bufferedFrames} frame(s) / ` +
    `${formatMemoryBytes(bufferedBytes)} · prebuffer cap ${prebufferLimit}`;
  memoryStatusEl.className = `memory-status pressure-${level}`;
  memoryStatusEl.hidden = false;
}

function render(state) {
  const devToolsJustOpened = Boolean(state?.devToolsOpen) && !renderedState?.devToolsOpen;
  const recordingJustStopped = Boolean(renderedState?.recording) && !state?.recording;
  if (recordingJustStopped) {
    captureModeChosenByUser = false;
    cleanDocumentChangedByUser = false;
    cleanDocumentDefaultMode = '';
    pendingOutputAction = null;
    returnToStopChoice = false;
    document.getElementById('captureOptions').open = false;
    const mobileWarning = document.getElementById('mobileModeWarning');
    if (mobileWarning.open) mobileWarning.close('cancel');
    for (const prompt of [confirmEl, filenamePromptEl, deleteConfirmEl, sessionFolderPromptEl, deleteCapturesConfirmEl]) {
      prompt.hidden = true;
    }
    mainActionsEl.classList.remove('awaiting-stop-choice', 'awaiting-session-folder');
    mainActionsEl.hidden = false;
    resetSessionFolderConflict();
  }
  renderedState = state ?? null;
  diagnosticLogWarningEl.hidden = !state?.diagnosticLogError;
  diagnosticLogWarningEl.textContent = state?.diagnosticLogError || '';
  const sessionRecording = Boolean(state?.recording);
  const recordingElsewhere = sessionRecording && Boolean(state?.recordingElsewhere);
  const recording = sessionRecording && !recordingElsewhere;
  const paused = recording && Boolean(state?.paused);
  const settings = state?.settings ?? {};
  const mobile = settings.captureMode === 'mobile';
  // An idle Mobile selection stays changeable; only a started (or interrupted) flow is locked.
  const mobileFlowActive = sessionRecording || Boolean(state?.interruptedRecording);
  const mobileLocked = mobileFlowActive && (mobile || Boolean(state?.mobileModeLocked));
  currentSettings = settings;
  syncCaptureSelection(state?.sessionId ?? null, state?.captures ?? [], state?.pdfExcludedSequences);
  renderFullPageProgress(state?.fullPageProgress);
  renderMemoryStatus(state);

  // Polling must not steal a control the user is currently interacting with.
  const apply = (control, assign) => {
    if (recordingJustStopped || document.activeElement !== control) assign();
  };
  const screenOption = controls.captureMode.querySelector('option[value="screen"]');
  const screenAvailable = Boolean(state?.devToolsOpen);
  // Screen is selectable with DevTools open, or while a healthy share is live and usable.
  const screenSelectable = screenAvailable || Boolean(state?.screenCaptureAvailable);
  if (screenOption) {
    screenOption.disabled = !screenSelectable;
    // DevTools opened before JShotz was loaded or reloaded never starts the JShotz DevTools page.
    screenOption.textContent = screenSelectable
      ? 'Screen / window (DevTools + taskbar)'
      : 'Screen / window - close and reopen DevTools (F12) to enable';
  }
  devToolsStatusEl.hidden = true;
  devToolsStatusEl.textContent = '';
  if (!sessionRecording && devToolsJustOpened) captureModeChosenByUser = false;
  apply(controls.captureMode, () => {
    if (document.getElementById('mobileModeWarning').open) return;
    const selectedOption = controls.captureMode.selectedOptions[0];
    if (!sessionRecording && captureModeChosenByUser && controls.captureMode.value && !selectedOption?.disabled) return;
    // With DevTools open, Screen + DevTools is the right source, so it is preselected for a new
    // recording unless the user has deliberately picked another mode in this popup.
    const preferredMode = mobileLocked || (!sessionRecording && mobile) ? 'mobile' : !sessionRecording && screenAvailable
      ? 'screen'
      : !sessionRecording && settings.devToolsCaptureRequested && screenSelectable
        ? 'screen'
        : settings.captureMode ?? 'tab';
    const preferredOption = controls.captureMode.querySelector(`option[value="${preferredMode}"]`);
    if (!sessionRecording && preferredOption?.disabled) {
      controls.captureMode.value = '';
      captureModeChosenByUser = false;
      return;
    }
    controls.captureMode.value = preferredMode;
  });
  apply(controls.captureOnClick, () => (controls.captureOnClick.checked = settings.captureOnClick !== false));
  apply(controls.captureOnScroll, () => (controls.captureOnScroll.checked = settings.captureOnScroll !== false));
  apply(controls.captureFieldEdits, () => (controls.captureFieldEdits.checked = settings.captureFieldEdits !== false));
  apply(controls.fullPage, () => (controls.fullPage.checked = settings.fullPage !== false));
  apply(controls.savePng, () => (controls.savePng.checked = settings.savePng !== false));
  apply(controls.savePdf, () => (controls.savePdf.checked = settings.savePdf !== false));
  apply(controls.mobileApiTable, () => (controls.mobileApiTable.checked = settings.mobileApiTable === true));

  // Clean Document is switched on whenever API or Screen (DevTools) capture becomes the selected
  // source, and the recorder keeps it on until the recording stops.
  if (recordingJustStopped) cleanDocumentDefaultMode = '';
  const shownMode = controls.captureMode.value;
  setMobileFlagVisibility(shownMode === 'mobile');
  const mobileApiFlagEl = document.getElementById('mobileApiTableFlag');
  mobileApiFlagEl.hidden = shownMode !== 'mobile';
  let cleanDocumentOn = settings.cleanDocument === true;
  if (state && !sessionRecording && shownMode && shownMode !== cleanDocumentDefaultMode) {
    cleanDocumentDefaultMode = shownMode;
    if ((shownMode === 'api' || shownMode === 'screen') && !cleanDocumentOn && !settings.cleanDocumentOptOut) {
      cleanDocumentOn = true;
      send('SET_SETTINGS', { settings: { cleanDocument: true } }).catch(() => {});
    }
  }
  apply(controls.cleanDocument, () => (controls.cleanDocument.checked = cleanDocumentOn));
  updateCaptureOptionsSummary();
  settingsEl.classList.toggle('locked', recordingElsewhere);
  for (const control of Object.values(controls)) {
    control.disabled = standalonePopup || recordingElsewhere;
  }
  if (mobileLocked) {
    for (const control of Object.values(controls)) control.disabled = true;
    controls.mobileApiTable.disabled = standalonePopup || recordingElsewhere;
  }
  document.getElementById('mobileModeHint').hidden = controls.captureMode.value !== 'mobile' && !mobileLocked;
  document.getElementById('shortcutSummary').hidden = controls.captureMode.value === 'mobile' || mobileLocked;
  shortcutHintEl.hidden = controls.captureMode.value !== 'screen';

  const reconnectingFolder = canReconnectCaptureFolder(state);
  const busyLabel = {
    starting: 'Starting a new recording\u2026',
    resuming: 'Continuing from the capture folder\u2026',
    preparing: 'Reading the capture folder\u2026',
    stopping: 'Stopping and saving evidence\u2026',
    resetting: 'Resetting the recording while preserving screenshots\u2026'
  }[state?.lifecycleBusy];
  const screenEvidencePaused = screenRecoveryRequired(state, recording);
  captureModeStatusEl.hidden = !sessionRecording;
  if (sessionRecording) {
    const modeLabels = {
      tab: 'Tab viewport only',
      api: 'API + Screenshot (browser tab + API calls; not the DevTools screen)',
      screen: 'Screen / window (DevTools + taskbar)',
      mobile: 'Mobile Mode (Perfecto visual changes; locked until recording stops)'
    };
    const screenPending = screenRecoveryRequired(state, sessionRecording);
    captureModeStatusEl.textContent = screenPending
      ? 'Selected source: Screen / window; screen evidence is paused until a healthy share is confirmed.'
      : `Active source: ${modeLabels[settings.captureMode] || 'Unknown capture source'}.`;
    const shareTarget = settings.captureMode === 'screen' ? state?.screenShareTarget : null;
    if (shareTarget && !screenPending) {
      // The browser only reports the kind of surface picked, never which window, so the target is
      // shown as requested and the actual surface separately.
      const surface = state?.screenDiagnostics?.displaySurface;
      const actualSurface = {
        window: ' A window is shared; check it is that Chrome window.',
        monitor: ' The entire screen is shared.',
        browser: ' A browser tab is shared.'
      }[surface] || '';
      captureModeStatusEl.textContent +=
        ` Requested share: the Chrome window "${shareTarget.title || 'recorded tab'}"` +
        `${shareTarget.devToolsOpen ? ' with DevTools' : ''}.${actualSurface}`;
    }
    if (state?.modeNotice && (!screenPending || shareTarget)) captureModeStatusEl.textContent += ` ${state.modeNotice}`;
    if (paused) captureModeStatusEl.textContent += ' Recording paused.';
  }
  screenRecoveryEl.hidden = !screenEvidencePaused;
  if (screenEvidencePaused) {
    screenRecoveryMessageEl.textContent = screenRecoveryMessage(state);
    reopenScreenShareEl.disabled = standalonePopup || Boolean(busyLabel) || state?.screenShareStatus === 'awaiting-share';
    resetRecordingSafelyEl.disabled = standalonePopup || Boolean(busyLabel);
  }
  const problem = state?.error || state?.mobileCaptureError || state?.interimOutputError || (isFolderReconnectNotice(state) ? null : state?.lastError);
  const interruptedMessage = interruptedRecordingMessage(state);
  const bufferedCount = Math.max(0, Number(state?.pendingCaptureCount) || 0);
  const bufferedStatus = bufferedCount ? ` \u00b7 ${bufferedCount} buffered` : '';
  const captureModeSelectionNeeded = !sessionRecording && !controls.captureMode.value;
  if (busyLabel) {
    statusEl.textContent = busyLabel;
    statusEl.className = 'status idle';
  } else if (captureModeSelectionNeeded) {
    statusEl.textContent = 'Choose an available capture source before starting.';
    statusEl.className = 'status error';
  } else if (problem) {
    statusEl.textContent = problem;
    statusEl.className = 'status error';
  } else if (recordingElsewhere) {
    statusEl.textContent = 'This tab is not being recorded.';
    statusEl.className = 'status idle';
  } else if (paused) {
    statusEl.textContent = `Paused \u00b7 ${state.sequence} screenshot(s)${bufferedStatus}`;
    statusEl.className = 'status paused';
  } else if (recording) {
    const api = settings.captureApi ? ` \u00b7 ${state.apiSeen} API call(s)` : '';
    const folderFallback = reconnectingFolder ? ' \u00b7 saving in Downloads' : '';
    statusEl.textContent = `Recording \u00b7 ${state.sequence} screenshot(s)${bufferedStatus}${api}${folderFallback}`;
    statusEl.className = 'status recording';
  } else if (interruptedMessage) {
    statusEl.textContent = interruptedMessage;
    statusEl.className = 'status idle';
  } else if (state?.pendingResumeFolder?.name) {
    statusEl.textContent = 'Ready to start in the selected capture folder.';
    statusEl.className = 'status idle';
  } else {
    statusEl.textContent = 'Idle';
    statusEl.className = 'status idle';
  }

  toggleEl.textContent = recordingElsewhere
    ? 'Recording on another tab'
    : recording
      ? 'Stop recording'
      : 'Start new recording';
  toggleEl.classList.toggle('stop', recording);
  if (!awaitingChoice) toggleEl.disabled = standalonePopup || recordingElsewhere || Boolean(busyLabel);
  pauseResumeEl.hidden = !recording;
  pauseResumeEl.disabled = !recording;
  pauseResumeEl.textContent = paused ? 'Continue recording' : 'Pause recording';
  captureInstantEl.disabled = !recording || paused || screenEvidencePaused;
  captureNowEl.disabled = !recording || paused || screenEvidencePaused || Boolean(state?.fullPageProgress?.active);
  captureLaterEl.disabled = !recording || paused || screenEvidencePaused || !state?.screenCaptureAvailable;
  // Clipboard screenshots are manual evidence: allowed in every mode and while automatic capture is paused.
  captureClipboardEl.disabled = !recording || Boolean(busyLabel) || clipboardCaptureInFlight;
  // Reshare stays directly reachable in DevTools/Screen mode, also while the share is pending or paused.
  reshareScreenEl.hidden = !recording || mobile || mobileLocked ||
    (settings.captureMode !== 'screen' && !state?.devToolsOpen);
  reshareScreenEl.disabled = standalonePopup || Boolean(busyLabel);
  if (mobileLocked) {
    for (const control of [captureInstantEl, captureNowEl, captureLaterEl]) control.disabled = true;
  }
  saveFlowEl.disabled = !recording || !state?.captures?.length;
  updateResumeCaptureButton(state);
  updateCompletedEvidenceButton(state);

  renderCaptures(currentCaptures);
}

async function refresh() {
  // Polling must not dismiss the keep-or-delete prompt out from under the user.
  if ((awaitingChoice && (!stoppingRecording || !stoppingKeepsFiles)) || standalonePopup) return;
  try {
    const state = await getPopupState();
    if (stoppingRecording) {
      renderMemoryStatus(state);
      const bufferedCount = Math.max(0, Number(state?.pendingCaptureCount) || 0);
      statusEl.textContent = bufferedCount
        ? `${stoppingStatusText} \u00b7 ${bufferedCount} buffered`
        : stoppingStatusText;
      statusEl.className = 'status recording';
      return;
    }
    render(state);
  } catch {
    showRuntimeError();
  }
}

toggleEl.addEventListener('click', async () => {
  try {
    const state = await getPopupState();
    if (state.recordingElsewhere) {
      render(state);
      return;
    }
    if (isRecordingHere(state)) {
      awaitingChoice = true;
      mainActionsEl.classList.add('awaiting-stop-choice');
      toggleEl.disabled = true;
      confirmEl.hidden = false;
      filenamePromptEl.hidden = true;
      deleteConfirmEl.hidden = true;
      return;
    }
    if (!requireAvailableCaptureMode()) return;
    awaitingChoice = true;
    mainActionsEl.classList.add('awaiting-session-folder');
    toggleEl.disabled = true;
    resetSessionFolderConflict();
    sessionFolderNameEl.value = suggestedSessionFolderName();
    sessionFolderPromptEl.hidden = false;
    sessionFolderNameEl.focus();
    sessionFolderNameEl.select();
  } catch {
    showRuntimeError();
  }
});

continueRecordingEl.addEventListener('click', () => {
  continueFromAttachedFolder().catch(showRuntimeError);
});

exportSessionLogsEl.addEventListener('click', async () => {
  exportSessionLogsEl.disabled = true;
  try {
    const result = await send('EXPORT_SESSION_LOGS');
    if (result.error) throw new Error(result.error);
    showToast(result.warning || `Exported logs for ${result.sessionCount} session(s) to Downloads/${result.filename}.`,
      result.warning ? 'error' : undefined);
  } catch (error) {
    showActionError('Could not export diagnostic logs', error);
  } finally {
    exportSessionLogsEl.disabled = standalonePopup;
  }
});

reopenScreenShareEl.addEventListener('click', async () => {
  reopenScreenShareEl.disabled = true;
  try {
    const state = await send('REOPEN_SCREEN_SHARE');
    render(state);
    if (state?.screenShareStatus === 'awaiting-share') {
      showToast('Choose the screen or window in the sharing helper. It will minimize after a healthy frame is confirmed.');
    } else if (state?.lastError) {
      showToast(state.lastError, 'error');
    }
  } catch (error) {
    showActionError('Could not reopen screen sharing', error);
  } finally {
    if (!standalonePopup && renderedState?.screenShareStatus !== 'awaiting-share') {
      reopenScreenShareEl.disabled = false;
    }
  }
});

reshareScreenEl.addEventListener('click', async () => {
  reshareScreenEl.disabled = true;
  try {
    // With DevTools open in another mode, resharing means switching to Screen mode, which opens the helper.
    const state = currentSettings.captureMode === 'screen'
      ? await send('REOPEN_SCREEN_SHARE', { source: 'popup-reshare' })
      : await send('SET_SETTINGS', { settings: { captureMode: 'screen' } });
    if (state?.error) throw new Error(state.error);
    render(state);
    if (state?.screenShareStatus === 'awaiting-share') {
      showToast('Choose the new screen or window in the sharing helper. It will minimize after a healthy frame is confirmed.');
    } else if (state?.lastError) {
      showToast(state.lastError, 'error');
    }
  } catch (error) {
    showActionError('Could not reshare the screen', error);
  } finally {
    reshareScreenEl.disabled = standalonePopup;
  }
});

resetRecordingSafelyEl.addEventListener('click', async () => {
  resetRecordingSafelyEl.disabled = true;
  try {
    const state = await send('RESET_RECORDING');
    awaitingChoice = false;
    render(state);
    showToast(state?.notice || 'Recording reset safely. Existing screenshots were kept.');
  } catch (error) {
    showActionError('Could not reset recording', error);
  } finally {
    if (!standalonePopup && renderedState?.recording) resetRecordingSafelyEl.disabled = false;
  }
});

sessionFolderStartEl.addEventListener('click', async () => {
  let sessionFolderName = sessionFolderNameEl.value.trim();
  if (!sessionFolderName) {
    showToast('Enter a name for the evidence folder.', 'error');
    sessionFolderNameEl.focus();
    return;
  }
  sessionFolderStartEl.disabled = true;
  try {
    if (sessionFolderConflictEl.hidden) {
      const checked = await checkedSessionFolderName(sessionFolderName);
      sessionFolderName = checked.folderName;
      if (checked.exists) {
        sessionFolderNameEl.value = sessionFolderName;
        uniqueSessionFolderNameEl.value = `${sessionFolderName}_new`;
        sessionFolderConflictEl.hidden = false;
        return;
      }
    } else {
      const choice = folderConflictChoiceEls.find(({ checked }) => checked)?.value;
      if (choice === 'timestamp') {
        sessionFolderName = timestampedConflictFolderName(sessionFolderName);
        const checked = await checkedSessionFolderName(sessionFolderName);
        if (checked.exists) {
          showToast('The timestamped folder also exists. Try again.', 'error');
          return;
        }
        sessionFolderName = checked.folderName;
      } else if (choice === 'rename') {
        const uniqueName = uniqueSessionFolderNameEl.value.trim();
        if (!uniqueName) {
          showToast('Enter a new unique folder name.', 'error');
          uniqueSessionFolderNameEl.focus();
          return;
        }
        const checked = await checkedSessionFolderName(uniqueName);
        if (checked.exists) {
          showToast('That folder already exists. Enter a unique folder name.', 'error');
          uniqueSessionFolderNameEl.focus();
          uniqueSessionFolderNameEl.select();
          return;
        }
        sessionFolderName = checked.folderName;
      }
    }
    await beginRecording(sessionFolderName);
  } catch (error) {
    showActionError('Start recording', error);
  } finally {
    sessionFolderStartEl.disabled = false;
  }
});

sessionFolderCancelEl.addEventListener('click', () => {
  sessionFolderPromptEl.hidden = true;
  mainActionsEl.classList.remove('awaiting-session-folder');
  resetSessionFolderConflict();
  awaitingChoice = false;
  toggleEl.disabled = false;
});

sessionFolderNameEl.addEventListener('input', resetSessionFolderConflict);

for (const choiceEl of folderConflictChoiceEls) {
  choiceEl.addEventListener('change', () => {
    uniqueSessionFolderNameEl.disabled = choiceEl.value !== 'rename' || !choiceEl.checked;
    if (!uniqueSessionFolderNameEl.disabled) uniqueSessionFolderNameEl.focus();
  });
}

sessionFolderNameEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    sessionFolderStartEl.click();
  }
});

for (const control of Object.values(controls)) {
  if (control.type === 'checkbox') control.addEventListener('change', updateCaptureOptionsSummary);
}

pauseResumeEl.addEventListener('click', async () => {
  const state = await getPopupState();
  if (!isRecordingHere(state)) {
    render(state);
    return;
  }
  pauseResumeEl.disabled = true;
  render(await send('SET_PAUSED', { paused: !state.paused }));
  pauseResumeEl.disabled = false;
});

async function finishRecording(
  keepFiles,
  outputFilename,
  selectedOutputFormats,
  createPdf = true,
  reveal = false
) {
  const folderPermission = renewSelectedCaptureFolderWritePermission();
  confirmEl.hidden = true;
  filenamePromptEl.hidden = true;
  deleteConfirmEl.hidden = true;
  awaitingChoice = true;
  stoppingRecording = true;
  stoppingKeepsFiles = keepFiles;
  toggleEl.disabled = true;
  const selectedFolderName = renderedState?.outputFolder?.name || null;
  const opensDownloadLocation = reveal && !selectedFolderName;
  statusEl.textContent = keepFiles
    ? 'The document is being created. Please wait...'
    : 'Deleting captured files\u2026';
  if (keepFiles && opensDownloadLocation) {
    statusEl.textContent = 'The document is being created. Please wait. The folder will open when ready...';
  }
  statusEl.className = 'status recording';
  stoppingStatusText = statusEl.textContent;
  const payload = {
    keepFiles,
    outputFilename,
    outputFormats: selectedOutputFormats,
    createPdf,
    reveal
  };
  if (keepFiles && createPdf) {
    payload.excludedSequences = excludedCaptureSequenceList();
  }
  try {
    await folderPermission;
    await noteUpdateChain;
    const state = await send('STOP', payload);
    render(state);
    if (keepFiles && createPdf && !state.lastError) {
      showSaveResult(state, { locationRequested: reveal, selectedFolderName });
    }
    if (keepFiles && !createPdf && !state.lastError) {
      showToast('Recording stopped without creating a document.');
    }
  } catch (error) {
    showActionError('Could not stop recording', error);
  } finally {
    awaitingChoice = false;
    stoppingRecording = false;
    stoppingKeepsFiles = false;
    stoppingStatusText = '';
    mainActionsEl.classList.remove('awaiting-stop-choice');
    mainActionsEl.hidden = false;
    toggleEl.disabled = false;
    pendingOutputAction = null;
    returnToStopChoice = false;
  }
}

async function saveFlow(outputFilename, selectedOutputFormats) {
  const folderPermission = renewSelectedCaptureFolderWritePermission();
  filenamePromptEl.hidden = true;
  mainActionsEl.hidden = false;
  awaitingChoice = false;
  pendingOutputAction = null;
  returnToStopChoice = false;
  try {
    await folderPermission;
    await noteUpdateChain;
    const state = await getPopupState();
    render(state);
    if (!isRecordingHere(state) || !state.captures.length) return;
    statusEl.textContent = 'Saving checkpoint output...';
    statusEl.className = 'status recording';
    const saved = await send('SAVE_FLOW', {
      outputFilename,
      outputFormats: selectedOutputFormats,
      excludedSequences: excludedCaptureSequenceList()
    });
    render(saved);
    showSaveResult(saved);
  } catch (error) {
    showActionError('Save failed', error);
  }
}

async function generateEvidence(outputFilename, selectedOutputFormats) {
  const evidenceFolderName = renderedState?.completedEvidence?.outputFolderName || null;
  const folderPermission = renewSelectedCaptureFolderWritePermission(evidenceFolderName);
  filenamePromptEl.hidden = true;
  mainActionsEl.hidden = false;
  completedEvidenceActionsEl.hidden = true;
  awaitingChoice = false;
  pendingOutputAction = null;
  returnToStopChoice = false;
  try {
    await folderPermission;
    await noteUpdateChain;
    const saved = await send('GENERATE_EVIDENCE', {
      outputFilename,
      outputFormats: selectedOutputFormats,
      excludedSequences: excludedCaptureSequenceList()
    });
    render(saved);
    if (saved.lastError) throw new Error(saved.lastError);
    showSaveResult(saved);
  } catch (error) {
    showActionError('Could not generate evidence', error);
    updateCompletedEvidenceButton(renderedState);
  }
}

function outputPromptConfig(action) {
  if (action === 'checkpoint') {
    return {
      checkpoint: true,
      final: false,
      title: 'Save checkpoint (Ctrl+Shift+S)',
      button: 'Save checkpoint (Ctrl+Shift+S)',
      reveal: false,
      showLocationButton: false
    };
  }
  if (action === 'evidence') {
    return {
      checkpoint: false,
      final: false,
      evidence: true,
      title: 'Generate evidences',
      button: 'Generate evidences',
      reveal: false,
      showLocationButton: false
    };
  }
  if (action === 'final-save') {
    return {
      checkpoint: false,
      final: true,
      title: 'Save and stop (Ctrl+S)',
      button: 'Save and stop (Ctrl+S)',
      reveal: false,
      showLocationButton: false
    };
  }
  if (action === 'final-reveal') {
    return {
      checkpoint: false,
      final: true,
      title: 'Save, stop, and open file location (Ctrl+Alt+S)',
      button: 'Save, stop, and open file location (Ctrl+Alt+S)',
      reveal: true,
      showLocationButton: false
    };
  }
  return {
    checkpoint: false,
    final: true,
    title: 'Save and stop recording',
    button: 'Save and stop (Ctrl+S)',
    reveal: false,
    showLocationButton: true
  };
}

function openOutputPrompt(action, state, restoreStopChoice = false) {
  const prompt = outputPromptConfig(action);
  pendingOutputAction = action;
  returnToStopChoice = restoreStopChoice;
  awaitingChoice = true;
  const sessionId = state?.sessionId || 'JShotz-session';
  const downloadDirectory = state?.completedEvidence?.downloadDirectory || `Jshotz/${state?.sessionFolderName || sessionId}`;
  evidenceFolderNameEl.value =
    state?.outputFolder?.name ||
    state?.completedEvidence?.outputFolderName ||
    downloadDirectory.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) ||
    sessionId;
  outputFilenameEl.value = state?.suggestedOutputFilename || evidenceFolderNameEl.value;
  outputPdfEl.checked = state?.settings?.captureMode === 'mobile' ||
    state?.completedEvidence?.captureMode === 'mobile' || currentSettings.savePdf !== false;
  outputDocxEl.checked = false;
  outputPromptTitleEl.textContent = prompt.title;
  saveWithNameEl.textContent = prompt.button;
  saveWithNameAndOpenEl.hidden = !prompt.showLocationButton;
  confirmEl.hidden = true;
  deleteConfirmEl.hidden = true;
  mainActionsEl.hidden = true;
  completedEvidenceActionsEl.hidden = true;
  filenamePromptEl.hidden = false;
  updateCaptureSelectionControls();
  outputFilenameEl.focus();
  outputFilenameEl.select();
}

async function beginOutputAction(action) {
  const state = await getPopupState();
  render(state);
  if (!isRecordingHere(state)) return;
  if (!state.captures.length) return;
  openOutputPrompt(action, state);
}

document.getElementById('keepYes').addEventListener('click', async () => {
  const state = await getPopupState();
  render(state);
  openOutputPrompt('final', state, true);
});

document.getElementById('keepNo').addEventListener('click', () => {
  confirmEl.hidden = true;
  deleteConfirmEl.hidden = false;
});

function cancelStopChoice() {
  confirmEl.hidden = true;
  deleteConfirmEl.hidden = true;
  awaitingChoice = false;
  mainActionsEl.classList.remove('awaiting-stop-choice');
  toggleEl.disabled = false;
  send('RECORDER_ACTIVITY', { activity: 'stop-cancelled' }).catch(showRuntimeError);
  refresh();
  toggleEl.focus();
}

document.getElementById('stopCancel').addEventListener('click', cancelStopChoice);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !confirmEl.hidden && !stoppingRecording) {
    event.preventDefault();
    cancelStopChoice();
  }
});
document.getElementById('filenameCancel').addEventListener('click', () => {
  filenamePromptEl.hidden = true;
  mainActionsEl.hidden = false;
  const restoreStopChoice = returnToStopChoice;
  pendingOutputAction = null;
  returnToStopChoice = false;
  if (restoreStopChoice) {
    awaitingChoice = true;
    confirmEl.hidden = false;
    toggleEl.disabled = false;
  } else {
    awaitingChoice = false;
  }
  updateCompletedEvidenceButton(renderedState);
});
function saveNamedOutput(reveal) {
  if (!outputFilenameEl.value.trim()) {
    showActionError('File name', new Error('Enter a file name for the evidence documents.'));
    outputFilenameEl.focus();
    return;
  }
  const selectedOutputFormats = outputFormats();
  if (!selectedOutputFormats.length) {
    statusEl.textContent = 'Choose PDF, Word, or both before saving.';
    statusEl.className = 'status error';
    return;
  }
  if (currentCaptures.length && !selectedCaptureSequenceList().length) {
    statusEl.textContent = 'Select at least one screenshot for output.';
    statusEl.className = 'status error';
    return;
  }
  const action = pendingOutputAction;
  if (!action) return;
  const prompt = outputPromptConfig(action);
  if (prompt.final) {
    finishRecording(true, outputFilenameEl.value, selectedOutputFormats, true, reveal ?? prompt.reveal);
  } else if (prompt.checkpoint) {
    saveFlow(outputFilenameEl.value, selectedOutputFormats);
  } else if (prompt.evidence) {
    generateEvidence(outputFilenameEl.value, selectedOutputFormats);
  }
}

document.getElementById('saveWithName').addEventListener('click', () => {
  saveNamedOutput();
});
saveWithNameAndOpenEl.addEventListener('click', () => {
  saveNamedOutput(true);
});
generateEvidenceEl.addEventListener('click', async () => {
  try {
    const state = await getPopupState();
    render(state);
    if (!hasCompletedEvidence(state) || !state.captures?.length) return;
    openOutputPrompt('evidence', state);
  } catch {
    showRuntimeError();
  }
});
document.getElementById('keepWithoutPdf').addEventListener('click', () => finishRecording(true, undefined, undefined, false));
document.getElementById('deleteConfirmYes').addEventListener('click', () => finishRecording(false));
document.getElementById('deleteConfirmNo').addEventListener('click', () => {
  deleteConfirmEl.hidden = true;
  confirmEl.hidden = false;
});

async function selectResumeCaptureFolder() {
  if (typeof window.showDirectoryPicker !== 'function') {
    statusEl.textContent = 'Resume from a folder is available in Chrome or Edge.';
    statusEl.className = 'status error';
    return null;
  }

  resumeCaptureFromFolderEl.disabled = true;
  const reconnecting = canReconnectCaptureFolder(renderedState);
  statusEl.textContent = 'Choose the folder containing the earlier screenshots.';
  statusEl.className = 'status idle';
  try {
    const directoryHandle = await window.showDirectoryPicker({
      id: 'jshotz-resume-capture',
      mode: 'readwrite',
      startIn: 'downloads'
    });
    rememberSelectedCaptureFolder(directoryHandle);
    if (!(await requestReadWritePermissionFromUserGesture(directoryHandle))) {
      throw new Error('JShotz needs permission to read and add screenshots in that folder.');
    }
    await saveCaptureFolder(directoryHandle);
    const state = await send(
      reconnecting ? 'RECONNECT_CAPTURE_FOLDER' : 'PREPARE_RESUME_FROM_FOLDER'
    );
    render(state);
    if (state.notice) {
      showToast(state.notice);
    } else if (state.lastError) {
      showToast(state.lastError, 'error');
    } else if (reconnecting) {
      showToast('Capture folder reconnected.');
    } else if (state.pendingResumeFolder?.name) {
      showToast(`Capture folder selected: ${state.pendingResumeFolder.name}.`);
    }
    return directoryHandle;
  } catch (error) {
    if (error?.name === 'AbortError') {
      statusEl.textContent = 'Folder selection cancelled.';
      statusEl.className = 'status idle';
    } else {
      statusEl.textContent = error?.message || 'Could not resume from that folder.';
      statusEl.className = 'status error';
      showToast(statusEl.textContent, 'error');
    }
    return null;
  } finally {
    if (!standalonePopup) {
      const state = await getPopupState().catch(() => null);
      renderedState = state;
      updateResumeCaptureButton(state);
    }
  }
}

resumeCaptureFromFolderEl.addEventListener('click', () => {
  selectResumeCaptureFolder().catch(showRuntimeError);
});

detachCaptureFolderEl.addEventListener('click', async () => {
  detachCaptureFolderEl.disabled = true;
  try {
    // A load that started when the popup opened must not put the folder back after it is cleared.
    if (selectedCaptureFolderHandleLoad) await selectedCaptureFolderHandleLoad;
    await clearSavedCaptureFolder();
    rememberSelectedCaptureFolder(null);
    await send('DETACH_CAPTURE_FOLDER');
    const state = await getPopupState();
    renderedState = state;
    render(state);
    showToast('Capture folder detached. Continue recording will ask you to choose a folder.');
  } catch (error) {
    showActionError('Could not detach the capture folder', error);
  } finally {
    updateResumeCaptureButton(renderedState);
  }
});

captureInstantEl.addEventListener('click', async () => {
  captureInstantEl.disabled = true;
  try {
    render(await send('CAPTURE_PANEL'));
  } catch (error) {
    captureInstantEl.disabled = false;
    showActionError('Instant capture', error);
  }
});

captureClipboardEl.addEventListener('click', async () => {
  const sessionId = renderedState?.sessionId;
  const startedAt = Date.now();
  let clipboardImageReady = false;
  const recordActivity = (activity, details = {}) => send('RECORDER_ACTIVITY', {
    activity, sessionId, elapsedMs: Date.now() - startedAt, ...details
  }).catch((error) => console.warn('Could not record clipboard diagnostics:', error));
  clipboardCaptureInFlight = true;
  captureClipboardEl.disabled = true;
  try {
    // Do not await diagnostics before the clipboard read: it needs the original user gesture.
    recordActivity('clipboard-read-start');
    if (typeof navigator.clipboard?.read !== 'function') {
      throw new Error('This browser cannot read clipboard images. Use an updated Chrome, Edge, or Firefox.');
    }
    const items = await navigator.clipboard.read();
    const imageTypes = ['image/png', 'image/jpeg', 'image/webp'];
    const item = items.find((entry) => imageTypes.some((type) => entry.types.includes(type)));
    if (!item) {
      throw new Error('No screenshot found in the clipboard. Copy an image from the other application, then try again.');
    }
    const type = imageTypes.find((imageType) => item.types.includes(imageType));
    const image = await item.getType(type);
    await recordActivity('clipboard-image-found', { mime: type, bytes: image.size });
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error('Could not read the clipboard image.'));
      reader.readAsDataURL(image);
    });
    await recordActivity('clipboard-image-ready', { mime: type, bytes: image.size });
    clipboardImageReady = true;
    const state = await send('CAPTURE_CLIPBOARD', { sessionId, dataUrl });
    if (state.error) throw new Error(state.error);
    render(state);
    showToast('Clipboard screenshot added to the flow and evidence documents.');
  } catch (error) {
    await recordActivity(clipboardImageReady ? 'clipboard-import-failed' : 'clipboard-read-failed', {
      error: `${error.name || 'Error'}: ${error.message}`
    });
    showActionError('Clipboard screenshot', error?.name === 'NotAllowedError'
      ? new Error('Clipboard access was denied. Allow JShotz to read the clipboard, then try again.')
      : error);
  } finally {
    clipboardCaptureInFlight = false;
    render(renderedState);
  }
});

captureNowEl.addEventListener('click', async () => {
  captureNowEl.disabled = true;
  try {
    render(await send('CAPTURE_WHOLE_PAGE'));
  } catch (error) {
    captureNowEl.disabled = false;
    showActionError('Whole-page capture', error);
  }
});

saveFlowEl.addEventListener('click', () => beginOutputAction('checkpoint').catch(showRuntimeError));

selectAllCapturesEl.addEventListener('change', () => {
  selectedCaptureSequences = selectAllCapturesEl.checked
    ? new Set(captureSequences())
    : new Set();
  renderCaptures(currentCaptures, true);
  persistCaptureSelection();
});

outputPdfEl.addEventListener('change', updateCaptureSelectionControls);
outputDocxEl.addEventListener('change', updateCaptureSelectionControls);

deleteCapturesEl.addEventListener('click', () => {
  deleteCapturesConfirmEl.hidden = false;
  updateCaptureSelectionControls();
});

deleteCapturesNoEl.addEventListener('click', () => {
  deleteCapturesConfirmEl.hidden = true;
});

deleteCapturesYesEl.addEventListener('click', async () => {
  const sequences = selectedCaptureSequenceList();
  deleteCapturesConfirmEl.hidden = true;
  if (!sequences.length || !canDeleteCaptures()) return;
  deleteCapturesInFlight = true;
  updateCaptureSelectionControls();
  try {
    await Promise.all([noteUpdateChain, selectionUpdateChain]).catch(() => {});
    const state = await send('DELETE_CAPTURES', { sessionId: captureSelectionSessionId, sequences });
    deleteCapturesInFlight = false;
    selectedCaptureSequences = new Set((state?.captures ?? []).map(({ sequence }) => sequence));
    render(state);
    if (state?.lastError) {
      showToast(state.lastError, 'error');
    } else {
      const count = state?.deletedCount ?? sequences.length;
      showToast(`Deleted ${count} screenshot${count === 1 ? '' : 's'}.`);
    }
  } catch (error) {
    showActionError('Could not delete screenshots', error);
  } finally {
    deleteCapturesInFlight = false;
    updateCaptureSelectionControls();
  }
});

captureLaterEl.addEventListener('click', async () => {
  send('CAPTURE_LATER').catch(() => {});
  window.close();
});

function isSaveAndOpenLocationShortcut(event) {
  return (
    event.ctrlKey &&
    event.altKey &&
    !event.shiftKey &&
    !event.metaKey &&
    event.key?.toLowerCase() === 's'
  );
}

function isSaveAndStopShortcut(event) {
  return (
    event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey &&
    !event.metaKey &&
    event.key?.toLowerCase() === 's'
  );
}

function isCheckpointSaveShortcut(event) {
  return (
    event.ctrlKey &&
    !event.altKey &&
    event.shiftKey &&
    !event.metaKey &&
    event.key?.toLowerCase() === 's'
  );
}

function preventShortcut(event) {
  event.preventDefault();
  event.stopPropagation();
}

document.addEventListener('keydown', (event) => {
  if (standalonePopup || !renderedState?.recording) return;
  if (awaitingChoice) {
    if (
      (pendingOutputAction === 'final' || pendingOutputAction === 'final-reveal') &&
      isSaveAndOpenLocationShortcut(event)
    ) {
      preventShortcut(event);
      if (!event.repeat) saveNamedOutput(pendingOutputAction === 'final' ? true : undefined);
      return;
    }
    if (
      (pendingOutputAction === 'final' || pendingOutputAction === 'final-save') &&
      isSaveAndStopShortcut(event)
    ) {
      preventShortcut(event);
      if (!event.repeat) saveNamedOutput();
      return;
    }
    if (pendingOutputAction === 'checkpoint' && isCheckpointSaveShortcut(event)) {
      preventShortcut(event);
      if (!event.repeat) saveNamedOutput();
    }
    return;
  }
  if (isSaveAndOpenLocationShortcut(event)) {
    preventShortcut(event);
    if (!event.repeat) beginOutputAction('final-reveal').catch(showRuntimeError);
    return;
  }
  if (isCheckpointSaveShortcut(event)) {
    preventShortcut(event);
    if (!event.repeat) beginOutputAction('checkpoint').catch(showRuntimeError);
    return;
  }
  if (isSaveAndStopShortcut(event)) {
    preventShortcut(event);
    if (!event.repeat) beginOutputAction('final-save').catch(showRuntimeError);
  }
});

for (const [setting, control] of Object.entries(controls)) {
  control.addEventListener('change', () => {
    const value = control.type === 'checkbox' ? control.checked : control.value;
    if (setting === 'cleanDocument') cleanDocumentChangedByUser = true;
    if (setting === 'captureMode') {
      captureModeChosenByUser = true;
      shortcutHintEl.hidden = value !== 'screen';
    }
    settingsChangeChain = settingsChangeChain
      .catch(() => {})
      .then(async () => {
        if (setting === 'captureMode' && value === 'mobile' && currentSettings.captureMode !== 'mobile') {
          const dialog = document.getElementById('mobileModeWarning');
          const confirmed = await new Promise((resolve) => {
            dialog.addEventListener('close', () => resolve(dialog.returnValue === 'continue'), { once: true });
            dialog.returnValue = 'cancel';
            dialog.showModal();
          });
          if (!confirmed) {
            captureModeChosenByUser = false;
            control.value = currentSettings.captureMode || 'tab';
            await refresh();
            return;
          }
        }
        const result = await send('SET_SETTINGS', {
          settings: { [setting]: value },
          ...(setting === 'captureMode' && value === 'mobile' ? { mobileConfirmed: true } : {})
        });
        if (result?.error) throw new Error(result.error);
        await refresh();
      })
      .catch((error) => {
        if (setting === 'captureMode' && value === 'mobile') {
          statusEl.textContent = `Mobile Mode could not start: ${error.message}`;
          statusEl.className = 'status error';
        } else {
          showRuntimeError();
        }
      });
  });
}

document.getElementById('mobileModeContinue').addEventListener('click', () => {
  document.getElementById('mobileModeWarning').close('continue');
});
document.getElementById('mobileModeCancel').addEventListener('click', () => {
  document.getElementById('mobileModeWarning').close('cancel');
});

// Chrome closes the popup when the share picker opens, so re-sync on open and while visible.
showExtensionVersion();
render(null);
if (hasExtensionRuntime()) {
  preloadSelectedCaptureFolder().then(() => refresh());
  refresh();
  setInterval(refresh, 1000);
} else {
  showStandalonePopup();
}
