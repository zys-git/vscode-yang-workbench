import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const extDir = resolve(root, 'packages/extension');
const pkg = JSON.parse(readFileSync(resolve(extDir, 'package.json'), 'utf8'));
const out = resolve(root, 'release', `yang-workbench-${pkg.version}.vsix`);

mkdirSync(dirname(out), { recursive: true });
const shared = ['LICENSE', 'CHANGELOG.md'];
for (const name of shared) copyFileSync(resolve(root, name), resolve(extDir, name));

try {
  execFileSync('pnpm', ['--dir', extDir, 'exec', 'vsce', 'package', '--no-dependencies', '--out', out], {
    stdio: 'inherit'
  });
} finally {
  for (const name of shared) rmSync(resolve(extDir, name), { force: true });
}

console.log(`Packaged: ${out}`);
