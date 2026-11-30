import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HexwrightError, ProviderProfile } from '@hexwright/contracts';
import {
  extractTextEmbeddedToolCalls,
  joinEndpointUrl,
  parseTextOnlyPatchProposals,
  ProviderRegistry
} from '@hexwright/providers';

function makeProfile(overrides: Partial<ProviderProfile>): ProviderProfile {
  return {
    id: 'prov_test',
    displayName: 'Test Provider',
    protocol: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:0/v1',
    modelId: 'test-model',
    apiKeyRef: null,
    hasApiKey: false,
    headers: [],
    capabilities: {
      streaming: true,
      toolCalls: true,
      modelListing: true,
      contextSize: 32768,
      usageReporting: true
    },
    isLocal: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides
  };
}

describe('Provider adapters conformance', () => {
  let server: http.Server;
  let baseOrigin = '';
  let retryCounter = 0;

  beforeAll(async () => {
    server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      const url = req.url ?? '/';

      // Auth check route
      if (url.startsWith('/auth-fail/')) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
        return;
      }

      // Transient 503 then success route
      if (url === '/retry-once/v1/chat/completions') {
        retryCounter++;
        if (retryCounter === 1) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Temporary overload' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Recovered after retry' } }]
          })
        );
        return;
      }

      // Mid-stream disconnect route
      if (url === '/drop-stream/v1/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Partial chunk ' } }] })}\n\n`);
        setTimeout(() => req.socket.destroy(), 30);
        return;
      }

      // OpenAI-compatible with custom URL prefix & no /models endpoint
      if (url === '/custom/prefix/v1/models') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Listing not implemented' }));
        return;
      }

      if (url === '/custom/prefix/v1/chat/completions') {
        expect(req.headers['x-custom-tenant']).toBe('hex-tenant');
        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello from custom prefix!' } }] })}\n\n`
          );
          if (Array.isArray(body.tools) && body.tools.length > 0) {
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"pa' } }]
                    }
                  }
                ]
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [{ index: 0, function: { arguments: 'th":"README.md"}' } }]
                    }
                  }
                ]
              })}\n\n`
            );
          }
          res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'stop', delta: {} }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Non-streaming OK' } }],
              usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
            })
          );
        }
        return;
      }

      // Anthropic Messages API route (with custom prefix)
      if (url === '/anthropic-gw/v1/messages') {
        expect(req.headers['x-api-key']).toBe('ant-secret-key');
        expect(req.headers['anthropic-version']).toBe('2023-06-01');
        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 12 } } })}\n\n`);
          res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Anthropic stream OK' } })}\n\n`);
          res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
          res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu_1', name: 'read_file' } })}\n\n`);
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"a.ts"}' } })}\n\n`);
          res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}\n\n`);
          res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } })}\n\n`);
          res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: 'Anthropic JSON OK' }],
              usage: { input_tokens: 8, output_tokens: 5 }
            })
          );
        }
        return;
      }

      // Custom third-party wire protocol example route
      if (url === '/custom-wire/generate') {
        expect(req.headers['x-custom-token']).toBe('custom-tok');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            output_text: 'Custom wire protocol response',
            metrics: { in_tokens: 7, out_tokens: 6 }
          })
        );
        return;
      }

      res.writeHead(404);
      res.end('Not Found');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (typeof addr === 'object' && addr) {
      baseOrigin = `http://127.0.0.1:${addr.port}`;
    }
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('preserves custom URL prefixes, Azure-style query strings, and avoids doubling full endpoint paths', () => {
    expect(joinEndpointUrl('https://gw.corp.io/ai/team-a/v1', 'chat/completions')).toBe(
      'https://gw.corp.io/ai/team-a/v1/chat/completions'
    );
    expect(joinEndpointUrl('https://gw.corp.io/ai/team-a/v1/', '/models')).toBe(
      'https://gw.corp.io/ai/team-a/v1/models'
    );
    expect(
      joinEndpointUrl(
        'https://my-res.openai.azure.com/openai/deployments/gpt4?api-version=2024-10-21',
        'chat/completions'
      )
    ).toBe('https://my-res.openai.azure.com/openai/deployments/gpt4/chat/completions?api-version=2024-10-21');
    expect(joinEndpointUrl('https://openrouter.ai/api/v1/chat/completions', 'chat/completions')).toBe(
      'https://openrouter.ai/api/v1/chat/completions'
    );
    expect(joinEndpointUrl('https://openrouter.ai/api/v1/chat/completions', 'models')).toBe(
      'https://openrouter.ai/api/v1/models'
    );
  });

  it('handles OpenAI-compatible streaming, streamed tool calls, missing /models, and unknown usage', async () => {
    const registry = new ProviderRegistry();
    const adapter = registry.get('openai-compatible');
    const profile = makeProfile({ baseUrl: `${baseOrigin}/custom/prefix/v1`, modelId: 'manual-model-v1' });
    const ctx = {
      profile,
      modelId: 'manual-model-v1',
      apiKey: null,
      headers: { 'X-Custom-Tenant': 'hex-tenant' }
    };

    const listRes = await adapter.listModels(ctx);
    expect(listRes.supported).toBe(false);

    let text = '';
    const toolCalls: string[] = [];
    let usageKnown: boolean | undefined;
    for await (const ev of adapter.chat(
      {
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 'read_file', description: 'read', parameters: { type: 'object' } }]
      },
      ctx
    )) {
      if (ev.type === 'text_delta') text += ev.delta;
      if (ev.type === 'tool_call') toolCalls.push(`${ev.toolCall.name}:${JSON.stringify(ev.toolCall.parsedArguments)}`);
      if (ev.type === 'done') usageKnown = ev.usage?.known;
    }
    expect(text).toBe('Hello from custom prefix!');
    expect(toolCalls).toEqual(['read_file:{"path":"README.md"}']);
    expect(usageKnown).toBe(false);
  });

  it('handles OpenAI-compatible non-streaming mode with usage', async () => {
    const registry = new ProviderRegistry();
    const adapter = registry.get('openai-compatible');
    const profile = makeProfile({
      baseUrl: `${baseOrigin}/custom/prefix/v1`,
      capabilities: { streaming: false, toolCalls: false, modelListing: false, contextSize: 8192, usageReporting: true }
    });
    const result = await adapter.testConnection({
      profile,
      modelId: 'manual-model-v1',
      apiKey: null,
      headers: { 'X-Custom-Tenant': 'hex-tenant' }
    });
    expect(result.ok).toBe(true);
    expect(result.sampleText).toBe('Non-streaming OK');
    expect(result.usage?.totalTokens).toBe(14);
  });

  it('classifies invalid credentials as PROVIDER_AUTH_ERROR without retrying', async () => {
    const registry = new ProviderRegistry();
    const adapter = registry.get('openai-compatible');
    const profile = makeProfile({ baseUrl: `${baseOrigin}/auth-fail/v1` });
    const result = await adapter.testConnection({
      profile,
      modelId: 'm',
      apiKey: 'bad-key',
      headers: {}
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('PROVIDER_AUTH_ERROR');
  });

  it('retries transient pre-response 503 errors with bounded backoff', async () => {
    retryCounter = 0;
    const registry = new ProviderRegistry();
    const adapter = registry.get('openai-compatible');
    const profile = makeProfile({
      baseUrl: `${baseOrigin}/retry-once/v1`,
      capabilities: { streaming: false, toolCalls: false, modelListing: false, contextSize: 8192, usageReporting: false }
    });
    let text = '';
    for await (const ev of adapter.chat({ messages: [{ role: 'user', content: 'ping' }] }, { profile, modelId: 'm', apiKey: null, headers: {} })) {
      if (ev.type === 'text_delta') text += ev.delta;
    }
    expect(retryCounter).toBe(2);
    expect(text).toBe('Recovered after retry');
  });

  it('preserves partial output and throws PROVIDER_STREAM_INTERRUPTED on mid-stream disconnect', async () => {
    const registry = new ProviderRegistry();
    const adapter = registry.get('openai-compatible');
    const profile = makeProfile({ baseUrl: `${baseOrigin}/drop-stream/v1` });
    let partial = '';
    let caught: unknown;
    try {
      for await (const ev of adapter.chat({ messages: [{ role: 'user', content: 'stream' }] }, { profile, modelId: 'm', apiKey: null, headers: {} })) {
        if (ev.type === 'text_delta') partial += ev.delta;
      }
    } catch (err) {
      caught = err;
    }
    expect(partial).toBe('Partial chunk ');
    expect(caught).toBeInstanceOf(HexwrightError);
    expect((caught as HexwrightError).code).toBe('PROVIDER_STREAM_INTERRUPTED');
  });

  it('supports Anthropic Messages streaming and tool_use blocks', async () => {
    const registry = new ProviderRegistry();
    const adapter = registry.get('anthropic-messages');
    const profile = makeProfile({
      protocol: 'anthropic-messages',
      baseUrl: `${baseOrigin}/anthropic-gw/v1`,
      modelId: 'claude-test'
    });
    let text = '';
    let toolName = '';
    let totalTokens: number | null = null;
    for await (const ev of adapter.chat(
      { messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }] },
      { profile, modelId: 'claude-test', apiKey: 'ant-secret-key', headers: {} }
    )) {
      if (ev.type === 'text_delta') text += ev.delta;
      if (ev.type === 'tool_call') toolName = ev.toolCall.name;
      if (ev.type === 'usage') totalTokens = ev.usage.totalTokens;
    }
    expect(text).toBe('Anthropic stream OK');
    expect(toolName).toBe('read_file');
    expect(totalTokens).toBe(21);
  });

  it('supports plugging in custom third-party wire protocols without touching core/editor', async () => {
    const registry = new ProviderRegistry();
    const adapter = registry.get('custom-example');
    const profile = makeProfile({
      protocol: 'custom-example',
      baseUrl: `${baseOrigin}/custom-wire`,
      modelId: 'custom-1'
    });
    const res = await adapter.testConnection({
      profile,
      modelId: 'custom-1',
      apiKey: 'custom-tok',
      headers: {}
    });
    expect(res.ok).toBe(true);
    expect(res.sampleText).toBe('Custom wire protocol response');
    expect(res.usage?.totalTokens).toBe(13);
  });

  it('blocks non-loopback external providers when offlineMode is true', async () => {
    const registry = new ProviderRegistry();
    const adapter = registry.get('openai-compatible');
    const profile = makeProfile({ baseUrl: 'https://api.openai.com/v1', isLocal: false });
    await expect(async () => {
      for await (const _ of adapter.chat(
        { messages: [{ role: 'user', content: 'hello' }] },
        { profile, modelId: 'gpt-4o', apiKey: 'sk-test', headers: {}, offlineMode: true }
      )) {
        // should throw before request
      }
    }).rejects.toMatchObject({ code: 'OFFLINE_BLOCKED' });
  });

  it('parses text-only patch proposals for models without native tool calls', () => {
    const sample = `Here is the fix:\n\`\`\`hexwright-file path="src/math.ts"\nexport const add = (a: number, b: number) => a + b;\n\`\`\``;
    const edits = parseTextOnlyPatchProposals(sample);
    expect(edits).toHaveLength(1);
    expect(edits[0]?.relativePath).toBe('src/math.ts');
    expect(edits[0]?.content).toContain('a + b');

    // Also supports SEARCH / REPLACE blocks (Aider/Cursor/Cline style)
    const srSample = [
      '**src/calc.ts**',
      '```ts',
      '<<<<<<< SEARCH',
      'return a + b;',
      '=======',
      'return a - b;',
      '>>>>>>> REPLACE',
      '```'
    ].join('\n');
    const srEdits = parseTextOnlyPatchProposals(srSample);
    expect(srEdits).toHaveLength(1);
    expect(srEdits[0]?.mode).toBe('search-replace');
    expect(srEdits[0]?.relativePath).toBe('src/calc.ts');
    expect(srEdits[0]?.searchReplaces?.[0]?.replace).toBe('return a - b;');

    // Also supports fenced language + filename info strings (```ts src/util.ts)
    const infoSample = '```ts src/util.ts\nexport const ok = true;\n```';
    const infoEdits = parseTextOnlyPatchProposals(infoSample);
    expect(infoEdits).toHaveLength(1);
    expect(infoEdits[0]?.relativePath).toBe('src/util.ts');
    expect(infoEdits[0]?.content).toContain('export const ok = true;');

    // A single untagged code block can target one explicitly referenced file.
    const inferred = parseTextOnlyPatchProposals('```ts\nexport const inferred = true;\n```', ['src/only-target.ts']);
    expect(inferred).toEqual([
      expect.objectContaining({ relativePath: 'src/only-target.ts', content: expect.stringContaining('inferred') })
    ]);
    expect(parseTextOnlyPatchProposals('```ts\nconst ambiguous = true;\n```', ['src/a.ts', 'src/b.ts'])).toEqual([]);

    const deleted = parseTextOnlyPatchProposals(
      '<tool_call>{"name":"delete_file","arguments":{"path":"src/obsolete.ts"}}</tool_call>'
    );
    expect(deleted).toEqual([
      expect.objectContaining({ relativePath: 'src/obsolete.ts', kind: 'delete', content: '' })
    ]);

    const extensionless = parseTextOnlyPatchProposals('```dockerfile Dockerfile\nFROM node:22\n```');
    expect(extensionless[0]?.relativePath).toBe('Dockerfile');

    // Multi-file unified diff parsing
    const multiDiffText = `\`\`\`diff
diff --git a/backend/views.py b/backend/views.py
--- a/backend/views.py
+++ b/backend/views.py
@@ -1,3 +1,3 @@
-def old(): pass
+def new(): pass
diff --git a/frontend/App.tsx b/frontend/App.tsx
--- a/frontend/App.tsx
+++ b/frontend/App.tsx
@@ -1,3 +1,3 @@
-export const A = 1;
+export const A = 2;
\`\`\``;
    const multiDiffEdits = parseTextOnlyPatchProposals(multiDiffText);
    expect(multiDiffEdits).toHaveLength(2);
    expect(multiDiffEdits[0]?.relativePath).toBe('backend/views.py');
    expect(multiDiffEdits[1]?.relativePath).toBe('frontend/App.tsx');

    // Code block with leading file path comment
    const commentedBlockText = `\`\`\`python
# kraken pay backend/accounts/views.py
from django.http import HttpResponse

def health(request):
    return HttpResponse("ok")
\`\`\``;
    const commentedEdits = parseTextOnlyPatchProposals(commentedBlockText);
    expect(commentedEdits).toHaveLength(1);
    expect(commentedEdits[0]?.relativePath).toBe('kraken pay backend/accounts/views.py');
    expect(commentedEdits[0]?.content).toContain('def health');

    // Tool call followed directly by conversational prose
    const toolCallWithProse = '{"name": "read_file", "arguments": {"path": "kraken pay backend/accounts/views.py"}}The provided code snippet is a Django application...';
    const parsedTools = extractTextEmbeddedToolCalls(toolCallWithProse);
    expect(parsedTools).toHaveLength(1);
    expect(parsedTools[0]?.name).toBe('read_file');
    expect(parsedTools[0]?.parsedArguments?.path).toBe('kraken pay backend/accounts/views.py');
  });

  it('normalizes legacy OpenAI function calls, object arguments, and array text content', async () => {
    const profile = makeProfile({
      capabilities: { text: true, streaming: false, toolCalls: true, imageInput: false, modelListing: false, contextSize: 8192, usageReporting: false }
    });
    const fakeFetch: typeof fetch = async () => new Response(
      JSON.stringify({
        choices: [{
          finish_reason: 'function_call',
          message: {
            content: [{ type: 'text', text: 'Inspecting the file.' }],
            function_call: { name: 'read_file', arguments: { path: 'src/app.ts' } }
          }
        }]
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
    const events = [];
    for await (const event of new ProviderRegistry().get('openai-compatible').chat(
      { messages: [{ role: 'user', content: 'Inspect' }] },
      { profile, modelId: profile.modelId, apiKey: null, headers: {}, fetchImpl: fakeFetch }
    )) events.push(event);

    expect(events).toContainEqual({ type: 'text_delta', delta: 'Inspecting the file.' });
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_call',
      toolCall: expect.objectContaining({ name: 'read_file', parsedArguments: { path: 'src/app.ts' } })
    }));
  });

  it('enforces multimodal imageInput capability matrix on OpenAI and Anthropic adapters with safe text-only fallback', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      capturedBodies.push(parsed);
      if (url.includes('/messages')) {
        return new Response(
          JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'OK' }], usage: { input_tokens: 1, output_tokens: 1 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const registry = new ProviderRegistry();
    const img = { name: 'ui.png', mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' };

    // 1. OpenAI with imageInput: true -> sends multimodal image_url block
    const oaVision = makeProfile({
      capabilities: { text: true, streaming: false, toolCalls: true, imageInput: true, modelListing: false, contextSize: 32768, usageReporting: true }
    });
    for await (const _ of registry.get('openai-compatible').chat(
      { messages: [{ role: 'user', content: 'Check screenshot', images: [img] }] },
      { profile: oaVision, modelId: 'gpt-4o', apiKey: 'k', headers: {}, fetchImpl: fakeFetch }
    )) {}
    const oaVisionMsg = (capturedBodies[0]!.messages as Array<{ content: unknown }>)[0]!;
    expect(Array.isArray(oaVisionMsg.content)).toBe(true);
    expect(JSON.stringify(oaVisionMsg.content)).toContain('data:image/png;base64,iVBORw0KGgo=');

    // 2. OpenAI with imageInput: false -> strips binary image and adds text-only notice
    const oaTextOnly = makeProfile({
      capabilities: { text: true, streaming: false, toolCalls: false, imageInput: false, modelListing: false, contextSize: 8192, usageReporting: false }
    });
    for await (const _ of registry.get('openai-compatible').chat(
      { messages: [{ role: 'user', content: 'Check screenshot', images: [img] }] },
      { profile: oaTextOnly, modelId: 'qwen-local', headers: {}, fetchImpl: fakeFetch }
    )) {}
    const oaTextMsg = (capturedBodies[1]!.messages as Array<{ content: unknown }>)[0]!;
    expect(typeof oaTextMsg.content).toBe('string');
    expect(String(oaTextMsg.content)).toContain('text-only');
    expect(String(oaTextMsg.content)).not.toContain('iVBORw0KGgo=');

    // 3. Anthropic with imageInput: true -> sends native Anthropic base64 image block
    const antVision = makeProfile({
      protocol: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:9999/v1',
      capabilities: { text: true, streaming: false, toolCalls: true, imageInput: true, modelListing: false, contextSize: 32768, usageReporting: true }
    });
    for await (const _ of registry.get('anthropic-messages').chat(
      { messages: [{ role: 'user', content: 'Inspect layout', images: [img] }] },
      { profile: antVision, modelId: 'claude-sonnet', apiKey: 'k', headers: {}, fetchImpl: fakeFetch }
    )) {}
    const antVisionMsg = (capturedBodies[2]!.messages as Array<{ content: unknown }>)[0]!;
    expect(Array.isArray(antVisionMsg.content)).toBe(true);
    expect(JSON.stringify(antVisionMsg.content)).toContain('"type":"image"');
    expect(JSON.stringify(antVisionMsg.content)).toContain('"media_type":"image/png"');
  });
});
