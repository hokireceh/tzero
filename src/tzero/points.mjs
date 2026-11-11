// Points Season 0 — read-only client.
// Data is PROVISIONAL (API returns provisional: true); never present points
// as final. All endpoints verified with real responses (docs/endpoints.md §1.2).
import { API_BASE, POINTS } from './config.mjs';
import { fetchJson } from './http.mjs';

const JSON_HEADERS = { accept: 'application/json' };

function requireAddress(address, label = 'address') {
  if (typeof address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error(`Invalid ${label}: expected a 0x Ethereum address, got ${String(address)}`);
  }
  return address.toLowerCase();
}

export { POINTS };

/** GET /api/points/stats — {status, season, wallets, eligibleWallets,
 *  totalPoints, threshold, asOf, attributionPending, signal:{open, announceUrl}} */
export async function getPointsStats(fetchFn) {
  return fetchJson(`${API_BASE}/api/points/stats`, { headers: JSON_HEADERS, fetchFn });
}

/** GET /api/points/leaderboard?limit=&cursor= — cursor pagination via nextCursor. */
export async function getPointsLeaderboard({ limit, cursor, fetchFn } = {}) {
  const params = new URLSearchParams();
  if (limit != null) params.set('limit', String(limit));
  if (cursor != null) params.set('cursor', String(cursor));
  const query = params.toString();
  return fetchJson(`${API_BASE}/api/points/leaderboard${query ? `?${query}` : ''}`, {
    headers: JSON_HEADERS,
    fetchFn,
  });
}

/** GET /api/points/{address} — points + actions for one wallet.
 *  The client lowercases the address (as the frontend does). */
export async function getPointsFor(address, fetchFn) {
  const lower = requireAddress(address, 'address');
  const data = await fetchJson(`${API_BASE}/api/points/${lower}`, {
    headers: JSON_HEADERS,
    fetchFn,
  });
  return { ...data, provisional: data.provisional !== false };
}

export function isEligible(pointsData) {
  if (!pointsData || typeof pointsData !== 'object') return false;
  if (typeof pointsData.eligible === 'boolean') return pointsData.eligible;
  return (pointsData.total ?? 0) >= POINTS.eligibilityThreshold;
}
