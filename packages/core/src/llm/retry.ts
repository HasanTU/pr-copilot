import { LlmError } from "./types.js";

export interface RetryOptions {
  maxRetries?: number | undefined;
  initialDelayMs?: number | undefined;
  maxDelayMs?: number | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  onRetry?: ((error: LlmError, attempt: number, delayMs: number) => void) | undefined;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export async function withRetry<T>(
  operation: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? 2;
  const initialDelayMs = options.initialDelayMs ?? 500;
  const maxDelayMs = options.maxDelayMs ?? 4_000;
  const sleep = options.sleep ?? defaultSleep;

  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (err) {
      const retryable = err instanceof LlmError && err.retryable;
      if (!retryable || attempt >= maxRetries) {
        throw err;
      }
      const delay = Math.min(maxDelayMs, initialDelayMs * 2 ** attempt);
      attempt += 1;
      options.onRetry?.(err, attempt, delay);
      await sleep(delay);
    }
  }
}
