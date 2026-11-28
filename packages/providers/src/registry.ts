import { HexwrightError } from '@hexwright/contracts';
import { ProviderAdapter } from './adapter.js';
import { AnthropicMessagesAdapter } from './anthropicAdapter.js';
import { CustomExampleProtocolAdapter } from './customExampleAdapter.js';
import { OpenAICompatibleAdapter } from './openaiAdapter.js';

export interface ParsedTextPatchEdit {
  relativePath: string;
  mode: 'replace-file' | 'unified-diff' | 'search-replace';
  content: string;
  searchReplaces?: Array<{ search: string; replace: string }>;
}

function looksLikeWorkspaceFilePath(candidate: string): boolean {
  const clean = candidate.trim().replace(/^['"`]|['"`]$/g, '');
  if (!clean || clean.length > 220 || clean.includes(' ') || clean.startsWith('http://') || clean.startsWith('https://')) {
    return false;
  }
  return /^(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10}$/.test(clean);
}

/**
 * Parses reviewable patch proposals emitted by text-only models (or when a model replies with code blocks
 * instead of invoking native tools). Supports:
 *  1) ```hexwright-file path="src/foo.ts" ... ```
 *  2) <<<<<<< SEARCH ... ======= ... >>>>>>> REPLACE blocks (Aider / Cursor / Cline format)
 *  3) ### FILE: src/foo.ts (or **src/foo.ts** / `src/foo.ts`:) followed by a fenced code block
 *  4) Fenced code blocks with a file path in the fence info string (```ts src/foo.ts, ```tsx:src/App.tsx, ```js path="a.js")
 *  5) ```diff ... ``` unified diffs with --- a/... and +++ b/... headers
 */
export function parseTextOnlyPatchProposals(text: string): ParsedTextPatchEdit[] {
  const results: ParsedTextPatchEdit[] = [];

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
    /(?:(?:###\s*FILE:\s*|\*\*|`)?([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,10})(?:\*\*|`|:)?\s*\r?\n)?```[^\r\n]*\r?\n<<<<<<<\s*SEARCH\r?\n([\s\S]*?)\r?\n=======\r?\n([\s\S]*?)\r?\n>>>>>>>\s*REPLACE\r?\n```/g;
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
    const segments = rawDiff.split(/(?=^---\s+)/m).filter((s) => s.trim().length > 0);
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
    if (relPath && looksLikeWorkspaceFilePath(relPath)) {
      results.push({ relativePath: relPath, mode: 'replace-file', content: body });
    }
  }
  if (results.length > 0) return results;

  // Pattern 6: Markdown bold/backtick filename immediately preceding a fenced code block (e.g. **`src/foo.ts`**:\n```ts)
  const labelBeforeFenceRegex =
    /(?:^|\r?\n)(?:#{1,4}\s*)?(?:\*\*|`)?([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,10})(?:\*\*|`)?:?\s*\r?\n```[a-zA-Z0-9_+-]*\r?\n([\s\S]*?)```/g;
  while ((match = labelBeforeFenceRegex.exec(text)) !== null) {
    const relPath = match[1]?.trim();
    const body = match[2] ?? '';
    if (relPath && looksLikeWorkspaceFilePath(relPath)) {
      results.push({ relativePath: relPath, mode: 'replace-file', content: body });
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
