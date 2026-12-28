import { build } from 'esbuild';
import { cpSync, mkdirSync } from 'node:fs';

mkdirSync('dist/media', { recursive: true });

// 扩展宿主：单一 CJS 格式，external: ['vscode']；传输适配器通过动态 import 懒加载
await build({
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.js',
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  external: ['vscode'],
  sourcemap: true
});

// 传输适配器独立 chunk（仅连接 NETCONF 设备时加载）
// 将 @node-net/netconf 及传递依赖一起打包，确保 VSIX 无 node_modules 也可离线运行
await build({
  entryPoints: ['../transport-netconf/src/index.ts'],
  outfile: 'dist/transport-netconf.cjs',
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  // ssh2 对 cpu-features 是 try/catch 可选原生加速；保持 external 以走纯 JS 回退
  external: ['vscode', 'cpu-features'],
  sourcemap: true
});

// Webview 资源（由 editor-ui 产出）与活动栏图标
cpSync('../editor-ui/dist/media', 'dist/media', { recursive: true });
