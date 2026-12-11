import { setTimeout as sleep } from 'node:timers/promises';
import logger from './logger.js';

export async function withRetry(fn, {
  attempts = 3,
  baseDelayMs = 1000,
  label = 'operation',
  signal,
  shouldRetry = () => true,
} = {}) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    signal?.throwIfAborted();
    try {
      return await fn();
    } catch (err) {
      signal?.throwIfAborted();
      if (attempt === attempts || !shouldRetry(err)) throw err;

      const delay = baseDelayMs * Math.pow(2, attempt - 1);
      logger.warn(`[retry] ${label} failed (attempt ${attempt}/${attempts}), retrying in ${delay}ms`, {
        error: err.message,
      });
      await sleep(delay, undefined, { signal });
    }
  }
}
