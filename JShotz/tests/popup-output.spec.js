// @ts-check
import { readFile } from 'node:fs/promises';
import path, { extname, sep } from 'node:path';
import { test, expect } from '@playwright/test';

test.describe.configure({ mode: 'serial' });

const extensionDirectory = path.resolve(process.env.JSHOTZ_EXTENSION_DIR || 'flow-screenshot-extension');
const contentTypes = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8'
};
const popupOrigin = 'https://jshotz.test';
const popupUrl = `${popupOrigin}/popup.html`;

async function fulfillPopupAsset(route) {
  const pathname = decodeURIComponent(new URL(route.request().url()).pathname);
  const relativePath = pathname === '/' ? 'popup.html' : pathname.replace(/^\/+/, '');
  const filePath = path.resolve(extensionDirectory, relativePath);
  if (filePath !== extensionDirectory && !filePath.startsWith(`${extensionDirectory}${sep}`)) {
    await route.fulfill({ status: 403 });
    return;
  }
  try {
    const body = await readFile(filePath);
    await route.fulfill({
      status: 200,
      contentType: contentTypes[extname(filePath)] || 'application/octet-stream',
      body
    });
  } catch {
    await route.fulfill({ status: 404 });
  }
}

test('Mobile Mode warning cancels without changing mode, then confirms and locks controls across popup refresh', async ({ page }) => {
  await openPopup(page);
  await expect(page.locator('#mobileApiTableFlag')).toBeHidden();
  await page.locator('#captureMode').selectOption('mobile');
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('dialog')).toContainText('until you stop recording');
  await page.locator('#mobileModeCancel').click();
  await expect(page.locator('#captureMode')).toHaveValue('tab');
  expect(await page.evaluate(() => window.__popupMessages.filter(
    (message) => message.type === 'SET_SETTINGS' && message.settings.captureMode === 'mobile'
  ))).toHaveLength(0);
  await page.locator('#captureMode').selectOption('mobile');
  await page.locator('#mobileModeContinue').click();
  await expect(page.locator('#captureMode')).toHaveValue('mobile');
  await expect(page.locator('#captureMode')).toBeDisabled();
  await expect(page.locator('#captureOnClick')).toBeDisabled();
  await expect(page.locator('#captureOnClick').locator('xpath=ancestor::label[contains(@class,"check")]')).toBeHidden();
  await expect(page.locator('#captureOnScroll').locator('xpath=ancestor::label[contains(@class,"check")]')).toBeHidden();
  await expect(page.locator('#captureFieldEdits').locator('xpath=ancestor::label[contains(@class,"check")]')).toBeHidden();
  await expect(page.locator('#fullPage').locator('xpath=ancestor::label[contains(@class,"check")]')).toBeHidden();
  await expect(page.locator('#savePng').locator('xpath=ancestor::label[contains(@class,"check")]')).toBeHidden();
  await expect(page.locator('#savePdf').locator('xpath=ancestor::label[contains(@class,"check")]')).toBeHidden();
  await expect(page.locator('#cleanDocument').locator('xpath=ancestor::label[contains(@class,"check")]')).toBeHidden();
  await expect(page.locator('#mobileApiTableFlag')).not.toHaveAttribute('hidden', '');
  await page.locator('#captureOptions > summary').click();
  await expect(page.locator('#mobileApiTable')).toBeEnabled();
  await expect(page.locator('#captureOptionsSummary')).toHaveText('0 selected');
  await page.locator('#mobileApiTable').check();
  await expect(page.locator('#captureOptionsSummary')).toHaveText('1 selected');
  await expect.poll(() => page.evaluate(() =>
    window.__popupMessages.filter(
      (message) => message.type === 'SET_SETTINGS' && message.settings.mobileApiTable === true
    ).length
  )).toBeGreaterThan(0);
  await expect(page.locator('#captureNow')).toBeDisabled();
  await expect(page.locator('#captureClipboard')).toBeEnabled();
  await expect(page.locator('#captureModeStatus')).toContainText('locked until recording stops');
  await page.waitForTimeout(1100);
  await expect(page.locator('#captureMode')).toBeDisabled();
  expect(await page.evaluate(() => window.__popupMessages.find(
    (message) => message.type === 'SET_SETTINGS' && message.settings.captureMode === 'mobile'
  ))).toMatchObject({ mobileConfirmed: true });
  await page.evaluate(() => window.__updatePopupState({
    settings: { captureMode: 'mobile', savePdf: false }, suggestedOutputFilename: 'MobileTest-test'
  }));
  await page.waitForTimeout(1100);
  await page.locator('#saveFlow').click();
  await expect(page.locator('#outputPdf')).toBeChecked();
});

const reconnectedFolderState = {
  recording: true,
  paused: false,
  sessionId: 'session_reconnected',
  sequence: 1,
  apiSeen: 0,
  outputFolder: { name: 'Recovered captures' },
  folderAccessNeeded: false,
  captures: [{
    sequence: 1,
    title: 'Recovered page',
    note: '',
    url: 'https://example.test/recovered',
    reason: 'recovered',
    capturedAt: '2026-09-13T12:00:00.000Z'
  }],
  settings: {
    captureMode: 'tab',
    captureOnClick: true,
    captureOnScroll: true,
    captureApi: false,
    stampTimestamp: false,
    fullPage: false,
    savePng: true,
    savePdf: true
  },
  pdfExcludedSequences: []
};

const completedEvidenceState = {
  ...reconnectedFolderState,
  recording: false,
  outputFolder: null,
  completedEvidence: {
    sessionId: 'session_reconnected',
    captureCount: 1,
    outputFolderName: null,
    downloadDirectory: 'flow-captures/session_reconnected',
    completedAt: '2026-09-14T20:00:00.000Z'
  }
};

const interruptedEvidenceState = {
  ...completedEvidenceState,
  captures: [
    ...completedEvidenceState.captures,
    {
      sequence: 2,
      title: 'Account settings',
      note: '',
      url: 'https://example.test/settings',
      reason: 'click',
      capturedAt: '2026-09-14T20:01:00.000Z'
    }
  ],
  completedEvidence: {
    ...completedEvidenceState.completedEvidence,
    captureCount: 2,
    interrupted: true
  },
  interruptedRecording: {
    sessionId: 'session_reconnected',
    captureCount: 2,
    interruptedAt: '2026-09-14T20:02:00.000Z'
  },
  interimOutput: {
    sessionId: 'session_reconnected',
    filename: 'JShotz-interim.pdf',
    destination: 'downloads',
    downloadFilename: 'flow-captures/session_reconnected/JShotz-interim.pdf',
    captureCount: 2,
    captureSequence: 2,
    updatedAt: '2026-09-14T20:02:00.000Z'
  }
};

async function openPopup(
  page,
  state = reconnectedFolderState,
  activeTabId = null,
  existingSessionFolders = [],
  attachedFolderName = null,
  attachedFolderFiles = []
) {
  await page.addInitScript(({ state, activeTabId, existingSessionFolders, attachedFolderName, attachedFolderFiles }) => {
    let currentState = JSON.parse(JSON.stringify(state));
    const copyState = () => JSON.parse(JSON.stringify(currentState));
    window.__updatePopupState = (patch) => {
      currentState = { ...currentState, ...patch };
    };
    const sanitizeFolderName = (value) => String(value || 'untitled')
      .replace(/[\\/:*?"<>|#]+/g, '-')
      .replace(/\s+/g, '_')
      .replace(/-+/g, '-')
      .slice(0, 100);
    if (attachedFolderName) {
      const directoryHandle = {
        kind: 'directory',
        name: attachedFolderName,
        queryPermission: async () => 'granted',
        requestPermission: async () => 'granted',
        async *values() {
          for (const fileName of attachedFolderFiles) {
            yield {
              kind: 'file',
              name: fileName,
              async getFile() {
                return new File(['test file contents'], fileName, {
                  type: fileName.endsWith('.json') ? 'application/json' : 'image/png',
                  lastModified: 1710000000000
                });
              }
            };
          }
        }
      };
      Object.defineProperty(window, 'indexedDB', { configurable: true, value: {
        open() {
          const request = {};
          window.__folderCleared = false;
          request.result = {
            objectStoreNames: { contains: () => true },
            transaction() {
              const transaction = {
                objectStore() {
                  return {
                    get() {
                      const read = {};
                      queueMicrotask(() => {
                        read.result = window.__folderCleared
                          ? undefined
                          : { directoryHandle, name: attachedFolderName };
                        read.onsuccess?.();
                      });
                      return read;
                    },
                    delete() {
                      window.__folderCleared = true;
                      queueMicrotask(() => transaction.oncomplete?.());
                    }
                  };
                }
              };
              return transaction;
            },
            close() {}
          };
          queueMicrotask(() => request.onsuccess?.());
          return request;
        }
      } });
    }
    window.__popupMessages = [];
    window.chrome = {
      tabs: {
        query: async () => Number.isSafeInteger(activeTabId) ? [{ id: activeTabId }] : []
      },
      runtime: {
        id: 'jshotz-test-extension',
        getManifest: () => ({ version: '3.14.3' }),
        sendMessage: async (message) => {
          window.__popupMessages.push(message);
          if (message.type === 'CAPTURE_CLIPBOARD') {
            if (window.__clipboardCaptureError) return { error: window.__clipboardCaptureError };
            const sequence = currentState.sequence + 1;
            currentState = {
              ...currentState,
              sequence,
              captures: [...currentState.captures, {
                sequence,
                title: 'Relevant Screenshots from Clipboard',
                reason: 'clipboard',
                url: ''
              }]
            };
            return copyState();
          }
          if (message.type === 'EXPORT_SESSION_LOGS') {
            return {
              ok: true, sessionCount: 2, filename: 'Jshotz/diagnostics/JShotz-session-logs.json',
              warning: currentState.diagnosticLogError || null
            };
          }
          if (message.type === 'CHECK_SESSION_FOLDER') {
            const folderName = sanitizeFolderName(message.sessionFolderName);
            return {
              folderName,
              exists: existingSessionFolders.some(
                (name) => sanitizeFolderName(name).toLowerCase() === folderName.toLowerCase()
              )
            };
          }
          if (message.type === 'STOP') {
            const completeStop = () => {
              currentState = {
                ...currentState,
                recording: false,
                paused: false,
                mobileModeLocked: false,
                mobileCaptureError: null,
                settings: {
                  captureMode: 'tab', devToolsCaptureRequested: false, captureApi: false,
                  mobileApiTable: false, captureOnClick: true, captureOnScroll: true,
                  captureFieldEdits: true, fullPage: true, savePng: true, savePdf: true,
                  cleanDocument: false, cleanDocumentOptOut: false
                },
                ...(message.reveal ? { fileLocationOpened: true } : {}),
                savedOutputFilenames: (message.outputFormats || []).map(
                  (format) => `${message.outputFilename}.${format}`
                )
              };
              return copyState();
            };
            if (window.__deferStop) {
              return new Promise((resolve) => {
                window.__resolveStop = () => resolve(completeStop());
              });
            }
            return completeStop();
          }
          if (message.type === 'REOPEN_SCREEN_SHARE') {
            currentState = {
              ...currentState,
              streamActive: false,
              screenShareStatus: 'awaiting-share',
              screenShareId: null,
              lastError: 'Select the screen or window again. Screen evidence remains paused until a healthy share is confirmed.'
            };
            return copyState();
          }
          if (message.type === 'RESET_RECORDING') {
            currentState = {
              ...currentState,
              recording: false,
              paused: false,
              streamActive: false,
              screenShareStatus: 'not-required',
              screenShareId: null,
              completedEvidence: {
                sessionId: currentState.sessionId,
                captureCount: currentState.captures?.length || 0,
                outputFolderName: currentState.outputFolder?.name || null,
                completedAt: new Date().toISOString()
              },
              notice: 'Recording reset safely. Existing screenshots were kept; start a new recording or resume the capture folder.'
            };
            return copyState();
          }
          if (message.type === 'START') {
            currentState = {
              ...currentState,
              recording: true,
              paused: false,
              lifecycleBusy: null,
              lastError: null,
              settings: { ...currentState.settings, ...message.settings },
              sessionId: 'session_fresh',
              sessionFolderName: message.sessionFolderName,
              sequence: 1,
              captures: [{ sequence: 1, title: 'Fresh page', url: 'https://example.test/fresh' }],
              outputFolder: null,
              pendingResumeFolder: null,
              completedEvidence: null
            };
            return copyState();
          }
          if (message.type === 'RESUME_FROM_FOLDER') {
            const folderName = attachedFolderName || currentState.pendingResumeFolder?.name;
            currentState = {
              ...currentState,
              recording: true,
              paused: false,
              outputFolder: folderName ? { name: folderName } : null,
              pendingResumeFolder: null,
              completedEvidence: null
            };
            return copyState();
          }
          if (message.type === 'SET_PAUSED') {
            currentState = { ...currentState, paused: Boolean(message.paused) };
            return copyState();
          }
          if (message.type === 'SET_SETTINGS') {
            currentState = {
              ...currentState,
              settings: { ...currentState.settings, ...message.settings }
            };
            return copyState();
          }
          if (message.type === 'CAPTURE_WHOLE_PAGE') {
            currentState = {
              ...currentState,
              fullPageProgress: {
                active: true,
                label: 'Preparing full-page screenshot',
                percent: 0
              }
            };
            return copyState();
          }
          if (message.type === 'DELETE_CAPTURES') {
            const gone = new Set(message.sequences);
            currentState = {
              ...currentState,
              captures: currentState.captures.filter((capture) => !gone.has(capture.sequence)),
              lastError: null
            };
            return { ...copyState(), deletedCount: gone.size };
          }
          if (message.type === 'DETACH_CAPTURE_FOLDER') {
            currentState = { ...currentState, pendingResumeFolder: null, lastError: null };
            return copyState();
          }
          if (message.type === 'GENERATE_EVIDENCE' || message.type === 'SAVE_FLOW') {
            currentState = {
              ...currentState,
              savedOutputFilenames: message.outputFormats.map(
                (format) => `${message.outputFilename}.${format}`
              )
            };
            return copyState();
          }
          return copyState();
        }
      }
    };
  }, { state, activeTabId, existingSessionFolders, attachedFolderName, attachedFolderFiles });
  await page.route(`${popupOrigin}/**`, fulfillPopupAsset);
  await page.goto(popupUrl);
  const recordingElsewhere = Boolean(
    state.recording &&
      Number.isSafeInteger(activeTabId) &&
      Array.isArray(state.trackedTabIds) &&
      !state.trackedTabIds.includes(activeTabId)
  );
  const toggleLabel = recordingElsewhere
    ? 'Recording on another tab'
    : state.recording
      ? 'Stop recording'
      : 'Start new recording';
  await expect(page.getByRole('button', { name: toggleLabel })).toBeVisible();
}

test('shows the current extension version in the popup header', async ({ page }) => {
  await openPopup(page);
  await expect(page.getByLabel('JShotz version')).toHaveText('v3.14.3');
});

test('does not expose recording controls on an unrelated tab', async ({ page }) => {
  await openPopup(page, { ...reconnectedFolderState, trackedTabIds: [7] }, 99);

  await expect(page.locator('#status')).toHaveText('This tab is not being recorded.');
  await expect(page.getByRole('button', { name: 'Recording on another tab' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Stop recording' })).toHaveCount(0);
  await expect(page.locator('#pauseResume')).toBeHidden();
  await expect(page.locator('#captureNow')).toBeDisabled();
});

test('keeps recording controls available on tracked flow tabs', async ({ page }) => {
  await openPopup(
    page,
    {
      ...reconnectedFolderState,
      trackedTabIds: [7, 8],
      streamActive: true,
      screenShareStatus: 'healthy',
      screenShareId: 'screen-popup-test',
      devToolsOpen: false,
      screenCaptureAvailable: true,
      settings: { ...reconnectedFolderState.settings, captureMode: 'screen' }
    },
    8
  );

  await expect(page.getByRole('button', { name: 'Stop recording' })).toBeEnabled();
  await expect(page.locator('#pauseResume')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Instant screenshot (Alt+Shift+K)' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Capture whole page (Alt+Shift+J)' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Capture shared screen (Alt+Shift+D)' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Save checkpoint (Ctrl+Shift+S)' })).toBeEnabled();
  await expect(page.locator('#shortcutSummary')).toContainText('Alt+Shift+K Instant screenshot');
  await expect(page.locator('#shortcutSummary')).toContainText('Ctrl+S Save and stop');

  await expect(page.locator('#reshareScreen')).toBeVisible();
  await page.getByRole('button', { name: 'Reshare screen' }).click();
  const reshare = await page.evaluate(() =>
    window.__popupMessages.find((message) => message.type === 'REOPEN_SCREEN_SHARE'));
  expect(reshare?.source).toBe('popup-reshare');
});

test('shows the "Capture this window + DevTools" window as requested, not as verified', async ({ page }) => {
  await openPopup(
    page,
    {
      ...reconnectedFolderState,
      trackedTabIds: [7],
      streamActive: true,
      screenShareStatus: 'healthy',
      screenShareId: 'screen-target-test',
      screenDiagnostics: { displaySurface: 'monitor' },
      screenShareTarget: { tabId: 7, windowId: 1, title: 'Sign in', devToolsOpen: true },
      settings: { ...reconnectedFolderState.settings, captureMode: 'screen' }
    },
    7
  );
  const status = page.locator('#captureModeStatus');
  await expect(status).toContainText('Requested share: the Chrome window "Sign in" with DevTools.');
  await expect(status).toContainText('The entire screen is shared.');
  await expect(status).not.toContainText('Shared from');
});

test('hides Reshare screen outside Screen mode', async ({ page }) => {
  await openPopup(page, { ...reconnectedFolderState, trackedTabIds: [7] }, 7);
  await expect(page.getByRole('button', { name: 'Stop recording' })).toBeEnabled();
  await expect(page.locator('#reshareScreen')).toBeHidden();
});

test('puts Clipboard first and shows Reshare directly whenever DevTools is open', async ({ page }) => {
  await openPopup(page, { ...reconnectedFolderState, trackedTabIds: [7], devToolsOpen: true }, 7);
  const firstButton = await page.locator('#mainActions > button').first().getAttribute('id');
  expect(firstButton).toBe('captureClipboard');
  await expect(page.locator('#reshareScreen')).toBeVisible();
  await page.getByRole('button', { name: 'Reshare screen' }).click();
  const switched = await page.evaluate(() =>
    window.__popupMessages.find((message) => message.type === 'SET_SETTINGS' && message.settings?.captureMode));
  expect(switched?.settings?.captureMode).toBe('screen');
});

test('offers explicit screen recovery and safely resets without deleting screenshots', async ({ page }) => {
  await openPopup(
    page,
    {
      ...reconnectedFolderState,
      trackedTabIds: [7],
      devToolsOpen: true,
      streamActive: false,
      screenShareStatus: 'recovery-required',
      screenDiagnostics: { reason: 'unhealthy-sample-limit' },
      settings: { ...reconnectedFolderState.settings, captureMode: 'screen' }
    },
    7
  );

  await expect(page.locator('#screenRecovery')).toBeVisible();
  await expect(page.locator('#screenRecovery')).toContainText('Last check: unhealthy sample limit.');
  await expect(page.getByRole('button', { name: 'Instant screenshot (Alt+Shift+K)' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Capture whole page (Alt+Shift+J)' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Capture shared screen (Alt+Shift+D)' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Save checkpoint (Ctrl+Shift+S)' })).toBeEnabled();

  await page.getByRole('button', { name: 'Reopen screen sharing' }).click();
  await expect(page.locator('#screenRecoveryMessage')).toContainText('sharing helper is open');
  await expect(page.getByRole('button', { name: 'Reopen screen sharing' })).toBeDisabled();

  await page.getByRole('button', { name: 'Reset recording safely' }).click();
  await expect(page.locator('#screenRecovery')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Start new recording' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Generate evidences' })).toBeVisible();
  const messages = await page.evaluate(() => window.__popupMessages.map((message) => message.type));
  expect(messages).toContain('REOPEN_SCREEN_SHARE');
  expect(messages).toContain('RESET_RECORDING');
});

test('captures instantly from the popup without requiring DevTools', async ({ page }) => {
  await openPopup(page, { ...reconnectedFolderState, trackedTabIds: [7] }, 7);

  await page.getByRole('button', { name: 'Instant screenshot (Alt+Shift+K)' }).click();

  const messages = await page.evaluate(() => window.__popupMessages);
  await expect.poll(() => messages.some((message) => message.type === 'CAPTURE_PANEL')).toBe(true);
});

test('disables shared-screen capture until screen sharing is available', async ({ page }) => {
  await openPopup(page, { ...reconnectedFolderState, trackedTabIds: [7] }, 7);

  await expect(page.getByRole('button', { name: 'Capture shared screen (Alt+Shift+D)' })).toBeDisabled();
  await expect(page.locator('#captureMode option[value="screen"]')).toHaveJSProperty('disabled', true);
});

test('enables shared-screen capture when screen sharing is live even with DevTools closed', async ({ page }) => {
  await openPopup(page, {
    ...reconnectedFolderState,
    trackedTabIds: [7],
    devToolsOpen: false,
    streamActive: true,
    screenCaptureAvailable: true
  }, 7);

  await expect(page.locator('#captureMode option[value="screen"]')).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Capture shared screen (Alt+Shift+D)' })).toBeEnabled();
});

test('shows separate final save actions and removes obsolete popup actions', async ({ page }) => {
  await openPopup(page);

  await page.getByRole('button', { name: 'Stop recording' }).click();
  await page.getByRole('button', { name: 'Yes, keep' }).click();

  await expect(page.locator('#mainActions')).toBeHidden();
  await expect(page.locator('#outputPromptTitle')).toHaveText('Save and stop recording');
  await expect(page.getByRole('button', { name: 'Save and stop (Ctrl+S)' })).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Save, stop, and open file location (Ctrl+Alt+S)' })
  ).toBeVisible();
  await expect(page.getByRole('button', { name: /Start new recording/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Export document so far/ })).toHaveCount(0);
});

for (const action of ['checkpoint', 'final', 'evidence']) {
  test(`keeps the evidence folder grey and read-only with a separate editable ${action} file name`, async ({ page }) => {
    const suggestedOutputFilename = 'Recovered_captures_2026-11-20_15-30-00-000';
    await openPopup(page, {
      ...(action === 'evidence' ? completedEvidenceState : reconnectedFolderState),
      outputFolder: null,
      sessionFolderName: 'Recovered_captures',
      completedEvidence: action === 'evidence'
        ? { ...completedEvidenceState.completedEvidence, downloadDirectory: 'Jshotz/Recovered_captures' }
        : null,
      suggestedOutputFilename
    });
    if (action === 'evidence') {
      await page.getByRole('button', { name: 'Generate evidences' }).click();
    } else {
      await page.keyboard.press(action === 'checkpoint' ? 'Control+Shift+S' : 'Control+S');
    }
    const folder = page.getByRole('textbox', { name: 'Evidence folder', exact: true });
    const filename = page.getByRole('textbox', { name: 'File name', exact: true });
    await expect(folder).toHaveValue('Recovered_captures');
    await expect(folder).not.toBeEditable();
    await expect(folder).toHaveCSS('background-color', 'rgb(236, 239, 241)');
    await expect(filename).toBeEditable();
    await expect(filename).toHaveValue(suggestedOutputFilename);
    await filename.fill('review-package');
    await expect(folder).toHaveValue('Recovered_captures');
    await page.getByLabel('Word (.docx)').check();
    await page.locator('#saveWithName').click();
    const type = { checkpoint: 'SAVE_FLOW', final: 'STOP', evidence: 'GENERATE_EVIDENCE' }[action];
    await expect.poll(() => page.evaluate((type) =>
      window.__popupMessages.find((message) => message.type === type)?.outputFilename, type)
    ).toBe('review-package');
    const message = await page.evaluate((type) =>
      window.__popupMessages.find((message) => message.type === type), type);
    expect(message.outputFormats).toEqual(['pdf', 'docx']);
    await expect(page.locator('#toast')).toContainText('review-package.pdf');
    await expect(page.locator('#toast')).toContainText('review-package.docx');
  });
}

for (const mode of ['checkpoint', 'final']) {
  test(`shortcut ${mode} window separates the read-only folder and editable shared document name`, async ({ page }) => {
    await openPopup(page, {
      ...reconnectedFolderState, outputFolder: null, sessionFolderName: 'Working_flow',
      suggestedOutputFilename: 'Working_flow_2026-11-20_15-30-00-000'
    });
    await page.goto(`${popupOrigin}/output-dialog.html?mode=${mode}`);
    const folder = page.getByRole('textbox', { name: 'Evidence folder', exact: true });
    await expect(folder).toHaveValue('Working_flow');
    await expect(folder).not.toBeEditable();
    await expect(folder).toHaveCSS('background-color', 'rgb(236, 239, 241)');
    const filename = page.getByRole('textbox', { name: 'File name', exact: true });
    await expect(filename).toHaveValue('Working_flow_2026-11-20_15-30-00-000');
    await filename.fill('review-package');
    await page.getByLabel('Word (.docx)').check();
    await page.locator('#saveOutput').click();
    await expect(page.locator('#dialogToast')).toContainText('review-package.pdf');
    await expect(page.locator('#dialogToast')).toContainText('review-package.docx');
    const message = await page.evaluate((type) =>
      window.__popupMessages.find((message) => message.type === type), mode === 'final' ? 'STOP' : 'SAVE_FLOW');
    expect(message.outputFilename).toBe('review-package');
    expect(message.outputFormats).toEqual(['pdf', 'docx']);
    await expect(folder).toHaveValue('Working_flow');
  });
}

test('requires a file name before saving evidence', async ({ page }) => {
  await openPopup(page);
  await page.keyboard.press('Control+S');
  await page.getByRole('textbox', { name: 'File name', exact: true }).fill(' ');
  await page.locator('#saveWithName').click();
  await expect(page.locator('#toast')).toHaveText('Enter a file name for the evidence documents.');
  expect(await page.evaluate(() => window.__popupMessages.some((message) => message.type === 'STOP'))).toBe(false);
  await expect(page.locator('#filenamePrompt')).toBeVisible();
});

test('Ctrl+Shift+S opens only the checkpoint filename panel', async ({ page }) => {
  await openPopup(page);

  await page.keyboard.press('Control+Shift+S');

  await expect(page.locator('#mainActions')).toBeHidden();
  await expect(page.locator('#outputPromptTitle')).toHaveText('Save checkpoint (Ctrl+Shift+S)');
  await expect(page.getByRole('button', { name: 'Save checkpoint (Ctrl+Shift+S)' })).toBeVisible();
  await expect(page.locator('#saveWithNameAndOpen')).toBeHidden();
});

test('Ctrl+S saves and stops with a toast without opening the file location', async ({ page }) => {
  await openPopup(page, { ...reconnectedFolderState, outputFolder: null });

  await page.keyboard.press('Control+S');
  await expect(page.locator('#mainActions')).toBeHidden();
  await expect(page.locator('#outputPromptTitle')).toHaveText('Save and stop (Ctrl+S)');
  await expect(page.getByRole('button', { name: 'Save and stop (Ctrl+S)' })).toBeVisible();
  await expect(page.locator('#saveWithNameAndOpen')).toBeHidden();
  await page.keyboard.press('Control+S');

  await expect(page.locator('#toast')).toHaveText('Saved as session_reconnected.pdf');
  const stopMessage = await page.evaluate(() =>
    window.__popupMessages.find((message) => message.type === 'STOP')
  );
  expect(stopMessage.reveal).toBe(false);
});

test('keeps the document creation wait message visible while pending captures drain', async ({ page }) => {
  await openPopup(page, { ...reconnectedFolderState, outputFolder: null });
  await page.evaluate(() => {
    const sendMessage = window.chrome.runtime.sendMessage;
    window.chrome.runtime.sendMessage = async (message) => {
      if (message.type === 'STOP') {
        await new Promise((resolve) => {
          window.__releaseStop = resolve;
        });
      }
      return sendMessage(message);
    };
  });

  await page.keyboard.press('Control+S');
  await page.keyboard.press('Control+S');
  await expect(page.locator('#status')).toHaveText('The document is being created. Please wait...');
  await page.waitForTimeout(1200);
  await expect(page.locator('#status')).toHaveText('The document is being created. Please wait...');

  await page.evaluate(() => window.__releaseStop());
  await expect(page.locator('#toast')).toHaveText('Saved as session_reconnected.pdf');
});

test('Ctrl+Alt+S saves, stops, and requests the file location', async ({ page }) => {
  await openPopup(page, { ...reconnectedFolderState, outputFolder: null });

  await page.keyboard.press('Control+Alt+S');
  await expect(page.locator('#mainActions')).toBeHidden();
  await expect(page.locator('#outputPromptTitle')).toHaveText(
    'Save, stop, and open file location (Ctrl+Alt+S)'
  );
  await expect(
    page.getByRole('button', { name: 'Save, stop, and open file location (Ctrl+Alt+S)' })
  ).toBeVisible();
  await expect(page.locator('#saveWithNameAndOpen')).toBeHidden();
  await page.keyboard.press('Control+Alt+S');

  await expect(page.locator('#status')).toHaveText(
    'Saved as session_reconnected.pdf and opened the file location.'
  );
  await expect(page.locator('#toast')).toBeHidden();
  const stopMessage = await page.evaluate(() =>
    window.__popupMessages.find((message) => message.type === 'STOP')
  );
  expect(stopMessage.reveal).toBe(true);
});

test('reports that save and open location opened the attached folder viewer', async ({ page }) => {
  await openPopup(
    page,
    { ...reconnectedFolderState, outputFolder: { name: 'Working captures' } },
    null,
    [],
    'Working captures'
  );

  await page.keyboard.press('Control+Alt+S');
  await page.keyboard.press('Control+Alt+S');

  await expect(page.locator('#toast')).toHaveText(
    'Saved as Working captures.pdf and opened the attached folder in JShotz.'
  );
  const stopMessage = await page.evaluate(() =>
    window.__popupMessages.find((message) => message.type === 'STOP')
  );
  expect(stopMessage.reveal).toBe(true);
});

test('folder viewer lists files from the attached capture folder', async ({ page }) => {
  await openPopup(
    page,
    { ...reconnectedFolderState, outputFolder: { name: 'Working captures' } },
    null,
    [],
    'Working captures',
    ['step-01.png', 'flow-manifest.json']
  );
  await page.goto(`${popupOrigin}/folder-viewer.html`);

  await expect(page.getByRole('heading', { name: 'Working captures' })).toBeVisible();
  await expect(page.getByRole('listitem')).toHaveCount(2);
  await expect(page.getByRole('link', { name: 'Open step-01.png' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Download flow-manifest.json' })).toBeVisible();
});

test('generates selected evidence documents after a recording stops', async ({ page }) => {
  await openPopup(page, completedEvidenceState);

  await expect(page.getByRole('button', { name: 'Generate evidences' })).toBeVisible();
  await page.getByRole('button', { name: 'Generate evidences' }).click();

  await expect(page.locator('#outputPromptTitle')).toHaveText('Generate evidences');
  await expect(page.getByRole('textbox', { name: 'Evidence folder' })).toHaveValue('session_reconnected');
  await page.getByLabel('Word (.docx)').check();
  await page.getByRole('button', { name: 'Generate evidences' }).click();

  await expect(page.locator('#toast')).toHaveText(
    'Saved as session_reconnected.pdf and session_reconnected.docx'
  );
  const evidenceMessage = await page.evaluate(() =>
    window.__popupMessages.find((message) => message.type === 'GENERATE_EVIDENCE')
  );
  expect(evidenceMessage.outputFormats).toEqual(['pdf', 'docx']);
  expect(evidenceMessage.excludedSequences).toEqual([]);
});

test('deletes checked screenshots; Delete sits left of Select all and needs a checked screenshot', async ({ page }) => {
  await openPopup(page, interruptedEvidenceState);
  const deleteButton = page.getByRole('button', { name: 'Delete', exact: true });
  const selectAll = page.getByLabel('Select all');

  const deleteBox = await deleteButton.boundingBox();
  const selectAllBox = await selectAll.boundingBox();
  expect(deleteBox.x + deleteBox.width).toBeLessThanOrEqual(selectAllBox.x);

  await expect(deleteButton).toBeEnabled();
  await selectAll.uncheck();
  await expect(deleteButton).toBeDisabled();
  await page.getByLabel('Include screenshot 2 in output').check();
  await expect(deleteButton).toBeEnabled();

  await deleteButton.click();
  await expect(page.locator('#deleteCapturesMessage')).toContainText('Delete 1 selected screenshot?');
  await page.getByRole('button', { name: 'No, keep them' }).click();
  await expect(page.locator('#deleteCapturesConfirm')).toBeHidden();
  expect(await page.evaluate(() =>
    window.__popupMessages.filter((message) => message.type === 'DELETE_CAPTURES').length
  )).toBe(0);

  await deleteButton.click();
  await page.getByRole('button', { name: 'Yes, delete' }).click();
  await expect(page.locator('#toast')).toHaveText('Deleted 1 screenshot.');
  const deleteMessage = await page.evaluate(() =>
    window.__popupMessages.find((message) => message.type === 'DELETE_CAPTURES')
  );
  expect(deleteMessage).toMatchObject({ sessionId: 'session_reconnected', sequences: [2] });
  await expect(page.getByLabel('Include screenshot 2 in output')).toHaveCount(0);
  await expect(page.getByLabel('Include screenshot 1 in output')).toHaveCount(1);
  // What is left is selected again, so Save is not blocked by an empty selection.
  await expect(page.getByLabel('Include screenshot 1 in output')).toBeChecked();
  await expect(page.locator('#captureSelectionSummary')).toHaveText('1 of 1 selected for output.');
  await expect(selectAll).toBeChecked();
});

test('names the attached folder, lets you pick a different one, and detaches it', async ({ page }) => {
  await openPopup(page, {
    ...completedEvidenceState,
    outputFolder: null,
    completedEvidence: null,
    pendingResumeFolder: { name: 'Old flow folder' }
  }, null, [], 'Old flow folder');

  await expect(page.locator('#captureFolderName')).toHaveText('Old flow folder');
  await expect(page.locator('#captureFolderHint')).toContainText('Continue recording resumes this folder');
  const choose = page.getByRole('button', { name: 'Choose a different folder' });
  await expect(choose).toBeEnabled();

  // Picking another folder opens the picker even though one is remembered.
  await page.evaluate(() => {
    window.__folderPickerOpened = false;
    window.showDirectoryPicker = async () => {
      window.__folderPickerOpened = true;
      throw new DOMException('Folder selection cancelled.', 'AbortError');
    };
  });
  await choose.click();
  await expect.poll(() => page.evaluate(() => window.__folderPickerOpened)).toBe(true);
  await expect(page.locator('#captureFolderName')).toHaveText('Old flow folder');

  await page.getByRole('button', { name: 'Detach folder' }).click();
  await expect(page.locator('#toast')).toContainText('Capture folder detached');
  await expect(page.locator('#captureFolderName')).toHaveText('None');
  await expect(page.getByRole('button', { name: 'Detach folder' })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Resume capture from folder' })).toBeVisible();
  expect(await page.evaluate(() => window.__folderCleared)).toBe(true);
  expect(await page.evaluate(() =>
    window.__popupMessages.filter((message) => message.type === 'DETACH_CAPTURE_FOLDER').length
  )).toBe(1);
});

test('starting a fresh Downloads recording forgets a remembered folder from an earlier flow', async ({ page }) => {
  await openPopup(page, {
    ...completedEvidenceState,
    outputFolder: null,
    completedEvidence: null,
    pendingResumeFolder: null
  }, null, [], 'Old flow folder');
  await expect(page.locator('#captureFolderName')).toHaveText('Old flow folder');

  await page.getByRole('button', { name: 'Start new recording' }).click();
  await page.locator('#sessionFolderName').fill('Regadmin Deactivation');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Stop recording' })).toBeVisible();

  expect(await page.evaluate(() => window.__folderCleared)).toBe(true);
  await expect(page.locator('#captureFolderName')).toHaveText('Downloads/Jshotz/Regadmin_Deactivation');
  await expect(page.locator('#captureFolderName')).toHaveAttribute('title', 'Downloads/Jshotz/Regadmin_Deactivation');
  await expect(page.locator('#captureFolderHint')).toContainText('retained for crash recovery');

  await page.getByRole('button', { name: 'Pause recording', exact: true }).click();
  await expect(page.locator('#captureFolderName')).toHaveText('Downloads/Jshotz/Regadmin_Deactivation');
});

test('clears Starting after screen-selection cancellation and enables a new recording', async ({ page }) => {
  await openPopup(page, {
    ...reconnectedFolderState,
    recording: false,
    captures: [],
    outputFolder: null,
    lifecycleBusy: 'starting',
    devToolsOpen: true,
    settings: { ...reconnectedFolderState.settings, captureMode: 'screen' }
  });
  await expect(page.locator('#status')).toContainText('Starting a new recording');
  await expect(page.getByRole('button', { name: 'Start new recording' })).toBeDisabled();

  await page.evaluate(() => window.__updatePopupState({
    lifecycleBusy: null, screenWindowId: null,
    lastError: 'The sharing window was closed before sharing started.'
  }));
  await expect(page.locator('#status')).toHaveText('The sharing window was closed before sharing started.');
  await expect(page.locator('#captureMode')).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Start new recording' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Stop recording' })).toBeHidden();

  await page.locator('#captureMode').selectOption('api');
  await page.getByRole('button', { name: 'Start new recording' }).click();
  await page.locator('#sessionFolderStart').click();
  await expect(page.locator('#status')).toContainText('Recording');
  await expect(page.locator('#status')).not.toContainText('closed before');
  await expect(page.locator('#captureModeStatus')).toContainText('Active source: API + Screenshot');
  await expect(page.getByRole('button', { name: 'Stop recording' })).toBeVisible();
  await page.getByRole('button', { name: 'Stop recording' }).click();
  await page.getByRole('button', { name: 'Cancel – continue recording' }).click();
});

test('refreshes the Downloads destination when a recording is reopened or its session changes', async ({ page }) => {
  await openPopup(page, {
    ...reconnectedFolderState,
    outputFolder: null,
    sessionFolderName: 'Regadmin_Deactivation'
  }, null, [], 'Stale folder');

  await expect(page.locator('#captureFolderName')).toHaveText('Downloads/Jshotz/Regadmin_Deactivation');
  await page.evaluate(() => window.__updatePopupState({
    sessionId: 'session_next', sessionFolderName: 'Next_custom_flow'
  }));
  await expect(page.locator('#captureFolderName')).toHaveText('Downloads/Jshotz/Next_custom_flow');

  await page.evaluate(() => window.__updatePopupState({ sessionFolderName: null }));
  await expect(page.locator('#captureFolderName')).toHaveText('Downloads/Jshotz/session_next');
});

test('adds a clipboard screenshot without stopping the flow and prevents repeat clicks while reading', async ({ page }) => {
  await openPopup(page);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      read: () => new Promise((resolve) => {
        window.__resolveClipboard = () => resolve([{
          types: ['image/png'],
          getType: async () => new Blob(['clipboard screenshot'], { type: 'image/png' })
        }]);
      })
    } });
  });
  const button = page.getByRole('button', { name: 'Clipboard screenshot', exact: true });
  await button.click();
  await expect(button).toBeDisabled();
  await page.waitForTimeout(1100);
  await expect(button).toBeDisabled();
  await page.evaluate(() => window.__resolveClipboard());
  await expect(page.locator('#captureList')).toContainText('Relevant Screenshots from Clipboard');
  await expect(page.locator('#toast')).toContainText('Clipboard screenshot added');
  await expect(button).toBeEnabled();
  await expect(page.locator('#toggle')).toHaveText('Stop recording');
  const messages = await page.evaluate(() => window.__popupMessages);
  const captures = messages.filter((message) => message.type === 'CAPTURE_CLIPBOARD');
  expect(captures).toHaveLength(1);
  expect(captures[0].sessionId).toBe(reconnectedFolderState.sessionId);
  expect(captures[0].dataUrl).toBe(`data:image/png;base64,${Buffer.from('clipboard screenshot').toString('base64')}`);
  expect(messages.some((message) => message.type === 'STOP')).toBe(false);
  const diagnostics = messages.filter((message) => message.type === 'RECORDER_ACTIVITY');
  expect(diagnostics.map(({ activity }) => activity)).toEqual([
    'clipboard-read-start', 'clipboard-image-found', 'clipboard-image-ready'
  ]);
  expect(diagnostics[1].mime).toBe('image/png');
  expect(diagnostics[1].bytes).toBe(Buffer.byteLength('clipboard screenshot'));
  expect(JSON.stringify(diagnostics)).not.toContain(captures[0].dataUrl);
  expect(diagnostics.every((message) => !Object.hasOwn(message, 'dataUrl'))).toBe(true);
});

for (const failure of ['empty', 'denied', 'save']) {
  test(`reports ${failure} clipboard screenshot failures without ending the recording`, async ({ page }) => {
    await openPopup(page);
    await page.evaluate((failure) => {
      window.__clipboardCaptureError = failure === 'save' ? 'Image could not be decoded.' : null;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        read: async () => {
          if (failure === 'denied') throw new DOMException('Denied', 'NotAllowedError');
          return failure === 'empty'
            ? [{ types: ['text/plain'] }]
            : [{
              types: ['image/png'],
              getType: async () => new Blob(['clipboard screenshot'], { type: 'image/png' })
            }];
        }
      } });
    }, failure);
    const button = page.getByRole('button', { name: 'Clipboard screenshot', exact: true });
    await button.click();
    await expect(page.locator('#toast')).toContainText({
      empty: 'No screenshot found in the clipboard',
      denied: 'Clipboard access was denied',
      save: 'Image could not be decoded'
    }[failure]);
    await expect(button).toBeEnabled();
    await expect(page.locator('#toggle')).toHaveText('Stop recording');
    await expect(page.locator('#captureList')).not.toContainText('Relevant Screenshots from Clipboard');
    const diagnostics = await page.evaluate(() =>
      window.__popupMessages.filter((message) => message.type === 'RECORDER_ACTIVITY'));
    expect(diagnostics.at(-1).activity).toBe(failure === 'save' ? 'clipboard-import-failed' : 'clipboard-read-failed');
    expect(diagnostics.at(-1).error).toBeTruthy();
    expect(diagnostics.every((message) => !Object.hasOwn(message, 'dataUrl'))).toBe(true);
  });
}

test('disables clipboard screenshots while idle but keeps them available while paused', async ({ page }) => {
  await openPopup(page, completedEvidenceState);
  const button = page.getByRole('button', { name: 'Clipboard screenshot', exact: true });
  await expect(button).toBeDisabled();
  await page.evaluate(() => window.__updatePopupState({ recording: true, paused: true }));
  await expect(page.locator('#pauseResume')).toHaveText('Continue recording');
  await expect(button).toBeEnabled();
  await expect(page.locator('#captureNow')).toBeDisabled();
  await page.evaluate(() => window.__updatePopupState({ paused: false }));
  await expect(button).toBeEnabled();
});

test('wraps the full capture folder path without clipping long folder names', async ({ page }) => {
  const folderName = 'Regadmin_Deactivation_'.repeat(5).slice(0, 100);
  await openPopup(page, {
    ...reconnectedFolderState, outputFolder: null, sessionFolderName: folderName
  });
  const name = page.locator('#captureFolderName');
  await expect(name).toHaveText(`Downloads/Jshotz/${folderName}`);
  const layout = await name.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const parent = element.parentElement;
    const label = parent.querySelector('.capture-folder-label');
    const labelRange = document.createRange();
    labelRange.selectNodeContents(label);
    return {
      lines: range.getClientRects().length,
      labelLines: labelRange.getClientRects().length,
      width: element.clientWidth,
      fullWidth: element.scrollWidth,
      height: element.clientHeight,
      fullHeight: element.scrollHeight,
      right: element.getBoundingClientRect().right,
      containerRight: parent.getBoundingClientRect().right
    };
  });
  expect(layout.lines).toBeGreaterThan(1);
  expect(layout.labelLines).toBe(1);
  expect(layout.fullWidth).toBeLessThanOrEqual(layout.width + 1);
  expect(layout.fullHeight).toBeLessThanOrEqual(layout.height + 1);
  expect(layout.right).toBeLessThanOrEqual(layout.containerRight + 1);
});

test('keeps the saved Downloads destination visible after recording stops', async ({ page }) => {
  await openPopup(page, {
    ...reconnectedFolderState,
    outputFolder: null,
    sessionFolderName: 'Regadmin_Deactivation'
  });
  await expect(page.locator('#captureFolderName')).toHaveText('Downloads/Jshotz/Regadmin_Deactivation');

  await page.evaluate(() => window.__updatePopupState({
    recording: false,
    completedEvidence: {
      sessionId: 'session_reconnected',
      captureCount: 1,
      outputFolderName: null,
      downloadDirectory: 'Jshotz/Regadmin_Deactivation'
    }
  }));
  await expect(page.locator('#captureFolderName')).toHaveText('Downloads/Jshotz/Regadmin_Deactivation');
  await expect(page.locator('#captureFolderHint')).toContainText('Generate evidences writes here');

  await page.evaluate(() => window.__updatePopupState({ sessionId: 'session_unrelated' }));
  await expect(page.locator('#captureFolderName')).toHaveText('None');
});

test('names the temporary Downloads destination when the selected capture folder needs reconnecting', async ({ page }) => {
  await openPopup(page, {
    ...reconnectedFolderState,
    sessionFolderName: 'Regadmin_Deactivation',
    folderAccessNeeded: true
  });
  await expect(page.locator('#captureFolderName')).toHaveText('Recovered captures');
  await expect(page.locator('#captureFolderHint')).toContainText('Downloads/Jshotz/Regadmin_Deactivation');
  await expect(page.getByRole('button', { name: 'Reconnect capture folder' })).toBeEnabled();
});

test('keeps the folder a finished recording still needs and says which folder to choose', async ({ page }) => {
  await openPopup(page, {
    ...completedEvidenceState,
    outputFolder: null,
    pendingResumeFolder: null,
    completedEvidence: { ...completedEvidenceState.completedEvidence, outputFolderName: 'Finished folder' }
  }, null, [], 'Some other folder');

  await expect(page.locator('#captureFolderName')).toHaveText('Some other folder');
  await expect(page.locator('#captureFolderHint')).toContainText('The finished recording used "Finished folder"');
  await expect(page.getByRole('button', { name: 'Detach folder' })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Choose a different folder' })).toBeEnabled();
});

test('shows the folder being recorded to and disables choosing another one mid-recording', async ({ page }) => {
  await openPopup(page, reconnectedFolderState);

  await expect(page.locator('#captureFolderName')).toHaveText('Recovered captures');
  await expect(page.locator('#captureFolderHint')).toContainText('New screenshots are being saved in this folder');
  await expect(page.getByRole('button', { name: 'Detach folder' })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Resume capture from folder' })).toBeDisabled();
});

test('shows the running API source and follows confirmed automatic mode changes', async ({ page }) => {
  await openPopup(page, {
    ...reconnectedFolderState, devToolsOpen: true,
    settings: { ...reconnectedFolderState.settings, captureMode: 'api', captureApi: true }
  });
  const mode = page.locator('#captureMode');
  await expect(mode).toHaveValue('api');
  await expect(page.locator('#captureModeStatus')).toHaveText(
    'Active source: API + Screenshot (browser tab + API calls; not the DevTools screen).');
  await expect(page.locator('#status')).not.toHaveClass(/error/);
  await mode.selectOption('api');
  await page.locator('#status').click();
  await page.evaluate((settings) => window.__updatePopupState({
    streamActive: true, screenShareStatus: 'healthy',
    settings: { ...settings, captureMode: 'screen', captureApi: false, devToolsCaptureRequested: true }
  }), reconnectedFolderState.settings);
  await expect(mode).toHaveValue('screen');
  await expect(page.locator('#captureModeStatus')).toHaveText('Active source: Screen / window (DevTools + taskbar).');
  await page.evaluate((settings) => window.__updatePopupState({
    devToolsOpen: false,
    settings: { ...settings, captureMode: 'tab', captureApi: false, devToolsCaptureRequested: false }
  }), reconnectedFolderState.settings);
  await expect(mode).toHaveValue('tab');
  await expect(page.locator('#captureModeStatus')).toHaveText('Active source: Tab viewport only.');
});

test('does not report a pending screen selection as an active capture source', async ({ page }) => {
  await openPopup(page, {
    ...reconnectedFolderState, devToolsOpen: true, streamActive: false,
    screenShareStatus: 'awaiting-share',
    lastError: 'Select the screen or window again. Screen evidence remains paused until a healthy share is confirmed.',
    settings: { ...reconnectedFolderState.settings, captureMode: 'screen', devToolsCaptureRequested: true }
  });
  await expect(page.locator('#captureMode')).toHaveValue('screen');
  await expect(page.locator('#captureModeStatus')).toHaveText(
    'Selected source: Screen / window; screen evidence is paused until a healthy share is confirmed.');
  await expect(page.locator('#status')).toContainText('Screen evidence remains paused');
  await expect(page.locator('#captureInstant')).toBeDisabled();
  await page.evaluate(() => window.__updatePopupState({ screenShareStatus: 'healthy' }));
  await expect(page.locator('#captureModeStatus')).toHaveText(
    'Selected source: Screen / window; screen evidence is paused until a healthy share is confirmed.');
  await expect(page.locator('#captureInstant')).toBeDisabled();
});

test('page warnings keep their website source while uncaught failures remain diagnostic events', async ({ page }) => {
  const consoleMessages = [];
  const failures = [];
  page.on('console', (message) => consoleMessages.push({ text: message.text(), url: message.location().url }));
  page.on('pageerror', (error) => failures.push(error.message));
  await page.route(`${popupOrigin}/page-hook.js`, fulfillPopupAsset);
  await page.route(`${popupOrigin}/diagnostic-page.html`, (route) => route.fulfill({
    contentType: 'text/html',
    body: '<html data-jshotz-diagnostics="1"><button id="warn">Warn</button><button id="fail">Fail</button>' +
      '<script src="/site-script.js"></script><script src="/page-hook.js"></script></html>'
  }));
  await page.route(`${popupOrigin}/site-script.js`, (route) => route.fulfill({
    contentType: 'text/javascript',
    body: `
      window.originalWarn = console.warn;
      window.diagnostics = [];
      window.addEventListener('message', event => {
        if (event.data?.source === 'flow-recorder-diagnostic') window.diagnostics.push(event.data.detail);
      });
      document.querySelector('#warn').onclick = () => console.warn('Synthetic website warning');
      document.querySelector('#fail').onclick = () => { throw new ReferenceError('Synthetic website failure'); };
    `
  }));
  await page.goto(`${popupOrigin}/diagnostic-page.html`);
  await page.locator('#warn').click();
  expect(await page.evaluate(() => console.warn === window.originalWarn)).toBe(true);
  expect(consoleMessages.find(({ text }) => text === 'Synthetic website warning')?.url)
    .toBe(`${popupOrigin}/site-script.js`);
  await page.locator('#fail').click();
  await expect.poll(() => failures.some(message => message.includes('Synthetic website failure'))).toBe(true);
  await expect.poll(() => page.evaluate(() => window.diagnostics.find(detail => detail.kind === 'page-error')))
    .toMatchObject({ message: expect.stringContaining('Synthetic website failure'), sourceUrl: `${popupOrigin}/site-script.js` });
});

test('preselects Screen + DevTools when DevTools is open, unless the user picks another mode', async ({ page }) => {
  await openPopup(page, {
    ...completedEvidenceState,
    outputFolder: null,
    completedEvidence: null,
    devToolsOpen: true,
    settings: { ...completedEvidenceState.settings, captureMode: 'tab' }
  });
  const captureMode = page.locator('#captureMode');
  await expect(captureMode).toHaveValue('screen');

  // A deliberate choice sticks through the popup's refresh cycle.
  await captureMode.selectOption('tab');
  await page.waitForTimeout(1500);
  await expect(captureMode).toHaveValue('tab');

  // Screen is not selectable again until DevTools is open or a healthy share is live.
  await page.evaluate(() => window.__updatePopupState({ devToolsOpen: false }));
  await page.waitForTimeout(1500);
  await expect(captureMode).toHaveValue('tab');
  await expect(page.locator('#captureMode option[value="screen"]')).toHaveJSProperty('disabled', true);
  await captureMode.selectOption('api');
  await page.evaluate(() => window.__updatePopupState({ devToolsOpen: true }));
  await page.locator('#status').click();
  await expect(captureMode).toHaveValue('screen');
});

test('moves a Tab selection to Screen + DevTools when DevTools opens while the popup is idle', async ({ page }) => {
  await openPopup(page, {
    ...completedEvidenceState,
    outputFolder: null,
    completedEvidence: null,
    devToolsOpen: false,
    settings: { ...completedEvidenceState.settings, captureMode: 'tab' }
  });
  const captureMode = page.locator('#captureMode');
  await expect(captureMode).toHaveValue('tab');

  await page.evaluate(() => window.__updatePopupState({ devToolsOpen: true }));
  await expect(captureMode).toHaveValue('screen', { timeout: 5000 });
});

test('falls back to Tab viewport in the idle popup when DevTools closes', async ({ page }) => {
  await openPopup(page, {
    ...completedEvidenceState,
    outputFolder: null,
    completedEvidence: null,
    devToolsOpen: true,
    settings: { ...completedEvidenceState.settings, captureMode: 'tab' }
  });
  const captureMode = page.locator('#captureMode');
  await expect(captureMode).toHaveValue('screen');

  await page.evaluate(() => window.__updatePopupState({ devToolsOpen: false }));
  await expect(captureMode).toHaveValue('tab', { timeout: 5000 });
});

test('shows evidence generation for a populated folder reattached after a stop', async ({ page }) => {
  await openPopup(page, {
    ...completedEvidenceState,
    pendingResumeFolder: { name: 'session_reconnected' },
    completedEvidence: {
      ...completedEvidenceState.completedEvidence,
      outputFolderName: 'session_reconnected'
    }
  });

  await expect(page.getByRole('button', { name: 'Generate evidences' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Generate evidences' })).toBeEnabled();
});

test('exports session diagnostics and displays persistence warnings', async ({ page }) => {
  await openPopup(page, {
    ...completedEvidenceState, diagnosticLogError: 'Diagnostic logging failed: storage quota exceeded'
  });
  await expect(page.locator('#diagnosticLogWarning')).toHaveText('Diagnostic logging failed: storage quota exceeded');
  await page.getByRole('button', { name: 'Export diagnostic logs' }).click();
  await expect.poll(() => page.evaluate(() =>
    window.__popupMessages.some(({ type }) => type === 'EXPORT_SESSION_LOGS')
  )).toBe(true);
  await expect(page.locator('#toast')).toContainText('Diagnostic logging failed');
  await expect(page.getByRole('button', { name: 'Export diagnostic logs' })).toBeEnabled();
});

test('shows browser-restart interruption status with retained evidence', async ({ page }) => {
  await openPopup(page, interruptedEvidenceState);

  await expect(page.locator('#status')).toHaveText(
    'Recording ended after the browser restarted. Interim backup includes 2 screenshot(s).'
  );
  await expect(page.getByRole('button', { name: 'Start new recording' })).toBeEnabled();
  await expect(page.locator('#pauseResume')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Generate evidences' })).toBeVisible();
});

test('continues a crash-interrupted Downloads recording in its original folder without a picker', async ({ page }) => {
  await page.addInitScript(() => {
    window.showDirectoryPicker = async () => {
      window.__pickerOpened = true;
      throw new DOMException('Picker should not open', 'AbortError');
    };
  });
  await openPopup(page, {
    ...interruptedEvidenceState,
    outputFolder: null,
    interimOutput: null,
    completedEvidence: { ...interruptedEvidenceState.completedEvidence, outputFolderName: null },
    interruptedRecording: {
      ...interruptedEvidenceState.interruptedRecording,
      resumeTarget: {
        sessionId: 'session_reconnected',
        destination: 'downloads',
        outputFolderName: null,
        downloadDirectory: 'Jshotz/Auth_flow_life'
      }
    }
  });

  await expect(page.locator('#captureFolderName')).toHaveText('Downloads/Jshotz/Auth_flow_life');
  await expect(page.locator('#status')).toContainText('click Continue recording to resume in the same folder');
  await page.getByRole('button', { name: 'Continue recording' }).click();

  await expect(page.getByRole('button', { name: 'Stop recording' })).toBeVisible();
  const { resumeMessage, pickerOpened } = await page.evaluate(() => ({
    resumeMessage: window.__popupMessages.find((message) => message.type === 'RESUME_FROM_FOLDER'),
    pickerOpened: Boolean(window.__pickerOpened)
  }));
  expect(resumeMessage).toBeTruthy();
  expect(pickerOpened).toBe(false);
});

test('disables Screen without a DevTools presence signal and does not preselect it', async ({ page }) => {
  await openPopup(page, {
    ...completedEvidenceState,
    devToolsOpen: false,
    settings: {
      ...completedEvidenceState.settings,
      captureMode: 'tab',
      devToolsCaptureRequested: true
    }
  });

  const captureMode = page.locator('#captureMode');
  const tabOption = captureMode.locator('option[value="tab"]');
  const apiOption = captureMode.locator('option[value="api"]');
  const screenOption = captureMode.locator('option[value="screen"]');
  await expect(captureMode).toHaveValue('tab');
  await expect(page.locator('#status')).toHaveText('Idle');
  await expect(tabOption).toHaveCSS('color', 'rgb(13, 71, 161)');
  await expect(apiOption).toHaveCSS('color', 'rgb(13, 71, 161)');
  await expect(tabOption).toHaveCSS('font-weight', '700');
  await expect(apiOption).toHaveCSS('font-weight', '700');
  await expect(screenOption).toHaveJSProperty('disabled', true);
  await expect(screenOption).toHaveText(/close and reopen DevTools/);

  await page.getByRole('button', { name: 'Start new recording' }).click();
  await expect(page.locator('#sessionFolderPrompt')).toBeVisible();
});

test('prompts for a timestamped Downloads evidence folder before a new recording', async ({ page }) => {
  await openPopup(page, {
    ...reconnectedFolderState,
    recording: false,
    captures: [],
    pendingResumeFolder: { name: 'Previously selected captures' }
  });

  await page.getByRole('button', { name: 'Start new recording' }).click();
  await expect(page.locator('#sessionFolderPrompt')).toBeVisible();
  await expect(page.locator('#sessionFolderName')).toHaveValue(
    /^JShotz_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}$/
  );

  await page.locator('#sessionFolderName').fill('Retirement plan evidence');
  await page.locator('#sessionFolderStart').click();
  const startMessage = await page.evaluate(() =>
    window.__popupMessages.find((message) => message.type === 'START')
  );
  expect(startMessage.sessionFolderName).toBe('Retirement_plan_evidence');
  expect(startMessage.type).toBe('START');
  await expect(page.locator('#captureList')).not.toContainText('Recovered page');
  await expect(page.locator('#captureList')).toContainText('Fresh page');
  await expect(page.getByRole('button', { name: 'Stop recording' })).toBeVisible();
});

test('continues a stopped Downloads recording in its own folder without asking for one', async ({ page }) => {
  await openPopup(page, { ...completedEvidenceState, pendingResumeFolder: null });

  await expect(page.locator('#captureFolderName')).toHaveText('Downloads/flow-captures/session_reconnected');
  await page.evaluate(() => {
    window.__folderPickerOpened = false;
    window.showDirectoryPicker = async () => {
      window.__folderPickerOpened = true;
      throw new DOMException('Folder selection cancelled.', 'AbortError');
    };
  });
  await page.getByRole('button', { name: 'Continue recording' }).click();

  await expect.poll(() => page.evaluate(
    () => Boolean(window.__popupMessages.find((message) => message.type === 'RESUME_FROM_FOLDER'))
  )).toBe(true);
  expect(await page.evaluate(() => window.__folderPickerOpened)).toBe(false);
});

test('keeps continue enabled and asks for a folder when none is attached', async ({ page }) => {
  await openPopup(page, { ...completedEvidenceState, completedEvidence: null, pendingResumeFolder: null });

  await expect(page.getByRole('button', { name: 'Start new recording' })).toBeEnabled();
  const continueButton = page.getByRole('button', { name: 'Continue recording' });
  await expect(continueButton).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Resume capture from folder' })).toBeVisible();

  await page.evaluate(() => {
    window.__folderPickerOpened = false;
    window.showDirectoryPicker = async () => {
      window.__folderPickerOpened = true;
      throw new DOMException('Folder selection cancelled.', 'AbortError');
    };
  });
  await continueButton.click();

  await expect.poll(() => page.evaluate(() => window.__folderPickerOpened)).toBe(true);
  await expect(page.locator('#status')).toHaveText('Folder selection cancelled.');
  await expect(continueButton).toBeEnabled();
});

test('shows and refreshes the buffered screenshot count', async ({ page }) => {
  await openPopup(page, { ...reconnectedFolderState, pendingCaptureCount: 12 });

  await expect(page.locator('#status')).toHaveText('Recording · 1 screenshot(s) · 12 buffered');
  await page.evaluate(() => window.__updatePopupState({ sequence: 2, pendingCaptureCount: 0 }));
  await expect(page.locator('#status')).toHaveText('Recording · 2 screenshot(s)');
});

test('shows live memory pressure and screen-buffer estimates', async ({ page }) => {
  await openPopup(page, {
    ...reconnectedFolderState,
    memoryStatus: {
      level: 'elevated',
      memoryApiAvailable: true,
      estimatedHeapHeadroomBytes: 128 * 1024 * 1024,
      screenBufferedBytes: 20 * 1024 * 1024,
      screenBufferedFrames: 2,
      maxPrebufferedCaptureFrames: 3
    }
  });

  await expect(page.locator('#memoryStatus')).toHaveText(
    'Memory estimate: Elevated · JS heap headroom ~128 MiB · free system RAM unavailable · screen buffer 2 frame(s) / 20 MiB · prebuffer cap 3'
  );
  await page.evaluate(() => window.__updatePopupState({
    memoryStatus: {
      level: 'high',
      memoryApiAvailable: false,
      screenBufferedBytes: 256 * 1024 * 1024,
      screenBufferedFrames: 12,
      maxPrebufferedCaptureFrames: 1
    }
  }));
  await expect(page.locator('#memoryStatus')).toContainText('Memory estimate: High');
  await expect(page.locator('#memoryStatus')).toContainText('free system RAM unavailable');
  await expect(page.locator('#memoryStatus')).toContainText('prebuffer cap 1');
});

test('refreshes the buffered screenshot count while stop drains pending captures', async ({ page }) => {
  await openPopup(page, { ...reconnectedFolderState, outputFolder: null, pendingCaptureCount: 3 });
  await page.evaluate(() => { window.__deferStop = true; });

  await page.getByRole('button', { name: 'Stop recording' }).click();
  await page.getByRole('button', { name: 'Stop without document' }).click();
  await expect.poll(() => page.evaluate(() => typeof window.__resolveStop === 'function')).toBe(true);
  await expect(page.locator('#status')).toContainText('3 buffered');

  await page.evaluate(() => window.__updatePopupState({ pendingCaptureCount: 0 }));
  await expect(page.locator('#status')).toHaveText('The document is being created. Please wait...');
  await page.evaluate(() => window.__resolveStop());
  await expect(page.getByRole('button', { name: 'Start new recording' })).toBeVisible();
});

test('cancel on the stop prompt keeps recording without stopping', async ({ page }) => {
  await openPopup(page, { ...reconnectedFolderState, outputFolder: null });

  await page.getByRole('button', { name: 'Stop recording' }).click();
  await expect(page.getByRole('button', { name: 'Yes, keep' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel – continue recording' }).click();

  await expect(page.locator('#confirm')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Stop recording' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Pause recording' })).toBeVisible();
  const stopMessage = await page.evaluate(() =>
    window.__popupMessages.find((message) => message.type === 'STOP')
  );
  expect(stopMessage).toBeFalsy();

  await page.getByRole('button', { name: 'Stop recording' }).click();
  await expect(page.getByRole('button', { name: 'Yes, keep' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#confirm')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Stop recording' })).toBeEnabled();
});

test('continues with an attached folder and restores the normal stop choices', async ({ page }) => {
  await openPopup(page, {
    ...completedEvidenceState,
    outputFolder: null,
    pendingResumeFolder: { name: 'Recovered captures' }
  }, null, [], 'Recovered captures');

  const continueButton = page.getByRole('button', { name: 'Continue recording' });
  await expect(continueButton).toBeEnabled();
  // The attached folder is named, and choosing another one stays available.
  await expect(page.locator('#captureFolderName')).toHaveText('Recovered captures');
  await expect(page.getByRole('button', { name: 'Choose a different folder' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Choose a different folder' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Resume capture from folder' })).toHaveCount(0);
  await continueButton.click();

  const resumeMessage = await page.evaluate(() =>
    window.__popupMessages.find((message) => message.type === 'RESUME_FROM_FOLDER')
  );
  expect(resumeMessage).toBeTruthy();
  await expect(page.getByRole('button', { name: 'Stop recording' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue recording' })).toBeHidden();

  await page.getByRole('button', { name: 'Stop recording' }).click();
  await expect(page.getByRole('button', { name: 'Yes, keep' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop without document' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'No, delete all' })).toBeVisible();
});

test('offers to reuse an existing evidence folder', async ({ page }) => {
  await openPopup(page, { ...reconnectedFolderState, recording: false, captures: [] }, null, ['Claims_Evidence']);

  await page.locator('#toggle').click();
  await page.locator('#sessionFolderName').fill('Claims Evidence');
  await page.locator('#sessionFolderStart').click();
  await expect(page.locator('#sessionFolderConflict')).toBeVisible();
  await expect(page.getByLabel('Reuse existing folder')).toBeChecked();

  await page.locator('#sessionFolderStart').click();
  const startMessage = await page.evaluate(() =>
    window.__popupMessages.find((message) => message.type === 'START')
  );
  expect(startMessage.sessionFolderName).toBe('Claims_Evidence');
});

test('can append a timestamp when an evidence folder already exists', async ({ page }) => {
  await openPopup(page, { ...reconnectedFolderState, recording: false, captures: [] }, null, ['Claims_Evidence']);

  await page.locator('#toggle').click();
  await page.locator('#sessionFolderName').fill('Claims Evidence');
  await page.locator('#sessionFolderStart').click();
  await page.getByLabel('Create a new folder with timestamp appended').check();
  await page.locator('#sessionFolderStart').click();

  const startMessage = await page.evaluate(() =>
    window.__popupMessages.find((message) => message.type === 'START')
  );
  expect(startMessage.sessionFolderName).toMatch(
    /^Claims_Evidence_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}$/
  );
});

test('requires a unique replacement when an evidence folder already exists', async ({ page }) => {
  await openPopup(
    page,
    { ...reconnectedFolderState, recording: false, captures: [] },
    null,
    ['Claims_Evidence', 'Claims_Evidence_New']
  );

  await page.locator('#toggle').click();
  await page.locator('#sessionFolderName').fill('Claims Evidence');
  await page.locator('#sessionFolderStart').click();
  await page.getByLabel('Provide a new unique folder name').check();
  await page.locator('#uniqueSessionFolderName').fill('Claims Evidence New');
  await page.locator('#sessionFolderStart').click();
  await expect(page.locator('#toast')).toHaveText('That folder already exists. Enter a unique folder name.');

  await page.locator('#uniqueSessionFolderName').fill('Claims Evidence September');
  await page.locator('#sessionFolderStart').click();
  const startMessage = await page.evaluate(() =>
    window.__popupMessages.find((message) => message.type === 'START')
  );
  expect(startMessage.sessionFolderName).toBe('Claims_Evidence_September');
});

test('stopping Mobile Mode resets the popup and allows a new session without reopening', async ({ page }) => {
  await openPopup(page, {
    ...reconnectedFolderState,
    outputFolder: null,
    mobileModeLocked: true,
    settings: { ...reconnectedFolderState.settings, captureMode: 'mobile', mobileApiTable: true }
  });
  await page.locator('#captureOptions > summary').click();
  await expect(page.locator('#captureMode')).toBeDisabled();
  await page.locator('#toggle').click();
  await page.locator('#keepWithoutPdf').click();
  await expect(page.locator('#captureMode')).toBeEnabled();
  await expect(page.locator('#captureMode')).toHaveValue('tab');
  await expect(page.locator('#mobileModeHint')).toBeHidden();
  await expect(page.locator('#mobileApiTableFlag')).toBeHidden();
  await expect(page.locator('#mobileApiTable')).not.toBeChecked();
  await expect(page.locator('#captureOptions')).not.toHaveAttribute('open', '');
  await page.locator('#captureOptions > summary').click();
  await expect(page.locator('#captureOnClick')).toBeVisible();
  await expect(page.locator('#captureOnClick')).toBeEnabled();
  await expect(page.locator('#captureOnClick')).toBeChecked();
  await expect(page.locator('#confirm')).toBeHidden();
  await expect(page.locator('#filenamePrompt')).toBeHidden();
  await page.locator('#captureMode').selectOption('api');
  await page.locator('#toggle').click();
  await page.locator('#sessionFolderStart').click();
  await expect(page.locator('#toggle')).toHaveText('Stop recording');
  const starts = await page.evaluate(() => window.__popupMessages.filter(({ type }) => type === 'START'));
  expect(starts.at(-1).settings.captureMode).toBe('api');
});

test('an idle Mobile Mode selection can be changed before recording starts', async ({ page }) => {
  await openPopup(page, { ...completedEvidenceState });
  await page.locator('#captureMode').selectOption('mobile');
  await page.locator('#mobileModeContinue').click();
  await expect(page.locator('#captureMode')).toHaveValue('mobile');
  await page.waitForTimeout(1100);
  await expect(page.locator('#captureMode')).toBeEnabled();
  await expect(page.locator('#captureMode')).toHaveValue('mobile');
  await expect(page.locator('#mobileModeHint')).toBeVisible();
  await expect(page.locator('#mobileApiTableFlag')).not.toHaveAttribute('hidden', '');
  await page.locator('#captureMode').selectOption('tab');
  await expect(page.locator('#captureMode')).toHaveValue('tab');
  await expect(page.locator('#mobileModeHint')).toBeHidden();
  await expect(page.locator('#mobileApiTableFlag')).toBeHidden();
  await page.locator('#captureOptions > summary').click();
  await expect(page.locator('#captureOnClick')).toBeVisible();
  await expect(page.locator('#captureOnClick')).toBeEnabled();
  expect(await page.evaluate(() => window.__popupMessages
    .filter(({ type, settings }) => type === 'SET_SETTINGS' && settings.captureMode)
    .map(({ settings }) => settings.captureMode))).toEqual(['mobile', 'tab']);
});

test('shows Feature Flags in a collapsed checkable listbox', async ({ page }) => {
  await openPopup(page, { ...reconnectedFolderState, recording: false });

  await expect(page.locator('#captureOptions')).not.toHaveAttribute('open', '');
  await expect(page.locator('#captureOptions > summary')).toContainText('Feature Flags');
  await expect(page.locator('#captureOptions [role="listbox"]')).toHaveAttribute('aria-label', 'Feature Flags');
  await expect(page.locator('#captureOptionsSummary')).toHaveText('5 selected');
  await page.locator('#captureOptions > summary').click();
  await expect(page.locator('#captureFieldEdits')).toBeChecked();
  await page.locator('#captureOnScroll').uncheck();
  await expect(page.locator('#captureOptionsSummary')).toHaveText('4 selected');
  await expect(page.locator('#captureOnScroll').locator('xpath=..')).toHaveAttribute('aria-selected', 'false');
  await page.locator('#captureFieldEdits').uncheck();
  await expect(page.locator('#captureOptionsSummary')).toHaveText('3 selected');
  const sent = await page.evaluate(() =>
    window.__popupMessages.filter((message) => message.type === 'SET_SETTINGS' && message.settings.captureFieldEdits === false).length
  );
  expect(sent).toBeGreaterThan(0);
  await expect(page.locator('#cleanDocument')).not.toBeChecked();
});

test('checks Clean Document when API or Screen is the selected source and keeps it for the recording', async ({ page }) => {
  await openPopup(page, { ...reconnectedFolderState, recording: false, devToolsOpen: false });
  await page.locator('#captureOptions > summary').click();
  await expect(page.locator('#cleanDocument')).not.toBeChecked();

  await page.locator('#captureMode').selectOption('api');
  await expect(page.locator('#cleanDocument')).toBeChecked();
  const defaulted = await page.evaluate(() =>
    window.__popupMessages.filter((message) => message.type === 'SET_SETTINGS' && message.settings.cleanDocument === true).length
  );
  expect(defaulted).toBeGreaterThan(0);

  await page.locator('#captureMode').selectOption('tab');
  await expect(page.locator('#cleanDocument')).toBeChecked();
});

test('leaves an untouched Clean Document box to the recorder default when a recording starts', async ({ page }) => {
  await openPopup(page, { ...reconnectedFolderState, recording: false, captures: [], outputFolder: null });
  await page.locator('#captureMode').selectOption('api');
  await expect(page.locator('#cleanDocument')).toBeChecked();
  await page.getByRole('button', { name: 'Start new recording' }).click();
  await page.locator('#sessionFolderStart').click();
  const startMessage = await page.evaluate(() =>
    window.__popupMessages.find((message) => message.type === 'START')
  );
  // A stale unchecked box must never be read as an opt-out: only a user change is sent.
  expect(startMessage.settings).not.toHaveProperty('cleanDocument');
});

test('sends an explicit Clean Document opt-out when a recording starts', async ({ page }) => {
  await openPopup(page, { ...reconnectedFolderState, recording: false, captures: [], outputFolder: null });
  await page.locator('#captureMode').selectOption('api');
  await page.locator('#captureOptions > summary').click();
  await page.locator('#cleanDocument').uncheck();
  await page.getByRole('button', { name: 'Start new recording' }).click();
  await page.locator('#sessionFolderStart').click();
  const startMessage = await page.evaluate(() =>
    window.__popupMessages.find((message) => message.type === 'START')
  );
  expect(startMessage.settings.cleanDocument).toBe(false);
});

test('changes every capture-option combination during a running session', async ({ page }) => {
  test.setTimeout(180_000);
  await openPopup(page, { ...reconnectedFolderState, trackedTabIds: [7] }, 7);
  await page.locator('#captureOptions > summary').click();

  const optionIds = ['captureOnClick', 'captureOnScroll', 'captureFieldEdits', 'fullPage', 'savePng', 'savePdf', 'cleanDocument'];
  for (const optionId of optionIds) await expect(page.locator(`#${optionId}`)).toBeEnabled();

  for (let index = 0; index < 128; index += 1) {
    const mask = index ^ (index >> 1);
    for (const [bit, optionId] of optionIds.entries()) {
      const option = page.locator(`#${optionId}`);
      const selected = Boolean(mask & (1 << bit));
      if ((await option.isChecked()) !== selected) {
        await option.setChecked(selected);
      }
      await expect(option.locator('xpath=..')).toHaveAttribute('aria-selected', String(selected));
    }
    await expect(page.locator('#captureOptionsSummary')).toHaveText(`${mask.toString(2).replaceAll('0', '').length} selected`);
    await expect(page.getByRole('button', { name: 'Stop recording' })).toBeEnabled();
  }

  await expect.poll(() => page.evaluate(() =>
    window.__popupMessages.filter((message) => message.type === 'SET_SETTINGS').length
  )).toBeGreaterThanOrEqual(127);
  const settingsMessages = await page.evaluate(() =>
    window.__popupMessages.filter((message) => message.type === 'SET_SETTINGS')
  );
  for (const message of settingsMessages) {
    expect(Object.keys(message.settings)).toHaveLength(1);
    expect(optionIds).toContain(Object.keys(message.settings)[0]);
  }
});

test('queues whole-page capture from the popup button', async ({ page }) => {
  await openPopup(page, { ...reconnectedFolderState, trackedTabIds: [7] }, 7);

  await page.getByRole('button', { name: 'Capture whole page (Alt+Shift+J)' }).click();
  await expect.poll(() => page.evaluate(() =>
    window.__popupMessages.filter(({ type }) => type === 'CAPTURE_WHOLE_PAGE').length
  )).toBe(1);
  await expect(page.locator('#fullPageProgress')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Capture whole page (Alt+Shift+J)' })).toBeDisabled();
});