import crypto from 'node:crypto';
import {
  ConnectionTestResult,
  HexwrightError,
  ModelDescriptor,
  ProviderStreamEvent,
  TokenUsage
} from '@hexwright/contracts';
import {
  classifyHttpError,
  ModelListResult,
  ProviderAdapter,
  ProviderChatRequest,
  ProviderRequestContext,
  unknownUsage,
  validateToolArguments
} from './adapter.js';
import { isLoopbackUrl, joinEndpointUrl, parseSseStream, withPreResponseRetry } from './http.js';

export class OpenAICompatibleAdapter implements ProviderAdapter {
  readonly protocol: string;
  readonly displayName: string;

  constructor(protocol = 'openai-compatible', displayName = 'OpenAI-Compatible Chat Completions') {
    this.protocol = protocol;
    this.displayName = displayName;
  }

  private resolveBaseUrl(ctx: ProviderRequestContext): string {
    const base = ctx.endpointOverride || ctx.profile.baseUrl;
    if (!base) {
      throw new HexwrightError('VALIDATION_ERROR', `Provider "${ctx.profile.displayName}" has no base URL configured.`);
    }
    if (ctx.offlineMode && !isLoopbackUrl(base)) {
      throw new HexwrightError(
        'OFFLINE_BLOCKED',
        `Offline mode is enabled. Refusing to send request to non-local endpoint ${base}.`
      );
    }
    return base;
  }

  private buildHeaders(ctx: ProviderRequestContext): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...ctx.headers
    };
    if (ctx.apiKey && !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) {
      headers['Authorization'] = `Bearer ${ctx.apiKey}`;
    }
    return headers;
  }

  private normalizeMessageText(content: unknown): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (!part || typeof part !== 'object') return '';
        const record = part as Record<string, unknown>;
        return typeof record.text === 'string'
          ? record.text
          : typeof record.content === 'string'
            ? record.content
            : '';
      })
      .filter(Boolean)
      .join('\n');
  }

  private normalizeToolArguments(raw: unknown, toolName: string): { json: string; parsed: Record<string, unknown> } {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return { json: JSON.stringify(raw), parsed: raw as Record<string, unknown> };
    }
    const json = typeof raw === 'string' ? raw : '{}';
    return { json, parsed: validateToolArguments(json, toolName) };
  }

  async listModels(ctx: ProviderRequestContext): Promise<ModelListResult> {
    if (!ctx.profile.capabilities.modelListing) {
      return { supported: false, models: [], warning: 'Model listing disabled in profile capabilities.' };
    }
    const fetchFn = ctx.fetchImpl ?? fetch;
    const baseUrl = this.resolveBaseUrl(ctx);
    const url = joinEndpointUrl(baseUrl, 'models');
    try {
      const res = await fetchFn(url, {
        method: 'GET',
        headers: this.buildHeaders(ctx),
        signal: ctx.signal
      });
      if (!res.ok) {
        return {
          supported: false,
          models: [],
          warning: `Model discovery returned HTTP ${res.status}; enter model ID manually.`
        };
      }
      const json = (await res.json()) as { data?: Array<{ id?: string; owned_by?: string }> };
      const models: ModelDescriptor[] = (json.data ?? [])
        .filter((m): m is { id: string; owned_by?: string } => typeof m?.id === 'string' && m.id.length > 0)
        .map((m) => ({ id: m.id, ownedBy: m.owned_by }));
      return { supported: true, models };
    } catch (error) {
      return {
        supported: false,
        models: [],
        warning: `Model discovery unavailable (${error instanceof Error ? error.message : String(error)}); enter model ID manually.`
      };
    }
  }

  async *chat(request: ProviderChatRequest, ctx: ProviderRequestContext): AsyncGenerator<ProviderStreamEvent> {
    const fetchFn = ctx.fetchImpl ?? fetch;
    const baseUrl = this.resolveBaseUrl(ctx);
    const url = joinEndpointUrl(baseUrl, 'chat/completions');
    const shouldStream = ctx.profile.capabilities.streaming;

    const payload: Record<string, unknown> = {
      model: ctx.modelId,
      stream: shouldStream,
      messages: request.messages.map((m) => {
        if (m.role === 'tool') {
          return {
            role: 'tool',
            tool_call_id: m.toolCallId ?? 'tool_call',
            content: m.content
          };
        }
        if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
          return {
            role: 'assistant',
            content: m.content || null,
            tool_calls: m.toolCalls.map((tc) => ({
              id: tc.id,
              type: 'function',
              function: { name: tc.name, arguments: tc.argumentsJson }
            }))
          };
        }
        if (m.role === 'user' && m.images && m.images.length > 0) {
          if (ctx.profile.capabilities.imageInput) {
            return {
              role: 'user',
              content: [
                { type: 'text', text: m.content },
                ...m.images.map((img) => ({
                  type: 'image_url',
                  image_url: { url: `data:${img.mimeType};base64,${img.dataBase64}` }
                }))
              ]
            };
          }
          const omitted = m.images.map((i) => i.name || i.mimeType).join(', ');
          return {
            role: 'user',
            content: `${m.content}\n\n[Note: ${m.images.length} image attachment(s) omitted (${omitted}) because profile "${ctx.profile.displayName}" is configured as text-only.]`
          };
        }
        return { role: m.role, content: m.content };
      })
    };

    if (shouldStream && ctx.profile.capabilities.usageReporting) {
      payload.stream_options = { include_usage: true };
    }
    if (request.temperature !== undefined) payload.temperature = request.temperature;
    if (request.maxTokens !== undefined) payload.max_tokens = request.maxTokens;
    if (ctx.profile.capabilities.toolCalls && request.tools && request.tools.length > 0) {
      payload.tools = request.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters
        }
      }));
      payload.tool_choice = 'auto';
    }

    const response = await withPreResponseRetry(
      async () => {
        let res: Response;
        try {
          res = await fetchFn(url, {
            method: 'POST',
            headers: this.buildHeaders(ctx),
            body: JSON.stringify(payload),
            signal: ctx.signal
          });
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') throw err;
          if (ctx.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
          throw new HexwrightError(
            'PROVIDER_NETWORK_ERROR',
            `Network request to ${url} failed: ${err instanceof Error ? err.message : String(err)}`,
            { retryable: true, cause: err }
          );
        }
        if (!res.ok) {
          const errBody = await res.text().catch(() => '');
          throw classifyHttpError(res.status, errBody, ctx.profile.displayName);
        }
        return res;
      },
      {
        // Local runtimes commonly drop the listener briefly while loading or evicting a
        // model. Give them enough time to recover without making hosted failures sluggish.
        maxRetries: ctx.profile.isLocal ? 5 : 2,
        baseDelayMs: ctx.profile.isLocal ? 500 : 250,
        signal: ctx.signal,
        isRetryable: (err) => err instanceof HexwrightError && err.retryable
      }
    );

    if (!shouldStream) {
      const json = (await response.json()) as {
        choices?: Array<{
          finish_reason?: string;
          message?: {
            content?: unknown;
            reasoning_content?: string | null;
            tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: unknown } }>;
            function_call?: { name?: string; arguments?: unknown };
          };
        }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      };
      const choice = json.choices?.[0];
      if (!choice) {
        throw new HexwrightError('PROVIDER_PROTOCOL_ERROR', 'Response contained no choices.');
      }
      const responseText = this.normalizeMessageText(choice.message?.content);
      if (responseText) {
        yield { type: 'text_delta', delta: responseText };
      }
      const responseToolCalls = [...(choice.message?.tool_calls ?? [])];
      if (choice.message?.function_call) {
        responseToolCalls.push({ id: `legacy_fc_${crypto.randomUUID()}`, function: choice.message.function_call });
      }
      for (const tc of responseToolCalls) {
        const name = tc.function?.name ?? '';
        const normalizedArgs = this.normalizeToolArguments(tc.function?.arguments, name);
        yield {
          type: 'tool_call',
          toolCall: {
            id: tc.id ?? `tc_${crypto.randomUUID()}`,
            name,
            argumentsJson: normalizedArgs.json,
            parsedArguments: normalizedArgs.parsed
          }
        };
      }
      const usage = this.extractUsage(json.usage);
      yield { type: 'usage', usage };
      yield { type: 'done', finishReason: choice.finish_reason ?? 'stop', usage };
      return;
    }

    if (!response.body) {
      throw new HexwrightError('PROVIDER_PROTOCOL_ERROR', 'Streaming response had no readable body.');
    }

    const partialTools = new Map<number, { id: string; name: string; args: string }>();
    let finalUsage: TokenUsage = unknownUsage();
    let finishReason = 'stop';
    let sawDone = false;

    try {
      for await (const sse of parseSseStream(response.body, ctx.signal)) {
        if (sse.data === '[DONE]') {
          sawDone = true;
          break;
        }
        let chunk: {
          choices?: Array<{
            finish_reason?: string | null;
            delta?: {
              content?: unknown;
              reasoning_content?: string | null;
              function_call?: { name?: string; arguments?: string };
              tool_calls?: Array<{
                index?: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
          }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
        };
        try {
          chunk = JSON.parse(sse.data);
        } catch {
          continue;
        }

        if (chunk.usage) {
          finalUsage = this.extractUsage(chunk.usage);
          yield { type: 'usage', usage: finalUsage };
        }

        const choice = chunk.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) {
          finishReason = choice.finish_reason;
        }
        const delta = choice.delta;
        const deltaText = this.normalizeMessageText(delta?.content);
        if (deltaText) {
          yield { type: 'text_delta', delta: deltaText };
        }
        if (delta?.tool_calls) {
          for (const tcDelta of delta.tool_calls) {
            const idx = tcDelta.index ?? 0;
            const existing = partialTools.get(idx) ?? {
              id: tcDelta.id ?? `tc_${crypto.randomUUID()}`,
              name: '',
              args: ''
            };
            if (tcDelta.id) existing.id = tcDelta.id;
            if (tcDelta.function?.name) existing.name += tcDelta.function.name;
            if (tcDelta.function?.arguments) existing.args += tcDelta.function.arguments;
            partialTools.set(idx, existing);

            yield {
              type: 'tool_call_delta',
              index: idx,
              id: existing.id,
              name: tcDelta.function?.name,
              argumentsDelta: tcDelta.function?.arguments ?? ''
            };
          }
        }
        if (delta?.function_call) {
          const idx = -1;
          const existing = partialTools.get(idx) ?? {
            id: `legacy_fc_${crypto.randomUUID()}`,
            name: '',
            args: ''
          };
          if (delta.function_call.name) existing.name += delta.function_call.name;
          if (delta.function_call.arguments) existing.args += delta.function_call.arguments;
          partialTools.set(idx, existing);
        }
      }
    } catch (err) {
      if (ctx.signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        throw err;
      }
      throw new HexwrightError(
        'PROVIDER_STREAM_INTERRUPTED',
        `Stream interrupted before completion: ${err instanceof Error ? err.message : String(err)}`,
        { retryable: false, cause: err }
      );
    }

    if (!sawDone && finishReason === 'stop' && partialTools.size === 0) {
      // Some OpenAI-compatible servers omit [DONE] at EOF after sending finish_reason; if neither was seen, verify cleanly
    }

    for (const [, tool] of [...partialTools.entries()].sort((a, b) => a[0] - b[0])) {
      const parsed = validateToolArguments(tool.args, tool.name);
      yield {
        type: 'tool_call',
        toolCall: {
          id: tool.id,
          name: tool.name,
          argumentsJson: tool.args,
          parsedArguments: parsed
        }
      };
    }

    yield { type: 'done', finishReason, usage: finalUsage };
  }

  async testConnection(ctx: ProviderRequestContext): Promise<ConnectionTestResult> {
    const start = Date.now();
    try {
      const modelList = await this.listModels(ctx);
      let sampleText = '';
      let usage: TokenUsage = unknownUsage();
      for await (const ev of this.chat(
        {
          messages: [{ role: 'user', content: 'Connectivity check. Reply with OK.' }],
          maxTokens: 16,
          temperature: 0
        },
        ctx
      )) {
        if (ev.type === 'text_delta') sampleText += ev.delta;
        if (ev.type === 'usage') usage = ev.usage;
        if (ev.type === 'done' && ev.usage) usage = ev.usage;
      }
      return {
        ok: true,
        latencyMs: Date.now() - start,
        modelResponded: ctx.modelId,
        sampleText: sampleText.trim() || '(empty response)',
        usage,
        discoveredModels: modelList.models,
        listingSupported: modelList.supported
      };
    } catch (err) {
      const typed =
        err instanceof HexwrightError
          ? err.toJSON()
          : {
              code: 'PROVIDER_NETWORK_ERROR' as const,
              message: err instanceof Error ? err.message : String(err),
              retryable: false
            };
      return {
        ok: false,
        latencyMs: Date.now() - start,
        listingSupported: false,
        error: typed
      };
    }
  }

  private extractUsage(raw?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  }): TokenUsage {
    if (!raw || (raw.prompt_tokens === undefined && raw.completion_tokens === undefined && raw.total_tokens === undefined)) {
      return unknownUsage();
    }
    return {
      promptTokens: raw.prompt_tokens ?? null,
      completionTokens: raw.completion_tokens ?? null,
      totalTokens: raw.total_tokens ?? null,
      known: true
    };
  }
}
