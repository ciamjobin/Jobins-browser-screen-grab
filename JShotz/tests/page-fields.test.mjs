import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modeLabel, pageFieldsFor } from '../flow-screenshot-extension/page-fields.js';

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
