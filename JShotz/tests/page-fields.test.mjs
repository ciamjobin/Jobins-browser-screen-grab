import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanFrameAvailable, modeLabel, pageFieldsFor } from '../flow-screenshot-extension/page-fields.js';

test('shows on every page how long after (or before) its action the screenshot was taken', () => {
  const frame = { url: 'https://example.test/', time: '2026-12-04 10:00', action: 'click "Save"', mode: 'tab' };
  assert.equal(pageFieldsFor(frame).action, 'click "Save"', 'frames from before the lag was recorded');
  assert.equal(
    pageFieldsFor({ ...frame, imageLagMs: 4200 }).action,
    'click "Save" (screenshot taken 4.2 s after the action)'
  );
  assert.equal(
    pageFieldsFor({ ...frame, imageLagMs: 380 }).action,
    'click "Save" (screenshot taken 0.4 s after the action)'
  );
  assert.equal(
    pageFieldsFor({ ...frame, imageLagMs: 12 }).action,
    'click "Save" (screenshot taken at the moment of the action)'
  );
  assert.equal(
    pageFieldsFor({ ...frame, imageLagMs: -120 }).action,
    'click "Save" (screenshot taken 0.1 s before the action)'
  );
  assert.equal(pageFieldsFor({ ...frame, action: '', imageLagMs: 4200 }).action, '');
  assert.equal(
    pageFieldsFor({ ...frame, imageLagMs: 3400, pageChanged: true }).action,
    'click "Save" (screenshot taken 3.4 s after the action; shows the page that loaded after the action, not the page it was done on)'
  );
});

test('decides Clean Document availability from the screenshot role', () => {
  assert.equal(cleanFrameAvailable({ role: 'common', mode: 'screen' }), true);
  assert.equal(cleanFrameAvailable({ role: 'detailedAPI', mode: 'api' }), true);
  assert.equal(cleanFrameAvailable({ role: 'detailedAPI', mode: 'folder' }), false, 'a resumed API picture still has its table');
  assert.equal(cleanFrameAvailable({ role: 'detailedAPI', mode: 'folder', cleanWidth: 800 }), true);
  assert.equal(cleanFrameAvailable({ role: 'detailedDT', mode: 'folder' }), false);
  assert.equal(cleanFrameAvailable({ role: 'detailedDT', mode: 'screen', cleanWidth: 800 }), true);
  assert.equal(cleanFrameAvailable({ mode: 'screen' }), false, 'frames without a role keep the earlier rule');
  assert.equal(cleanFrameAvailable({ mode: 'tab' }), true);
});

test('keeps only the time on the Time of action line and reports the mode separately', () => {
  assert.deepEqual(
    pageFieldsFor({
      url: 'https://example.test/',
      time: 'Fri 13 Nov 2026 17:09  |  click "Continue"  |  screen mode',
      action: 'click "Continue"',
      mode: 'screen'
    }),
    {
      url: 'https://example.test/',
      time: 'Fri 13 Nov 2026 17:09',
      action: 'click "Continue"',
      mode: 'Screen / window (DevTools + taskbar)'
    }
  );
});

test('recovers action and mode from frames saved before they had their own fields', () => {
  const current = pageFieldsFor({ url: 'https://example.test/', time: '10:00 UTC  |  typed-navigation  |  api mode' });
  assert.equal(current.time, '10:00 UTC');
  assert.equal(current.action, 'typed-navigation');
  assert.equal(current.mode, 'API (viewport + API table)');

  const withZone = pageFieldsFor({ url: 'https://example.test/', time: '10:00  |  EDT  |  scrolled  |  tab mode' });
  assert.equal(withZone.time, '10:00  |  EDT');
  assert.equal(withZone.action, 'scrolled');
  assert.equal(withZone.mode, 'Tab (viewport only)');
});

test('falls back to readable placeholders and handles frames from folder resume', () => {
  assert.deepEqual(pageFieldsFor({}), {
    url: '(URL not recorded)',
    time: '(time not recorded)',
    action: '',
    mode: '(not recorded)'
  });
  assert.equal(pageFieldsFor({ url: 'u', time: 'first loaded' }).time, 'first loaded');
  assert.equal(modeLabel('folder'), 'Resumed from folder');
  assert.equal(modeLabel('resumed folder'), 'Resumed from folder');
  assert.equal(pageFieldsFor({ meta: 'old text https://example.test/x' }).url, 'https://example.test/x');
});
