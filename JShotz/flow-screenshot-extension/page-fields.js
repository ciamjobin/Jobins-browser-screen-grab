// One place that turns a stored frame into the text fields printed above each screenshot, so the
// Downloads (exporter.js) and capture-folder (background.js) outputs always agree.

const MODE_LABELS = {
  tab: 'Tab (viewport only)',
  api: 'API (viewport + API table)',
  screen: 'Screen / window (DevTools + taskbar)',
  folder: 'Resumed from folder'
};

export function modeLabel(mode) {
  const key = String(mode || '').trim().toLowerCase().replace(/\s+mode$/, '');
  if (!key) return '';
  if (MODE_LABELS[key]) return MODE_LABELS[key];
  if (key === 'resumed folder') return MODE_LABELS.folder;
  return key.charAt(0).toUpperCase() + key.slice(1);
}

// Clean Document: a copy of the evidence made only of tab-viewport screenshots (no API tables, no
// shared-screen frames). API, Tab and full-page frames already are viewport images; a Screen frame
// has one only when a tab viewport was grabbed beside it.
export function cleanFrameAvailable(frame) {
  if (frame?.role === 'common') return true;
  if (frame?.role === 'detailedAPI') return frame.mode === 'api' || Boolean(frame.cleanWidth);
  if (frame?.role === 'detailedDT') return Boolean(frame.cleanWidth);
  return frame?.mode !== 'screen' || Boolean(frame?.viewportOnly) || Boolean(frame?.cleanWidth);
}

// The frame as the Clean Document shows it: its viewport image, no API rows, labelled as Tab.
export function cleanFrameView(frame) {
  const hasOwnViewport = Boolean(frame.cleanBase64);
  return {
    ...frame,
    base64: hasOwnViewport ? frame.cleanBase64 : frame.base64,
    width: hasOwnViewport ? frame.cleanWidth : frame.width,
    height: hasOwnViewport ? frame.cleanHeight : frame.height,
    apiRows: [],
    mode: frame.mode === 'api' || frame.mode === 'screen' ? 'tab' : frame.mode
  };
}

// How far from its action a screenshot was taken, shown on every page so a reader can tell an exact
// picture from one that was taken after the page had moved on.
function lagNote(milliseconds) {
  const seconds = Math.abs(milliseconds) / 1000;
  if (seconds < 0.05) return 'screenshot taken at the moment of the action';
  return `screenshot taken ${seconds.toFixed(1)} s ${milliseconds < 0 ? 'before' : 'after'} the action`;
}

// Frames store `stamp  |  action  |  <mode> mode` in `time`; frames from before the action existed
// store `stamp  |  zone  |  action  |  <mode> mode`. Only the time itself belongs on the Time line.
export function pageFieldsFor(frame) {
  let url = frame.url;
  let timeText = frame.time || '';
  if (!url) {
    // Pre-2.3 frames packed the URL into a single `meta` string; pull it back into its own field.
    const legacy = frame.time || frame.meta || '';
    const found = legacy.match(/https?:\/\/\S+/);
    url = found ? found[0] : '';
    timeText = (found ? legacy.replace(found[0], '') : legacy).replace(/[\s|?\u00b7]+$/, '');
  }

  const parts = String(timeText).split('  |  ').map((part) => part.trim());
  let time = timeText;
  let embeddedAction = '';
  let embeddedMode = '';
  if (parts.length >= 4) {
    time = parts.slice(0, -2).join('  |  ');
    embeddedAction = parts[parts.length - 2];
    embeddedMode = parts[parts.length - 1];
  } else if (parts.length === 3) {
    [time, embeddedAction, embeddedMode] = parts;
  }

  const baseAction = typeof frame.action === 'string' && frame.action.trim()
    ? frame.action.trim()
    : embeddedAction;
  const notes = [];
  if (typeof frame.imageLagMs === 'number' && Number.isFinite(frame.imageLagMs)) notes.push(lagNote(frame.imageLagMs));
  if (frame.pageChanged) notes.push('shows the page that loaded after the action, not the page it was done on');
  const action = baseAction && notes.length ? `${baseAction} (${notes.join('; ')})` : baseAction;
  return {
    url: url || '(URL not recorded)',
    time: time || '(time not recorded)',
    action,
    mode: modeLabel(frame.mode || embeddedMode) || '(not recorded)'
  };
}
