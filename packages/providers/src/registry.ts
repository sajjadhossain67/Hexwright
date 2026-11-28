import { HexwrightError } from '@hexwright/contracts';
import { ProviderAdapter } from './adapter.js';
import { AnthropicMessagesAdapter } from './anthropicAdapter.js';
import { CustomExampleProtocolAdapter } from './customExampleAdapter.js';
import { OpenAICompatibleAdapter } from './openaiAdapter.js';

export interface ParsedTextPatchEdit {
  relativePath: string;
  mode: 'replace-file' | 'unified-diff';
  content: string;
}

/**
 * Parses reviewable patch proposals emitted by text-only models (when native tool calling is unavailable).
 * Supports:
 *  1) ```hexwright-file path="src/foo.ts" ... ```
 *  2) ### FILE: src/foo.ts followed by a fenced code block
 *  3) ```diff ... ``` unified diffs with --- a/... and +++ b/... headers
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

  // Pattern 2: ### FILE: path/to/file.ts followed by fenced code block
  if (results.length === 0) {
    const headingRegex = /###\s*FILE:\s*([^\r\n]+)\r?\n```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)```/g;
    while ((match = headingRegex.exec(text)) !== null) {
      const relPath = match[1]?.trim().replace(/^`|`$/g, '');
      const body = match[2] ?? '';
      if (relPath) {
        results.push({ relativePath: relPath, mode: 'replace-file', content: body });
      }
    }
  }

  // Pattern 3: ```diff unified diff blocks
  if (results.length === 0) {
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
