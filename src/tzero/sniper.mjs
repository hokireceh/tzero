// Sniper logic — pure, testable helpers. No network, no signing here.
// The runner (scripts/sniper.mjs) owns network calls and broadcasting.
// The sniper traces NEW tokens from other users via the live trade feed
// (GET /api/feed) and buys tiny amounts early. Exits are PROFIT-FIRST
// (user, 2026-11-11 21:45 WIB): take-profit +50% (sell 50%), stop-loss
// -30% (sell 100%), with the liftoff schedule and 4h cut-loss as
// backstops. Points are NOT chased here — points come from GB (1,400/
// mission); crew +150 for outside missions is UNVERIFIED, fuel 10 is a
// bonus, and the 60-min fuel hold never gates selling.
//
// Size (user-delegated decision, 2026-11-11 17:41 WIB): 0.01 ETH/token,
// max 3/day. 0.01 is the minimum that unlocks crew +150 IF the sniped
// mission liftoffs (150 crew + 10 fuel = 160 pts/token). CAVEAT: crew
// +150 for OUTSIDE (non-GB) missions is UNVERIFIED — the points rule was
// recorded in a GB context. Verify via /api/points/{sniper wallet} after
// the first sniped mission liftoffs (see `node scripts/sniper.mjs points`).
// Buys <0.0005 ETH earn 0 points; 0.01 also keeps max exposure at
// 0.03 ETH/day. 0.03 ETH/token would only add 20 fuel pts while tripling
// risk, so 0.01 is the sweet spot. Per user decision 2026-11-11 21:45 WIB
// the sniper is PROFIT-FIRST: points are a bonus, not the goal — size
// stays 0.01 because it caps daily exposure at 0.03 ETH.
//
// Safety rules, all enforced here and in the runner:
//   - disabled unless config.enabled === true AND the runner gets --live
//   - every financial parameter must be present and in range; missing or
//     out-of-range values are rejected, never defaulted
//   - one buy per token, ever (tracked in state)
//   - daily buy cap per UTC day, tracked in state
//   - on-chain progress must be re-checked before buying (API progress can
//     lag the chain — a mission shown at ~20% may already be graduated)
//   - $T0 and our own GB tokens are never sniped (exclusion list)
import { ethers } from 'ethers';

export const T0_TOKEN = '0x15522727F10Ea666Ebb4fD4c23B394580F10FED4';

// Exit schedule (minutes). All measured from the buy / graduation time.
export const EXIT = Object.freeze({
  remainingSellDelayMin: 120, // sell the remaining 50% at graduation+2h
  cutLossAfterMin: 240, // not graduated within 4h of buy -> sell back on curve
  maxHoldAfterLiftoffMin: 360, // force-sell any remainder at graduation+6h
  noTradeExitMin: 30, // no trades after our buy for 30 min -> sell back on
  // curve (user, 2026-11-12: "sniper paling lama 30 menit jika tidak ada
  // transaksi setelah kita langsung jual aja" + "tidak masalah kita rugi
  // fee, jika ada anomali langsung jual out tidak masalah daripada
  // sangkut" — fee loss is acceptable, getting stuck is not).
});

// Profit-first exits (user decision, 2026-11-11 21:45 WIB): the sniper is
// for PROFIT — sell for profit, do NOT chase points here; points come
// from GB. Crew +150 for outside missions is UNVERIFIED and no longer
// chased; fuel 10 pts/token is a bonus, not a goal; the 60-min fuel hold
// never gates selling.
export const PROFIT_EXITS = Object.freeze({
  takeProfitBps: 5000, // +50% vs buy cost -> sell takeProfitFractionBps
  takeProfitFractionBps: 5000, // sell 50% of the remaining position
  stopLossBps: 3000, // -30% vs remaining cost -> sell 100% of remainder
});

export const SLIPPAGE_BPS_MIN = 10; // 0.1%
export const SLIPPAGE_BPS_MAX = 5000; // 50% (frontend range)

/** Next sniper wallet: round-robin across funded wallets (user, 2026-11-11:
 * ALL 24 wallets rotate — "semuanya muter bulat". The sniper used to buy
 * only from wallet #1; now each buy takes the next funded wallet in turn
 * and positions record their own walletIndex, so exits sell from the
 * wallet that bought). Null/undefined anchor starts at the lowest index. */
export function nextSniperWalletIndex({ lastIndex, fundedIndices }) {
  const sorted = [...fundedIndices].sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  if (lastIndex === null || lastIndex === undefined) return sorted[0];
  const after = sorted.filter((i) => i > lastIndex);
  return after.length > 0 ? after[0] : sorted[0];
}

/** UTC date string for the daily buy cap. */
export function todayUtc(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

export function validateSniperConfig(config) {
  const errors = [];
  if (!config || typeof config !== 'object') return ['sniper config is missing or not an object'];
  if (config.enabled !== true) errors.push('enabled must be true (it is false — sniper stays in dry-run)');
  let buyWei = null;
  try {
    buyWei = ethers.parseEther(String(config.buyEth ?? ''));
    if (buyWei <= 0n) errors.push('buyEth must be > 0');
  } catch {
    errors.push('buyEth must be a valid ETH amount string (e.g. "0.01")');
  }
  if (buyWei !== null && buyWei > 0n && buyWei < ethers.parseEther('0.0005')) {
    errors.push('buyEth below 0.0005 ETH earns 0 points (fuel minimum) — use 0.05 to unlock crew +150');
  }
  // Anti-sybil buy-size range (optional): buyEthMin/buyEthMax must be
  // valid ETH strings with min <= max, min >= 0.01 (crew +150 needs
  // >=0.01 ETH), and (max - min) a multiple of the 0.001 ETH step.
  if (config.buyEthMin !== undefined || config.buyEthMax !== undefined) {
    let minWei = null;
    let maxWei = null;
    try {
      minWei = ethers.parseEther(String(config.buyEthMin ?? ''));
    } catch {
      errors.push('buyEthMin must be a valid ETH amount string (e.g. "0.04")');
    }
    try {
      maxWei = ethers.parseEther(String(config.buyEthMax ?? ''));
    } catch {
      errors.push('buyEthMax must be a valid ETH amount string (e.g. "0.06")');
    }
    if (minWei !== null && maxWei !== null) {
      if (minWei < ethers.parseEther('0.01')) errors.push('buyEthMin below 0.01 ETH loses crew +150 — use >= 0.01');
      if (minWei > maxWei) errors.push('buyEthMin must be <= buyEthMax');
      if ((maxWei - minWei) % ethers.parseEther('0.001') !== 0n) errors.push('buyEthMax - buyEthMin must be a multiple of 0.001 ETH');
    }
  }
  // Opportunity sizing (user, 2026-11-12: "bukan acak tapi lihat
  // peluang" — size follows the setup, not a dice roll): the jackpot
  // progress threshold and the crew-tier size must sit inside the
  // [buyEthMin, buyEthMax] bounds.
  if (config.buySizeJackpotBps !== undefined && (typeof config.buySizeJackpotBps !== 'number' || !Number.isInteger(config.buySizeJackpotBps) || config.buySizeJackpotBps < 1 || config.buySizeJackpotBps > 10000)) {
    errors.push('buySizeJackpotBps must be an integer between 1 and 10000 (progress below it buys the max size)');
  }
  if (config.buySizeCrewEth !== undefined) {
    let crewWei = null;
    try {
      crewWei = ethers.parseEther(String(config.buySizeCrewEth));
    } catch {
      errors.push('buySizeCrewEth must be a valid ETH amount string (e.g. "0.075")');
    }
    if (crewWei !== null) {
      let range = null;
      try { range = buyWeiRange(config); } catch { range = null; }
      if (range) {
        if (crewWei < range.minWei || crewWei > range.maxWei) errors.push('buySizeCrewEth must be within [buyEthMin, buyEthMax]');
        if ((crewWei - range.minWei) % ethers.parseEther('0.001') !== 0n) errors.push('buySizeCrewEth must be a multiple of 0.001 ETH above buyEthMin');
      }
    }
  }
  // Daily buy cap: null/undefined = NO CAP (user, 2026-11-11: "gada
  // kuota, jalan 24/7 realtime sampai TGE"). When set, it must be an
  // integer >= 1. The 5% daily loss guard remains the safety brake.
  if (config.maxBuysPerDayUtc !== null && config.maxBuysPerDayUtc !== undefined && (typeof config.maxBuysPerDayUtc !== 'number' || !Number.isInteger(config.maxBuysPerDayUtc) || config.maxBuysPerDayUtc < 1)) {
    errors.push('maxBuysPerDayUtc must be an integer >= 1, or null for no daily cap');
  }
  if (config.progressExitMinOutsideBps !== undefined && (typeof config.progressExitMinOutsideBps !== 'number' || !Number.isInteger(config.progressExitMinOutsideBps) || config.progressExitMinOutsideBps < 0 || config.progressExitMinOutsideBps > 10000)) {
    errors.push('progressExitMinOutsideBps must be an integer between 0 and 10000 (bps of outside progress after our buy before the progress exit fires; default 500)');
  }
  // 2-BUY CONFIRMATION + CAP (user, 2026-11-13: sell 100% only after 2
  // distinct outside buys >= min size since our buy, counted from
  // on-chain Transfer logs; progress >= cap sells immediately so a
  // jackpot buy (already ~67% of the curve) is never pushed into
  // graduation by waiting for a 2nd buy).
  if (config.progressExitMinBuys !== undefined && (typeof config.progressExitMinBuys !== 'number' || !Number.isInteger(config.progressExitMinBuys) || config.progressExitMinBuys < 1 || config.progressExitMinBuys > 10)) {
    errors.push('progressExitMinBuys must be an integer between 1 and 10 (distinct outside buys before the progress exit fires; default 2)');
  }
  if (config.progressExitCapBps !== undefined && (typeof config.progressExitCapBps !== 'number' || !Number.isInteger(config.progressExitCapBps) || config.progressExitCapBps < 1 || config.progressExitCapBps > 10000)) {
    errors.push('progressExitCapBps must be an integer between 1 and 10000 (bps; default 8500 = 85%)');
  }
  if (config.progressExitCapBps !== undefined && config.progressExitBps !== undefined && Number.isInteger(config.progressExitCapBps) && Number.isInteger(config.progressExitBps) && config.progressExitCapBps <= config.progressExitBps) {
    errors.push('progressExitCapBps must be > progressExitBps (the cap is the safety ceiling above the normal exit)');
  }
  if (config.progressExitMinBuyTokens !== undefined) {
    try {
      if (ethers.parseUnits(String(config.progressExitMinBuyTokens), 18) <= 0n) errors.push('progressExitMinBuyTokens must be > 0');
    } catch {
      errors.push('progressExitMinBuyTokens must be a valid token amount string (e.g. "100000000")');
    }
  }
  if (config.progressExitMinBuyEth !== undefined) {
    try {
      if (ethers.parseEther(String(config.progressExitMinBuyEth)) <= 0n) errors.push('progressExitMinBuyEth must be > 0');
    } catch {
      errors.push('progressExitMinBuyEth must be a valid ETH amount string (e.g. "0.03")');
    }
  }
  if (typeof config.maxProgressBps !== 'number' || !Number.isInteger(config.maxProgressBps) || config.maxProgressBps <= 0 || config.maxProgressBps > 10000) {
    errors.push('maxProgressBps must be an integer between 1 and 10000');
  }
  if (config.maxDailyLossBps !== undefined && (typeof config.maxDailyLossBps !== 'number' || !Number.isInteger(config.maxDailyLossBps) || config.maxDailyLossBps < 1 || config.maxDailyLossBps > 10000)) {
    errors.push('maxDailyLossBps must be an integer between 1 and 10000 (bps of the sniper wallet balance; default 500 = 5%/day)');
  }
  // Profit Safe-streaming (user, 2026-11-17: "oke sesuai saranmu asal
  // jejak sybill aman"): router sells stream proceeds to the Safe when
  // the selling wallet holds more than profitSafeThresholdEth; otherwise
  // proceeds return to the wallet. Both fields are OPTIONAL — absent =
  // streaming off (current behavior). The guard server's
  // sniper-guard.json has neither field and stays unaffected.
  if (config.profitSafeAddress !== undefined && !ethers.isAddress(String(config.profitSafeAddress))) {
    errors.push('profitSafeAddress must be a valid wallet address (the Safe that receives streamed router-sell proceeds)');
  }
  if (config.profitSafeThresholdEth !== undefined) {
    try {
      if (ethers.parseEther(String(config.profitSafeThresholdEth)) <= 0n) errors.push('profitSafeThresholdEth must be > 0');
    } catch {
      errors.push('profitSafeThresholdEth must be a valid ETH amount string (e.g. "1")');
    }
  }
  if (config.profitSafeThresholdEth !== undefined && config.profitSafeAddress === undefined) {
    errors.push('profitSafeThresholdEth is set but profitSafeAddress is missing — streaming needs both');
  }
  for (const field of ['takeProfitBps', 'takeProfitFractionBps', 'stopLossBps', 'maxHolderShareBps', 'progressExitBps']) {
    if (config[field] !== undefined && (typeof config[field] !== 'number' || !Number.isInteger(config[field]) || config[field] < 1 || config[field] > 10000)) {
      errors.push(`${field} must be an integer between 1 and 10000 (bps; defaults: takeProfitBps 5000, takeProfitFractionBps 5000, stopLossBps 3000, maxHolderShareBps 3000, progressExitBps 7500)`);
    }
  }
  if (typeof config.maxAgeMin !== 'number' || !(config.maxAgeMin > 0)) {
    errors.push('maxAgeMin must be a number > 0 (minutes)');
  }
  if (config.noTradeExitMin !== undefined && (typeof config.noTradeExitMin !== 'number' || !Number.isInteger(config.noTradeExitMin) || config.noTradeExitMin < 1)) {
    errors.push('noTradeExitMin must be an integer >= 1 (minutes; default 30)');
  }
  if (config.maxSellFracBps !== undefined && (typeof config.maxSellFracBps !== 'number' || !Number.isInteger(config.maxSellFracBps) || config.maxSellFracBps < 1 || config.maxSellFracBps > 10000)) {
    errors.push('maxSellFracBps must be an integer between 1 and 10000 (bps of a holder\'s own buys; default 2000 = 20%)');
  }
  if (config.orSeriesMaxProgressBps !== undefined && (typeof config.orSeriesMaxProgressBps !== 'number' || !Number.isInteger(config.orSeriesMaxProgressBps) || config.orSeriesMaxProgressBps < 1 || config.orSeriesMaxProgressBps > 10000)) {
    errors.push('orSeriesMaxProgressBps must be an integer between 1 and 10000 (bps; default 5000 = 50%)');
  }
  if (config.watchCreators !== undefined) {
    if (!Array.isArray(config.watchCreators) || config.watchCreators.some((a) => !ethers.isAddress(String(a ?? '')))) {
      errors.push('watchCreators must be an array of valid wallet addresses (OR-crew watch list)');
    }
  }
  if (config.blockedTraders !== undefined) {
    if (!Array.isArray(config.blockedTraders) || config.blockedTraders.some((a) => !ethers.isAddress(String(a ?? '')))) {
      errors.push('blockedTraders must be an array of valid wallet addresses (wallets whose tokens this sniper never touches)');
    }
  }
  if (config.gbPatternSingleBuyer !== undefined && typeof config.gbPatternSingleBuyer !== 'boolean') {
    errors.push('gbPatternSingleBuyer must be a boolean');
  }
  if (config.crewSingleBuyer !== undefined && typeof config.crewSingleBuyer !== 'boolean') {
    errors.push('crewSingleBuyer must be a boolean');
  }
  for (const field of ['gbPatternBuyEthMin', 'gbPatternBuyEthMax']) {
    if (config[field] !== undefined) {
      try {
        if (ethers.parseEther(String(config[field])) <= 0n) errors.push(`${field} must be > 0`);
      } catch {
        errors.push(`${field} must be a valid ETH amount string`);
      }
    }
  }
  if (typeof config.minDistinctBuyers !== 'number' || !Number.isInteger(config.minDistinctBuyers) || config.minDistinctBuyers < 1) {
    errors.push('minDistinctBuyers must be an integer >= 1');
  }
  if (typeof config.sniperWallet !== 'number' || !Number.isInteger(config.sniperWallet) || config.sniperWallet < 1 || config.sniperWallet > 20) {
    errors.push('sniperWallet must be a wallet index 1..20');
  }
  if (typeof config.slippageBps !== 'number' || config.slippageBps < SLIPPAGE_BPS_MIN || config.slippageBps > SLIPPAGE_BPS_MAX) {
    errors.push(`slippageBps must be between ${SLIPPAGE_BPS_MIN} and ${SLIPPAGE_BPS_MAX}`);
  }
  if (config.exitSlippageBps !== undefined && (typeof config.exitSlippageBps !== 'number' || config.exitSlippageBps < SLIPPAGE_BPS_MIN || config.exitSlippageBps > SLIPPAGE_BPS_MAX)) {
    errors.push(`exitSlippageBps must be between ${SLIPPAGE_BPS_MIN} and ${SLIPPAGE_BPS_MAX}`);
  }
  if (typeof config.gasReserveEth !== 'number' && typeof config.gasReserveEth !== 'string') {
    errors.push('gasReserveEth must be an ETH amount >= 0');
  } else {
    try {
      if (ethers.parseEther(String(config.gasReserveEth)) < 0n) errors.push('gasReserveEth must be >= 0');
    } catch {
      errors.push('gasReserveEth must be a valid ETH amount');
    }
  }
  return errors;
}

/** Parse buyEth to wei; throws on invalid input. */
export function buyWeiOf(config) {
  return ethers.parseEther(String(config.buyEth));
}

/**
 * Buy-size bounds (user, 2026-11-12: sizing follows the opportunity,
 * not a dice roll — see opportunityBuyWei). When buyEthMin + buyEthMax
 * are set, returns { minWei, maxWei }; else null (fixed buyEth). The
 * bounds keep crew +150 (all sizes >= 0.01 ETH); fuel scales with size
 * (~50 pts at 0.05, ~75 at 0.075, ~100 at 0.10, if held 60 min).
 */
export function buyWeiRange(config) {
  if (config?.buyEthMin === undefined || config?.buyEthMax === undefined) return null;
  return {
    minWei: ethers.parseEther(String(config.buyEthMin)),
    maxWei: ethers.parseEther(String(config.buyEthMax)),
  };
}

/**
 * Opportunity sizing (user, 2026-11-12: "bukan acak tapi lihat
 * peluang" — the buy size follows the setup, not a dice roll).
 * Deterministic tiers from the candidate the scan already measured:
 * - jackpot: progress below buySizeJackpotBps (default 1000 = 10%) —
 *   the best multiple to the 75% exit (entry 10% -> 2.02x at 80%) —
 *   buys the max size (buyEthMax).
 * - crew: OR-crew / GB-pattern candidate (scheduled follow-through
 *   buying is our exit liquidity) — buys buySizeCrewEth (default 0.075).
 * - standard: everything else that passes the filters — buys the min
 *   size (buyEthMin).
 * Jackpot beats crew when both apply. Falls back to the fixed buyEth
 * when no range is set. Returns { wei, tier }.
 */
export function opportunityBuyWei({ config, candidate }) {
  const range = buyWeiRange(config);
  if (!range) return { wei: buyWeiOf(config), tier: 'fixed' };
  const progressBps = Number(candidate?.progressBps ?? 10000);
  const jackpotBps = config?.buySizeJackpotBps ?? 1000;
  if (progressBps < jackpotBps) return { wei: range.maxWei, tier: 'jackpot' };
  if (candidate?.crew === true || candidate?.gbPattern === true) {
    return { wei: ethers.parseEther(String(config?.buySizeCrewEth ?? '0.075')), tier: 'crew' };
  }
  return { wei: range.minWei, tier: 'standard' };
}

/**
 * Progress (bps) right after our own buy completed, for the progress
 * exit's outside-progress gate (user, 2026-11-12: OR9733218 was bought
 * 0.075 ETH and auto-sold 18s later at -0.00149 ETH — our own buy had
 * pushed progress to 75% by itself, so the exit fired on our own push
 * with zero outside buying to capture; a buy-then-sell round trip on
 * the same curve loses ~2% in fees by construction).
 * post-buy progress = pre-buy on-chain progress + the bps our bought
 * tokens add (tokens / curve supply). Tokens are 18 decimals; the
 * curve supply is 793.1M tokens (on-chain CURVE_SUPPLY, mirrored as
 * GB_CURVE_SUPPLY in gb.mjs).
 */
export const CURVE_SUPPLY_TOKENS = 793_100_000n;
export function progressBpsAtBuy({ preBuyProgressBps, buyTokensWei }) {
  const contributionBps = (BigInt(buyTokensWei ?? 0n) * 10000n) / (CURVE_SUPPLY_TOKENS * 10n ** 18n);
  return Number(preBuyProgressBps ?? 0) + Number(contributionBps);
}

/**
 * Merge /api/feed items into the first-seen map.
 * Feed items: {token, symbol, actor, kind, timestamp (seconds), txHash}.
 * `seen` maps token (lowercase) -> {token, symbol, firstSeenMs, firstTxHash, missionId}.
 * Only the earliest sighting per token is kept. Returns the new map.
 */
export function firstSeenFromFeed(feedItems, prevSeen = {}) {
  const seen = { ...(prevSeen ?? {}) };
  for (const item of feedItems ?? []) {
    if (!item || typeof item.token !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(item.token)) continue;
    const key = item.token.toLowerCase();
    const tsMs = Number(item.timestamp ?? 0) * 1000;
    if (!Number.isFinite(tsMs) || tsMs <= 0) continue;
    if (!seen[key] || tsMs < seen[key].firstSeenMs) {
      seen[key] = {
        token: item.token,
        symbol: item.symbol ?? null,
        firstSeenMs: tsMs,
        firstTxHash: item.txHash ?? null,
        missionId: item.missionId ?? null,
      };
    }
  }
  return seen;
}

/** Drop first-seen entries older than `maxAgeMs` (they can never be candidates again). */
export function pruneSeen(seen, nowMs, maxAgeMs) {
  const out = {};
  for (const [key, entry] of Object.entries(seen ?? {})) {
    if (nowMs - entry.firstSeenMs <= maxAgeMs) out[key] = entry;
  }
  return out;
}

/**
 * Merge on-chain TokenCreated records into first-seen tracking (user,
 * 2026-11-16: the API feed/indexer froze — this is the detection
 * fallback that does not depend on the API). Same shape as
 * firstSeenFromFeed, plus `creator` (from the event — no API lookup
 * needed for the GB-pattern creator check) and `blockNumber` (the
 * creation block, so the on-chain trade lookup starts exactly there).
 * Records without a valid firstSeenMs are skipped: a token must never
 * look fresher than its creation block. Earliest timestamp wins, same
 * as the feed merge.
 */
export function firstSeenFromCreatedTokens(created, prevSeen = {}) {
  const seen = { ...(prevSeen ?? {}) };
  for (const c of created ?? []) {
    if (!c || typeof c.token !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(c.token)) continue;
    const key = c.token.toLowerCase();
    const tsMs = Number(c.firstSeenMs ?? 0);
    if (!Number.isFinite(tsMs) || tsMs <= 0) continue;
    if (!seen[key] || tsMs < seen[key].firstSeenMs) {
      seen[key] = {
        token: c.token,
        symbol: c.symbol ?? null,
        creator: c.creator ?? null,
        blockNumber: c.blockNumber ?? null,
        firstSeenMs: tsMs,
        firstTxHash: null,
        missionId: null,
        source: 'chain',
      };
    }
  }
  return seen;
}

/** Distinct buyer addresses (lowercased) from feed 'buy' items for one token. */
export function distinctBuyers(feedItems, token) {
  const lower = String(token).toLowerCase();
  const buyers = new Set();
  for (const item of feedItems ?? []) {
    if (item?.kind !== 'buy') continue;
    if (String(item.token ?? '').toLowerCase() !== lower) continue;
    if (typeof item.actor === 'string' && /^0x[0-9a-fA-F]{40}$/.test(item.actor)) {
      buyers.add(item.actor.toLowerCase());
    }
  }
  return buyers;
}

/** Distinct trader addresses (lowercased) from /api/missions/{token}/trades items. */
export function distinctTraders(tradesItems, token) {
  const lower = String(token).toLowerCase();
  const traders = new Set();
  for (const t of tradesItems ?? []) {
    if (typeof t?.trader === 'string' && /^0x[0-9a-fA-F]{40}$/.test(t.trader)) {
      traders.add(t.trader.toLowerCase());
    }
  }
  return traders;
}

/**
 * Is one token a buy candidate right now? Pure decision.
 * `exclusions` is a Set of lowercased addresses never to snipe ($T0 + own GB tokens).
 * `boughtTokens` is a Set of lowercased tokens already bought (one buy per
 * token, ever — re-buying a token later defeats early entry).
 * Returns { ok: true } or { ok: false, reason }.
 */
/**
 * Largest single holder's share (bps) of the tokens sold so far, from a
 * mission's trade list (user, 2026-11-11: no holder may own >=30% — a
 * whale can dump on us before the 75% progress exit). Net per trader =
 * buys - sells (tokenAmount, decimal strings); share = max net / total
 * bought. Returns null when there are no buy trades (nothing to measure).
 * NOTE: with only 2-3 buyers the largest holder is necessarily >=33%,
 * so this check effectively requires a distributed early holder base
 * (4+ buyers, none dominant) — that is the point: it selects tokens
 * with genuine broad early interest.
 */
export function maxHolderShareBps({ trades }) {
  const net = new Map();
  let totalBought = 0;
  for (const t of trades ?? []) {
    const amount = Number.parseFloat(t?.tokenAmount ?? '0');
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const trader = (t?.trader ?? '').toLowerCase();
    if (!trader) continue;
    if (t?.side === 'buy') {
      totalBought += amount;
      net.set(trader, (net.get(trader) ?? 0) + amount);
    } else if (t?.side === 'sell') {
      net.set(trader, (net.get(trader) ?? 0) - amount);
    }
  }
  if (totalBought <= 0) return null;
  let maxNet = 0;
  for (const v of net.values()) if (v > maxNet) maxNet = v;
  return Math.round((maxNet / totalBought) * 10000);
}

/**
 * Newest trade timestamp (ms) on a token EXCLUDING our own buy trade
 * (matched by txHash, case-insensitive). Trade timestamps from the API
 * are in SECONDS. Returns 0 when there are no other trades (our buy was
 * the only trade, or the list is empty) — the caller treats 0 as "no
 * activity after us". Returns null when the trade list itself is missing
 * (lookup failed — the no-trade rule must be skipped, not fired blind).
 */
export function lastTradeMsExcludingBuy({ trades, buyTx }) {
  if (!Array.isArray(trades)) return null;
  const buy = String(buyTx ?? '').toLowerCase();
  let maxMs = 0;
  for (const t of trades) {
    if (buy && String(t?.txHash ?? '').toLowerCase() === buy) continue;
    const tsMs = Number(t?.timestamp ?? 0) * 1000;
    if (Number.isFinite(tsMs) && tsMs > maxMs) maxMs = tsMs;
  }
  return maxMs;
}

/**
 * Distinct qualifying outside buyers from a mission's trade list —
 * fallback when the on-chain Transfer-log lookup fails (the Tzero
 * indexer 503s often, so this is the backup, not the primary). A buy
 * qualifies when side is 'buy', it is not our own buy (txHash), its
 * timestamp is AFTER our buy (our own buy trade's timestamp when the
 * list has it, else boughtAtMs minus a 30s grace for block-time skew),
 * its nativeAmount is >= minNativeWei, and the trader is not in
 * `exclude` (lowercased set: our fleet wallets, guard wallet, token
 * creator). Returns a Set of lowercased buyer addresses.
 */
export function qualifyingBuyersFromTrades({ trades, buyTx, boughtAtMs, minNativeWei, exclude = new Set() }) {
  const out = new Set();
  const buy = String(buyTx ?? '').toLowerCase();
  const min = BigInt(minNativeWei ?? 0n);
  let buyTsMs = null;
  for (const t of trades ?? []) {
    if (buy && String(t?.txHash ?? '').toLowerCase() === buy) {
      const ts = Number(t?.timestamp ?? 0) * 1000;
      if (Number.isFinite(ts) && ts > 0) buyTsMs = ts;
      break;
    }
  }
  const refMs = buyTsMs ?? (Number(boughtAtMs ?? 0) - 30000);
  for (const t of trades ?? []) {
    if (t?.side !== 'buy') continue;
    if (buy && String(t?.txHash ?? '').toLowerCase() === buy) continue;
    const tsMs = Number(t?.timestamp ?? 0) * 1000;
    if (!Number.isFinite(tsMs) || tsMs <= refMs) continue;
    const trader = String(t?.trader ?? '').toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(trader)) continue;
    if (exclude.has(trader)) continue;
    let amount = 0n;
    try {
      amount = ethers.parseEther(String(t?.nativeAmount ?? '0'));
    } catch {
      continue;
    }
    if (amount < min) continue;
    out.add(trader);
  }
  return out;
}

/**
 * Largest sell fraction (bps) among SIGNIFICANT holders, from a mission's
 * trade list (user, 2026-11-12: "if a holder has already sold more than
 * 15-25%, don't enter"). A holder's sell fraction = tokens sold / tokens
 * bought. Only holders whose bought share is >= minBoughtShareBps
 * (default 1000 = 10% of all tokens bought) count — a dust wallet selling
 * 100% of a tiny bag is noise, not a signal. Returns { worstBps, trader }
 * for the worst significant holder, or null when there are no buy trades
 * or no significant holders. Analysis (2026-11-12, 8 sniped tokens +
 * BERRY): entry-time sell fractions are binary — 0% (DON, CLO, DURIAN)
 * or 100% (JLT, TZROP, PDA, OIYM, COMIC) — so any threshold in the
 * user's 15-25% range behaves identically on current data; 20% (the
 * midpoint) is used. The rule would have BLOCKED the 5 tokens whose
 * dominant early holder had already fully exited (3 of them later died
 * and were no-trade-exited at -0.001 ETH each) and ALLOWED both winners
 * (DON, CLO) + DURIAN. NOTE: the user's own guard wallet (0x004218a3…)
 * is the most frequent early flipper — it buys early and exits fast,
 * which is exactly what this rule detects per-token. Tagging is
 * informational only, NEVER a cross-token blacklist (a wallet dumping
 * token A says nothing about token B, and the guard wallet is ours).
 */
export function maxSellFracBps({ trades, minBoughtShareBps = 1000 }) {
  const per = new Map();
  let totalBought = 0;
  for (const t of trades ?? []) {
    const amount = Number.parseFloat(t?.tokenAmount ?? '0');
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const trader = (t?.trader ?? '').toLowerCase();
    if (!trader) continue;
    const e = per.get(trader) ?? { bought: 0, sold: 0 };
    if (t?.side === 'buy') { e.bought += amount; totalBought += amount; }
    else if (t?.side === 'sell') { e.sold += amount; }
    per.set(trader, e);
  }
  if (totalBought <= 0) return null;
  let worst = null;
  for (const [trader, e] of per) {
    if (e.bought <= 0) continue;
    const boughtShareBps = Math.round((e.bought / totalBought) * 10000);
    if (boughtShareBps < minBoughtShareBps) continue;
    const sellFracBps = Math.round((e.sold / e.bought) * 10000);
    if (worst === null || sellFracBps > worst.worstBps) worst = { worstBps: sellFracBps, trader };
  }
  return worst;
}

/**
 * GB-pattern check for a SINGLE-buyer token (user, 2026-11-12: disrupt
 * other crews' GBs with the early sniper — their scheduled backer buys
 * become our exit liquidity, while our 0.05 buy compresses their timeline
 * and threatens their 60-min holds). A token matches when exactly ONE
 * distinct buyer has bought, and that buyer's total bought native amount
 * is within [minEthWei, maxEthWei] (GB slot-0 size, default 0.01-0.06
 * ETH). Returns { buyer, boughtNativeWei } or null. The caller must also
 * verify buyer !== creator (a creator buying their own token is not a
 * GB) and apply the normal holder-sell check. A GB token in its first
 * 10 min has only its slot-0 buyer, so it can never pass the normal
 * minDistinctBuyers: 2 filter — this is the deliberate bypass for it.
 * Downside is capped by the 30-min no-trade exit (~-0.001 ETH if the
 * crew never follows).
 */
export function gbPatternBuy({ trades, minEthWei, maxEthWei }) {
  const per = new Map();
  for (const t of trades ?? []) {
    if (t?.side !== 'buy') continue;
    const trader = (t?.trader ?? '').toLowerCase();
    if (!trader) continue;
    let native;
    try {
      native = ethers.parseEther(String(t?.nativeAmount ?? '0'));
    } catch {
      continue;
    }
    const e = per.get(trader) ?? { boughtNativeWei: 0n, buys: 0 };
    e.boughtNativeWei += native;
    e.buys += 1;
    per.set(trader, e);
  }
  if (per.size !== 1) return null;
  const [[buyer, e]] = [...per.entries()];
  if (e.boughtNativeWei < BigInt(minEthWei) || e.boughtNativeWei > BigInt(maxEthWei)) return null;
  return { buyer, boughtNativeWei: e.boughtNativeWei };
}

/**
 * Crew-series detector — generic, not tied to one prefix (user,
 * 2026-11-15 ~19:03 WIB: "ya boleh dan atasi juga biar support nanti
 * jika mereka ganti lagi"). The crew names its tokens <PREFIX><number>:
 * OR1897672 / OR1966182 (2026-11-12), then CB3672362 / CB3673555 /
 * CB3674642 (2026-11-15, +0.2397 ETH for us across the three) — same
 * wallets, same 0.054 ETH slot sizes, just a new prefix. A later prefix
 * (XY…, ZZ…, …) matches automatically, no code change needed.
 * Pattern: 2–3 letters + at least 4 digits. The digit floor keeps short
 * codes out (ZF15, T0); the letter cap keeps word-like tickers out
 * (DOGE12345). The watched-wallet check in isCrewToken still catches
 * crew tokens that change naming style entirely (e.g. CB3766518's
 * creator 0xDcFc… was new, but its early buyers were watched wallets).
 */
export function isCrewSeriesSymbol(symbol) {
  return /^[A-Z]{2,3}\d{4,}$/i.test(String(symbol ?? '').trim());
}

// Backward-compatible alias: the old OR-only name.
export const isOrSeriesSymbol = isCrewSeriesSymbol;

/**
 * Progress cap (bps) for a candidate: crew-series tokens get the higher
 * orSeriesMaxProgressBps (default 5000 = 50%) because they climb fast —
 * by the time a 1-min scan sees one it may already be at 30-50%. Curve
 * math (verified): entry 40% -> 75% exit = 1.29x; entry 50% -> 75% =
 * 1.12x, and if it stalls the 30-min no-trade exit caps the loss at
 * ~-0.001 ETH. All other filters still apply.
 */
export function maxProgressBpsFor({ symbol, config, crew }) {
  if (crew || isCrewSeriesSymbol(symbol)) return config.orSeriesMaxProgressBps ?? 5000;
  return config.maxProgressBps ?? 3000;
}

/**
 * OR-crew wallet watch (user, 2026-11-12: three wallets "yang punya /
 * sering buat token" with the OR ticker — 0x6b32… (#1), 0x1865… (#2),
 * 0x359c… (#3)). Verified live: #2 created OR1971531 (our +0.108 ETH win)
 * AND OR1806567 (already graduated); #1/#3 did not appear in the small
 * feed window checked, but the user verified them herself — the watch
 * itself confirms or denies them as their tokens appear, at zero cost
 * when it never fires. A token counts as crew when its symbol is
 * crew-series OR any early trader / feed actor is a watched wallet — so we
 * still catch their tokens if they change tickers, and we catch them via
 * their cross-buys, not just their creations.
 */
export function isWatchedCreator(address, watchCreators = []) {
  const a = String(address ?? '').toLowerCase();
  if (!a) return false;
  return (watchCreators ?? []).some((w) => String(w ?? '').toLowerCase() === a);
}

/**
 * Blocked-trader check (user, 2026-11-12: the guard wallet must never
 * snipe the same token as the fleet sniper). Returns the blocked wallet
 * address (lowercased) when ANY trade in the token's history — buy or
 * sell — is from a wallet in `blockedTraders`, else null. Case-insensitive.
 * On the fleet sniper, blockedTraders = [the user's guard wallet]; on the
 * guard wallet's own server sniper, blockedTraders = the 20 fleet wallets
 * (the mirror rule). Either side touching the token keeps the other out.
 */
export function blockedTrader(trades, blockedTraders = []) {
  const list = (blockedTraders ?? []).map((w) => String(w ?? '').toLowerCase()).filter(Boolean);
  if (list.length === 0) return null;
  const set = new Set(list);
  for (const t of trades ?? []) {
    const trader = String(t?.trader ?? '').toLowerCase();
    if (trader && set.has(trader)) return trader;
  }
  return null;
}

export function isCrewToken({ symbol, trades, feedItems, token, watchCreators }) {
  if (isCrewSeriesSymbol(symbol)) return true;
  const list = watchCreators ?? [];
  if (list.length === 0) return false;
  for (const t of trades ?? []) if (isWatchedCreator(t?.trader, list)) return true;
  const tok = String(token ?? '').toLowerCase();
  for (const i of feedItems ?? []) {
    if (String(i?.token ?? '').toLowerCase() !== tok) continue;
    if (isWatchedCreator(i?.actor, list)) return true;
  }
  return false;
}

/**
 * Shape check for the feed watcher: does this token look like a crew/GB
 * token — crew-series symbol, a watched creator among its feed actors, or
 * exactly one distinct buyer in the feed with a GB-sized buy (0.01–0.06
 * ETH — the GB slot-0 shape)? No age check here; use isHotFreshToken
 * for the full fresh+shape test.
 */
export function isHotShape({ symbol, token, feedItems, watchCreators = [] }) {
  const tok = String(token ?? '').toLowerCase();
  if (!tok) return false;
  if (isCrewSeriesSymbol(symbol)) return true;
  for (const i of feedItems ?? []) {
    if (String(i?.token ?? '').toLowerCase() !== tok) continue;
    if (isWatchedCreator(i?.actor, watchCreators)) return true;
  }
  const buyers = new Map();
  for (const i of feedItems ?? []) {
    if (String(i?.token ?? '').toLowerCase() !== tok) continue;
    if (i?.kind === 'buy' && i?.actor) {
      const b = buyers.get(String(i.actor).toLowerCase()) ?? 0;
      buyers.set(String(i.actor).toLowerCase(), b + Number(i.nativeAmount ?? 0));
    }
  }
  if (buyers.size === 1) {
    const [[, eth]] = [...buyers.entries()];
    if (eth >= 0.01 && eth <= 0.05) return true;
  }
  return false;
}

/**
 * Hot-fresh trigger for the feed watcher (user, 2026-11-12: "kenapa gak
 * cari lagi, sapa tahu dapat lumbung lagi" — OR2052871 was created 01:08
 * WIB and graduated before the 1-min scan cycle caught it in the buy
 * window). A token is hot when it is genuinely FRESH — its creation time
 * (`createdAtMs`, from getMission) is within `freshWindowMs` (default
 * 180s) — AND it passes the shape check. The creation-time anchor
 * matters: the feed only holds ~40 items, so the earliest VISIBLE trade
 * of an old token can look minutes old when the token is hours old
 * (YEON false-fired on the first dry-run). Cheap pre-filter — the full
 * scan re-evaluates every filter before buying anything.
 */
export function isHotFreshToken({ symbol, token, feedItems, watchCreators = [], nowMs, freshWindowMs = 180000, createdAtMs = null }) {
  if (createdAtMs === null || !Number.isFinite(createdAtMs) || nowMs - createdAtMs > freshWindowMs) return false;
  return isHotShape({ symbol, token, feedItems, watchCreators });
}

export function isCandidate({ token, firstSeenMs, progressBps, distinctBuyerCount, nowMs, config, exclusions, boughtTokens, buysTodayCount }) {
  const key = String(token).toLowerCase();
  if (exclusions?.has(key)) return { ok: false, reason: 'excluded (own token or $T0)' };
  if (boughtTokens?.has(key)) return { ok: false, reason: 'already bought (one buy per token, ever)' };
  const maxBuys = config.maxBuysPerDayUtc ?? null;
  if (maxBuys !== null && (buysTodayCount ?? 0) >= maxBuys) {
    return { ok: false, reason: `daily buy cap reached (${buysTodayCount}/${maxBuys})` };
  }
  const ageMs = nowMs - firstSeenMs;
  if (ageMs < 0) return { ok: false, reason: 'first-seen time is in the future (clock skew)' };
  if (ageMs > (config.maxAgeMin ?? 10) * 60000) {
    return { ok: false, reason: `too old: first seen ${Math.round(ageMs / 60000)} min ago (max ${config.maxAgeMin} min)` };
  }
  if (progressBps === null || progressBps === undefined) return { ok: false, reason: 'no on-chain progress (check failed)' };
  if (Number(progressBps) >= (config.maxProgressBps ?? 2000)) {
    return { ok: false, reason: `progress ${Number(progressBps)} bps >= max ${config.maxProgressBps} bps` };
  }
  if ((distinctBuyerCount ?? 0) < (config.minDistinctBuyers ?? 2)) {
    return { ok: false, reason: `only ${distinctBuyerCount ?? 0} distinct buyers (min ${config.minDistinctBuyers})` };
  }
  return { ok: true };
}

/**
 * Rank candidates from the first-seen map. `progressByToken` maps
 * token (lowercase) -> progressBps (BigInt/number, or null on check failure).
 * `buyersByToken` maps token (lowercase) -> distinct buyer count.
 * Returns candidates sorted by first-seen time (oldest first = earliest entry).
 */
export function selectCandidates({ seen, progressByToken, buyersByToken, nowMs, config, exclusions, boughtTokens, buysTodayCount }) {
  const out = [];
  for (const [key, entry] of Object.entries(seen ?? {})) {
    const check = isCandidate({
      token: key,
      firstSeenMs: entry.firstSeenMs,
      progressBps: progressByToken?.[key] ?? null,
      distinctBuyerCount: buyersByToken?.[key] ?? 0,
      nowMs,
      config,
      exclusions,
      boughtTokens,
      buysTodayCount: (buysTodayCount ?? 0) + out.length,
    });
    if (check.ok) out.push({ token: entry.token, symbol: entry.symbol, firstSeenMs: entry.firstSeenMs, progressBps: Number(progressByToken[key]) });
  }
  out.sort((a, b) => a.firstSeenMs - b.firstSeenMs);
  return out;
}

/**
 * Exit actions due for one open sniped position at `nowMs`.
 * Position shape: { token, boughtAtMs, graduatedAtMs|null, soldBps (0|5000|10000), status,
 *   buyEthWei, buyGasWei, sells }.
 * `opts.currentValueWei` (BigInt|null) is the current sell value of the
 * position's FULL remaining token balance — quoteSell while on the curve,
 * reserves quote once graduated (computed by the runner; null = quote
 * failed, profit checks skipped, time exits still evaluated).
 * `opts.takeProfitBps / takeProfitFractionBps / stopLossBps` override the
 * PROFIT_EXITS defaults.
 * Returns [{type, fractionBps, reason}] — fractionBps is of the CURRENT
 * token balance. Order matters: cut-loss (not graduated, >4h) is checked
 * before the graduation schedule; force-sell caps the hold at graduation+6h.
 * Progress exit (user, 2026-11-11 — sniper v2): sell 100% on the curve
 * once progress reaches opts.progressExitBps (default 7500 = 75%).
 * `opts.progressBps` carries the current on-chain progress.
 * OUTSIDE-PROGRESS GATE (user, 2026-11-12 — OR9733218 auto-loss):
 * the exit fires only when progress has risen by at least
 * opts.progressExitMinOutsideBps (default 500 = 5 points) SINCE our
 * buy completed (position.progressBpsAtBuy, recorded by the runner).
 * Our own buy pushing progress to 75% is not a profit — there is no
 * outside buying to capture yet, so the position holds instead of
 * auto-selling at a fee loss. A position with no baseline (bought
 * before this rule) never fires the progress exit; the runner backfills
 * its baseline on first evaluation.
 * 2-BUY CONFIRMATION + SAFETY CAP (user, 2026-11-13 — OR667077: we
 * bought first, the OR crew kept buying after our 82% exit): the exit
 * fires only after opts.outsideBuys (distinct qualifying outside buyers
 * since our buy, counted by the runner from on-chain Transfer logs)
 * reaches opts.progressExitMinBuys (default 2) — so we sell AFTER the
 * crew/other wallets confirm with real buys, in ONE 100% sell (a
 * single sell, not two halves: the 1% curve fee is proportional, so
 * splitting would only add one extra gas). opts.outsideBuys undefined
 * = not counted this scan (lookup failed) — the 2-buy trigger is
 * skipped, fail-closed. The CAP: progress >= opts.progressExitCapBps
 * (default 8500 = 85%) sells immediately regardless of the buy count —
 * a jackpot buy already ate ~67% of the curve, so waiting for a 2nd
 * buy there would graduate the token and force an AMM sell into thin
 * liquidity. Both branches still need the outside-progress gate.
 * Profit-first (user, 2026-11-11 21:45 WIB): take-profit sells
 * takeProfitFractionBps of the remainder once value is +takeProfitBps
 * above buy cost (gated on soldBps === 0, so it never re-fires on the
 * same threshold); stop-loss sells 100% of the remainder once value is
 * -stopLossBps below the REMAINING cost basis. Both also guard a
 * graduated position waiting out its remaining 50% (stop-loss only — the
 * liftoff half-sell already took the first 50%).
 */
export function exitActionsFor(position, nowMs, graduated, opts = {}) {
  if (!position || position.status !== 'open') return [];
  const soldBps = position.soldBps ?? 0;
  if (soldBps >= 10000) return [];
  const boughtAtMs = position.boughtAtMs;
  const graduatedAtMs = position.graduatedAtMs ?? null;
  const takeProfitBps = opts.takeProfitBps ?? PROFIT_EXITS.takeProfitBps;
  const takeProfitFractionBps = opts.takeProfitFractionBps ?? PROFIT_EXITS.takeProfitFractionBps;
  const stopLossBps = opts.stopLossBps ?? PROFIT_EXITS.stopLossBps;
  const currentValueWei = opts.currentValueWei ?? null;
  const progressExitBps = opts.progressExitBps ?? 7500;
  const progressBps = opts.progressBps ?? null;
  const noTradeExitMin = opts.noTradeExitMin ?? EXIT.noTradeExitMin;
  // opts.lastTradeMs: newest trade timestamp (ms) excluding our own buy;
  // undefined = trade lookup failed (rule skipped this scan); 0 = no other
  // trades at all. The runner computes it via lastTradeMsExcludingBuy.
  const lastTradeMs = opts.lastTradeMs;

  // Cost basis of the REMAINING position (buyEth + buy gas, pro-rated by
  // what is still held). For an untouched position this is the full cost.
  const buyCostWei = positionPnl(position).buyCostWei;
  const remainingCostWei = (buyCostWei * BigInt(10000 - soldBps)) / 10000n;
  const valueBpsOf = (valueWei, costWei) =>
    costWei > 0n ? Number((valueWei * 10000n) / costWei) : 0;
  const stopLossHit =
    currentValueWei !== null &&
    currentValueWei * 10000n <= remainingCostWei * BigInt(10000 - stopLossBps);

  if (!graduated) {
    if (nowMs >= boughtAtMs + EXIT.cutLossAfterMin * 60000) {
      return [{ type: 'cut-loss-curve', fractionBps: 10000, reason: `not graduated ${EXIT.cutLossAfterMin / 60}h after buy — selling back on the curve` }];
    }
    // No-trade exit (user, 2026-11-12: sniper max 30 min — if no
    // transactions after our buy, sell right away; fee loss is fine,
    // getting stuck is not). Fires on the curve regardless of P&L.
    // A token that graduated had buys after ours, so lastTradeMs >
    // boughtAtMs there and this rule naturally never fires on it.
    if (
      lastTradeMs !== undefined &&
      nowMs >= boughtAtMs + noTradeExitMin * 60000 &&
      lastTradeMs <= boughtAtMs
    ) {
      return [{ type: 'no-trade-curve', fractionBps: 10000, reason: `no trades since buy for ${noTradeExitMin} min — selling 100% back on the curve (dead token, exit rather than hold)` }];
    }
    // Anomaly exit (user, 2026-11-12: if a holder dumps, sell out
    // immediately — fee loss is fine, getting stuck is not). Fires on the
    // curve regardless of P&L when a significant holder's sell fraction
    // (from maxSellFracBps, computed by the runner from trade history)
    // exceeds maxSellFracBps. opts.worstSellFracBps undefined = not
    // checked this scan (trade lookup failed) — the rule is skipped.
    const maxSellFracBps = opts.maxSellFracBps ?? 2000;
    const worstSellFracBps = opts.worstSellFracBps;
    if (
      worstSellFracBps !== undefined &&
      worstSellFracBps !== null &&
      worstSellFracBps > maxSellFracBps
    ) {
      return [{ type: 'anomaly-sell-curve', fractionBps: 10000, reason: `anomaly: a significant holder already sold ${worstSellFracBps / 100}% of their buys (max ${maxSellFracBps / 100}%) — selling 100% back on the curve immediately` }];
    }
    // exit at 75-80%): sell 100% of the remainder on the curve once
    // progress reaches progressExitBps AND at least progressExitMinBuys
    // distinct outside buyers bought >= min size since our buy (2-BUY
    // CONFIRMATION, user 2026-11-13) — or immediately once progress
    // reaches the safety cap progressExitCapBps, whichever comes first.
    // Both need the outside-progress gate. Fires regardless of soldBps
    // (it sells whatever is left after an earlier take-profit). If
    // neither fires, fall through to the TP/SL checks — a stalled
    // position is handled by the no-trade exit.
    const progressExitMinOutsideBps = opts.progressExitMinOutsideBps ?? 500;
    const atBuyBps = position.progressBpsAtBuy ?? null;
    const minBuys = opts.progressExitMinBuys ?? 2;
    const outsideBuys = opts.outsideBuys; // number | undefined (undefined = not counted this scan)
    const capBps = opts.progressExitCapBps ?? 8500;
    const outsideOk = progressBps !== null && atBuyBps !== null && progressBps - atBuyBps >= progressExitMinOutsideBps;
    if (outsideOk && progressBps >= capBps) {
      return [{ type: 'progress-exit-curve', fractionBps: 10000, reason: `progress ${progressBps} bps >= safety cap ${capBps} bps (+${progressBps - atBuyBps} bps outside buying since our buy) — selling 100% back on the curve before graduation risk grows` }];
    }
    if (outsideOk && progressBps >= progressExitBps && outsideBuys !== undefined && outsideBuys >= minBuys) {
      return [{ type: 'progress-exit-curve', fractionBps: 10000, reason: `progress ${progressBps} bps >= exit ${progressExitBps} bps (+${progressBps - atBuyBps} bps outside buying, ${outsideBuys} distinct outside buys >= min size since our buy) — selling 100% back on the curve` }];
    }
    if (currentValueWei !== null) {
      if (stopLossHit) {
        return [{ type: 'stop-loss-curve', fractionBps: 10000, reason: `stop-loss: sell value ${ethers.formatEther(currentValueWei)} ETH is ${10000 - valueBpsOf(currentValueWei, remainingCostWei)} bps below remaining cost ${ethers.formatEther(remainingCostWei)} ETH — selling 100% back on the curve` }];
      }
      if (soldBps === 0 && currentValueWei * 10000n >= buyCostWei * BigInt(10000 + takeProfitBps)) {
        return [{ type: 'take-profit-curve', fractionBps: takeProfitFractionBps, reason: `take-profit: sell value ${ethers.formatEther(currentValueWei)} ETH is +${takeProfitBps / 100}% vs buy cost ${ethers.formatEther(buyCostWei)} ETH — selling ${takeProfitFractionBps / 100}% on the curve` }];
      }
    }
    return [];
  }

  // Graduated: the clock starts at graduatedAtMs (first observed graduation).
  const gradMs = graduatedAtMs ?? nowMs;
  if (soldBps === 0) {
    return [{ type: 'sell-half-router', fractionBps: 5000, reason: 'graduated — selling first 50% via router' }];
  }
  if (soldBps === 5000) {
    if (nowMs >= gradMs + EXIT.maxHoldAfterLiftoffMin * 60000) {
      return [{ type: 'force-sell-router', fractionBps: 10000, reason: `graduation+${EXIT.maxHoldAfterLiftoffMin / 60}h max hold reached — force-selling remainder` }];
    }
    if (nowMs >= gradMs + EXIT.remainingSellDelayMin * 60000) {
      return [{ type: 'sell-rest-router', fractionBps: 10000, reason: `graduation+${EXIT.remainingSellDelayMin / 60}h — selling remaining 50% via router` }];
    }
    // Waiting window: stop-loss still guards the remainder.
    if (stopLossHit) {
      return [{ type: 'stop-loss-router', fractionBps: 10000, reason: `stop-loss: sell value ${ethers.formatEther(currentValueWei)} ETH is ${10000 - valueBpsOf(currentValueWei, remainingCostWei)} bps below remaining cost ${ethers.formatEther(remainingCostWei)} ETH — selling 100% via router` }];
    }
  }
  return [];
}

/**
 * P&L for one closed (or partially sold) position.
 * Position: { buyEthWei, buyGasWei, sells: [{ nativeOutWei, gasWei }] }.
 * All amounts are wei strings/BigInts. Returns BigInts + formatted ETH.
 */
export function positionPnl(position) {
  const buyCostWei = BigInt(position.buyEthWei ?? '0') + BigInt(position.buyGasWei ?? '0');
  let receivedWei = 0n;
  let sellGasWei = 0n;
  for (const s of position.sells ?? []) {
    receivedWei += BigInt(s.nativeOutWei ?? '0');
    sellGasWei += BigInt(s.gasWei ?? '0');
  }
  const netWei = receivedWei - sellGasWei - buyCostWei;
  return {
    buyCostWei,
    receivedWei,
    sellGasWei,
    netWei,
    netEth: ethers.formatEther(netWei),
  };
}

/** Aggregate P&L across positions. */
export function summarizePnl(positions) {
  let spentWei = 0n;
  let receivedWei = 0n;
  let netWei = 0n;
  let open = 0;
  let closed = 0;
  for (const p of positions ?? []) {
    const pnl = positionPnl(p);
    spentWei += pnl.buyCostWei;
    receivedWei += pnl.receivedWei;
    netWei += pnl.netWei;
    if (p.status === 'open') open += 1;
    else closed += 1;
  }
  return { spentWei, receivedWei, netWei, netEth: ethers.formatEther(netWei), open, closed, count: (positions ?? []).length };
}

/**
 * Realized net P&L (wei) of sniper positions BOUGHT today (UTC), counting
 * only CLOSED positions (status !== 'open'). Open positions are unrealized
 * and never count toward the daily loss limit.
 */
export function dailyRealizedNetWei({ positions, nowMs = Date.now() } = {}) {
  const day = todayUtc(new Date(nowMs));
  let net = 0n;
  for (const p of positions ?? []) {
    if (p.status === 'open') continue;
    if (todayUtc(new Date(p.boughtAtMs ?? 0)) !== day) continue;
    net += positionPnl(p).netWei;
  }
  return net;
}

/** Uniswap V2 Swap event topic0 (pair Swap logs). */
export const SWAP_EVENT_TOPIC = '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822';

/**
 * ETH received by a router sell, read from the Swap event(s) in its
 * receipt. A token -> WETH swap emits exactly one Swap log whose nonzero
 * amountOut is the WETH amount (= ETH after the 1:1 unwrap). Returns
 * BigInt wei, or null when the receipt has no decodable Swap event —
 * the caller must FAIL CLOSED on null (never record 0 proceeds).
 * This replaces the wallet-balance-delta measurement for ROUTER sells:
 * when proceeds go to the Safe, the selling wallet's delta is ~0 and
 * would record every streamed sell as a ~100% loss.
 */
export function swapEventNativeOutWei(receipt) {
  for (const log of receipt?.logs ?? []) {
    if ((log.topics?.[0] ?? '').toLowerCase() !== SWAP_EVENT_TOPIC) continue;
    try {
      const [, , a0out, a1out] = ethers.AbiCoder.defaultAbiCoder().decode(
        ['uint256', 'uint256', 'uint256', 'uint256'], log.data);
      return a0out > 0n ? a0out : a1out;
    } catch {
      continue; // undecodable Swap log — keep looking, fail closed below
    }
  }
  return null;
}

/**
 * Profit Safe-streaming threshold (wei). 0n = streaming disabled (no
 * Safe address configured, or threshold unparsable). Default threshold
 * is 1 ETH when only the address is set.
 */
export function profitSafeThresholdWei(config) {
  if (!config?.profitSafeAddress || !ethers.isAddress(String(config.profitSafeAddress))) return 0n;
  try {
    const t = ethers.parseEther(String(config.profitSafeThresholdEth ?? '1'));
    return t > 0n ? t : 0n;
  } catch {
    return 0n;
  }
}

/**
 * Where a router sell's proceeds go. Returns the checksummed Safe
 * address when the selling wallet holds MORE than the threshold (strict
 * >: at exactly the threshold proceeds stay in the wallet), else null
 * (proceeds return to the selling wallet). Curve sells never use this
 * — launchpad.sell has no recipient parameter and always pays the
 * caller. Pure function: the threshold logic is unit-tested, the live
 * wiring (balBefore -> this -> router `to`) is in scripts/sniper.mjs.
 */
export function profitSafeRecipient({ config, walletBalanceWei } = {}) {
  const thresholdWei = profitSafeThresholdWei(config);
  if (thresholdWei === 0n) return null;
  return BigInt(walletBalanceWei ?? '0') > thresholdWei
    ? ethers.getAddress(String(config.profitSafeAddress))
    : null;
}

/**
 * Daily loss guard (user, 2026-11-11: max 5% loss/day on the sniper wallet).
 * limitWei = walletBalanceWei * maxDailyLossBps / 10000 (default 500 bps).
 * Returns { reached, limitWei, realizedNetWei }.
 * reached when today's realized net <= -limitWei. Exits are never blocked —
 * only new buys stop.
 * minBalanceWei (optional, default 0n = no floor): floors the denominator.
 * Safe-streaming converges selling wallets toward the threshold (1 ETH),
 * which would shrink the limit to 5% of ~1 ETH; the floor keeps the
 * guard from ever getting tighter than 5% of the working capital it
 * protects. Above the floor the guard behaves exactly as before.
 */
export function dailyLossLimitReached({ positions, walletBalanceWei, maxDailyLossBps = 500, nowMs = Date.now(), minBalanceWei = 0n } = {}) {
  const balanceWei = BigInt(walletBalanceWei ?? '0');
  const floorWei = BigInt(minBalanceWei ?? '0');
  const baseWei = balanceWei > floorWei ? balanceWei : floorWei;
  const limitWei = (baseWei * BigInt(maxDailyLossBps ?? 500)) / 10000n;
  const realizedNetWei = dailyRealizedNetWei({ positions, nowMs });
  return { reached: realizedNetWei <= -limitWei, limitWei, realizedNetWei };
}

/**
 * Points estimate for ONE sniped mission IF it liftoffs, at buyEth.
 * crew +150 is UNVERIFIED for outside (non-GB) missions — flagged here
 * so callers never present it as certain. Fuel (buyEth * 1000) is certain
 * (buy + hold 60 min, LIFO; buys >= 0.0005 ETH).
 */
export function estimateSniperPoints(buyEth) {
  const fuel = Math.floor(Number(buyEth) * 1000);
  return { crew: 150, crewUnverified: true, fuel, total: 150 + fuel };
}

/** Fresh daily state for the sniper (UTC day). `seen` persists across days. */
export function freshSniperState(date = new Date()) {
  return { version: 1, dateUtc: todayUtc(date), buysToday: 0, lastSniperWalletIndex: null, lastCreatedBlock: null, seen: {}, positions: [] };
}

export function sniperStateFor(state, date = new Date()) {
  if (!state || typeof state !== 'object') return freshSniperState(date);
  if (state.dateUtc !== todayUtc(date)) {
    return { ...freshSniperState(date), lastSniperWalletIndex: state.lastSniperWalletIndex ?? null, lastCreatedBlock: state.lastCreatedBlock ?? null, seen: state.seen ?? {}, positions: state.positions ?? [] };
  }
  return {
    version: state.version ?? 1,
    dateUtc: state.dateUtc,
    buysToday: state.buysToday ?? 0,
    lastSniperWalletIndex: state.lastSniperWalletIndex ?? null,
    lastCreatedBlock: state.lastCreatedBlock ?? null,
    seen: state.seen ?? {},
    positions: state.positions ?? [],
  };
}

/** Own-GB token addresses (lowercased) to exclude from sniping. */
export function ownTokenExclusions(gbState, gbQueue) {
  const out = new Set([T0_TOKEN.toLowerCase()]);
  for (const m of gbState?.missions ?? []) {
    if (typeof m?.token === 'string') out.add(m.token.toLowerCase());
  }
  const queue = gbQueue?.queue ?? (Array.isArray(gbQueue) ? gbQueue : []);
  for (const d of queue) {
    if (typeof d?.token === 'string') out.add(d.token.toLowerCase());
  }
  return out;
}
