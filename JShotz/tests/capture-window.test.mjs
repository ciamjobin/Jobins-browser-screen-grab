import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { getMemoryStatus, readRuntimeMemory } from '../flow-screenshot-extension/memory-monitor.js';

const captureWindowSource = await readFile(resolve('flow-screenshot-extension/capture-window.js'), 'utf8');

test('adapts prebuffer depth to measured memory pressure', () => {
  const normal = getMemoryStatus({
    memorySamples: [{ jsHeapUsedBytes: 300, jsHeapLimitBytes: 1000 }],
    deviceMemoryGb: 8
  });
  const high = getMemoryStatus({
    memorySamples: [{ jsHeapUsedBytes: 920, jsHeapLimitBytes: 1000 }],
    deviceMemoryGb: 8
  });

  assert.equal(normal.level, 'normal');
  assert.equal(normal.maxPrebufferedCaptureFrames, 10);
  assert.equal(high.level, 'high');
  assert.equal(high.maxPrebufferedCaptureFrames, 1);
  assert.equal(high.estimatedHeapHeadroomBytes, 80);
});

test('keeps missing memory telemetry conservative while captures queue', () => {
  const unavailable = getMemoryStatus();
  const unavailableWithQueuedCaptures = getMemoryStatus({ pendingCaptureCount: 3 });
  const constrained = getMemoryStatus({ screenBufferedBytes: 80 * 1024 * 1024 });

  assert.equal(unavailable.level, 'unavailable');
  assert.equal(unavailable.maxPrebufferedCaptureFrames, 4);
  assert.equal(unavailableWithQueuedCaptures.level, 'unavailable');
  assert.equal(unavailableWithQueuedCaptures.maxPrebufferedCaptureFrames, 4);
  assert.equal(constrained.level, 'elevated');
  assert.equal(constrained.maxPrebufferedCaptureFrames, 3);
});

test('reads browser heap telemetry only when the runtime exposes it', () => {
  const snapshot = readRuntimeMemory({
    performance: { memory: { usedJSHeapSize: 400, jsHeapSizeLimit: 1000 } },
    navigator: { deviceMemory: 8 }
  });

  assert.deepEqual(snapshot, {
    jsHeapUsedBytes: 400,
    jsHeapLimitBytes: 1000,
    deviceMemoryGb: 8
  });
  assert.deepEqual(readRuntimeMemory({}), {
    jsHeapUsedBytes: null,
    jsHeapLimitBytes: null,
    deviceMemoryGb: null
  });
});

function eventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, listener) {
      listeners.set(type, listener);
    },
    listener(type) {
      return listeners.get(type);
    }
  };
}

test('accepts a mostly white page when fine text spans the screen but rejects header-only text', () => {
  // Coarse 128x72 view of a white form: thin text averages away, leaving content on under 35% of rows.
  const coarse = new Uint8ClampedArray(128 * 72 * 4).fill(252);
  for (let row = 0; row < 21; row += 1) {
    for (let column = 40; column < 44; column += 1) coarse.fill(120, (row * 128 + column) * 4, (row * 128 + column) * 4 + 3);
  }
  const fineWithTextRows = (rows) => {
    const fine = new Uint8ClampedArray(640 * 360 * 4).fill(255);
    for (const row of rows) {
      for (let column = 100; column < 140; column += 4) fine.fill(40, (row * 640 + column) * 4, (row * 640 + column) * 4 + 3);
    }
    return fine;
  };
  let fine = null;
  const element = () => ({
    ...eventTarget(),
    width: 0,
    height: 0,
    getContext() {
      const canvas = this;
      return { drawImage() {}, getImageData: () => ({ data: canvas.width === 640 ? fine : coarse }) };
    }
  });
  const context = {
    Math,
    Uint8ClampedArray,
    WeakMap,
    document: { getElementById: element, createElement: element },
    window: eventTarget(),
    chrome: { runtime: { onMessage: { addListener() {} } } }
  };
  vm.runInNewContext(captureWindowSource, context);
  const video = { videoWidth: 1920, videoHeight: 1080 };

  fine = fineWithTextRows(Array.from({ length: 36 }, (_, index) => index * 10));
  const textPage = context.screenSampleHealth(context.sampleSource(video, 1920, 1080));
  assert.ok(textPage.contentRowCoverage < 0.35);
  assert.equal(textPage.textBandCoverage, 1);
  assert.equal(textPage.usable, true);

  fine = fineWithTextRows([2, 8, 14]);
  const headerOnly = context.screenSampleHealth(context.sampleSource(video, 1920, 1080));
  assert.equal(headerOnly.usable, false);
});

test('buffers a screen frame after a meaningful visual change settles', async () => {
  const share = { ...eventTarget(), disabled: false, textContent: '' };
  const state = { textContent: '', className: '' };
  const video = {
    ...eventTarget(),
    videoWidth: 1920,
    videoHeight: 1080,
    srcObject: null,
    async play() {},
    requestVideoFrameCallback(callback) {
      videoFrameCallback(callback);
    }
  };
  let sample = new Uint8ClampedArray(128 * 72 * 4);
  for (let pixel = 0; pixel < 1500; pixel += 1) {
    const index = pixel * 4;
    sample[index] = 255;
    sample[index + 1] = 255;
    sample[index + 2] = 255;
  }
  const fullFrame = 'data:image/jpeg;base64,YnVmZmVyZWQtZnJhbWU=';
  let canvasIndex = 0;
  const blobCanvasIds = [];
  let activeBlobEncodes = 0;
  let maxActiveBlobEncodes = 0;
  const document = {
    getElementById(id) {
      return { share, state, preview: video }[id];
    },
    createElement() {
      const canvasId = canvasIndex++;
      return {
        width: 0,
        height: 0,
        getContext() {
          return {
            drawImage() {},
            getImageData() {
              return { data: new Uint8ClampedArray(sample) };
            }
          };
        },
        toDataURL() {
          return fullFrame;
        },
        toBlob(callback, type) {
          blobCanvasIds.push(canvasId);
          activeBlobEncodes += 1;
          maxActiveBlobEncodes = Math.max(maxActiveBlobEncodes, activeBlobEncodes);
          queueMicrotask(() => {
            activeBlobEncodes -= 1;
            callback(new Blob(['buffered-frame'], { type }));
          });
        }
      };
    }
  };
  const runtimeMessages = [];
  const runtimeListeners = [];
  let intervalCallback = null;
  let memoryIntervalCallback = null;
  let settleCallback = null;
  let settleDelay = null;
  let videoFrameCallback = (callback) => queueMicrotask(callback);
  let now = 1000;
  let firstTrackStops = 0;
  const firstTrack = {
    ...eventTarget(),
    getSettings: () => ({ displaySurface: 'monitor' }),
    stop() { firstTrackStops += 1; }
  };
  const firstStream = {
    getTracks: () => [firstTrack],
    getVideoTracks: () => [firstTrack]
  };
  let selectedStream = firstStream;
  let getDisplayError = null;
  const context = {
    Blob,
    Date: class extends Date {
      static now() {
        return now;
      }
    },
    FileReader: class {
      readAsDataURL() {
        this.result = fullFrame;
        queueMicrotask(() => this.onload?.());
      }
    },
    Math,
    Uint8ClampedArray,
    clearInterval() {},
    clearTimeout() {},
    document,
    performance: { memory: { usedJSHeapSize: 512, jsHeapSizeLimit: 1024 } },
    navigator: {
      deviceMemory: 8,
      mediaDevices: {
        async getDisplayMedia() {
          if (getDisplayError) throw getDisplayError;
          return selectedStream;
        }
      }
    },
    setInterval(callback, delay) {
      if (delay === 5000) {
        memoryIntervalCallback = callback;
        return 2;
      }
      intervalCallback = callback;
      return 1;
    },
    setTimeout(callback, delay) {
      if (delay === 250) {
        queueMicrotask(callback);
        return 3;
      }
      settleCallback = callback;
      settleDelay = delay;
      return 2;
    },
    window: eventTarget(),
    chrome: {
      runtime: {
        sendMessage(message) {
          runtimeMessages.push(message);
          return Promise.resolve(
            message.type === 'SCREEN_FRAME_BUFFERED' ? { ok: true, accepted: true } : { ok: true }
          );
        },
        onMessage: {
          addListener(listener) {
            runtimeListeners.push(listener);
          }
        }
      }
    }
  };

  vm.runInNewContext(captureWindowSource, context);
  await share.listener('click')();
  const readyMessage = runtimeMessages.find(({ type }) => type === 'SCREEN_READY');
  assert.equal(readyMessage.type, 'SCREEN_READY');
  assert.equal(readyMessage.healthy, true);
  assert.equal(typeof readyMessage.shareId, 'string');
  assert.equal(readyMessage.displaySurface, 'monitor');
  assert.equal(readyMessage.diagnostics.video.width, 1920);
  assert.equal(readyMessage.diagnostics.track.readyState, 'unknown');
  const screenPing = await new Promise((resolveResponse) => {
    runtimeListeners[0]({ target: 'screen', type: 'SCREEN_PING' }, {}, resolveResponse);
  });
  assert.equal(screenPing.ok, true);
  assert.equal(screenPing.healthy, true);
  assert.equal(screenPing.shareId, readyMessage.shareId);
  assert.equal(screenPing.diagnostics.sample.usable, true);
  assert.equal(typeof memoryIntervalCallback, 'function');
  memoryIntervalCallback();
  const periodicMemoryReport = runtimeMessages
    .filter(({ type }) => type === 'SCREEN_MEMORY_STATUS')
    .at(-1);
  assert.equal(periodicMemoryReport.jsHeapUsedBytes, 512);
  assert.equal(periodicMemoryReport.jsHeapLimitBytes, 1024);
  assert.equal(periodicMemoryReport.deviceMemoryGb, 8);

  sample = new Uint8ClampedArray(sample.length);
  for (let index = 0; index < sample.length; index += 4) {
    sample[index] = 214;
    sample[index + 1] = 226;
    sample[index + 2] = 247;
  }
  intervalCallback();
  await settleCallback?.();
  assert.equal(
    runtimeMessages.filter(({ type }) => type === 'SCREEN_FRAME_BUFFERED').length,
    0
  );
  const blankBufferedCapture = await new Promise((resolveResponse) => {
    runtimeListeners[0]({ target: 'screen', type: 'SCREEN_BUFFER_CAPTURE' }, {}, resolveResponse);
  });
  assert.match(blankBufferedCapture.error, /blank|unavailable/i);
  assert.equal(blankBufferedCapture.diagnostics.reason, 'buffer-frame-unavailable');
  assert.equal(blankBufferedCapture.diagnostics.shareId, readyMessage.shareId);
  const blankDirectCapture = await new Promise((resolveResponse) => {
    runtimeListeners[0]({ target: 'screen', type: 'SCREEN_CAPTURE' }, {}, resolveResponse);
  });
  assert.match(blankDirectCapture.error, /blank|unavailable/i);
  assert.equal(blankDirectCapture.diagnostics.reason, 'capture-frame-unavailable');
  assert.equal(blankDirectCapture.diagnostics.shareId, readyMessage.shareId);

  sample = new Uint8ClampedArray(sample.length);
  for (let index = 0; index < sample.length; index += 4) {
    sample[index] = 214;
    sample[index + 1] = 226;
    sample[index + 2] = 247;
  }
  for (let pixel = 0; pixel < 6 * 128; pixel += 1) {
    const index = pixel * 4;
    sample[index] = pixel % 2 ? 255 : 32;
    sample[index + 1] = sample[index];
    sample[index + 2] = sample[index];
  }
  const headerOnlyCapture = await new Promise((resolveResponse) => {
    runtimeListeners[0]({ target: 'screen', type: 'SCREEN_CAPTURE' }, {}, resolveResponse);
  });
  assert.match(headerOnlyCapture.error, /blank|unavailable/i);
  for (let sampleNumber = 0; sampleNumber < 8; sampleNumber += 1) intervalCallback();
  const firstUnhealthyMessage = runtimeMessages.at(-1);
  assert.equal(firstUnhealthyMessage.type, 'SCREEN_UNHEALTHY');
  assert.equal(firstUnhealthyMessage.shareId, readyMessage.shareId);
  assert.equal(firstUnhealthyMessage.diagnostics.shareId, readyMessage.shareId);
  assert.equal(firstUnhealthyMessage.diagnostics.reason, 'unhealthy-sample-limit');
  assert.match(state.textContent, /blank or incomplete/i);

  let repaintAttempts = 0;
  videoFrameCallback = (callback) => queueMicrotask(() => {
    repaintAttempts += 1;
    if (repaintAttempts === 2) {
      sample = new Uint8ClampedArray(sample.length);
      for (let pixel = 500; pixel < 2000; pixel += 1) {
        const index = pixel * 4;
        sample[index] = 255;
        sample[index + 1] = 255;
        sample[index + 2] = 255;
      }
    }
    callback();
  });
  const healedDirectCapture = await new Promise((resolveResponse) => {
    runtimeListeners[0]({ target: 'screen', type: 'SCREEN_CAPTURE' }, {}, resolveResponse);
  });
  assert.equal(healedDirectCapture.dataUrl, fullFrame);
  assert.equal(repaintAttempts, 2);
  videoFrameCallback = (callback) => queueMicrotask(callback);
  now += 1000;

  // A near-white page with sparse text on many rows is real content, not a blank frame.
  sample = new Uint8ClampedArray(sample.length).fill(245);
  for (let row = 0; row < 72; row += 2) {
    for (let column = 0; column < 128; column += 8) {
      const index = (row * 128 + column) * 4;
      sample[index] = 30;
      sample[index + 1] = 30;
      sample[index + 2] = 30;
    }
  }
  const lightPageCapture = await new Promise((resolveResponse) => {
    runtimeListeners[0]({ target: 'screen', type: 'SCREEN_CAPTURE' }, {}, resolveResponse);
  });
  assert.equal(lightPageCapture.dataUrl, fullFrame);

  sample = new Uint8ClampedArray(sample.length);
  for (let index = 0; index < 400 * 4; index += 4) {
    sample[index] = 255;
    sample[index + 1] = 255;
    sample[index + 2] = 255;
  }
  intervalCallback();
  await settleCallback?.();
  assert.equal(
    runtimeMessages.filter(({ type }) => type === 'SCREEN_FRAME_BUFFERED').length,
    0
  );

  sample = new Uint8ClampedArray(sample.length);
  for (let pixel = 0; pixel < sample.length / 4; pixel += 1) {
    const index = pixel * 4;
    const x = pixel % 128;
    const y = Math.floor(pixel / 128);
    sample[index] = (x * 7 + y * 3) % 256;
    sample[index + 1] = (x * 2 + y * 11) % 256;
    sample[index + 2] = (x * 13 + y * 5) % 256;
  }
  intervalCallback();
  await settleCallback();

  const notification = runtimeMessages.at(-1);
  assert.equal(notification.type, 'SCREEN_FRAME_BUFFERED');
  assert.equal(notification.shareId, readyMessage.shareId);
  const memoryReport = runtimeMessages
    .filter(({ type }) => type === 'SCREEN_MEMORY_STATUS')
    .at(-1);
  assert.equal(memoryReport.screenBufferedFrames, 1);
  assert.equal(memoryReport.screenBufferedBytes, Buffer.byteLength('buffered-frame'));
  const response = await new Promise((resolveResponse) => {
    runtimeListeners[0](
      { target: 'screen', type: 'SCREEN_TAKE_BUFFERED', frameId: notification.frameId },
      {},
      resolveResponse
    );
  });
  assert.equal(response.dataUrl, fullFrame);

  const delayedFrame = new Promise((resolveResponse) => {
    runtimeListeners[0]({
      target: 'screen',
      type: 'SCREEN_BUFFER_CAPTURE_DELAYED',
      delayMs: 75
    }, {}, resolveResponse);
  });
  assert.equal(settleDelay, 75);
  settleCallback();
  const delayed = await delayedFrame;
  const delayedResponse = await new Promise((resolveResponse) => {
    runtimeListeners[0](
      { target: 'screen', type: 'SCREEN_TAKE_BUFFERED', frameId: delayed.frameId },
      {},
      resolveResponse
    );
  });
  assert.equal(delayedResponse.dataUrl, fullFrame);

  const queuedFrames = await Promise.all(Array.from({ length: 100 }, () =>
    new Promise((resolveResponse) => {
      runtimeListeners[0]({ target: 'screen', type: 'SCREEN_BUFFER_CAPTURE' }, {}, resolveResponse);
    })
  ));
  assert.equal(new Set(blobCanvasIds.slice(-100)).size, 100);
  assert.equal(maxActiveBlobEncodes, 1);
  for (const queuedFrame of queuedFrames) {
    const queuedResponse = await new Promise((resolveResponse) => {
      runtimeListeners[0](
        { target: 'screen', type: 'SCREEN_TAKE_BUFFERED', frameId: queuedFrame.frameId },
        {},
        resolveResponse
      );
    });
    assert.equal(queuedResponse.dataUrl, fullFrame);
  }

  const unusedFrame = await new Promise((resolveResponse) => {
    runtimeListeners[0]({ target: 'screen', type: 'SCREEN_BUFFER_CAPTURE' }, {}, resolveResponse);
  });
  const discardResponse = await new Promise((resolveResponse) => {
    runtimeListeners[0](
      { target: 'screen', type: 'SCREEN_DISCARD_BUFFERED', frameId: unusedFrame.frameId },
      {},
      resolveResponse
    );
  });
  assert.equal(discardResponse.ok, true);
  assert.equal(discardResponse.discarded, true);
  const discardedTake = await new Promise((resolveResponse) => {
    runtimeListeners[0](
      { target: 'screen', type: 'SCREEN_TAKE_BUFFERED', frameId: unusedFrame.frameId },
      {},
      resolveResponse
    );
  });
  assert.ok(discardedTake.error);

  for (let sampleNumber = 0; sampleNumber < 7; sampleNumber += 1) {
    now += 250;
    sample = new Uint8ClampedArray(sample);
    for (let pixel = 500; pixel < 700; pixel += 1) {
      const index = pixel * 4;
      sample[index] = sampleNumber % 2 ? 0 : 255;
      sample[index + 1] = sample[index];
      sample[index + 2] = sample[index];
    }
    intervalCallback();
  }
  let bufferedNotifications = runtimeMessages.filter(({ type }) => type === 'SCREEN_FRAME_BUFFERED');
  assert.equal(bufferedNotifications.length, 1);
  await new Promise((resolveResponse) => {
    runtimeListeners[0](
      { target: 'screen', type: 'SCREEN_FRAME_PROCESSED', frameId: notification.frameId },
      {},
      resolveResponse
    );
  });
  assert.equal(settleDelay, 350);
  await settleCallback();
  bufferedNotifications = runtimeMessages.filter(({ type }) => type === 'SCREEN_FRAME_BUFFERED');
  assert.equal(bufferedNotifications.length, 2);
  assert.notEqual(bufferedNotifications[0].frameId, bufferedNotifications[1].frameId);
  assert.equal(bufferedNotifications[1].actionAt, now);

  for (let expectedCount = 3; expectedCount <= 12; expectedCount += 1) {
    const pendingNotification = bufferedNotifications.at(-1);
    now += 250;
    sample = new Uint8ClampedArray(sample);
    for (let pixel = 500; pixel < 700; pixel += 1) {
      const index = pixel * 4;
      sample[index] = sample[index] ? 0 : 255;
      sample[index + 1] = sample[index];
      sample[index + 2] = sample[index];
    }
    intervalCallback();
    await new Promise((resolveResponse) => {
      runtimeListeners[0](
        { target: 'screen', type: 'SCREEN_TAKE_BUFFERED', frameId: pendingNotification.frameId },
        {},
        resolveResponse
      );
    });
    await new Promise((resolveResponse) => {
      runtimeListeners[0](
        { target: 'screen', type: 'SCREEN_FRAME_PROCESSED', frameId: pendingNotification.frameId },
        {},
        resolveResponse
      );
    });
    await settleCallback();
    bufferedNotifications = runtimeMessages.filter(({ type }) => type === 'SCREEN_FRAME_BUFFERED');
    assert.equal(bufferedNotifications.length, expectedCount);
  }

  let secondTrackStops = 0;
  const secondTrack = {
    ...eventTarget(),
    getSettings: () => ({ displaySurface: 'monitor' }),
    stop() { secondTrackStops += 1; }
  };
  const secondStream = {
    getTracks: () => [secondTrack],
    getVideoTracks: () => [secondTrack]
  };
  selectedStream = secondStream;
  await share.listener('click')();
  assert.equal(firstTrackStops, 1);
  assert.equal(secondTrackStops, 0);
  assert.equal(video.srcObject, secondStream);

  video.videoWidth = 770;
  video.videoHeight = 713;
  intervalCallback();
  const resizedUnhealthyMessage = runtimeMessages.at(-1);
  assert.equal(resizedUnhealthyMessage.type, 'SCREEN_UNHEALTHY');
  assert.equal(resizedUnhealthyMessage.shareId, runtimeMessages.filter(({ type }) => type === 'SCREEN_READY').at(-1).shareId);
  assert.equal(resizedUnhealthyMessage.diagnostics.reason, 'dimensions-changed');
  assert.match(state.textContent, /changed size.*Select Entire Screen/i);
  const resizedCapture = await new Promise((resolveResponse) => {
    runtimeListeners[0]({ target: 'screen', type: 'SCREEN_CAPTURE' }, {}, resolveResponse);
  });
  assert.match(resizedCapture.error, /blank|unavailable/i);
  video.videoWidth = 1920;
  video.videoHeight = 1080;

  getDisplayError = new Error('Share selection canceled.');
  await share.listener('click')();
  assert.equal(secondTrackStops, 0);
  assert.equal(video.srcObject, secondStream);
  assert.equal(runtimeMessages.at(-1).type, 'SCREEN_UNHEALTHY');

  getDisplayError = null;
  let tabTrackStops = 0;
  const tabTrack = {
    ...eventTarget(),
    getSettings: () => ({ displaySurface: 'browser' }),
    stop() { tabTrackStops += 1; }
  };
  selectedStream = { getTracks: () => [tabTrack], getVideoTracks: () => [tabTrack] };
  await share.listener('click')();
  const tabRejectedMessage = runtimeMessages.at(-1);
  assert.equal(tabRejectedMessage.type, 'SCREEN_UNHEALTHY');
  assert.match(tabRejectedMessage.error, /Chrome tab cannot show DevTools/);
  assert.equal(tabRejectedMessage.shareId, runtimeMessages.filter(({ type }) => type === 'SCREEN_READY').at(-1).shareId);
  assert.equal(tabTrackStops, 1);
  assert.equal(secondTrackStops, 0);
  assert.equal(video.srcObject, secondStream);
  assert.match(state.textContent, /Chrome tab cannot show DevTools/);

  secondTrack.listener('ended')();
  const endedMessage = runtimeMessages.at(-1);
  assert.equal(endedMessage.type, 'SCREEN_ENDED');
  assert.equal(endedMessage.source, 'screen-window');
  assert.equal(endedMessage.shareId, runtimeMessages.filter(({ type }) => type === 'SCREEN_READY').at(-1).shareId);
  assert.equal(endedMessage.diagnostics.shareId, endedMessage.shareId);
  assert.equal(endedMessage.diagnostics.reason, 'track-ended');
  assert.equal(secondTrackStops, 1);
  assert.equal(video.srcObject, null);

  let windowTrackStops = 0;
  const windowTrack = {
    ...eventTarget(),
    getSettings: () => ({ displaySurface: 'window' }),
    stop() { windowTrackStops += 1; }
  };
  selectedStream = {
    getTracks: () => [windowTrack],
    getVideoTracks: () => [windowTrack]
  };
  getDisplayError = null;
  const readyCount = runtimeMessages.filter(({ type }) => type === 'SCREEN_READY').length;
  await share.listener('click')();
  assert.equal(windowTrackStops, 0);
  const readyMessages = runtimeMessages.filter(({ type }) => type === 'SCREEN_READY');
  assert.equal(readyMessages.length, readyCount + 1);
  assert.equal(readyMessages.at(-1).displaySurface, 'window');

  const messagesBeforeStandby = runtimeMessages.length;
  const standbyResponse = await new Promise((resolveResponse) => {
    runtimeListeners[0]({ target: 'screen', type: 'SCREEN_SET_ACTIVE', active: false }, {}, resolveResponse);
  });
  assert.equal(standbyResponse.active, false);
  video.videoWidth = 770;
  video.videoHeight = 713;
  intervalCallback();
  assert.equal(runtimeMessages.length, messagesBeforeStandby);
  assert.equal(windowTrackStops, 0);
  video.videoWidth = 1920;
  video.videoHeight = 1080;
  const activeResponse = await new Promise((resolveResponse) => {
    runtimeListeners[0]({ target: 'screen', type: 'SCREEN_SET_ACTIVE', active: true }, {}, resolveResponse);
  });
  assert.equal(activeResponse.active, true);

  let unknownTrackStops = 0;
  const unknownTrack = {
    ...eventTarget(),
    getSettings: () => ({}),
    stop() { unknownTrackStops += 1; }
  };
  selectedStream = {
    getTracks: () => [unknownTrack],
    getVideoTracks: () => [unknownTrack]
  };
  await share.listener('click')();
  assert.equal(windowTrackStops, 1);
  assert.equal(unknownTrackStops, 0);
  const allReadyMessages = runtimeMessages.filter(({ type }) => type === 'SCREEN_READY');
  assert.equal(allReadyMessages.length, readyCount + 2);
  assert.equal(allReadyMessages.at(-1).displaySurface, 'unknown');

  // A track that ended without its event firing is still reported, so the user is prompted to reshare.
  unknownTrack.readyState = 'ended';
  memoryIntervalCallback();
  const watchdogEnded = runtimeMessages.at(-1);
  assert.equal(watchdogEnded.type, 'SCREEN_ENDED');
  assert.equal(watchdogEnded.diagnostics.reason, 'track-ended');
  assert.equal(video.srcObject, null);

  await new Promise((resolveResponse) => {
    runtimeListeners[0]({ target: 'screen', type: 'SCREEN_STOP' }, {}, resolveResponse);
  });
  assert.equal(unknownTrackStops, 1);
  assert.equal(video.srcObject, null);
});