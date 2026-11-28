import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import fsSync from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { HexwrightError, LocalGgufConfig, LocalRuntimeStatus } from '@hexwright/contracts';

const MAX_LOG_LINES = 200;

export interface DetectedLocalServer {
  name: string;
  baseUrl: string;
  models: string[];
}

export interface LocalRuntimeDetection {
  runtimeBinaries: string[];
  ggufFiles: string[];
  runningServers: DetectedLocalServer[];
}

export function killProcessTree(pid: number): void {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true
      });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already exited
    }
  }
}

async function allocateLoopbackPort(preferredPort?: number): Promise<number> {
  if (preferredPort && preferredPort >= 1024 && preferredPort <= 65535) {
    return preferredPort;
  }
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 18181;
      srv.close(() => resolve(port));
    });
  });
}

function classifyMemoryOrGpuError(logs: string[]): string | null {
  const joined = logs.join('\n');
  if (/out of memory|failed to allocate|cannot allocate|bad_alloc|cuda.*oom|vulkan.*oom|not enough memory/i.test(joined)) {
    return 'Insufficient GPU/RAM memory to load this GGUF model at the configured context size. Try reducing context size, switching to CPU mode, or using a smaller quantization (e.g. Q4_K_M).';
  }
  if (/failed to load model|invalid gguf|unknown file format|no such file/i.test(joined)) {
    return 'Failed to load GGUF weights. Verify the model file is a valid compatible GGUF binary.';
  }
  return null;
}

export class LocalInferenceManager {
  private child: ChildProcess | null = null;
  private abortStart: AbortController | null = null;
  private status: LocalRuntimeStatus = {
    state: 'stopped',
    profileId: null,
    runtimeBinaryPath: null,
    modelFilePath: null,
    endpointUrl: null,
    pid: null,
    progressPercent: 0,
    usingCpuFallback: false,
    gpuLayers: 0,
    contextSize: 8192,
    lastError: null,
    logs: []
  };

  constructor(private readonly onStatusChange?: (status: LocalRuntimeStatus) => void) {}

  getStatus(): LocalRuntimeStatus {
    return { ...this.status, logs: [...this.status.logs] };
  }

  getActiveEndpointForProfile(profileId: string): string | null {
    if (this.status.state === 'ready' && this.status.profileId === profileId && this.status.endpointUrl) {
      return this.status.endpointUrl;
    }
    return null;
  }

  async detectInstalledAssets(): Promise<LocalRuntimeDetection> {
    const home = os.homedir();
    const binaries = new Set<string>();
    const ggufs = new Set<string>();

    const binaryName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
    const candidateBinaryDirs = [
      process.env.HEXWRIGHT_LLAMA_DIR,
      path.join(home, '.hexwright', 'runtime'),
      path.join(home, 'alizia-runtime'),
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Hexwright', 'runtime') : undefined
    ].filter((d): d is string => Boolean(d));

    const scanForName = (dir: string, target: (name: string) => boolean, out: Set<string>, depth: number) => {
      if (depth > 3 || !fsSync.existsSync(dir)) return;
      let entries: fsSync.Dirent[];
      try {
        entries = fsSync.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isFile() && target(e.name.toLowerCase())) {
          out.add(full);
        } else if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') {
          scanForName(full, target, out, depth + 1);
        }
      }
    };

    if (process.env.HEXWRIGHT_LLAMA_SERVER && fsSync.existsSync(process.env.HEXWRIGHT_LLAMA_SERVER)) {
      binaries.add(process.env.HEXWRIGHT_LLAMA_SERVER);
    }
    for (const dir of candidateBinaryDirs) {
      scanForName(dir, (n) => n === binaryName, binaries, 0);
    }

    const candidateModelDirs = [
      process.env.HEXWRIGHT_MODELS_DIR,
      path.join(home, '.hexwright', 'models'),
      path.join(home, 'alizia-models'),
      path.join(home, 'models')
    ].filter((d): d is string => Boolean(d));

    for (const dir of candidateModelDirs) {
      scanForName(dir, (n) => n.endsWith('.gguf'), ggufs, 0);
    }

    // Probe loopback-only local model servers (works 100% offline, 500ms timeout each)
    const serverProbes: Array<{ name: string; baseUrl: string }> = [
      { name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1' },
      { name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1' },
      { name: 'llama.cpp Server', baseUrl: 'http://127.0.0.1:8080/v1' }
    ];

    const runningServers: DetectedLocalServer[] = [];
    await Promise.all(
      serverProbes.map(async (probe) => {
        try {
          const res = await fetch(`${probe.baseUrl}/models`, { signal: AbortSignal.timeout(500) });
          if (!res.ok) return;
          const json = (await res.json()) as { data?: Array<{ id?: string }> };
          const models = (json.data ?? [])
            .map((m) => m.id)
            .filter((id): id is string => typeof id === 'string' && id.length > 0);
          runningServers.push({ name: probe.name, baseUrl: probe.baseUrl, models });
        } catch {
          // server not listening on loopback
        }
      })
    );

    return {
      runtimeBinaries: [...binaries],
      ggufFiles: [...ggufs],
      runningServers
    };
  }

  async start(profileId: string, config: LocalGgufConfig): Promise<LocalRuntimeStatus> {
    if (
      this.status.state === 'ready' &&
      this.status.profileId === profileId &&
      this.status.modelFilePath === config.modelFilePath &&
      this.child &&
      !this.child.killed
    ) {
      return this.getStatus();
    }

    await this.stop();

    if (!config.runtimeBinaryPath || !fsSync.existsSync(config.runtimeBinaryPath)) {
      const msg = `Managed llama.cpp binary not found at "${config.runtimeBinaryPath || '(unset)'}". Configure a verified llama-server binary in Settings → Models.`;
      this.updateStatus({ state: 'error', lastError: msg, profileId });
      throw new HexwrightError('LOCAL_RUNTIME_UNAVAILABLE', msg);
    }
    if (!config.modelFilePath || !fsSync.existsSync(config.modelFilePath)) {
      const msg = `GGUF model file not found at "${config.modelFilePath || '(unset)'}". Select a compatible .gguf file.`;
      this.updateStatus({ state: 'error', lastError: msg, profileId });
      throw new HexwrightError('LOCAL_RUNTIME_UNAVAILABLE', msg);
    }

    const port = await allocateLoopbackPort(config.port);

    // Attempt GPU first if preferred; automatically fall back to CPU (-ngl 0) if GPU launch fails
    if (config.preferGpu && config.gpuLayers > 0) {
      try {
        return await this.launchInstance(profileId, config, port, config.gpuLayers, false);
      } catch (err) {
        if (this.abortStart?.signal.aborted) {
          throw err;
        }
        this.appendLog('[Hexwright] GPU launch failed; retrying with CPU fallback (-ngl 0)...');
        await this.stopProcessOnly();
        return await this.launchInstance(profileId, config, port, 0, true);
      }
    }

    return this.launchInstance(profileId, config, port, 0, !config.preferGpu);
  }

  private async launchInstance(
    profileId: string,
    config: LocalGgufConfig,
    port: number,
    gpuLayers: number,
    usingCpuFallback: boolean
  ): Promise<LocalRuntimeStatus> {
    const endpointBase = `http://127.0.0.1:${port}`;
    this.abortStart = new AbortController();
    const signal = this.abortStart.signal;

    this.updateStatus({
      state: 'starting',
      profileId,
      runtimeBinaryPath: config.runtimeBinaryPath,
      modelFilePath: config.modelFilePath,
      endpointUrl: `${endpointBase}/v1`,
      pid: null,
      progressPercent: 5,
      usingCpuFallback,
      gpuLayers,
      contextSize: config.contextSize,
      lastError: null,
      logs: usingCpuFallback ? this.status.logs : []
    });

    const args = [
      '--model',
      config.modelFilePath,
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--ctx-size',
      String(config.contextSize),
      '--threads',
      String(config.threads),
      '--n-gpu-layers',
      String(gpuLayers)
    ];

    this.appendLog(`[Hexwright] Spawning ${config.runtimeBinaryPath} ${args.join(' ')}`);

    const child = spawn(config.runtimeBinaryPath, args, {
      cwd: path.dirname(config.runtimeBinaryPath),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    this.child = child;
    this.updateStatus({ state: 'loading', pid: child.pid ?? null, progressPercent: 15 });

    let exitedEarly: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    const getExited = (): { code: number | null; signal: NodeJS.Signals | null } | null => exitedEarly;
    child.on('exit', (code, sig) => {
      exitedEarly = { code, signal: sig };
      if (this.child === child) {
        this.child = null;
        if (this.status.state === 'ready') {
          this.updateStatus({ state: 'stopped', pid: null });
        }
      }
    });

    const handleLogChunk = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.appendLog(line);
        if (/load_tensors|loading model/i.test(line)) {
          this.updateStatus({ progressPercent: Math.max(this.status.progressPercent, 45) });
        } else if (/kv_cache|llama_context|warming up/i.test(line)) {
          this.updateStatus({ progressPercent: Math.max(this.status.progressPercent, 75) });
        } else if (/HTTP server listening|server is listening/i.test(line)) {
          this.updateStatus({ progressPercent: 95 });
        }
      }
    };

    child.stdout?.on('data', handleLogChunk);
    child.stderr?.on('data', handleLogChunk);

    // Poll loopback /health until model is loaded or process exits
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      if (signal.aborted) {
        await this.stopProcessOnly();
        throw new HexwrightError('RUN_CANCELLED', 'Local model loading cancelled by user.');
      }
      const exited = getExited();
      if (exited) {
        const memErr = classifyMemoryOrGpuError(this.status.logs);
        const msg =
          memErr ??
          `llama-server exited prematurely (code ${exited.code ?? 'null'}). Inspect Local Runtime logs for details.`;
        this.updateStatus({ state: 'error', lastError: msg, pid: null });
        throw new HexwrightError(memErr ? 'LOCAL_RUNTIME_OOM' : 'LOCAL_RUNTIME_START_FAILED', msg);
      }

      try {
        const health = await fetch(`${endpointBase}/health`, { signal: AbortSignal.timeout(1500) });
        if (health.ok) {
          const json = (await health.json().catch(() => ({ status: 'ok' }))) as { status?: string };
          if (json.status === 'ok' || json.status === undefined) {
            this.updateStatus({ state: 'ready', progressPercent: 100, lastError: null });
            return this.getStatus();
          }
          if (json.status === 'loading model') {
            this.updateStatus({ progressPercent: Math.min(90, this.status.progressPercent + 5) });
          }
        }
      } catch {
        // Server still binding or loading
      }
      await new Promise((r) => setTimeout(r, 400));
    }

    await this.stopProcessOnly();
    const timeoutMsg = 'Timed out waiting for managed llama-server to finish loading GGUF weights.';
    this.updateStatus({ state: 'error', lastError: timeoutMsg, pid: null });
    throw new HexwrightError('LOCAL_RUNTIME_START_FAILED', timeoutMsg);
  }

  async stop(): Promise<LocalRuntimeStatus> {
    this.abortStart?.abort();
    await this.stopProcessOnly();
    this.updateStatus({
      state: 'stopped',
      pid: null,
      progressPercent: 0
    });
    return this.getStatus();
  }

  private async stopProcessOnly(): Promise<void> {
    const proc = this.child;
    this.child = null;
    if (proc && proc.pid) {
      killProcessTree(proc.pid);
    }
  }

  private appendLog(line: string): void {
    const logs = [...this.status.logs, line];
    if (logs.length > MAX_LOG_LINES) {
      logs.splice(0, logs.length - MAX_LOG_LINES);
    }
    this.status = { ...this.status, logs };
    this.onStatusChange?.(this.getStatus());
  }

  private updateStatus(patch: Partial<LocalRuntimeStatus>): void {
    this.status = { ...this.status, ...patch };
    this.onStatusChange?.(this.getStatus());
  }
}
