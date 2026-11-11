// Liftoff monitor — read-only.
// Polls GET /api/home (closest-to-liftoff) and GET /api/feed, and reports
// missions whose fuel progress crosses a caller-supplied threshold.
// Never trades, never signs. Thresholds come from the caller, never from
// hardcoded financial parameters.
import { POLL_INTERVAL_S } from './config.mjs';
import { getFeed, getHome } from './api.mjs';
import { sleep } from './http.mjs';

/** Pure check: which missions in a /api/home payload are at/above threshold.
 *  `closest` entries carry progressPercent (0-100).
 *  WARNING (verified 2026-11-11): API progress can lag the chain — a mission
 *  shown at ~95% in /api/home was already graduated on-chain
 *  (progressBps 10000). Never decide a timed action on API progress alone;
 *  confirm with on-chain progressBps / curve() first. */
export function missionsNearLiftoff(home, thresholdPercent = 95) {
  if (!home || !Array.isArray(home.closest)) return [];
  return home.closest
    .filter((m) => typeof m.progressPercent === 'number' && m.progressPercent >= thresholdPercent)
    .map((m) => ({
      id: m.id,
      token: m.token,
      symbol: m.symbol,
      name: m.name,
      progressPercent: m.progressPercent,
      mcap: m.mcap,
    }));
}

/** Pure check: is the "king" mission different from the previous one? */
export function kingChanged(previousKing, home) {
  const current = home?.king;
  if (!current) return null;
  if (!previousKing) return { previous: null, current };
  if (previousKing.token !== current.token) return { previous: previousKing, current };
  return null;
}

/**
 * One polling round: fetch home + feed, return a summary.
 * `onEvent` is called with {type, ...} for near-liftoff missions and
 * king changes; it must never throw (errors are collected, not raised).
 */
export async function pollOnce({ thresholdPercent = 95, previousKing = null, onEvent = null } = {}) {
  const [home, feed] = await Promise.all([getHome(), getFeed()]);
  const near = missionsNearLiftoff(home, thresholdPercent);
  const kingChange = kingChanged(previousKing, home);
  const events = [
    ...near.map((m) => ({ type: 'near-liftoff', ...m })),
    ...(kingChange ? [{ type: 'king-changed', ...kingChange }] : []),
  ];
  for (const event of events) {
    try {
      await onEvent?.(event);
    } catch {
      // Alert delivery must never break the monitor loop.
    }
  }
  return {
    home,
    feedItems: feed.items?.length ?? 0,
    near,
    kingChange,
    stats: home.stats,
  };
}

/** Run the monitor until `signal` aborts. Interval defaults to the
 *  frontend's home refetch (20s); pass a larger value to poll slower. */
export async function runMonitor({
  thresholdPercent = 95,
  intervalS = POLL_INTERVAL_S.home,
  onEvent = null,
  signal = null,
} = {}) {
  let previousKing = null;
  for (;;) {
    if (signal?.aborted) return { stopped: true };
    const round = await pollOnce({ thresholdPercent, previousKing, onEvent });
    previousKing = round.home.king ?? previousKing;
    await sleep(intervalS * 1000);
  }
}
