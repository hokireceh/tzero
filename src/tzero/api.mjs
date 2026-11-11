// Read-only client for the Tzero Testnet public API.
// Every endpoint here was VERIFIED with a real response (see docs/endpoints.md §1.2).
// All GETs are public, no auth header. Do not add endpoints that are not
// verified — mark them unverified and keep them out of this client.
import { API_BASE } from './config.mjs';
import { fetchJson } from './http.mjs';

const JSON_HEADERS = { accept: 'application/json' };

function requireAddress(address, label = 'address') {
  if (typeof address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error(`Invalid ${label}: expected a 0x Ethereum address, got ${String(address)}`);
  }
  return address.toLowerCase();
}

export function apiUrl(path) {
  if (!path.startsWith('/')) throw new Error(`API path must start with '/': ${path}`);
  return `${API_BASE}${path}`;
}

/** GET /api/home — {stats, king, closest[5], top[4], total} */
export async function getHome(fetchFn) {
  const data = await fetchJson(apiUrl('/api/home'), { headers: JSON_HEADERS, fetchFn });
  if (!data || typeof data !== 'object' || !data.stats) {
    throw new Error('Unexpected /api/home shape: missing stats');
  }
  return data;
}

/** GET /api/stats — stats object (same as /api/home.stats) */
export async function getStats(fetchFn) {
  return fetchJson(apiUrl('/api/stats'), { headers: JSON_HEADERS, fetchFn });
}

/** GET /api/feed — {items[40]} of trade/liftoff events */
export async function getFeed(fetchFn) {
  const data = await fetchJson(apiUrl('/api/feed'), { headers: JSON_HEADERS, fetchFn });
  if (!data || !Array.isArray(data.items)) {
    throw new Error('Unexpected /api/feed shape: missing items array');
  }
  return data;
}

/** GET /api/missions/{token} — {mission, trades, topHolders, reserves}.
 *  404 means "Mission not found" (HttpError status 404). */
export async function getMission(token, { fresh = false, fetchFn } = {}) {
  const address = requireAddress(token, 'token');
  const suffix = fresh ? `?fresh=${Date.now()}` : '';
  return fetchJson(apiUrl(`/api/missions/${address}${suffix}`), {
    headers: JSON_HEADERS,
    fetchFn,
  });
}

/** GET /api/missions/{token}/trades?limit=&before= — cursor pagination.
 *  `before` is "<block>:<logIndex>" from the previous page's nextBefore. */
export async function getMissionTrades(token, { limit, before, fetchFn } = {}) {
  const address = requireAddress(token, 'token');
  const params = new URLSearchParams();
  if (limit != null) params.set('limit', String(limit));
  if (before != null) params.set('before', String(before));
  const query = params.toString();
  return fetchJson(apiUrl(`/api/missions/${address}/trades${query ? `?${query}` : ''}`), {
    headers: JSON_HEADERS,
    fetchFn,
  });
}

/** GET /api/missions/{token}/candles?interval= — intervals seen in bundle:
 *  1m, 5m, 15m, 1h, 4h. Response interval is in seconds (1h -> 3600). */
export const CANDLE_INTERVALS = Object.freeze(['1m', '5m', '15m', '1h', '4h']);

export async function getMissionCandles(token, interval = '1h', fetchFn) {
  if (!CANDLE_INTERVALS.includes(interval)) {
    throw new Error(`Unknown candle interval ${interval}; expected one of ${CANDLE_INTERVALS.join(', ')}`);
  }
  const address = requireAddress(token, 'token');
  return fetchJson(apiUrl(`/api/missions/${address}/candles?interval=${interval}`), {
    headers: JSON_HEADERS,
    fetchFn,
  });
}

/**
 * POST /api/rpc — unauthenticated JSON-RPC proxy (verified).
 * Prefer direct RPC (config.RPC_URL) for chain reads; this proxy exists
 * because the frontend's wagmi transport defaults to it.
 */
export async function rpcProxy(method, params = [], fetchFn) {
  const data = await fetchJson(apiUrl('/api/rpc'), {
    method: 'POST',
    headers: { ...JSON_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    fetchFn,
  });
  if (data.error) {
    throw new Error(`RPC proxy error for ${method}: ${JSON.stringify(data.error).slice(0, 300)}`);
  }
  return data.result;
}
