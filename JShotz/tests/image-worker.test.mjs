import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  fullPageCropRect,
  highlightRectInBitmap,
  locateViewportInFrame,
  modalCropRect,
  paintedContentRatio,
  processCapture
} from '../flow-screenshot-extension/image-worker.js';

test('finds the tab viewport inside a shared-screen frame and rejects blank matches', () => {
  const block = (x, y) => ((Math.imul((x >> 3) + 1, 73856093) ^ Math.imul((y >> 3) + 1, 19349663)) >>> 0) % 256;
  const screen = { width: 480, height: 320, data: new Uint8Array(480 * 320) };
  for (let y = 0; y < 320; y += 1) for (let x = 0; x < 480; x += 1) screen.data[y * 480 + x] = block(x, y);
  const reference = { width: 200, height: 120, data: new Uint8Array(200 * 120) };
  for (let y = 0; y < 120; y += 1) {
    for (let x = 0; x < 200; x += 1) reference.data[y * 200 + x] = screen.data[(y + 52) * 480 + x + 37];
  }
  assert.deepEqual(locateViewportInFrame(screen, reference), { x: 37, y: 52 });

  const blank = { width: 200, height: 120, data: new Uint8Array(200 * 120).fill(255) };
  assert.equal(locateViewportInFrame(screen, blank), null);
  assert.equal(locateViewportInFrame(reference, screen), null);

  const located = { x: 37, y: 52, scale: 2 };
  const rect = highlightRectInBitmap(
    { left: 10, top: 5, width: 20, height: 10, viewportWidth: 100, viewportHeight: 60, dpr: 2 },
    480,
    320,
    'screen',
    located
  );
  assert.ok(Math.abs(rect.x - (37 + 20 - 6)) < 0.01);
  assert.ok(Math.abs(rect.y - (52 + 10 - 6)) < 0.01);
});

test('maps the acted-on control into viewport and shared-screen pixels', () => {
  const base = {
    left: 100, top: 50, width: 200, height: 40,
    viewportWidth: 1000, viewportHeight: 600, dpr: 1,
    screenX: 0, screenY: 0, outerWidth: 1920, outerHeight: 700,
    screenWidth: 1920, screenHeight: 1080
  };
  const viewport = highlightRectInBitmap(base, 2000, 1200, 'viewport');
  assert.ok(viewport.x < 200 && viewport.x > 190);
  assert.ok(viewport.width > 400 && viewport.width < 420);

  // The helper-less monitor share starts below the browser toolbar (outer minus viewport height).
  const screen = highlightRectInBitmap(base, 1920, 1080, 'screen');
  assert.ok(Math.abs(screen.y - (100 + 50 - 3)) < 1);

  assert.equal(highlightRectInBitmap({ ...base, outerHeight: 1000 }, 1920, 1080, 'screen'), null);
  assert.equal(highlightRectInBitmap({ ...base, width: 1000, height: 600 }, 2000, 1200, 'viewport'), null);
  assert.equal(highlightRectInBitmap(null, 100, 100), null);
});

test('reuses one full-size canvas when an API table is not needed', async () => {
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  const originalCreateImageBitmap = globalThis.createImageBitmap;
  let canvasCount = 0;
  let bitmapClosed = false;

  globalThis.fetch = async () => ({ blob: async () => ({}) });
  globalThis.createImageBitmap = async () => ({
    width: 1280,
    height: 720,
    close() {
      bitmapClosed = true;
    }
  });
  globalThis.document = {
    createElement(tagName) {
      assert.equal(tagName, 'canvas');
      canvasCount += 1;
      return {
        width: 0,
        height: 0,
        getContext() {
          return { drawImage() {}, fillRect() {}, fillStyle: '' };
        },
        toDataURL(type) {
          return type === 'image/png'
            ? 'data:image/png;base64,cG5n'
            : 'data:image/jpeg;base64,anBlZw==';
        }
      };
    }
  };

  try {
    const result = await processCapture({
      dataUrl: 'data:image/png;base64,c291cmNl',
      wantPng: true,
      wantJpeg: true,
      apiRows: [],
      titleBar: null,
      modal: null,
      trimBlankMargins: false
    });

    assert.equal(canvasCount, 1);
    assert.equal(result.pngDataUrl, 'data:image/png;base64,cG5n');
    assert.equal(result.jpeg.base64, 'anBlZw==');
    assert.equal(bitmapClosed, true);
  } finally {
    globalThis.document = originalDocument;
    globalThis.fetch = originalFetch;
    globalThis.createImageBitmap = originalCreateImageBitmap;
  }
});

test('returns the picture without its API table as a separate PNG only when asked', async () => {
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  const originalCreateImageBitmap = globalThis.createImageBitmap;

  globalThis.fetch = async () => ({ blob: async () => ({}) });
  globalThis.createImageBitmap = async () => ({ width: 1280, height: 720, close() {} });
  globalThis.document = {
    createElement() {
      const ctx = {
        font: '', fillStyle: '', measureText: (text) => ({ width: text.length * 7 }),
        fillText() {}, drawImage() {}, fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}
      };
      const canvas = {
        width: 0,
        height: 0,
        getContext: () => ctx,
        toDataURL: () => `data:image/png;base64,${canvas.height > 720 + 60 ? 'dGFsbA==' : 'c2hvcnQ='}`
      };
      return canvas;
    }
  };

  try {
    const row = { name: 'GET /a\n[200]', payload: 'p', response: 'r', outcome: 'success' };
    const request = {
      dataUrl: 'data:image/png;base64,c291cmNl', wantPng: true, wantJpeg: false,
      apiRows: [row], titleBar: null, modal: null, trimBlankMargins: false
    };
    const without = await processCapture(request);
    assert.equal(without.cleanPngDataUrl, null);
    const withClean = await processCapture({ ...request, wantCleanPng: true });
    assert.equal(withClean.pngDataUrl, 'data:image/png;base64,dGFsbA==', 'the main PNG keeps the table');
    assert.equal(withClean.cleanPngDataUrl, 'data:image/png;base64,c2hvcnQ=', 'the clean PNG is the viewport alone');
  } finally {
    globalThis.document = originalDocument;
    globalThis.fetch = originalFetch;
    globalThis.createImageBitmap = originalCreateImageBitmap;
  }
});

test('draws API table parameter names in bold Verdana and their values in regular black Verdana', async () => {
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  const originalCreateImageBitmap = globalThis.createImageBitmap;
  const drawn = [];

  globalThis.fetch = async () => ({ blob: async () => ({}) });
  globalThis.createImageBitmap = async () => ({ width: 1280, height: 720, close() {} });
  globalThis.document = {
    createElement() {
      const ctx = {
        font: '',
        fillStyle: '',
        measureText: (text) => ({ width: text.length * 7 }),
        fillText(text) {
          drawn.push({ text, font: this.font, color: this.fillStyle });
        },
        drawImage() {}, fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}
      };
      return { width: 0, height: 0, getContext: () => ctx, toDataURL: () => 'data:image/png;base64,cG5n' };
    }
  };

  try {
    const table = {
      name: 'POST /api/login\n[200]',
      headers: 'Request headers:\nContent-Type: application/json',
      payload: '{"user":"jo"}',
      response: '{"ok":true}',
      outcome: 'success'
    };
    const result = await processCapture({
      dataUrl: 'data:image/png;base64,c291cmNl',
      wantPng: true,
      wantJpeg: false,
      apiRows: [table],
      titleBar: null,
      modal: null,
      trimBlankMargins: false
    });
    assert.equal(result.pngDataUrl, 'data:image/png;base64,cG5n');

    const cell = (text) => drawn.find((entry) => entry.text === text);
    for (const name of ['Request headers:', 'Content-Type:', '"user":', '"ok":']) {
      assert.match(cell(name).font, /^700 \d+px Verdana/, `${name} is bold Verdana`);
      assert.equal(cell(name).color, '#000000');
    }
    for (const value of [' application/json', '{', '"jo"}', 'true}']) {
      const entry = drawn.find((item) => item.text.includes(value));
      assert.ok(entry, `${value} is drawn`);
      assert.match(entry.font, /^\d+px Verdana/, `${value} is regular Verdana`);
      assert.equal(entry.color, '#000000');
    }
  } finally {
    globalThis.document = originalDocument;
    globalThis.fetch = originalFetch;
    globalThis.createImageBitmap = originalCreateImageBitmap;
  }
});

test('maps compact modal CSS bounds to screenshot pixels with a surrounding gutter', () => {
  const crop = modalCropRect(
    {
      left: 100,
      top: 50,
      width: 400,
      height: 300,
      viewportWidth: 1000,
      viewportHeight: 600,
      compact: true
    },
    2000,
    1200
  );

  assert.deepEqual(crop, { x: 178, y: 78, width: 844, height: 644 });
});

test('clamps compact modal crop bounds and ignores malformed or non-compact descriptors', () => {
  assert.deepEqual(
    modalCropRect(
      {
        left: -30,
        top: -10,
        width: 100,
        height: 90,
        viewportWidth: 1000,
        viewportHeight: 600,
        compact: true
      },
      2000,
      1200
    ),
    { x: 0, y: 0, width: 156, height: 176 }
  );
  assert.equal(modalCropRect({ compact: false }, 2000, 1200), null);
  assert.equal(modalCropRect({ compact: true, width: 100 }, 2000, 1200), null);
});

test('crops blank right and bottom space from a full-page screenshot while ignoring an edge rail', () => {
  const width = 500;
  const height = 600;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) data[(y * width + x) * 4 + 3] = 255;
  }
  for (let y = 20; y < 285; y += 1) {
    for (let x = 18; x < 270; x += 1) {
      const index = (y * width + x) * 4;
      data[index] = 30;
      data[index + 1] = 40;
      data[index + 2] = 50;
    }
  }
  for (let y = 0; y < height; y += 1) {
    const index = (y * width + width - 1) * 4;
    data[index] = 180;
    data[index + 1] = 180;
    data[index + 2] = 180;
  }

  const crop = fullPageCropRect({ getImageData: () => ({ data }) }, width, height);

  assert.deepEqual(crop, { x: 0, y: 0, width: 286, height: 301 });
});

test('scores a painted frame higher than an empty frame', () => {
  const width = 100;
  const height = 100;
  const empty = new Uint8ClampedArray(width * height * 4).fill(255);
  const painted = empty.slice();
  for (let y = 20; y < 80; y += 1) {
    for (let x = 20; x < 80; x += 1) {
      const index = (y * width + x) * 4;
      painted[index] = 20;
      painted[index + 1] = 40;
      painted[index + 2] = 60;
    }
  }

  assert.equal(paintedContentRatio({ getImageData: () => ({ data: empty }) }, width, height), 0);
  assert.ok(paintedContentRatio({ getImageData: () => ({ data: painted }) }, width, height) > 0.3);
});