import { spawn } from 'node:child_process';
import { HexwrightError, McpServerConfig } from '@hexwright/contracts';
import { killProcessTree } from './localInference.js';

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

/**
 * Lightweight stdio JSON-RPC 2.0 Model Context Protocol (MCP) client.
 * Spawns a trusted user-configured MCP server process, performs `initialize`,
 * invokes `tools/list` or `tools/call`, and cleanly terminates the process tree.
 */
export class McpStdioClient {
  private async sendRpcSequence(
    server: McpServerConfig,
    cwd: string,
    requestMethod: string,
    requestParams: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (!server.enabled) {
      throw new HexwrightError('APPROVAL_DENIED', `MCP server "${server.name}" is disabled.`);
    }

    return new Promise((resolve, reject) => {
      const child = spawn(server.command, server.args, {
        cwd,
        env: { ...process.env, ...server.env },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });

      let stdoutBuf = '';
      let stderrText = '';
      let settled = false;
      const targetId = 2;

      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
        clearTimeout(timer);
        if (child.pid) killProcessTree(child.pid);
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const succeed = (val: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      };

      const onAbort = () => fail(new HexwrightError('RUN_CANCELLED', `MCP call to "${server.name}" cancelled.`));
      signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        fail(new HexwrightError('INTERNAL_ERROR', `MCP server "${server.name}" timed out. ${stderrText.slice(0, 300)}`));
      }, 15_000);

      child.stderr?.on('data', (b: Buffer) => {
        stderrText += b.toString('utf8');
      });

      child.on('error', (err) => fail(new HexwrightError('INTERNAL_ERROR', `Failed to launch MCP server "${server.name}": ${err.message}`)));
      child.on('exit', (code) => {
        if (!settled) {
          fail(new HexwrightError('INTERNAL_ERROR', `MCP server "${server.name}" exited (code ${code ?? 'null'}): ${stderrText.slice(0, 300)}`));
        }
      });

      const writeMsg = (msg: Record<string, unknown>) => {
        child.stdin?.write(`${JSON.stringify(msg)}\n`);
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        let idx: number;
        while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line) continue;
          let parsed: { id?: number; result?: unknown; error?: { message?: string } };
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }
          if (parsed.id === 1) {
            // Initialized -> send notifications/initialized then actual tool request
            writeMsg({ jsonrpc: '2.0', method: 'notifications/initialized' });
            writeMsg({ jsonrpc: '2.0', id: targetId, method: requestMethod, params: requestParams });
          } else if (parsed.id === targetId) {
            if (parsed.error) {
              fail(new HexwrightError('INTERNAL_ERROR', parsed.error.message || 'MCP server returned an error'));
            } else {
              succeed(parsed.result);
            }
          }
        }
      });

      // Kick off MCP handshake
      writeMsg({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'Hexwright', version: '1.0.0' }
        }
      });
    });
  }

  async listTools(server: McpServerConfig, cwd: string, signal?: AbortSignal): Promise<McpToolDescriptor[]> {
    const res = (await this.sendRpcSequence(server, cwd, 'tools/list', {}, signal)) as {
      tools?: McpToolDescriptor[];
    };
    return res?.tools ?? [];
  }

  async callTool(
    server: McpServerConfig,
    cwd: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<unknown> {
    return this.sendRpcSequence(server, cwd, 'tools/call', { name: toolName, arguments: args }, signal);
  }
}
