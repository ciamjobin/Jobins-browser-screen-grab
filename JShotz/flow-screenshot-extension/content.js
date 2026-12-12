// Declared in the manifest AND injected programmatically when a recording starts (to seed a page
// that was already open). Both can land in the same isolated world, so without this guard the
// top-level declarations below re-run and throw "Identifier ... has already been declared", which
// kills the whole script and silently stops click/scroll capture on that page.
(() => {
if (window.__jshotzContentReady) return;
window.__jshotzContentReady = true;

const API_CAPTURE_ATTRIBUTE = 'data-jshotz-api-capture';
const API_CAPTURE_EVENT = 'jshotz-api-capture-change';

function setApiCaptureEnabled(enabled) {
  document.documentElement.setAttribute(API_CAPTURE_ATTRIBUTE, enabled ? '1' : '0');
  document.documentElement.dispatchEvent(new Event(API_CAPTURE_EVENT));
}

function setDiagnosticsEnabled(enabled) {
  document.documentElement.setAttribute('data-jshotz-diagnostics', enabled ? '1' : '0');
  document.documentElement.dispatchEvent(new Event('jshotz-diagnostics-change'));
}

const INTERACTIVE_SELECTOR = [
  'button',
  '[role="button"]',
  'input[type="submit"]',
  'input[type="button"]',
  'input[type="reset"]',
  'input[type="checkbox"]',
  'input[type="radio"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="tab"]',
  '[role="link"]',
  'a[href]',
  'area[href]',
  'summary',
  '[type="submit"]'
].join(',');

const OPTION_SELECTOR = [
  '[role="option"]',
  '[role="menuitem"]',
  '[role="menuitemradio"]',
  '[role="menuitemcheckbox"]',
  '[role="treeitem"]',
  'option'
].join(',');

const LIST_SELECTOR = [
  '[role="listbox"]',
  '[role="menu"]',
  '[role="tree"]',
  '[role="grid"]',
  '[role="combobox"]',
  'datalist'
].join(',');

const DIALOG_SELECTOR = ['dialog', '[role="dialog"]', '[role="alertdialog"]', '[aria-modal="true"]'].join(',');
const LINK_SELECTOR = ['a[href]', 'area[href]', '[role="link"]'].join(',');
const COOKIE_CONSENT_IDENTITY_PATTERN =
  /\b(?:cookie[-_:\s]*(?:banner|consent|notice|popup|modal|law|preference|settings)|cookiebot|cookieyes|cookielaw|onetrust|trustarc|didomi|quantcast|usercentrics|osano|termly|consent[-_:\s]*(?:banner|notice|modal|manager|preferences?|popup)|privacy[-_:\s]*(?:manager|preferences?|choices?))\b/i;
const COOKIE_CONSENT_TEXT_PATTERN =
  /(?=[\s\S]*\bcookies?\b)(?=[\s\S]*\b(?:accept|reject|manage|allow|decline|optional|preferences|settings)\b)/i;
const MODAL_SCROLL_MIN_VIEWPORT = 320;
const MODAL_SCROLL_MIN_DIALOG_RATIO = 0.65;
const MODAL_SCROLL_MIN_SCROLLER_RATIO = 0.55;
const MODAL_SCROLL_MIN_OVERFLOW = 240;

let lastSent = { key: '', at: 0 };
let editTimer = 0;
let pendingEdit = null;
let selectionTimer = 0;
let dialogTimer = 0;
let scrollTimer = 0;
let suppressScrollUntil = 0;
let fullPageCaptureActive = false;
let activeDialogFingerprint = null;
let cookieConsentSurfaces = [];
let scrollAnchors = new WeakMap();
let capturedDialogs = new WeakSet();
let lastPageVisualActivityAt = 0;

function resetRecordingSession() {
  clearTimeout(editTimer);
  clearTimeout(selectionTimer);
  clearTimeout(dialogTimer);
  clearTimeout(scrollTimer);
  editTimer = 0;
  pendingEdit = null;
  selectionTimer = 0;
  dialogTimer = 0;
  scrollTimer = 0;
  lastSent = { key: '', at: 0 };
  suppressScrollUntil = 0;
  fullPageCaptureActive = false;
  activeDialogFingerprint = null;
  cookieConsentSurfaces = [];
  scrollAnchors = new WeakMap();
  capturedDialogs = new WeakSet();
  if (messageWatch) clearTimeout(messageWatch.timer);
  messageWatch = null;
  document.getElementById('jshotz-full-page-progress')?.remove();
  document.getElementById('jshotz-full-page-progress-style')?.remove();
}

function describe(element) {
  const candidates = [
    element.getAttribute?.('aria-label'),
    element.innerText,
    element.value,
    element.getAttribute?.('title'),
    element.name,
    element.id
  ];

  for (const candidate of candidates) {
    const text = (candidate || '').trim().replace(/\s+/g, ' ');
    if (text) return text.slice(0, 80);
  }
  return element.tagName ? element.tagName.toLowerCase() : 'element';
}

function sendRuntimeMessage(message) {
  try {
    Promise.resolve(chrome.runtime.sendMessage(message)).catch(() => {});
  } catch {}
}

function reportPageVisualActivity() {
  const now = Date.now();
  if (now - lastPageVisualActivityAt < 150) return;
  lastPageVisualActivityAt = now;
  sendRuntimeMessage({ type: 'PAGE_VISUAL_ACTIVITY' });
}

function isScrollCapture(reason) {
  return reason === 'scrolled' || reason === 'modal-scrolled';
}

function actionTimestamp(value, fallback) {
  const timestamp = Number(value);
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : fallback;
}

// Geometry of the control the user just acted on, so the screenshot can mark what changed.
const HIGHLIGHT_REASONS = new Set([
  'click', 'link', 'link-action', 'selection', 'toggle', 'field-edited',
  'modal-click', 'modal-link', 'modal-link-action', 'modal-selection', 'modal-toggle', 'modal-edited'
]);
const HIGHLIGHT_MAX_AGE_MS = 3000;
let lastActionHighlight = null;

function highlightRectOf(element) {
  try {
    const rect = element?.getBoundingClientRect?.();
    if (!rect || rect.width < 2 || rect.height < 2) return undefined;
    return {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      dpr: window.devicePixelRatio || 1,
      screenX: window.screenX,
      screenY: window.screenY,
      outerWidth: window.outerWidth,
      outerHeight: window.outerHeight,
      screenWidth: window.screen?.width,
      screenHeight: window.screen?.height
    };
  } catch {
    return undefined;
  }
}

function rememberActionElement(element) {
  const rect = highlightRectOf(element);
  if (rect) lastActionHighlight = { at: Date.now(), rect, element };
}

function recentActionHighlight(reason, sourceActionAt) {
  if (!HIGHLIGHT_REASONS.has(reason) || !lastActionHighlight) return undefined;
  return Math.abs(lastActionHighlight.at - sourceActionAt) <= HIGHLIGHT_MAX_AGE_MS
    ? lastActionHighlight.rect
    : undefined;
}

// The page can move between the action and the moment the picture is taken (a banner appears above
// the button, a field is revalidated). The recorder asks where the marked element is right after it
// takes the picture, so the marker follows the element instead of staying where it was at the click.
const actionElements = new Map();
const ACTION_ELEMENT_MAX_AGE_MS = 15000;

function bindActionElement(actionAt, element) {
  const now = Date.now();
  for (const [key, entry] of actionElements) {
    if (now - entry.at > ACTION_ELEMENT_MAX_AGE_MS || actionElements.size > 40) actionElements.delete(key);
  }
  actionElements.set(actionAt, { element, at: now });
}

function currentActionHighlight(actionAt) {
  const entry = actionElements.get(Number(actionAt));
  if (!entry) return { found: false };
  const element = entry.element;
  if (!element?.isConnected && element?.isConnected !== undefined) return { found: false };
  return { found: true, highlight: onScreenHighlightRectOf(element) || null };
}

function requestCapture(reason, label, options = {}, actionAt) {
  const key = `${reason}:${label}`;
  const requestedAt = Date.now();
  const sourceActionAt = actionTimestamp(actionAt, requestedAt);
  if (key === lastSent.key && requestedAt - lastSent.at < 800) return;
  lastSent = { key, at: requestedAt };
  const { highlightElement, ...sendOptions } = options;
  const markedElement = highlightElement ||
    (recentActionHighlight(reason, sourceActionAt) ? lastActionHighlight.element : null);
  if (markedElement) bindActionElement(sourceActionAt, markedElement);

  // Chromium can briefly resize the visible viewport while it displays a debugger notice during
  // ordinary full-page capture; that must not read as a user scroll.
  if (!isScrollCapture(reason)) suppressScrollUntil = requestedAt + 2500;

  sendRuntimeMessage({
    type: 'CLICK_CAPTURE',
    reason,
    label,
    pageUrl: String(window.location?.href || ''),
    highlight: recentActionHighlight(reason, sourceActionAt),
    ...sendOptions,
    actionAt: sourceActionAt
  });
}

// Records how each click was classified, so a step missing from the output can be traced to the
// click that should have produced it.
function traceClick(decision, label, element) {
  if (!decision.startsWith('ignored')) rememberActionElement(element);
  sendRuntimeMessage({
    type: 'ACTION_TRACE',
    decision,
    label: label || '',
    tag: element?.tagName ? element.tagName.toLowerCase() : '',
    pageUrl: String(window.location?.href || '')
  });
}

// Settled captures wait for the page to finish reacting. When the click instead leaves the page,
// that wait dies with the document, so send the step while the old page is still on screen.
const pendingSettledCaptures = new Set();

function trackSettledCapture(reason, label, actionAt) {
  const entry = { reason, label, actionAt, done: false };
  pendingSettledCaptures.add(entry);
  return entry;
}

function finishSettledCapture(entry) {
  pendingSettledCaptures.delete(entry);
  if (entry.done) return false;
  entry.done = true;
  return true;
}

function flushSettledCapturesBeforeUnload() {
  flushPendingEdit();
  for (const entry of [...pendingSettledCaptures]) {
    if (finishSettledCapture(entry)) requestCapture(entry.reason, entry.label, undefined, entry.actionAt);
  }
}

window.addEventListener('beforeunload', flushSettledCapturesBeforeUnload, true);
window.addEventListener('pagehide', flushSettledCapturesBeforeUnload, true);

const SETTLE_QUIET_MS = 400;
const SETTLE_MAX_WAIT_MS = 8000;
const MODAL_OPEN_GRACE_MS = 500;
const BUSY_SELECTOR = [
  '[aria-busy="true"]',
  '[class*="spinner" i]',
  '[class*="loading" i]',
  '[class*="loader" i]'
].join(',');
const BUSY_TEXT_PATTERN = /please\s+wait|loading|retrieving/i;
const EXIT_ACTION_PATTERN = /\b(?:log\s*out|sign\s*out)\b/i;

// A button click on a client-rendered page often swaps in a loading spinner before the real next
// screen appears; capturing right away would just record the spinner. Waits until the DOM stops
// actively changing (or a hard cap is reached, in case something keeps animating indefinitely).
function waitForQuiet(quietMs, maxWaitMs) {
  return new Promise((resolve) => {
    let settleTimer = 0;
    const finish = () => {
      observer.disconnect();
      clearTimeout(settleTimer);
      clearTimeout(hardStop);
      resolve();
    };
    const observer = new MutationObserver(() => {
      clearTimeout(settleTimer);
      settleTimer = setTimeout(finish, quietMs);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
    settleTimer = setTimeout(finish, quietMs);
    const hardStop = setTimeout(finish, maxWaitMs);
  });
}

// A pure CSS spinner (no DOM mutations while it spins) looks "quiet" to the observer above
// immediately, even though the page is still loading. This catches that case by name: if a visible
// busy indicator or "please wait" style message is still on screen, keep polling briefly instead of
// capturing it, up to the same overall cap.
function looksBusy() {
  if (document.querySelector(BUSY_SELECTOR)) return true;
  const text = document.body?.innerText || '';
  return BUSY_TEXT_PATTERN.test(text.slice(0, 500));
}

// A button click on a client-rendered page often swaps in a loading spinner before the real next
// screen appears. Wait for the settled page and capture it once, rather than recording the spinner
// and the result as separate steps.
async function requestCaptureAfterSettle(reason, label, actionAt) {
  const entry = trackSettledCapture(reason, label, actionAt);
  // Dialogs often mount after their click handler's async state update or entrance animation.
  // Give that small window to appear so its opening frame replaces the underlying page-click frame.
  await new Promise((resolve) => setTimeout(resolve, MODAL_OPEN_GRACE_MS));
  if (blockingModal()) {
    finishSettledCapture(entry);
    return;
  }

  const deadline = Date.now() + SETTLE_MAX_WAIT_MS;
  await waitForQuiet(SETTLE_QUIET_MS, SETTLE_MAX_WAIT_MS);
  while (looksBusy() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  if (!finishSettledCapture(entry)) return;
  if (blockingModal()) return;
  requestCapture(reason, label, undefined, actionAt);
}

// A click is evidence of the control being pressed, so it keeps the screen as it was at the click.
// It is sent at once - a navigating click can replace or unload the page within a few hundred ms.
// A click that opens a dialog is still a step of its own: the click is recorded first, then the
// dialog it opened is recorded when it appears.
function requestClickCapture(label, actionAt) {
  requestCapture('click', label, undefined, actionAt);
}

// A click that only shows an inline result ("Security code re-sent", a validation error, a toast)
// changes the screen without any navigation, title change, or dialog. The click frame is taken at
// the click, so watch briefly for such a message and record the screen once it is visible.
const MESSAGE_SELECTOR = [
  '[role="alert"]',
  '[role="status"]',
  '[aria-live="polite"]',
  '[aria-live="assertive"]',
  '[class*="alert" i]',
  '[class*="toast" i]',
  '[class*="notification" i]',
  '[class*="snackbar" i]',
  '[class*="message" i]',
  '[class*="banner" i]',
  '[class*="feedback" i]',
  '[class*="error" i]',
  '[class*="success" i]'
].join(',');
const MESSAGE_WATCH_MS = 4000;
const MESSAGE_POLL_MS = 250;
const MESSAGE_MIN_TEXT = 4;
const MESSAGE_MAX_TEXT = 300;
let messageWatch = null;

function messageText(element) {
  return String(element.innerText ?? element.textContent ?? '').trim().replace(/\s+/g, ' ');
}

function isShownMessage(element) {
  if (!isVisible(element)) return false;
  if (element.closest?.('[id^="jshotz-"]')) return false;
  const style = typeof getComputedStyle === 'function' ? getComputedStyle(element) : null;
  if (style && (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0)) {
    return false;
  }
  const text = messageText(element);
  return text.length >= MESSAGE_MIN_TEXT && text.length <= MESSAGE_MAX_TEXT;
}

function visibleMessages() {
  const shown = new Map();
  let candidates = [];
  try {
    candidates = [...document.querySelectorAll(MESSAGE_SELECTOR)];
  } catch {
    return shown;
  }
  for (const element of candidates) {
    if (isShownMessage(element)) shown.set(element, messageText(element));
  }
  return shown;
}

function watchForActionMessage() {
  if (messageWatch) clearTimeout(messageWatch.timer);
  const baseline = visibleMessages();
  const baselineTexts = new Set(baseline.values());
  const startUrl = String(window.location?.href || '');
  const watch = { timer: 0, polls: Math.ceil(MESSAGE_WATCH_MS / MESSAGE_POLL_MS) };
  messageWatch = watch;
  const poll = () => {
    if (messageWatch !== watch) return;
    // A new route is recorded as a page transition; its banners are part of that page, not a reply.
    if (watch.polls-- <= 0 || blockingModal() || String(window.location?.href || '') !== startUrl) {
      messageWatch = null;
      return;
    }
    // The innermost new message is the readable one; its wrappers repeat the same text.
    let found = '';
    for (const [element, text] of visibleMessages()) {
      if (baseline.get(element) === text || baselineTexts.has(text)) continue;
      if (!found || text.length < found.length) found = text;
    }
    if (!found) {
      watch.timer = setTimeout(poll, MESSAGE_POLL_MS);
      return;
    }
    messageWatch = null;
    requestCapture('message-shown', found.slice(0, 120), undefined, Date.now());
  };
  watch.timer = setTimeout(poll, MESSAGE_POLL_MS);
}

function describeEditedField(element) {
  if (element instanceof HTMLInputElement && element.type === 'password') {
    return `${describe(element)} edited`;
  }
  return `${describe(element)} edited`;
}

function requestEditCapture(element, actionAt) {
  const dialog = modalForElement(element);
  if (blockingModal() && !dialog) {
    traceEdit('ignored-behind-dialog', element);
    return;
  }
  // Two fields edited back to back (autofill, paste into several) must each be recorded.
  if (pendingEdit && pendingEdit.element !== element) flushPendingEdit();
  editedSinceFocus.add(element);
  rememberActionElement(element);
  pendingEdit = { element, dialog, actionAt, inputAt: Date.now() };
  clearTimeout(editTimer);
  editTimer = setTimeout(() => flushPendingEdit(), 700);
}

// The marker is measured when the picture is requested, not when the field was last typed in, and is
// left off when the field is no longer on screen: a marker drawn where the field used to be lands on
// whatever scrolled into its place.
function onScreenHighlightRectOf(element) {
  const rect = highlightRectOf(element);
  if (!rect) return undefined;
  const viewportWidth = Number(window.innerWidth);
  const viewportHeight = Number(window.innerHeight);
  if (viewportWidth > 0 && viewportHeight > 0) {
    const visibleHeight = Math.min(rect.top + rect.height, viewportHeight) - Math.max(rect.top, 0);
    const visibleWidth = Math.min(rect.left + rect.width, viewportWidth) - Math.max(rect.left, 0);
    if (visibleHeight < Math.min(rect.height, 8) || visibleWidth < Math.min(rect.width, 8)) return undefined;
  }
  return rect;
}

// An edit is recorded shortly after typing stops. Anything that moves the focus or the page in that
// moment records it first, so the picture still shows the field that was edited.
function flushPendingEdit({ keepScrollGate = false } = {}) {
  clearTimeout(editTimer);
  editTimer = 0;
  const pending = pendingEdit;
  pendingEdit = null;
  if (!pending) return;
  const { element, dialog, actionAt } = pending;
  const currentDialog = blockingModal();
  if (currentDialog && currentDialog !== dialog) {
    traceEdit('dropped-dialog-opened-meanwhile', element);
    return;
  }
  const activeDialog = dialog && isVisible(dialog) ? dialog : null;
  const scrollGate = suppressScrollUntil;
  requestCapture(
    activeDialog ? 'modal-edited' : 'field-edited',
    describeEditedField(element),
    {
      ...(activeDialog ? modalCaptureOptions(activeDialog) : {}),
      highlight: onScreenHighlightRectOf(element),
      highlightElement: element
    },
    actionAt
  );
  if (keepScrollGate) suppressScrollUntil = scrollGate;
}

function selectedTextFromActiveElement() {
  const active = document.activeElement;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    const start = active.selectionStart ?? 0;
    const end = active.selectionEnd ?? 0;
    return end > start ? active.value.slice(start, end) : '';
  }
  return window.getSelection()?.toString() || '';
}

function requestSelectionCapture() {
  const actionAt = Date.now();
  clearTimeout(selectionTimer);
  selectionTimer = setTimeout(() => {
    if (blockingModal()) return;
    const text = selectedTextFromActiveElement().trim().replace(/\s+/g, ' ');
    if (text) requestCapture('text-selected', text.slice(0, 80), undefined, actionAt);
  }, 500);
}

function isVisible(element) {
  if (element.hasAttribute('hidden') || element.getAttribute('aria-hidden') === 'true') return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function matchesSelector(element, selector) {
  try {
    return Boolean(element?.matches?.(selector));
  } catch {
    return false;
  }
}

function isDialogSurface(element) {
  return matchesSelector(element, DIALOG_SELECTOR);
}

function isCookieConsentSurface(element) {
  if (!(element instanceof Element) || !isVisible(element)) return false;
  if (element === document.documentElement || element === document.body) return false;

  const identity = [
    element.id,
    element.getAttribute('id'),
    element.getAttribute('class'),
    element.getAttribute('data-testid'),
    element.getAttribute('data-test'),
    element.getAttribute('data-cookieconsent')
  ].filter(Boolean).join(' ');
  const text = [element.getAttribute('aria-label'), element.innerText, element.textContent]
    .filter(Boolean)
    .join(' ')
    .slice(0, 1200);
  const isConsent = COOKIE_CONSENT_IDENTITY_PATTERN.test(identity) || COOKIE_CONSENT_TEXT_PATTERN.test(text);
  if (!isConsent) return false;

  const rect = element.getBoundingClientRect();
  const width = Number(rect.width) || 0;
  const height = Number(rect.height) || 0;
  if (width < 160 || height < 32) return false;

  const viewportWidth = Math.max(1, Number(window.innerWidth) || 0);
  const viewportHeight = Math.max(1, Number(window.innerHeight) || 0);
  const top = Number(rect.top) || 0;
  const bottom = top + height;
  const position = typeof getComputedStyle === 'function'
    ? getComputedStyle(element).position || ''
    : element.style?.position || '';
  const positionedOverlay = /fixed|sticky|absolute/i.test(position);
  const nearViewportEdge = top <= viewportHeight * 0.2 || bottom >= viewportHeight * 0.8;
  const edgeBanner = nearViewportEdge && width >= viewportWidth * 0.35 && height <= viewportHeight * 0.45;

  return isDialogSurface(element) || positionedOverlay || edgeBanner;
}

function isDescendantOf(element, ancestor) {
  for (let current = element?.parentElement; current; current = current.parentElement) {
    if (current === ancestor) return true;
  }
  return false;
}

function collectCookieConsentSurfaces() {
  const candidates = [...document.querySelectorAll('*')].filter(isCookieConsentSurface);
  return candidates.filter((candidate) => !candidates.some((other) => other !== candidate && isDescendantOf(candidate, other)));
}

function visibleDialogs() {
  return [...new Set([
    ...document.querySelectorAll(DIALOG_SELECTOR),
    ...cookieConsentSurfaces
  ])].filter(isVisible);
}

function activeModal() {
  const dialogs = visibleDialogs();
  return dialogs[dialogs.length - 1] || null;
}

// A consent banner stays on screen while the page is used, so unlike a blocking dialog it must not
// stop edits, scrolls, selections or clicks on the page from being recorded.
function blockingModal() {
  const dialogs = visibleDialogs().filter((dialog) => !isCookieConsentSurface(dialog));
  return dialogs[dialogs.length - 1] || null;
}

function modalForElement(element) {
  for (let current = element; current instanceof Element; current = current.parentElement) {
    if ((isDialogSurface(current) || isCookieConsentSurface(current)) && isVisible(current)) return current;
  }
  return null;
}

function dialogFingerprint(dialog) {
  const rect = dialog.getBoundingClientRect();
  const identity = [
    dialog.tagName,
    dialog.getAttribute('role'),
    dialog.getAttribute('aria-modal'),
    dialog.getAttribute('aria-label'),
    dialog.getAttribute('aria-labelledby'),
    dialog.id,
    dialog.getAttribute('data-modal'),
    dialog.getAttribute('data-dialog')
  ].join('\u001f');
  return [
    identity,
    Math.round((Number(rect.left) || 0) / 16),
    Math.round((Number(rect.top) || 0) / 16),
    Math.round((Number(rect.width) || 0) / 16),
    Math.round((Number(rect.height) || 0) / 16)
  ].join('\u001f');
}

function isModalScrollableElement(element, dialog) {
  if (!element || modalForElement(element) !== dialog) return false;
  const overflow = Math.max(0, Number(element.scrollHeight) - Number(element.clientHeight));
  if (overflow < 4) return false;
  const overflowY = typeof getComputedStyle === 'function' ? getComputedStyle(element).overflowY : '';
  return !overflowY || /auto|scroll|overlay/i.test(overflowY);
}

function isLargeModalScroller(element, dialog) {
  if (!isModalScrollableElement(element, dialog)) return false;
  const dialogRect = dialog.getBoundingClientRect();
  const dialogHeight = Number(dialogRect.height) || 0;
  const viewportHeight = Math.max(MODAL_SCROLL_MIN_VIEWPORT, Number(window.innerHeight) || 0);
  if (
    dialogHeight < viewportHeight * MODAL_SCROLL_MIN_DIALOG_RATIO ||
    element.clientHeight < viewportHeight * MODAL_SCROLL_MIN_SCROLLER_RATIO
  ) {
    return false;
  }
  const overflow = Math.max(0, Number(element.scrollHeight) - Number(element.clientHeight));
  return (
    overflow >= Math.max(MODAL_SCROLL_MIN_OVERFLOW, element.clientHeight * 0.35)
  );
}

function modalElements(dialog) {
  const descendants = typeof dialog?.querySelectorAll === 'function' ? dialog.querySelectorAll('*') : [];
  return [dialog, ...descendants];
}

function modalScrollContainer(dialog) {
  return modalElements(dialog).find((element) => isLargeModalScroller(element, dialog)) || null;
}

function hasModalScrollbar(dialog) {
  return modalElements(dialog).some((element) => isModalScrollableElement(element, dialog));
}

function modalCaptureOptions(dialog) {
  if (!dialog || !isVisible(dialog)) return undefined;
  const rect = dialog.getBoundingClientRect();
  const viewportWidth = Math.round(Number(window.innerWidth) || 0);
  const viewportHeight = Math.round(Number(window.innerHeight) || 0);
  const width = Math.round(Number(rect.width) || 0);
  const height = Math.round(Number(rect.height) || 0);
  if (viewportWidth < 2 || viewportHeight < 2 || width < 2 || height < 2) return undefined;
  return {
    modal: {
      left: Math.round(Number(rect.left) || 0),
      top: Math.round(Number(rect.top) || 0),
      width,
      height,
      viewportWidth,
      viewportHeight,
      // A consent banner is part of the page state, not a stand-alone dialog. Preserve the full
      // viewport so the banner and the page it affects appear together in one evidence image.
      compact: !isCookieConsentSurface(dialog) && !hasModalScrollbar(dialog)
    }
  };
}

function dialogText(dialog) {
  return String(dialog?.innerText ?? dialog?.textContent ?? '').replace(/\s+/g, ' ').trim();
}

// A modal click is evidence of the control being pressed, so it is recorded as the modal looked at
// the click. Waiting for the page to settle showed the modal already closed, with the marker over
// empty space. If the same modal stays open and its content changes (a wizard step, a validation
// message), that result is recorded afterwards as its own step.
async function requestModalClickCapture(label, dialog, actionAt) {
  const textAtClick = dialogText(dialog);
  requestCapture('modal-click', label, modalCaptureOptions(dialog), actionAt);
  const deadline = Date.now() + SETTLE_MAX_WAIT_MS;
  await waitForQuiet(SETTLE_QUIET_MS, SETTLE_MAX_WAIT_MS);
  while (looksBusy() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  // A different or closed modal is already captured by scanForDialogs() or by the next action.
  if (activeModal() !== dialog || !isVisible(dialog)) return;
  const textNow = dialogText(dialog);
  if (!textNow || textNow === textAtClick) return;
  requestCapture('message-shown', `${label}: ${textNow}`.slice(0, 120), modalCaptureOptions(dialog), Date.now());
}

async function requestModalActionAfterSettle(reason, label, sourceDialog, actionAt) {
  const entry = trackSettledCapture(reason, label, actionAt);
  const deadline = Date.now() + SETTLE_MAX_WAIT_MS;
  await waitForQuiet(SETTLE_QUIET_MS, SETTLE_MAX_WAIT_MS);
  while (looksBusy() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  if (!finishSettledCapture(entry)) return;

  const dialog = activeModal();
  // Opening a different modal is already captured by scanForDialogs().
  if (dialog && dialog !== sourceDialog) return;
  requestCapture(reason, label, dialog ? modalCaptureOptions(dialog) : undefined, actionAt);
}

// A modal can be opened by a control we do not recognise, so watch for the dialog itself appearing.
function scanForDialogs() {
  const actionAt = Date.now();
  clearTimeout(dialogTimer);
  dialogTimer = setTimeout(() => {
    dialogTimer = 0;
    const previousCookieConsentSurfaces = cookieConsentSurfaces;
    cookieConsentSurfaces = collectCookieConsentSurfaces();
    const dialogs = visibleDialogs();
    for (const dialog of [...new Set([
      ...document.querySelectorAll(DIALOG_SELECTOR),
      ...previousCookieConsentSurfaces,
      ...cookieConsentSurfaces
    ])]) {
      if (!isVisible(dialog)) capturedDialogs.delete(dialog);
    }
    const dialog = dialogs.at(-1);
    if (!dialog) {
      activeDialogFingerprint = null;
      return;
    }
    const fingerprint = dialogFingerprint(dialog);
    if (capturedDialogs.has(dialog)) {
      activeDialogFingerprint = fingerprint;
      return;
    }
    if (activeDialogFingerprint === fingerprint) {
      capturedDialogs.add(dialog);
      return;
    }
    capturedDialogs.add(dialog);
    activeDialogFingerprint = fingerprint;
    requestCapture('dialog-opened', describe(dialog), modalCaptureOptions(dialog), actionAt);
  }, 350);
}

new MutationObserver(scanForDialogs).observe(document.documentElement, {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ['open', 'hidden', 'aria-hidden', 'aria-modal', 'role', 'class', 'id', 'aria-label', 'style']
});
scanForDialogs();

function clickPathElements(event) {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  const elements = [];
  for (const candidate of [event.target, ...path]) {
    const element = candidate instanceof Element
      ? candidate
      : candidate?.parentElement instanceof Element
        ? candidate.parentElement
        : null;
    if (element && !elements.includes(element)) elements.push(element);
  }
  return elements;
}

// JShotz's own in-page controls (share banner, floating clipboard button) are not part of the flow.
const JSHOTZ_OVERLAY_IDS = new Set(['jshotz-screen-share-alert', 'jshotz-page-clipboard']);

function isJShotzOverlayEvent(event) {
  const path = typeof event?.composedPath === 'function' ? event.composedPath() : [event?.target];
  return path.some((node) => node instanceof Element && JSHOTZ_OVERLAY_IDS.has(node.id));
}

function closestClickTarget(event, selector) {
  for (const element of clickPathElements(event)) {
    const match = element.closest?.(selector);
    if (match) return match;
  }
  return null;
}

// Frameworks wire actions to elements without semantic markup, e.g. <a>Resend security code</a>
// with a script click handler and no href. Treat such an element as a control when it is an
// anchor, has an inline handler, or is focusable and shows a pointer cursor - but never a large
// text container, which a stray click on would otherwise turn into a step.
const SCRIPTED_CONTROL_SELECTOR = 'a, [onclick], [tabindex]:not([tabindex="-1"])';
const SCRIPTED_CONTROL_MAX_TEXT = 120;

function closestScriptedControl(event) {
  const start = clickPathElements(event)[0];
  for (let element = start; element; element = element.parentElement || element.getRootNode?.()?.host || null) {
    if (element === document.body || element === document.documentElement) break;
    if (!element.matches?.(SCRIPTED_CONTROL_SELECTOR)) continue;
    const text = String(element.textContent ?? element.innerText ?? '').replace(/\s+/g, ' ').trim();
    if (text.length > SCRIPTED_CONTROL_MAX_TEXT) return null;
    if (element.tagName === 'A' || element.hasAttribute('onclick')) return element;
    const cursor = typeof getComputedStyle === 'function' ? getComputedStyle(element).cursor : '';
    if (cursor === 'pointer') return element;
  }
  return null;
}

function linkCaptureOptions(link, dialog, event) {
  const options = dialog ? modalCaptureOptions(dialog) || {} : {};
  const target = String(link.getAttribute?.('target') || '').trim().toLowerCase();
  const opensNewTab =
    !link.hasAttribute?.('download') &&
    (target && target !== '_self' || event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey);
  if (opensNewTab) options.opensNewTab = true;
  return options;
}

function isNavigationalLink(link) {
  const href = String(link.getAttribute?.('href') || '').trim();
  if (!href && link.getAttribute?.('role') === 'link') return true;
  if (!href || href === '#' || /^javascript:/i.test(href)) return false;
  const currentUrl = String(window.location?.href || '');
  const destination = String(link.href || href);
  return !currentUrl || (destination !== currentUrl && destination !== `${currentUrl}#`);
}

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

function requestOutputDialog(mode) {
  sendRuntimeMessage({ type: 'OPEN_OUTPUT_DIALOG', mode });
}

// The first interaction on a freshly loaded page tells the background the page is on screen, so a
// pending page-load shot is taken now instead of after the user's typing/clicks change the page.
let userInputReportedUrl = '';
function reportFirstUserInput(event) {
  const pageUrl = String(window.location?.href || '');
  if (userInputReportedUrl === pageUrl || !event.isTrusted || isJShotzOverlayEvent(event)) return;
  userInputReportedUrl = pageUrl;
  sendRuntimeMessage({ type: 'USER_INPUT_STARTED', input: event.type, pageUrl });
}
for (const type of ['pointerdown', 'mousedown', 'touchstart', 'keydown', 'wheel']) {
  window.addEventListener(type, reportFirstUserInput, { capture: true, passive: true });
}

window.addEventListener(
  'keydown',
  (event) => {
    if (isSaveAndOpenLocationShortcut(event)) {
      preventShortcut(event);
      if (!event.repeat) requestOutputDialog('final');
      return;
    }
    if (isCheckpointSaveShortcut(event)) {
      preventShortcut(event);
      if (!event.repeat) requestOutputDialog('checkpoint');
      return;
    }
    if (isSaveAndStopShortcut(event)) {
      preventShortcut(event);
      if (!event.repeat) requestOutputDialog('final');
    }
  },
  true
);

// Asks the recorder for a picture of the page the moment a pointer goes down inside a dialog: the
// click that follows often closes the dialog before a picture requested by the click can be taken.
let lastPreClickGrabAt = 0;

window.addEventListener(
  'pointerdown',
  (event) => {
    if (!event.isTrusted || isJShotzOverlayEvent(event)) return;
    const target = clickPathElements(event)[0];
    if (!target || !modalForElement(target)) return;
    const now = Date.now();
    if (now - lastPreClickGrabAt < 400) return;
    lastPreClickGrabAt = now;
    sendRuntimeMessage({ type: 'PRE_CLICK_GRAB', pageUrl: String(window.location?.href || '') });
  },
  { capture: true, passive: true }
);

// Capture phase so we still see the click even if the handler stops propagation.
window.addEventListener(
  'click',
  (event) => {
    if (isJShotzOverlayEvent(event)) return;
    reportPageVisualActivity();
    const target = clickPathElements(event)[0];
    if (!target) return;
    const actionAt = Date.now();
    const openDialog = blockingModal();

    // Links can start unloading the document before a delayed settled-click capture gets sent.
    // Record their intent immediately; the normal navigation listener still records the result.
    const link = closestClickTarget(event, LINK_SELECTOR);
    if (link) {
      const dialog = modalForElement(link);
      const linkLabel = describe(link);
      const options = linkCaptureOptions(link, dialog, event);
      if (options.opensNewTab || isNavigationalLink(link)) {
        traceClick(dialog ? 'modal-link' : 'link', linkLabel, link);
        requestCapture(dialog ? 'modal-link' : 'link', linkLabel, options, actionAt);
      } else if (dialog) {
        traceClick('modal-link-action', linkLabel, link);
        requestModalActionAfterSettle('modal-link-action', linkLabel, dialog, actionAt);
      } else {
        traceClick('link-action', linkLabel, link);
        requestCaptureAfterSettle('link-action', linkLabel, actionAt).then(watchForActionMessage);
      }
      return;
    }

    // A picker may be explored with many clicks and scrolls. Keep only the committed value.
    const option = closestClickTarget(event, OPTION_SELECTOR);
    if (option) {
      const dialog = modalForElement(option) || openDialog;
      traceClick(dialog ? 'modal-selection' : 'selection', describe(option), option);
      if (dialog) {
        requestModalActionAfterSettle('modal-selection', describe(option), dialog, actionAt);
      } else {
        requestCapture('selection', describe(option), undefined, actionAt);
      }
      return;
    }

    const list = closestClickTarget(event, LIST_SELECTOR);
    if (list) {
      traceClick('ignored-list', describe(list), list);
      return;
    }

    const dialog = modalForElement(target);
    const trigger = closestClickTarget(event, INTERACTIVE_SELECTOR) || closestScriptedControl(event);
    if (!trigger) {
      traceClick(openDialog && !dialog ? 'ignored-dialog-backdrop' : 'ignored-not-interactive', describe(target), target);
      return;
    }
    // A real modal's backdrop intercepts page clicks (ignored above). A control outside the dialog
    // that still received the click is uncovered, e.g. a stale or non-modal panel matched as a
    // dialog, so the click is a genuine page action and must not be dropped.

    const triggerLabel = describe(trigger);
    if (EXIT_ACTION_PATTERN.test(triggerLabel)) {
      traceClick('exit-click', triggerLabel, trigger);
      requestCapture(dialog ? 'modal-click' : 'click', triggerLabel, dialog ? modalCaptureOptions(dialog) : undefined, actionAt);
      return;
    }

    if (trigger instanceof HTMLInputElement && (trigger.type === 'checkbox' || trigger.type === 'radio')) {
      traceClick('ignored-checkbox', triggerLabel, trigger);
      return;
    }

    const toggleRole = trigger.getAttribute?.('role');
    if (toggleRole === 'checkbox' || toggleRole === 'radio' || toggleRole === 'switch') {
      traceClick('toggle', triggerLabel, trigger);
      setTimeout(() => {
        const state = trigger.getAttribute('aria-checked') === 'true' ? 'checked' : 'unchecked';
        requestCapture(
          dialog ? 'modal-toggle' : 'toggle',
          `${describe(trigger)} = ${state}`.slice(0, 80),
          dialog ? modalCaptureOptions(dialog) : undefined,
          actionAt
        );
      }, 0);
      return;
    }

    const opensList = trigger.hasAttribute('aria-haspopup') || trigger.hasAttribute('aria-expanded');
    if (opensList) {
      traceClick('ignored-opens-list', triggerLabel, trigger);
      return;
    }

    if (dialog) {
      traceClick('modal-click', triggerLabel, trigger);
      requestModalClickCapture(describe(trigger), dialog, actionAt);
      return;
    }

    traceClick('click', triggerLabel, trigger);
    // The step is evidence of the control being clicked, so capture the screen as it was at the
    // click. Waiting for the result would date the frame after any action the user takes next, and
    // the screen it settles into is already recorded by that next step.
    requestClickCapture(describe(trigger), actionAt);
    watchForActionMessage();
  },
  true
);

// Most of a screenful of scrolling is one new thing to see, so capture whenever the user has
// travelled that far and paused, and again when they land at the end. Capture phase because scroll
// events from inner panes do not bubble.
const SCROLL_STEP_RATIO = 0.6;
const SCROLL_END_SLACK = 4;
const SCROLL_MIN_TRAVEL = 40;
const SCROLL_CONTINUOUS_RATIO = 0.95;

document.addEventListener(
  'scroll',
  (event) => {
    reportPageVisualActivity();
    const actionAt = Date.now();
    // A scroll that follows typing (not one the typing itself caused) moves the field out from under
    // the picture, so the pending edit is recorded first.
    if (pendingEdit && actionAt - pendingEdit.inputAt > EDIT_SCROLL_QUIET_MS) {
      flushPendingEdit({ keepScrollGate: true });
    }
    const target = event.target;
    const isDocument = target === document || target === document.documentElement || target === document.body;
    const scroller = isDocument ? document.documentElement : target;
    if (!isDocument && !(scroller instanceof Element)) return;

    // Listbox/menu scrolling is browsing choices, not a recordable page transition. Some controls
    // virtualize long lists, so this must be checked against the scroller and its ancestors.
    if (!isDocument && scroller.closest(LIST_SELECTOR)) {
      clearTimeout(scrollTimer);
      scrollTimer = 0;
      scrollAnchors.set(scroller, scroller.scrollTop);
      return;
    }

    const openDialog = blockingModal();
    const dialog = isDocument ? null : modalForElement(scroller);
    const modalScroller = dialog && dialog === openDialog && isLargeModalScroller(scroller, dialog);
    if (openDialog && !modalScroller) {
      clearTimeout(scrollTimer);
      scrollTimer = 0;
      if (!isDocument) scrollAnchors.set(scroller, scroller.scrollTop);
      return;
    }

    const position = isDocument ? window.scrollY : scroller.scrollTop;
    const screenful = isDocument ? window.innerHeight : scroller.clientHeight;
    if (screenful < 200) return;

    const key = isDocument ? document.documentElement : scroller;
    if (!scrollAnchors.has(key)) scrollAnchors.set(key, position);
    if (fullPageCaptureActive || (!modalScroller && Date.now() < suppressScrollUntil)) {
      scrollAnchors.set(key, position);
      return;
    }

    const travelled = Math.abs(position - scrollAnchors.get(key));
    const limit = isDocument
      ? Math.max(document.documentElement.scrollHeight - window.innerHeight, 1)
      : Math.max(scroller.scrollHeight - scroller.clientHeight, 1);
    const atEnd = position >= limit - SCROLL_END_SLACK;

    if (travelled < screenful * SCROLL_STEP_RATIO && !(atEnd && travelled >= SCROLL_MIN_TRAVEL)) return;

    const scrollLabel = (offset) =>
      offset >= limit - SCROLL_END_SLACK ? 'end of page' : `${Math.round((offset / limit) * 100)}% down`;
    const sendScroll = (offset, at) => {
      const label = scrollLabel(offset);
      requestCapture(
        modalScroller ? 'modal-scrolled' : 'scrolled',
        modalScroller ? `${describe(dialog)} ${label}` : label,
        modalScroller ? modalCaptureOptions(dialog) : undefined,
        at
      );
    };

    // Waiting for a pause would let one long continuous scroll skip straight to where it stopped,
    // losing every screenful in between. Once a whole screenful has passed, record it now.
    if (scrollTimer && travelled >= screenful * SCROLL_CONTINUOUS_RATIO && !atEnd) {
      clearTimeout(scrollTimer);
      scrollTimer = 0;
      scrollAnchors.set(key, position);
      sendScroll(position, actionAt);
      return;
    }

    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      scrollTimer = 0;
      const currentModal = blockingModal();
      if (modalScroller ? currentModal !== dialog : currentModal) return;
      const settled = isDocument ? window.scrollY : scroller.scrollTop;
      scrollAnchors.set(key, settled);
      sendScroll(settled, actionAt);
    }, 450);
  },
  true
);

// Native <select> options never fire click events, so the selection arrives as a change.
window.addEventListener(
  'change',
  (event) => {
    reportPageVisualActivity();
    const actionAt = Date.now();
    const element = event.target;
    const openDialog = blockingModal();
    const dialog = modalForElement(element);
    if (openDialog && !dialog) return;
    rememberActionElement(element);
    if (element instanceof HTMLSelectElement) {
      const chosen = element.options[element.selectedIndex]?.text ?? element.value;
      requestCapture(
        dialog ? 'modal-selection' : 'selection',
        `${describe(element)} = ${chosen}`.slice(0, 80),
        dialog ? modalCaptureOptions(dialog) : undefined,
        actionAt
      );
      return;
    }

    if (element instanceof HTMLInputElement && (element.type === 'checkbox' || element.type === 'radio')) {
      const state = element.checked ? 'checked' : 'unchecked';
      requestCapture(
        dialog ? 'modal-toggle' : 'toggle',
        `${describe(element)} = ${state}`.slice(0, 80),
        dialog ? modalCaptureOptions(dialog) : undefined,
        actionAt
      );
    }
  },
  true
);

// The element an event really came from: a field inside a shadow root or a custom component is
// reported to window listeners as its host, which is not an input.
function eventTarget(event) {
  const path = typeof event?.composedPath === 'function' ? event.composedPath() : [];
  return path[0] instanceof Element ? path[0] : event?.target;
}

function isTextEditable(element) {
  return (
    (element instanceof HTMLInputElement && element.type !== 'checkbox' && element.type !== 'radio') ||
    element instanceof HTMLTextAreaElement ||
    Boolean(element?.isContentEditable)
  );
}

function fieldValue(element) {
  return element?.isContentEditable ? String(element.textContent ?? '') : String(element?.value ?? '');
}

// Records why an edit was not turned into a step, so a missing field edit can be explained from the
// debug log. Capped per page so a noisy page cannot flood it.
let editTraceCount = 0;
function traceEdit(decision, element) {
  if (editTraceCount >= 20) return;
  editTraceCount += 1;
  sendRuntimeMessage({
    type: 'EDIT_TRACE',
    decision,
    tag: element?.tagName ? element.tagName.toLowerCase() : '',
    inputType: String(element?.type || ''),
    pageUrl: String(window.location?.href || '')
  });
}

window.addEventListener(
  'input',
  (event) => {
    reportPageVisualActivity();
    const element = eventTarget(event);
    if (isTextEditable(element)) requestEditCapture(element, Date.now());
    else if (event.isTrusted && element instanceof Element) traceEdit('ignored-not-text-field', element);
  },
  true
);

// A value can change without an input event (script-filled fields, some autofill). The value when
// the field was focused is compared with the value when it was left, and a change that no input event
// reported is recorded as an edit.
const focusValues = new WeakMap();
const editedSinceFocus = new WeakSet();

window.addEventListener(
  'focusin',
  (event) => {
    const element = eventTarget(event);
    if (!isTextEditable(element)) return;
    focusValues.set(element, fieldValue(element));
    editedSinceFocus.delete(element);
  },
  true
);

document.addEventListener('selectionchange', requestSelectionCapture, true);
window.addEventListener('select', requestSelectionCapture, true);

// Leaving the field, or moving the page, ends the edit: record it before the screen changes.
const EDIT_LEAVING_KEYS = new Set(['Tab', 'Enter', 'PageUp', 'PageDown']);
const EDIT_SCROLL_QUIET_MS = 150;

function flushEditWhenPointerLeaves(event) {
  if (!pendingEdit || isJShotzOverlayEvent(event)) return;
  const target = eventTarget(event);
  if (target instanceof Element && (target === pendingEdit.element || pendingEdit.element.contains?.(target))) return;
  flushPendingEdit();
}

window.addEventListener('pointerdown', flushEditWhenPointerLeaves, { capture: true, passive: true });
window.addEventListener('mousedown', flushEditWhenPointerLeaves, { capture: true, passive: true });
window.addEventListener('wheel', () => flushPendingEdit({ keepScrollGate: true }), { capture: true, passive: true });
window.addEventListener(
  'keydown',
  (event) => {
    if (pendingEdit && EDIT_LEAVING_KEYS.has(event.key)) flushPendingEdit({ keepScrollGate: event.key !== 'Enter' });
  },
  { capture: true, passive: true }
);
window.addEventListener(
  'focusout',
  (event) => {
    const element = eventTarget(event);
    if (pendingEdit && element === pendingEdit.element) flushPendingEdit();
    if (!isTextEditable(element) || !focusValues.has(element)) return;
    const valueWhenFocused = focusValues.get(element);
    focusValues.delete(element);
    if (editedSinceFocus.has(element) || fieldValue(element) === valueWhenFocused) return;
    requestEditCapture(element, Date.now());
    flushPendingEdit();
  },
  true
);

// page-hook.js runs in the MAIN world and can only reach the extension through postMessage.
window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  if (event.data?.source === 'flow-recorder-api') {
    sendRuntimeMessage({ type: 'API_CAPTURE', detail: event.data.detail });
  } else if (event.data?.source === 'flow-recorder-diagnostic' &&
      document.documentElement.getAttribute('data-jshotz-diagnostics') === '1') {
    sendRuntimeMessage({ type: 'BROWSER_DIAGNOSTIC', detail: event.data.detail });
  }
});

if (document.documentElement.hasAttribute('data-flow-recorder-hook')) {
  sendRuntimeMessage({ type: 'API_HOOK_READY' });
}

const FULL_PAGE_PROGRESS_ID = 'jshotz-full-page-progress';
const FULL_PAGE_PROGRESS_STYLE_ID = 'jshotz-full-page-progress-style';

function fullPageProgressElement() {
  let panel = document.getElementById(FULL_PAGE_PROGRESS_ID);
  if (panel) {
    panel.progressLabel ||= panel.querySelector('.jshotz-progress-label');
    panel.progressPercent ||= panel.querySelector('.jshotz-progress-percent');
    panel.progressBar ||= panel.querySelector('.jshotz-progress-bar');
    return panel;
  }

  if (!document.getElementById(FULL_PAGE_PROGRESS_STYLE_ID)) {
    const style = document.createElement('style');
    style.id = FULL_PAGE_PROGRESS_STYLE_ID;
    style.textContent = `
      #${FULL_PAGE_PROGRESS_ID}{position:fixed;top:16px;right:16px;z-index:2147483647;width:260px;padding:10px 12px;border:1px solid rgba(255,255,255,.26);border-radius:6px;background:rgba(17,24,39,.94);box-shadow:0 5px 18px rgba(0,0,0,.35);color:#fff;font:600 13px/1.35 "Segoe UI",sans-serif;pointer-events:none}
      #${FULL_PAGE_PROGRESS_ID} .jshotz-progress-head{display:flex;align-items:center;justify-content:space-between;gap:12px}
      #${FULL_PAGE_PROGRESS_ID} .jshotz-progress-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      #${FULL_PAGE_PROGRESS_ID} .jshotz-progress-percent{color:#fecaca;font-variant-numeric:tabular-nums}
      #${FULL_PAGE_PROGRESS_ID} .jshotz-progress-track{height:5px;margin-top:8px;overflow:hidden;border-radius:3px;background:rgba(255,255,255,.2)}
      #${FULL_PAGE_PROGRESS_ID} .jshotz-progress-bar{width:0;height:100%;border-radius:inherit;background:#dc2626;transition:width .28s ease;animation:jshotz-progress-pulse 1.1s ease-in-out infinite}
      @keyframes jshotz-progress-pulse{50%{opacity:.62}}
    `;
    document.documentElement.append(style);
  }

  panel = document.createElement('div');
  panel.id = FULL_PAGE_PROGRESS_ID;
  panel.setAttribute('role', 'status');
  panel.setAttribute('aria-live', 'polite');
  panel.innerHTML = '<div class="jshotz-progress-head"><span class="jshotz-progress-label"></span><span class="jshotz-progress-percent"></span></div><div class="jshotz-progress-track"><div class="jshotz-progress-bar"></div></div>';
  panel.progressLabel = panel.querySelector('.jshotz-progress-label');
  panel.progressPercent = panel.querySelector('.jshotz-progress-percent');
  panel.progressBar = panel.querySelector('.jshotz-progress-bar');
  document.documentElement.append(panel);
  return panel;
}

function showFullPageProgress(progress) {
  fullPageCaptureActive = true;
  const panel = fullPageProgressElement();
  const percent = Math.max(0, Math.min(100, Number(progress?.percent) || 0));
  panel.progressLabel.textContent = progress?.label || 'Capturing full page';
  panel.progressPercent.textContent = `${percent}%`;
  panel.progressBar.style.width = `${percent}%`;
  panel.style.visibility = 'visible';
}

async function setFullPageProgressVisibility(hidden) {
  const panel = document.getElementById(FULL_PAGE_PROGRESS_ID);
  if (!panel) return;
  panel.style.visibility = hidden ? 'hidden' : 'visible';
  panel.style.display = hidden ? 'none' : '';
  if (hidden) {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }
}

function clearFullPageProgress() {
  fullPageCaptureActive = false;
  suppressScrollUntil = Date.now() + 1200;
  document.getElementById(FULL_PAGE_PROGRESS_ID)?.remove();
  document.getElementById(FULL_PAGE_PROGRESS_STYLE_ID)?.remove();
}

const SCREEN_ALERT_ID = 'jshotz-screen-share-alert';
const SCREEN_ALERT_LIFETIME_MS = 20000;
let screenAlertTimer = 0;

function removeScreenShareAlert() {
  clearTimeout(screenAlertTimer);
  screenAlertTimer = 0;
  document.getElementById(SCREEN_ALERT_ID)?.remove();
}

// A reminder in the recorded page itself: the sharing helper window can sit behind the browser.
// The banner lives in a shadow root so the page's own CSS cannot restyle its text or buttons.
function showScreenShareAlert(text) {
  if (window !== window.top) return;
  let banner = document.getElementById(SCREEN_ALERT_ID);
  if (!banner || !banner.jshotzLabel) {
    banner?.remove();
    banner = document.createElement('div');
    banner.id = SCREEN_ALERT_ID;
    banner.style.cssText = 'all:initial;position:fixed;top:0;left:50%;transform:translateX(-50%);' +
      'z-index:2147483647;display:flex';
    const root = banner.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      .bar { display:flex; align-items:center; gap:14px; box-sizing:border-box; width:min(820px,96vw); padding:12px 14px 12px 16px;
        border-radius:0 0 14px 14px; border:1px solid rgba(255,255,255,.14); border-top:0;
        background:linear-gradient(135deg,#0f172a 0%,#1e3a8a 60%,#4338ca 100%);
        box-shadow:0 10px 30px rgba(15,23,42,.45); font:500 13px/1.45 "Segoe UI",Arial,sans-serif; color:#fff; }
      .icon { flex:none; display:grid; place-items:center; width:34px; height:34px; border-radius:50%;
        background:rgba(251,191,36,.18); color:#fbbf24; font-size:18px; }
      .body { flex:1 1 auto; min-width:0; }
      .title { display:block; color:#fbbf24; font-weight:800; font-size:11px; letter-spacing:.08em; text-transform:uppercase; }
      .text { display:block; color:#fff; font-weight:600; }
      .actions { flex:none; display:flex; flex-wrap:wrap; justify-content:flex-end; gap:8px; }
      button { padding:8px 14px; border:0; border-radius:999px; cursor:pointer; font:700 12.5px "Segoe UI",Arial,sans-serif;
        transition:transform .12s ease, filter .12s ease; white-space:nowrap; }
      button:hover { transform:translateY(-1px); filter:brightness(1.08); }
      button:focus-visible { outline:2px solid #fff; outline-offset:2px; }
      .view { background:linear-gradient(135deg,#10b981,#059669); color:#fff; box-shadow:0 2px 8px rgba(16,185,129,.45); }
      .share { background:#fbbf24; color:#1f2937; }
      .close { padding:4px 9px; background:transparent; color:#cbd5e1; font-size:16px; line-height:1; }
      .close:hover { color:#fff; background:rgba(255,255,255,.12); }`;
    const bar = document.createElement('div');
    bar.className = 'bar';
    bar.setAttribute('role', 'alert');
    const icon = document.createElement('span');
    icon.className = 'icon';
    icon.textContent = '\u26A0';
    const body = document.createElement('div');
    body.className = 'body';
    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = 'JShotz \u00B7 Screen sharing needed';
    const label = document.createElement('span');
    label.className = 'text';
    body.append(title, label);
    const actions = document.createElement('div');
    actions.className = 'actions';
    const continueView = document.createElement('button');
    continueView.type = 'button';
    continueView.className = 'view';
    continueView.textContent = 'Capture this window + DevTools';
    continueView.title = 'Use this browser window (the page and its DevTools) as the screen JShotz records';
    continueView.addEventListener('click', () => {
      removeScreenShareAlert();
      sendRuntimeMessage({ type: 'SCREEN_SHARE_CONTINUE_TAB' });
    });
    const share = document.createElement('button');
    share.type = 'button';
    share.className = 'share';
    share.textContent = 'Choose screen\u2026';
    share.title = 'Open the JShotz sharing helper to pick an entire screen or another window';
    share.addEventListener('click', () => sendRuntimeMessage({ type: 'SCREEN_SHARE_ALERT_ACTION' }));
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'close';
    close.textContent = '\u00D7';
    close.title = 'Hide this reminder';
    close.setAttribute('aria-label', 'Hide this reminder');
    close.addEventListener('click', removeScreenShareAlert);
    actions.append(continueView, share, close);
    bar.append(icon, body, actions);
    root.append(style, bar);
    banner.jshotzLabel = label;
    document.documentElement.append(banner);
  }
  banner.jshotzLabel.textContent =
    String(text || 'Screen sharing needs to be selected again.').replace(/^JShotz:\s*/, '').slice(0, 220);
  clearTimeout(screenAlertTimer);
  screenAlertTimer = setTimeout(removeScreenShareAlert, SCREEN_ALERT_LIFETIME_MS);
}

// A floating button that adds the clipboard image to the flow without opening the popup.
const PAGE_CLIPBOARD_ID = 'jshotz-page-clipboard';
let pageClipboardWanted = false;
let pageClipboardHiddenForCapture = false;
let pageClipboardBusy = false;

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('Could not read the clipboard image.'));
    reader.readAsDataURL(blob);
  });
}

function pageClipboardToast(host, text, tone) {
  const toast = host.jshotzToast;
  toast.textContent = text;
  toast.className = `toast ${tone}`;
  clearTimeout(host.jshotzToastTimer);
  host.jshotzToastTimer = setTimeout(() => { toast.className = 'toast'; }, 3500);
}

async function pastePageClipboard(host) {
  if (pageClipboardBusy) return;
  pageClipboardBusy = true;
  host.jshotzButton.disabled = true;
  try {
    // The read must start inside the click so the browser treats it as a user gesture.
    if (typeof navigator.clipboard?.read !== 'function') throw new Error('This browser cannot read clipboard images.');
    const items = await navigator.clipboard.read();
    const item = items.find((entry) => entry.types.some((type) => /^image\/(png|jpeg|webp)$/.test(type)));
    const type = item?.types.find((entry) => /^image\/(png|jpeg|webp)$/.test(entry));
    if (!item || !type) throw new Error('No screenshot on the clipboard. Copy an image first.');
    const dataUrl = await blobToDataUrl(await item.getType(type));
    const result = await chrome.runtime.sendMessage({ type: 'CAPTURE_CLIPBOARD_FROM_PAGE', dataUrl });
    if (!result?.ok) throw new Error(result?.error || 'JShotz did not accept the screenshot.');
    pageClipboardToast(host, 'Clipboard screenshot added to the flow', 'ok');
  } catch (error) {
    const message = error?.name === 'NotAllowedError'
      ? 'Clipboard access was blocked. Allow clipboard access for this site, then try again.'
      : String(error?.message || error);
    pageClipboardToast(host, message, 'error');
  } finally {
    pageClipboardBusy = false;
    host.jshotzButton.disabled = false;
  }
}

async function capturePageCamera(host) {
  if (pageClipboardBusy) return;
  pageClipboardBusy = true;
  host.jshotzButton.disabled = true;
  host.jshotzCamera.disabled = true;
  try {
    const result = await chrome.runtime.sendMessage({ type: 'CAPTURE_CAMERA_FROM_PAGE' });
    if (!result?.ok) throw new Error(result?.error || 'JShotz could not capture the screen.');
    pageClipboardToast(host, 'Screenshot added to the flow', 'ok');
  } catch (error) {
    pageClipboardToast(host, String(error?.message || error), 'error');
  } finally {
    pageClipboardBusy = false;
    host.jshotzButton.disabled = false;
    host.jshotzCamera.disabled = false;
  }
}

function ensurePageClipboardButton() {
  let host = document.getElementById(PAGE_CLIPBOARD_ID);
  if (host?.jshotzButton) return host;
  host?.remove();
  host = document.createElement('div');
  host.id = PAGE_CLIPBOARD_ID;
  // Docked to the middle of the right edge, clear of page footers and the bottom-right chat widgets.
  host.style.cssText = 'all:initial;position:fixed;right:0;top:50%;transform:translateY(-50%);z-index:2147483646;display:block';
  const root = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = `
    .wrap { position:relative; display:flex; flex-direction:column; align-items:stretch; gap:8px; font:600 13px/1.3 -apple-system,"Segoe UI",Arial,sans-serif; }
    button { display:flex; align-items:center; gap:8px; padding:10px 14px 10px 16px; border:0; border-radius:14px 0 0 14px; cursor:pointer;
      color:#fff; font:600 13px -apple-system,"Segoe UI",Arial,sans-serif; letter-spacing:.1px;
      background:linear-gradient(180deg,#9f1239,#4c0519); box-shadow:0 6px 18px rgba(76,5,25,.45), inset 0 1px 0 rgba(255,255,255,.22);
      opacity:.94; transition:transform .12s ease, opacity .12s ease; }
    button.camera { background:linear-gradient(180deg,#0d9488,#134e4a); box-shadow:0 6px 18px rgba(19,78,74,.45), inset 0 1px 0 rgba(255,255,255,.22); }
    button:hover { opacity:1; transform:translateX(-3px); }
    button:active { transform:translateX(-3px) scale(.97); }
    button:focus-visible { outline:2px solid #fff; outline-offset:2px; }
    button:disabled { cursor:progress; opacity:.6; transform:none; }
    .toast { display:none; position:absolute; right:calc(100% + 10px); top:50%; transform:translateY(-50%); width:max-content; max-width:280px; padding:8px 12px; border-radius:10px; color:#fff; box-shadow:0 4px 14px rgba(0,0,0,.3); }
    .toast.ok { display:block; background:#047857; }
    .toast.error { display:block; background:#b91c1c; }`;
  const wrap = document.createElement('div');
  wrap.className = 'wrap';
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.setAttribute('role', 'status');
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = '\uD83D\uDCCB Paste screenshot';
  button.title = 'JShotz: add the image on your clipboard to the recorded flow';
  button.addEventListener('click', () => pastePageClipboard(host));
  const camera = document.createElement('button');
  camera.type = 'button';
  camera.className = 'camera';
  camera.textContent = '\uD83D\uDCF7 Capture screen';
  camera.title = 'JShotz: capture the visible screen into the recorded flow';
  camera.addEventListener('click', () => capturePageCamera(host));
  wrap.append(toast, button, camera);
  root.append(style, wrap);
  host.jshotzButton = button;
  host.jshotzCamera = camera;
  host.jshotzToast = toast;
  document.documentElement.append(host);
  return host;
}

function renderPageClipboardButton() {
  if (window !== window.top) return;
  if (!pageClipboardWanted) {
    document.getElementById(PAGE_CLIPBOARD_ID)?.remove();
    return;
  }
  const host = ensurePageClipboardButton();
  host.style.display = pageClipboardHiddenForCapture || fullPageCaptureActive ? 'none' : 'block';
}

function setPageClipboardButton(visible) {
  pageClipboardWanted = Boolean(visible);
  renderPageClipboardButton();
}

async function refreshPageClipboardButton() {
  if (window !== window.top) return;
  try {
    const result = await chrome.runtime.sendMessage({ type: 'PAGE_CLIPBOARD_STATE_REQUEST' });
    if (result && typeof result.visible === 'boolean') setPageClipboardButton(result.visible);
  } catch {
    // The extension was reloaded or the worker is unavailable; keep the current state.
  }
}

window.addEventListener('focus', refreshPageClipboardButton);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refreshPageClipboardButton();
});

// Hides JShotz's own overlays while the tab itself is photographed.
async function setScreenShareAlertVisibility(hidden) {
  const banner = document.getElementById(SCREEN_ALERT_ID);
  if (banner) banner.style.display = hidden ? 'none' : 'flex';
  pageClipboardHiddenForCapture = hidden;
  renderPageClipboardButton();
  if (hidden) await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'GET_ACTION_HIGHLIGHT') {
    sendResponse(currentActionHighlight(message.actionAt));
    return false;
  }
  if (message?.type === 'SCREEN_SHARE_ALERT') {
    showScreenShareAlert(message.text);
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === 'SCREEN_SHARE_ALERT_CLEAR') {
    removeScreenShareAlert();
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === 'PAGE_CLIPBOARD_BUTTON') {
    setPageClipboardButton(message.visible);
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === 'SCREEN_SHARE_ALERT_VISIBILITY') {
    setScreenShareAlertVisibility(Boolean(message.hidden)).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (message?.type === 'DIAGNOSTIC_HOOK_CONFIG') {
    setDiagnosticsEnabled(Boolean(message.enabled));
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === 'RECORDING_SESSION_STARTED') {
    resetRecordingSession();
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === 'API_HOOK_CONFIG') {
    setApiCaptureEnabled(Boolean(message.enabled));
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === 'FULL_PAGE_PROGRESS') {
    showFullPageProgress(message.progress);
    renderPageClipboardButton();
  }
  if (message?.type === 'FULL_PAGE_PROGRESS_VISIBILITY') {
    setFullPageProgressVisibility(Boolean(message.hidden)).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (message?.type === 'FULL_PAGE_PROGRESS_CLEAR') {
    clearFullPageProgress();
    renderPageClipboardButton();
  }
  return false;
});

try {
  Promise.resolve(chrome.runtime.sendMessage({ type: 'API_HOOK_CONFIG_REQUEST' }))
    .then((result) => {
      if (typeof result?.pageClipboardButton === 'boolean') setPageClipboardButton(result.pageClipboardButton);
    })
    .catch(() => {});
} catch {}
})();
