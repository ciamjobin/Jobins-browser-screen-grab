// The one definition of the order of a flow, shared by the recorder, the exporter and the folder
// scan so that every document, manifest and resume lists the same steps in the same order.
//
// A step is identified by its arrival id: `requestEpoch` (one per service-worker lifetime) and
// `requestSequence` (counted from 1 in each lifetime), stamped when the action reaches the
// recorder. Steps are ordered by the time their picture shows, with the arrival id as the
// tie-break, with one guard: a page-load frame settled late (`orderAt` after its own action) may
// move past interim frames, but never past a user action that arrived after it.

// A picture taken this much after its action may show the page as later actions left it.
export const LATE_IMAGE_MS = 1500;

const USER_ACTION_REASONS = new Set([
  'click', 'selection', 'link', 'link-action',
  'modal-click', 'modal-selection', 'modal-link', 'modal-link-action'
]);

function milliseconds(value) {
  const time = Date.parse(value || '');
  return Number.isFinite(time) ? time : null;
}

function positive(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

function compareArrival(left, right) {
  const leftEpoch = positive(left?.requestEpoch);
  const rightEpoch = positive(right?.requestEpoch);
  if (leftEpoch !== rightEpoch) return leftEpoch - rightEpoch;
  const leftRequest = positive(left?.requestSequence);
  const rightRequest = positive(right?.requestSequence);
  if (leftRequest && rightRequest && leftRequest !== rightRequest) return leftRequest - rightRequest;
  return positive(left?.sequence) - positive(right?.sequence);
}

// The time a step is placed at: its own action time, or for a late page-load frame the time it
// settled, held back to the next user action that arrived after it.
function placementTime(item, laterUserActions) {
  const actionAt = milliseconds(item?.actionAt);
  const placedAt = milliseconds(item?.orderAt) ?? actionAt;
  if (placedAt === null || actionAt === null || placedAt <= actionAt) return placedAt;
  for (const action of laterUserActions) {
    if (compareArrival(action, item) <= 0) continue;
    const next = milliseconds(action.actionAt);
    if (next !== null && next > actionAt) return Math.min(placedAt, next);
  }
  return placedAt;
}

export function orderCaptureFlow(items) {
  const list = [...items];
  const byArrival = list.filter((item) => USER_ACTION_REASONS.has(item?.reason)).sort(compareArrival);
  const keyed = list.map((item) => ({
    item,
    placedAt: item?.orderAt ? placementTime(item, byArrival) : milliseconds(item?.actionAt)
  }));
  keyed.sort((left, right) => {
    if (left.placedAt !== null && right.placedAt !== null && left.placedAt !== right.placedAt) {
      return left.placedAt - right.placedAt;
    }
    return compareArrival(left.item, right.item);
  });
  return keyed.map(({ item }) => item);
}

// Cross-checks the saved steps (the ledger) against the stored frames that the documents are built
// from. Every step must have exactly one frame with the same arrival id and action time, and every
// frame must belong to a step; anything else is how an action and a screenshot drift apart.
export function verifyStepLedger(frames, captures, { listLimit = 20 } = {}) {
  const problems = [];
  const frameBySequence = new Map();
  for (const frame of frames) frameBySequence.set(Number(frame?.sequence), frame);
  const seen = new Set();
  const late = [];
  for (const capture of captures) {
    const sequence = Number(capture?.sequence);
    if (seen.has(sequence)) problems.push(`duplicate-step #${sequence}`);
    seen.add(sequence);
    if (Number(capture?.imageLagMs) > LATE_IMAGE_MS) late.push(sequence);
    const frame = frameBySequence.get(sequence);
    if (!frame) {
      if (capture?.filename) problems.push(`missing-frame #${sequence}`);
      continue;
    }
    if (positive(frame.requestSequence) && positive(capture.requestSequence) &&
      frame.requestSequence !== capture.requestSequence) {
      problems.push(`action-mismatch #${sequence} request=${capture.requestSequence}/${frame.requestSequence}`);
    } else if (capture.actionAt && frame.actionAt && capture.actionAt !== frame.actionAt) {
      problems.push(`time-mismatch #${sequence}`);
    }
  }
  // The recorder keeps only the newest 300 steps in memory, so older frames are not orphans.
  if (captures.length < 300) {
    for (const sequence of frameBySequence.keys()) {
      if (!seen.has(sequence)) problems.push(`orphan-frame #${sequence}`);
    }
  }
  return {
    steps: captures.length,
    frames: frames.length,
    problems: problems.slice(0, listLimit),
    problemCount: problems.length,
    lateSteps: late.slice(0, listLimit)
  };
}
