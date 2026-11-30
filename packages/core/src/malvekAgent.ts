import crypto from 'node:crypto';
import {
  ChatMessage,
  HexwrightError,
  PatchProposal,
  ProviderProfile,
  RunRecord,
  StartRunRequest,
  TaskExecutionResult,
  TokenUsage,
  ToolCallLog,
  ToolCallRequest,
  ToolDefinition,
  WorkbenchEvent,
  WorkspaceSettings
} from '@hexwright/contracts';
import { extractTextEmbeddedToolCalls, parseTextOnlyPatchProposals, ProviderRegistry } from '@hexwright/providers';
import { findMatchingWorkspacePath, IsolatedTaskRunner, LocalInferenceManager, normalizeRelativePath, WorkspaceFileSystem } from '@hexwright/runtime';
import { HexwrightStorage } from '@hexwright/storage';
import { ContextAssembler } from './contextAssembler.js';
import { PatchEngine, ProposedEditInput } from './patchEngine.js';

// Long-running coding tasks routinely need several inspect/edit/verify cycles. Keep a
// finite ceiling for broken models, but do not cut healthy local agents off mid-task.
const MAX_AGENT_TURNS = 48;

const MALVEK_TOOLS: ToolDefinition[] = [
  {
    name: 'read_file',
    description: 'Read a file inside the current workspace (uses unsaved editor buffer if open). Optionally specify 1-based start_line and end_line.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative path' },
        start_line: { type: 'integer', description: 'Optional 1-based start line' },
        end_line: { type: 'integer', description: 'Optional 1-based end line (inclusive)' }
      },
      required: ['path']
    }
  },
  {
    name: 'list_files',
    description: 'List workspace files respecting ignore rules.',
    parameters: {
      type: 'object',
      properties: { directory: { type: 'string', description: 'Optional relative subdirectory' } }
    }
  },
  {
    name: 'search_files',
    description: 'Search literal text or regex across workspace files.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search text or regular expression' },
        regex: { type: 'boolean', description: 'Interpret query as a regular expression' }
      },
      required: ['query']
    }
  },
  {
    name: 'edit_file',
    description: 'Perform a surgical search-and-replace edit in an existing workspace file without rewriting the whole file. Preferred for targeted edits.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path' },
        old_string: { type: 'string', description: 'Exact existing code snippet to replace (include 2-3 surrounding lines for uniqueness)' },
        new_string: { type: 'string', description: 'Replacement code snippet' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence of old_string in the file' },
        summary: { type: 'string', description: 'Short explanation of this edit' }
      },
      required: ['path', 'old_string', 'new_string']
    }
  },
  {
    name: 'write_file',
    description: 'Create a new file (auto-creating parent directories) or replace an entire small file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path' },
        content: { type: 'string', description: 'Complete raw file contents (no line numbers)' },
        summary: { type: 'string', description: 'Short explanation of the created or updated file' }
      },
      required: ['path', 'content']
    }
  },
  {
    name: 'delete_file',
    description: 'Delete a file inside the workspace (checkpointed and undoable).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path to delete' },
        summary: { type: 'string', description: 'Short reason for deleting this file' }
      },
      required: ['path']
    }
  },
  {
    name: 'propose_patch',
    description: 'Atomically propose a multi-file edit across several workspace files in one transaction.',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'Brief explanation of the proposed change' },
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              kind: { type: 'string', enum: ['modify', 'create', 'delete'] },
              content: { type: 'string' }
            },
            required: ['path', 'content']
          }
        }
      },
      required: ['summary', 'edits']
    }
  },
  {
    name: 'run_task',
    description: 'Run a configured task, or execute a command directly in the workspace when Workspace Automation is enabled. Use this to build, test, lint, format, inspect git, and verify edits.',
    parameters: {
      type: 'object',
      properties: {
        task_name: { type: 'string', description: 'Name of a configured workspace task' },
        command: { type: 'string', description: 'Executable name, or a complete shell command when args is omitted (for example npm test, git status, or pnpm lint)' },
        args: { type: 'array', items: { type: 'string' }, description: 'Optional argument array for direct executable invocation' },
        cwd: { type: 'string', description: 'Optional workspace-relative working directory' },
        allow_network: { type: 'boolean', description: 'Allow network access for this command (Workspace Automation only)' },
        timeout_ms: { type: 'integer', description: 'Optional timeout in milliseconds (1000-1800000)' }
      }
    }
  }
];

function extractCitations(text: string): Array<{ relativePath: string; startLine: number; endLine: number }> {
  const citations: Array<{ relativePath: string; startLine: number; endLine: number }> = [];
  const seen = new Set<string>();
  const regex = /([A-Za-z0-9_./-]+\.[A-Za-z0-9]+):(\d+)(?:-(\d+))?/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const rel = normalizeRelativePath(match[1] ?? '');
    const startLine = Number(match[2] ?? 1);
    const endLine = Number(match[3] ?? startLine);
    const key = `${rel}:${startLine}-${endLine}`;
    if (!seen.has(key) && startLine > 0) {
      seen.add(key);
      citations.push({ relativePath: rel, startLine, endLine: Math.max(startLine, endLine) });
    }
  }
  return citations;
}

function buildSystemPrompt(mode: StartRunRequest['mode'], agentName: string, supportsTools: boolean): string {
  const base = `You are ${agentName}, the integrated coding agent inside the Hexwright IDE. Be accurate, concise, and grounded strictly in the workspace files provided.`;
  if (mode === 'ask') {
    return `${base}
Mode: ASK (read-only).
- Answer the user's question directly and cite exact workspace file paths and line ranges using the format \`path/to/file.ts:12-24\`.
- Never claim to have modified files or executed tests.`;
  }
  if (mode === 'plan') {
    return `${base}
Mode: PLAN (read-only planning).
- Produce a clear, ordered implementation plan with:
  1. Affected files (exact workspace paths)
  2. Intended changes per file
  3. Concrete verification / test steps
- Do not modify files in Plan mode.`;
  }

  if (!supportsTools) {
    return `${base}
Mode: BUILD (text-emulated tools — native tool calling is unavailable for this model).
- You can still inspect and operate on the workspace. Emit exactly one tool request as JSON inside a <tool_call> block, then stop and wait for its result. Example: <tool_call>{"name":"read_file","arguments":{"path":"src/app.ts"}}</tool_call>.
- Available tools are read_file, list_files, search_files, edit_file, write_file, delete_file, propose_patch, and run_task. Use the same argument names described by their natural meanings.
- Prefer text-emulated tools for multi-step work so you can inspect, edit, run checks, diagnose failures, and iterate.
- When the requested work is simple enough to answer with a patch immediately, output one or more fenced blocks in this exact format:
\`\`\`hexwright-file path="relative/path/to/file.ts"
<complete updated raw source code WITHOUT line numbers>
\`\`\`
- IMPORTANT: Context excerpts include line numbers like "1: " for reference only. NEVER include line number prefixes inside the \`hexwright-file\` block! Write clean valid source code only.
- Alternatively, you may output a standard \`\`\`diff block with --- a/path and +++ b/path headers.
- Never claim a test passed unless the user or runner actually ran it and reported exit code 0.`;
  }

  return `${base}
Mode: BUILD (autonomous file-editing mode).
- CRITICAL RULE: NEVER reply with a prose checklist of changes you "should" make or partial placeholder snippets like "# Rest of the code...". You MUST actually call tools to inspect real workspace files and write real edits to disk.
- If the target source files are not in your context yet, call \`list_files\` or \`read_file\` FIRST to inspect the real codebase — never guess file paths or invent code without reading the files.
- To modify an existing file, call \`edit_file\` (surgical search-and-replace) so unrelated lines stay untouched. \`old_string\` must match exact existing code in the file (read it with \`read_file\` first), and \`new_string\` must contain your modified replacement (they must never be identical).
- To create a new file or rewrite a small file, call \`write_file\`. To delete a file, call \`delete_file\`. To edit multiple files in one atomic transaction, call \`propose_patch\`.
- Always preserve unrelated user edits and never include line-number prefixes in file contents.
- Verify changes using \`run_task\` when tests/linters exist. Do NOT run \`git init\`, \`git add\`, or \`git commit\` unless explicitly asked by the user. Always report the actual captured command output and exit code; never claim a test passed without executing it.`;
}

export class MalvekAgent {
  private readonly activeControllers = new Map<string, AbortController>();

  constructor(
    private readonly storage: HexwrightStorage,
    private readonly providers: ProviderRegistry,
    private readonly fs: WorkspaceFileSystem,
    private readonly contextAssembler: ContextAssembler,
    private readonly patchEngine: PatchEngine,
    private readonly taskRunner: IsolatedTaskRunner,
    private readonly localInference: LocalInferenceManager,
    private readonly emitEvent: (event: WorkbenchEvent) => void
  ) {}

  stopRun(runId: string): boolean {
    const controller = this.activeControllers.get(runId);
    const killedTasks = this.taskRunner.stopTasksForRun(runId);
    if (controller) {
      controller.abort();
      this.activeControllers.delete(runId);
      return true;
    }
    return killedTasks > 0;
  }

  async run(request: StartRunRequest): Promise<{
    run: RunRecord;
    sessionId: string;
    proposals: PatchProposal[];
    tasks: TaskExecutionResult[];
  }> {
    const workspace = this.storage.getWorkspace(request.workspaceId);
    if (!workspace) {
      throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${request.workspaceId}`);
    }
    const profile = this.storage.getProviderProfile(request.providerProfileId);
    if (!profile) {
      throw new HexwrightError('VALIDATION_ERROR', `Provider profile not found: ${request.providerProfileId}`);
    }

    const prefs = this.storage.getPreferences();
    if (prefs.offlineMode && !profile.isLocal) {
      throw new HexwrightError(
        'OFFLINE_BLOCKED',
        `Offline mode is enabled. Switch to a local server or local GGUF model, or disable Offline mode.`
      );
    }

    let session = request.sessionId ? this.storage.getSession(request.sessionId) : null;
    if (!session) {
      session = this.storage.createSession({
        workspaceId: workspace.id,
        title: request.prompt.slice(0, 64),
        providerProfileId: profile.id,
        modelId: request.modelId,
        localOnly: workspace.localOnly || profile.isLocal
      });
    }

    if ((session.localOnly || workspace.localOnly) && !profile.isLocal && !request.confirmedHostedSwitch) {
      throw new HexwrightError(
        'OFFLINE_BLOCKED',
        `This session is marked local-only. Confirm switching to hosted provider "${profile.displayName}" after reviewing outgoing files and conversation turns.`
      );
    }

    if (session.providerProfileId !== profile.id || session.modelId !== request.modelId) {
      this.storage.updateSessionProvider(
        session.id,
        profile.id,
        request.modelId,
        profile.isLocal ? session.localOnly : false
      );
    }

    // Resolve endpoint (starting managed llama.cpp runtime automatically if local-gguf)
    let endpointOverride: string | undefined;
    if (profile.protocol === 'local-gguf') {
      const existingEndpoint = this.localInference.getActiveEndpointForProfile(profile.id);
      if (existingEndpoint) {
        endpointOverride = existingEndpoint;
      } else if (profile.localGguf) {
        const started = await this.localInference.start(profile.id, profile.localGguf);
        endpointOverride = started.endpointUrl ?? undefined;
      } else {
        throw new HexwrightError('LOCAL_RUNTIME_UNAVAILABLE', 'Local GGUF profile has no runtime or model configured.');
      }
    }

    const existingMessages = this.storage.listMessages(session.id);
    const assembled = await this.contextAssembler.assemble({
      workspace,
      profile,
      modelId: request.modelId,
      endpointUrl: endpointOverride || profile.baseUrl,
      prompt: request.prompt,
      selection: request.selection,
      referencedFiles: request.referencedFiles,
      pinnedFiles: request.pinnedFiles,
      excludedFiles: request.excludedFiles,
      openBuffers: request.openBuffers,
      previousTurnsCount: existingMessages.length,
      sessionWasLocalOnly: session.localOnly
    });

    if (assembled.preview.pinnedOverflowed) {
      throw new HexwrightError(
        'PROVIDER_CONTEXT_OVERFLOW',
        `Pinned selections (${assembled.preview.totalChars.toLocaleString()} chars) exceed the model's context budget (${assembled.preview.budgetChars.toLocaleString()} chars). Narrow pinned files or increase context size.`
      );
    }

    const runId = `run_${crypto.randomUUID()}`;
    const controller = new AbortController();
    this.activeControllers.set(runId, controller);

    const run: RunRecord = {
      id: runId,
      sessionId: session.id,
      workspaceId: workspace.id,
      mode: request.mode,
      status: 'planning',
      providerProfileId: profile.id,
      providerName: profile.displayName,
      modelId: request.modelId,
      isLocal: profile.isLocal,
      approvalMode: workspace.approvalMode,
      prompt: request.prompt,
      assistantOutput: '',
      usage: null,
      error: null,
      interruptedReason: null,
      startedAt: new Date().toISOString(),
      finishedAt: null
    };

    const persistAndEmitRun = (patch?: Partial<RunRecord>) => {
      if (patch) Object.assign(run, patch);
      this.storage.saveRun(run);
      this.storage.appendRunEvent(run.id, 'run_state', { status: run.status, error: run.error });
      this.emitEvent({ type: 'run_state', run: { ...run } });
    };

    this.storage.addMessage({
      sessionId: session.id,
      runId: run.id,
      role: 'user',
      content: request.prompt,
      citations: []
    });
    persistAndEmitRun();

    const adapter = this.providers.get(profile.protocol);
    const secrets = this.storage.resolveProviderSecrets(profile);
    const supportsTools = profile.capabilities.toolCalls && request.mode !== 'ask';
    const availableTools =
      request.mode === 'plan'
        ? MALVEK_TOOLS.filter((t) => t.name === 'read_file' || t.name === 'list_files' || t.name === 'search_files')
        : request.mode === 'build'
          ? MALVEK_TOOLS
          : [];

    const conversation: ChatMessage[] = [
      { role: 'system', content: buildSystemPrompt(request.mode, prefs.branding.agentName, supportsTools) }
    ];
    for (const m of existingMessages.slice(-12)) {
      if (m.role === 'user' || m.role === 'assistant') {
        const content =
          m.role === 'assistant' && m.content.length > 2000
            ? `${m.content.slice(0, 2000)}\n\n[...previous response truncated for context brevity...]`
            : m.content;
        conversation.push({ role: m.role, content });
      }
    }
    let userTurnContent = assembled.renderedContextText
      ? `${assembled.renderedContextText}\n\n## User Request\n${request.prompt}`
      : request.prompt;
    if (request.mode === 'build') {
      userTurnContent += `\n\n[CRITICAL BUILD MODE INSTRUCTION: You are in BUILD mode. You must NOT reply with conversational explanations, roadmaps, or sample code in text. You must immediately invoke one or more tools (such as read_file, edit_file, write_file, propose_patch, or run_task) to inspect and edit the workspace files. If you need to inspect existing code before modifying it, call read_file FIRST to read the real lines. Never guess function signatures or file contents without reading the file. Call the tool now.]`;
    }
    conversation.push({
      role: 'user',
      content: userTurnContent,
      ...(request.images && request.images.length > 0 ? { images: request.images } : {})
    });

    const proposals: PatchProposal[] = [];
    const tasks: TaskExecutionResult[] = [];
    let accumulatedUsage: TokenUsage | null = null;
    const dedupCache = new Map<string, string>();
    const failedToolCounts = new Map<string, number>();
    let consecutiveFailedToolCalls = 0;
    let turnsWithoutNewEditAfterProposal = 0;
    let patchFormatRecoveryAttempts = 0;
    let noEditRecoveryAttempts = 0;
    const buildRequiresEdits =
      request.mode === 'build' &&
      /\b(?:fix|edit|implement|create|add|update|change|remove|delete|refactor|rewrite|write|build|make|develop|generate|production[ -]?ready|complete|finish|apply|solve|integrate|wire|setup|port|patch|modify)\b/i.test(request.prompt);

    try {
      for (let turn = 0; turn < MAX_AGENT_TURNS; turn++) {
        if (controller.signal.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        persistAndEmitRun({ status: 'streaming' });

        let turnText = '';
        const turnToolCalls: ToolCallRequest[] = [];

        for await (const ev of adapter.chat(
          {
            messages: conversation,
            tools: supportsTools ? availableTools : undefined,
            maxTokens: Math.min(32_768, Math.max(4_096, Math.floor(profile.capabilities.contextSize * 0.3)))
          },
          {
            profile,
            modelId: request.modelId,
            apiKey: secrets.apiKey,
            headers: secrets.headers,
            endpointOverride,
            offlineMode: prefs.offlineMode,
            signal: controller.signal
          }
        )) {
          if (ev.type === 'text_delta') {
            turnText += ev.delta;
            run.assistantOutput += ev.delta;
            this.emitEvent({ type: 'run_delta', runId: run.id, sessionId: session.id, delta: ev.delta });
          } else if (ev.type === 'tool_call') {
            turnToolCalls.push(ev.toolCall);
          } else if (ev.type === 'usage') {
            accumulatedUsage = ev.usage;
          } else if (ev.type === 'done' && ev.usage) {
            accumulatedUsage = ev.usage;
          }
        }

        if (turnToolCalls.length === 0 && request.mode !== 'ask' && turnText.trim().length > 0) {
          // Many local servers (Ollama qwen2.5-coder, qwen3, llama3, deepseek) emit tool calls as
          // ```json {"name": "...", "arguments": {...}} ``` or <tool_call>...</tool_call> inside text content.
          const allowedToolNames = new Set(availableTools.map((tool) => tool.name));
          const extracted = extractTextEmbeddedToolCalls(turnText).filter((tool) => allowedToolNames.has(tool.name));
          if (extracted.length > 0) {
            turnToolCalls.push(...extracted);
          }
        }

        if (turnToolCalls.length === 0) {
          // If Build mode & text-only model (or model emitted a code/diff/SEARCH-REPLACE patch block), parse reviewable patches!
          if (request.mode === 'build' && turnText.trim().length > 0 && workspace.approvalMode !== 'read-only') {
            const fallbackPaths = [
              request.selection?.relativePath,
              ...request.referencedFiles,
              ...request.pinnedFiles,
              ...(request.openBuffers.length === 1 ? [request.openBuffers[0]!.relativePath] : [])
            ].filter((value): value is string => Boolean(value));
            const parsedEdits = parseTextOnlyPatchProposals(turnText, fallbackPaths);
            if (parsedEdits.length > 0) {
              const editInputs: ProposedEditInput[] = parsedEdits.map((e) =>
                e.mode === 'unified-diff'
                  ? { relativePath: e.relativePath, kind: e.kind, unifiedDiff: e.content }
                  : e.mode === 'search-replace' && e.searchReplaces
                    ? { relativePath: e.relativePath, kind: e.kind, searchReplaces: e.searchReplaces }
                    : { relativePath: e.relativePath, kind: e.kind, content: e.content }
              );
              try {
                const proposal = await this.patchEngine.createProposal({
                  runId: run.id,
                  workspaceId: workspace.id,
                  workspaceRoot: workspace.rootPath,
                  summary: `Text-mode patch proposal (${editInputs.length} file${editInputs.length === 1 ? '' : 's'})`,
                  source: 'text_patch',
                  edits: editInputs,
                  openBuffers: request.openBuffers
                });
                proposals.push(proposal);
                this.emitEvent({ type: 'patch_proposed', proposal });

                if (workspace.approvalMode === 'workspace-automation' && workspace.autoApproveEdits) {
                  persistAndEmitRun({ status: 'applying' });
                  const applied = await this.patchEngine.applyProposal({
                    proposalId: proposal.id,
                    workspaceRoot: workspace.rootPath,
                    openBuffers: request.openBuffers
                  });
                  const pIdx = proposals.findIndex((p) => p.id === applied.proposal.id);
                  if (pIdx >= 0) proposals[pIdx] = applied.proposal;
                  this.emitEvent({ type: 'patch_updated', proposal: applied.proposal });
                  persistAndEmitRun({
                    status: applied.conflicts.length > 0 ? 'awaiting_approval' : 'completed',
                    usage: accumulatedUsage,
                    finishedAt: new Date().toISOString()
                  });
                  break;
                }

                persistAndEmitRun({
                  status: 'awaiting_approval',
                  usage: accumulatedUsage,
                  finishedAt: new Date().toISOString()
                });
                break;
              } catch (patchErr) {
                if (patchFormatRecoveryAttempts < 2) {
                  patchFormatRecoveryAttempts++;
                  conversation.push({ role: 'assistant', content: turnText.slice(0, 1000) });
                  conversation.push({
                    role: 'user',
                    content: `The patch in your response could not be applied cleanly: ${patchErr instanceof Error ? patchErr.message : String(patchErr)}. Please call read_file to inspect the real file contents, then use edit_file or write_file to apply the change.`
                  });
                  continue;
                }
              }
            }

            const looksLikeUnappliedCode = /```[\s\S]*```|<tool_call>|<<<<<<<\s*SEARCH|^\s*(?:diff --git|---\s+a\/)/m.test(turnText);
            if (looksLikeUnappliedCode && patchFormatRecoveryAttempts < 2) {
              patchFormatRecoveryAttempts++;
              conversation.push({ role: 'assistant', content: turnText.slice(0, 1000) });
              conversation.push({
                role: 'user',
                content: supportsTools
                  ? 'Your previous response contained code in text without calling any tools. In BUILD mode, you must call a tool: invoke read_file to inspect the real file, or edit_file / write_file to apply changes to disk. Call the tool now.'
                  : 'Your previous response contained code but Hexwright could not identify a valid workspace edit. Re-emit the change using exactly one <tool_call> JSON request, a ```hexwright-file path="relative/path" block containing the complete file, or a standard ```diff block with --- a/path and +++ b/path headers. Do not explain the format.'
              });
              continue;
            }

            const realEditsCount = proposals.filter((p) =>
              p.files.some((f) => f.hunks.length > 0 || f.kind === 'delete' || f.kind === 'create')
            ).length;

            if (buildRequiresEdits && realEditsCount === 0 && tasks.length === 0 && noEditRecoveryAttempts < 3) {
              noEditRecoveryAttempts++;
              conversation.push({ role: 'assistant', content: turnText.slice(0, 1500) });
              conversation.push({
                role: 'user',
                content: supportsTools
                  ? 'This is Build mode, but no files have been modified yet and you replied with text without calling an editing tool. If you have inspected files with read_file, you must now call edit_file (using exact current lines from read_file) or write_file to apply the code modifications to disk. Call edit_file or write_file now.'
                  : 'This is Build mode, but you have not changed any workspace file. Re-emit the changes as a <tool_call> or a ```hexwright-file path="..." block to modify the file.'
              });
              continue;
            }

            if (buildRequiresEdits && realEditsCount === 0 && tasks.length === 0) {
              throw new HexwrightError(
                'PROVIDER_PROTOCOL_ERROR',
                `The selected model completed Build mode without emitting a usable file edit after ${noEditRecoveryAttempts + 1} attempts. Try a stronger coding model or explicitly name the target file.`,
                { retryable: true }
              );
            }
          }

          persistAndEmitRun({
            status: 'completed',
            usage: accumulatedUsage,
            finishedAt: new Date().toISOString()
          });
          break;
        }

        const isTextEmbeddedBatch =
          turnToolCalls.length > 0 && turnToolCalls.every((t) => t.id.startsWith('tc_text_'));

        // Record assistant message with tool calls (avoid synthetic tool_calls payload for text-embedded models)
        conversation.push(
          isTextEmbeddedBatch
            ? {
                role: 'assistant',
                content: turnText
              }
            : {
                role: 'assistant',
                content: turnText,
                toolCalls: turnToolCalls
              }
        );

        let pausedForApproval = false;
        let breakDueToRepeatedFailures = false;

        for (const tc of turnToolCalls) {
          if (controller.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }

          const dedupKey = `${tc.name}:${JSON.stringify(tc.parsedArguments ?? {})}`;
          const logEntry: ToolCallLog = {
            id: `tcl_${crypto.randomUUID()}`,
            runId: run.id,
            toolCallId: tc.id,
            toolName: tc.name,
            argumentsJson: tc.argumentsJson,
            status: 'pending',
            resultSummary: null,
            createdAt: new Date().toISOString()
          };

          const isIdempotentMutation = ['edit_file', 'write_file', 'delete_file', 'propose_patch'].includes(tc.name);
          if (isIdempotentMutation && dedupCache.has(dedupKey)) {
            logEntry.status = 'deduplicated';
            logEntry.resultSummary = 'Duplicate tool call deduplicated; returned cached result.';
            this.storage.saveToolCall(logEntry);
            this.emitEvent({ type: 'run_tool_call', runId: run.id, toolCall: logEntry });
            if (isTextEmbeddedBatch) {
              conversation.push({
                role: 'user',
                content: `[Tool ${tc.name} result]: ${dedupCache.get(dedupKey)!}`
              });
            } else {
              conversation.push({
                role: 'tool',
                toolCallId: tc.id,
                toolName: tc.name,
                content: dedupCache.get(dedupKey)!
              });
            }
            continue;
          }

          const priorFailCount = failedToolCounts.get(dedupKey) ?? 0;
          if (priorFailCount >= 2) {
            logEntry.status = 'deduplicated';
            logEntry.resultSummary = `Stopped repeating failing tool call "${tc.name}" after ${priorFailCount} failures.`;
            this.storage.saveToolCall(logEntry);
            this.emitEvent({ type: 'run_tool_call', runId: run.id, toolCall: logEntry });
            consecutiveFailedToolCalls++;
            if (consecutiveFailedToolCalls >= 8) {
              breakDueToRepeatedFailures = true;
              break;
            }
            const stopMsg = JSON.stringify({
              error: `Tool "${tc.name}" with these exact arguments already failed ${priorFailCount} times. Do NOT call it again.`
            });
            conversation.push(
              isTextEmbeddedBatch
                ? { role: 'user', content: `[Tool ${tc.name} result]: ${stopMsg}` }
                : { role: 'tool', toolCallId: tc.id, toolName: tc.name, content: stopMsg }
            );
            continue;
          }

          const toolResult = await this.executeBrokeredTool({
            tc,
            logEntry,
            run,
            workspace,
            request,
            controller,
            proposals,
            tasks,
            onStatusChange: (status) => persistAndEmitRun({ status }),
            markPausedForApproval: () => {
              pausedForApproval = true;
            }
          });

          if (logEntry.status === 'failed' || logEntry.status === 'denied') {
            failedToolCounts.set(dedupKey, priorFailCount + 1);
            consecutiveFailedToolCalls++;
            if (consecutiveFailedToolCalls >= 8) {
              breakDueToRepeatedFailures = true;
            }
          } else {
            consecutiveFailedToolCalls = 0;
          }

          if (isIdempotentMutation) dedupCache.set(dedupKey, toolResult);
          if (isTextEmbeddedBatch) {
            conversation.push({
              role: 'user',
              content: `[Tool ${tc.name} result]: ${toolResult}`
            });
          } else {
            conversation.push({
              role: 'tool',
              toolCallId: tc.id,
              toolName: tc.name,
              content: toolResult
            });
          }

          if (breakDueToRepeatedFailures) {
            break;
          }
        }

        if (breakDueToRepeatedFailures) {
          persistAndEmitRun({
            status: 'completed',
            usage: accumulatedUsage,
            finishedAt: new Date().toISOString()
          });
          break;
        }

        const editToolNames = new Set(['propose_patch', 'edit_file', 'write_file', 'delete_file']);
        const readToolNames = new Set(['read_file', 'list_files', 'search_files']);
        const madeEditThisTurn = turnToolCalls.some((t) => editToolNames.has(t.name));
        const readFilesThisTurn = turnToolCalls.some((t) => readToolNames.has(t.name));

        if (madeEditThisTurn || readFilesThisTurn) {
          turnsWithoutNewEditAfterProposal = 0;
        } else if (proposals.length > 0) {
          turnsWithoutNewEditAfterProposal++;
          if (profile.isLocal && turnsWithoutNewEditAfterProposal >= 4) {
            persistAndEmitRun({
              status: 'completed',
              usage: accumulatedUsage,
              finishedAt: new Date().toISOString()
            });
            break;
          }
        }

        if (pausedForApproval) {
          persistAndEmitRun({
            status: 'awaiting_approval',
            usage: accumulatedUsage,
            finishedAt: new Date().toISOString()
          });
          break;
        }

        // Text-embedded tool calls are common with local models. Continue after edits so
        // the model can inspect results and verify them like a native tool-calling model.
      }

      if (run.status === 'streaming' || run.status === 'planning' || run.status === 'testing' || run.status === 'applying') {
        persistAndEmitRun({
          status: 'completed',
          usage: accumulatedUsage,
          finishedAt: new Date().toISOString()
        });
      }

      if (run.assistantOutput.trim().length > 0) {
        this.storage.addMessage({
          sessionId: session.id,
          runId: run.id,
          role: 'assistant',
          content: run.assistantOutput,
          citations: extractCitations(run.assistantOutput)
        });
      }

      return { run, sessionId: session.id, proposals, tasks };
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        if (run.assistantOutput.trim().length > 0) {
          this.storage.addMessage({
            sessionId: session.id,
            runId: run.id,
            role: 'assistant',
            content: `${run.assistantOutput}\n\n_[Run cancelled by developer]_`,
            citations: extractCitations(run.assistantOutput)
          });
        }
        persistAndEmitRun({
          status: 'cancelled',
          usage: accumulatedUsage,
          finishedAt: new Date().toISOString()
        });
        return { run, sessionId: session.id, proposals, tasks };
      }

      const typedError =
        err instanceof HexwrightError
          ? err.toJSON()
          : {
              code: 'INTERNAL_ERROR' as const,
              message: err instanceof Error ? err.message : String(err),
              retryable: false
            };

      if (run.assistantOutput.trim().length > 0) {
        this.storage.addMessage({
          sessionId: session.id,
          runId: run.id,
          role: 'assistant',
          content: `${run.assistantOutput}\n\n_[Interrupted: ${typedError.message}]_`,
          citations: extractCitations(run.assistantOutput)
        });
      }

      persistAndEmitRun({
        status: typedError.code === 'PROVIDER_STREAM_INTERRUPTED' ? 'interrupted' : 'failed',
        error: typedError,
        interruptedReason: typedError.code === 'PROVIDER_STREAM_INTERRUPTED' ? typedError.message : null,
        usage: accumulatedUsage,
        finishedAt: new Date().toISOString()
      });
      return { run, sessionId: session.id, proposals, tasks };
    } finally {
      this.activeControllers.delete(runId);
    }
  }

  private async executeBrokeredTool(ctx: {
    tc: ToolCallRequest;
    logEntry: ToolCallLog;
    run: RunRecord;
    workspace: WorkspaceSettings;
    request: StartRunRequest;
    controller: AbortController;
    proposals: PatchProposal[];
    tasks: TaskExecutionResult[];
    onStatusChange: (status: RunRecord['status']) => void;
    markPausedForApproval: () => void;
  }): Promise<string> {
    const args = ctx.tc.parsedArguments ?? {};
    const saveLog = (status: ToolCallLog['status'], summary: string) => {
      ctx.logEntry.status = status;
      ctx.logEntry.resultSummary = summary;
      this.storage.saveToolCall(ctx.logEntry);
      this.emitEvent({ type: 'run_tool_call', runId: ctx.run.id, toolCall: { ...ctx.logEntry } });
    };

    const commitProposalEdits = async (summary: string, edits: ProposedEditInput[]): Promise<string> => {
      if (ctx.workspace.approvalMode === 'read-only') {
        this.storage.recordApprovalDecision(ctx.run.id, null, 'denied', 'read-only-policy');
        saveLog('denied', 'Workspace is in read-only mode; file edits denied.');
        return JSON.stringify({
          status: 'denied',
          reason: 'Workspace approval mode is read-only. Do not modify files.'
        });
      }

      const proposal = await this.patchEngine.createProposal({
        runId: ctx.run.id,
        workspaceId: ctx.workspace.id,
        workspaceRoot: ctx.workspace.rootPath,
        summary,
        source: 'tool_call',
        edits,
        openBuffers: ctx.request.openBuffers
      });
      ctx.proposals.push(proposal);
      this.emitEvent({ type: 'patch_proposed', proposal });

      if (ctx.workspace.approvalMode === 'workspace-automation' && ctx.workspace.autoApproveEdits) {
        ctx.onStatusChange('applying');
        const applied = await this.patchEngine.applyProposal({
          proposalId: proposal.id,
          workspaceRoot: ctx.workspace.rootPath,
          openBuffers: ctx.request.openBuffers
        });
        const pIdx = ctx.proposals.findIndex((p) => p.id === applied.proposal.id);
        if (pIdx >= 0) ctx.proposals[pIdx] = applied.proposal;
        this.emitEvent({ type: 'patch_updated', proposal: applied.proposal });
        if (applied.conflicts.length > 0) {
          saveLog('pending', `Conflict detected on ${applied.conflicts.map((c) => c.relativePath).join(', ')}`);
          ctx.markPausedForApproval();
          return JSON.stringify({
            status: 'conflict',
            proposalId: proposal.id,
            conflicts: applied.conflicts.map((c) => c.relativePath)
          });
        }
        for (const af of applied.appliedFiles) {
          const idx = ctx.request.openBuffers.findIndex((b) => normalizeRelativePath(b.relativePath) === af.relativePath);
          if (af.deleted) {
            if (idx >= 0) ctx.request.openBuffers.splice(idx, 1);
          } else if (idx >= 0) {
            ctx.request.openBuffers[idx] = {
              relativePath: af.relativePath,
              content: af.content,
              version: ctx.request.openBuffers[idx]!.version + 1,
              isDirty: false
            };
          } else {
            ctx.request.openBuffers.push({
              relativePath: af.relativePath,
              content: af.content,
              version: 1,
              isDirty: false
            });
          }
        }
        saveLog('approved', `Auto-applied ${ctx.tc.name} (${applied.appliedFiles.map((f) => f.relativePath).join(', ')})`);
        return JSON.stringify({
          status: 'applied',
          proposalId: proposal.id,
          files: applied.appliedFiles.map((f) => f.relativePath)
        });
      }

      saveLog('pending', `Proposed patch ${proposal.id} awaiting developer diff review`);
      ctx.markPausedForApproval();
      return JSON.stringify({
        status: 'awaiting_approval',
        proposalId: proposal.id,
        message: 'Patch presented to developer for diff review.'
      });
    };

    try {
      const bufferPaths = ctx.request.openBuffers.map((b) => b.relativePath);

      if (ctx.tc.name === 'read_file') {
        const rawPath = String(args.path ?? args.file_path ?? args.filepath ?? args.file ?? '');
        const rel = findMatchingWorkspacePath(ctx.workspace.rootPath, rawPath, bufferPaths);
        const openBuf = ctx.request.openBuffers.find((b) => normalizeRelativePath(b.relativePath) === rel);
        let content: string;
        if (openBuf) {
          content = openBuf.content;
        } else {
          content = (await this.fs.readFile(ctx.workspace.rootPath, rel)).content;
        }
        const allLines = content.split(/\r?\n/);
        const rawStart = args.start_line ?? args.startLine ?? args.line_start ?? args.from_line;
        const rawEnd = args.end_line ?? args.endLine ?? args.line_end ?? args.to_line;
        const startLine = rawStart ? Math.max(1, Number(rawStart)) : 1;
        const endLine = rawEnd ? Math.min(allLines.length, Number(rawEnd)) : allLines.length;
        const slice =
          rawStart || rawEnd
            ? allLines.slice(startLine - 1, endLine).join('\n')
            : content;
        saveLog('executed', `Read ${rel} (L${startLine}-${endLine}, ${slice.length} chars)`);
        const reminder = ctx.request.mode === 'build'
          ? ' [BUILD MODE: Now call edit_file (using exact lines from this content) or write_file to apply your modifications to this file.]'
          : '';
        return JSON.stringify({
          path: rel,
          totalLines: allLines.length,
          startLine,
          endLine,
          content: slice,
          ...(reminder ? { directive: reminder.trim() } : {})
        });
      }

      if (ctx.tc.name === 'list_files') {
        const dir = args.directory ?? args.path ?? args.dir ?? '';
        const files = await this.fs.listAllFiles(ctx.workspace.rootPath, ctx.workspace.excludedPaths);
        const dirFilter = dir ? normalizeRelativePath(String(dir)) : '';
        const filtered = dirFilter ? files.filter((f) => f.startsWith(dirFilter)) : files;
        saveLog('executed', `Listed ${filtered.length} files`);
        return JSON.stringify({ files: filtered.slice(0, 300) });
      }

      if (ctx.tc.name === 'search_files') {
        const query = String(args.query ?? args.search ?? args.pattern ?? args.text ?? '');
        const matches = await this.fs.searchProject(ctx.workspace.rootPath, query, {
          regex: Boolean(args.regex),
          maxResults: 60,
          excludedPaths: ctx.workspace.excludedPaths
        });
        saveLog('executed', `Found ${matches.length} match(es) for "${query}"`);
        return JSON.stringify({ matches });
      }

      if (ctx.tc.name === 'edit_file') {
        const rawPath = String(args.path ?? args.file_path ?? args.filepath ?? args.file ?? '');
        const rel = findMatchingWorkspacePath(ctx.workspace.rootPath, rawPath, bufferPaths);
        const oldStr = String(args.old_string ?? args.old_str ?? args.search ?? args.target ?? args.original ?? '');
        const newStr = String(args.new_string ?? args.new_str ?? args.replace ?? args.replacement ?? '');
        const replaceAll = Boolean(args.replace_all ?? args.replaceAll);
        const summary = String(args.summary ?? `Edit ${rel}`);
        return await commitProposalEdits(summary, [
          {
            relativePath: rel,
            kind: 'modify',
            searchReplaces: [{ search: oldStr, replace: newStr, replaceAll }]
          }
        ]);
      }

      if (ctx.tc.name === 'write_file') {
        const rawPath = String(args.path ?? args.file_path ?? args.filepath ?? args.file ?? '');
        const rel = findMatchingWorkspacePath(ctx.workspace.rootPath, rawPath, bufferPaths);
        let content = String(args.content ?? args.text ?? args.code ?? args.body ?? args.new_content ?? '');
        // Strip accidental line number prefixes ("1: ", "2: ") if model copied from numbered context excerpts
        const stripLineNums = (t: string): string => t.replace(/(^|\n)\s*\d+:\s?/g, '$1');
        const stripped = stripLineNums(content);
        if (stripped !== content && (/^1:\s/m.test(content) || /\n1:\s/m.test(content))) {
          content = stripped;
        }
        const summary = String(args.summary ?? `Write ${rel}`);
        return await commitProposalEdits(summary, [{ relativePath: rel, content }]);
      }

      if (ctx.tc.name === 'delete_file') {
        const rawPath = String(args.path ?? args.file_path ?? args.filepath ?? args.file ?? '');
        const rel = findMatchingWorkspacePath(ctx.workspace.rootPath, rawPath, bufferPaths);
        const summary = String(args.summary ?? `Delete ${rel}`);
        return await commitProposalEdits(summary, [{ relativePath: rel, kind: 'delete', content: '' }]);
      }

      if (ctx.tc.name === 'propose_patch') {
        const rawEdits = Array.isArray(args.edits) ? (args.edits as Array<Record<string, unknown>>) : [];
        const edits: ProposedEditInput[] = rawEdits.map((e) => ({
          relativePath: findMatchingWorkspacePath(
            ctx.workspace.rootPath,
            String(e.path ?? e.file_path ?? e.filepath ?? e.file ?? e.relativePath ?? ''),
            bufferPaths
          ),
          kind: (e.kind as ProposedEditInput['kind']) ?? undefined,
          content: String(e.content ?? e.text ?? e.code ?? '')
        }));
        const summary = String(args.summary ?? `Multi-file patch (${edits.length} edit${edits.length === 1 ? '' : 's'})`);
        return await commitProposalEdits(summary, edits);
      }

      if (ctx.tc.name === 'run_task') {
        if (ctx.workspace.approvalMode === 'read-only') {
          this.storage.recordApprovalDecision(ctx.run.id, null, 'denied', 'task-read-only-policy');
          saveLog('denied', 'Task execution denied in read-only mode.');
          return JSON.stringify({ status: 'denied', reason: 'Read-only mode prohibits task execution.' });
        }

        const requestedName = args.task_name ? String(args.task_name) : '';
        const matchedTask = ctx.workspace.allowedTasks.find(
          (t) => t.name.toLowerCase() === requestedName.toLowerCase() || t.id === requestedName
        );

        const directCommand = args.command ? String(args.command).trim() : '';
        const canRunConfigured =
          ctx.workspace.approvalMode === 'workspace-automation' && matchedTask && matchedTask.autoApprove;
        const canRunDirect = ctx.workspace.approvalMode === 'workspace-automation' && directCommand.length > 0;

        if (!canRunConfigured && !canRunDirect) {
          this.storage.recordApprovalDecision(ctx.run.id, null, 'denied', 'task-not-auto-approved');
          saveLog(
            'denied',
            `Task "${requestedName || String(args.command ?? '')}" is not pre-authorized for automatic execution.`
          );
          return JSON.stringify({
            status: 'denied',
            reason:
              'Enable Workspace Automation, provide a direct command, or pre-authorize the named task in Workspace settings.'
          });
        }

        const taskName = matchedTask?.name ?? directCommand;
        const requestedArgs = Array.isArray(args.args) ? args.args.map(String) : [];
        const useShellCommand = !matchedTask && requestedArgs.length === 0 && /\s|[|&;<>]/.test(directCommand);
        const command = matchedTask?.command ?? (useShellCommand
          ? process.platform === 'win32' ? 'powershell.exe' : '/bin/sh'
          : directCommand);
        const commandArgs = matchedTask?.args ?? (useShellCommand
          ? process.platform === 'win32'
            ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', directCommand]
            : ['-lc', directCommand]
          : requestedArgs);
        const cwdRelative = matchedTask?.cwd ?? String(args.cwd ?? '.');
        const allowNetwork = matchedTask?.allowNetwork ?? Boolean(args.allow_network);
        const requestedTimeout = Number(args.timeout_ms ?? 120_000);
        const timeoutMs = Math.min(1_800_000, Math.max(1_000, Number.isFinite(requestedTimeout) ? requestedTimeout : 120_000));

        ctx.onStatusChange('testing');
        const result = await this.taskRunner.execute({
          workspaceId: ctx.workspace.id,
          workspaceRoot: ctx.workspace.rootPath,
          runId: ctx.run.id,
          taskName,
          command,
          args: commandArgs,
          cwdRelative,
          allowNetwork,
          timeoutMs,
          signal: ctx.controller.signal,
          onStart: (task) => {
            this.storage.saveTaskRun(task);
            this.emitEvent({ type: 'task_started', task });
          },
          onOutput: (taskId, stream, chunk) => {
            this.emitEvent({ type: 'task_output', taskId, stream, chunk });
          }
        });
        this.storage.saveTaskRun(result);
        ctx.tasks.push(result);
        this.emitEvent({ type: 'task_finished', task: result });

        saveLog(
          result.exitCode === 0 ? 'executed' : 'failed',
          `Task "${taskName}" exited with code ${result.exitCode ?? 'null'}`
        );
        return JSON.stringify({
          taskId: result.id,
          taskName: result.taskName,
          exitCode: result.exitCode,
          status: result.status,
          stdout: result.stdout.slice(-4000),
          stderr: result.stderr.slice(-4000)
        });
      }

      saveLog('failed', `Unknown tool "${ctx.tc.name}"`);
      return JSON.stringify({ error: `Unknown tool "${ctx.tc.name}"` });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      saveLog('failed', msg);
      return JSON.stringify({ error: msg });
    }
  }
}
