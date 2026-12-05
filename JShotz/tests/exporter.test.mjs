import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

async function runExporter(search, frames = [
  {
    sequence: 1,
    title: 'Step one',
    url: 'https://example.test/',
    time: 'now',
    base64: 'AA==',
    width: 1,
    height: 1
  }
], config = {}) {
  const sourcePath = new URL('../flow-screenshot-extension/exporter.js', import.meta.url);
  const source = await readFile(sourcePath, 'utf8');
  const pageFieldsSource = await readFile(new URL('../flow-screenshot-extension/page-fields.js', import.meta.url), 'utf8');
  const captureOrderSource = await readFile(new URL('../flow-screenshot-extension/capture-order.js', import.meta.url), 'utf8');
  const executable = source
    .replace(
      /import \{ orderCaptureFlow \} from '\.\/capture-order\.js';\s*/,
      () => captureOrderSource.replace(/^export /gm, '') + '\n'
    )
    .replace(
      /import \{ buildDocxParts \} from '\.\/docx\.js';\s*/,
      "const buildDocxParts = (pages) => { recordBuiltPages('docx', pages); return [new Uint8Array([4, 5, 6, 7])]; };\n"
    )
    .replace(
      /import \{ buildPdfParts \} from '\.\/pdf\.js';\s*/,
      "const buildPdfParts = (pages) => { recordBuiltPages('pdf', pages); return [new Uint8Array([0, 1, 2, 3])]; };\n"
    )
    .replace(
      /import \{[^}]*\} from '\.\/page-fields\.js';\s*/,
      () => pageFieldsSource.replace(/^export /gm, '') + '\n'
    )
    .replace(
      /import \{ getFrame, getFrameIndex \} from '\.\/evidence-store\.js';\s*/,
      "const storedFrames = async () => Object.entries(await chrome.storage.local.get(null))\n" +
        "  .filter(([key]) => key.startsWith('flowRecorderFrames:'))\n" +
        "  .map(([, frame]) => frame);\n" +
        "const getFrameIndex = async () => (await storedFrames()).map(({ base64, ...metadata }) => metadata);\n" +
        "const getFrame = async (sequence) => (await storedFrames()).find((frame) => frame.sequence === sequence) || null;\n"
    );
  const stateEl = { textContent: '', className: '' };
  const downloadOptions = [];
  const downloadUiOptions = [];
  const downloadEvents = [];
  const objectUrls = [];
  const revokedObjectUrls = [];
  const builtPages = [];
  const diagnosticMessages = [];
  const eventTimeline = [];
  let complete;
  const completed = new Promise((resolve) => {
    complete = resolve;
  });
  const sandbox = {
    Blob,
    URL: {
      createObjectURL(blob) {
        const url = `blob:output-${objectUrls.length + 1}`;
        objectUrls.push({ url, blob });
        return url;
      },
      revokeObjectURL(url) {
        revokedObjectUrls.push(url);
      }
    },
    URLSearchParams,
    atob,
    btoa,
    recordBuiltPages(format, pages) {
      builtPages.push({ format, pages: [...pages] });
    },
    document: { getElementById: () => stateEl },
    location: { search },
    queueMicrotask,
    chrome: {
      storage: {
        local: {
          async get() {
            return Object.fromEntries(frames.map((frame) => [`flowRecorderFrames:${frame.sequence}`, frame]));
          }
        }
      },
      downloads: {
        async setUiOptions(options) {
          downloadUiOptions.push(options);
          downloadEvents.push(`ui:${options.enabled}`);
        },
        async download(options) {
          eventTimeline.push(`download:${options.filename}`);
          downloadOptions.push(options);
          downloadEvents.push(`download:${options.filename}`);
          if (config.downloadError) throw config.downloadError;
          return downloadOptions.length;
        },
        onChanged: {
          addListener(listener) {
            const downloadId = downloadOptions.length;
            queueMicrotask(() => listener({ id: downloadId, state: { current: config.outcome || 'complete' } }));
          },
          removeListener() {}
        }
      },
      runtime: {
        sendMessage(message) {
          if (message.type === 'DOWNLOAD_DIAGNOSTIC') {
            diagnosticMessages.push(message);
            eventTimeline.push(`diagnostic:${message.phase}:${message.filename}`);
            return Promise.resolve({ ok: true });
          }
          complete(message);
        }
      }
    }
  };

  runInNewContext(executable, sandbox);
  const result = await completed;
  return {
    result,
    downloadOptions,
    downloadUiOptions,
    downloadEvents,
    objectUrls,
    revokedObjectUrls,
    builtPages,
    diagnosticMessages,
    eventTimeline
  };
}

test('persists output construction and download phases without passing document contents or Blob URLs', async () => {
  const { result, diagnosticMessages, eventTimeline } = await runExporter('?filename=review.pdf&requestId=trace');
  assert.equal(result.error, undefined);
  assert.deepEqual(diagnosticMessages.map(({ phase }) => phase), ['building', 'request', 'accepted', 'completed']);
  assert.equal(diagnosticMessages[1].bytes, 4);
  assert.equal(diagnosticMessages[2].downloadId, 1);
  assert.ok(eventTimeline.indexOf('diagnostic:request:review.pdf') < eventTimeline.indexOf('download:review.pdf'));
  assert.ok(!JSON.stringify(diagnosticMessages).includes('blob:'));
  assert.ok(diagnosticMessages.every((message) => !Object.hasOwn(message, 'dataUrl') && !Object.hasOwn(message, 'pages')));
});

test('records interrupted evidence downloads and still releases their Blob URLs', async () => {
  const { result, diagnosticMessages, revokedObjectUrls } =
    await runExporter('?filename=review.pdf', undefined, { outcome: 'interrupted' });
  assert.match(result.error, /download interrupted/);
  assert.equal(diagnosticMessages.at(-1).phase, 'failed');
  assert.match(diagnosticMessages.at(-1).error, /interrupted/);
  assert.deepEqual(revokedObjectUrls, ['blob:output-1']);
});

test('exports fallback PDFs with a revoked Blob URL', async () => {
  const { result, downloadOptions, objectUrls, revokedObjectUrls } =
    await runExporter('?filename=flow.pdf&requestId=checkpoint-123');

  assert.equal(result.type, 'OUTPUT_DONE');
  assert.equal(result.requestId, 'checkpoint-123');
  assert.equal(result.pageCount, 1);
  assert.deepEqual(Array.from(result.downloadIds), [1]);
  assert.equal(downloadOptions[0].filename, 'flow.pdf');
  assert.equal(downloadOptions[0].url, 'blob:output-1');
  assert.equal(objectUrls[0].blob.type, 'application/pdf');
  assert.deepEqual(revokedObjectUrls, ['blob:output-1']);
});

test('exports fallback PDF and Word files from one stored capture', async () => {
  const outputs = encodeURIComponent(
    JSON.stringify([
      { format: 'pdf', filename: 'review.pdf' },
      { format: 'docx', filename: 'review.docx' }
    ])
  );
  const { result, downloadOptions, downloadUiOptions, downloadEvents, revokedObjectUrls } =
    await runExporter(`?outputs=${outputs}`);

  assert.equal(result.type, 'OUTPUT_DONE');
  assert.deepEqual(Array.from(result.downloadIds), [1, 2]);
  assert.deepEqual(Array.from(result.savedOutputFilenames), ['review.pdf', 'review.docx']);
  assert.equal(downloadOptions[0].url, 'blob:output-1');
  assert.equal(downloadOptions[1].url, 'blob:output-2');
  assert.deepEqual(revokedObjectUrls, ['blob:output-1', 'blob:output-2']);
  assert.deepEqual(Array.from(downloadUiOptions, ({ enabled }) => enabled), [false, false]);
  assert.deepEqual(Array.from(downloadEvents), [
    'ui:false',
    'download:review.pdf',
    'ui:false',
    'download:review.docx'
  ]);
});

test('exports Clean_ documents from the tab-viewport images, without API rows or Screen-only frames', async () => {
  const outputs = encodeURIComponent(
    JSON.stringify([
      { format: 'pdf', filename: 'review.pdf' },
      { format: 'pdf', filename: 'Clean_review.pdf', clean: true }
    ])
  );
  const frame = (sequence, mode, extra = {}) => ({
    sequence, title: `Step ${sequence}`, url: 'https://example.test/', time: `t${sequence}`,
    base64: 'AAAA', width: 10, height: 10, mode, apiRows: [{ name: 'GET /a' }], ...extra
  });
  const { result, builtPages } = await runExporter(`?outputs=${outputs}`, [
    frame(1, 'api'),
    frame(2, 'screen', { cleanBase64: 'AAAA', cleanWidth: 4, cleanHeight: 3 }),
    frame(3, 'screen'),
    frame(4, 'screen', { viewportOnly: true })
  ]);

  assert.deepEqual(Array.from(result.savedOutputFilenames), ['review.pdf', 'Clean_review.pdf']);
  const [regular, clean] = builtPages;
  assert.equal(regular.pages.length, 4);
  assert.equal(regular.pages[0].apiRows.length, 1);
  assert.equal(clean.pages.length, 3, 'the Screen frame with no tab viewport is left out');
  assert.ok(clean.pages.every((page) => page.apiRows.length === 0));
  assert.deepEqual(clean.pages.map((page) => page.mode), ['Tab (viewport only)', 'Tab (viewport only)', 'Tab (viewport only)']);
  assert.deepEqual([clean.pages[1].width, clean.pages[1].height], [4, 3], 'a Screen step uses its own viewport image');
  assert.deepEqual([clean.pages[0].width, clean.pages[0].height], [10, 10]);
});

test('overwrites an explicitly designated interim output file', async () => {
  const outputs = encodeURIComponent(
    JSON.stringify([{ format: 'pdf', filename: 'flow-captures/session/JShotz-interim.pdf', overwrite: true }])
  );
  const { result, downloadOptions, downloadUiOptions } = await runExporter(`?outputs=${outputs}`);

  assert.equal(result.type, 'OUTPUT_DONE');
  assert.deepEqual(Array.from(result.downloadIds), [1]);
  assert.equal(downloadOptions[0].filename, 'flow-captures/session/JShotz-interim.pdf');
  assert.equal(downloadOptions[0].conflictAction, 'overwrite');
  assert.equal(downloadUiOptions.length, 1);
  assert.equal(downloadUiOptions[0].enabled, false);
});

test('places a settled page-transition frame after the interim frames taken before it rendered', async () => {
  const frame = (sequence, title, actionAt, orderAt) => ({
    sequence,
    requestSequence: sequence,
    actionAt,
    ...(orderAt ? { orderAt } : {}),
    title,
    url: `https://example.test/${sequence}`,
    time: title,
    base64: 'AA==',
    width: 1,
    height: 1
  });
  const { builtPages } = await runExporter('?filename=flow.pdf&requestId=transition-order', [
    frame(1, 'Verify click', '2026-11-13T18:01:58.287Z'),
    frame(2, 'New page settled', '2026-11-13T18:02:01.992Z', '2026-11-13T18:02:04.300Z'),
    frame(3, 'Interim screen frame', '2026-11-13T18:02:02.870Z')
  ]);

  assert.deepEqual(
    Array.from(builtPages[0].pages, (page) => page.title),
    ['Verify click', 'Interim screen frame', 'New page settled']
  );
});

test('exports frames in the order their actions occurred', async () => {
  const { builtPages } = await runExporter('?filename=flow.pdf&requestId=ordered-actions', [
    {
      sequence: 1,
      requestSequence: 3,
      actionAt: '2026-09-15T13:06:11.000Z',
      title: 'Second action',
      url: 'https://example.test/second',
      time: 'second',
      base64: 'AA==',
      width: 1,
      height: 1
    },
    {
      sequence: 2,
      requestSequence: 2,
      actionAt: '2026-09-15T13:06:10.000Z',
      title: 'First action loaded',
      url: 'https://example.test/first',
      time: 'first loaded',
      base64: 'AA==',
      width: 1,
      height: 1
    },
    {
      sequence: 3,
      requestSequence: 1,
      actionAt: '2026-09-15T13:06:10.000Z',
      title: 'First action',
      url: 'https://example.test/first',
      time: 'first',
      base64: 'AA==',
      width: 1,
      height: 1
    }
  ]);

  assert.deepEqual(
    Array.from(builtPages[0].pages, (page) => page.title),
    ['First action', 'First action loaded', 'Second action']
  );
});