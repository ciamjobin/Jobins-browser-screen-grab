import path from 'node:path';
import { transform } from 'esbuild';

// Add runtime dependencies explicitly; copying the source folder could leak development files.
export const releaseAssets = [
  'api-text.js',
  'background.js',
  'capture-folder.js',
  'capture-order.js',
  'capture-window.html',
  'capture-window.js',
  'content.js',
  'devtools.html',
  'devtools.js',
  'docx.js',
  'evidence-store.js',
  'exporter.html',
  'exporter.js',
  'folder-viewer.css',
  'folder-viewer.html',
  'folder-viewer.js',
  'image-worker.js',
  'memory-monitor.js',
  'mobile-mode.js',
  'offscreen.html',
  'offscreen.js',
  'output-dialog.html',
  'output-dialog.js',
  'output-build.js',
  'page-fields.js',
  'page-hook.js',
  'pdf-import.html',
  'pdf-import.js',
  'pdf.js',
  'popup.css',
  'popup.html',
  'popup.js',
  'icons/icon-16.png',
  'icons/icon-32.png',
  'icons/icon-48.png',
  'icons/icon-128.png',
  'vendor/tesseract/tesseract.esm.min.js',
  'vendor/tesseract/worker.min.js',
  'vendor/tesseract/tesseract-core-simd-lstm.wasm.js',
  'vendor/tesseract/eng.traineddata.gz',
  'vendor/tesseract/LICENSE-tesseract.js.md',
  'vendor/tesseract/LICENSE-tesseract.js-core.txt',
  'vendor/tesseract/NOTICE.txt'
];

export async function prepareReleaseAsset(filename, contents) {
  const extension = path.extname(filename);
  // Third-party bundles ship as published (already minified, licence headers intact).
  if (filename.startsWith('vendor/')) return contents;
  if (extension !== '.js' && extension !== '.css') return contents;
  const result = await transform(contents.toString('utf8'), {
    loader: extension === '.js' ? 'js' : 'css',
    minify: true,
    sourcemap: false,
    legalComments: 'eof',
    charset: 'ascii',
    target: 'es2022'
  });
  if (result.warnings.length) {
    throw new Error(`Release transformation warnings in ${filename}: ${result.warnings.map((warning) => warning.text).join('; ')}`);
  }
  return Buffer.from(result.code);
}
