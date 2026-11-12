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
//
// Genuine-buying rule (2026-11-12, user delegated the call): a dip alone
// is NOT a buy. Every graduated token sits ~96% below its graduation
// pump (the 1h high is the same graduation-peak price for all tokens —
// the bonding curve is identical, so the peak price is identical) with
// the last close AT the low (rally 0%) and no buyers at all. So:
//   - would-buy ALSO needs a recovery: last close >=10% above the 1h low
//     (rallyPct >= recoveryPct) — price fell, then buyers lifted it off
//     the low. A token flat at its low is dead, not a bargain.
//   - would-buy ALSO needs the current 1h candle green (last close above
//     its open): buyers must be active right now, not hours ago. A token
//     that bounced off an old low and is dumping again this hour is not
//     a buy, however big its rally from that old low looks.
//   - would-sell ALSO needs the rally to be intact: last close within
//     10% of the 1h high (dipPct <= nearHighPct). A rally that already
//     dumped back from the high is stale — selling then is chasing.
import { ethers } from 'ethers';

export const MM_DEFAULTS = Object.freeze({
  dipPct: 10, // buy when last close is >=10% below the 1h high
  rallyPct: 10, // sell when last close is >=10% above the 1h low
  recoveryPct: 10, // would-buy also needs last close >=10% above the 1h low
  nearHighPct: 10, // would-sell also needs last close within 10% of the 1h high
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

/** 1h high / low / last close / last open from 1h candles [{time, open, high, low, close}]. */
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
  const last = list[list.length - 1];
  return { high, low, lastClose: Number(last.close), lastOpen: Number(last.open), count: list.length };
}

/**
 * MM signal for one token at `nowMs`. Returns
 * {signal, reason, dipPct, rallyPct, high, low, lastClose,
 *  tradesLastHour, lastTradeAgeMin}.
 * Signals: 'would-buy' | 'would-sell' | 'hold' | 'paused' | 'stopped' | 'no-data'.
 * Rule order: stopped (2h quiet) -> paused (<5 trades/h) -> no-data ->
 * would-buy (dip + recovery) -> would-sell (rally + intact) -> hold.
 * A dip with no recovery is a dead token, not a buy; a rally that already
 * dumped back from the high is stale, not a sell.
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
  // Buyers must be active RIGHT NOW: the current 1h candle is green
  // (last close above its open). A token whose bounce happened hours ago
  // and is dumping again this hour is not a buy, however big its rally
  // from an old low looks.
  const greenNow = range.lastClose > range.lastOpen;
  if (dipPct >= cfg.dipPct && rallyPct >= cfg.recoveryPct && greenNow) {
    return { ...out, signal: 'would-buy', reason: `dip ${dipPct.toFixed(1)}% below 1h high (>= ${cfg.dipPct}%) + recovery ${rallyPct.toFixed(1)}% above 1h low (>= ${cfg.recoveryPct}%) + current candle green — buyers stepping in, would buy` };
  }
  if (rallyPct >= cfg.rallyPct && dipPct <= cfg.nearHighPct) {
    return { ...out, signal: 'would-sell', reason: `rally ${rallyPct.toFixed(1)}% above 1h low (>= ${cfg.rallyPct}%) + still within ${dipPct.toFixed(1)}% of 1h high (<= ${cfg.nearHighPct}%) — rally intact, would sell` };
  }
  return { ...out, signal: 'hold', reason: `no genuine dip-buy (dip ${dipPct.toFixed(1)}%, recovery ${rallyPct.toFixed(1)}%, candle ${greenNow ? 'green' : 'not green'}) or intact rally — hold` };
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
