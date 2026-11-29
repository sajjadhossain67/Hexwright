import { z } from 'zod';

export const CONTRACT_VERSION = '1.0.0' as const;

export const ThemeModeSchema = z.enum(['glass-dark', 'glass-light']);
export type ThemeMode = z.infer<typeof ThemeModeSchema>;

export const BrandingConfigSchema = z.object({
  ideName: z.string().min(1).max(64).default('Hexwright'),
  agentName: z.string().min(1).max(64).default('Malvek')
});
export type BrandingConfig = z.infer<typeof BrandingConfigSchema>;

export const AppPreferencesSchema = z.object({
  theme: ThemeModeSchema.default('glass-dark'),
  highContrast: z.boolean().default(false),
  vimMode: z.boolean().default(false),
  fontSize: z.number().int().min(11).max(24).default(13),
  tabSize: z.number().int().min(2).max(8).default(2),
  wordWrap: z.boolean().default(false),
  offlineMode: z.boolean().default(false),
  branding: BrandingConfigSchema.default({ ideName: 'Hexwright', agentName: 'Malvek' }),
  defaultProviderProfileId: z.string().nullable().default(null),
  defaultModelId: z.string().nullable().default(null),
  inlineProviderProfileId: z.string().nullable().default(null),
  inlineModelId: z.string().nullable().default(null),
  defaultApprovalMode: z.enum(['read-only', 'review-before-apply', 'workspace-automation']).default('workspace-automation'),
  defaultInstructions: z.string().default(''),
  historyRetentionDays: z.number().int().min(1).max(3650).default(90)
});
export type AppPreferences = z.infer<typeof AppPreferencesSchema>;

export const ErrorCodeSchema = z.enum([
  'VALIDATION_ERROR',
  'PATH_OUTSIDE_WORKSPACE',
  'FILE_NOT_FOUND',
  'FILE_CONFLICT',
  'PROVIDER_AUTH_ERROR',
  'PROVIDER_RATE_LIMIT',
  'PROVIDER_NETWORK_ERROR',
  'PROVIDER_PROTOCOL_ERROR',
  'PROVIDER_CONTEXT_OVERFLOW',
  'PROVIDER_STREAM_INTERRUPTED',
  'LOCAL_RUNTIME_UNAVAILABLE',
  'LOCAL_RUNTIME_OOM',
  'LOCAL_RUNTIME_START_FAILED',
  'OFFLINE_BLOCKED',
  'APPROVAL_DENIED',
  'RUNNER_UNAVAILABLE',
  'RUN_CANCELLED',
  'GIT_ERROR',
  'STORAGE_ERROR',
  'INTERNAL_ERROR'
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const TypedErrorSchema = z.object({
  code: ErrorCodeSchema,
  message: z.string(),
  details: z.record(z.unknown()).optional(),
  retryable: z.boolean().default(false),
  statusCode: z.number().int().optional()
});
export type TypedError = z.infer<typeof TypedErrorSchema>;

export class HexwrightError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly statusCode?: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message: string,
    opts?: { retryable?: boolean; statusCode?: number; details?: Record<string, unknown>; cause?: unknown }
  ) {
    super(message);
    this.name = 'HexwrightError';
    this.code = code;
    this.retryable = opts?.retryable ?? false;
    this.statusCode = opts?.statusCode;
    this.details = opts?.details;
    if (opts?.cause !== undefined) {
      this.cause = opts.cause;
    }
  }

  toJSON(): TypedError {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      statusCode: this.statusCode,
      details: this.details
    };
  }
}
