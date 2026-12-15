/**
 * Fault-tolerance primitives for local inference reliability:
 * - Error classification (distinguishes transient network/503 drops from permanent OOM/400/abort)
 * - Abort-aware exponential backoff retries
 * - Lightweight Circuit Breaker to stop storming an offline/restarting oMLX instance
 */

export function isAbortError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (err instanceof Error) {
    return err.name === 'AbortError' || /\babort(?:ed)?\b/i.test(err.message);
  }
  return false;
}

/**
 * Determines whether an inference/network error is transient and worth retrying.
 * Never retries aborts, client 4xx config errors, unsupported model architectures, or oMLX OOM rejections.
 */
export function isRetryableError(err: unknown): boolean {
  if (isAbortError(err)) return false;
  const msg = err instanceof Error ? err.message : String(err);
  const lower = msg.toLowerCase();

  // Never retry permanent memory-ceiling or unsupported-model rejections from oMLX
  if (
    lower.includes('does not fit under the dynamic memory ceiling') ||
    lower.includes('not supported for stt') ||
    lower.includes('model not found') ||
    lower.includes('unavailable after a previous load failure')
  ) {
    return false;
  }

  // Never retry 400 / 401 / 403 / 404 / 422
  const httpMatch = /http\s+(\d{3})/i.exec(msg);
  if (httpMatch) {
    const code = Number(httpMatch[1]);
    if (code === 408 || code === 429 || (code >= 500 && code <= 599)) {
      return true;
    }
    return false;
  }

  // Network disconnects, fetch failures, timeouts, ECONNRESET are retryable
  if (
    err instanceof TypeError ||
    lower.includes('failed to fetch') ||
    lower.includes('network') ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('econnreset') ||
    lower.includes('socket')
  ) {
    return true;
  }

  return false;
}

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  onRetry?: (attempt: number, err: Error, delayMs: number) => void;
}

export async function retryWithBackoff<T>(
  fn: (attempt: number) => Promise<T>,
  opts: RetryOptions = {}
): Promise<T> {
  const maxRetries = opts.maxRetries ?? 2;
  const baseDelayMs = opts.baseDelayMs ?? 250;
  const maxDelayMs = opts.maxDelayMs ?? 2500;

  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (opts.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt >= maxRetries || !isRetryableError(err) || opts.signal?.aborted) {
        throw err;
      }
      const jitter = Math.round(Math.random() * 80);
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt + jitter);
      opts.onRetry?.(attempt + 1, err instanceof Error ? err : new Error(String(err)), delay);
      await abortableSleep(delay, opts.signal);
    }
  }
  throw lastErr;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export type CircuitState = 'closed' | 'open' | 'half-open';

export class CircuitBreaker {
  private failures = 0;
  private openedAt = 0;
  private state: CircuitState = 'closed';

  constructor(
    private readonly failureThreshold = 4,
    private readonly cooldownMs = 5000
  ) {}

  getState(now = Date.now()): CircuitState {
    if (this.state === 'open' && now - this.openedAt >= this.cooldownMs) {
      this.state = 'half-open';
    }
    return this.state;
  }

  canAttempt(now = Date.now()): boolean {
    const s = this.getState(now);
    return s === 'closed' || s === 'half-open';
  }

  getRemainingCooldownMs(now = Date.now()): number {
    if (this.getState(now) !== 'open') return 0;
    return Math.max(0, this.cooldownMs - (now - this.openedAt));
  }

  recordSuccess(): void {
    this.failures = 0;
    this.openedAt = 0;
    this.state = 'closed';
  }

  recordFailure(now = Date.now()): void {
    this.failures += 1;
    if (this.failures >= this.failureThreshold || this.state === 'half-open') {
      this.state = 'open';
      this.openedAt = now;
    }
  }

  reset(): void {
    this.failures = 0;
    this.openedAt = 0;
    this.state = 'closed';
  }
}
