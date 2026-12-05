import assert from 'node:assert/strict';
import { test } from 'node:test';
import { orderCaptureFlow, verifyStepLedger } from '../flow-screenshot-extension/capture-order.js';

const step = (sequence, actionAt, extra = {}) => ({
  sequence,
  requestEpoch: 1,
  requestSequence: sequence,
  actionAt: new Date(Date.parse('2026-12-04T10:00:00.000Z') + actionAt).toISOString(),
  ...extra
});
const at = (offset) => new Date(Date.parse('2026-12-04T10:00:00.000Z') + offset).toISOString();
const sequences = (items) => orderCaptureFlow(items).map(({ sequence }) => sequence);

test('keeps a late page-load frame ahead of a user action that arrived after it', () => {
  const flow = [
    step(1, 0, { reason: 'click' }),
    step(2, 1000, { reason: 'navigation', orderAt: at(9000) }),
    step(3, 3000, { reason: 'click' })
  ];
  assert.deepEqual(sequences(flow), [1, 2, 3]);
});

test('still places a settled page-load frame after later frames that are not user actions', () => {
  const flow = [
    step(1, 0, { reason: 'click' }),
    step(2, 1000, { reason: 'navigation', orderAt: at(4000) }),
    step(3, 2000, { reason: 'scrolled' })
  ];
  assert.deepEqual(sequences(flow), [1, 3, 2]);
});

test('orders a recording continued after a service-worker restart by arrival, not by counter', () => {
  const flow = [
    step(3, 5000, { requestEpoch: 2, requestSequence: 1 }),
    step(1, 5000, { requestEpoch: 1, requestSequence: 7 }),
    step(2, 5000, { requestEpoch: 1, requestSequence: 8 })
  ];
  assert.deepEqual(sequences(flow), [1, 2, 3]);
});

test('is stable for a long flow whose steps arrive out of storage order', () => {
  const flow = Array.from({ length: 120 }, (_, index) => step(index + 1, index * 1000, { reason: 'click' }));
  const shuffled = [...flow].sort((left, right) => (left.sequence * 7919) % 211 - (right.sequence * 7919) % 211);
  assert.deepEqual(sequences(shuffled), flow.map(({ sequence }) => sequence));
});

test('the step ledger reports duplicate, missing, mismatched, orphaned and late steps', () => {
  const captures = [
    step(1, 0, { filename: 'a.png' }),
    step(2, 1000, { filename: 'b.png' }),
    step(2, 2000, { filename: 'c.png' }),
    step(3, 3000, { filename: 'd.png', imageLagMs: 4000 }),
    step(4, 4000, { filename: 'e.png' })
  ];
  const frames = [
    step(1, 0),
    step(2, 1000),
    step(3, 3000, { requestSequence: 9 }),
    step(9, 9000)
  ];
  const result = verifyStepLedger(frames, captures);
  assert.deepEqual(result.problems, [
    'duplicate-step #2',
    'time-mismatch #2',
    'action-mismatch #3 request=3/9',
    'missing-frame #4',
    'orphan-frame #9'
  ]);
  assert.deepEqual(result.lateSteps, [3]);
  assert.equal(verifyStepLedger(frames.slice(0, 2), captures.slice(0, 2)).problemCount, 0);
});
