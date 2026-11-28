import crypto from 'node:crypto';
import fsSync from 'node:fs';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import {
  ArtifactComment,
  ArtifactRecord,
  BackgroundTask,
  BrowserAction,
  BrowserVerificationRecord,
  HexwrightError,
  InlineCompletionRequest,
  InlineCompletionResponse,
  JobExecutionRecord,
  PatchProposal,
  RewindPreview,
  ScheduledJob,
  SteeringNote,
  WorkspaceCustomizationSummary
} from '@hexwright/contracts';
import { ProviderRegistry } from '@hexwright/providers';
import {
  BrowserVerificationRunner,
  GitService,
  IsolatedTaskRunner,
  LocalInferenceManager,
  McpStdioClient,
  normalizeRelativePath,
  WorkspaceCustomizationLoader,
  WorkspaceFileSystem,
  WorktreeManager
} from '@hexwright/runtime';
import { HexwrightStorage } from '@hexwright/storage';
import { OpenBufferInput } from './contextAssembler.js';
import { MalvekAgent } from './malvekAgent.js';
import { PatchEngine } from './patchEngine.js';

function parseCommandLine(raw: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

export class WorkflowOrchestrator {
  readonly worktrees = new WorktreeManager();
  readonly mcp = new McpStdioClient();
  readonly customization = new WorkspaceCustomizationLoader();
  readonly browser = new BrowserVerificationRunner();

  private readonly activeTaskControllers = new Map<string, AbortController>();
  private readonly inlineControllers = new Map<string, { version: number; controller: AbortController }>();

  constructor(
    private readonly storage: HexwrightStorage,
    private readonly providers: ProviderRegistry,
    private readonly fs: WorkspaceFileSystem,
    private readonly git: GitService,
    private readonly patchEngine: PatchEngine,
    private readonly taskRunner: IsolatedTaskRunner,
    private readonly localInference: LocalInferenceManager,
    private readonly agent: MalvekAgent
  ) {}

  // --- Customization, Skills, Hooks, Trust, MCP ---
  async getCustomization(workspaceId: string): Promise<WorkspaceCustomizationSummary> {
    const ws = this.storage.getWorkspace(workspaceId);
    if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${workspaceId}`);
    const prefs = this.storage.getPreferences();
    const trusted = this.storage.getWorkspaceTrust(workspaceId);
    const hookStates = this.storage.getHookStates(workspaceId);

    const [instructions, skills, hooks] = await Promise.all([
      this.customization.loadInstructions(ws.rootPath, prefs.defaultInstructions, ws.instructions),
      this.customization.loadSkills(ws.rootPath),
      this.customization.loadHooks(ws.rootPath, hookStates)
    ]);

    return {
      workspaceId,
      trusted,
      instructions,
      skills,
      hooks,
      mcpServers: this.storage.listMcpServers(workspaceId)
    };
  }

  async runLifecycleHooks(workspaceId: string, event: 'pre_tool' | 'post_tool' | 'pre_patch' | 'post_patch' | 'post_task', envPayload: Record<string, string>) {
    const ws = this.storage.getWorkspace(workspaceId);
    if (!ws) return [];
    const custom = await this.getCustomization(workspaceId);
    return this.customization.executeHooks(custom.hooks, event, ws.rootPath, custom.trusted, envPayload);
  }

  async listMcpTools(workspaceId: string, serverId: string) {
    const ws = this.storage.getWorkspace(workspaceId);
    if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${workspaceId}`);
    if (!this.storage.getWorkspaceTrust(workspaceId)) {
      throw new HexwrightError('APPROVAL_DENIED', 'Workspace must be trusted before launching MCP servers.');
    }
    const server = this.storage.getMcpServer(serverId);
    if (!server) throw new HexwrightError('VALIDATION_ERROR', `MCP server not found: ${serverId}`);
    return this.mcp.listTools(server, ws.rootPath);
  }

  async callMcpTool(workspaceId: string, serverId: string, toolName: string, args: Record<string, unknown>) {
    const ws = this.storage.getWorkspace(workspaceId);
    if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${workspaceId}`);
    if (!this.storage.getWorkspaceTrust(workspaceId)) {
      throw new HexwrightError('APPROVAL_DENIED', 'Workspace must be trusted before calling MCP tools.');
    }
    const server = this.storage.getMcpServer(serverId);
    if (!server) throw new HexwrightError('VALIDATION_ERROR', `MCP server not found: ${serverId}`);
    return this.mcp.callTool(server, ws.rootPath, toolName, args);
  }

  // --- Parallel Worktree Tasks, Specialist Subagents & Mid-Run Steering ---
  async startBackgroundTask(params: {
    workspaceId: string;
    title: string;
    prompt: string;
    role: BackgroundTask['role'];
    providerProfileId: string;
    modelId: string;
    sessionId?: string;
    parentRunId?: string;
    runInBackground?: boolean;
  }): Promise<BackgroundTask> {
    const ws = this.storage.getWorkspace(params.workspaceId);
    if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${params.workspaceId}`);

    const now = new Date().toISOString();
    const taskId = `bgt_${crypto.randomUUID()}`;
    const task: BackgroundTask = {
      id: taskId,
      workspaceId: ws.id,
      workspaceName: ws.name,
      sessionId: params.sessionId ?? null,
      runId: null,
      parentRunId: params.parentRunId ?? null,
      title: params.title,
      prompt: params.prompt,
      role: params.role,
      status: 'running',
      providerProfileId: params.providerProfileId,
      modelId: params.modelId,
      baseRevision: null,
      worktreePath: null,
      worktreeBranch: null,
      proposalId: null,
      summary: '',
      errorMessage: null,
      steeringNotes: [],
      createdAt: now,
      updatedAt: now,
      finishedAt: null
    };
    this.storage.saveBackgroundTask(task);

    const execute = async (): Promise<BackgroundTask> => {
      const controller = new AbortController();
      this.activeTaskControllers.set(taskId, controller);
      let worktreeRoot: string | null = null;
      let worktreeBranch: string | null = null;

      try {
        // Read-only specialist reviewer never creates a writing worktree
        if (params.role === 'builder') {
          const wt = await this.worktrees.createIsolatedWorktree(ws.rootPath, taskId);
          task.baseRevision = wt.baseRevision;
          task.worktreePath = wt.isWorktree ? wt.rootPath : null;
          task.worktreeBranch = wt.branchName;
          worktreeRoot = wt.isWorktree ? wt.rootPath : null;
          worktreeBranch = wt.branchName;
          task.updatedAt = new Date().toISOString();
          this.storage.saveBackgroundTask(task);
        } else {
          const status = await this.git.getStatus(ws.rootPath);
          task.baseRevision = status.headCommit;
          this.storage.saveBackgroundTask(task);
        }

        const custom = await this.getCustomization(ws.id);
        const skillContext =
          custom.skills.length > 0
            ? `\n\nLoaded Workspace Skills:\n${custom.skills.map((s) => `- ${s.name} (${s.originPath}): ${s.description}\n${s.body}`).join('\n')}`
            : '';

        const mode = params.role === 'reviewer' ? 'ask' : 'build';
        const effectiveRoot = worktreeRoot ?? ws.rootPath;

        // If running inside an isolated worktree, execute the run against the worktree workspace temporarily
        const targetWorkspace = worktreeRoot
          ? this.storage.openOrCreateWorkspace(effectiveRoot)
          : ws;
        if (worktreeRoot) {
          this.storage.updateWorkspaceSettings(targetWorkspace.id, {
            providerProfileId: params.providerProfileId,
            modelId: params.modelId,
            approvalMode: 'workspace-automation',
            autoApproveEdits: true,
            allowedTasks: ws.allowedTasks,
            instructions: ws.instructions
          });
        }

        const runOnePass = async (passPrompt: string, sessId?: string) => {
          if (params.role === 'builder' && !worktreeRoot) {
            return this.worktrees.withSerializedWorkspaceWrite(ws.rootPath, () =>
              this.agent.run({
                workspaceId: targetWorkspace.id,
                sessionId: sessId,
                mode,
                prompt: `${passPrompt}${skillContext}`,
                providerProfileId: params.providerProfileId,
                modelId: params.modelId,
                referencedFiles: [],
                pinnedFiles: [],
                excludedFiles: [],
                openBuffers: [],
                confirmedHostedSwitch: true
              })
            );
          }
          return this.agent.run({
            workspaceId: targetWorkspace.id,
            sessionId: sessId,
            mode,
            prompt: `${passPrompt}${skillContext}`,
            providerProfileId: params.providerProfileId,
            modelId: params.modelId,
            referencedFiles: [],
            pinnedFiles: [],
            excludedFiles: [],
            openBuffers: [],
            confirmedHostedSwitch: true
          });
        };

        let result = await runOnePass(params.prompt, params.sessionId);
        task.sessionId = result.sessionId;
        task.runId = result.run.id;
        task.summary = result.run.assistantOutput.slice(0, 1200);
        if (result.proposals[0]) task.proposalId = result.proposals[0].id;

        // Record initial versioned Plan/Review artifact
        const initialArt = this.storage.createArtifact({
          workspaceId: ws.id,
          sessionId: result.sessionId,
          taskId: task.id,
          runId: result.run.id,
          kind: params.role === 'reviewer' ? 'walkthrough' : 'plan',
          title: task.title,
          content: result.run.assistantOutput || `Task ${task.title} executed.`,
          linkedDiffId: result.proposals[0]?.id ?? null,
          linkedTaskRunId: result.tasks[0]?.id ?? null,
          linkedBrowserRunId: null
        });

        // Process any mid-run steering notes or queued follow-ups that arrived while running
        const pendingNotes = this.storage.listSteeringNotes(taskId, true);
        if (pendingNotes.length > 0 && !controller.signal.aborted) {
          const steerBlock = pendingNotes.map((n) => `[${n.kind}${n.anchor ? ` @${n.anchor}` : ''}] ${n.content}`).join('\n');
          this.storage.markSteeringNotesConsumed(pendingNotes.map((n) => n.id));
          result = await runOnePass(
            `Apply the following developer steering / review feedback to your work:\n${steerBlock}`,
            result.sessionId
          );
          task.runId = result.run.id;
          task.summary = result.run.assistantOutput.slice(0, 1200);
          if (result.proposals[0]) task.proposalId = result.proposals[0].id;

          const revisedArt = this.storage.createArtifact({
            workspaceId: ws.id,
            sessionId: result.sessionId,
            taskId: task.id,
            runId: result.run.id,
            kind: initialArt.kind,
            title: task.title,
            content: `${result.run.assistantOutput}\n\n### Resolved Steering Notes\n${steerBlock}`,
            linkedDiffId: result.proposals[0]?.id ?? initialArt.linkedDiffId,
            linkedTaskRunId: result.tasks[0]?.id ?? initialArt.linkedTaskRunId,
            linkedBrowserRunId: null
          });
          this.storage.resolveArtifactComments(initialArt.id, revisedArt.version);
        }

        // If worktree was used, produce a reviewable proposal bound to baseRevision so applying
        // against the main workspace performs a true 3-way merge preserving uncommitted user edits!
        if (worktreeRoot && task.baseRevision) {
          const wtChanges = await this.worktrees.collectWorktreeChanges(worktreeRoot, task.baseRevision);
          if (wtChanges.length > 0) {
            const mainProposal = await this.patchEngine.createProposal({
              runId: result.run.id,
              workspaceId: ws.id,
              workspaceRoot: ws.rootPath,
              summary: `Worktree result: ${task.title}`,
              source: 'tool_call',
              edits: wtChanges.map((c) => ({
                relativePath: c.relativePath,
                kind: c.kind,
                baseContentOverride: c.baseContent,
                content: c.content
              })),
              openBuffers: []
            });
            task.proposalId = mainProposal.id;
          }
        }

        task.status = result.run.status === 'cancelled' ? 'cancelled' : result.run.status === 'failed' ? 'failed' : 'completed';
        task.errorMessage = result.run.error?.message ?? null;
        task.updatedAt = new Date().toISOString();
        task.finishedAt = task.updatedAt;
        this.storage.saveBackgroundTask(task);
        return this.storage.getBackgroundTask(taskId)!;
      } catch (err) {
        task.status = controller.signal.aborted ? 'cancelled' : 'failed';
        task.errorMessage = err instanceof Error ? err.message : String(err);
        task.updatedAt = new Date().toISOString();
        task.finishedAt = task.updatedAt;
        this.storage.saveBackgroundTask(task);
        if (worktreeRoot && task.status === 'cancelled') {
          await this.worktrees.removeWorktree(ws.rootPath, worktreeRoot, worktreeBranch).catch(() => {});
        }
        return this.storage.getBackgroundTask(taskId)!;
      } finally {
        this.activeTaskControllers.delete(taskId);
      }
    };

    if (params.runInBackground) {
      void execute();
      return task;
    }
    return execute();
  }

  steerBackgroundTask(
    taskId: string,
    content: string,
    kind: SteeringNote['kind'] = 'steering',
    anchor?: string | null
  ): SteeringNote {
    const task = this.storage.getBackgroundTask(taskId);
    if (!task) throw new HexwrightError('VALIDATION_ERROR', `Background task not found: ${taskId}`);
    return this.storage.addSteeringNote({ taskId, kind, content, anchor: anchor ?? null });
  }

  async applyBackgroundTask(taskId: string, openBuffers: OpenBufferInput[] = []): Promise<{
    task: BackgroundTask;
    proposal: PatchProposal | null;
    conflicts: PatchProposal['files'];
  }> {
    const task = this.storage.getBackgroundTask(taskId);
    if (!task) throw new HexwrightError('VALIDATION_ERROR', `Background task not found: ${taskId}`);
    const ws = this.storage.getWorkspace(task.workspaceId);
    if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${task.workspaceId}`);

    if (!task.proposalId) {
      task.status = 'applied';
      task.updatedAt = new Date().toISOString();
      this.storage.saveBackgroundTask(task);
      return { task, proposal: null, conflicts: [] };
    }

    const applied = await this.patchEngine.applyProposal({
      proposalId: task.proposalId,
      workspaceRoot: ws.rootPath,
      openBuffers
    });

    if (applied.conflicts.length > 0) {
      return { task, proposal: applied.proposal, conflicts: applied.conflicts };
    }

    await this.worktrees.removeWorktree(ws.rootPath, task.worktreePath, task.worktreeBranch);
    task.status = 'applied';
    task.worktreePath = null;
    task.updatedAt = new Date().toISOString();
    this.storage.saveBackgroundTask(task);
    await this.runLifecycleHooks(ws.id, 'post_patch', { HEXWRIGHT_PROPOSAL_ID: applied.proposal.id });
    return { task: this.storage.getBackgroundTask(taskId)!, proposal: applied.proposal, conflicts: [] };
  }

  async discardBackgroundTask(taskId: string): Promise<BackgroundTask> {
    const task = this.storage.getBackgroundTask(taskId);
    if (!task) throw new HexwrightError('VALIDATION_ERROR', `Background task not found: ${taskId}`);
    const ws = this.storage.getWorkspace(task.workspaceId);
    if (ws) {
      await this.worktrees.removeWorktree(ws.rootPath, task.worktreePath, task.worktreeBranch);
    }
    if (task.proposalId) {
      try {
        this.patchEngine.rejectProposal(task.proposalId);
      } catch {
        // ignore if already rejected
      }
    }
    task.status = 'discarded';
    task.worktreePath = null;
    task.updatedAt = new Date().toISOString();
    this.storage.saveBackgroundTask(task);
    return this.storage.getBackgroundTask(taskId)!;
  }

  stopBackgroundTask(taskId: string): boolean {
    const task = this.storage.getBackgroundTask(taskId);
    const ctrl = this.activeTaskControllers.get(taskId);
    if (ctrl) {
      ctrl.abort();
      this.activeTaskControllers.delete(taskId);
    }
    if (task?.runId) {
      this.agent.stopRun(task.runId);
    }
    if (task && (task.status === 'running' || task.status === 'queued' || task.status === 'waiting')) {
      task.status = 'cancelled';
      task.updatedAt = new Date().toISOString();
      task.finishedAt = task.updatedAt;
      this.storage.saveBackgroundTask(task);
      return true;
    }
    return Boolean(ctrl);
  }

  // --- Commentable Versioned Artifacts ---
  async commentOnArtifact(params: {
    artifactId: string;
    anchor: string;
    body: string;
    steerAssociatedTask?: boolean;
  }): Promise<{ comment: ArtifactComment; revisedArtifact?: ArtifactRecord }> {
    const art = this.storage.getArtifact(params.artifactId);
    if (!art) throw new HexwrightError('VALIDATION_ERROR', `Artifact not found: ${params.artifactId}`);
    const comment = this.storage.addArtifactComment(params.artifactId, params.anchor, params.body);

    if (params.steerAssociatedTask && art.taskId) {
      this.steerBackgroundTask(art.taskId, params.body, 'review_comment', params.anchor);
    }

    // Produce next artifact revision recording anchored feedback when revising a plan/task_list directly
    if (art.kind === 'plan' || art.kind === 'task_list') {
      const nextContent = `${art.content}\n\n---\n### Revision v${art.version + 1} (Resolved comment on \`${params.anchor}\`)\n- Developer feedback: ${params.body}\n- Status: Incorporated into updated plan.`;
      const revised = this.storage.createArtifact({
        workspaceId: art.workspaceId,
        sessionId: art.sessionId,
        taskId: art.taskId,
        runId: art.runId,
        kind: art.kind,
        title: art.title,
        content: nextContent,
        linkedDiffId: art.linkedDiffId,
        linkedTaskRunId: art.linkedTaskRunId,
        linkedBrowserRunId: art.linkedBrowserRunId
      });
      this.storage.resolveArtifactComments(art.id, revised.version);
      return { comment: { ...comment, resolvedInVersion: revised.version }, revisedArtifact: revised };
    }

    return { comment };
  }

  // --- Durable Repeatable Jobs Scheduler (Deduplicated Across Multiple Instances) ---
  async tickScheduledJobs(nowIso?: string): Promise<JobExecutionRecord[]> {
    const now = nowIso ? new Date(nowIso) : new Date();
    const jobs = this.storage.listScheduledJobs().filter((j) => j.enabled);
    const executions: JobExecutionRecord[] = [];

    for (const job of jobs) {
      const dueDate = new Date(job.nextRunAt);
      if (Number.isNaN(dueDate.getTime()) || dueDate.getTime() > now.getTime()) continue;

      const intervalMs = job.intervalMinutes * 60_000;
      const ws = this.storage.getWorkspace(job.workspaceId);
      if (!ws) continue;

      // Compute next future schedule time
      const missedIntervals = Math.max(1, Math.floor((now.getTime() - dueDate.getTime()) / intervalMs) + 1);
      const nextFuture = new Date(dueDate.getTime() + missedIntervals * intervalMs).toISOString();

      if (job.missedRunPolicy === 'skip' && now.getTime() - dueDate.getTime() > intervalMs) {
        const occKey = `skip:${dueDate.toISOString()}`;
        const claim = this.storage.tryClaimJobOccurrence({
          jobId: job.id,
          occurrenceKey: occKey,
          workspaceId: job.workspaceId,
          revision: null,
          modelId: job.modelId
        });
        if (claim) {
          this.storage.finishJobExecution(claim.id, 'skipped', `Skipped ${missedIntervals} missed run(s) per missed-run policy.`);
          this.storage.updateScheduledJobAfterRun(job.id, {
            nextRunAt: nextFuture,
            lastRunAt: now.toISOString(),
            lastRevision: null,
            lastOutcome: 'skipped'
          });
          executions.push({ ...claim, status: 'skipped', outputSummary: 'Skipped missed occurrence' });
        }
        continue;
      }

      const occurrenceSlots: string[] =
        job.missedRunPolicy === 'catch-up'
          ? Array.from({ length: Math.min(5, missedIntervals) }, (_, i) =>
              new Date(dueDate.getTime() + i * intervalMs).toISOString()
            )
          : [dueDate.toISOString()];

      for (const occKey of occurrenceSlots) {
        const gitState = await this.git.getStatus(ws.rootPath).catch(() => null);
        const revision = gitState?.headCommit ?? null;

        // Atomic SQLite UNIQUE(job_id, occurrence_key) deduplication!
        const claim = this.storage.tryClaimJobOccurrence({
          jobId: job.id,
          occurrenceKey: occKey,
          workspaceId: job.workspaceId,
          revision,
          modelId: job.modelId
        });
        if (!claim) continue; // Already claimed/executed by another instance!

        try {
          let outcomeSummary = '';
          let status: JobExecutionRecord['status'] = 'completed';

          if (job.jobKind === 'test' || job.jobKind === 'build') {
            const parts = parseCommandLine(job.promptOrCommand.trim());
            const [cmd, ...args] = parts;
            if (!cmd) throw new Error('Empty job command');
            const taskRes = await this.taskRunner.execute({
              workspaceId: ws.id,
              workspaceRoot: ws.rootPath,
              runId: null,
              taskName: `Scheduled: ${job.name}`,
              command: cmd,
              args
            });
            this.storage.saveTaskRun(taskRes);
            status = taskRes.exitCode === 0 ? 'completed' : 'failed';
            outcomeSummary = `Exit ${taskRes.exitCode ?? 'null'}: ${(taskRes.stdout || taskRes.stderr).slice(0, 400)}`;
          } else if (job.providerProfileId && job.modelId) {
            const bg = await this.startBackgroundTask({
              workspaceId: ws.id,
              title: `Scheduled Review: ${job.name}`,
              prompt: job.promptOrCommand,
              role: 'reviewer',
              providerProfileId: job.providerProfileId,
              modelId: job.modelId
            });
            status = bg.status === 'failed' ? 'failed' : 'completed';
            outcomeSummary = bg.summary.slice(0, 400) || `Completed (${bg.status})`;
          } else {
            outcomeSummary = `Recorded scheduled review check for ${ws.name}`;
          }

          this.storage.finishJobExecution(claim.id, status, outcomeSummary);
          this.storage.updateScheduledJobAfterRun(job.id, {
            nextRunAt: nextFuture,
            lastRunAt: now.toISOString(),
            lastRevision: revision,
            lastOutcome: outcomeSummary
          });

          // Deliver job outcome into the Task Inbox if not already created
          if (job.jobKind !== 'review' || !job.providerProfileId) {
            this.storage.saveBackgroundTask({
              id: `bgt_job_${claim.id}`,
              workspaceId: ws.id,
              workspaceName: ws.name,
              sessionId: null,
              runId: null,
              parentRunId: null,
              title: `[Scheduled] ${job.name}`,
              prompt: job.promptOrCommand,
              role: 'specialist',
              status: status === 'failed' ? 'failed' : 'completed',
              providerProfileId: job.providerProfileId ?? 'local',
              modelId: job.modelId ?? 'runner',
              baseRevision: revision,
              worktreePath: null,
              worktreeBranch: null,
              proposalId: null,
              summary: outcomeSummary,
              errorMessage: status === 'failed' ? outcomeSummary : null,
              steeringNotes: [],
              createdAt: claim.startedAt,
              updatedAt: now.toISOString(),
              finishedAt: now.toISOString()
            });
          }

          executions.push({ ...claim, status, outputSummary: outcomeSummary, finishedAt: now.toISOString() });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.storage.finishJobExecution(claim.id, 'failed', msg);
          this.storage.updateScheduledJobAfterRun(job.id, {
            nextRunAt: nextFuture,
            lastRunAt: now.toISOString(),
            lastRevision: revision,
            lastOutcome: `Error: ${msg}`
          });
          executions.push({ ...claim, status: 'failed', outputSummary: msg, finishedAt: now.toISOString() });
        }
      }
    }

    return executions;
  }

  // --- Buffer-Version-Bound Inline Tab Completion (Cancels Stale Requests) ---
  async inlineComplete(request: InlineCompletionRequest): Promise<InlineCompletionResponse> {
    const ws = this.storage.getWorkspace(request.workspaceId);
    if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${request.workspaceId}`);
    const prefs = this.storage.getPreferences();

    const profileId =
      request.providerProfileId ||
      prefs.inlineProviderProfileId ||
      ws.providerProfileId ||
      prefs.defaultProviderProfileId;
    if (!profileId) {
      return { suggestion: '', bufferVersion: request.bufferVersion, providerName: 'None', modelId: '', isLocal: true, stale: false };
    }
    const profile = this.storage.getProviderProfile(profileId);
    if (!profile) {
      return { suggestion: '', bufferVersion: request.bufferVersion, providerName: 'None', modelId: '', isLocal: true, stale: false };
    }
    const modelId = request.modelId || prefs.inlineModelId || profile.modelId;

    const key = `${request.workspaceId}:${normalizeRelativePath(request.relativePath)}`;
    const prev = this.inlineControllers.get(key);
    if (prev && request.bufferVersion < prev.version) {
      return {
        suggestion: '',
        bufferVersion: request.bufferVersion,
        providerName: profile.displayName,
        modelId,
        isLocal: profile.isLocal,
        stale: true
      };
    }
    prev?.controller.abort();

    const controller = new AbortController();
    this.inlineControllers.set(key, { version: request.bufferVersion, controller });

    const lines = request.content.split(/\r?\n/);
    const prefix = lines.slice(Math.max(0, request.line - 25), request.line).join('\n');
    const suffix = lines.slice(request.line, request.line + 12).join('\n');

    const adapter = this.providers.get(profile.protocol);
    const secrets = this.storage.resolveProviderSecrets(profile);
    const endpointOverride =
      profile.protocol === 'local-gguf'
        ? this.localInference.getActiveEndpointForProfile(profile.id) ?? undefined
        : undefined;

    let suggestion = '';
    try {
      for await (const ev of adapter.chat(
        {
          messages: [
            {
              role: 'system',
              content:
                'You are an inline code completion engine. Return ONLY the raw completion text to insert at <CURSOR> with no markdown fences or explanation.'
            },
            {
              role: 'user',
              content: `File: ${request.relativePath}\n${prefix}<CURSOR>\n${suffix}`
            }
          ],
          maxTokens: 64,
          temperature: 0
        },
        {
          profile,
          modelId,
          apiKey: secrets.apiKey,
          headers: secrets.headers,
          endpointOverride,
          offlineMode: prefs.offlineMode,
          signal: controller.signal
        }
      )) {
        if (ev.type === 'text_delta') suggestion += ev.delta;
      }
    } catch {
      return {
        suggestion: '',
        bufferVersion: request.bufferVersion,
        providerName: profile.displayName,
        modelId,
        isLocal: profile.isLocal,
        stale: true
      };
    }

    const latest = this.inlineControllers.get(key);
    const isStale = Boolean(controller.signal.aborted || (latest && latest.version > request.bufferVersion));
    return {
      suggestion: isStale ? '' : suggestion.replace(/^```[a-z]*\r?\n?|```$/g, ''),
      bufferVersion: request.bufferVersion,
      providerName: profile.displayName,
      modelId,
      isLocal: profile.isLocal,
      stale: isStale
    };
  }

  // --- Checkpoint Rewind Preview (Restore Diff + External Side Effects) ---
  async previewRewind(proposalId: string, openBuffers: OpenBufferInput[] = []): Promise<RewindPreview> {
    const proposal = this.storage.getPatchProposal(proposalId);
    if (!proposal) throw new HexwrightError('VALIDATION_ERROR', `Patch proposal not found: ${proposalId}`);
    const ws = this.storage.getWorkspace(proposal.workspaceId);
    if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${proposal.workspaceId}`);

    const bufferMap = new Map(openBuffers.map((b) => [normalizeRelativePath(b.relativePath), b]));
    const checkpoint = this.storage.getCheckpointByProposal(proposalId);
    const files: RewindPreview['files'] = [];

    for (const f of proposal.files) {
      const openBuf = bufferMap.get(f.relativePath);
      const abs = path.join(ws.rootPath, f.relativePath);
      const current = openBuf
        ? openBuf.content
        : fsSync.existsSync(abs)
          ? (await this.fs.readFile(ws.rootPath, f.relativePath)).content
          : '';
      const chkEntry = checkpoint?.entries.find((e) => e.relativePath === f.relativePath);
      const original = chkEntry?.originalContent ?? f.originalContent;
      const hasLaterHumanEdit = current !== f.proposedContent;
      const restoreDiff = createTwoFilesPatch(`current/${f.relativePath}`, `restored/${f.relativePath}`, current, original, '', '', { context: 3 });

      files.push({
        relativePath: f.relativePath,
        restoreDiff,
        hasLaterHumanEdit,
        hasConflict: hasLaterHumanEdit && !current.includes(f.proposedContent) && current !== original
      });
    }

    // Identify terminal / task / browser side effects that ran after the checkpoint was applied
    const externalEffects: string[] = [];
    const appliedAt = proposal.appliedAt || proposal.createdAt;
    for (const tr of this.storage.listTaskRuns(ws.id, 30)) {
      if (tr.startedAt >= appliedAt) {
        externalEffects.push(`Task "${tr.taskName}" (${tr.command} ${tr.args.join(' ')}) exited ${tr.exitCode ?? 'null'} at ${tr.startedAt}`);
      }
    }
    for (const bv of this.storage.listBrowserVerifications(ws.id)) {
      if (bv.createdAt >= appliedAt) {
        externalEffects.push(`Browser verification on ${bv.url} (${bv.status}) captured at ${bv.createdAt}`);
      }
    }

    return {
      proposalId,
      files,
      externalEffectsOutsideCheckpoint: externalEffects
    };
  }

  // --- Browser Verification ---
  async verifyBrowser(params: {
    workspaceId: string;
    url: string;
    actions: BrowserAction[];
    runId?: string | null;
    taskId?: string | null;
    screenshotName?: string;
    signal?: AbortSignal;
  }): Promise<BrowserVerificationRecord> {
    const ws = this.storage.getWorkspace(params.workspaceId);
    if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${params.workspaceId}`);
    const gitState = await this.git.getStatus(ws.rootPath).catch(() => null);
    const evidenceDir = path.join(path.dirname(this.storage.dbPath === ':memory:' ? ws.rootPath : this.storage.dbPath), 'browser-evidence', ws.id);

    const rec = await this.browser.runVerification({
      workspaceId: ws.id,
      evidenceDir,
      url: params.url,
      actions: params.actions,
      runId: params.runId ?? null,
      taskId: params.taskId ?? null,
      revision: gitState?.headCommit ?? null,
      screenshotName: params.screenshotName,
      signal: params.signal
    });
    this.storage.saveBrowserVerification(rec);
    return rec;
  }

  async shutdown(): Promise<void> {
    for (const ctrl of this.activeTaskControllers.values()) ctrl.abort();
    for (const entry of this.inlineControllers.values()) entry.controller.abort();
    await this.browser.stopAll();
  }
}
