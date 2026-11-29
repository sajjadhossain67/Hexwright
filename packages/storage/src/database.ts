import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AppPreferences,
  AppPreferencesSchema,
  ArtifactComment,
  ArtifactRecord,
  BackgroundTask,
  BrowserVerificationRecord,
  JobExecutionRecord,
  McpServerConfig,
  MessageRecord,
  PatchProposal,
  ProviderCapabilitiesSchema,
  ProviderHeader,
  ProviderProfile,
  ProviderProfileInput,
  RunRecord,
  ScheduledJob,
  SessionRecord,
  SteeringNote,
  TaskExecutionResult,
  ToolCallLog,
  WorkspaceSettings,
  WorkspaceSettingsSchema
} from '@hexwright/contracts';
import { MIGRATIONS } from './migrations.js';
import { CredentialVault, SafeStorageBridge, VaultBlobStore } from './vault.js';

export interface CheckpointEntry {
  relativePath: string;
  existedBefore: boolean;
  originalContent: string | null;
  applied: boolean;
}

export interface CheckpointRecord {
  id: string;
  proposalId: string;
  runId: string;
  workspaceId: string;
  status: 'pending' | 'applying' | 'committed' | 'rolled_back' | 'failed';
  entries: CheckpointEntry[];
  createdAt: string;
  completedAt: string | null;
}

export interface RecoveryReport {
  interruptedRuns: RunRecord[];
  interruptedTasks: TaskExecutionResult[];
  pendingCheckpoints: CheckpointRecord[];
}

export interface ExportedSettings {
  exportedAt: string;
  schemaVersion: number;
  preferences: AppPreferences;
  providerProfiles: Array<Omit<ProviderProfile, 'apiKeyRef'> & { apiKeyRedacted: boolean }>;
  workspaces: WorkspaceSettings[];
}

export class HexwrightStorage {
  private readonly db: DatabaseSync;
  readonly vault: CredentialVault;

  constructor(
    readonly dbPath: string,
    options?: { safeStorage?: SafeStorageBridge; allowWindowsDpapi?: boolean; forceSessionOnlyVault?: boolean }
  ) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.applyMigrations();

    const blobStore: VaultBlobStore = {
      getBlob: (secretRef) => {
        const row = this.db
          .prepare('SELECT backend, ciphertext_b64 FROM vault_blobs WHERE secret_ref = ?')
          .get(secretRef) as { backend: string; ciphertext_b64: string } | undefined;
        return row ? { backend: row.backend, ciphertextB64: row.ciphertext_b64 } : null;
      },
      putBlob: (secretRef, backend, ciphertextB64) => {
        this.db
          .prepare(
            `INSERT INTO vault_blobs (secret_ref, backend, ciphertext_b64, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(secret_ref) DO UPDATE SET backend = excluded.backend, ciphertext_b64 = excluded.ciphertext_b64, updated_at = excluded.updated_at`
          )
          .run(secretRef, backend, ciphertextB64, new Date().toISOString());
      },
      deleteBlob: (secretRef) => {
        this.db.prepare('DELETE FROM vault_blobs WHERE secret_ref = ?').run(secretRef);
      },
      listRefs: () => {
        const rows = this.db.prepare('SELECT secret_ref FROM vault_blobs').all() as Array<{ secret_ref: string }>;
        return rows.map((r) => r.secret_ref);
      }
    };

    this.vault = new CredentialVault(blobStore, options?.safeStorage, {
      allowWindowsDpapi: options?.allowWindowsDpapi,
      forceSessionOnly: options?.forceSessionOnlyVault
    });
  }

  close(): void {
    this.db.close();
  }

  getSchemaVersion(): number {
    const row = this.db.prepare('SELECT MAX(version) as v FROM schema_migrations').get() as { v: number | null } | undefined;
    return row?.v ?? 0;
  }

  private applyMigrations(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);

    const applied = new Set(
      (this.db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>).map((r) => r.version)
    );

    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(migration.sql);
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(migration.version, migration.name, new Date().toISOString());
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
  }

  // --- App Preferences ---
  getPreferences(): AppPreferences {
    const row = this.db.prepare('SELECT data_json FROM app_preferences WHERE id = 1').get() as
      | { data_json: string }
      | undefined;
    if (!row) {
      const defaults = AppPreferencesSchema.parse({});
      this.savePreferences(defaults);
      return defaults;
    }
    return AppPreferencesSchema.parse(JSON.parse(row.data_json));
  }

  updatePreferences(patch: Partial<AppPreferences>): AppPreferences {
    const current = this.getPreferences();
    const merged = AppPreferencesSchema.parse({
      ...current,
      ...patch,
      branding: patch.branding ? { ...current.branding, ...patch.branding } : current.branding
    });
    this.savePreferences(merged);
    return merged;
  }

  private savePreferences(prefs: AppPreferences): void {
    this.db
      .prepare(
        `INSERT INTO app_preferences (id, data_json, updated_at)
         VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at`
      )
      .run(JSON.stringify(prefs), new Date().toISOString());
  }

  // --- Workspaces ---
  openOrCreateWorkspace(rootPath: string): WorkspaceSettings {
    const normalizedRoot = path.resolve(rootPath);
    const existing = this.db
      .prepare('SELECT * FROM workspaces WHERE root_path = ?')
      .get(normalizedRoot) as Record<string, unknown> | undefined;
    const now = new Date().toISOString();

    if (existing) {
      this.db.prepare('UPDATE workspaces SET last_opened_at = ? WHERE id = ?').run(now, existing.id as string);
      return this.mapWorkspace({ ...existing, last_opened_at: now });
    }

    const prefs = this.getPreferences();
    const ws: WorkspaceSettings = WorkspaceSettingsSchema.parse({
      id: `ws_${crypto.randomUUID()}`,
      rootPath: normalizedRoot,
      name: path.basename(normalizedRoot) || normalizedRoot,
      providerProfileId: prefs.defaultProviderProfileId,
      modelId: prefs.defaultModelId,
      instructions: prefs.defaultInstructions,
      approvalMode: prefs.defaultApprovalMode,
      autoApproveEdits: prefs.defaultApprovalMode === 'workspace-automation',
      allowedTasks: [],
      excludedPaths: [],
      localOnly: false,
      lastOpenedAt: now
    });

    this.db
      .prepare(
        `INSERT INTO workspaces (
          id, root_path, name, provider_profile_id, model_id, instructions,
          approval_mode, auto_approve_edits, allowed_tasks_json, excluded_paths_json, local_only, last_opened_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        ws.id,
        ws.rootPath,
        ws.name,
        ws.providerProfileId,
        ws.modelId,
        ws.instructions,
        ws.approvalMode,
        ws.autoApproveEdits ? 1 : 0,
        JSON.stringify(ws.allowedTasks),
        JSON.stringify(ws.excludedPaths),
        ws.localOnly ? 1 : 0,
        ws.lastOpenedAt
      );

    return ws;
  }

  getWorkspace(workspaceId: string): WorkspaceSettings | null {
    const row = this.db.prepare('SELECT * FROM workspaces WHERE id = ?').get(workspaceId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapWorkspace(row) : null;
  }

  listWorkspaces(): WorkspaceSettings[] {
    const rows = this.db.prepare('SELECT * FROM workspaces ORDER BY last_opened_at DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapWorkspace(r));
  }

  updateWorkspaceSettings(
    workspaceId: string,
    patch: Partial<Omit<WorkspaceSettings, 'id' | 'rootPath' | 'name' | 'lastOpenedAt'>>
  ): WorkspaceSettings {
    const existing = this.getWorkspace(workspaceId);
    if (!existing) throw new Error(`Workspace not found: ${workspaceId}`);
    const next: WorkspaceSettings = WorkspaceSettingsSchema.parse({
      ...existing,
      ...patch
    });
    this.db
      .prepare(
        `UPDATE workspaces SET
          provider_profile_id = ?,
          model_id = ?,
          instructions = ?,
          approval_mode = ?,
          auto_approve_edits = ?,
          allowed_tasks_json = ?,
          excluded_paths_json = ?,
          local_only = ?
        WHERE id = ?`
      )
      .run(
        next.providerProfileId,
        next.modelId,
        next.instructions,
        next.approvalMode,
        next.autoApproveEdits ? 1 : 0,
        JSON.stringify(next.allowedTasks),
        JSON.stringify(next.excludedPaths),
        next.localOnly ? 1 : 0,
        workspaceId
      );
    return next;
  }

  deleteWorkspaceHistory(workspaceId: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM sessions WHERE workspace_id = ?').run(workspaceId);
      this.db.prepare('DELETE FROM task_runs WHERE workspace_id = ?').run(workspaceId);
      this.db.prepare('DELETE FROM checkpoints WHERE workspace_id = ?').run(workspaceId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // --- Provider Profiles ---
  listProviderProfiles(): ProviderProfile[] {
    const rows = this.db.prepare('SELECT * FROM provider_profiles ORDER BY updated_at DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapProviderProfile(r));
  }

  getProviderProfile(profileId: string): ProviderProfile | null {
    const row = this.db.prepare('SELECT * FROM provider_profiles WHERE id = ?').get(profileId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapProviderProfile(row) : null;
  }

  saveProviderProfile(input: ProviderProfileInput): ProviderProfile {
    const now = new Date().toISOString();
    const existing = input.id ? this.getProviderProfile(input.id) : null;
    const id = existing?.id ?? input.id ?? `prov_${crypto.randomUUID()}`;

    let apiKeyRef = existing?.apiKeyRef ?? null;
    if (input.clearApiKey) {
      this.vault.deleteSecret(apiKeyRef);
      apiKeyRef = null;
    } else if (input.apiKey !== undefined && input.apiKey.trim().length > 0) {
      apiKeyRef = this.vault.storeSecret(input.apiKey.trim(), apiKeyRef);
    }

    const storedHeaders: ProviderHeader[] = input.headers.map((h) => {
      if (h.isSecret) {
        if (h.value && h.value.length > 0) {
          const ref = this.vault.storeSecret(h.value, h.secretRef);
          return { name: h.name, isSecret: true, secretRef: ref };
        }
        return { name: h.name, isSecret: true, secretRef: h.secretRef ?? null };
      }
      return { name: h.name, value: h.value ?? '', isSecret: false, secretRef: null };
    });

    const isLocal =
      input.isLocal ?? (input.protocol === 'local-server' || input.protocol === 'local-gguf');
    const capabilities = ProviderCapabilitiesSchema.parse({
      ...(existing?.capabilities ?? {}),
      ...(input.capabilities ?? {})
    });

    const localGguf = input.localGguf
      ? {
          runtimeBinaryPath: input.localGguf.runtimeBinaryPath ?? existing?.localGguf?.runtimeBinaryPath ?? '',
          modelFilePath: input.localGguf.modelFilePath ?? existing?.localGguf?.modelFilePath ?? '',
          contextSize: input.localGguf.contextSize ?? existing?.localGguf?.contextSize ?? 8192,
          preferGpu: input.localGguf.preferGpu ?? existing?.localGguf?.preferGpu ?? true,
          gpuLayers: input.localGguf.gpuLayers ?? existing?.localGguf?.gpuLayers ?? 99,
          threads: input.localGguf.threads ?? existing?.localGguf?.threads ?? 4,
          port: input.localGguf.port ?? existing?.localGguf?.port ?? 0
        }
      : existing?.localGguf;

    this.db
      .prepare(
        `INSERT INTO provider_profiles (
          id, display_name, protocol, base_url, model_id, api_key_ref,
          headers_json, capabilities_json, is_local, local_gguf_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          display_name = excluded.display_name,
          protocol = excluded.protocol,
          base_url = excluded.base_url,
          model_id = excluded.model_id,
          api_key_ref = excluded.api_key_ref,
          headers_json = excluded.headers_json,
          capabilities_json = excluded.capabilities_json,
          is_local = excluded.is_local,
          local_gguf_json = excluded.local_gguf_json,
          updated_at = excluded.updated_at`
      )
      .run(
        id,
        input.displayName,
        input.protocol,
        input.baseUrl,
        input.modelId,
        apiKeyRef,
        JSON.stringify(storedHeaders),
        JSON.stringify(capabilities),
        isLocal ? 1 : 0,
        localGguf ? JSON.stringify(localGguf) : null,
        existing?.createdAt ?? now,
        now
      );

    return this.getProviderProfile(id)!;
  }

  deleteProviderProfile(profileId: string): void {
    const existing = this.getProviderProfile(profileId);
    if (existing) {
      this.vault.deleteSecret(existing.apiKeyRef);
      for (const h of existing.headers) {
        if (h.secretRef) this.vault.deleteSecret(h.secretRef);
      }
    }
    this.db.prepare('DELETE FROM provider_profiles WHERE id = ?').run(profileId);
  }

  resolveProviderSecrets(profile: ProviderProfile): { apiKey: string | null; headers: Record<string, string> } {
    const apiKey = this.vault.getSecret(profile.apiKeyRef);
    const headers: Record<string, string> = {};
    for (const h of profile.headers) {
      if (h.isSecret) {
        const val = this.vault.getSecret(h.secretRef);
        if (val !== null) headers[h.name] = val;
      } else if (h.value !== undefined) {
        headers[h.name] = h.value;
      }
    }
    return { apiKey, headers };
  }

  // --- Sessions, Messages, Runs, Tool Calls, Proposals, Tasks ---
  createSession(params: {
    workspaceId: string;
    title: string;
    providerProfileId: string | null;
    modelId: string | null;
    localOnly: boolean;
  }): SessionRecord {
    const now = new Date().toISOString();
    const id = `sess_${crypto.randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO sessions (id, workspace_id, title, provider_profile_id, model_id, local_only, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, params.workspaceId, params.title, params.providerProfileId, params.modelId, params.localOnly ? 1 : 0, now, now);
    return {
      id,
      workspaceId: params.workspaceId,
      title: params.title,
      providerProfileId: params.providerProfileId,
      modelId: params.modelId,
      localOnly: params.localOnly,
      createdAt: now,
      updatedAt: now
    };
  }

  listSessions(workspaceId: string): SessionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM sessions WHERE workspace_id = ? ORDER BY updated_at DESC')
      .all(workspaceId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSession(r));
  }

  getSession(sessionId: string): SessionRecord | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapSession(row) : null;
  }

  updateSessionProvider(sessionId: string, providerProfileId: string | null, modelId: string | null, localOnly?: boolean): void {
    const now = new Date().toISOString();
    if (localOnly !== undefined) {
      this.db
        .prepare('UPDATE sessions SET provider_profile_id = ?, model_id = ?, local_only = ?, updated_at = ? WHERE id = ?')
        .run(providerProfileId, modelId, localOnly ? 1 : 0, now, sessionId);
    } else {
      this.db
        .prepare('UPDATE sessions SET provider_profile_id = ?, model_id = ?, updated_at = ? WHERE id = ?')
        .run(providerProfileId, modelId, now, sessionId);
    }
  }

  deleteSession(sessionId: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
  }

  addMessage(msg: Omit<MessageRecord, 'id' | 'createdAt'>): MessageRecord {
    const id = `msg_${crypto.randomUUID()}`;
    const createdAt = new Date().toISOString();
    const safeContent = this.vault.redactText(msg.content);
    this.db
      .prepare(
        `INSERT INTO messages (id, session_id, run_id, role, content, citations_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, msg.sessionId, msg.runId, msg.role, safeContent, JSON.stringify(msg.citations ?? []), createdAt);
    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(createdAt, msg.sessionId);
    return { ...msg, id, content: safeContent, createdAt };
  }

  listMessages(sessionId: string): MessageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC')
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id as string,
      sessionId: r.session_id as string,
      runId: (r.run_id as string | null) ?? null,
      role: r.role as MessageRecord['role'],
      content: r.content as string,
      citations: JSON.parse((r.citations_json as string) || '[]'),
      createdAt: r.created_at as string
    }));
  }

  saveRun(run: RunRecord): void {
    const safeOutput = this.vault.redactText(run.assistantOutput);
    const safeError = run.error
      ? { ...run.error, message: this.vault.redactText(run.error.message) }
      : null;
    this.db
      .prepare(
        `INSERT INTO runs (
          id, session_id, workspace_id, mode, status, provider_profile_id, provider_name,
          model_id, is_local, approval_mode, prompt, assistant_output, usage_json, error_json,
          interrupted_reason, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          assistant_output = excluded.assistant_output,
          usage_json = excluded.usage_json,
          error_json = excluded.error_json,
          interrupted_reason = excluded.interrupted_reason,
          finished_at = excluded.finished_at`
      )
      .run(
        run.id,
        run.sessionId,
        run.workspaceId,
        run.mode,
        run.status,
        run.providerProfileId,
        run.providerName,
        run.modelId,
        run.isLocal ? 1 : 0,
        run.approvalMode,
        run.prompt,
        safeOutput,
        run.usage ? JSON.stringify(run.usage) : null,
        safeError ? JSON.stringify(safeError) : null,
        run.interruptedReason,
        run.startedAt,
        run.finishedAt
      );
  }

  getRun(runId: string): RunRecord | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as Record<string, unknown> | undefined;
    return row ? this.mapRun(row) : null;
  }

  listRunsForSession(sessionId: string): RunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM runs WHERE session_id = ? ORDER BY started_at DESC')
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRun(r));
  }

  appendRunEvent(runId: string, eventType: string, payload: unknown): void {
    const sanitized = this.vault.redactText(JSON.stringify(payload));
    this.db
      .prepare('INSERT INTO run_events (run_id, event_type, payload_json, created_at) VALUES (?, ?, ?, ?)')
      .run(runId, eventType, sanitized, new Date().toISOString());
  }

  listRunEvents(runId: string): Array<{ seq: number; eventType: string; payload: unknown; createdAt: string }> {
    const rows = this.db
      .prepare('SELECT seq, event_type, payload_json, created_at FROM run_events WHERE run_id = ? ORDER BY seq ASC')
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      seq: r.seq as number,
      eventType: r.event_type as string,
      payload: JSON.parse(r.payload_json as string),
      createdAt: r.created_at as string
    }));
  }

  saveToolCall(entry: ToolCallLog): void {
    this.db
      .prepare(
        `INSERT INTO tool_calls (id, run_id, tool_call_id, tool_name, arguments_json, status, result_summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status = excluded.status, result_summary = excluded.result_summary`
      )
      .run(
        entry.id,
        entry.runId,
        entry.toolCallId,
        entry.toolName,
        this.vault.redactText(entry.argumentsJson),
        entry.status,
        entry.resultSummary ? this.vault.redactText(entry.resultSummary) : null,
        entry.createdAt
      );
  }

  listToolCallsForRun(runId: string): ToolCallLog[] {
    const rows = this.db
      .prepare('SELECT * FROM tool_calls WHERE run_id = ? ORDER BY created_at ASC')
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id as string,
      runId: r.run_id as string,
      toolCallId: r.tool_call_id as string,
      toolName: r.tool_name as string,
      argumentsJson: r.arguments_json as string,
      status: r.status as ToolCallLog['status'],
      resultSummary: (r.result_summary as string | null) ?? null,
      createdAt: r.created_at as string
    }));
  }

  recordApprovalDecision(runId: string, proposalId: string | null, decision: string, scope: string): void {
    this.db
      .prepare('INSERT INTO approval_decisions (id, run_id, proposal_id, decision, scope, decided_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(`apr_${crypto.randomUUID()}`, runId, proposalId, decision, scope, new Date().toISOString());
  }

  savePatchProposal(proposal: PatchProposal): void {
    this.db
      .prepare(
        `INSERT INTO patch_proposals (
          id, run_id, workspace_id, summary, source, status, files_json, created_at, applied_at, undone_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          files_json = excluded.files_json,
          applied_at = excluded.applied_at,
          undone_at = excluded.undone_at`
      )
      .run(
        proposal.id,
        proposal.runId,
        proposal.workspaceId,
        proposal.summary,
        proposal.source,
        proposal.status,
        JSON.stringify(proposal.files),
        proposal.createdAt,
        proposal.appliedAt,
        proposal.undoneAt
      );
  }

  getPatchProposal(proposalId: string): PatchProposal | null {
    const row = this.db.prepare('SELECT * FROM patch_proposals WHERE id = ?').get(proposalId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapProposal(row) : null;
  }

  listPatchProposalsForSession(sessionId: string): PatchProposal[] {
    const rows = this.db
      .prepare(
        `SELECT p.* FROM patch_proposals p
         JOIN runs r ON p.run_id = r.id
         WHERE r.session_id = ?
         ORDER BY p.created_at DESC`
      )
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProposal(r));
  }

  // --- Patch WAL Checkpoints ---
  saveCheckpoint(checkpoint: CheckpointRecord): void {
    this.db
      .prepare(
        `INSERT INTO checkpoints (id, proposal_id, run_id, workspace_id, status, entries_json, created_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           entries_json = excluded.entries_json,
           completed_at = excluded.completed_at`
      )
      .run(
        checkpoint.id,
        checkpoint.proposalId,
        checkpoint.runId,
        checkpoint.workspaceId,
        checkpoint.status,
        JSON.stringify(checkpoint.entries),
        checkpoint.createdAt,
        checkpoint.completedAt
      );
  }

  getCheckpointByProposal(proposalId: string): CheckpointRecord | null {
    const row = this.db
      .prepare('SELECT * FROM checkpoints WHERE proposal_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(proposalId) as Record<string, unknown> | undefined;
    return row ? this.mapCheckpoint(row) : null;
  }

  listPendingCheckpoints(): CheckpointRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM checkpoints WHERE status IN ('pending', 'applying') ORDER BY created_at ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCheckpoint(r));
  }

  // --- Task Runs ---
  saveTaskRun(task: TaskExecutionResult): void {
    this.db
      .prepare(
        `INSERT INTO task_runs (
          id, run_id, workspace_id, task_name, command, args_json, cwd, isolation_mode,
          network_disabled, exit_code, signal, stdout, stderr, truncated, duration_ms, status, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          exit_code = excluded.exit_code,
          signal = excluded.signal,
          stdout = excluded.stdout,
          stderr = excluded.stderr,
          truncated = excluded.truncated,
          duration_ms = excluded.duration_ms,
          status = excluded.status,
          finished_at = excluded.finished_at`
      )
      .run(
        task.id,
        task.runId,
        task.workspaceId,
        task.taskName,
        task.command,
        JSON.stringify(task.args),
        task.cwd,
        task.isolationMode,
        task.networkDisabled ? 1 : 0,
        task.exitCode,
        task.signal,
        this.vault.redactText(task.stdout),
        this.vault.redactText(task.stderr),
        task.truncated ? 1 : 0,
        task.durationMs,
        task.status,
        task.startedAt,
        task.finishedAt
      );
  }

  listTaskRuns(workspaceId: string, limit = 50): TaskExecutionResult[] {
    const rows = this.db
      .prepare('SELECT * FROM task_runs WHERE workspace_id = ? ORDER BY started_at DESC LIMIT ?')
      .all(workspaceId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTaskRun(r));
  }

  // --- Crash Recovery & Reconciliation ---
  reconcileInterruptedOperations(): RecoveryReport {
    const now = new Date().toISOString();
    const activeRunRows = this.db
      .prepare("SELECT * FROM runs WHERE status IN ('planning', 'streaming', 'applying', 'testing')")
      .all() as Array<Record<string, unknown>>;
    const activeTaskRows = this.db
      .prepare("SELECT * FROM task_runs WHERE status = 'running'")
      .all() as Array<Record<string, unknown>>;

    const interruptedRuns: RunRecord[] = [];
    const interruptedTasks: TaskExecutionResult[] = [];

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of activeRunRows) {
        const reason = `Interrupted by restart while in "${row.status}" state. Pending commands were not replayed.`;
        this.db
          .prepare("UPDATE runs SET status = 'interrupted', interrupted_reason = ?, finished_at = ? WHERE id = ?")
          .run(reason, now, row.id as string);
        interruptedRuns.push(
          this.mapRun({ ...row, status: 'interrupted', interrupted_reason: reason, finished_at: now })
        );
      }

      for (const row of activeTaskRows) {
        this.db
          .prepare("UPDATE task_runs SET status = 'interrupted', finished_at = ? WHERE id = ?")
          .run(now, row.id as string);
        interruptedTasks.push(this.mapTaskRun({ ...row, status: 'interrupted', finished_at: now }));
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }

    const pendingCheckpoints = this.listPendingCheckpoints();
    return { interruptedRuns, interruptedTasks, pendingCheckpoints };
  }

  // --- Safe Exports (Zero Secrets) ---
  exportSettingsWithoutSecrets(): ExportedSettings {
    const preferences = this.getPreferences();
    const workspaces = this.listWorkspaces();
    const profiles = this.listProviderProfiles().map(({ apiKeyRef, headers, ...rest }) => ({
      ...rest,
      apiKeyRedacted: Boolean(apiKeyRef),
      headers: headers.map((h) =>
        h.isSecret
          ? { name: h.name, isSecret: true, secretRef: null, value: undefined }
          : { name: h.name, isSecret: false, secretRef: null, value: h.value }
      )
    }));

    return {
      exportedAt: new Date().toISOString(),
      schemaVersion: this.getSchemaVersion(),
      preferences,
      providerProfiles: profiles,
      workspaces
    };
  }

  exportSessionBundle(sessionId: string): Record<string, unknown> {
    const session = this.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const messages = this.listMessages(sessionId);
    const runs = this.listRunsForSession(sessionId);
    const proposals = this.listPatchProposalsForSession(sessionId);
    return {
      exportedAt: new Date().toISOString(),
      session,
      messages,
      runs,
      proposals
    };
  }

  pruneExpiredHistory(retentionDays: number): number {
    const cutoff = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
    const result = this.db.prepare('DELETE FROM sessions WHERE updated_at < ?').run(cutoff);
    return Number(result.changes ?? 0);
  }

  // --- Session Concurrency Lock (GUI + CLI safety) & Conversation Forking ---
  acquireSessionLock(sessionId: string, ownerId: string, ttlMs = 300_000): boolean {
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresIso = new Date(now.getTime() + ttlMs).toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM session_locks WHERE expires_at < ?').run(nowIso);
      const existing = this.db.prepare('SELECT owner_id FROM session_locks WHERE session_id = ?').get(sessionId) as
        | { owner_id: string }
        | undefined;
      if (existing && existing.owner_id !== ownerId) {
        this.db.exec('COMMIT');
        return false;
      }
      this.db
        .prepare(
          `INSERT INTO session_locks (session_id, owner_id, acquired_at, expires_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET owner_id = excluded.owner_id, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at`
        )
        .run(sessionId, ownerId, nowIso, expiresIso);
      this.db.exec('COMMIT');
      return true;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  releaseSessionLock(sessionId: string, ownerId: string): void {
    this.db.prepare('DELETE FROM session_locks WHERE session_id = ? AND owner_id = ?').run(sessionId, ownerId);
  }

  forkSession(sessionId: string, upToMessageId: string, customTitle?: string): SessionRecord {
    const src = this.getSession(sessionId);
    if (!src) throw new Error(`Session not found: ${sessionId}`);
    const msgs = this.listMessages(sessionId);
    const cutIdx = msgs.findIndex((m) => m.id === upToMessageId);
    if (cutIdx === -1) throw new Error(`Message not found in session: ${upToMessageId}`);
    const forked = this.createSession({
      workspaceId: src.workspaceId,
      title: customTitle || `${src.title} (Fork)`,
      providerProfileId: src.providerProfileId,
      modelId: src.modelId,
      localOnly: src.localOnly
    });
    for (const m of msgs.slice(0, cutIdx + 1)) {
      this.addMessage({
        sessionId: forked.id,
        runId: null,
        role: m.role,
        content: m.content,
        citations: m.citations
      });
    }
    return forked;
  }

  // --- Background Worktree Tasks & Steering Notes ---
  saveBackgroundTask(task: BackgroundTask): void {
    this.db
      .prepare(
        `INSERT INTO background_tasks (
          id, workspace_id, workspace_name, session_id, run_id, parent_run_id, title, prompt, role,
          status, provider_profile_id, model_id, base_revision, worktree_path, worktree_branch,
          proposal_id, summary, error_message, created_at, updated_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          session_id = excluded.session_id,
          run_id = excluded.run_id,
          status = excluded.status,
          base_revision = excluded.base_revision,
          worktree_path = excluded.worktree_path,
          worktree_branch = excluded.worktree_branch,
          proposal_id = excluded.proposal_id,
          summary = excluded.summary,
          error_message = excluded.error_message,
          updated_at = excluded.updated_at,
          finished_at = excluded.finished_at`
      )
      .run(
        task.id,
        task.workspaceId,
        task.workspaceName,
        task.sessionId,
        task.runId,
        task.parentRunId,
        task.title,
        task.prompt,
        task.role,
        task.status,
        task.providerProfileId,
        task.modelId,
        task.baseRevision,
        task.worktreePath,
        task.worktreeBranch,
        task.proposalId,
        this.vault.redactText(task.summary),
        task.errorMessage ? this.vault.redactText(task.errorMessage) : null,
        task.createdAt,
        task.updatedAt,
        task.finishedAt
      );
  }

  getBackgroundTask(taskId: string): BackgroundTask | null {
    const row = this.db.prepare('SELECT * FROM background_tasks WHERE id = ?').get(taskId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapBackgroundTask(row) : null;
  }

  listBackgroundTasks(workspaceId?: string): BackgroundTask[] {
    const rows = (
      workspaceId
        ? this.db
            .prepare('SELECT * FROM background_tasks WHERE workspace_id = ? ORDER BY updated_at DESC')
            .all(workspaceId)
        : this.db.prepare('SELECT * FROM background_tasks ORDER BY updated_at DESC').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapBackgroundTask(r));
  }

  addSteeringNote(note: Omit<SteeringNote, 'id' | 'createdAt' | 'consumed'>): SteeringNote {
    const id = `steer_${crypto.randomUUID()}`;
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO steering_notes (id, task_id, kind, content, anchor, consumed, created_at)
         VALUES (?, ?, ?, ?, ?, 0, ?)`
      )
      .run(id, note.taskId, note.kind, note.content, note.anchor ?? null, createdAt);
    this.db.prepare('UPDATE background_tasks SET updated_at = ? WHERE id = ?').run(createdAt, note.taskId);
    return { ...note, id, anchor: note.anchor ?? null, consumed: false, createdAt };
  }

  listSteeringNotes(taskId: string, onlyUnconsumed = false): SteeringNote[] {
    const sql = onlyUnconsumed
      ? 'SELECT * FROM steering_notes WHERE task_id = ? AND consumed = 0 ORDER BY created_at ASC'
      : 'SELECT * FROM steering_notes WHERE task_id = ? ORDER BY created_at ASC';
    const rows = this.db.prepare(sql).all(taskId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id as string,
      taskId: r.task_id as string,
      kind: r.kind as SteeringNote['kind'],
      content: r.content as string,
      anchor: (r.anchor as string | null) ?? null,
      consumed: Boolean(r.consumed),
      createdAt: r.created_at as string
    }));
  }

  markSteeringNotesConsumed(noteIds: string[]): void {
    for (const id of noteIds) {
      this.db.prepare('UPDATE steering_notes SET consumed = 1 WHERE id = ?').run(id);
    }
  }

  // --- Versioned Artifacts & Anchored Comments ---
  createArtifact(input: Omit<ArtifactRecord, 'id' | 'version' | 'comments' | 'createdAt'> & { id?: string; version?: number }): ArtifactRecord {
    const now = new Date().toISOString();
    const prevRow = (
      input.taskId
        ? this.db
            .prepare('SELECT MAX(version) as v FROM artifacts WHERE workspace_id = ? AND task_id = ? AND kind = ?')
            .get(input.workspaceId, input.taskId, input.kind)
        : this.db
            .prepare('SELECT MAX(version) as v FROM artifacts WHERE workspace_id = ? AND title = ? AND kind = ?')
            .get(input.workspaceId, input.title, input.kind)
    ) as { v: number | null } | undefined;

    const version = input.version ?? (prevRow?.v ?? 0) + 1;
    const id = input.id ?? `art_${crypto.randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO artifacts (
          id, workspace_id, session_id, task_id, run_id, kind, title, version, content,
          linked_diff_id, linked_task_run_id, linked_browser_run_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.workspaceId,
        input.sessionId ?? null,
        input.taskId ?? null,
        input.runId ?? null,
        input.kind,
        input.title,
        version,
        this.vault.redactText(input.content),
        input.linkedDiffId ?? null,
        input.linkedTaskRunId ?? null,
        input.linkedBrowserRunId ?? null,
        now
      );
    return this.getArtifact(id)!;
  }

  getArtifact(artifactId: string): ArtifactRecord | null {
    const row = this.db.prepare('SELECT * FROM artifacts WHERE id = ?').get(artifactId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapArtifact(row) : null;
  }

  listArtifacts(filter?: { workspaceId?: string; taskId?: string }): ArtifactRecord[] {
    let rows: Array<Record<string, unknown>>;
    if (filter?.taskId) {
      rows = this.db
        .prepare('SELECT * FROM artifacts WHERE task_id = ? ORDER BY created_at DESC, version DESC')
        .all(filter.taskId) as Array<Record<string, unknown>>;
    } else if (filter?.workspaceId) {
      rows = this.db
        .prepare('SELECT * FROM artifacts WHERE workspace_id = ? ORDER BY created_at DESC, version DESC')
        .all(filter.workspaceId) as Array<Record<string, unknown>>;
    } else {
      rows = this.db
        .prepare('SELECT * FROM artifacts ORDER BY created_at DESC, version DESC')
        .all() as Array<Record<string, unknown>>;
    }
    return rows.map((r) => this.mapArtifact(r));
  }

  addArtifactComment(artifactId: string, anchor: string, body: string): ArtifactComment {
    const art = this.getArtifact(artifactId);
    if (!art) throw new Error(`Artifact not found: ${artifactId}`);
    const id = `cmt_${crypto.randomUUID()}`;
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO artifact_comments (id, artifact_id, artifact_version, anchor, body, resolved_in_version, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?)`
      )
      .run(id, artifactId, art.version, anchor, body, createdAt);
    return {
      id,
      artifactId,
      artifactVersion: art.version,
      anchor,
      body,
      resolvedInVersion: null,
      createdAt
    };
  }

  resolveArtifactComments(artifactId: string, resolvedInVersion: number): void {
    this.db
      .prepare('UPDATE artifact_comments SET resolved_in_version = ? WHERE artifact_id = ? AND resolved_in_version IS NULL')
      .run(resolvedInVersion, artifactId);
  }

  // --- Repeatable Scheduled Jobs with Occurrence Deduplication ---
  saveScheduledJob(input: Omit<ScheduledJob, 'id' | 'createdAt' | 'lastRunAt' | 'lastRevision' | 'lastOutcome'> & { id?: string }): ScheduledJob {
    const now = new Date().toISOString();
    const id = input.id ?? `job_${crypto.randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO scheduled_jobs (
          id, workspace_id, name, job_kind, prompt_or_command, provider_profile_id, model_id,
          interval_minutes, missed_run_policy, enabled, next_run_at, last_run_at, last_revision, last_outcome, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          job_kind = excluded.job_kind,
          prompt_or_command = excluded.prompt_or_command,
          provider_profile_id = excluded.provider_profile_id,
          model_id = excluded.model_id,
          interval_minutes = excluded.interval_minutes,
          missed_run_policy = excluded.missed_run_policy,
          enabled = excluded.enabled,
          next_run_at = excluded.next_run_at`
      )
      .run(
        id,
        input.workspaceId,
        input.name,
        input.jobKind,
        input.promptOrCommand,
        input.providerProfileId ?? null,
        input.modelId ?? null,
        input.intervalMinutes,
        input.missedRunPolicy,
        input.enabled ? 1 : 0,
        input.nextRunAt,
        now
      );
    return this.getScheduledJob(id)!;
  }

  getScheduledJob(jobId: string): ScheduledJob | null {
    const row = this.db.prepare('SELECT * FROM scheduled_jobs WHERE id = ?').get(jobId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapScheduledJob(row) : null;
  }

  listScheduledJobs(workspaceId?: string): ScheduledJob[] {
    const rows = (
      workspaceId
        ? this.db.prepare('SELECT * FROM scheduled_jobs WHERE workspace_id = ? ORDER BY created_at DESC').all(workspaceId)
        : this.db.prepare('SELECT * FROM scheduled_jobs ORDER BY created_at DESC').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapScheduledJob(r));
  }

  deleteScheduledJob(jobId: string): void {
    this.db.prepare('DELETE FROM scheduled_jobs WHERE id = ?').run(jobId);
  }

  updateScheduledJobAfterRun(jobId: string, patch: { nextRunAt: string; lastRunAt: string; lastRevision: string | null; lastOutcome: string }): void {
    this.db
      .prepare('UPDATE scheduled_jobs SET next_run_at = ?, last_run_at = ?, last_revision = ?, last_outcome = ? WHERE id = ?')
      .run(patch.nextRunAt, patch.lastRunAt, patch.lastRevision, patch.lastOutcome, jobId);
  }

  tryClaimJobOccurrence(params: {
    jobId: string;
    occurrenceKey: string;
    workspaceId: string;
    revision: string | null;
    modelId: string | null;
  }): JobExecutionRecord | null {
    const id = `jexec_${crypto.randomUUID()}`;
    const startedAt = new Date().toISOString();
    try {
      this.db
        .prepare(
          `INSERT INTO job_executions (id, job_id, occurrence_key, workspace_id, revision, model_id, status, output_summary, started_at, finished_at)
           VALUES (?, ?, ?, ?, ?, ?, 'running', '', ?, NULL)`
        )
        .run(id, params.jobId, params.occurrenceKey, params.workspaceId, params.revision, params.modelId, startedAt);
      return {
        id,
        jobId: params.jobId,
        occurrenceKey: params.occurrenceKey,
        workspaceId: params.workspaceId,
        revision: params.revision,
        modelId: params.modelId,
        status: 'running',
        outputSummary: '',
        startedAt,
        finishedAt: null
      };
    } catch {
      // UNIQUE(job_id, occurrence_key) conflict -> already claimed/executed by another instance!
      return null;
    }
  }

  finishJobExecution(execId: string, status: JobExecutionRecord['status'], outputSummary: string): void {
    this.db
      .prepare('UPDATE job_executions SET status = ?, output_summary = ?, finished_at = ? WHERE id = ?')
      .run(status, this.vault.redactText(outputSummary), new Date().toISOString(), execId);
  }

  listJobExecutions(jobId: string): JobExecutionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM job_executions WHERE job_id = ? ORDER BY started_at DESC LIMIT 50')
      .all(jobId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id as string,
      jobId: r.job_id as string,
      occurrenceKey: r.occurrence_key as string,
      workspaceId: r.workspace_id as string,
      revision: (r.revision as string | null) ?? null,
      modelId: (r.model_id as string | null) ?? null,
      status: r.status as JobExecutionRecord['status'],
      outputSummary: (r.output_summary as string) ?? '',
      startedAt: r.started_at as string,
      finishedAt: (r.finished_at as string | null) ?? null
    }));
  }

  // --- Workspace Trust, Hook States, MCP Servers ---
  getWorkspaceTrust(workspaceId: string): boolean {
    const row = this.db.prepare('SELECT trusted FROM workspace_trust WHERE workspace_id = ?').get(workspaceId) as
      | { trusted: number }
      | undefined;
    return Boolean(row?.trusted);
  }

  setWorkspaceTrust(workspaceId: string, trusted: boolean): boolean {
    this.db
      .prepare(
        `INSERT INTO workspace_trust (workspace_id, trusted, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET trusted = excluded.trusted, updated_at = excluded.updated_at`
      )
      .run(workspaceId, trusted ? 1 : 0, new Date().toISOString());
    return trusted;
  }

  getHookStates(workspaceId: string): Record<string, boolean> {
    const rows = this.db
      .prepare('SELECT hook_id, enabled FROM hook_states WHERE workspace_id = ?')
      .all(workspaceId) as Array<{ hook_id: string; enabled: number }>;
    const map: Record<string, boolean> = {};
    for (const r of rows) map[r.hook_id] = Boolean(r.enabled);
    return map;
  }

  setHookEnabled(workspaceId: string, hookId: string, enabled: boolean): void {
    this.db
      .prepare(
        `INSERT INTO hook_states (workspace_id, hook_id, enabled, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(workspace_id, hook_id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`
      )
      .run(workspaceId, hookId, enabled ? 1 : 0, new Date().toISOString());
  }

  saveMcpServer(input: Omit<McpServerConfig, 'id'> & { id?: string }): McpServerConfig {
    const id = input.id ?? `mcp_${crypto.randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO mcp_servers (id, workspace_id, name, command, args_json, env_json, enabled, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           workspace_id = excluded.workspace_id,
           name = excluded.name,
           command = excluded.command,
           args_json = excluded.args_json,
           env_json = excluded.env_json,
           enabled = excluded.enabled,
           updated_at = excluded.updated_at`
      )
      .run(
        id,
        input.workspaceId ?? null,
        input.name,
        input.command,
        JSON.stringify(input.args ?? []),
        JSON.stringify(input.env ?? {}),
        input.enabled ? 1 : 0,
        new Date().toISOString()
      );
    return this.getMcpServer(id)!;
  }

  getMcpServer(serverId: string): McpServerConfig | null {
    const row = this.db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(serverId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapMcpServer(row) : null;
  }

  listMcpServers(workspaceId?: string): McpServerConfig[] {
    const rows = (
      workspaceId
        ? this.db
            .prepare('SELECT * FROM mcp_servers WHERE workspace_id = ? OR workspace_id IS NULL ORDER BY name ASC')
            .all(workspaceId)
        : this.db.prepare('SELECT * FROM mcp_servers ORDER BY name ASC').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMcpServer(r));
  }

  deleteMcpServer(serverId: string): void {
    this.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(serverId);
  }

  // --- Browser Verification Evidence ---
  saveBrowserVerification(rec: BrowserVerificationRecord): void {
    this.db
      .prepare(
        `INSERT INTO browser_verifications (
          id, workspace_id, run_id, task_id, revision, url, status, assertions_json,
          console_errors_json, screenshot_path, downloaded_files_json, duration_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.id,
        rec.workspaceId,
        rec.runId ?? null,
        rec.taskId ?? null,
        rec.revision ?? null,
        rec.url,
        rec.status,
        JSON.stringify(rec.assertions),
        JSON.stringify(rec.consoleErrors),
        rec.screenshotPath ?? null,
        JSON.stringify(rec.downloadedFiles ?? []),
        rec.durationMs,
        rec.createdAt
      );
  }

  listBrowserVerifications(workspaceId: string): BrowserVerificationRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM browser_verifications WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 50')
      .all(workspaceId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id as string,
      workspaceId: r.workspace_id as string,
      runId: (r.run_id as string | null) ?? null,
      taskId: (r.task_id as string | null) ?? null,
      revision: (r.revision as string | null) ?? null,
      url: r.url as string,
      status: r.status as BrowserVerificationRecord['status'],
      assertions: JSON.parse((r.assertions_json as string) || '[]'),
      consoleErrors: JSON.parse((r.console_errors_json as string) || '[]'),
      screenshotPath: (r.screenshot_path as string | null) ?? null,
      downloadedFiles: JSON.parse((r.downloaded_files_json as string) || '[]'),
      durationMs: Number(r.duration_ms ?? 0),
      createdAt: r.created_at as string
    }));
  }

  private mapBackgroundTask(row: Record<string, unknown>): BackgroundTask {
    const id = row.id as string;
    return {
      id,
      workspaceId: row.workspace_id as string,
      workspaceName: row.workspace_name as string,
      sessionId: (row.session_id as string | null) ?? null,
      runId: (row.run_id as string | null) ?? null,
      parentRunId: (row.parent_run_id as string | null) ?? null,
      title: row.title as string,
      prompt: row.prompt as string,
      role: (row.role as BackgroundTask['role']) ?? 'builder',
      status: row.status as BackgroundTask['status'],
      providerProfileId: row.provider_profile_id as string,
      modelId: row.model_id as string,
      baseRevision: (row.base_revision as string | null) ?? null,
      worktreePath: (row.worktree_path as string | null) ?? null,
      worktreeBranch: (row.worktree_branch as string | null) ?? null,
      proposalId: (row.proposal_id as string | null) ?? null,
      summary: (row.summary as string) ?? '',
      errorMessage: (row.error_message as string | null) ?? null,
      steeringNotes: this.listSteeringNotes(id),
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
      finishedAt: (row.finished_at as string | null) ?? null
    };
  }

  private mapArtifact(row: Record<string, unknown>): ArtifactRecord {
    const id = row.id as string;
    const commentRows = this.db
      .prepare('SELECT * FROM artifact_comments WHERE artifact_id = ? ORDER BY created_at ASC')
      .all(id) as Array<Record<string, unknown>>;
    return {
      id,
      workspaceId: row.workspace_id as string,
      sessionId: (row.session_id as string | null) ?? null,
      taskId: (row.task_id as string | null) ?? null,
      runId: (row.run_id as string | null) ?? null,
      kind: row.kind as ArtifactRecord['kind'],
      title: row.title as string,
      version: Number(row.version ?? 1),
      content: row.content as string,
      linkedDiffId: (row.linked_diff_id as string | null) ?? null,
      linkedTaskRunId: (row.linked_task_run_id as string | null) ?? null,
      linkedBrowserRunId: (row.linked_browser_run_id as string | null) ?? null,
      comments: commentRows.map((c) => ({
        id: c.id as string,
        artifactId: c.artifact_id as string,
        artifactVersion: Number(c.artifact_version ?? 1),
        anchor: c.anchor as string,
        body: c.body as string,
        resolvedInVersion: c.resolved_in_version !== null && c.resolved_in_version !== undefined ? Number(c.resolved_in_version) : null,
        createdAt: c.created_at as string
      })),
      createdAt: row.created_at as string
    };
  }

  private mapScheduledJob(row: Record<string, unknown>): ScheduledJob {
    return {
      id: row.id as string,
      workspaceId: row.workspace_id as string,
      name: row.name as string,
      jobKind: row.job_kind as ScheduledJob['jobKind'],
      promptOrCommand: row.prompt_or_command as string,
      providerProfileId: (row.provider_profile_id as string | null) ?? null,
      modelId: (row.model_id as string | null) ?? null,
      intervalMinutes: Number(row.interval_minutes ?? 60),
      missedRunPolicy: row.missed_run_policy as ScheduledJob['missedRunPolicy'],
      enabled: Boolean(row.enabled),
      nextRunAt: row.next_run_at as string,
      lastRunAt: (row.last_run_at as string | null) ?? null,
      lastRevision: (row.last_revision as string | null) ?? null,
      lastOutcome: (row.last_outcome as string | null) ?? null,
      createdAt: row.created_at as string
    };
  }

  private mapMcpServer(row: Record<string, unknown>): McpServerConfig {
    return {
      id: row.id as string,
      workspaceId: (row.workspace_id as string | null) ?? null,
      name: row.name as string,
      command: row.command as string,
      args: JSON.parse((row.args_json as string) || '[]'),
      env: JSON.parse((row.env_json as string) || '{}'),
      enabled: Boolean(row.enabled)
    };
  }

  // --- Row Mappers ---
  private mapWorkspace(row: Record<string, unknown>): WorkspaceSettings {
    return WorkspaceSettingsSchema.parse({
      id: row.id,
      rootPath: row.root_path,
      name: row.name,
      providerProfileId: row.provider_profile_id ?? null,
      modelId: row.model_id ?? null,
      instructions: row.instructions ?? '',
      approvalMode: row.approval_mode ?? 'review-before-apply',
      autoApproveEdits: Boolean(row.auto_approve_edits),
      allowedTasks: JSON.parse((row.allowed_tasks_json as string) || '[]'),
      excludedPaths: JSON.parse((row.excluded_paths_json as string) || '[]'),
      localOnly: Boolean(row.local_only),
      lastOpenedAt: row.last_opened_at
    });
  }

  private mapProviderProfile(row: Record<string, unknown>): ProviderProfile {
    const headers = JSON.parse((row.headers_json as string) || '[]') as ProviderHeader[];
    const apiKeyRef = (row.api_key_ref as string | null) ?? null;
    return {
      id: row.id as string,
      displayName: row.display_name as string,
      protocol: row.protocol as ProviderProfile['protocol'],
      baseUrl: (row.base_url as string) ?? '',
      modelId: row.model_id as string,
      apiKeyRef,
      hasApiKey: Boolean(apiKeyRef && this.vault.getSecret(apiKeyRef) !== null),
      headers: headers.map((h) => ({
        name: h.name,
        value: h.isSecret ? undefined : h.value,
        secretRef: h.secretRef ?? null,
        isSecret: Boolean(h.isSecret)
      })),
      capabilities: ProviderCapabilitiesSchema.parse(JSON.parse((row.capabilities_json as string) || '{}')),
      isLocal: Boolean(row.is_local),
      localGguf: row.local_gguf_json ? JSON.parse(row.local_gguf_json as string) : undefined,
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string
    };
  }

  private mapSession(row: Record<string, unknown>): SessionRecord {
    return {
      id: row.id as string,
      workspaceId: row.workspace_id as string,
      title: row.title as string,
      providerProfileId: (row.provider_profile_id as string | null) ?? null,
      modelId: (row.model_id as string | null) ?? null,
      localOnly: Boolean(row.local_only),
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string
    };
  }

  private mapRun(row: Record<string, unknown>): RunRecord {
    return {
      id: row.id as string,
      sessionId: row.session_id as string,
      workspaceId: row.workspace_id as string,
      mode: row.mode as RunRecord['mode'],
      status: row.status as RunRecord['status'],
      providerProfileId: row.provider_profile_id as string,
      providerName: row.provider_name as string,
      modelId: row.model_id as string,
      isLocal: Boolean(row.is_local),
      approvalMode: row.approval_mode as RunRecord['approvalMode'],
      prompt: row.prompt as string,
      assistantOutput: (row.assistant_output as string) ?? '',
      usage: row.usage_json ? JSON.parse(row.usage_json as string) : null,
      error: row.error_json ? JSON.parse(row.error_json as string) : null,
      interruptedReason: (row.interrupted_reason as string | null) ?? null,
      startedAt: row.started_at as string,
      finishedAt: (row.finished_at as string | null) ?? null
    };
  }

  private mapProposal(row: Record<string, unknown>): PatchProposal {
    return {
      id: row.id as string,
      runId: row.run_id as string,
      workspaceId: row.workspace_id as string,
      summary: row.summary as string,
      source: row.source as PatchProposal['source'],
      status: row.status as PatchProposal['status'],
      files: JSON.parse(row.files_json as string),
      createdAt: row.created_at as string,
      appliedAt: (row.applied_at as string | null) ?? null,
      undoneAt: (row.undone_at as string | null) ?? null
    };
  }

  private mapCheckpoint(row: Record<string, unknown>): CheckpointRecord {
    return {
      id: row.id as string,
      proposalId: row.proposal_id as string,
      runId: row.run_id as string,
      workspaceId: row.workspace_id as string,
      status: row.status as CheckpointRecord['status'],
      entries: JSON.parse(row.entries_json as string),
      createdAt: row.created_at as string,
      completedAt: (row.completed_at as string | null) ?? null
    };
  }

  private mapTaskRun(row: Record<string, unknown>): TaskExecutionResult {
    return {
      id: row.id as string,
      runId: (row.run_id as string | null) ?? null,
      workspaceId: row.workspace_id as string,
      taskName: row.task_name as string,
      command: row.command as string,
      args: JSON.parse((row.args_json as string) || '[]'),
      cwd: row.cwd as string,
      isolationMode: row.isolation_mode as TaskExecutionResult['isolationMode'],
      networkDisabled: Boolean(row.network_disabled),
      exitCode: row.exit_code !== null && row.exit_code !== undefined ? Number(row.exit_code) : null,
      signal: (row.signal as string | null) ?? null,
      stdout: (row.stdout as string) ?? '',
      stderr: (row.stderr as string) ?? '',
      truncated: Boolean(row.truncated),
      durationMs: Number(row.duration_ms ?? 0),
      status: row.status as TaskExecutionResult['status'],
      startedAt: row.started_at as string,
      finishedAt: (row.finished_at as string | null) ?? null
    };
  }
}
