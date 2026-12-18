import { setTimeout as delay } from 'node:timers/promises';

const MAX_ATTEMPTS = 4;
const MAX_WAIT_MS = 30_000;

// For idempotent requests only: a request that timed out may still have taken effect.
export async function withRetry<T>(request: () => Promise<T>, initialWaitMs = 1000): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await request();
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS || !isTransient(error)) throw error;
      await delay(Math.min(MAX_WAIT_MS, Math.max(retryAfterMs(error), initialWaitMs * 2 ** (attempt - 1))));
    }
  }
}

export function httpStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const candidate = error as { code?: unknown; status?: unknown; response?: { status?: unknown } };
  for (const value of [candidate.status, candidate.response?.status, candidate.code]) {
    const status = Number(value);
    if (Number.isInteger(status) && status >= 100 && status <= 599) return status;
  }
  return undefined;
}

function isTransient(error: unknown): boolean {
  const status = httpStatus(error);
  if (status !== undefined) return status === 408 || status === 429 || status >= 500;
  if (!(error instanceof Error)) return false;
  const code = String((error as { code?: unknown }).code ?? (error.cause as { code?: unknown } | undefined)?.code ?? '');
  return error.name === 'TimeoutError' || error.message === 'fetch failed'
    || /^(?:EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|UND_ERR_\w+)$/.test(code);
}

function retryAfterMs(error: unknown): number {
  const value = (error as { retryAfterMs?: unknown }).retryAfterMs;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}
