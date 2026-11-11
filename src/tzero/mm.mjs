// Market-maker monitor logic — pure, testable helpers. No network here,
// and NO transaction code anywhere in this module: the MM monitor is
// READ-ONLY (dry-run only). It watches our own GB tokens and logs what a
// market maker WOULD do: buy dips, sell rallies, pause on thin volume,
// stop when the token goes quiet.
//
// Rules (proposed 2026-11-11, user approval pending for live trading):
//   - budget 0.02 ETH per token; buy dips >=10% below the 1h high,
//     sell rallies >=10% above the 1h low
//   - only while the token has >=5 trades/hour — below that, MM pauses
//   - stop for a token after 2h with no trades; remaining inventory is
//     sold back to ETH (when live trading is approved)
//   - P&L is tracked per token (see src/tzero/sniper.mjs positionPnl for
//     the shared math shape; MM positions use the same fields)
import { ethers } from 'ethers';

export const MM_DEFAULTS = Object.freeze({
  dipPct: 10, // buy when last close is >=10% below the 1h high
  rallyPct: 10, // sell when last close is >=10% above the 1h low
  minTradesPerHour: 5,
  stopAfterNoTradesMin: 120, // 2h with no trades -> MM stopped for this token
  budgetEth: '0.02',
});

/**
 * Trades in the last hour. Trades shape (from /api/missions/{token}/trades):
 * {timestamp (seconds), ...}. Returns {count, lastTradeMs|null}.
 */
export function tradesLastHour(trades, nowMs) {
  const cutoff = nowMs - 3600 * 1000;
  let count = 0;
  let lastTradeMs = null;
  for (const t of trades ?? []) {
    const tsMs = Number(t?.timestamp ?? 0) * 1000;
    if (!Number.isFinite(tsMs) || tsMs <= 0) continue;
    if (tsMs > cutoff) {
      count += 1;
      if (lastTradeMs === null || tsMs > lastTradeMs) lastTradeMs = tsMs;
    } else if (lastTradeMs === null || tsMs > lastTradeMs) {
      // Track the most recent trade overall for the "no trades for 2h" rule.
      lastTradeMs = tsMs;
    }
  }
  return { count, lastTradeMs };
}

/** 1h high / low / last close from 1h candles [{time, open, high, low, close}]. */
export function candleRange(candles) {
  const list = (candles ?? []).filter(
    (c) => Number.isFinite(Number(c?.high)) && Number.isFinite(Number(c?.low)) && Number.isFinite(Number(c?.close)),
  );
  if (list.length === 0) return null;
  let high = -Infinity;
  let low = Infinity;
  for (const c of list) {
    high = Math.max(high, Number(c.high));
    low = Math.min(low, Number(c.low));
  }
  return { high, low, lastClose: Number(list[list.length - 1].close), count: list.length };
}

/**
 * MM signal for one token at `nowMs`. Returns
 * {signal, reason, dipPct, rallyPct, high, low, lastClose,
 *  tradesLastHour, lastTradeAgeMin}.
 * Signals: 'would-buy' | 'would-sell' | 'hold' | 'paused' | 'stopped' | 'no-data'.
 * Rule order: stopped (2h quiet) -> paused (<5 trades/h) -> dip -> rally -> hold.
 */
export function signalFor({ candles, trades, nowMs, config = {} }) {
  const cfg = { ...MM_DEFAULTS, ...config };
  const { count, lastTradeMs } = tradesLastHour(trades, nowMs);
  const lastTradeAgeMin = lastTradeMs === null ? null : (nowMs - lastTradeMs) / 60000;
  const range = candleRange(candles);
  const base = { tradesLastHour: count, lastTradeAgeMin, dipPct: null, rallyPct: null, high: null, low: null, lastClose: null };

  if (lastTradeMs === null || lastTradeAgeMin >= cfg.stopAfterNoTradesMin) {
    return {
      ...base,
      signal: 'stopped',
      reason: lastTradeMs === null
        ? 'no trades seen — MM stopped for this token'
        : `no trades for ${Math.round(lastTradeAgeMin)} min (>= ${cfg.stopAfterNoTradesMin} min) — MM stopped for this token`,
    };
  }
  if (count < cfg.minTradesPerHour) {
    return { ...base, signal: 'paused', reason: `volume ${count} trades/h < ${cfg.minTradesPerHour} — MM paused` };
  }
  if (!range) {
    return { ...base, signal: 'no-data', reason: 'no usable 1h candles — cannot price a dip/rally' };
  }
  const dipPct = range.high > 0 ? ((range.high - range.lastClose) / range.high) * 100 : 0;
  const rallyPct = range.low > 0 ? ((range.lastClose - range.low) / range.low) * 100 : 0;
  const out = { ...base, dipPct, rallyPct, high: range.high, low: range.low, lastClose: range.lastClose };
  if (dipPct >= cfg.dipPct) {
    return { ...out, signal: 'would-buy', reason: `dip ${dipPct.toFixed(1)}% below 1h high (>= ${cfg.dipPct}%) — would buy` };
  }
  if (rallyPct >= cfg.rallyPct) {
    return { ...out, signal: 'would-sell', reason: `rally ${rallyPct.toFixed(1)}% above 1h low (>= ${cfg.rallyPct}%) — would sell` };
  }
  return { ...out, signal: 'hold', reason: `no dip/rally >= ${cfg.dipPct}% (dip ${dipPct.toFixed(1)}%, rally ${rallyPct.toFixed(1)}%) — hold` };
}

/** Watchlist entries from GB state: all missions incl. done ones. */
export function watchlistFromGb(gbState) {
  const out = [];
  const seen = new Set();
  for (const m of gbState?.missions ?? []) {
    if (typeof m?.token !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(m.token)) continue;
    const key = m.token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ token: m.token, symbol: m.symbol ?? null, name: m.name ?? null, status: m.status ?? null });
  }
  return out;
}

export function formatEth(wei) {
  return ethers.formatEther(BigInt(wei ?? '0'));
}
