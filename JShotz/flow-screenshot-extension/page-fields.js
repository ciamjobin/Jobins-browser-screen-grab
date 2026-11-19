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

  const action = typeof frame.action === 'string' && frame.action.trim()
    ? frame.action.trim()
    : embeddedAction;
  return {
    url: url || '(URL not recorded)',
    time: time || '(time not recorded)',
    action,
    mode: modeLabel(frame.mode || embeddedMode) || '(not recorded)'
  };
}
