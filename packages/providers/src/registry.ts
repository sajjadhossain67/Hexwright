import crypto from 'node:crypto';
import { HexwrightError, ToolCallRequest } from '@hexwright/contracts';
import { ProviderAdapter } from './adapter.js';
import { AnthropicMessagesAdapter } from './anthropicAdapter.js';
import { CustomExampleProtocolAdapter } from './customExampleAdapter.js';
import { OpenAICompatibleAdapter } from './openaiAdapter.js';

export interface ParsedTextPatchEdit {
  relativePath: string;
  mode: 'replace-file' | 'unified-diff' | 'search-replace';
  kind?: 'modify' | 'create' | 'delete';
  content: string;
  searchReplaces?: Array<{ search: string; replace: string }>;
}

const KNOWN_MALVEK_TOOLS = new Set([
  'read_file',
  'list_files',
  'search_files',
  'edit_file',
  'write_file',
  'delete_file',
  'propose_patch',
  'run_task'
]);

const TOOL_NAME_ALIASES: Record<string, string> = {
  read: 'read_file',
  file_read: 'read_file',
  list_dir: 'list_files',
  list_directory: 'list_files',
  grep: 'search_files',
  search: 'search_files',
  file_search: 'search_files',
  replace_file: 'write_file',
  create_file: 'write_file',
  remove_file: 'delete_file',
  run_command: 'run_task',
  execute_command: 'run_task',
  exec_command: 'run_task',
  shell: 'run_task',
  terminal: 'run_task'
};

function looksLikeWorkspaceFilePath(candidate: string): boolean {
  const clean = candidate.trim().replace(/^['"`]|['"`]$/g, '').replace(/\\/g, '/');
  if (!clean || clean.length > 220 || clean.startsWith('http://') || clean.startsWith('https://')) {
    return false;
  }
  return /^(?:[A-Za-z0-9_. @()+-]+\/)*(?:[A-Za-z0-9_. @()+-]+\.[A-Za-z0-9]{1,16}|Dockerfile|Makefile|Procfile|Jenkinsfile|CMakeLists\.txt)$/i.test(clean);
}

function tryNormalizeToolCallObject(raw: unknown): ToolCallRequest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  // Support { name, arguments }, { tool, arguments }, { function: { name, arguments } }
  const fnObj = obj.function && typeof obj.function === 'object' ? (obj.function as Record<string, unknown>) : null;
  const rawName =
    typeof obj.name === 'string'
      ? obj.name
      : typeof obj.tool === 'string'
        ? obj.tool
        : typeof fnObj?.name === 'string'
          ? fnObj.name
          : '';
  const requestedName = rawName.trim().toLowerCase();
  const name = TOOL_NAME_ALIASES[requestedName] ?? requestedName;
  if (!KNOWN_MALVEK_TOOLS.has(name)) return null;

  const rawArgs =
    obj.arguments !== undefined
      ? obj.arguments
      : obj.parameters !== undefined
        ? obj.parameters
        : obj.input !== undefined
          ? obj.input
          : fnObj?.arguments !== undefined
            ? fnObj.arguments
            : {};

  let parsedArgs: Record<string, unknown> = {};
  let argsJson = '{}';
  if (typeof rawArgs === 'string') {
    argsJson = rawArgs;
    try {
      const p = JSON.parse(rawArgs);
      if (p && typeof p === 'object' && !Array.isArray(p)) {
        parsedArgs = p as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    parsedArgs = rawArgs as Record<string, unknown>;
    argsJson = JSON.stringify(parsedArgs);
  }

  if (name === 'run_task' && parsedArgs.command === undefined) {
    const command = parsedArgs.cmd ?? parsedArgs.command_line ?? parsedArgs.script;
    if (typeof command === 'string') parsedArgs.command = command;
  }
  if (name === 'search_files' && parsedArgs.query === undefined && typeof parsedArgs.pattern === 'string') {
    parsedArgs.query = parsedArgs.pattern;
  }
  if (name === 'list_files' && parsedArgs.directory === undefined && typeof parsedArgs.path === 'string') {
    parsedArgs.directory = parsedArgs.path;
  }
  if (
    (name === 'read_file' || name === 'edit_file' || name === 'write_file' || name === 'delete_file') &&
    parsedArgs.path === undefined
  ) {
    const altPath = parsedArgs.file_path ?? parsedArgs.filepath ?? parsedArgs.file ?? parsedArgs.filename;
    if (typeof altPath === 'string') parsedArgs.path = altPath;
  }
  if (name === 'edit_file') {
    if (parsedArgs.old_string === undefined) {
      const altOld = parsedArgs.old_text ?? parsedArgs.old_content ?? parsedArgs.search ?? parsedArgs.find;
      if (typeof altOld === 'string') parsedArgs.old_string = altOld;
    }
    if (parsedArgs.new_string === undefined) {
      const altNew = parsedArgs.new_text ?? parsedArgs.new_content ?? parsedArgs.replace ?? parsedArgs.replacement;
      if (typeof altNew === 'string') parsedArgs.new_string = altNew;
    }
  }
  if (name === 'write_file' && parsedArgs.content === undefined) {
    const altContent = parsedArgs.text ?? parsedArgs.code ?? parsedArgs.body;
    if (typeof altContent === 'string') parsedArgs.content = altContent;
  }
  argsJson = JSON.stringify(parsedArgs);

  return {
    id: typeof obj.id === 'string' ? obj.id : `tc_text_${crypto.randomUUID()}`,
    name,
    argumentsJson: argsJson,
    parsedArguments: parsedArgs
  };
}

/**
 * Extracts structured tool calls when a model (e.g. Ollama qwen2.5-coder, qwen3, llama3, deepseek)
 * emits tool calls inside message text (` ```json {"name": "propose_patch", ...} ``` ` or `<tool_call>...</tool_call>`)
 * instead of native OpenAI `delta.tool_calls`.
 */
export function extractTextEmbeddedToolCalls(rawText: string): ToolCallRequest[] {
  const cleaned = rawText.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (!cleaned) return [];

  const found: ToolCallRequest[] = [];
  const candidateJsonStrings: string[] = [];

  // 1. <tool_call> ... </tool_call> blocks (Qwen / Hermes / Llama)
  const xmlRegex = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
  let match: RegExpExecArray | null;
  while ((match = xmlRegex.exec(cleaned)) !== null) {
    if (match[1]) candidateJsonStrings.push(match[1].trim());
  }

  // 2. ```json ... ``` or ```tool_call ... ``` or generic ``` ... ``` fenced JSON blocks
  const fenceRegex = /```(?:json|tool_call|javascript|ts)?\s*([\s\S]*?)```/gi;
  while ((match = fenceRegex.exec(cleaned)) !== null) {
    const body = (match[1] ?? '').trim();
    if (body.startsWith('{') || body.startsWith('[')) {
      candidateJsonStrings.push(body);
    }
  }


  // 3. Hermes-style <function=tool_name>{...}</function> blocks.
  const functionRegex = /<function=([A-Za-z0-9_-]+)>\s*([\s\S]*?)\s*<\/function>/gi;
  while ((match = functionRegex.exec(cleaned)) !== null) {
    candidateJsonStrings.push(JSON.stringify({ name: match[1], arguments: match[2] }));
  }

  // 4. Raw JSON object if entire response is JSON, or inline balanced JSON tool-call object inside prose
  if (candidateJsonStrings.length === 0) {
    let parsedEntire = false;
    if (cleaned.startsWith('{') || cleaned.startsWith('[')) {
      try {
        JSON.parse(cleaned);
        candidateJsonStrings.push(cleaned);
        parsedEntire = true;
      } catch {
        // Not a single valid JSON document; proceed to balanced brace extraction
      }
    }
    if (!parsedEntire && (cleaned.includes('"name"') || cleaned.includes('"arguments"') || cleaned.includes('"edits"'))) {
      let depth = 0;
      let start = -1;
      let inStr = false;
      let esc = false;
      for (let i = 0; i < cleaned.length; i++) {
        const ch = cleaned[i]!;
        if (inStr) {
          if (esc) {
            esc = false;
          } else if (ch === '\\') {
            esc = true;
          } else if (ch === '"') {
            inStr = false;
          }
          continue;
        }
        if (ch === '"') {
          inStr = true;
        } else if (ch === '{') {
          if (depth === 0) start = i;
          depth++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0 && start >= 0) {
            const slice = cleaned.slice(start, i + 1);
            if (slice.includes('"name"') || slice.includes('"edits"')) {
              candidateJsonStrings.push(slice);
            }
            start = -1;
          }
        }
      }
    }
  }

  for (const jsonStr of candidateJsonStrings) {
    try {
      const parsed = JSON.parse(jsonStr) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const tc = tryNormalizeToolCallObject(item);
          if (tc) found.push(tc);
        }
      } else {
        const tc = tryNormalizeToolCallObject(parsed);
        if (tc) {
          found.push(tc);
        } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { edits?: unknown }).edits)) {
          // Direct { "summary": "...", "edits": [...] } object without outer "name": "propose_patch"
          found.push({
            id: `tc_text_${crypto.randomUUID()}`,
            name: 'propose_patch',
            argumentsJson: JSON.stringify(parsed),
            parsedArguments: parsed as Record<string, unknown>
          });
        }
      }
    } catch {
      // ignore non-JSON or malformed block
    }
  }

  return found;
}

/**
 * Parses reviewable patch proposals emitted by text-only models (or when a model replies with code blocks
 * or JSON patch objects instead of invoking native tools).
 */
export function parseTextOnlyPatchProposals(text: string, fallbackPaths: string[] = []): ParsedTextPatchEdit[] {
  const results: ParsedTextPatchEdit[] = [];

  // Pattern 0: Text-embedded JSON tool calls for propose_patch / edit_file / write_file
  const embeddedTools = extractTextEmbeddedToolCalls(text);
  for (const tc of embeddedTools) {
    const args = tc.parsedArguments ?? {};
    if (tc.name === 'propose_patch' && Array.isArray(args.edits)) {
      for (const rawEdit of args.edits as Array<Record<string, unknown>>) {
        const relPath = typeof rawEdit.path === 'string' ? rawEdit.path.trim() : '';
        const content = typeof rawEdit.content === 'string' ? rawEdit.content : '';
        if (relPath) {
          const rawKind = rawEdit.kind;
          const kind = rawKind === 'delete' || rawKind === 'create' || rawKind === 'modify' ? rawKind : undefined;
          results.push({ relativePath: relPath, mode: 'replace-file', content, kind });
        }
      }
    } else if (tc.name === 'write_file' && typeof args.path === 'string' && typeof args.content === 'string') {
      results.push({ relativePath: args.path.trim(), mode: 'replace-file', content: args.content });
    } else if (
      tc.name === 'edit_file' &&
      typeof args.path === 'string' &&
      typeof args.old_string === 'string' &&
      typeof args.new_string === 'string'
    ) {
      results.push({
        relativePath: args.path.trim(),
        mode: 'search-replace',
        content: '',
        searchReplaces: [{ search: args.old_string, replace: args.new_string }]
      });
    } else if (tc.name === 'delete_file' && typeof args.path === 'string') {
      results.push({ relativePath: args.path.trim(), mode: 'replace-file', content: '', kind: 'delete' });
    }
  }
  if (results.length > 0) return results;

  // Pattern 1: ```hexwright-file path="..."
  const taggedRegex = /```hexwright-file\s+path=["']([^"']+)["']\r?\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = taggedRegex.exec(text)) !== null) {
    const relPath = match[1]?.trim();
    const body = match[2] ?? '';
    if (relPath) {
      results.push({ relativePath: relPath, mode: 'replace-file', content: body });
    }
  }
  if (results.length > 0) return results;

  // Pattern 2: SEARCH / REPLACE blocks (<<<<<<< SEARCH ... ======= ... >>>>>>> REPLACE)
  const srBlockRegex =
    /(?:(?:###\s*FILE:\s*|\*\*|`)?([A-Za-z0-9_. /-]+\.[A-Za-z0-9]{1,10})(?:\*\*|`|:)?\s*\r?\n)?```[^\r\n]*\r?\n<<<<<<<\s*SEARCH\r?\n([\s\S]*?)\r?\n=======\r?\n([\s\S]*?)\r?\n>>>>>>>\s*REPLACE\r?\n```/g;
  const srByFile = new Map<string, Array<{ search: string; replace: string }>>();
  while ((match = srBlockRegex.exec(text)) !== null) {
    const relPath = match[1]?.trim();
    const search = match[2] ?? '';
    const replace = match[3] ?? '';
    if (relPath && looksLikeWorkspaceFilePath(relPath)) {
      const list = srByFile.get(relPath) ?? [];
      list.push({ search, replace });
      srByFile.set(relPath, list);
    }
  }
  if (srByFile.size > 0) {
    for (const [relativePath, searchReplaces] of srByFile.entries()) {
      results.push({ relativePath, mode: 'search-replace', content: '', searchReplaces });
    }
    return results;
  }

  // Pattern 3: ### FILE: path/to/file.ts followed by fenced code block
  const headingRegex = /###\s*FILE:\s*([^\r\n]+)\r?\n```[a-zA-Z0-9_+-]*\r?\n([\s\S]*?)```/g;
  while ((match = headingRegex.exec(text)) !== null) {
    const relPath = match[1]?.trim().replace(/^`|`$/g, '');
    const body = match[2] ?? '';
    if (relPath) {
      results.push({ relativePath: relPath, mode: 'replace-file', content: body });
    }
  }
  if (results.length > 0) return results;

  // Pattern 4: ```diff unified diff blocks
  const diffBlockRegex = /```diff\r?\n([\s\S]*?)```/g;
  while ((match = diffBlockRegex.exec(text)) !== null) {
    const rawDiff = match[1] ?? '';
    const segments = rawDiff.split(/(?=(?:^diff --git|^---\s+[ab]\/))/m).filter((s) => s.trim().length > 0);
    for (const seg of segments) {
      const plusMatch = /^\+\+\+\s+(?:b\/)?([^\r\n\t]+)/m.exec(seg);
      const relPath = plusMatch?.[1]?.trim();
      if (relPath && relPath !== '/dev/null') {
        results.push({ relativePath: relPath, mode: 'unified-diff', content: seg });
      }
    }
  }
  if (results.length > 0) return results;

  // Pattern 5: Fenced code blocks with file path in info string (```ts src/app.ts, ```tsx:src/App.tsx, ```ts path="src/a.ts")
  const infoPathRegex = /```[a-zA-Z0-9_+-]*[:\s]+(?:path=["']?)?([^\s"'`\r\n]+)["']?\r?\n([\s\S]*?)```/g;
  while ((match = infoPathRegex.exec(text)) !== null) {
    const relPath = match[1]?.trim();
    const body = match[2] ?? '';
    if (relPath && looksLikeWorkspaceFilePath(relPath) && !relPath.includes(' ')) {
      results.push({ relativePath: relPath, mode: 'replace-file', content: body });
    }
  }
  if (results.length > 0) return results;

  // Pattern 6: Markdown bold/backtick filename immediately preceding a fenced code block (e.g. **`src/foo.ts`**:\n```ts)
  const labelBeforeFenceRegex =
    /(?:^|\r?\n)(?:#{1,4}\s*)?(?:\*\*|`)?([A-Za-z0-9_. /-]+\.[A-Za-z0-9]{1,10})(?:\*\*|`)?:?\s*\r?\n```[a-zA-Z0-9_+-]*\r?\n([\s\S]*?)```/g;
  while ((match = labelBeforeFenceRegex.exec(text)) !== null) {
    const relPath = match[1]?.trim();
    const body = match[2] ?? '';
    if (relPath && looksLikeWorkspaceFilePath(relPath)) {
      results.push({ relativePath: relPath, mode: 'replace-file', content: body });
    }
  }
  if (results.length > 0) return results;

  // Pattern 6b: Fenced code block where the first non-empty line is a file path comment (# path/to/file or // path/to/file)
  const fileCommentInFenceRegex =
    /```[a-zA-Z0-9_+-]*\r?\n\s*(?:#|\/\/|\/\*)\s*([-A-Za-z0-9_ ./\\]+\.[A-Za-z0-9]{1,10})(?:\s*\*\/)?\r?\n([\s\S]*?)```/g;
  while ((match = fileCommentInFenceRegex.exec(text)) !== null) {
    const relPath = match[1]?.trim();
    const body = match[2] ?? '';
    if (relPath && looksLikeWorkspaceFilePath(relPath) && !body.includes('# Rest of the code') && !body.includes('// ...')) {
      results.push({ relativePath: relPath, mode: 'replace-file', content: body });
    }
  }

  if (results.length > 0) return results;

  // Pattern 7: Some small instruct models return only one ordinary fenced code block even
  // when asked for a tagged block. It is safe to infer the destination only when the caller
  // supplied exactly one unambiguous workspace target and the response has exactly one
  // non-diff/non-JSON code block.
  const uniqueFallbacks = [...new Set(fallbackPaths.map((p) => p.trim()).filter(looksLikeWorkspaceFilePath))];
  if (uniqueFallbacks.length === 1) {
    const genericBlocks = [...text.matchAll(/```(?!diff\b|json\b|tool_call\b|hexwright-file\b)[a-zA-Z0-9_+-]*\r?\n([\s\S]*?)```/gi)];
    if (genericBlocks.length === 1) {
      results.push({ relativePath: uniqueFallbacks[0]!, mode: 'replace-file', content: genericBlocks[0]![1] ?? '' });
    }
  }

  return results;
}

export class ProviderRegistry {
  private readonly adapters = new Map<string, ProviderAdapter>();

  constructor() {
    this.register(new OpenAICompatibleAdapter('openai-compatible', 'OpenAI-Compatible Chat Completions'));
    this.register(new OpenAICompatibleAdapter('local-server', 'Local OpenAI-Compatible Server'));
    this.register(new OpenAICompatibleAdapter('local-gguf', 'Managed Local GGUF (llama.cpp)'));
    this.register(new AnthropicMessagesAdapter());
    this.register(new CustomExampleProtocolAdapter());
  }

  register(adapter: ProviderAdapter): void {
    this.adapters.set(adapter.protocol, adapter);
  }

  get(protocol: string): ProviderAdapter {
    const adapter = this.adapters.get(protocol);
    if (!adapter) {
      throw new HexwrightError('VALIDATION_ERROR', `No provider adapter registered for protocol "${protocol}".`);
    }
    return adapter;
  }

  listProtocols(): Array<{ protocol: string; displayName: string }> {
    return [...this.adapters.values()].map((a) => ({ protocol: a.protocol, displayName: a.displayName }));
  }
}
