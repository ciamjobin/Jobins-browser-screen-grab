import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { prepareReleaseAsset, releaseAssets } from './tools/release-assets.mjs';

const CHROMIUM_ONLY_PERMS = new Set(['offscreen', 'downloads.ui', 'debugger', 'desktopCapture']);
let failed = false;

const check = (label, ok, detail = '') => {
  if (!ok) failed = true;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ' :: ' + detail : ''}`);
};

function zipEntries(archive) {
  let endOfDirectory = -1;
  for (let offset = archive.length - 22; offset >= Math.max(0, archive.length - 65557); offset -= 1) {
    if (archive.readUInt32LE(offset) === 0x06054b50) {
      endOfDirectory = offset;
      break;
    }
  }
  if (endOfDirectory < 0) throw new Error('ZIP end-of-central-directory record is missing.');

  const entryCount = archive.readUInt16LE(endOfDirectory + 10);
  const entries = new Map();
  let offset = archive.readUInt32LE(endOfDirectory + 16);
  for (let index = 0; index < entryCount; index += 1) {
    if (archive.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('ZIP central-directory record is invalid.');
    }
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString('utf8').replace(/\\/g, '/');
    const method = archive.readUInt16LE(offset + 10);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const uncompressedSize = archive.readUInt32LE(offset + 24);
    const localOffset = archive.readUInt32LE(offset + 42);
    if (archive.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('ZIP local-file record is invalid.');
    const dataOffset = localOffset + 30 + archive.readUInt16LE(localOffset + 26) + archive.readUInt16LE(localOffset + 28);
    const compressed = archive.subarray(dataOffset, dataOffset + compressedSize);
    if (method !== 0 && method !== 8) throw new Error(`Unsupported ZIP compression method: ${method}`);
    const contents = method === 8 ? inflateRawSync(compressed) : compressed;
    if (contents.length !== uncompressedSize) throw new Error(`ZIP entry size is invalid: ${name}`);
    if (entries.has(name)) throw new Error(`Duplicate ZIP entry: ${name}`);
    entries.set(name, contents);
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

async function listFiles(directory, prefix = '') {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await listFiles(path.join(directory, entry.name), relative));
    else files.push(relative);
  }
  return files;
}

const chromium = JSON.parse(await readFile('dist/chrome-edge/manifest.json', 'utf8'));
const firefox = JSON.parse(await readFile('dist/firefox/manifest.json', 'utf8'));

console.log('--- Chrome / Edge ---');
check('service_worker background', !!chromium.background?.service_worker);
check('offscreen permission present', chromium.permissions.includes('offscreen'));
check('module type', chromium.background?.type === 'module');
check('extension renamed', chromium.name === 'JShotz');

console.log('\n--- Firefox ---');
check('event-page background (no service_worker)', !firefox.background?.service_worker);
check('background.scripts declared', Array.isArray(firefox.background?.scripts));
check('gecko id present', !!firefox.browser_specific_settings?.gecko?.id);
check('strict_min_version >= 128 for world:MAIN',
  parseFloat(firefox.browser_specific_settings?.gecko?.strict_min_version) >= 128);
const bad = firefox.permissions.filter((p) => CHROMIUM_ONLY_PERMS.has(p));
check('no Chromium-only permissions', bad.length === 0, bad.join(','));
check('versions match', chromium.version === firefox.version, `${chromium.version} vs ${firefox.version}`);
check('names match', chromium.name === firefox.name, `${chromium.name} vs ${firefox.name}`);

const sourceDirectory = 'flow-screenshot-extension';
const background = await readFile(path.join(sourceDirectory, 'background.js'), 'utf8');
const captureWindow = await readFile(path.join(sourceDirectory, 'capture-window.js'), 'utf8');
const devtools = await readFile(path.join(sourceDirectory, 'devtools.js'), 'utf8');
const exporter = await readFile(path.join(sourceDirectory, 'exporter.js'), 'utf8');

// Every file a manifest references must exist in that package.
for (const [name, manifest] of [['chrome-edge', chromium], ['firefox', firefox]]) {
  const refs = [
    ...(manifest.background?.scripts || []),
    manifest.background?.service_worker,
    manifest.devtools_page,
    ...(manifest.devtools_page ? ['devtools.js'] : []),
    manifest.action?.default_popup,
    'capture-folder.js',
    'docx.js',
    'evidence-store.js',
    'exporter.html',
    'exporter.js',
    'folder-viewer.html',
    'folder-viewer.js',
    'folder-viewer.css',
    'page-fields.js',
    'output-dialog.html',
    'output-dialog.js',
    'pdf.js',
    'pdf-import.html',
    'pdf-import.js',
    ...Object.values(manifest.icons || {}),
    ...Object.values(manifest.action?.default_icon || {}),
    ...(manifest.content_scripts || []).flatMap((c) => c.js)
  ].filter(Boolean);

  for (const ref of refs) {
    const ok = await readFile(`dist/${name}/${ref}`).then(() => true, () => false);
    check(`${name}: ${ref} exists`, ok);
  }

  const expectedFiles = new Set([
    'manifest.json',
    ...releaseAssets.filter((file) => name !== 'firefox' || !['offscreen.html', 'offscreen.js'].includes(file))
  ]);
  const stagedFiles = await listFiles(path.join('dist', name));
  check(`${name}: only runtime files staged`, stagedFiles.length === expectedFiles.size && stagedFiles.every((file) => expectedFiles.has(file)));
  const archive = zipEntries(await readFile(path.join('dist', `JShotz-${manifest.version}-${name}.zip`)));
  const archivedFiles = [...archive.keys()].filter((file) => !file.endsWith('/'));
  check(`${name}: ZIP contains only runtime files and no source maps`, archivedFiles.length === expectedFiles.size && archivedFiles.every((file) => expectedFiles.has(file)));
  for (const file of expectedFiles) {
    const original = await readFile(path.join(sourceDirectory, file === 'manifest.json' && name === 'firefox' ? 'manifest.firefox.json' : file));
    const expected = file === 'manifest.json'
      ? Buffer.from(`${JSON.stringify(JSON.parse(original))}\n`)
      : await prepareReleaseAsset(file, original);
    check(`${name}: ${file} matches release transformation`,
      (await readFile(path.join('dist', name, file))).equals(expected) && archive.get(file)?.equals(expected));
    if (file.endsWith('.js') || file.endsWith('.css')) {
      check(`${name}: ${file} has no source map reference`, !expected.includes('sourceMappingURL'));
    }
  }

  // Structural checks use private source; byte comparisons above validate its release transformation.
  check(`${name} source: output worker opens in an inactive tab`, /active:\s*false/.test(background));
  check(`${name} source: output worker avoids popup windows`, !/windows\.create\(\{\s*url:\s*`exporter\.html/.test(background));
  check(
    `${name}: output downloads suppress browser UI`,
    /setUiOptions\(\{\s*enabled:\s*false\s*\}\)/.test(exporter)
  );
  check(`${name}: output downloads use Blob URLs`, /URL\.createObjectURL\(/.test(exporter));
  check(`${name}: output Blob URLs are revoked`, /URL\.revokeObjectURL\(/.test(exporter));
  check(
    `${name}: screen sharing accepts monitor or window sources`,
    /(?:displaySurface|selectedDisplaySurface)\s*!==\s*['"]monitor['"]\s*&&\s*(?:displaySurface|selectedDisplaySurface)\s*!==\s*['"]window['"]/.test(captureWindow)
  );
  check(`${name}: screen sharing rejects source dimension changes`, /hasStableMonitorDimensions\(\)/.test(captureWindow));
  check(`${name}: screen helper supports active and standby reuse`, /SCREEN_SET_ACTIVE/.test(captureWindow));
  check(`${name}: DevTools lifecycle controls capture mode`, /jshotz-devtools/.test(background));
  check(`${name}: DevTools closure expires without popup polling`, /devToolsExpiryTimersByTab/.test(background));
  check(`${name}: DevTools presence survives focus loss`, /DEVTOOLS_HEARTBEAT/.test(devtools));
  check(`${name}: DevTools port reconnects after worker suspension`, /setTimeout\(connect,\s*250\)/.test(devtools));
}

// The Firefox package must not ship or reference the offscreen document.
check('firefox: offscreen.js absent',
  await readFile('dist/firefox/offscreen.js').then(() => false, () => true));
check('firefox: image-worker.js shipped',
  await readFile('dist/firefox/image-worker.js').then(() => true, () => false));
check('source background guards chrome.offscreen', background.includes("typeof chrome.offscreen !== 'undefined'"));

const teamReleaseName = `JShotz-${chromium.version}-team-release.zip`;
const teamRelease = await readFile(`dist/${teamReleaseName}`).then((archive) => archive, () => null);
check('team release bundle exists', !!teamRelease, teamReleaseName);
if (teamRelease) {
  let entries = new Map();
  try {
    entries = zipEntries(teamRelease);
    check('team release ZIP structure', true);
  } catch (error) {
    check('team release ZIP structure', false, error.message);
  }
  const expectedFiles = [
    `JShotz-${chromium.version}-chrome-edge.zip`,
    `JShotz-${chromium.version}-firefox.zip`,
    `JShotz-Quick-Guide-v${chromium.version}.pdf`,
    `JShotz-User-Guide-v${chromium.version}.pdf`
  ];
  check('team release: only browser packages and PDF guides included', entries.size === expectedFiles.length);
  for (const expected of expectedFiles) {
    const file = expected.endsWith('.zip') ? path.join('dist', expected) : expected;
    check(`team release: ${expected} matches verified file`, entries.get(expected)?.equals(await readFile(file)));
  }
}

process.exit(failed ? 1 : 0);
