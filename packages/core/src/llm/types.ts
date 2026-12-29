import type { LlmBackend } from "../config/schema.js";

export type MessageRole = "system" | "user" | "assistant" | "tool";

export interface ChatMessage {
  role: MessageRole;
  content: string;
  name?: string | undefined;
  toolCallId?: string | undefined;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  thinkingTokens?: number | undefined;
  cacheReadTokens?: number | undefined;
}

export type LlmProgressEvent =
  | { type: "init"; conversationId?: string | undefined; model?: string | undefined }
  | { type: "tool"; name: string; state?: string | undefined }
  | { type: "responding" }
  | { type: "done"; durationMs?: number | undefined; totalTokens?: number | undefined };

export interface LlmGenerateRequest {
  messages: readonly ChatMessage[];
  model: string;
  cwd?: string | undefined;
  jsonSchema?: Record<string, unknown> | undefined;
  timeoutMs?: number | undefined;
  maxTokens?: number | undefined;
  conversationId?: string | undefined;
  onProgress?: ((event: LlmProgressEvent) => void) | undefined;
}

export interface LlmGenerateResponse {
  text: string;
  structuredOutput?: unknown;
  usage: TokenUsage;
  provider: string;
  model: string;
  conversationId?: string | undefined;
  durationMs?: number | undefined;
}

export interface LLMProvider {
  readonly name: string;
  readonly backend: LlmBackend;
  generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse>;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(sk-[a-zA-Z0-9_-]{12,})\b/g,
  /\b(AIza[0-9A-Za-z_-]{20,})\b/g,
  /\b(gh[pousr]_[0-9A-Za-z]{20,})\b/g,
  /\b(github_pat_[0-9A-Za-z_]{20,})\b/g,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
  /((?:api[_-]?key|token|secret|password)\s*[:=]\s*["']?)[^\s"',}]{8,}/gi,
];

export function redactSecrets(input: string): string {
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, prefix?: string) => {
      if (prefix && (match.toLowerCase().startsWith("bearer ") || /[:=]/.test(prefix))) {
        return `${prefix}[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  return out;
}

export class LlmError extends Error {
  readonly retryable: boolean;

  constructor(message: string, options?: { cause?: unknown; retryable?: boolean }) {
    super(redactSecrets(message), options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "LlmError";
    this.retryable = options?.retryable ?? false;
  }
}

export class AuthError extends LlmError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, { cause: options?.cause, retryable: false });
    this.name = "AuthError";
  }
}

export class RateLimitError extends LlmError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, { cause: options?.cause, retryable: true });
    this.name = "RateLimitError";
  }
}

export class TimeoutError extends LlmError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, { cause: options?.cause, retryable: true });
    this.name = "TimeoutError";
  }
}

export class InvalidResponseError extends LlmError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, { cause: options?.cause, retryable: false });
    this.name = "InvalidResponseError";
  }
}

export class ProviderNotAvailableError extends LlmError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, { cause: options?.cause, retryable: false });
    this.name = "ProviderNotAvailableError";
  }
}

export class UnsupportedProviderError extends LlmError {
  constructor(providerName: string) {
    super(
      `Provider "${providerName}" is not implemented in V1. Supported provider: "antigravity-cli" (agy).`,
      { retryable: false },
    );
    this.name = "UnsupportedProviderError";
  }
}

export function emptyUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}
