import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';

await build({
  entryPoints: ['src/host.ts'],
  outfile: 'dist/host.js',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  external: ['@node-net/yang', '@node-net/yang/core'],
  sourcemap: true
});

await build({
  entryPoints: ['src/worker.ts', 'src/protocol.ts'],
  outdir: 'dist',
  outbase: 'src',
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  external: ['@node-net/yang', '@node-net/yang/core'],
  sourcemap: true
});

execFileSync('tsc', ['--emitDeclarationOnly', '--declaration', '--outDir', 'dist'], { stdio: 'inherit' });
