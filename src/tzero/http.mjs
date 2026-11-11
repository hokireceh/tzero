// HTTP helper: timeout + retry with exponential backoff and jitter.
// Honors HTTP 429 and Retry-After. Never hammers an endpoint.
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RETRIES = 3;

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Backoff with full jitter: base * 2^attempt, randomized in [0, cap].
// Exported for unit tests.
export function backoffMs(attempt, baseMs = 500, capMs = 8_000) {
  const exp = Math.min(capMs, baseMs * 2 ** attempt);
  return Math.floor(Math.random() * exp);
}

function retryAfterMs(res, attempt) {
  const raw = res.headers?.get?.('retry-after');
  if (raw != null && raw !== '') {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const date = Date.parse(raw);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  return backoffMs(attempt);
}

export class HttpError extends Error {
  constructor(message, { status, url, retryAfter = null, body = null } = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.url = url;
    this.retryAfter = retryAfter;
    this.body = body;
  }
}

/**
 * fetch with timeout + retries on 429 / 5xx / network errors.
 * Retries are spaced by Retry-After when present, else backoff+jitter.
 * 4xx other than 429 is NOT retried (caller error — e.g. 404 Mission not found).
 */
export async function fetchWithRetry(url, options = {}) {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRetries = DEFAULT_MAX_RETRIES,
    fetchFn = fetch,
    ...fetchOptions
  } = options;
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchFn(url, {
        ...fetchOptions,
        signal: controller.signal,
      });
      if (res.status === 429 || res.status >= 500) {
        const text = await res.text().catch(() => '');
        lastError = new HttpError(
          `${url} answered ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`,
          { status: res.status, url, retryAfter: res.headers?.get?.('retry-after') ?? null, body: text },
        );
        if (attempt < maxRetries) {
          await sleep(retryAfterMs(res, attempt));
          continue;
        }
        throw lastError;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new HttpError(
          `${url} answered ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`,
          { status: res.status, url, body: text },
        );
      }
      return res;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      // Network error / timeout: retry with backoff.
      lastError = err;
      if (attempt < maxRetries) {
        await sleep(backoffMs(attempt));
        continue;
      }
      throw new Error(`fetch failed for ${url}: ${err.message}`);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

export async function fetchJson(url, options = {}) {
  const res = await fetchWithRetry(url, options);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON from ${url}: ${text.slice(0, 200)}`);
  }
}
