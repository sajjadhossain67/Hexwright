import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const exe = path.join(repoRoot, 'release', 'win-unpacked', 'Hexwright.exe');

if (!fs.existsSync(exe)) {
  console.error(`Packaged binary not found at ${exe}. Run "npm run package:win" first.`);
  process.exit(1);
}

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(exe, [], {
  cwd: path.dirname(exe),
  env,
  detached: true,
  stdio: 'ignore'
});
child.unref();
console.log(`Launched Hexwright (${exe}) [PID ${child.pid}]`);
