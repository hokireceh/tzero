// Autofuel logic — pure, testable helpers. No network, no signing here.
// The runner (scripts/autofuel.mjs) owns network calls and broadcasting.
// Safety rules, all enforced here and in the runner:
//   - disabled unless config.enabled === true AND the runner gets --live
//   - every financial parameter must be present and in range; missing or
//     out-of-range values are rejected, never defaulted
//   - one buy per mission, ever (tracked in state)
//   - daily spend cap in ETH per UTC day, tracked in state
//   - on-chain progress must be re-checked before buying (API progress can
//     lag the chain — a mission shown at ~95% may already be graduated)
import { ethers } from 'ethers';

export const SLIPPAGE_BPS_MIN = 10; // 0.1%
export const SLIPPAGE_BPS_MAX = 5000; // 50% (frontend range)

export function validateConfig(config) {
  const errors = [];
  if (!config || typeof config !== 'object') return ['automation config is missing or not an object'];
  if (config.enabled !== true) errors.push('enabled must be true (it is false — autofuel stays in dry-run)');
  if (typeof config.minProgressPercent !== 'number' || config.minProgressPercent <= 0 || config.minProgressPercent > 100) {
    errors.push('minProgressPercent must be a number between 0 and 100');
  }
  if (typeof config.buyEthPerMission !== 'number' || !(config.buyEthPerMission > 0)) {
    errors.push('buyEthPerMission must be a number > 0 (ETH per buy)');
  }
  if (typeof config.maxSpendEthPerDayUtc !== 'number' || !(config.maxSpendEthPerDayUtc > 0)) {
    errors.push('maxSpendEthPerDayUtc must be a number > 0 (daily cap in ETH, UTC day)');
  }
  if (typeof config.maxBuysPerDay !== 'number' || !Number.isInteger(config.maxBuysPerDay) || config.maxBuysPerDay < 1) {
    errors.push('maxBuysPerDay must be an integer >= 1');
  }
  if (typeof config.slippageBps !== 'number' || config.slippageBps < SLIPPAGE_BPS_MIN || config.slippageBps > SLIPPAGE_BPS_MAX) {
    errors.push(`slippageBps must be between ${SLIPPAGE_BPS_MIN} and ${SLIPPAGE_BPS_MAX}`);
  }
  if (typeof config.gasReserveEth !== 'number' || config.gasReserveEth < 0) {
    errors.push('gasReserveEth must be a number >= 0');
  }
  if (config.buyEthPerMission > 0 && config.maxSpendEthPerDayUtc > 0 && config.buyEthPerMission > config.maxSpendEthPerDayUtc) {
    errors.push('buyEthPerMission must not exceed maxSpendEthPerDayUtc');
  }
  return errors;
}

/** Pure candidate selection from a /api/home payload. */
export function selectCandidates(home, config, boughtTokens) {
  if (!home || !Array.isArray(home.closest)) return [];
  const bought = new Set(boughtTokens ?? []);
  const excluded = new Set((config.excludeSymbols ?? []).map((s) => String(s).toUpperCase()));
  return home.closest
    .filter((m) => typeof m.progressPercent === 'number')
    .filter((m) => m.progressPercent >= config.minProgressPercent)
    .filter((m) => m.graduated !== true)
    .filter((m) => !bought.has(m.token?.toLowerCase()))
    .filter((m) => !excluded.has(String(m.symbol ?? '').toUpperCase()))
    .sort((a, b) => b.progressPercent - a.progressPercent)
    .map((m) => ({ token: m.token, symbol: m.symbol, name: m.name, progressPercent: m.progressPercent }));
}

/** minTokensOut for a given slippage, in integer token units. */
export function computeMinOut(tokensOut, slippageBps) {
  const out = BigInt(tokensOut);
  return (out * BigInt(10000 - slippageBps)) / 10000n;
}

export function todayUtc(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

/** Daily state, reset when the UTC date changes. Spent is tracked in wei (string). */
export function freshDailyState(date = new Date()) {
  return { dateUtc: todayUtc(date), spentWei: '0', buys: [] };
}

export function dailyStateFor(state, date = new Date()) {
  if (!state || state.dateUtc !== todayUtc(date)) return freshDailyState(date);
  return { dateUtc: state.dateUtc, spentWei: state.spentWei ?? '0', buys: state.buys ?? [] };
}

export function remainingWeiToday(state, maxSpendEthPerDayUtc) {
  const cap = ethers.parseEther(String(maxSpendEthPerDayUtc));
  const spent = BigInt(state.spentWei ?? '0');
  return cap > spent ? cap - spent : 0n;
}

export function ethToWei(eth) {
  return ethers.parseEther(String(eth));
}
