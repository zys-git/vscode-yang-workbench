import { build } from 'esbuild';
import { copyFileSync } from 'node:fs';

// Webview 主脚本：单文件 IIFE，禁止内联脚本，CSP 仅允许 asWebviewUri 资源
await build({
  entryPoints: ['src/main.ts'],
  outfile: 'dist/media/editor.js',
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  minify: false,
  sourcemap: false,
  define: { 'process.env.NODE_ENV': '"production"' }
});

// VS Code 面板栏状态视图
await build({
  entryPoints: ['src/panel.ts'],
  outfile: 'dist/media/panel.js',
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  minify: false,
  sourcemap: false,
  define: { 'process.env.NODE_ENV': '"production"' }
});

// 操作记录侧边栏视图（运行中任务 + 历史记录列表）
await build({
  entryPoints: ['src/operations.ts'],
  outfile: 'dist/media/operations.js',
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  minify: false,
  sourcemap: false
});

// Worker：强制单文件 IIFE，无动态 import、无分包，运行时经 blob: 加载
await build({
  entryPoints: ['src/worker-entry.ts'],
  outfile: 'dist/media/worker.js',
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  minify: false,
  sourcemap: false
});

copyFileSync('src/style.css', 'dist/media/editor.css');
