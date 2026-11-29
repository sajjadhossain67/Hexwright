import {
  ChatMessage,
  ConnectionTestResult,
  HexwrightError,
  ModelDescriptor,
  ProviderProfile,
  ProviderStreamEvent,
  TokenUsage,
  ToolDefinition
} from '@hexwright/contracts';

export interface ProviderRequestContext {
  profile: ProviderProfile;
  modelId: string;
  apiKey: string | null;
  headers: Record<string, string>;
  endpointOverride?: string;
  offlineMode?: boolean;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface ProviderChatRequest {
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  temperature?: number;
  maxTokens?: number;
}

export interface ModelListResult {
  supported: boolean;
  models: ModelDescriptor[];
  warning?: string;
}

export interface ProviderAdapter {
  readonly protocol: string;
  readonly displayName: string;
  listModels(ctx: ProviderRequestContext): Promise<ModelListResult>;
  chat(request: ProviderChatRequest, ctx: ProviderRequestContext): AsyncGenerator<ProviderStreamEvent>;
  testConnection(ctx: ProviderRequestContext): Promise<ConnectionTestResult>;
}

export function unknownUsage(): TokenUsage {
  return {
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    known: false
  };
}

export function classifyHttpError(status: number, bodyText: string, providerLabel: string): HexwrightError {
  const snippet = bodyText.slice(0, 400).trim();
  if (status === 401 || status === 403) {
    return new HexwrightError(
      'PROVIDER_AUTH_ERROR',
      `${providerLabel} rejected authentication (HTTP ${status}). Verify your API key and headers.${snippet ? ` Details: ${snippet}` : ''}`,
      { statusCode: status, retryable: false }
    );
  }
  if (status === 429) {
    return new HexwrightError(
      'PROVIDER_RATE_LIMIT',
      `${providerLabel} rate limit exceeded (HTTP 429).${snippet ? ` Details: ${snippet}` : ''}`,
      { statusCode: status, retryable: true }
    );
  }
  if (status === 400 && /context|token|too long|maximum/i.test(snippet)) {
    return new HexwrightError(
      'PROVIDER_CONTEXT_OVERFLOW',
      `${providerLabel} rejected the request due to context length limits (HTTP 400). ${snippet}`,
      { statusCode: status, retryable: false }
    );
  }
  if (status >= 500) {
    return new HexwrightError(
      'PROVIDER_NETWORK_ERROR',
      `${providerLabel} server error (HTTP ${status}).${snippet ? ` Details: ${snippet}` : ''}`,
      { statusCode: status, retryable: true }
    );
  }
  return new HexwrightError(
    'PROVIDER_PROTOCOL_ERROR',
    `${providerLabel} returned HTTP ${status}.${snippet ? ` Details: ${snippet}` : ''}`,
    { statusCode: status, retryable: false }
  );
}

export function validateToolArguments(rawJson: string, toolName: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    let normalized = rawJson.trim();
    const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)```$/i.exec(normalized);
    if (fenced) normalized = fenced[1]?.trim() ?? '';
    // A number of otherwise OpenAI-compatible local servers leave a trailing comma
    // before a closing object/array. Repair only that unambiguous JSON defect.
    normalized = normalized.replace(/,\s*([}\]])/g, '$1');
    parsed = normalized.length === 0 ? {} : JSON.parse(normalized);
  } catch (err) {
    throw new HexwrightError(
      'PROVIDER_PROTOCOL_ERROR',
      `Model emitted malformed JSON arguments for tool "${toolName}": ${err instanceof Error ? err.message : String(err)}`,
      { retryable: false }
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HexwrightError(
      'PROVIDER_PROTOCOL_ERROR',
      `Model emitted non-object arguments for tool "${toolName}".`,
      { retryable: false }
    );
  }
  return parsed as Record<string, unknown>;
}
