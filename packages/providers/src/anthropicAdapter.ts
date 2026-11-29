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

export class AnthropicMessagesAdapter implements ProviderAdapter {
  readonly protocol = 'anthropic-messages';
  readonly displayName = 'Anthropic Messages API';

  private resolveBaseUrl(ctx: ProviderRequestContext): string {
    const base = ctx.endpointOverride || ctx.profile.baseUrl || 'https://api.anthropic.com/v1';
    if (ctx.offlineMode && !isLoopbackUrl(base)) {
      throw new HexwrightError(
        'OFFLINE_BLOCKED',
        `Offline mode is enabled. Refusing to contact external Anthropic endpoint ${base}.`
      );
    }
    return base;
  }

  private buildHeaders(ctx: ProviderRequestContext): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...ctx.headers
    };
    if (ctx.apiKey && !Object.keys(headers).some((k) => k.toLowerCase() === 'x-api-key')) {
      headers['x-api-key'] = ctx.apiKey;
    }
    return headers;
  }

  async listModels(ctx: ProviderRequestContext): Promise<ModelListResult> {
    if (!ctx.profile.capabilities.modelListing) {
      return { supported: false, models: [], warning: 'Model listing disabled in profile capabilities.' };
    }
    const fetchFn = ctx.fetchImpl ?? fetch;
    const url = joinEndpointUrl(this.resolveBaseUrl(ctx), 'models');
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
          warning: `Anthropic model listing returned HTTP ${res.status}; enter model ID manually.`
        };
      }
      const json = (await res.json()) as { data?: Array<{ id?: string; display_name?: string }> };
      const models: ModelDescriptor[] = (json.data ?? [])
        .filter((m): m is { id: string; display_name?: string } => typeof m?.id === 'string')
        .map((m) => ({ id: m.id, label: m.display_name }));
      return { supported: true, models };
    } catch (err) {
      return {
        supported: false,
        models: [],
        warning: `Model discovery unavailable (${err instanceof Error ? err.message : String(err)}); enter model ID manually.`
      };
    }
  }

  async *chat(request: ProviderChatRequest, ctx: ProviderRequestContext): AsyncGenerator<ProviderStreamEvent> {
    const fetchFn = ctx.fetchImpl ?? fetch;
    const url = joinEndpointUrl(this.resolveBaseUrl(ctx), 'messages');
    const shouldStream = ctx.profile.capabilities.streaming;

    const systemParts: string[] = [];
    const anthropicMessages: Array<{ role: 'user' | 'assistant'; content: unknown }> = [];

    for (const msg of request.messages) {
      if (msg.role === 'system') {
        systemParts.push(msg.content);
        continue;
      }
      if (msg.role === 'tool') {
        anthropicMessages.push({
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: msg.toolCallId ?? 'tool_use',
              content: msg.content
            }
          ]
        });
        continue;
      }
      if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
        const blocks: Array<Record<string, unknown>> = [];
        if (msg.content) blocks.push({ type: 'text', text: msg.content });
        for (const tc of msg.toolCalls) {
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: tc.parsedArguments ?? validateToolArguments(tc.argumentsJson, tc.name)
          });
        }
        anthropicMessages.push({ role: 'assistant', content: blocks });
        continue;
      }
      if (msg.role === 'user' && msg.images && msg.images.length > 0) {
        if (ctx.profile.capabilities.imageInput) {
          anthropicMessages.push({
            role: 'user',
            content: [
              ...msg.images.map((img) => ({
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: img.mimeType,
                  data: img.dataBase64
                }
              })),
              { type: 'text', text: msg.content }
            ]
          });
        } else {
          const omitted = msg.images.map((i) => i.name || i.mimeType).join(', ');
          anthropicMessages.push({
            role: 'user',
            content: `${msg.content}\n\n[Note: ${msg.images.length} image attachment(s) omitted (${omitted}) because profile "${ctx.profile.displayName}" is configured as text-only.]`
          });
        }
        continue;
      }
      anthropicMessages.push({ role: msg.role, content: msg.content });
    }

    const payload: Record<string, unknown> = {
      model: ctx.modelId,
      max_tokens: request.maxTokens ?? 4096,
      stream: shouldStream,
      messages: anthropicMessages
    };
    if (systemParts.length > 0) payload.system = systemParts.join('\n\n');
    if (request.temperature !== undefined) payload.temperature = request.temperature;
    if (ctx.profile.capabilities.toolCalls && request.tools && request.tools.length > 0) {
      payload.tools = request.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters
      }));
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
        maxRetries: ctx.profile.isLocal ? 5 : 2,
        baseDelayMs: ctx.profile.isLocal ? 500 : 250,
        signal: ctx.signal,
        isRetryable: (err) => err instanceof HexwrightError && err.retryable
      }
    );

    if (!shouldStream) {
      const json = (await response.json()) as {
        stop_reason?: string;
        content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      for (const block of json.content ?? []) {
        if (block.type === 'text' && block.text) {
          yield { type: 'text_delta', delta: block.text };
        } else if (block.type === 'tool_use' && block.name) {
          const argsJson = JSON.stringify(block.input ?? {});
          yield {
            type: 'tool_call',
            toolCall: {
              id: block.id ?? `tu_${crypto.randomUUID()}`,
              name: block.name,
              argumentsJson: argsJson,
              parsedArguments: block.input ?? {}
            }
          };
        }
      }
      const usage = this.extractUsage(json.usage);
      yield { type: 'usage', usage };
      yield { type: 'done', finishReason: json.stop_reason ?? 'end_turn', usage };
      return;
    }

    if (!response.body) {
      throw new HexwrightError('PROVIDER_PROTOCOL_ERROR', 'Anthropic streaming response had no readable body.');
    }

    const activeBlocks = new Map<number, { type: string; id?: string; name?: string; inputJson: string }>();
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    let finishReason = 'end_turn';

    try {
      for await (const sse of parseSseStream(response.body, ctx.signal)) {
        let ev: Record<string, unknown>;
        try {
          ev = JSON.parse(sse.data) as Record<string, unknown>;
        } catch {
          continue;
        }
        const evType = (ev.type as string) || sse.event;

        if (evType === 'message_start') {
          const msg = ev.message as { usage?: { input_tokens?: number } } | undefined;
          if (msg?.usage?.input_tokens !== undefined) {
            inputTokens = msg.usage.input_tokens;
          }
        } else if (evType === 'content_block_start') {
          const idx = Number(ev.index ?? 0);
          const block = ev.content_block as { type?: string; id?: string; name?: string; text?: string } | undefined;
          activeBlocks.set(idx, {
            type: block?.type ?? 'text',
            id: block?.id,
            name: block?.name,
            inputJson: ''
          });
          if (block?.type === 'text' && block.text) {
            yield { type: 'text_delta', delta: block.text };
          }
        } else if (evType === 'content_block_delta') {
          const idx = Number(ev.index ?? 0);
          const delta = ev.delta as { type?: string; text?: string; partial_json?: string } | undefined;
          const block = activeBlocks.get(idx);
          if (delta?.type === 'text_delta' && delta.text) {
            yield { type: 'text_delta', delta: delta.text };
          } else if (delta?.type === 'input_json_delta' && delta.partial_json && block) {
            block.inputJson += delta.partial_json;
            yield {
              type: 'tool_call_delta',
              index: idx,
              id: block.id,
              name: block.name,
              argumentsDelta: delta.partial_json
            };
          }
        } else if (evType === 'content_block_stop') {
          const idx = Number(ev.index ?? 0);
          const block = activeBlocks.get(idx);
          if (block && block.type === 'tool_use' && block.name) {
            const parsed = validateToolArguments(block.inputJson || '{}', block.name);
            yield {
              type: 'tool_call',
              toolCall: {
                id: block.id ?? `tu_${crypto.randomUUID()}`,
                name: block.name,
                argumentsJson: block.inputJson || '{}',
                parsedArguments: parsed
              }
            };
          }
          activeBlocks.delete(idx);
        } else if (evType === 'message_delta') {
          const delta = ev.delta as { stop_reason?: string } | undefined;
          const usage = ev.usage as { output_tokens?: number } | undefined;
          if (delta?.stop_reason) finishReason = delta.stop_reason;
          if (usage?.output_tokens !== undefined) outputTokens = usage.output_tokens;
        } else if (evType === 'error') {
          const errObj = ev.error as { message?: string } | undefined;
          throw new HexwrightError('PROVIDER_PROTOCOL_ERROR', errObj?.message ?? 'Anthropic stream error');
        }
      }
    } catch (err) {
      if (ctx.signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) throw err;
      if (err instanceof HexwrightError) throw err;
      throw new HexwrightError(
        'PROVIDER_STREAM_INTERRUPTED',
        `Anthropic stream interrupted: ${err instanceof Error ? err.message : String(err)}`,
        { retryable: false, cause: err }
      );
    }

    const usage: TokenUsage =
      inputTokens !== null || outputTokens !== null
        ? {
            promptTokens: inputTokens,
            completionTokens: outputTokens,
            totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0),
            known: true
          }
        : unknownUsage();
    yield { type: 'usage', usage };
    yield { type: 'done', finishReason, usage };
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

  private extractUsage(raw?: { input_tokens?: number; output_tokens?: number }): TokenUsage {
    if (!raw || (raw.input_tokens === undefined && raw.output_tokens === undefined)) {
      return unknownUsage();
    }
    return {
      promptTokens: raw.input_tokens ?? null,
      completionTokens: raw.output_tokens ?? null,
      totalTokens: (raw.input_tokens ?? 0) + (raw.output_tokens ?? 0),
      known: true
    };
  }
}
