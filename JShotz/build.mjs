// Builds minified runtime-only packages; development sources remain unchanged.
// Usage: node build.mjs
import { mkdir, rm, readFile, writeFile, readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { prepareReleaseAsset, releaseAssets } from './tools/release-assets.mjs';

const run = promisify(execFile);

// Compress-Archive reports failures as non-terminating errors, which still leave PowerShell's exit
// code at 0, so a missing archive would otherwise look like a successful build. Each archive also
// becomes a source for the next one, and the process that wrote it can still hold the handle.
async function compressArchive(command, archivePath) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await run('powershell', ['-NoProfile', '-Command', `$ErrorActionPreference='Stop'; ${command}`]);
      break;
    } catch (error) {
      if (attempt === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  await readFile(archivePath).catch(() => {
    throw new Error(`Compress-Archive reported success but did not write ${path.basename(archivePath)}`);
  });
}
const SRC = 'flow-screenshot-extension';
const OUT = 'dist';

// Files that only one browser family needs, so the other package stays clean.
const TARGETS = {
  'chrome-edge': { manifest: 'manifest.json', drop: [] },
  firefox: { manifest: 'manifest.firefox.json', drop: ['offscreen.html', 'offscreen.js'] }
};

const sourceManifest = JSON.parse(await readFile(path.join(SRC, 'manifest.json'), 'utf8'));
const version = sourceManifest.version;
const packageName = sourceManifest.name.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '');

await run(process.execPath, ['tools/generate-guide-pdfs.mjs']);

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });

for (const [target, config] of Object.entries(TARGETS)) {
  const stage = path.join(OUT, target);
  await mkdir(stage, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(SRC, config.manifest), 'utf8'));
  if (manifest.version !== version) {
    throw new Error(`${config.manifest} is at ${manifest.version}, expected ${version}`);
  }
  await writeFile(path.join(stage, 'manifest.json'), `${JSON.stringify(manifest)}\n`);
  await Promise.all(releaseAssets.filter((file) => !config.drop.includes(file)).map(async (file) => {
    const destination = path.join(stage, file);
    await mkdir(path.dirname(destination), { recursive: true });
    const contents = await readFile(path.join(SRC, file));
    await writeFile(destination, await prepareReleaseAsset(file, contents));
  }));

  const zip = path.resolve(OUT, `${packageName}-${version}-${target}.zip`);
  await compressArchive(
    `Compress-Archive -Path '${path.resolve(stage)}\\*' -DestinationPath '${zip}' -CompressionLevel Optimal -Force`,
    zip
  );

  const files = await readdir(stage);
  console.log(`${target.padEnd(12)} ${files.length} files -> ${path.basename(zip)}`);
}

const teamReleaseFiles = [
  path.resolve(OUT, `${packageName}-${version}-chrome-edge.zip`),
  path.resolve(OUT, `${packageName}-${version}-firefox.zip`),
  path.resolve(`JShotz-Quick-Guide-v${version}.pdf`),
  path.resolve(`JShotz-User-Guide-v${version}.pdf`)
];
for (const file of teamReleaseFiles) await readFile(file);

const teamReleaseZip = path.resolve(OUT, `${packageName}-${version}-team-release.zip`);
await compressArchive(
  `Compress-Archive -LiteralPath ${teamReleaseFiles.map((file) => `'${file}'`).join(',')} -DestinationPath '${teamReleaseZip}' -CompressionLevel Optimal -Force`,
  teamReleaseZip
);
console.log(`${'team release'.padEnd(12)} ${teamReleaseFiles.length} files -> ${path.basename(teamReleaseZip)}`);

await writeFile(path.join(OUT, 'VERSION'), `${version}\n`);
console.log(`\nBuilt version ${version} into ${OUT}/`);
