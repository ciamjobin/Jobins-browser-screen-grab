export function isMobileMode(state) {
  return state?.settings?.captureMode === 'mobile';
}

export function mobileDocumentName(value, mobile) {
  return mobile && !String(value).startsWith('MobileTest-') ? `MobileTest-${value}` : value;
}

export function mobileCaptureSettings(settings) {
  return {
    ...settings,
    captureOnClick: false,
    captureOnScroll: false,
    captureFieldEdits: false,
    captureApi: Boolean(settings?.mobileApiTable),
    devToolsCaptureRequested: false,
    fullPage: false,
    savePng: true,
    savePdf: true,
    cleanDocument: false
  };
}

export const MOBILE_POLL_MS = 800;
export const MOBILE_SIGNATURE_WIDTH = 120;
// 600 cells keep phone-level detail on device pictures up to about 1980 CSS pixels wide.
const MOBILE_SIGNATURE_MAX_WIDTH = 600;
const MOBILE_SIGNATURE_MAX_HEIGHT = 640;
// One comparison cell covers about this many CSS pixels of the displayed device, so a typed
// character is equally visible on a phone, a tablet, or a desktop VM.
const MOBILE_CELL_CSS_PX = 3.3;
// The device status bar (clock, notification icons, camera cut-out) changes on its own.
export const MOBILE_STATUS_BAR_FRACTION = 0.06;
const MOBILE_PIXEL_THRESHOLD = 28;
const MOBILE_CHANGED_FRACTION = 0.0005;
const MOBILE_MAX_SETTLE_MS = 5000;

// Comparison grid size for a displayed device region (CSS pixels, status bar excluded).
export function mobileSignatureSize(regionWidth, regionHeight) {
  const width = Math.round(Math.min(MOBILE_SIGNATURE_MAX_WIDTH,
    Math.max(MOBILE_SIGNATURE_WIDTH, (Number(regionWidth) || 0) / MOBILE_CELL_CSS_PX)));
  const ratio = regionWidth > 0 && regionHeight > 0 ? regionHeight / regionWidth : 2;
  return { width, height: Math.max(1, Math.min(MOBILE_SIGNATURE_MAX_HEIGHT, Math.round(ratio * width))) };
}

// Reduce the device display to a small grayscale grid so cursor-sized noise, anti-aliasing and
// compression jitter do not count as a new screen. On a landscape display (tablet or desktop VM)
// the bottom-right corner is left out: a desktop taskbar clock and tray icons tick there.
export function mobileSignature(rgba, width, height, { landscape = false } = {}) {
  const signature = new Uint8Array(width * height);
  const clockTop = Math.floor(height * 0.93);
  const clockLeft = Math.floor(width * 0.8);
  for (let index = 0; index < signature.length; index += 1) {
    if (landscape && index % width >= clockLeft && Math.floor(index / width) >= clockTop) continue;
    const offset = index * 4;
    signature[index] = (rgba[offset] * 299 + rgba[offset + 1] * 587 + rgba[offset + 2] * 114) / 1000;
  }
  return signature;
}

export function mobileScreenChanged(previous, current) {
  if (!previous || !current || previous.length !== current.length) return true;
  let changed = 0;
  // Large enough to ignore a blinking text caret, small enough to see one typed character.
  const limit = Math.max(16, current.length * MOBILE_CHANGED_FRACTION);
  for (let index = 0; index < current.length; index += 1) {
    if (Math.abs(previous[index] - current[index]) > MOBILE_PIXEL_THRESHOLD && ++changed > limit) return true;
  }
  return false;
}

// A screen is captured once it differs from the last saved screen and has stopped changing, so a
// transition produces one shot of where it landed. A screen that never settles (a video, a
// spinner) is captured once after MOBILE_MAX_SETTLE_MS; after that it must settle again.
export function mobileCaptureStep(tracker, signature, now) {
  const { baseline = null, previous = null, changeStartedAt = null, forced = false } = tracker || {};
  const settled = Boolean(previous) && !mobileScreenChanged(previous, signature);
  if (baseline && !mobileScreenChanged(baseline, signature)) {
    return { capture: false, tracker: { baseline, previous: signature, changeStartedAt: null, forced: forced && !settled } };
  }
  const startedAt = changeStartedAt ?? now;
  if (settled || (!forced && now - startedAt >= MOBILE_MAX_SETTLE_MS)) {
    return {
      capture: true,
      actionAt: startedAt,
      tracker: { baseline: signature, previous: signature, changeStartedAt: null, forced: !settled }
    };
  }
  return { capture: false, tracker: { baseline, previous: signature, changeStartedAt: startedAt, forced } };
}

// Runs in the Perfecto page (self-contained: it is serialised by chrome.scripting). Reports whether
// the page is actually being shown, where the device display is, and the taps and keys the user
// made since the previous probe. The device display is the largest visible canvas, video, image or
// frame that does not fill the page (Perfecto always keeps its header and tool panels around a
// phone, tablet, or VM picture); the whole viewport is compared when none is found.
export function mobilePageProbe() {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  let best = null;
  for (const element of document.querySelectorAll('canvas, video, img, iframe, object, embed')) {
    const rect = element.getBoundingClientRect();
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const width = Math.min(viewportWidth, rect.right) - left;
    const height = Math.min(viewportHeight, rect.bottom) - top;
    if (width < 120 || height < 120) continue;
    const area = width * height;
    if (area > viewportWidth * viewportHeight * 0.92) continue;
    const style = getComputedStyle(element);
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
    if (!best || area > best.width * best.height) best = { left, top, width, height, tag: element.tagName.toLowerCase() };
  }

  const tracker = globalThis.__jshotzMobileInput || (globalThis.__jshotzMobileInput = { events: [], installed: false });
  if (!tracker.installed) {
    tracker.installed = true;
    const push = (event) => {
      tracker.events.push(event);
      if (tracker.events.length > 400) tracker.events.splice(0, tracker.events.length - 400);
    };
    const controlLabel = (target) => {
      const control = target?.closest?.('button, [role="button"], a, [aria-label], [title]');
      if (!control) return '';
      return String(control.getAttribute('aria-label') || control.getAttribute('title') || control.textContent || '')
        .replace(/\s+/g, ' ').trim().slice(0, 40);
    };
    // JShotz's own floating clipboard button and share banner are not device actions.
    const fromJShotz = (event) => (typeof event.composedPath === 'function' ? event.composedPath() : [])
      .some((node) => node?.id === 'jshotz-page-clipboard' || node?.id === 'jshotz-screen-share-alert');
    window.addEventListener('pointerdown', (event) => {
      if (!event.isPrimary || event.button > 0 || fromJShotz(event)) return;
      push({ type: 'tap', x: event.clientX, y: event.clientY, t: Date.now(), control: controlLabel(event.target) });
    }, true);
    window.addEventListener('keydown', (event) => {
      if (fromJShotz(event)) return;
      if (event.isComposing || event.repeat || ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(event.key)) return;
      if ((event.ctrlKey || event.metaKey) && event.key.length === 1) return;
      // Characters typed on the computer keyboard are kept so the heading can show the value entered.
      push(event.key.length === 1
        ? { type: 'key', key: 'char', text: event.key, t: Date.now() }
        : { type: 'key', key: event.key, t: Date.now() });
    }, true);
    window.addEventListener('paste', (event) => {
      const text = String(event.clipboardData?.getData('text') || '').slice(0, 200);
      push({ type: 'key', key: 'char', text: text || null, t: Date.now() });
    }, true);
  }
  const events = tracker.events.splice(0, tracker.events.length);
  return { visible: document.visibilityState === 'visible', viewportWidth, viewportHeight, region: best, events };
}

// Perfecto's console keeps polling its own services; those calls are not the test's API traffic.
const MOBILE_API_NOISE = [
  /\/usageInfo\/usageCache\//i,
  /\/devices-webapp\/rest\/v\d+\/clients\/active\b/i,
  /\/devices-webapp\/rest\/v\d+\/devices\/tasks\b/i,
  /\/protocol\/openid-connect\/token\b/i,
  /\/(heartbeat|keep-?alive|ping)(\b|\/)/i
];

export function isMobileApiNoise(url) {
  return MOBILE_API_NOISE.some((pattern) => pattern.test(String(url || '')));
}

export function isDuplicateApiRow(rows, row) {
  return rows.some((item) => item.name === row.name && item.payload === row.payload && item.response === row.response);
}

// Bounding box (in signature cells) of the pixels that changed between two device signatures.
export function mobileChangedBox(previous, current, width) {
  if (!previous || !current || previous.length !== current.length || !width) return null;
  const height = current.length / width;
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  let changed = 0;
  for (let index = 0; index < current.length; index += 1) {
    if (Math.abs(previous[index] - current[index]) <= MOBILE_PIXEL_THRESHOLD) continue;
    changed += 1;
    const x = index % width;
    const y = Math.floor(index / width);
    if (x < left) left = x;
    if (x > right) right = x;
    if (y < top) top = y;
    if (y > bottom) bottom = y;
  }
  return changed ? { left, top, right, bottom, width, height, changed } : null;
}

// An Android/iOS toast is a small horizontally centred pop-up in the lower part of the screen that
// leaves the rest of the screen untouched.
export function isMobileToastBox(box) {
  if (!box) return false;
  const boxWidth = box.right - box.left + 1;
  const boxHeight = box.bottom - box.top + 1;
  const centre = (box.left + box.right + 1) / 2;
  return boxWidth >= box.width * 0.15 &&
    boxWidth <= box.width * 0.92 &&
    boxHeight <= box.height * 0.16 &&
    box.top >= box.height * 0.5 &&
    Math.abs(centre - box.width / 2) <= box.width * 0.1;
}

// OCR text that may name a control. Anything that looks like typed data (letters mixed with digits
// or symbols, such as an ID or password shown in a field) is never used as a label.
export function cleanMobileLabel(text) {
  const value = String(text || '').replace(/[|_~`]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9?!)]+$/g, '');
  if (!value || value.length > 48) return null;
  if ((value.match(/[A-Za-z]/g) || []).length < 2) return null;
  if (!/\s/.test(value) && /\d/.test(value) && /[A-Za-z]/.test(value)) return null;
  if (/[#$%^*=<>{}\\/@]/.test(value)) return null;
  const tokens = value.split(' ');
  if (tokens.length >= 3 && tokens.filter((token) => token.length === 1).length >= tokens.length * 0.6) return null;
  return value;
}

// Picks what was tapped from the OCR lines of the screen the user acted on: the text under the
// finger, or the nearest label (a field caption usually sits just above or inside the field). A tap
// on the phone's own keyboard is typing. Coordinates share one space.
export function mobileTapTarget(lines, point, { maxDistance = Infinity } = {}) {
  let best = null;
  let nearestRaw = null;
  for (const line of lines || []) {
    const dx = point.x < line.x0 ? line.x0 - point.x : point.x > line.x1 ? point.x - line.x1 : 0;
    const dy = point.y < line.y0 ? line.y0 - point.y : point.y > line.y1 ? point.y - line.y1 : 0;
    const distance = Math.hypot(dx * 0.6, dy) + (point.y < line.y0 ? dy * 0.4 : 0);
    if (!nearestRaw || distance < nearestRaw.distance) nearestRaw = { line, distance };
    if ((line.confidence ?? 100) < 55 || distance > maxDistance) continue;
    const label = cleanMobileLabel(line.text);
    if (label && (!best || distance < best.distance)) best = { label, distance };
  }
  if (nearestRaw && nearestRaw.distance <= (nearestRaw.line.y1 - nearestRaw.line.y0) && isKeyboardRow(nearestRaw.line.text)) {
    return { keyboard: true, label: null };
  }
  return { keyboard: false, label: best?.label || null };
}

function isKeyboardRow(text) {
  const tokens = String(text || '').trim().split(/\s+/).filter(Boolean);
  return tokens.length >= 3 && tokens.filter((token) => token.length <= 2).length >= tokens.length * 0.7;
}

const BUTTON_WORDS = /^(log ?in|log ?on|login|sign ?in|sign ?up|log ?out|sign ?out|submit|continue|next|ok|okay|cancel|close|done|save|register|back|confirm|send|search|yes|no|allow|deny|accept|agree|start|get started|skip|retry|try again|verify|update|delete|remove|add|apply|finish|proceed|open|go)\b/i;
const SECRET_LABEL = /pass(word|code)?|\bpin\b|secret|otp|security code/i;

function fieldName(label) {
  if (SECRET_LABEL.test(label)) return 'Password';
  return label.replace(/[:*]+$/, '').trim();
}

const isEditKey = (action) => action?.kind === 'key' && (action.key === 'Backspace' || action.key === 'Delete');

/**
 * Consecutive typing (characters plus Backspace/Delete corrections) between other actions. A run is
 * reliable when every character is known from the computer keyboard; typing on the phone's own
 * keyboard is only seen as taps, so its value has to be read from the screen.
 */
export function mobileTypingRuns(actions) {
  const runs = [];
  let run = null;
  (actions || []).forEach((action, index) => {
    if (action.kind === 'text' || (run && isEditKey(action))) {
      if (!run) run = { start: index, end: index, reliable: true };
      run.end = index;
      if (action.kind === 'text' && typeof action.text !== 'string') run.reliable = false;
      return;
    }
    if (run) runs.push(run);
    run = null;
  });
  if (run) runs.push(run);
  return runs;
}

// The text shown in the field the user tapped (OCR lines and point share one space). The field's
// caption and the phone's keyboard are not the value.
export function mobileFieldValue(lines, point, { label = null, maxDistance = Infinity } = {}) {
  let best = null;
  for (const line of lines || []) {
    if ((line.confidence ?? 100) < 50) continue;
    const text = String(line.text || '').replace(/\s+/g, ' ').trim();
    if (!text || isKeyboardRow(text)) continue;
    if (label && cleanMobileLabel(text)?.toLowerCase() === String(label).toLowerCase()) continue;
    const dx = point.x < line.x0 ? line.x0 - point.x : point.x > line.x1 ? point.x - line.x1 : 0;
    const dy = point.y < line.y0 ? line.y0 - point.y : point.y > line.y1 ? point.y - line.y1 : 0;
    const distance = Math.hypot(dx * 0.6, dy);
    if (distance > maxDistance) continue;
    if (!best || distance < best.distance) best = { text, distance };
  }
  return best ? best.text.slice(0, 80) : null;
}

function typedValue(actions, run) {
  if (run.reliable) {
    let value = '';
    for (let index = run.start; index <= run.end; index += 1) {
      const action = actions[index];
      if (action.kind === 'text') value += action.text;
      else if (action.key === 'Backspace') value = value.slice(0, -1);
    }
    return value;
  }
  for (let index = run.start; index <= run.end; index += 1) {
    if (actions[index].screenValue) return actions[index].screenValue;
  }
  return null;
}

/**
 * Turns the user's actions since the previous screenshot into the "Action performed" heading.
 * actions: [{ kind: 'tap', label }, { kind: 'control', label }, { kind: 'text', text, screenValue }, { kind: 'key', key }]
 * The value entered in each field is shown, including password-like fields. A value the device only
 * shows masked, with typing done on its own keyboard, cannot be known and is reported as hidden.
 */
export function mobileActionHeading(actions, { fieldLabel = null, toast = null } = {}) {
  const phrases = [];
  let currentField = fieldLabel;
  const list = actions || [];
  const runs = new Map(mobileTypingRuns(list).map((run) => [run.start, run]));
  const add = (phrase) => {
    const last = phrases.at(-1);
    if (last?.text === phrase) last.count += 1;
    else phrases.push({ text: phrase, count: 1 });
  };
  for (let index = 0; index < list.length; index += 1) {
    const action = list[index];
    const run = runs.get(index);
    if (run) {
      const name = currentField ? fieldName(currentField) : 'Text';
      const value = typedValue(list, run);
      if (value === null || value === '') {
        if (value === null || name !== 'Text') phrases.push({ text: `${name} entered`, count: 1 });
      } else if (!/[A-Za-z0-9]/.test(value)) {
        // Only the device's mask dots could be read from the screen; the real value is unknown.
        phrases.push({ text: `${name} entered (hidden on the device)`, count: 1 });
      } else {
        phrases.push({ text: `${name} entered: "${value.replace(/\s+/g, ' ')}"`, count: 1 });
      }
      index = run.end;
      continue;
    }
    if (action.kind === 'tap') {
      if (action.label) currentField = action.label;
      if (runs.has(index + 1)) continue;
      if (!action.label) add('Screen tapped');
      else if (BUTTON_WORDS.test(action.label)) add(`${action.label} button clicked`);
      else add(`"${action.label}" tapped`);
    } else if (action.kind === 'control') {
      add(action.label ? `Perfecto ${action.label} button clicked` : 'Perfecto control clicked');
    } else if (action.kind === 'key') {
      add(`${action.key === 'Backspace' ? 'Backspace' : `${action.key} key`} pressed`);
    }
  }
  if (toast) add(`Toast message shown: "${toast}"`);
  const heading = phrases.map(({ text, count }) => (count > 1 ? `${text} (x${count})` : text)).join('; ');
  return { heading: (heading || 'Screen changed').slice(0, 240), fieldLabel: currentField };
}
