import React, { useEffect, useRef, useState } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { AlertCircle, Play, Plus, Square, Terminal as TerminalIcon, Trash2 } from 'lucide-react';
import { DiagnosticItem, NamedTask, TaskExecutionResult, ThemeMode } from '@hexwright/contracts';
import { ipc } from '../lib/ipc';

interface TerminalPanelProps {
  style?: React.CSSProperties;
  theme: ThemeMode;
  workspaceId: string | null;
  allowedTasks: NamedTask[];
  taskRuns: TaskExecutionResult[];
  diagnostics: DiagnosticItem[];
  onJumpToDiagnostic: (d: DiagnosticItem) => void;
  onRunTask: (taskId?: string, customCommand?: string) => Promise<void>;
  onStopTask: (taskId: string) => Promise<void>;
  terminalEventStreamRef: React.MutableRefObject<((terminalId: string, data: string) => void) | null>;
}

export const TerminalPanel: React.FC<TerminalPanelProps> = ({
  style,
  theme,
  workspaceId,
  allowedTasks,
  taskRuns,
  diagnostics,
  onJumpToDiagnostic,
  onRunTask,
  onStopTask,
  terminalEventStreamRef
}) => {
  const [tab, setTab] = useState<'terminal' | 'tasks' | 'problems'>('terminal');
  const [terminalId, setTerminalId] = useState<string | null>(null);
  const [customCmd, setCustomCmd] = useState('');
  const mountRef = useRef<HTMLDivElement | null>(null);
  const xtermRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const termIdRef = useRef<string | null>(null);
  termIdRef.current = terminalId;

  const getTermTheme = (t: ThemeMode) =>
    t === 'glass-light'
      ? {
          background: '#f7f9fc',
          foreground: '#141821',
          cursor: '#8e1f32',
          selectionBackground: 'rgba(142, 31, 50, 0.20)'
        }
      : {
          background: '#0f1217',
          foreground: '#edf0f6',
          cursor: '#c9465b',
          selectionBackground: 'rgba(201, 70, 91, 0.28)'
        };

  useEffect(() => {
    terminalEventStreamRef.current = (id: string, data: string) => {
      if (id === termIdRef.current) {
        xtermRef.current?.write(data);
      }
    };
    return () => {
      terminalEventStreamRef.current = null;
    };
  }, [terminalEventStreamRef]);

  useEffect(() => {
    if (xtermRef.current) {
      xtermRef.current.options.theme = getTermTheme(theme);
    }
  }, [theme]);

  const startNewTerminal = async () => {
    if (!workspaceId) return;
    if (termIdRef.current) {
      await ipc.killTerminal(termIdRef.current).catch(() => {});
    }
    xtermRef.current?.dispose();

    const term = new XTerm({
      fontSize: 12.5,
      fontFamily: "'Cascadia Code', 'JetBrains Mono', Consolas, monospace",
      cursorBlink: true,
      theme: getTermTheme(theme)
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    xtermRef.current = term;
    fitRef.current = fit;

    if (mountRef.current) {
      mountRef.current.innerHTML = '';
      term.open(mountRef.current);
      fit.fit();
    }

    const cols = Math.max(40, term.cols || 90);
    const rows = Math.max(8, term.rows || 14);
    const created = await ipc.createTerminal(workspaceId, cols, rows);
    setTerminalId(created.terminalId);

    term.onData((data) => {
      void ipc.writeTerminal(created.terminalId, data);
    });
  };

  useEffect(() => {
    if (!mountRef.current) return;
    const obs = new ResizeObserver(() => {
      if (!fitRef.current || !xtermRef.current) return;
      try {
        fitRef.current.fit();
        if (termIdRef.current) {
          void ipc.resizeTerminal(termIdRef.current, xtermRef.current.cols, xtermRef.current.rows);
        }
      } catch {
        // ignore resize before open
      }
    });
    obs.observe(mountRef.current);
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    if (workspaceId && tab === 'terminal' && !termIdRef.current) {
      void startNewTerminal();
    }
  }, [workspaceId, tab]);

  const killCurrentTerminal = async () => {
    if (!terminalId) return;
    await ipc.killTerminal(terminalId).catch(() => {});
    setTerminalId(null);
    xtermRef.current?.writeln('\r\n[Terminal closed]');
  };

  const handleRunCustom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customCmd.trim()) return;
    await onRunTask(undefined, customCmd.trim());
    setCustomCmd('');
  };

  return (
    <section className="hw-glass-pane hw-bottom-pane" style={style} aria-label="Terminal and task output">
      <div className="hw-pane-header">
        <div className="hw-pill-segment" role="tablist" aria-label="Bottom panel tabs">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'terminal'}
            className={tab === 'terminal' ? 'active' : ''}
            onClick={() => setTab('terminal')}
            data-testid="bottom-tab-terminal"
          >
            <TerminalIcon size={12} style={{ marginRight: 4, verticalAlign: '-2px' }} />
            Developer Terminal
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'tasks'}
            className={tab === 'tasks' ? 'active' : ''}
            onClick={() => setTab('tasks')}
            data-testid="bottom-tab-tasks"
          >
            Agent Task Output ({taskRuns.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'problems'}
            className={tab === 'problems' ? 'active' : ''}
            onClick={() => setTab('problems')}
            data-testid="bottom-tab-problems"
          >
            Problems ({diagnostics.length})
          </button>
        </div>

        <div style={{ display: 'flex', gap: 6 }}>
          {tab === 'terminal' && workspaceId && (
            <>
              <button type="button" className="hw-btn" onClick={() => void startNewTerminal()} data-testid="btn-new-terminal">
                <Plus size={12} /> Restart Shell
              </button>
              {terminalId && (
                <button type="button" className="hw-btn hw-btn-icon" aria-label="Kill terminal" onClick={() => void killCurrentTerminal()}>
                  <Trash2 size={12} />
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Developer Interactive Terminal (kept mounted to preserve session!) */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: tab === 'terminal' ? 'flex' : 'none',
          flexDirection: 'column',
          padding: 6,
          background: theme === 'glass-light' ? '#f7f9fc' : '#0f1217'
        }}
      >
        {!workspaceId ? (
          <div style={{ padding: 12, color: 'var(--hw-text-muted)' }}>Open a workspace folder to start an interactive terminal.</div>
        ) : (
          <div ref={mountRef} style={{ flex: 1, minHeight: 0, width: '100%' }} data-testid="xterm-container" />
        )}
      </div>

      {/* Agent Task Output (completely isolated from Developer Terminal) */}
      {tab === 'tasks' && (
        <div className="hw-scroll" style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            {allowedTasks.map((t) => (
              <button
                key={t.id}
                type="button"
                className="hw-btn"
                onClick={() => void onRunTask(t.id)}
                data-testid={`btn-run-task-${t.name}`}
              >
                <Play size={11} /> {t.name}
              </button>
            ))}
            <form onSubmit={handleRunCustom} style={{ display: 'flex', gap: 4, flex: 1, minWidth: 220 }}>
              <input
                className="hw-input hw-mono"
                placeholder="Run verification command (e.g. npm test)..."
                value={customCmd}
                onChange={(e) => setCustomCmd(e.target.value)}
              />
              <button type="submit" className="hw-btn hw-btn-primary" disabled={!workspaceId || !customCmd.trim()}>
                Run
              </button>
            </form>
          </div>

          {taskRuns.length === 0 ? (
            <div style={{ color: 'var(--hw-text-muted)', padding: 6 }}>
              No automated task runs yet. Agent verification tasks execute in a sanitized environment with network disabled by default.
            </div>
          ) : (
            taskRuns.map((t) => (
              <div key={t.id} className="hw-card" data-testid={`task-run-${t.id}`}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span
                      className={`hw-badge ${
                        t.status === 'passed'
                          ? 'hw-badge-local'
                          : t.status === 'failed'
                            ? 'hw-badge-error'
                            : t.status === 'running'
                              ? 'hw-badge-accent'
                              : 'hw-badge-warn'
                      }`}
                    >
                      {t.status.toUpperCase()} {t.exitCode !== null ? `(exit ${t.exitCode})` : ''}
                    </span>
                    <span style={{ fontWeight: 600 }}>{t.taskName}</span>
                    <span className="hw-mono" style={{ fontSize: 11, color: 'var(--hw-text-secondary)' }}>
                      {[t.command, ...t.args].join(' ')}
                    </span>
                    <span className="hw-badge">{t.networkDisabled ? 'Network Off' : 'Network Allowed'}</span>
                    <span style={{ fontSize: 11, color: 'var(--hw-text-muted)' }}>{t.durationMs}ms</span>
                  </div>
                  {t.status === 'running' && (
                    <button type="button" className="hw-btn hw-btn-danger" onClick={() => void onStopTask(t.id)}>
                      <Square size={11} /> Stop
                    </button>
                  )}
                </div>
                <div style={{ fontSize: 11, color: 'var(--hw-text-muted)', marginBottom: 4 }}>
                  cwd: {t.cwd} | runner: {t.isolationMode}
                </div>
                {(t.stdout || t.stderr) && (
                  <pre
                    className="hw-mono"
                    style={{
                      margin: 0,
                      padding: 8,
                      borderRadius: 8,
                      background: 'var(--hw-editor-surface)',
                      fontSize: 11.5,
                      maxHeight: 160,
                      overflow: 'auto',
                      whiteSpace: 'pre-wrap'
                    }}
                  >
                    {t.stdout}
                    {t.stderr ? `\n${t.stderr}` : ''}
                    {t.truncated ? '\n[Output truncated at runner limit]' : ''}
                  </pre>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {/* TypeScript / JavaScript Diagnostics */}
      {tab === 'problems' && (
        <div className="hw-scroll" style={{ padding: 8 }}>
          {diagnostics.length === 0 ? (
            <div style={{ padding: 8, color: 'var(--hw-text-muted)' }}>No diagnostics detected in open files.</div>
          ) : (
            diagnostics.map((d, idx) => (
              <button
                key={`${d.relativePath}:${d.startLine}:${d.code}:${idx}`}
                type="button"
                className="hw-tree-row"
                onClick={() => onJumpToDiagnostic(d)}
              >
                <AlertCircle
                  size={13}
                  style={{ color: d.severity === 'error' ? 'var(--hw-error)' : 'var(--hw-warning)', flexShrink: 0 }}
                />
                <span className="hw-badge">{d.severity.toUpperCase()}</span>
                <span style={{ fontWeight: 600 }}>
                  {d.relativePath}:{d.startLine}:{d.startColumn}
                </span>
                <span style={{ color: 'var(--hw-text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {d.message} (TS{d.code})
                </span>
              </button>
            ))
          )}
        </div>
      )}
    </section>
  );
};
