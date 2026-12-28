import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';

await build({
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.js',
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  external: ['@node-net/netconf', '@node-net/yang', '@yang-workbench/core', 'vscode'],
  sourcemap: true
});

execFileSync('tsc', ['--emitDeclarationOnly', '--declaration', '--outDir', 'dist'], { stdio: 'inherit' });
