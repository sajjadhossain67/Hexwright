import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(__dirname, 'dist');
fs.mkdirSync(distDir, { recursive: true });

// 1. Bundle Electron main process (keeps native/runtime externals clean, bundles workspace packages)
await build({
  entryPoints: [path.join(__dirname, 'src', 'main.ts')],
  outfile: path.join(distDir, 'main.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: true,
  external: ['electron', '@lydell/node-pty', 'typescript', 'chokidar', 'fsevents', 'playwright-core'],
  banner: {
    js: `import { createRequire as __hexRequire } from 'node:module'; const require = __hexRequire(import.meta.url);`
  }
});

// 2. Bundle Electron preload script as CJS (strict contextIsolation preload)
await build({
  entryPoints: [path.join(__dirname, 'src', 'preload.ts')],
  outfile: path.join(distDir, 'preload.cjs'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: true,
  external: ['electron']
});

// 3. Copy built workbench renderer assets & app icon into apps/desktop/dist for self-contained offline packaging
const workbenchDist = path.resolve(__dirname, '..', 'workbench', 'dist');
const rendererDest = path.join(distDir, 'renderer');
if (fs.existsSync(workbenchDist)) {
  fs.rmSync(rendererDest, { recursive: true, force: true });
  fs.cpSync(workbenchDist, rendererDest, { recursive: true });
  console.log('[desktop build] Copied workbench renderer assets to dist/renderer');
} else {
  console.warn('[desktop build] Warning: apps/workbench/dist not found; run build:workbench first.');
}

const iconSrc = path.join(__dirname, 'build', 'icon.png');
if (fs.existsSync(iconSrc)) {
  fs.copyFileSync(iconSrc, path.join(distDir, 'icon.png'));
}

console.log('[desktop build] Built dist/main.mjs and dist/preload.cjs');
