import { z } from 'zod';
import { TypedErrorSchema } from './common.js';

export const ProviderProtocolSchema = z.enum([
  'openai-compatible',
  'anthropic-messages',
  'local-server',
  'local-gguf',
  'custom-example'
]);
export type ProviderProtocol = z.infer<typeof ProviderProtocolSchema>;

export const ProviderCapabilitiesSchema = z.object({
  text: z.boolean().default(true),
  streaming: z.boolean().default(true),
  toolCalls: z.boolean().default(true),
  imageInput: z.boolean().default(false),
  modelListing: z.boolean().default(true),
  contextSize: z.number().int().min(1024).max(2000000).default(32768),
  usageReporting: z.boolean().default(true)
});
export type ProviderCapabilities = z.infer<typeof ProviderCapabilitiesSchema>;

export const ProviderHeaderSchema = z.object({
  name: z.string().min(1),
  value: z.string().optional(),
  secretRef: z.string().nullable().optional(),
  isSecret: z.boolean().default(false)
});
export type ProviderHeader = z.infer<typeof ProviderHeaderSchema>;

export const LocalGgufConfigSchema = z.object({
  runtimeBinaryPath: z.string().default(''),
  modelFilePath: z.string().default(''),
  contextSize: z.number().int().min(512).max(131072).default(8192),
  preferGpu: z.boolean().default(true),
  gpuLayers: z.number().int().min(0).max(999).default(99),
  threads: z.number().int().min(1).max(128).default(4),
  port: z.number().int().min(1024).max(65535).default(0)
});
export type LocalGgufConfig = z.infer<typeof LocalGgufConfigSchema>;

export const ProviderProfileSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1).max(120),
  protocol: ProviderProtocolSchema,
  baseUrl: z.string().default(''),
  modelId: z.string().min(1),
  apiKeyRef: z.string().nullable().default(null),
  hasApiKey: z.boolean().default(false),
  headers: z.array(ProviderHeaderSchema).default([]),
  capabilities: ProviderCapabilitiesSchema.default({}),
  isLocal: z.boolean().default(false),
  localGguf: LocalGgufConfigSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type ProviderProfile = z.infer<typeof ProviderProfileSchema>;

export const ProviderProfileInputSchema = z.object({
  id: z.string().optional(),
  displayName: z.string().min(1).max(120),
  protocol: ProviderProtocolSchema,
  baseUrl: z.string().default(''),
  modelId: z.string().min(1),
  apiKey: z.string().optional(),
  clearApiKey: z.boolean().optional(),
  headers: z.array(
    z.object({
      name: z.string().min(1),
      value: z.string().optional(),
      secretRef: z.string().nullable().optional(),
      isSecret: z.boolean().default(false)
    })
  ).default([]),
  capabilities: ProviderCapabilitiesSchema.partial().optional(),
  isLocal: z.boolean().optional(),
  localGguf: LocalGgufConfigSchema.partial().optional()
});
export type ProviderProfileInput = z.infer<typeof ProviderProfileInputSchema>;

export const ModelDescriptorSchema = z.object({
  id: z.string().min(1),
  label: z.string().optional(),
  ownedBy: z.string().optional(),
  contextSize: z.number().int().optional()
});
export type ModelDescriptor = z.infer<typeof ModelDescriptorSchema>;

export const ToolParameterSchema = z.record(z.unknown());

export const ToolDefinitionSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  parameters: ToolParameterSchema
});
export type ToolDefinition = z.infer<typeof ToolDefinitionSchema>;

export const ToolCallRequestSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  argumentsJson: z.string(),
  parsedArguments: z.record(z.unknown()).optional()
});
export type ToolCallRequest = z.infer<typeof ToolCallRequestSchema>;

export const ImageAttachmentSchema = z.object({
  name: z.string().optional(),
  mimeType: z.string().min(1),
  dataBase64: z.string().min(1)
});
export type ImageAttachment = z.infer<typeof ImageAttachmentSchema>;

export const ChatMessageSchema = z.object({
  role: z.enum(['system', 'user', 'assistant', 'tool']),
  content: z.string(),
  images: z.array(ImageAttachmentSchema).optional(),
  toolCallId: z.string().optional(),
  toolName: z.string().optional(),
  toolCalls: z.array(ToolCallRequestSchema).optional()
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const TokenUsageSchema = z.object({
  promptTokens: z.number().int().nullable(),
  completionTokens: z.number().int().nullable(),
  totalTokens: z.number().int().nullable(),
  known: z.boolean()
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

export const ProviderStreamEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text_delta'), delta: z.string() }),
  z.object({ type: z.literal('tool_call_delta'), index: z.number().int(), id: z.string().optional(), name: z.string().optional(), argumentsDelta: z.string() }),
  z.object({ type: z.literal('tool_call'), toolCall: ToolCallRequestSchema }),
  z.object({ type: z.literal('usage'), usage: TokenUsageSchema }),
  z.object({ type: z.literal('done'), finishReason: z.string().default('stop'), usage: TokenUsageSchema.optional() }),
  z.object({ type: z.literal('error'), error: TypedErrorSchema })
]);
export type ProviderStreamEvent = z.infer<typeof ProviderStreamEventSchema>;

export const ConnectionTestResultSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number().nonnegative(),
  modelResponded: z.string().optional(),
  sampleText: z.string().optional(),
  usage: TokenUsageSchema.optional(),
  discoveredModels: z.array(ModelDescriptorSchema).optional(),
  listingSupported: z.boolean().default(false),
  error: TypedErrorSchema.optional()
});
export type ConnectionTestResult = z.infer<typeof ConnectionTestResultSchema>;

export const LocalRuntimeStatusSchema = z.object({
  state: z.enum(['stopped', 'starting', 'loading', 'ready', 'error']),
  profileId: z.string().nullable().default(null),
  runtimeBinaryPath: z.string().nullable().default(null),
  modelFilePath: z.string().nullable().default(null),
  endpointUrl: z.string().nullable().default(null),
  pid: z.number().int().nullable().default(null),
  progressPercent: z.number().min(0).max(100).default(0),
  usingCpuFallback: z.boolean().default(false),
  gpuLayers: z.number().int().default(0),
  contextSize: z.number().int().default(8192),
  lastError: z.string().nullable().default(null),
  logs: z.array(z.string()).default([])
});
export type LocalRuntimeStatus = z.infer<typeof LocalRuntimeStatusSchema>;
