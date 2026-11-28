# Adding a Custom Wire Protocol Adapter

Hexwright isolates provider wire protocols behind the typed `ProviderAdapter` interface in `packages/providers/src/adapter.ts`. Neither the editor UI nor the Malvek agent loop contains protocol-specific branching.

## Interface Contract

```ts
export interface ProviderAdapter {
  readonly protocol: string;
  readonly displayName: string;
  listModels(ctx: ProviderRequestContext): Promise<ModelListResult>;
  chat(request: ProviderChatRequest, ctx: ProviderRequestContext): AsyncGenerator<ProviderStreamEvent>;
  testConnection(ctx: ProviderRequestContext): Promise<ConnectionTestResult>;
}
```

## Working Reference Implementation

See `packages/providers/src/customExampleAdapter.ts` (`CustomExampleProtocolAdapter`):

- Preserves arbitrary custom URL prefixes via `joinEndpointUrl(baseUrl, 'generate')`.
- Enforces strict offline mode (`isLoopbackUrl`) before issuing any request.
- Uses `withPreResponseRetry` for bounded exponential backoff on transient pre-response failures.
- Normalizes text output, tool invocations (validated via `validateToolArguments`), usage (`unknownUsage()` when omitted), and typed errors (`classifyHttpError`) into `ProviderStreamEvent`.
- Registers cleanly in `ProviderRegistry` (`registry.register(new MyCustomAdapter())`) with zero changes to `packages/core` or `apps/workbench`.
