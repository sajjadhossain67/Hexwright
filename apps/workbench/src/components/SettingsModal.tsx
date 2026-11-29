import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Cpu,
  Download,
  Eye,
  EyeOff,
  FolderOpen,
  KeyRound,
  Moon,
  Play,
  Plus,
  RefreshCw,
  Shield,
  Square,
  Sun,
  Trash2,
  X
} from 'lucide-react';
import {
  AppPreferences,
  ConnectionTestResult,
  LocalRuntimeStatus,
  NamedTask,
  ProviderProfile,
  ProviderProtocol,
  WorkspaceSettings
} from '@hexwright/contracts';
import { ipc } from '../lib/ipc';

interface SettingsModalProps {
  open: boolean;
  initialTab?: 'models' | 'local' | 'workspace' | 'appearance';
  preferences: AppPreferences;
  vaultBackend: string;
  isolationNote: string;
  profiles: ProviderProfile[];
  workspace: WorkspaceSettings | null;
  localRuntimeStatus: LocalRuntimeStatus | null;
  onClose: () => void;
  onUpdatePreferences: (patch: Partial<AppPreferences>) => Promise<void>;
  onRefreshProviders: () => Promise<void>;
  onUpdateWorkspace: (patch: Partial<WorkspaceSettings>) => Promise<void>;
  onDeleteWorkspaceHistory: () => Promise<void>;
}

interface ProviderPreset {
  id: string;
  label: string;
  displayName: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  modelId: string;
  isLocal: boolean;
  headers?: Array<{ name: string; value: string; isSecret: boolean }>;
}

const PROVIDER_PRESETS: ProviderPreset[] = [
  { id: 'custom', label: 'Custom Endpoint', displayName: 'Custom Provider', protocol: 'openai-compatible', baseUrl: 'https://api.example.com/v1', modelId: '', isLocal: false },
  { id: 'openai', label: 'OpenAI', displayName: 'OpenAI', protocol: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', modelId: 'gpt-4.1', isLocal: false },
  { id: 'anthropic', label: 'Anthropic', displayName: 'Anthropic Claude', protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com/v1', modelId: 'claude-sonnet-4-5', isLocal: false },
  { id: 'openrouter', label: 'OpenRouter', displayName: 'OpenRouter', protocol: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1', modelId: 'anthropic/claude-sonnet-4', isLocal: false },
  { id: 'gemini', label: 'Google Gemini', displayName: 'Google Gemini', protocol: 'openai-compatible', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', modelId: 'gemini-2.5-pro', isLocal: false },
  { id: 'deepseek', label: 'DeepSeek', displayName: 'DeepSeek', protocol: 'openai-compatible', baseUrl: 'https://api.deepseek.com/v1', modelId: 'deepseek-chat', isLocal: false },
  { id: 'groq', label: 'Groq', displayName: 'Groq', protocol: 'openai-compatible', baseUrl: 'https://api.groq.com/openai/v1', modelId: 'llama-3.3-70b-versatile', isLocal: false },
  { id: 'xai', label: 'xAI (Grok)', displayName: 'xAI Grok', protocol: 'openai-compatible', baseUrl: 'https://api.x.ai/v1', modelId: 'grok-3', isLocal: false },
  { id: 'azure', label: 'Azure OpenAI', displayName: 'Azure OpenAI', protocol: 'openai-compatible', baseUrl: 'https://YOUR-RESOURCE.openai.azure.com/openai/deployments/YOUR-DEPLOYMENT?api-version=2024-10-21', modelId: 'gpt-4o', isLocal: false, headers: [{ name: 'api-key', value: '', isSecret: true }] },
  { id: 'ollama', label: 'Ollama (Local)', displayName: 'Ollama Local', protocol: 'local-server', baseUrl: 'http://127.0.0.1:11434/v1', modelId: 'qwen3:4b', isLocal: true },
  { id: 'lmstudio', label: 'LM Studio (Local)', displayName: 'LM Studio', protocol: 'local-server', baseUrl: 'http://127.0.0.1:1234/v1', modelId: 'local-model', isLocal: true },
  { id: 'gguf', label: 'Local GGUF File', displayName: 'Local GGUF Model', protocol: 'local-gguf', baseUrl: '', modelId: '', isLocal: true }
];

function previewRequestUrl(protocol: ProviderProtocol, rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) return '(enter Base URL)';
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    const suffix =
      protocol === 'anthropic-messages'
        ? '/messages'
        : protocol === 'custom-example'
          ? '/generate'
          : '/chat/completions';
    parsed.pathname = cleanPath.toLowerCase().endsWith(suffix) ? cleanPath : `${cleanPath}${suffix}`;
    return `POST ${parsed.toString()}`;
  } catch {
    return 'Invalid URL format (include https:// or http://)';
  }
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  initialTab = 'models',
  preferences,
  vaultBackend,
  isolationNote,
  profiles,
  workspace,
  localRuntimeStatus,
  onClose,
  onUpdatePreferences,
  onRefreshProviders,
  onUpdateWorkspace,
  onDeleteWorkspaceHistory
}) => {
  const [tab, setTab] = useState<'models' | 'local' | 'workspace' | 'appearance'>(initialTab);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [displayName, setDisplayName] = useState('');
  const [protocol, setProtocol] = useState<ProviderProtocol>('openai-compatible');
  const [baseUrl, setBaseUrl] = useState('https://api.openai.com/v1');
  const [modelId, setModelId] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [hasStoredApiKey, setHasStoredApiKey] = useState(false);
  const [clearStoredApiKey, setClearStoredApiKey] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [headers, setHeaders] = useState<Array<{ name: string; value: string; secretRef?: string | null; isSecret: boolean }>>([]);
  const [capStreaming, setCapStreaming] = useState(true);
  const [capToolCalls, setCapToolCalls] = useState(true);
  const [capImageInput, setCapImageInput] = useState(false);
  const [capModelListing, setCapModelListing] = useState(true);
  const [capUsage, setCapUsage] = useState(true);
  const [capContextSize, setCapContextSize] = useState(32768);

  // Local GGUF profile fields
  const [ggufRuntimePath, setGgufRuntimePath] = useState('');
  const [ggufModelPath, setGgufModelPath] = useState('');
  const [ggufContextSize, setGgufContextSize] = useState(8192);
  const [ggufPreferGpu, setGgufPreferGpu] = useState(true);
  const [ggufGpuLayers, setGgufGpuLayers] = useState(99);
  const [ggufThreads, setGgufThreads] = useState(4);
  const [detectedAssets, setDetectedAssets] = useState<{
    runtimeBinaries: string[];
    ggufFiles: string[];
    runningServers: Array<{ name: string; baseUrl: string; models: string[] }>;
  }>({
    runtimeBinaries: [],
    ggufFiles: [],
    runningServers: []
  });

  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [discoveredModels, setDiscoveredModels] = useState<string[]>([]);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Workspace tasks editor
  const [newTaskName, setNewTaskName] = useState('test');
  const [newTaskCmd, setNewTaskCmd] = useState('npm');
  const [newTaskArgs, setNewTaskArgs] = useState('test');
  const [newTaskAuto, setNewTaskAuto] = useState(true);
  const [instructionsDraft, setInstructionsDraft] = useState('');

  useEffect(() => {
    if (open) {
      setTab(initialTab);
      setInstructionsDraft(workspace?.instructions ?? '');
      void ipc.detectLocalAssets().then(setDetectedAssets).catch(() => {});
    }
  }, [open, initialTab, workspace?.id]);

  if (!open) return null;

  const loadProfileIntoForm = (p: ProviderProfile) => {
    setEditingId(p.id);
    setDisplayName(p.displayName);
    setProtocol(p.protocol);
    setBaseUrl(p.baseUrl);
    setModelId(p.modelId);
    setApiKey('');
    setHasStoredApiKey(p.hasApiKey);
    setClearStoredApiKey(false);
    setShowApiKey(false);
    setHeaders(
      p.headers.map((h) => ({
        name: h.name,
        value: h.value ?? '',
        secretRef: h.secretRef ?? null,
        isSecret: h.isSecret
      }))
    );
    setCapStreaming(p.capabilities.streaming);
    setCapToolCalls(p.capabilities.toolCalls);
    setCapImageInput(Boolean(p.capabilities.imageInput));
    setCapModelListing(p.capabilities.modelListing);
    setCapUsage(p.capabilities.usageReporting);
    setCapContextSize(p.capabilities.contextSize);
    if (p.localGguf) {
      setGgufRuntimePath(p.localGguf.runtimeBinaryPath);
      setGgufModelPath(p.localGguf.modelFilePath);
      setGgufContextSize(p.localGguf.contextSize);
      setGgufPreferGpu(p.localGguf.preferGpu);
      setGgufGpuLayers(p.localGguf.gpuLayers);
      setGgufThreads(p.localGguf.threads);
    }
    setTestResult(null);
    setStatusMessage(null);
  };

  const applyPreset = (preset: ProviderPreset) => {
    setEditingId(null);
    setProtocol(preset.protocol);
    setDisplayName(preset.displayName);
    setBaseUrl(preset.baseUrl);
    setModelId(preset.modelId);
    setApiKey('');
    setHasStoredApiKey(false);
    setClearStoredApiKey(false);
    setShowApiKey(false);
    setHeaders((preset.headers ?? []).map((h) => ({ ...h, secretRef: null })));
    setCapStreaming(true);
    setCapToolCalls(true);
    setCapModelListing(preset.protocol !== 'custom-example' && preset.id !== 'azure');
    setCapUsage(true);
    setCapContextSize(preset.protocol === 'local-gguf' ? 8192 : 32768);
    if (preset.protocol === 'local-gguf') {
      if (!ggufRuntimePath && detectedAssets.runtimeBinaries[0]) setGgufRuntimePath(detectedAssets.runtimeBinaries[0]);
      if (!ggufModelPath && detectedAssets.ggufFiles[0]) {
        setGgufModelPath(detectedAssets.ggufFiles[0]);
        setModelId(detectedAssets.ggufFiles[0].split(/[\\/]/).pop() ?? 'local-gguf');
      }
    }
    setTestResult(null);
    setStatusMessage(null);
  };

  const resetForm = (nextProtocol: ProviderProtocol = 'openai-compatible') => {
    setEditingId(null);
    setProtocol(nextProtocol);
    setDisplayName(
      nextProtocol === 'local-gguf'
        ? 'Local GGUF Model'
        : nextProtocol === 'local-server'
          ? 'Local Model Server'
          : nextProtocol === 'anthropic-messages'
            ? 'Anthropic Claude'
            : ''
    );
    setBaseUrl(
      nextProtocol === 'local-server'
        ? 'http://127.0.0.1:11434/v1'
        : nextProtocol === 'anthropic-messages'
          ? 'https://api.anthropic.com/v1'
          : nextProtocol === 'local-gguf'
            ? ''
            : 'https://api.openai.com/v1'
    );
    setModelId('');
    setApiKey('');
    setHasStoredApiKey(false);
    setClearStoredApiKey(false);
    setShowApiKey(false);
    setHeaders([]);
    setCapStreaming(true);
    setCapToolCalls(true);
    setCapModelListing(nextProtocol !== 'custom-example');
    setCapUsage(true);
    setCapContextSize(nextProtocol === 'local-gguf' ? 8192 : 32768);
    if (nextProtocol === 'local-gguf') {
      if (!ggufRuntimePath && detectedAssets.runtimeBinaries[0]) setGgufRuntimePath(detectedAssets.runtimeBinaries[0]);
      if (!ggufModelPath && detectedAssets.ggufFiles[0]) {
        setGgufModelPath(detectedAssets.ggufFiles[0]);
        setModelId(detectedAssets.ggufFiles[0].split(/[\\/]/).pop() ?? 'local-gguf');
      }
    }
    setTestResult(null);
    setStatusMessage(null);
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMessage(null);
    try {
      const saved = await ipc.saveProvider({
        id: editingId ?? undefined,
        displayName: displayName.trim() || modelId.trim() || 'Model Profile',
        protocol,
        baseUrl: baseUrl.trim(),
        modelId: modelId.trim(),
        apiKey: apiKey.trim() || undefined,
        clearApiKey: clearStoredApiKey && !apiKey.trim(),
        headers: headers
          .filter((h) => h.name.trim().length > 0)
          .map((h) => ({
            name: h.name.trim(),
            value: h.value,
            secretRef: h.secretRef ?? null,
            isSecret: h.isSecret
          })),
        capabilities: {
          text: true,
          streaming: capStreaming,
          toolCalls: capToolCalls,
          imageInput: capImageInput,
          modelListing: capModelListing,
          usageReporting: capUsage,
          contextSize: protocol === 'local-gguf' ? ggufContextSize : capContextSize
        },
        isLocal: protocol === 'local-server' || protocol === 'local-gguf',
        localGguf:
          protocol === 'local-gguf'
            ? {
                runtimeBinaryPath: ggufRuntimePath.trim(),
                modelFilePath: ggufModelPath.trim(),
                contextSize: ggufContextSize,
                preferGpu: ggufPreferGpu,
                gpuLayers: ggufGpuLayers,
                threads: ggufThreads,
                port: 0
              }
            : undefined
      });
      await onRefreshProviders();
      loadProfileIntoForm(saved);
      setStatusMessage(`Saved profile "${saved.displayName}" (${vaultBackend} vault).`);
    } catch (err) {
      setStatusMessage(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleTestProfile = async (profileId: string) => {
    setTestingId(profileId);
    setTestResult(null);
    try {
      const res = await ipc.testProvider(profileId);
      setTestResult(res);
      if (res.discoveredModels && res.discoveredModels.length > 0) {
        setDiscoveredModels(res.discoveredModels.map((m) => m.id));
      }
    } catch (err) {
      setTestResult({
        ok: false,
        latencyMs: 0,
        listingSupported: false,
        error: { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err), retryable: false }
      });
    } finally {
      setTestingId(null);
    }
  };

  const handleDiscoverModels = async (profileId: string) => {
    const res = await ipc.listProviderModels(profileId);
    setDiscoveredModels(res.models.map((m) => m.id));
    setStatusMessage(
      res.supported
        ? `Discovered ${res.models.length} model(s).`
        : res.warning ?? 'Endpoint does not expose a model list; enter model ID manually.'
    );
  };

  const handleExportSettings = async () => {
    const data = await ipc.exportSettings();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'hexwright-settings-redacted.json';
    a.click();
    URL.revokeObjectURL(url);
    setStatusMessage('Exported settings JSON with all API keys and secret headers stripped.');
  };

  const handleAddTask = async () => {
    if (!workspace || !newTaskName.trim() || !newTaskCmd.trim()) return;
    const task: NamedTask = {
      id: `task_${Date.now()}`,
      name: newTaskName.trim(),
      command: newTaskCmd.trim(),
      args: newTaskArgs
        .trim()
        .split(/\s+/)
        .filter(Boolean),
      cwd: '.',
      allowNetwork: false,
      autoApprove: newTaskAuto
    };
    await onUpdateWorkspace({ allowedTasks: [...workspace.allowedTasks, task] });
    setNewTaskName('');
    setNewTaskCmd('');
    setNewTaskArgs('');
  };

  const ggufProfiles = profiles.filter((p) => p.protocol === 'local-gguf');

  return (
    <div className="hw-modal-backdrop" onClick={onClose} role="dialog" aria-modal="true" aria-label="Settings">
      <div className="hw-modal" onClick={(e) => e.stopPropagation()} data-testid="settings-modal">
        {/* Header */}
        <div className="hw-pane-header" style={{ padding: '12px 16px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <span style={{ fontWeight: 700, fontSize: 15 }}>Settings</span>
            <div className="hw-pill-segment" role="tablist">
              <button type="button" className={tab === 'models' ? 'active' : ''} onClick={() => setTab('models')} data-testid="settings-tab-models">
                Models & Providers
              </button>
              <button type="button" className={tab === 'local' ? 'active' : ''} onClick={() => setTab('local')} data-testid="settings-tab-local">
                Local GGUF Runtime
              </button>
              <button type="button" className={tab === 'workspace' ? 'active' : ''} onClick={() => setTab('workspace')} data-testid="settings-tab-workspace">
                Workspace & Permissions
              </button>
              <button type="button" className={tab === 'appearance' ? 'active' : ''} onClick={() => setTab('appearance')} data-testid="settings-tab-appearance">
                Appearance & General
              </button>
            </div>
          </div>
          <button type="button" className="hw-btn hw-btn-ghost hw-btn-icon" aria-label="Close settings" onClick={onClose} data-testid="btn-close-settings">
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="hw-scroll" style={{ padding: 16 }}>
          {tab === 'models' && (
            <div style={{ display: 'grid', gridTemplateColumns: '260px 1fr', gap: 16 }}>
              {/* Profile List */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button type="button" className="hw-btn hw-btn-primary" style={{ flex: 1 }} onClick={() => resetForm('openai-compatible')} data-testid="btn-add-provider">
                    <Plus size={13} /> New Profile
                  </button>
                  <button type="button" className="hw-btn" onClick={() => resetForm('local-gguf')}>
                    + GGUF
                  </button>
                </div>

                {profiles.length === 0 ? (
                  <div className="hw-card" style={{ color: 'var(--hw-text-muted)' }}>
                    No providers added yet. Add any OpenAI-compatible endpoint, Anthropic API, local server, or local GGUF file.
                  </div>
                ) : (
                  profiles.map((p) => (
                    <div
                      key={p.id}
                      className="hw-card"
                      style={{
                        cursor: 'pointer',
                        borderColor: editingId === p.id ? 'var(--hw-accent-bright)' : undefined
                      }}
                      onClick={() => loadProfileIntoForm(p)}
                      data-testid={`provider-item-${p.id}`}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                        <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.displayName}</strong>
                        <span className={`hw-badge ${p.isLocal ? 'hw-badge-local' : 'hw-badge-hosted'}`}>
                          {p.isLocal ? 'Local' : 'Hosted'}
                        </span>
                      </div>
                      <div className="hw-mono" style={{ fontSize: 11, color: 'var(--hw-text-secondary)', marginTop: 4 }}>
                        {p.protocol} · {p.modelId}
                      </div>
                      <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                        <button
                          type="button"
                          className="hw-btn"
                          style={{ height: 24, fontSize: 11 }}
                          disabled={testingId === p.id}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleTestProfile(p.id);
                          }}
                          data-testid={`btn-test-provider-${p.id}`}
                        >
                          {testingId === p.id ? 'Testing...' : 'Test'}
                        </button>
                        <button
                          type="button"
                          className="hw-btn hw-btn-danger"
                          style={{ height: 24, fontSize: 11 }}
                          onClick={async (e) => {
                            e.stopPropagation();
                            await ipc.deleteProvider(p.id);
                            await onRefreshProviders();
                            if (editingId === p.id) resetForm();
                          }}
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>

              {/* Profile Form */}
              <form onSubmit={handleSaveProfile} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {/* 1-Click Provider Quick-Fill Presets (all fields remain 100% editable) */}
                <div>
                  <div style={{ fontSize: 11, color: 'var(--hw-text-muted)', marginBottom: 5 }}>
                    Quick-Fill Presets (or enter any custom endpoint & API key below)
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                    {PROVIDER_PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        className="hw-btn"
                        style={{ height: 23, fontSize: 11, padding: '0 8px' }}
                        onClick={() => applyPreset(preset)}
                        data-testid={`preset-provider-${preset.id}`}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                  <label>
                    <div style={{ fontSize: 11.5, color: 'var(--hw-text-secondary)', marginBottom: 4 }}>Display Name</div>
                    <input
                      className="hw-input"
                      required
                      placeholder="e.g. OpenRouter / Local Qwen3"
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                      data-testid="input-provider-name"
                    />
                  </label>
                  <label>
                    <div style={{ fontSize: 11.5, color: 'var(--hw-text-secondary)', marginBottom: 4 }}>Wire Protocol Adapter</div>
                    <select
                      className="hw-select"
                      value={protocol}
                      onChange={(e) => setProtocol(e.target.value as ProviderProtocol)}
                      data-testid="select-provider-protocol"
                    >
                      <option value="openai-compatible">OpenAI-Compatible Chat Completions</option>
                      <option value="anthropic-messages">Anthropic Messages API</option>
                      <option value="local-server">Running Local Server (Ollama / LM Studio / llama.cpp)</option>
                      <option value="local-gguf">Managed Local GGUF File (llama.cpp)</option>
                      <option value="custom-example">Custom Wire Protocol (Example Adapter)</option>
                    </select>
                  </label>
                </div>

                {protocol !== 'local-gguf' ? (
                  <label>
                    <div style={{ fontSize: 11.5, color: 'var(--hw-text-secondary)', marginBottom: 4 }}>
                      Base URL (custom URL prefixes & query params preserved)
                    </div>
                    <input
                      className="hw-input hw-mono"
                      placeholder="https://api.example.com/custom/v1"
                      value={baseUrl}
                      onChange={(e) => setBaseUrl(e.target.value)}
                      data-testid="input-provider-baseurl"
                    />
                    <div className="hw-mono" style={{ fontSize: 10.5, color: 'var(--hw-text-muted)', marginTop: 4 }} data-testid="provider-endpoint-preview">
                      {previewRequestUrl(protocol, baseUrl)}
                    </div>
                  </label>
                ) : (
                  <div className="hw-card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div style={{ fontWeight: 600 }}>Local GGUF Runtime & Weights</div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        className="hw-input hw-mono"
                        placeholder="Path to llama-server.exe"
                        value={ggufRuntimePath}
                        onChange={(e) => setGgufRuntimePath(e.target.value)}
                      />
                      <button
                        type="button"
                        className="hw-btn"
                        onClick={async () => {
                          const f = await ipc.selectFile();
                          if (f) setGgufRuntimePath(f);
                        }}
                      >
                        <FolderOpen size={12} />
                      </button>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        className="hw-input hw-mono"
                        placeholder="Path to compatible .gguf weights"
                        value={ggufModelPath}
                        onChange={(e) => {
                          setGgufModelPath(e.target.value);
                          if (!modelId) setModelId(e.target.value.split(/[\\/]/).pop() ?? 'local-gguf');
                        }}
                      />
                      <button
                        type="button"
                        className="hw-btn"
                        onClick={async () => {
                          const f = await ipc.selectFile();
                          if (f) {
                            setGgufModelPath(f);
                            setModelId(f.split(/[\\/]/).pop() ?? 'local-gguf');
                          }
                        }}
                      >
                        <FolderOpen size={12} />
                      </button>
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
                      <label>
                        <div style={{ fontSize: 11, color: 'var(--hw-text-secondary)' }}>Context Size</div>
                        <input
                          type="number"
                          className="hw-input"
                          value={ggufContextSize}
                          onChange={(e) => setGgufContextSize(Number(e.target.value))}
                        />
                      </label>
                      <label>
                        <div style={{ fontSize: 11, color: 'var(--hw-text-secondary)' }}>GPU Layers (-ngl)</div>
                        <input
                          type="number"
                          className="hw-input"
                          value={ggufGpuLayers}
                          onChange={(e) => setGgufGpuLayers(Number(e.target.value))}
                        />
                      </label>
                      <label>
                        <div style={{ fontSize: 11, color: 'var(--hw-text-secondary)' }}>CPU Threads</div>
                        <input
                          type="number"
                          className="hw-input"
                          value={ggufThreads}
                          onChange={(e) => setGgufThreads(Number(e.target.value))}
                        />
                      </label>
                    </div>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <input type="checkbox" checked={ggufPreferGpu} onChange={(e) => setGgufPreferGpu(e.target.checked)} />
                      Prefer GPU acceleration (automatic CPU fallback on VRAM error)
                    </label>
                  </div>
                )}

                <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8, alignItems: 'end' }}>
                  <label>
                    <div style={{ fontSize: 11.5, color: 'var(--hw-text-secondary)', marginBottom: 4 }}>
                      Model ID (manual entry always supported)
                    </div>
                    <input
                      className="hw-input hw-mono"
                      required
                      placeholder="e.g. gpt-4.1 / claude-sonnet-4-5 / qwen3:4b"
                      value={modelId}
                      onChange={(e) => setModelId(e.target.value)}
                      data-testid="input-provider-model"
                    />
                  </label>
                  {editingId && protocol !== 'local-gguf' && (
                    <button type="button" className="hw-btn" onClick={() => void handleDiscoverModels(editingId)}>
                      <RefreshCw size={12} /> Discover
                    </button>
                  )}
                </div>

                {discoveredModels.length > 0 && (
                  <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                    {discoveredModels.slice(0, 12).map((m) => (
                      <button key={m} type="button" className="hw-badge" style={{ cursor: 'pointer' }} onClick={() => setModelId(m)}>
                        {m}
                      </button>
                    ))}
                  </div>
                )}

                {protocol !== 'local-gguf' && (
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                      <span style={{ fontSize: 11.5, color: 'var(--hw-text-secondary)' }}>
                        <KeyRound size={11} style={{ marginRight: 4 }} />
                        API Key (optional for local servers · stored in {vaultBackend})
                      </span>
                      {hasStoredApiKey && !clearStoredApiKey && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span className="hw-badge hw-badge-local" data-testid="badge-apikey-stored">
                            Key Stored in Vault
                          </span>
                          <button
                            type="button"
                            className="hw-btn hw-btn-ghost"
                            style={{ height: 20, fontSize: 10.5, padding: '0 6px' }}
                            onClick={() => {
                              setClearStoredApiKey(true);
                              setApiKey('');
                            }}
                          >
                            Clear Key
                          </button>
                        </div>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        type={showApiKey ? 'text' : 'password'}
                        className="hw-input hw-mono"
                        placeholder={
                          hasStoredApiKey && !clearStoredApiKey
                            ? 'Stored in OS vault — leave blank to keep or enter a new key'
                            : 'sk-... (paste any provider API key)'
                        }
                        value={apiKey}
                        onChange={(e) => {
                          setApiKey(e.target.value);
                          if (e.target.value.length > 0) setClearStoredApiKey(false);
                        }}
                        data-testid="input-provider-apikey"
                      />
                      <button
                        type="button"
                        className="hw-btn hw-btn-icon"
                        aria-label={showApiKey ? 'Hide API key' : 'Show API key'}
                        onClick={() => setShowApiKey((v) => !v)}
                      >
                        {showApiKey ? <EyeOff size={13} /> : <Eye size={13} />}
                      </button>
                    </div>
                  </div>
                )}

                {/* Custom Headers */}
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                    <span style={{ fontSize: 11.5, color: 'var(--hw-text-secondary)' }}>Custom Headers (e.g. api-key, X-Title, HTTP-Referer)</span>
                    <button
                      type="button"
                      className="hw-btn"
                      style={{ height: 22, fontSize: 11 }}
                      onClick={() => setHeaders((prev) => [...prev, { name: '', value: '', secretRef: null, isSecret: false }])}
                      data-testid="btn-add-header"
                    >
                      + Header
                    </button>
                  </div>
                  {headers.map((h, i) => (
                    <div key={i} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr auto auto', gap: 6, marginBottom: 4 }}>
                      <input
                        className="hw-input hw-mono"
                        placeholder="Header-Name"
                        value={h.name}
                        onChange={(e) =>
                          setHeaders((prev) => prev.map((x, idx) => (idx === i ? { ...x, name: e.target.value } : x)))
                        }
                        data-testid={`input-header-name-${i}`}
                      />
                      <input
                        type={h.isSecret ? 'password' : 'text'}
                        className="hw-input hw-mono"
                        placeholder={
                          h.isSecret && h.secretRef
                            ? 'Stored in vault (leave blank to keep)'
                            : h.isSecret
                              ? 'Secret header value'
                              : 'Value'
                        }
                        value={h.value}
                        onChange={(e) =>
                          setHeaders((prev) => prev.map((x, idx) => (idx === i ? { ...x, value: e.target.value } : x)))
                        }
                        data-testid={`input-header-value-${i}`}
                      />
                      <label className="hw-badge">
                        <input
                          type="checkbox"
                          checked={h.isSecret}
                          onChange={(e) =>
                            setHeaders((prev) => prev.map((x, idx) => (idx === i ? { ...x, isSecret: e.target.checked } : x)))
                          }
                          data-testid={`toggle-header-secret-${i}`}
                        />
                        Secret
                      </label>
                      <button
                        type="button"
                        className="hw-btn hw-btn-icon"
                        onClick={() => setHeaders((prev) => prev.filter((_, idx) => idx !== i))}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>

                {/* Independent Capability Flags */}
                <div className="hw-card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ fontWeight: 600, fontSize: 12 }}>Declared Capabilities</div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                      <input type="checkbox" checked={capStreaming} onChange={(e) => setCapStreaming(e.target.checked)} />
                      Streaming
                    </label>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                      <input type="checkbox" checked={capToolCalls} onChange={(e) => setCapToolCalls(e.target.checked)} />
                      Native Tool Calls
                    </label>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                      <input type="checkbox" checked={capImageInput} onChange={(e) => setCapImageInput(e.target.checked)} />
                      Image Input (Vision)
                    </label>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                      <input type="checkbox" checked={capModelListing} onChange={(e) => setCapModelListing(e.target.checked)} />
                      Model Listing
                    </label>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                      <input type="checkbox" checked={capUsage} onChange={(e) => setCapUsage(e.target.checked)} />
                      Usage Reporting
                    </label>
                  </div>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span style={{ fontSize: 11.5, color: 'var(--hw-text-secondary)' }}>Context Window (tokens):</span>
                    <input
                      type="number"
                      className="hw-input"
                      style={{ width: 120 }}
                      value={capContextSize}
                      onChange={(e) => setCapContextSize(Number(e.target.value))}
                    />
                  </label>
                </div>

                <div style={{ display: 'flex', gap: 8 }}>
                  <button type="submit" className="hw-btn hw-btn-primary" data-testid="btn-save-provider">
                    Save Provider Profile
                  </button>
                  {editingId && (
                    <button
                      type="button"
                      className="hw-btn"
                      disabled={testingId === editingId}
                      onClick={() => void handleTestProfile(editingId)}
                      data-testid="btn-test-selected-provider"
                    >
                      {testingId === editingId ? 'Sending Synthetic Probe...' : 'Test Connection'}
                    </button>
                  )}
                </div>

                {statusMessage && (
                  <div className={statusMessage.startsWith('Error:') ? 'hw-banner-error' : 'hw-card'}>
                    {statusMessage}
                  </div>
                )}

                {testResult && (
                  <div className={testResult.ok ? 'hw-card' : 'hw-banner-error'} data-testid="provider-test-result">
                    {testResult.ok ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--hw-success)', fontWeight: 600 }}>
                          <CheckCircle2 size={14} /> Connection verified ({testResult.latencyMs}ms)
                        </div>
                        <div>Model reply: {testResult.sampleText}</div>
                        <div style={{ fontSize: 11.5, color: 'var(--hw-text-secondary)' }}>
                          Usage: {testResult.usage?.known ? `${testResult.usage.totalTokens} tokens` : 'Unknown'} · Model listing:{' '}
                          {testResult.listingSupported ? 'Supported' : 'Not supported (manual ID ready)'}
                        </div>
                      </div>
                    ) : (
                      <div>
                        <strong>{testResult.error?.code}:</strong> {testResult.error?.message}
                      </div>
                    )}
                  </div>
                )}
              </form>
            </div>
          )}

          {tab === 'local' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="hw-card">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <Cpu size={16} style={{ color: 'var(--hw-accent-bright)' }} />
                    <strong>Managed llama.cpp Runtime Status</strong>
                    <span
                      className={`hw-badge ${
                        localRuntimeStatus?.state === 'ready'
                          ? 'hw-badge-local'
                          : localRuntimeStatus?.state === 'error'
                            ? 'hw-badge-error'
                            : 'hw-badge-accent'
                      }`}
                    >
                      {(localRuntimeStatus?.state ?? 'stopped').toUpperCase()}
                    </span>
                    {localRuntimeStatus?.usingCpuFallback && <span className="hw-badge hw-badge-warn">CPU Fallback</span>}
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {localRuntimeStatus && localRuntimeStatus.state !== 'stopped' && (
                      <button type="button" className="hw-btn hw-btn-danger" onClick={() => void ipc.stopLocalRuntime()}>
                        <Square size={12} /> Stop Runtime
                      </button>
                    )}
                  </div>
                </div>

                {localRuntimeStatus && localRuntimeStatus.state === 'loading' && (
                  <div style={{ marginBottom: 8 }}>
                    <div style={{ fontSize: 11.5, marginBottom: 4 }}>Loading GGUF weights: {localRuntimeStatus.progressPercent}%</div>
                    <div style={{ height: 6, borderRadius: 99, background: 'var(--hw-glass-subtle)', overflow: 'hidden' }}>
                      <div style={{ width: `${localRuntimeStatus.progressPercent}%`, height: '100%', background: 'var(--hw-accent-bright)' }} />
                    </div>
                  </div>
                )}

                {localRuntimeStatus?.lastError && <div className="hw-banner-error">{localRuntimeStatus.lastError}</div>}

                {localRuntimeStatus?.endpointUrl && localRuntimeStatus.state === 'ready' && (
                  <div className="hw-mono" style={{ fontSize: 12, color: 'var(--hw-success)' }}>
                    Ready on loopback: {localRuntimeStatus.endpointUrl} (PID {localRuntimeStatus.pid})
                  </div>
                )}
              </div>

              <div className="hw-card">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                  <div style={{ fontWeight: 600 }}>Detected Local Assets & Servers on This Machine</div>
                  <button
                    type="button"
                    className="hw-btn"
                    style={{ height: 24, fontSize: 11 }}
                    onClick={() => void ipc.detectLocalAssets().then(setDetectedAssets).catch(() => {})}
                  >
                    <RefreshCw size={11} /> Rescan
                  </button>
                </div>

                <div style={{ fontSize: 12, color: 'var(--hw-text-secondary)', marginBottom: 4 }}>
                  llama-server binaries: {detectedAssets.runtimeBinaries.length || 'None found automatically'}
                </div>
                {detectedAssets.runtimeBinaries.map((b) => (
                  <div key={b} className="hw-mono" style={{ fontSize: 11, marginBottom: 2 }}>
                    {b}
                  </div>
                ))}

                <div style={{ fontSize: 12, color: 'var(--hw-text-secondary)', marginTop: 10, marginBottom: 6 }}>
                  GGUF weights: {detectedAssets.ggufFiles.length || 'None found automatically'}
                </div>
                {detectedAssets.ggufFiles.map((g) => {
                  const fileName = g.split(/[\\/]/).pop() ?? 'local-model.gguf';
                  const defaultBin = detectedAssets.runtimeBinaries[0] ?? '';
                  return (
                    <div
                      key={g}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '5px 0',
                        borderBottom: '1px solid var(--hw-border)'
                      }}
                    >
                      <span className="hw-mono" style={{ fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {g}
                      </span>
                      <button
                        type="button"
                        className="hw-btn hw-btn-primary"
                        style={{ height: 24, fontSize: 11 }}
                        disabled={!defaultBin}
                        onClick={async () => {
                          const saved = await ipc.saveProvider({
                            displayName: `Local ${fileName.replace(/\.gguf$/i, '')}`,
                            protocol: 'local-gguf',
                            baseUrl: '',
                            modelId: fileName,
                            headers: [],
                            isLocal: true,
                            capabilities: {
                              streaming: true,
                              toolCalls: true,
                              modelListing: false,
                              contextSize: 8192,
                              usageReporting: true
                            },
                            localGguf: {
                              runtimeBinaryPath: defaultBin,
                              modelFilePath: g,
                              contextSize: 8192,
                              preferGpu: true,
                              gpuLayers: 99,
                              threads: 4,
                              port: 0
                            }
                          });
                          await onRefreshProviders();
                          setStatusMessage(`Created Local GGUF profile "${saved.displayName}". Loading model...`);
                          await ipc.startLocalRuntime(saved.id);
                        }}
                        data-testid={`btn-quick-load-gguf-${fileName}`}
                      >
                        <Play size={11} /> Add & Load
                      </button>
                    </div>
                  );
                })}

                <div style={{ fontSize: 12, color: 'var(--hw-text-secondary)', marginTop: 10, marginBottom: 6 }}>
                  Running local servers (Ollama / LM Studio / llama.cpp):{' '}
                  {detectedAssets.runningServers.length || 'None listening on loopback right now'}
                </div>
                {detectedAssets.runningServers.map((srv) => (
                  <div
                    key={srv.baseUrl}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '5px 0'
                    }}
                  >
                    <div>
                      <strong>{srv.name}</strong>{' '}
                      <span className="hw-mono" style={{ fontSize: 11, color: 'var(--hw-text-secondary)' }}>
                        {srv.baseUrl}
                      </span>
                      {srv.models.length > 0 && (
                        <div className="hw-mono" style={{ fontSize: 11, color: 'var(--hw-text-muted)' }}>
                          Models: {srv.models.slice(0, 5).join(', ')}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      className="hw-btn hw-btn-primary"
                      style={{ height: 24, fontSize: 11 }}
                      onClick={async () => {
                        const model = srv.models[0] ?? 'local-model';
                        const saved = await ipc.saveProvider({
                          displayName: `${srv.name} (${model})`,
                          protocol: 'local-server',
                          baseUrl: srv.baseUrl,
                          modelId: model,
                          headers: [],
                          isLocal: true
                        });
                        await onRefreshProviders();
                        setStatusMessage(`Added running local server profile "${saved.displayName}".`);
                      }}
                    >
                      <Plus size={11} /> Add Server
                    </button>
                  </div>
                ))}
              </div>

              <div className="hw-card">
                <div style={{ fontWeight: 600, marginBottom: 8 }}>Configured Local GGUF Profiles</div>
                {ggufProfiles.length === 0 ? (
                  <div style={{ color: 'var(--hw-text-muted)' }}>
                    Create a profile with protocol "Managed Local GGUF File" in Models & Providers to launch weights directly.
                  </div>
                ) : (
                  ggufProfiles.map((p) => (
                    <div key={p.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '6px 0' }}>
                      <div>
                        <strong>{p.displayName}</strong>
                        <div className="hw-mono" style={{ fontSize: 11, color: 'var(--hw-text-secondary)' }}>
                          {p.localGguf?.modelFilePath}
                        </div>
                      </div>
                      <button type="button" className="hw-btn hw-btn-primary" onClick={() => void ipc.startLocalRuntime(p.id)}>
                        <Play size={12} /> Load Model
                      </button>
                    </div>
                  ))
                )}
              </div>

              {localRuntimeStatus && localRuntimeStatus.logs.length > 0 && (
                <div className="hw-card">
                  <div style={{ fontWeight: 600, marginBottom: 6 }}>Runtime Logs</div>
                  <pre className="hw-mono" style={{ margin: 0, maxHeight: 180, overflow: 'auto', fontSize: 11, whiteSpace: 'pre-wrap' }}>
                    {localRuntimeStatus.logs.join('\n')}
                  </pre>
                </div>
              )}
            </div>
          )}

          {tab === 'workspace' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {!workspace ? (
                <div className="hw-card">Open a workspace folder to configure per-project settings and permissions.</div>
              ) : (
                <>
                  <div className="hw-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <div style={{ fontWeight: 600 }}>Workspace: {workspace.name}</div>
                    <div className="hw-mono" style={{ fontSize: 11.5, color: 'var(--hw-text-secondary)' }}>
                      {workspace.rootPath}
                    </div>

                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                      <label>
                        <div style={{ fontSize: 11.5, color: 'var(--hw-text-secondary)', marginBottom: 4 }}>Approval Policy</div>
                        <select
                          className="hw-select"
                          value={workspace.approvalMode}
                          onChange={(e) => {
                            const approvalMode = e.target.value as WorkspaceSettings['approvalMode'];
                            void onUpdateWorkspace({
                              approvalMode,
                              autoApproveEdits: approvalMode === 'workspace-automation'
                            });
                          }}
                          data-testid="select-workspace-approval"
                        >
                          <option value="read-only">Read-Only (no writes or tasks)</option>
                          <option value="review-before-apply">Review Before Apply</option>
                          <option value="workspace-automation">Workspace Automation (default, direct edits & tasks)</option>
                        </select>
                      </label>
                      <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 6 }}>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <input
                            type="checkbox"
                            checked={workspace.autoApproveEdits}
                            onChange={(e) => void onUpdateWorkspace({ autoApproveEdits: e.target.checked })}
                          />
                          Auto-apply routine edits in Automation mode
                        </label>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <input
                            type="checkbox"
                            checked={workspace.localOnly}
                            onChange={(e) => void onUpdateWorkspace({ localOnly: e.target.checked })}
                          />
                          Keep this workspace local-only (require confirmation before hosted switch)
                        </label>
                      </div>
                    </div>

                    <label>
                      <div style={{ fontSize: 11.5, color: 'var(--hw-text-secondary)', marginBottom: 4 }}>Project Instructions for Malvek</div>
                      <textarea
                        className="hw-textarea"
                        rows={3}
                        value={instructionsDraft}
                        onChange={(e) => setInstructionsDraft(e.target.value)}
                        onBlur={() => void onUpdateWorkspace({ instructions: instructionsDraft })}
                        placeholder="Architecture notes, conventions, test commands..."
                      />
                    </label>
                  </div>

                  <div className="hw-card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                      <Shield size={14} /> Configured Build & Test Tasks
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--hw-text-secondary)' }}>{isolationNote}</div>
                    {workspace.allowedTasks.map((t) => (
                      <div key={t.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '4px 0' }}>
                        <span className="hw-mono" style={{ fontSize: 12 }}>
                          <strong>{t.name}</strong>: {t.command} {t.args.join(' ')}{' '}
                          {t.autoApprove ? <span className="hw-badge hw-badge-local">Auto-approved</span> : null}
                        </span>
                        <button
                          type="button"
                          className="hw-btn hw-btn-danger"
                          style={{ height: 22, fontSize: 11 }}
                          onClick={() =>
                            void onUpdateWorkspace({
                              allowedTasks: workspace.allowedTasks.filter((x) => x.id !== t.id)
                            })
                          }
                        >
                          Remove
                        </button>
                      </div>
                    ))}
                    <div style={{ display: 'grid', gridTemplateColumns: '110px 110px 1fr auto auto', gap: 6, alignItems: 'center' }}>
                      <input className="hw-input" placeholder="Task name" value={newTaskName} onChange={(e) => setNewTaskName(e.target.value)} />
                      <input className="hw-input hw-mono" placeholder="npm" value={newTaskCmd} onChange={(e) => setNewTaskCmd(e.target.value)} />
                      <input className="hw-input hw-mono" placeholder="test" value={newTaskArgs} onChange={(e) => setNewTaskArgs(e.target.value)} />
                      <label className="hw-badge">
                        <input type="checkbox" checked={newTaskAuto} onChange={(e) => setNewTaskAuto(e.target.checked)} />
                        Auto
                      </label>
                      <button type="button" className="hw-btn hw-btn-primary" onClick={() => void handleAddTask()}>
                        Add
                      </button>
                    </div>
                  </div>

                  <div className="hw-card" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <div>
                      <strong>Workspace History Privacy</strong>
                      <div style={{ fontSize: 11.5, color: 'var(--hw-text-secondary)' }}>
                        Delete all stored sessions, runs, proposals, and task outputs for this workspace.
                      </div>
                    </div>
                    <button type="button" className="hw-btn hw-btn-danger" onClick={() => void onDeleteWorkspaceHistory()}>
                      <Trash2 size={12} /> Delete Workspace History
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          {tab === 'appearance' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="hw-card">
                <div style={{ fontWeight: 600, marginBottom: 10 }}>Liquid Glass Theme</div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
                  <button
                    type="button"
                    className={`hw-theme-card ${preferences.theme === 'glass-dark' ? 'active' : ''}`}
                    style={{
                      background: 'radial-gradient(circle at 18% 12%, rgba(168,46,66,0.28), transparent 55%), linear-gradient(155deg, #171b24 0%, #0b0d12 100%)',
                      color: '#f2f4f8'
                    }}
                    onClick={() => void onUpdatePreferences({ theme: 'glass-dark' })}
                    data-testid="theme-card-glass-dark"
                  >
                    <div className="hw-theme-preview-window" style={{ background: '#0c0f15' }}>
                      <div style={{ width: '24%', background: 'rgba(255,255,255,0.06)', borderRight: '1px solid rgba(255,255,255,0.1)', padding: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <span style={{ height: 4, width: '70%', borderRadius: 4, background: 'rgba(255,255,255,0.25)' }} />
                        <span style={{ height: 4, width: '90%', borderRadius: 4, background: 'rgba(207,75,97,0.65)' }} />
                        <span style={{ height: 4, width: '55%', borderRadius: 4, background: 'rgba(255,255,255,0.16)' }} />
                      </div>
                      <div style={{ flex: 1, padding: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <span style={{ height: 4, width: '48%', borderRadius: 4, background: '#e26e82' }} />
                        <span style={{ height: 4, width: '74%', borderRadius: 4, background: 'rgba(255,255,255,0.32)' }} />
                        <span style={{ height: 4, width: '60%', borderRadius: 4, background: '#86d9a8' }} />
                      </div>
                      <div style={{ width: '28%', background: 'rgba(255,255,255,0.05)', borderLeft: '1px solid rgba(255,255,255,0.1)', padding: 6, display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
                        <span style={{ height: 6, width: '80%', borderRadius: 6, background: 'rgba(164,44,64,0.45)' }} />
                        <span style={{ height: 10, width: '100%', borderRadius: 6, background: 'rgba(255,255,255,0.09)' }} />
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 650 }}>
                        <Moon size={14} /> Liquid Glass Dark
                      </span>
                      {preferences.theme === 'glass-dark' && (
                        <span className="hw-badge hw-badge-accent">Active</span>
                      )}
                    </div>
                    <div style={{ fontSize: 11.5, opacity: 0.78, lineHeight: 1.4 }}>
                      Edge-to-edge obsidian translucency, luminous specular bevels, and restrained oxblood accents.
                    </div>
                  </button>

                  <button
                    type="button"
                    className={`hw-theme-card ${preferences.theme === 'glass-light' ? 'active' : ''}`}
                    style={{
                      background: 'radial-gradient(circle at 18% 12%, rgba(176,52,74,0.16), transparent 55%), radial-gradient(circle at 86% 20%, rgba(92,146,232,0.18), transparent 55%), linear-gradient(155deg, #ffffff 0%, #e9eef7 100%)',
                      color: '#121722'
                    }}
                    onClick={() => void onUpdatePreferences({ theme: 'glass-light' })}
                    data-testid="theme-card-glass-light"
                  >
                    <div className="hw-theme-preview-window" style={{ background: '#f9fbfe' }}>
                      <div style={{ width: '24%', background: 'rgba(255,255,255,0.75)', borderRight: '1px solid rgba(15,23,42,0.1)', padding: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <span style={{ height: 4, width: '70%', borderRadius: 4, background: 'rgba(15,23,42,0.22)' }} />
                        <span style={{ height: 4, width: '90%', borderRadius: 4, background: 'rgba(142,31,50,0.60)' }} />
                        <span style={{ height: 4, width: '55%', borderRadius: 4, background: 'rgba(15,23,42,0.14)' }} />
                      </div>
                      <div style={{ flex: 1, padding: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <span style={{ height: 4, width: '48%', borderRadius: 4, background: '#962034' }} />
                        <span style={{ height: 4, width: '74%', borderRadius: 4, background: 'rgba(15,23,42,0.32)' }} />
                        <span style={{ height: 4, width: '60%', borderRadius: 4, background: '#156f45' }} />
                      </div>
                      <div style={{ width: '28%', background: 'rgba(255,255,255,0.68)', borderLeft: '1px solid rgba(15,23,42,0.1)', padding: 6, display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
                        <span style={{ height: 6, width: '80%', borderRadius: 6, background: 'rgba(142,31,50,0.28)' }} />
                        <span style={{ height: 10, width: '100%', borderRadius: 6, background: 'rgba(15,23,42,0.08)' }} />
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 650 }}>
                        <Sun size={14} /> Liquid Glass Light
                      </span>
                      {preferences.theme === 'glass-light' && (
                        <span className="hw-badge hw-badge-accent">Active</span>
                      )}
                    </div>
                    <div style={{ fontSize: 11.5, opacity: 0.78, lineHeight: 1.4 }}>
                      Edge-to-edge frosted porcelain luminance, crisp dark ink legibility, and optical glass depth.
                    </div>
                  </button>
                </div>

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, marginTop: 12 }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <input
                      type="checkbox"
                      checked={preferences.highContrast}
                      onChange={(e) => void onUpdatePreferences({ highContrast: e.target.checked })}
                    />
                    High Contrast Mode
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <input
                      type="checkbox"
                      checked={preferences.vimMode}
                      onChange={(e) => void onUpdatePreferences({ vimMode: e.target.checked })}
                    />
                    Vim Modal Keybindings
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <input
                      type="checkbox"
                      checked={preferences.offlineMode}
                      onChange={(e) => void onUpdatePreferences({ offlineMode: e.target.checked })}
                      data-testid="toggle-offline-mode"
                    />
                    Strict Offline Mode (block non-local model requests)
                  </label>
                </div>
              </div>

              <div className="hw-card" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <label>
                  <div style={{ fontSize: 11.5, color: 'var(--hw-text-secondary)', marginBottom: 4 }}>
                    Inline Tab-Completion Provider Profile (separate from main Malvek tasks)
                  </div>
                  <select
                    className="hw-select"
                    value={preferences.inlineProviderProfileId ?? ''}
                    onChange={(e) =>
                      void onUpdatePreferences({
                        inlineProviderProfileId: e.target.value || null,
                        inlineModelId: profiles.find((p) => p.id === e.target.value)?.modelId ?? null
                      })
                    }
                  >
                    <option value="">Use active workspace model</option>
                    {profiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        [{p.isLocal ? 'Local' : 'Hosted'}] {p.displayName} ({p.modelId})
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <div style={{ fontSize: 11.5, color: 'var(--hw-text-secondary)', marginBottom: 4 }}>IDE / Agent Display Names</div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      className="hw-input"
                      value={preferences.branding.ideName}
                      onChange={(e) =>
                        void onUpdatePreferences({ branding: { ...preferences.branding, ideName: e.target.value || 'Hexwright' } })
                      }
                    />
                    <input
                      className="hw-input"
                      value={preferences.branding.agentName}
                      onChange={(e) =>
                        void onUpdatePreferences({ branding: { ...preferences.branding, agentName: e.target.value || 'Malvek' } })
                      }
                    />
                  </div>
                </label>
              </div>

              <div className="hw-card" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div>
                  <strong>Credential Vault & Safe Export</strong>
                  <div style={{ fontSize: 11.5, color: 'var(--hw-text-secondary)' }}>
                    Active secret vault backend: <code>{vaultBackend}</code>. Exported settings never contain API keys or secret headers.
                  </div>
                </div>
                <button type="button" className="hw-btn" onClick={() => void handleExportSettings()} data-testid="btn-export-settings">
                  <Download size={13} /> Export Settings (Redacted)
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
