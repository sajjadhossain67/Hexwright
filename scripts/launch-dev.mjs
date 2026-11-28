import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(path.join(repoRoot, 'package.json'));
const electronBinary = require('electron');

const env = { ...process.env };
// Clear ELECTRON_RUN_AS_NODE so launching from Electron-based IDE terminals opens the GUI cleanly
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electronBinary, [path.join(repoRoot, 'apps', 'desktop')], {
  cwd: repoRoot,
  env,
  stdio: 'inherit'
});

child.on('exit', (code) => {
  process.exit(code ?? 0);
});
