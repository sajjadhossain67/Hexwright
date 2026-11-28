import crypto from 'node:crypto';
import {
  ConnectionTestResult,
  HexwrightError,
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
import { isLoopbackUrl, joinEndpointUrl, withPreResponseRetry } from './http.js';

/**
 * Working reference implementation of a custom wire protocol adapter.
 * Demonstrates adding a third-party wire format (`POST {baseUrl}/generate`)
 * without modifying the editor UI or Malvek agent loop.
 */
export class CustomExampleProtocolAdapter implements ProviderAdapter {
  readonly protocol = 'custom-example';
  readonly displayName = 'Custom Wire Protocol (Example)';

  async listModels(_ctx: ProviderRequestContext): Promise<ModelListResult> {
    return {
      supported: false,
      models: [],
      warning: 'Custom example protocol uses manual model entry.'
    };
  }

  async *chat(request: ProviderChatRequest, ctx: ProviderRequestContext): AsyncGenerator<ProviderStreamEvent> {
    const fetchFn = ctx.fetchImpl ?? fetch;
    const base = ctx.endpointOverride || ctx.profile.baseUrl;
    if (!base) {
      throw new HexwrightError('VALIDATION_ERROR', 'Custom adapter requires a base URL.');
    }
    if (ctx.offlineMode && !isLoopbackUrl(base)) {
      throw new HexwrightError('OFFLINE_BLOCKED', `Offline mode blocks external custom endpoint ${base}.`);
    }

    const url = joinEndpointUrl(base, 'generate');
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...ctx.headers
    };
    if (ctx.apiKey) {
      headers['X-Custom-Token'] = ctx.apiKey;
    }

    const res = await withPreResponseRetry(
      async () => {
        const response = await fetchFn(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: ctx.modelId,
            turns: request.messages.map((m) => ({ speaker: m.role, text: m.content })),
            tools: ctx.profile.capabilities.toolCalls ? request.tools ?? [] : []
          }),
          signal: ctx.signal
        });
        if (!response.ok) {
          throw classifyHttpError(response.status, await response.text().catch(() => ''), ctx.profile.displayName);
        }
        return response;
      },
      {
        maxRetries: 1,
        signal: ctx.signal,
        isRetryable: (err) => err instanceof HexwrightError && err.retryable
      }
    );

    const data = (await res.json()) as {
      output_text?: string;
      tool_invocations?: Array<{ id?: string; name: string; args?: Record<string, unknown> }>;
      metrics?: { in_tokens?: number; out_tokens?: number };
    };

    if (data.output_text) {
      yield { type: 'text_delta', delta: data.output_text };
    }
    for (const inv of data.tool_invocations ?? []) {
      const argsJson = JSON.stringify(inv.args ?? {});
      const parsed = validateToolArguments(argsJson, inv.name);
      yield {
        type: 'tool_call',
        toolCall: {
          id: inv.id ?? `custom_tc_${crypto.randomUUID()}`,
          name: inv.name,
          argumentsJson: argsJson,
          parsedArguments: parsed
        }
      };
    }

    const usage: TokenUsage =
      data.metrics && (data.metrics.in_tokens !== undefined || data.metrics.out_tokens !== undefined)
        ? {
            promptTokens: data.metrics.in_tokens ?? null,
            completionTokens: data.metrics.out_tokens ?? null,
            totalTokens: (data.metrics.in_tokens ?? 0) + (data.metrics.out_tokens ?? 0),
            known: true
          }
        : unknownUsage();
    yield { type: 'usage', usage };
    yield { type: 'done', finishReason: 'stop', usage };
  }

  async testConnection(ctx: ProviderRequestContext): Promise<ConnectionTestResult> {
    const start = Date.now();
    try {
      let sampleText = '';
      let usage = unknownUsage();
      for await (const ev of this.chat({ messages: [{ role: 'user', content: 'Connectivity check. Reply OK.' }] }, ctx)) {
        if (ev.type === 'text_delta') sampleText += ev.delta;
        if (ev.type === 'usage') usage = ev.usage;
      }
      return {
        ok: true,
        latencyMs: Date.now() - start,
        modelResponded: ctx.modelId,
        sampleText: sampleText.trim() || 'OK',
        usage,
        listingSupported: false
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        listingSupported: false,
        error:
          err instanceof HexwrightError
            ? err.toJSON()
            : { code: 'PROVIDER_NETWORK_ERROR', message: String(err), retryable: false }
      };
    }
  }
}
