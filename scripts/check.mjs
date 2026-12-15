// Sanity checks: every JS file parses, the manifest is valid JSON and every
// file it references exists. Run: npm run check
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let failed = 0;

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

for (const file of walk(join(root, 'src')).filter((f) => f.endsWith('.js'))) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (e) {
    failed++;
    console.error(`✗ ${relative(root, file)}\n${e.stderr}`);
  }
}

const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
const refs = [
  manifest.background.service_worker,
  manifest.action.default_popup,
  manifest.side_panel.default_path.split('?')[0],
  ...Object.values(manifest.icons),
  ...manifest.content_scripts.flatMap((c) => c.js),
  'src/offscreen/offscreen.html',
];
for (const ref of refs) {
  if (!existsSync(join(root, ref))) {
    failed++;
    console.error(`✗ manifest references missing file: ${ref}`);
  }
}

if (failed) {
  console.error(`\n${failed} problem(s) found`);
  process.exit(1);
}
console.log('✓ All files parse and the manifest is consistent');
