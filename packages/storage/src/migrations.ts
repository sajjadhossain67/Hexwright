export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: '001_initial_schema',
    sql: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_preferences (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        data_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        root_path TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        provider_profile_id TEXT,
        model_id TEXT,
        instructions TEXT NOT NULL DEFAULT '',
        approval_mode TEXT NOT NULL DEFAULT 'workspace-automation',
        auto_approve_edits INTEGER NOT NULL DEFAULT 1,
        allowed_tasks_json TEXT NOT NULL DEFAULT '[]',
        excluded_paths_json TEXT NOT NULL DEFAULT '[]',
        local_only INTEGER NOT NULL DEFAULT 0,
        last_opened_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS provider_profiles (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        protocol TEXT NOT NULL,
        base_url TEXT NOT NULL DEFAULT '',
        model_id TEXT NOT NULL,
        api_key_ref TEXT,
        headers_json TEXT NOT NULL DEFAULT '[]',
        capabilities_json TEXT NOT NULL DEFAULT '{}',
        is_local INTEGER NOT NULL DEFAULT 0,
        local_gguf_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        title TEXT NOT NULL,
        provider_profile_id TEXT,
        model_id TEXT,
        local_only INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        provider_profile_id TEXT NOT NULL,
        provider_name TEXT NOT NULL,
        model_id TEXT NOT NULL,
        is_local INTEGER NOT NULL DEFAULT 0,
        approval_mode TEXT NOT NULL,
        prompt TEXT NOT NULL,
        assistant_output TEXT NOT NULL DEFAULT '',
        usage_json TEXT,
        error_json TEXT,
        interrupted_reason TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        run_id TEXT,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        citations_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS tool_calls (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        tool_call_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        arguments_json TEXT NOT NULL,
        status TEXT NOT NULL,
        result_summary TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS patch_proposals (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        source TEXT NOT NULL,
        status TEXT NOT NULL,
        files_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        applied_at TEXT,
        undone_at TEXT,
        FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS approval_decisions (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        proposal_id TEXT,
        decision TEXT NOT NULL,
        scope TEXT NOT NULL,
        decided_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        proposal_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        status TEXT NOT NULL,
        entries_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        completed_at TEXT,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS task_runs (
        id TEXT PRIMARY KEY,
        run_id TEXT,
        workspace_id TEXT NOT NULL,
        task_name TEXT NOT NULL,
        command TEXT NOT NULL,
        args_json TEXT NOT NULL DEFAULT '[]',
        cwd TEXT NOT NULL,
        isolation_mode TEXT NOT NULL,
        network_disabled INTEGER NOT NULL DEFAULT 1,
        exit_code INTEGER,
        signal TEXT,
        stdout TEXT NOT NULL DEFAULT '',
        stderr TEXT NOT NULL DEFAULT '',
        truncated INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS run_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS vault_blobs (
        secret_ref TEXT PRIMARY KEY,
        backend TEXT NOT NULL,
        ciphertext_b64 TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_workspace ON sessions(workspace_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
      CREATE INDEX IF NOT EXISTS idx_proposals_run ON patch_proposals(run_id);
      CREATE INDEX IF NOT EXISTS idx_checkpoints_status ON checkpoints(status);
      CREATE INDEX IF NOT EXISTS idx_task_runs_workspace ON task_runs(workspace_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_run_events_run ON run_events(run_id, seq ASC);
    `
  },
  {
    version: 2,
    name: '002_retention_and_indexes',
    sql: `
      CREATE INDEX IF NOT EXISTS idx_runs_workspace_started ON runs(workspace_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tool_calls_run ON tool_calls(run_id, created_at ASC);
    `
  },
  {
    version: 3,
    name: '003_workflows_schema',
    sql: `
      CREATE TABLE IF NOT EXISTS background_tasks (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        workspace_name TEXT NOT NULL,
        session_id TEXT,
        run_id TEXT,
        parent_run_id TEXT,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'builder',
        status TEXT NOT NULL,
        provider_profile_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        base_revision TEXT,
        worktree_path TEXT,
        worktree_branch TEXT,
        proposal_id TEXT,
        summary TEXT NOT NULL DEFAULT '',
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS steering_notes (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        anchor TEXT,
        consumed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES background_tasks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        session_id TEXT,
        task_id TEXT,
        run_id TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        content TEXT NOT NULL,
        linked_diff_id TEXT,
        linked_task_run_id TEXT,
        linked_browser_run_id TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS artifact_comments (
        id TEXT PRIMARY KEY,
        artifact_id TEXT NOT NULL,
        artifact_version INTEGER NOT NULL,
        anchor TEXT NOT NULL,
        body TEXT NOT NULL,
        resolved_in_version INTEGER,
        created_at TEXT NOT NULL,
        FOREIGN KEY (artifact_id) REFERENCES artifacts(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS scheduled_jobs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        name TEXT NOT NULL,
        job_kind TEXT NOT NULL,
        prompt_or_command TEXT NOT NULL,
        provider_profile_id TEXT,
        model_id TEXT,
        interval_minutes INTEGER NOT NULL DEFAULT 60,
        missed_run_policy TEXT NOT NULL DEFAULT 'run-once',
        enabled INTEGER NOT NULL DEFAULT 1,
        next_run_at TEXT NOT NULL,
        last_run_at TEXT,
        last_revision TEXT,
        last_outcome TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS job_executions (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        occurrence_key TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        revision TEXT,
        model_id TEXT,
        status TEXT NOT NULL,
        output_summary TEXT NOT NULL DEFAULT '',
        started_at TEXT NOT NULL,
        finished_at TEXT,
        UNIQUE(job_id, occurrence_key),
        FOREIGN KEY (job_id) REFERENCES scheduled_jobs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS workspace_trust (
        workspace_id TEXT PRIMARY KEY,
        trusted INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS hook_states (
        workspace_id TEXT NOT NULL,
        hook_id TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, hook_id),
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        workspace_id TEXT,
        name TEXT NOT NULL,
        command TEXT NOT NULL,
        args_json TEXT NOT NULL DEFAULT '[]',
        env_json TEXT NOT NULL DEFAULT '{}',
        enabled INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS browser_verifications (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        run_id TEXT,
        task_id TEXT,
        revision TEXT,
        url TEXT NOT NULL,
        status TEXT NOT NULL,
        assertions_json TEXT NOT NULL DEFAULT '[]',
        console_errors_json TEXT NOT NULL DEFAULT '[]',
        screenshot_path TEXT,
        downloaded_files_json TEXT NOT NULL DEFAULT '[]',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS session_locks (
        session_id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        acquired_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_bg_tasks_workspace ON background_tasks(workspace_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_artifacts_task ON artifacts(task_id, version DESC);
      CREATE INDEX IF NOT EXISTS idx_browser_ws ON browser_verifications(workspace_id, created_at DESC);
    `
  }
];
