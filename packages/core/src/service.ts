import {
  AppPreferences,
  ContextPreview,
  EditorSelection,
  GitRepoState,
  HexwrightError,
  LocalRuntimeStatus,
  PatchProposal,
  ProviderProfile,
  ProviderProfileInput,
  StartRunRequest,
  TaskExecutionResult,
  WorkbenchEvent,
  WorkspaceSettings
} from '@hexwright/contracts';
import { ProviderRegistry } from '@hexwright/providers';
import {
  GitService,
  IsolatedTaskRunner,
  LocalInferenceManager,
  TerminalManager,
  TypeScriptLanguageRuntime,
  WorkspaceFileSystem,
  WorkspaceWatcher
} from '@hexwright/runtime';
import { HexwrightStorage, RecoveryReport, SafeStorageBridge } from '@hexwright/storage';
import { ContextAssembler, OpenBufferInput } from './contextAssembler.js';
import { MalvekAgent } from './malvekAgent.js';
import { PatchEngine } from './patchEngine.js';
import { WorkflowOrchestrator } from './workflows.js';

export interface BackendOptions {
  dbPath: string;
  safeStorage?: SafeStorageBridge;
  allowWindowsDpapi?: boolean;
  forceSessionOnlyVault?: boolean;
  onEvent?: (event: WorkbenchEvent) => void;
}

export class HexwrightBackend {
  readonly storage: HexwrightStorage;
  readonly providers: ProviderRegistry;
  readonly fs: WorkspaceFileSystem;
  readonly watcher: WorkspaceWatcher;
  readonly git: GitService;
  readonly tsLang: TypeScriptLanguageRuntime;
  readonly terminal: TerminalManager;
  readonly localInference: LocalInferenceManager;
  readonly taskRunner: IsolatedTaskRunner;
  readonly contextAssembler: ContextAssembler;
  readonly patchEngine: PatchEngine;
  readonly agent: MalvekAgent;
  readonly workflows: WorkflowOrchestrator;
  readonly startupRecovery: RecoveryReport;

  private readonly eventListeners = new Set<(event: WorkbenchEvent) => void>();

  constructor(options: BackendOptions) {
    if (options.onEvent) this.eventListeners.add(options.onEvent);

    const emit = (event: WorkbenchEvent) => {
      for (const listener of this.eventListeners) {
        try {
          listener(event);
        } catch {
          // isolate listener errors
        }
      }
    };

    this.storage = new HexwrightStorage(options.dbPath, {
      safeStorage: options.safeStorage,
      allowWindowsDpapi: options.allowWindowsDpapi,
      forceSessionOnlyVault: options.forceSessionOnlyVault
    });
    this.providers = new ProviderRegistry();
    this.fs = new WorkspaceFileSystem();
    this.watcher = new WorkspaceWatcher();
    this.git = new GitService();
    this.tsLang = new TypeScriptLanguageRuntime();
    this.terminal = new TerminalManager();
    this.localInference = new LocalInferenceManager((status) => {
      emit({ type: 'local_runtime_status', status: status as unknown as Record<string, unknown> });
    });
    this.taskRunner = new IsolatedTaskRunner();
    this.contextAssembler = new ContextAssembler(this.fs);
    this.patchEngine = new PatchEngine(this.fs, this.storage);
    this.agent = new MalvekAgent(
      this.storage,
      this.providers,
      this.fs,
      this.contextAssembler,
      this.patchEngine,
      this.taskRunner,
      this.localInference,
      emit
    );
    this.workflows = new WorkflowOrchestrator(
      this.storage,
      this.providers,
      this.fs,
      this.git,
      this.patchEngine,
      this.taskRunner,
      this.localInference,
      this.agent
    );

    // Reconcile interrupted runs/tasks on startup without replaying commands
    this.startupRecovery = this.storage.reconcileInterruptedOperations();
  }

  onEvent(listener: (event: WorkbenchEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  private emit(event: WorkbenchEvent): void {
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {
        // ignore
      }
    }
  }

  private requireWorkspace(workspaceId: string): WorkspaceSettings {
    const ws = this.storage.getWorkspace(workspaceId);
    if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${workspaceId}`);
    return ws;
  }

  async openWorkspace(rootPath: string): Promise<{ workspace: WorkspaceSettings; recoveredCheckpoints: number }> {
    const workspace = this.storage.openOrCreateWorkspace(rootPath);
    const recovered = await this.patchEngine.recoverPendingCheckpoints(workspace.id, workspace.rootPath);
    this.watcher.watch(workspace.id, workspace.rootPath, (ev) => {
      this.emit({ type: 'file_changed', ...ev });
    });
    return { workspace, recoveredCheckpoints: recovered.length };
  }

  getPreferences(): AppPreferences {
    return this.storage.getPreferences();
  }

  updatePreferences(patch: Partial<AppPreferences>): AppPreferences {
    return this.storage.updatePreferences(patch);
  }

  // --- Providers ---
  listProviders(): ProviderProfile[] {
    return this.storage.listProviderProfiles();
  }

  saveProvider(input: ProviderProfileInput): ProviderProfile {
    return this.storage.saveProviderProfile(input);
  }

  deleteProvider(profileId: string): void {
    this.storage.deleteProviderProfile(profileId);
  }

  async testProviderConnection(profileId: string, modelId?: string) {
    const profile = this.storage.getProviderProfile(profileId);
    if (!profile) throw new HexwrightError('VALIDATION_ERROR', `Provider profile not found: ${profileId}`);
    let endpointOverride: string | undefined;
    if (profile.protocol === 'local-gguf') {
      const existing = this.localInference.getActiveEndpointForProfile(profile.id);
      if (existing) {
        endpointOverride = existing;
      } else if (profile.localGguf) {
        const started = await this.localInference.start(profile.id, profile.localGguf);
        endpointOverride = started.endpointUrl ?? undefined;
      }
    }
    const secrets = this.storage.resolveProviderSecrets(profile);
    const adapter = this.providers.get(profile.protocol);
    return adapter.testConnection({
      profile,
      modelId: modelId || profile.modelId,
      apiKey: secrets.apiKey,
      headers: secrets.headers,
      endpointOverride,
      offlineMode: this.storage.getPreferences().offlineMode
    });
  }

  async listProviderModels(profileId: string) {
    const profile = this.storage.getProviderProfile(profileId);
    if (!profile) throw new HexwrightError('VALIDATION_ERROR', `Provider profile not found: ${profileId}`);
    const secrets = this.storage.resolveProviderSecrets(profile);
    const adapter = this.providers.get(profile.protocol);
    const endpointOverride =
      profile.protocol === 'local-gguf'
        ? this.localInference.getActiveEndpointForProfile(profile.id) ?? undefined
        : undefined;
    return adapter.listModels({
      profile,
      modelId: profile.modelId,
      apiKey: secrets.apiKey,
      headers: secrets.headers,
      endpointOverride,
      offlineMode: this.storage.getPreferences().offlineMode
    });
  }

  async startLocalRuntime(profileId: string): Promise<LocalRuntimeStatus> {
    const profile = this.storage.getProviderProfile(profileId);
    if (!profile || profile.protocol !== 'local-gguf' || !profile.localGguf) {
      throw new HexwrightError('VALIDATION_ERROR', 'Selected profile is not a configured Local GGUF profile.');
    }
    return this.localInference.start(profile.id, profile.localGguf);
  }

  // --- Context Preview & Agent ---
  async previewContext(params: {
    workspaceId: string;
    sessionId?: string;
    providerProfileId: string | null;
    modelId: string | null;
    prompt: string;
    selection?: EditorSelection | null;
    referencedFiles: string[];
    pinnedFiles: string[];
    excludedFiles: string[];
    openBuffers: OpenBufferInput[];
  }): Promise<ContextPreview> {
    const workspace = this.requireWorkspace(params.workspaceId);
    const profile = params.providerProfileId ? this.storage.getProviderProfile(params.providerProfileId) : null;
    const session = params.sessionId ? this.storage.getSession(params.sessionId) : null;
    const messages = session ? this.storage.listMessages(session.id) : [];
    const endpoint =
      profile?.protocol === 'local-gguf'
        ? this.localInference.getActiveEndpointForProfile(profile.id) ?? 'local llama.cpp (managed)'
        : profile?.baseUrl ?? '';

    const result = await this.contextAssembler.assemble({
      workspace,
      profile,
      modelId: params.modelId,
      endpointUrl: endpoint,
      prompt: params.prompt,
      selection: params.selection,
      referencedFiles: params.referencedFiles,
      pinnedFiles: params.pinnedFiles,
      excludedFiles: params.excludedFiles,
      openBuffers: params.openBuffers,
      previousTurnsCount: messages.length,
      sessionWasLocalOnly: Boolean(session?.localOnly || workspace.localOnly)
    });
    return result.preview;
  }

  startRun(req: StartRunRequest) {
    return this.agent.run(req);
  }

  stopRun(runId: string): boolean {
    return this.agent.stopRun(runId);
  }

  // --- Patch operations ---
  async applyPatch(params: {
    proposalId: string;
    acceptedHunkIds?: Record<string, string[]>;
    openBuffers: OpenBufferInput[];
    forceApplyOnConflict?: boolean;
  }) {
    const proposal = this.storage.getPatchProposal(params.proposalId);
    if (!proposal) throw new HexwrightError('VALIDATION_ERROR', `Patch proposal not found: ${params.proposalId}`);
    const ws = this.requireWorkspace(proposal.workspaceId);
    const result = await this.patchEngine.applyProposal({
      proposalId: params.proposalId,
      workspaceRoot: ws.rootPath,
      acceptedHunkIds: params.acceptedHunkIds,
      openBuffers: params.openBuffers,
      forceApplyOnConflict: params.forceApplyOnConflict
    });
    this.emit({ type: 'patch_updated', proposal: result.proposal });
    return result;
  }

  async undoPatch(params: { proposalId: string; openBuffers: OpenBufferInput[] }) {
    const proposal = this.storage.getPatchProposal(params.proposalId);
    if (!proposal) throw new HexwrightError('VALIDATION_ERROR', `Patch proposal not found: ${params.proposalId}`);
    const ws = this.requireWorkspace(proposal.workspaceId);
    const result = await this.patchEngine.undoProposal({
      proposalId: params.proposalId,
      workspaceRoot: ws.rootPath,
      openBuffers: params.openBuffers
    });
    const updated = this.storage.getPatchProposal(params.proposalId);
    if (updated) this.emit({ type: 'patch_updated', proposal: updated });
    return result;
  }

  async applyResolvedPatch(params: {
    proposalId: string;
    resolvedFiles: Array<{ relativePath: string; content: string }>;
    markAs: 'applied' | 'undone';
  }): Promise<PatchProposal> {
    const proposal = this.storage.getPatchProposal(params.proposalId);
    if (!proposal) throw new HexwrightError('VALIDATION_ERROR', `Patch proposal not found: ${params.proposalId}`);
    const ws = this.requireWorkspace(proposal.workspaceId);
    const updated = await this.patchEngine.applyResolvedFiles({
      proposalId: params.proposalId,
      workspaceRoot: ws.rootPath,
      resolvedFiles: params.resolvedFiles,
      markAs: params.markAs
    });
    this.emit({ type: 'patch_updated', proposal: updated });
    return updated;
  }

  rejectPatch(proposalId: string): PatchProposal {
    const updated = this.patchEngine.rejectProposal(proposalId);
    this.emit({ type: 'patch_updated', proposal: updated });
    return updated;
  }

  // --- Tasks ---
  async runTask(params: {
    workspaceId: string;
    taskId?: string;
    command?: string;
    args?: string[];
    name?: string;
    runId?: string | null;
  }): Promise<TaskExecutionResult> {
    const ws = this.requireWorkspace(params.workspaceId);
    const named = params.taskId ? ws.allowedTasks.find((t) => t.id === params.taskId || t.name === params.taskId) : undefined;
    const command = named?.command ?? params.command;
    const args = named?.args ?? params.args ?? [];
    const taskName = named?.name ?? params.name ?? command ?? 'Task';
    if (!command) throw new HexwrightError('VALIDATION_ERROR', 'No command or configured task specified.');

    const result = await this.taskRunner.execute({
      workspaceId: ws.id,
      workspaceRoot: ws.rootPath,
      runId: params.runId ?? null,
      taskName,
      command,
      args,
      cwdRelative: named?.cwd ?? '.',
      allowNetwork: named?.allowNetwork ?? false,
      onStart: (task) => {
        this.storage.saveTaskRun(task);
        this.emit({ type: 'task_started', task });
      },
      onOutput: (taskId, stream, chunk) => {
        this.emit({ type: 'task_output', taskId, stream, chunk });
      }
    });
    this.storage.saveTaskRun(result);
    this.emit({ type: 'task_finished', task: result });
    return result;
  }

  // --- Git helpers ---
  gitStatus(workspaceId: string): Promise<GitRepoState> {
    return this.git.getStatus(this.requireWorkspace(workspaceId).rootPath);
  }

  gitDiff(workspaceId: string, relativePath?: string, staged = false): Promise<string> {
    return this.git.getDiff(this.requireWorkspace(workspaceId).rootPath, relativePath, staged);
  }

  gitStage(workspaceId: string, paths: string[]): Promise<GitRepoState> {
    return this.git.stageFiles(this.requireWorkspace(workspaceId).rootPath, paths);
  }

  gitUnstage(workspaceId: string, paths: string[]): Promise<GitRepoState> {
    return this.git.unstageFiles(this.requireWorkspace(workspaceId).rootPath, paths);
  }

  gitCommit(workspaceId: string, message: string) {
    return this.git.commit(this.requireWorkspace(workspaceId).rootPath, message);
  }

  // --- Terminal ---
  createTerminal(workspaceId: string, cols: number, rows: number) {
    const ws = this.requireWorkspace(workspaceId);
    return this.terminal.createTerminal(ws.rootPath, cols, rows, {
      onData: (terminalId, data) => this.emit({ type: 'terminal_data', terminalId, data }),
      onExit: (terminalId, exitCode) => this.emit({ type: 'terminal_exit', terminalId, exitCode })
    });
  }

  async shutdown(): Promise<void> {
    await this.workflows.shutdown();
    this.watcher.closeAll();
    this.terminal.killAll();
    this.taskRunner.stopAll();
    await this.localInference.stop();
    this.storage.close();
  }
}
