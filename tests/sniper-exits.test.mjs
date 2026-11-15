// Offline unit tests for the sniper profit-first exits (user decision,
// 2026-11-11 21:45 WIB: sniper is for profit; points come from GB).
// No network. Run: npm test.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ethers } from 'ethers';
import { blockedTrader, buyWeiRange, exitActionsFor, freshSniperState, gbPatternBuy, isCrewSeriesSymbol, isCrewToken, isHotFreshToken, isOrSeriesSymbol, isWatchedCreator, lastTradeMsExcludingBuy, maxHolderShareBps, maxProgressBpsFor, maxSellFracBps, nextSniperWalletIndex, opportunityBuyWei, progressBpsAtBuy, qualifyingBuyersFromTrades, sniperStateFor, validateSniperConfig } from '../src/tzero/sniper.mjs';

const NOW = new Date('2026-11-11T15:00:00Z').getTime();
const eth = (s) => ethers.parseEther(s);
const HOUR = 3600000;

// Open position, bought 0.01 ETH + 0 gas 30 min ago, nothing sold yet.
const pos = (over = {}) => ({
  token: '0x0000000000000000000000000000000000000001',
  boughtAtMs: NOW - 30 * 60000,
  graduatedAtMs: null,
  soldBps: 0,
  status: 'open',
  buyEthWei: eth('0.01').toString(),
  buyGasWei: eth('0').toString(),
  sells: [],
  ...over,
});
const types = (actions) => actions.map((a) => a.type);

test('take-profit triggers at exactly +50% on the curve', () => {
  const actions = exitActionsFor(pos(), NOW, false, { currentValueWei: eth('0.015') });
  assert.deepEqual(types(actions), ['take-profit-curve']);
  assert.equal(actions[0].fractionBps, 5000);
});

test('take-profit triggers above +50%', () => {
  assert.deepEqual(types(exitActionsFor(pos(), NOW, false, { currentValueWei: eth('0.02') })), ['take-profit-curve']);
});

test('take-profit does not trigger below +50%', () => {
  assert.deepEqual(exitActionsFor(pos(), NOW, false, { currentValueWei: eth('0.0149') }), []);
  assert.deepEqual(exitActionsFor(pos(), NOW, false, { currentValueWei: eth('0.011') }), []);
});

test('take-profit does not re-fire after 50% already sold', () => {
  // Remaining half is worth +50% vs its remaining cost (0.0075 vs 0.005),
  // but soldBps is 5000 — the take-profit already fired once.
  const actions = exitActionsFor(pos({ soldBps: 5000 }), NOW, false, { currentValueWei: eth('0.0075') });
  assert.deepEqual(actions, []);
});

test('stop-loss triggers at exactly -30% on the curve', () => {
  const actions = exitActionsFor(pos(), NOW, false, { currentValueWei: eth('0.007') });
  assert.deepEqual(types(actions), ['stop-loss-curve']);
  assert.equal(actions[0].fractionBps, 10000);
});

test('stop-loss triggers below -30%', () => {
  assert.deepEqual(types(exitActionsFor(pos(), NOW, false, { currentValueWei: eth('0.005') })), ['stop-loss-curve']);
});

test('stop-loss does not trigger above -30%', () => {
  assert.deepEqual(exitActionsFor(pos(), NOW, false, { currentValueWei: eth('0.0071') }), []);
  assert.deepEqual(exitActionsFor(pos(), NOW, false, { currentValueWei: eth('0.009') }), []);
});

test('no value quote means no profit exits (time exits still evaluated)', () => {
  assert.deepEqual(exitActionsFor(pos(), NOW, false), []);
  assert.deepEqual(exitActionsFor(pos(), NOW, false, { currentValueWei: null }), []);
});

test('cut-loss beats stop-loss past 4h', () => {
  const old = pos({ boughtAtMs: NOW - 5 * HOUR });
  assert.deepEqual(types(exitActionsFor(old, NOW, false, { currentValueWei: eth('0.005') })), ['cut-loss-curve']);
});

test('4h cut-loss unchanged without a value quote', () => {
  const old = pos({ boughtAtMs: NOW - 5 * HOUR });
  assert.deepEqual(types(exitActionsFor(old, NOW, false)), ['cut-loss-curve']);
  const fresh = pos({ boughtAtMs: NOW - 3 * HOUR });
  assert.deepEqual(exitActionsFor(fresh, NOW, false), []);
});

test('liftoff exits unchanged: half at graduation, rest at +2h, force at +6h', () => {
  // Sold 0, graduated just now -> sell half via router (even at +50% value:
  // the liftoff half-sell takes precedence over take-profit).
  const justGrad = pos({ graduatedAtMs: NOW });
  assert.deepEqual(types(exitActionsFor(justGrad, NOW, true, { currentValueWei: eth('0.02') })), ['sell-half-router']);
  // Sold half, 1h after graduation -> waiting window, no action.
  const waiting = pos({ soldBps: 5000, graduatedAtMs: NOW - 1 * HOUR });
  assert.deepEqual(exitActionsFor(waiting, NOW, true), []);
  // Sold half, 2h after graduation -> sell rest.
  const due = pos({ soldBps: 5000, graduatedAtMs: NOW - 121 * 60000 });
  assert.deepEqual(types(exitActionsFor(due, NOW, true)), ['sell-rest-router']);
  // Sold half, 6h after graduation -> force-sell.
  const forced = pos({ soldBps: 5000, graduatedAtMs: NOW - 361 * 60000 });
  assert.deepEqual(types(exitActionsFor(forced, NOW, true)), ['force-sell-router']);
});

test('stop-loss fires on a graduated position in the waiting window', () => {
  // Remaining half cost 0.005 ETH; value 0.0035 = exactly -30%.
  const waiting = pos({ soldBps: 5000, graduatedAtMs: NOW - 1 * HOUR });
  const actions = exitActionsFor(waiting, NOW, true, { currentValueWei: eth('0.0035') });
  assert.deepEqual(types(actions), ['stop-loss-router']);
  assert.equal(actions[0].fractionBps, 10000);
});

test('stop-loss does not fire on a graduated position above -30%', () => {
  const waiting = pos({ soldBps: 5000, graduatedAtMs: NOW - 1 * HOUR });
  assert.deepEqual(exitActionsFor(waiting, NOW, true, { currentValueWei: eth('0.0036') }), []);
});

test('validateSniperConfig accepts the new fields, rejects out-of-range', () => {
  const base = {
    enabled: true,
    buyEth: '0.01',
    maxBuysPerDayUtc: 3,
    maxProgressBps: 5000,
    maxAgeMin: 10,
    minDistinctBuyers: 2,
    sniperWallet: 1,
    slippageBps: 100,
    gasReserveEth: '0.002',
    maxDailyLossBps: 500,
    takeProfitBps: 5000,
    takeProfitFractionBps: 5000,
    stopLossBps: 3000,
  };
  assert.deepEqual(validateSniperConfig(base), []);
  for (const field of ['takeProfitBps', 'takeProfitFractionBps', 'stopLossBps']) {
    assert.ok(validateSniperConfig({ ...base, [field]: 0 }).length > 0, `${field}=0 rejected`);
    assert.ok(validateSniperConfig({ ...base, [field]: 10001 }).length > 0, `${field}=10001 rejected`);
    assert.ok(validateSniperConfig({ ...base, [field]: '5000' }).length > 0, `${field} as string rejected`);
  }
});

test('opportunityBuyWei: deterministic tiers by setup — jackpot <10% buys max, crew/GB-pattern buys crew size, else min', () => {
  const cfg = { buyEth: '0.05', buyEthMin: '0.05', buyEthMax: '0.10', buySizeJackpotBps: 1000, buySizeCrewEth: '0.075' };
  assert.deepEqual(buyWeiRange(cfg), { minWei: eth('0.05'), maxWei: eth('0.10') });
  // Jackpot: progress below 1000 bps buys max, even for a plain token.
  assert.deepEqual(opportunityBuyWei({ config: cfg, candidate: { progressBps: 0 } }), { wei: eth('0.10'), tier: 'jackpot' });
  assert.deepEqual(opportunityBuyWei({ config: cfg, candidate: { progressBps: 999 } }), { wei: eth('0.10'), tier: 'jackpot' });
  // Jackpot beats crew when both apply.
  assert.deepEqual(opportunityBuyWei({ config: cfg, candidate: { progressBps: 500, crew: true } }), { wei: eth('0.10'), tier: 'jackpot' });
  // Crew / GB-pattern at higher progress buys the crew size.
  assert.deepEqual(opportunityBuyWei({ config: cfg, candidate: { progressBps: 2000, crew: true } }), { wei: eth('0.075'), tier: 'crew' });
  assert.deepEqual(opportunityBuyWei({ config: cfg, candidate: { progressBps: 4000, gbPattern: true } }), { wei: eth('0.075'), tier: 'crew' });
  // Boundary: exactly 1000 bps is NOT jackpot; plain candidates buy min.
  assert.deepEqual(opportunityBuyWei({ config: cfg, candidate: { progressBps: 1000 } }), { wei: eth('0.05'), tier: 'standard' });
  assert.deepEqual(opportunityBuyWei({ config: cfg, candidate: { progressBps: 2500 } }), { wei: eth('0.05'), tier: 'standard' });
  // Missing progress fails safe to standard (never max on unknown data).
  assert.deepEqual(opportunityBuyWei({ config: cfg, candidate: {} }), { wei: eth('0.05'), tier: 'standard' });
  // No range -> fixed buyEth.
  assert.deepEqual(opportunityBuyWei({ config: { buyEth: '0.05' }, candidate: { progressBps: 100 } }), { wei: eth('0.05'), tier: 'fixed' });
});

test('validateSniperConfig: buy-size range must be valid, >= 0.01, min <= max, 0.001 multiple', () => {
  const base = {
    enabled: true,
    buyEth: '0.05',
    maxProgressBps: 3000,
    maxAgeMin: 10,
    minDistinctBuyers: 2,
    sniperWallet: 1,
    slippageBps: 100,
    gasReserveEth: '0.002',
    buyEthMin: '0.04',
    buyEthMax: '0.06',
  };
  assert.deepEqual(validateSniperConfig(base), []);
  assert.ok(validateSniperConfig({ ...base, buyEthMin: '0.009' }).length > 0, 'min below 0.01 rejected (crew)');
  assert.ok(validateSniperConfig({ ...base, buyEthMin: '0.07' }).length > 0, 'min above max rejected');
  assert.ok(validateSniperConfig({ ...base, buyEthMax: '0.0605' }).length > 0, 'non-0.001-multiple range rejected');
  assert.ok(validateSniperConfig({ ...base, buyEthMin: 'abc' }).length > 0, 'non-numeric min rejected');
  assert.ok(validateSniperConfig({ ...base, buyEthMin: undefined, buyEthMax: '0.06' }).length > 0, 'max without min rejected');
});

test('validateSniperConfig: opportunity-sizing fields must sit inside the buy-size range', () => {
  const base = {
    enabled: true,
    buyEth: '0.05',
    maxProgressBps: 3000,
    maxAgeMin: 10,
    minDistinctBuyers: 2,
    sniperWallet: 1,
    slippageBps: 100,
    gasReserveEth: '0.002',
    buyEthMin: '0.05',
    buyEthMax: '0.10',
    buySizeJackpotBps: 1000,
    buySizeCrewEth: '0.075',
  };
  assert.deepEqual(validateSniperConfig(base), []);
  assert.ok(validateSniperConfig({ ...base, buySizeCrewEth: '0.11' }).length > 0, 'crew size above max rejected');
  assert.ok(validateSniperConfig({ ...base, buySizeCrewEth: '0.04' }).length > 0, 'crew size below min rejected');
  assert.ok(validateSniperConfig({ ...base, buySizeCrewEth: '0.0755' }).length > 0, 'crew size off the 0.001 step rejected');
  assert.ok(validateSniperConfig({ ...base, buySizeCrewEth: 'abc' }).length > 0, 'non-numeric crew size rejected');
  assert.ok(validateSniperConfig({ ...base, buySizeJackpotBps: 0 }).length > 0, 'jackpot threshold 0 rejected');
  assert.ok(validateSniperConfig({ ...base, buySizeJackpotBps: 10001 }).length > 0, 'jackpot threshold >10000 rejected');
  assert.ok(validateSniperConfig({ ...base, buySizeJackpotBps: '1000' }).length > 0, 'jackpot threshold as string rejected');
});

test('sniper wallet rotates round-robin across all funded wallets (full cycle)', () => {
  const funded = [1, 2, 3, 4, 5];
  assert.equal(nextSniperWalletIndex({ lastIndex: null, fundedIndices: funded }), 1);
  assert.equal(nextSniperWalletIndex({ lastIndex: 1, fundedIndices: funded }), 2);
  assert.equal(nextSniperWalletIndex({ lastIndex: 5, fundedIndices: funded }), 1);
  assert.equal(nextSniperWalletIndex({ lastIndex: 3, fundedIndices: [1, 2, 4, 5] }), 4);
  assert.equal(nextSniperWalletIndex({ lastIndex: null, fundedIndices: [] }), null);
  // Full 20-cycle: successive picks cover every wallet exactly once.
  const all20 = Array.from({ length: 20 }, (_, i) => i + 1);
  let last = null;
  const seen = [];
  for (let k = 0; k < 20; k++) {
    const pick = nextSniperWalletIndex({ lastIndex: last, fundedIndices: all20 });
    seen.push(pick);
    last = pick;
  }
  assert.deepEqual(seen, all20);
});

test('sniper state preserves the rotation anchor across the UTC day rollover', () => {
  const today = new Date('2026-11-11T15:00:00Z');
  const state = { ...freshSniperState(today), lastSniperWalletIndex: 7, buysToday: 2 };
  const rolled = sniperStateFor(state, new Date('2026-11-12T00:05:00Z'));
  assert.equal(rolled.lastSniperWalletIndex, 7);
  assert.equal(rolled.buysToday, 0);
  const sameDay = sniperStateFor(state, today);
  assert.equal(sameDay.lastSniperWalletIndex, 7);
  assert.equal(sameDay.buysToday, 2);
});

// Crew-series (user 2026-11-15 ~19:03 WIB: "ya boleh dan atasi juga biar
// support nanti jika mereka ganti lagi" — the OR-only check is now a
// generic 2–3 letters + 4+ digits pattern: OR, CB, and any prefix the
// crew uses next. CB3672362/CB3673555/CB3674642 verified 2026-11-15,
// +0.2397 ETH across the three).
test('isCrewSeriesSymbol: 2-3 letters + 4+ digits, any prefix', () => {
  assert.equal(isCrewSeriesSymbol('OR1897672'), true);
  assert.equal(isCrewSeriesSymbol('or1966182'), true);
  assert.equal(isCrewSeriesSymbol('CB3672362'), true);
  assert.equal(isCrewSeriesSymbol('cb3766518'), true);
  assert.equal(isCrewSeriesSymbol('XY99999'), true);
  assert.equal(isCrewSeriesSymbol('ABC1234'), true);
  assert.equal(isCrewSeriesSymbol('OR1'), false); // digit floor: <4 digits is a short code, not a series
  assert.equal(isCrewSeriesSymbol('ZF15'), false);
  assert.equal(isCrewSeriesSymbol('T0'), false);
  assert.equal(isCrewSeriesSymbol('ORBCO27'), false);
  assert.equal(isCrewSeriesSymbol('OR'), false);
  assert.equal(isCrewSeriesSymbol('OR1897672A'), false);
  assert.equal(isCrewSeriesSymbol('ABCD12345'), false); // 4 letters = word-like ticker
  assert.equal(isCrewSeriesSymbol('MUSE'), false);
  assert.equal(isCrewSeriesSymbol(null), false);
  assert.equal(isCrewSeriesSymbol(''), false);
});

test('isOrSeriesSymbol: backward-compatible alias of isCrewSeriesSymbol', () => {
  assert.equal(isOrSeriesSymbol('CB3672362'), true);
  assert.equal(isOrSeriesSymbol('OR1897672'), true);
  assert.equal(isOrSeriesSymbol('MUSE'), false);
});

test('maxProgressBpsFor: OR-series gets the higher cap, others the normal cap', () => {
  assert.equal(maxProgressBpsFor({ symbol: 'OR1897672', config: { maxProgressBps: 3000, orSeriesMaxProgressBps: 5000 } }), 5000);
  assert.equal(maxProgressBpsFor({ symbol: 'CB3672362', config: { maxProgressBps: 3000, orSeriesMaxProgressBps: 5000 } }), 5000);
  assert.equal(maxProgressBpsFor({ symbol: 'MUSE', config: { maxProgressBps: 3000, orSeriesMaxProgressBps: 5000 } }), 3000);
  assert.equal(maxProgressBpsFor({ symbol: 'OR1966182', config: {} }), 5000);
  assert.equal(maxProgressBpsFor({ symbol: 'DURIAN', config: {} }), 3000);
  assert.equal(maxProgressBpsFor({ symbol: 'PLAIN', config: { maxProgressBps: 3000, orSeriesMaxProgressBps: 5000 }, crew: true }), 5000);
  assert.equal(maxProgressBpsFor({ symbol: 'PLAIN', config: { maxProgressBps: 3000, orSeriesMaxProgressBps: 5000 }, crew: false }), 3000);
});

// OR-crew wallet watch (user 2026-11-12: 3 wallets that own / often create
// OR-ticker tokens; #2 verified twice: OR1971531 + OR1806567).
const CREW = ['0x6b32E432c8fa93aCC7157643caB5a2B71169c442', '0x1865686544079c328A41dDaC3DFA393429DC2d74', '0x359cbca5652B81fA554AF07D198f253dd5819792'];

test('isWatchedCreator: case-insensitive, null-safe', () => {
  assert.equal(isWatchedCreator('0x1865686544079c328a41ddac3dfa393429dc2d74', CREW), true);
  assert.equal(isWatchedCreator('0X6B32E432C8FA93ACC7157643CAB5A2B71169C442', CREW), true);
  assert.equal(isWatchedCreator('0x004218a3CFf962910dAA98c4566A1C4212Ae4d4A', CREW), false);
  assert.equal(isWatchedCreator(null, CREW), false);
  assert.equal(isWatchedCreator('0x1865686544079c328A41dDaC3DFA393429DC2d74', []), false);
});

// Blocked traders (user 2026-11-12: the guard wallet must never snipe the
// same token as the fleet sniper — any of its trades blocks the token).
test('blockedTrader: any buy or sell by a blocked wallet blocks the token', () => {
  const GUARD = ['0x004218a3CFf962910dAA98c4566A1C4212Ae4d4A'];
  const buy = { trader: '0x004218a3cFf962910dAA98c4566A1C4212Ae4d4A', side: 'buy', nativeAmount: '0.03', tokenAmount: '1000000', timestamp: 1794420000 };
  const sell = { trader: '0x004218a3CFf962910dAA98c4566A1C4212Ae4d4A', side: 'sell', nativeAmount: '0.02', tokenAmount: '500000', timestamp: 1794420000 };
  const other = { trader: '0x1111111111111111111111111111111111111111', side: 'buy', nativeAmount: '0.05', tokenAmount: '2000000', timestamp: 1794420000 };
  assert.equal(blockedTrader([other, buy], GUARD), '0x004218a3cff962910daa98c4566a1c4212ae4d4a');
  assert.equal(blockedTrader([sell], GUARD), '0x004218a3cff962910daa98c4566a1c4212ae4d4a');
  assert.equal(blockedTrader([other], GUARD), null);
  assert.equal(blockedTrader([buy], []), null);
  assert.equal(blockedTrader([], GUARD), null);
  assert.equal(blockedTrader(null, GUARD), null);
});

// Feed-watcher trigger (user 2026-11-12: hunt harder for the next OR —
// OR2052871 graduated before the 1-min scan caught it).
test('isHotFreshToken: fresh OR / watched creator / single GB-sized buyer trigger', () => {
  const tok = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const base = { token: tok, feedItems: [], watchCreators: CREW, nowMs: NOW, createdAtMs: NOW - 30000 };
  const fresh = { token: tok, symbol: 'OR2052871', kind: 'buy', actor: '0x9999999999999999999999999999999999999999', nativeAmount: '0.011', timestamp: NOW / 1000 - 30 };
  // Fresh OR-series token (created 30s ago) triggers.
  assert.equal(isHotFreshToken({ ...base, symbol: 'OR2052871', feedItems: [fresh] }), true);
  // Same token but created 5 min ago does not (old token, recent trade).
  assert.equal(isHotFreshToken({ ...base, symbol: 'OR2052871', feedItems: [fresh], createdAtMs: NOW - 300000 }), false);
  // No creation time known: fail-closed, no trigger.
  assert.equal(isHotFreshToken({ ...base, symbol: 'OR2052871', feedItems: [fresh], createdAtMs: null }), false);
  // Fresh plain token with a watched-creator actor triggers.
  const crewBuy = { token: tok, symbol: 'PLAIN', kind: 'buy', actor: CREW[1], nativeAmount: '0.02', timestamp: NOW / 1000 - 10 };
  assert.equal(isHotFreshToken({ ...base, symbol: 'PLAIN', feedItems: [crewBuy] }), true);
  // Fresh single GB-sized buyer (0.03 ETH) triggers; dust (0.001) does not.
  const solo = { token: tok, symbol: 'PLAIN', kind: 'buy', actor: '0x8888888888888888888888888888888888888888', nativeAmount: '0.03', timestamp: NOW / 1000 - 10 };
  assert.equal(isHotFreshToken({ ...base, symbol: 'PLAIN', feedItems: [solo] }), true);
  assert.equal(isHotFreshToken({ ...base, symbol: 'PLAIN', feedItems: [{ ...solo, nativeAmount: '0.001' }] }), false);
  // Two distinct buyers, plain symbol: not hot (the normal scan handles it).
  const two = [solo, { ...solo, actor: '0x7777777777777777777777777777777777777777', nativeAmount: '0.02' }];
  assert.equal(isHotFreshToken({ ...base, symbol: 'PLAIN', feedItems: two }), false);
  // No trades and plain symbol: not hot. (A fresh OR symbol alone DOES
  // trigger — the scan re-checks buyers/progress before buying.)
  assert.equal(isHotFreshToken({ ...base, symbol: 'PLAIN', feedItems: [] }), false);
  assert.equal(isHotFreshToken({ ...base, symbol: 'OR2052871', feedItems: [] }), true);
});

test('isCrewToken: OR symbol, watched trader, watched feed actor all count', () => {
  const tok = '0x' + 'a'.repeat(40);
  assert.equal(isCrewToken({ symbol: 'OR1971531', trades: [], feedItems: [], token: tok, watchCreators: CREW }), true);
  assert.equal(isCrewToken({ symbol: 'PLAIN', trades: [{ trader: CREW[1] }], feedItems: [], token: tok, watchCreators: CREW }), true);
  assert.equal(isCrewToken({ symbol: 'PLAIN', trades: [], feedItems: [{ token: tok, actor: CREW[2] }], token: tok, watchCreators: CREW }), true);
  assert.equal(isCrewToken({ symbol: 'PLAIN', trades: [{ trader: '0x004218a3CFf962910dAA98c4566A1C4212Ae4d4A' }], feedItems: [], token: tok, watchCreators: CREW }), false);
  assert.equal(isCrewToken({ symbol: 'PLAIN', trades: [], feedItems: [{ token: tok, actor: CREW[0] }], token: '0x' + 'b'.repeat(40), watchCreators: CREW }), false);
  assert.equal(isCrewToken({ symbol: 'PLAIN', trades: [], feedItems: [], token: tok, watchCreators: [] }), false);
});

test('isCrewToken: fresh OR token with zero trades still counts as crew (0-buyer entry, user 2026-11-12)', () => {
  // An OR token seen via its feed `create` event has no trades yet — the
  // crew bypass must still fire on the symbol alone, so the sniper can
  // enter before the first buyer. A non-OR token with zero trades stays out.
  const tok = '0x' + 'a'.repeat(40);
  assert.equal(isCrewToken({ symbol: 'OR9999999', trades: [], feedItems: [], token: tok, watchCreators: CREW }), true);
  assert.equal(isCrewToken({ symbol: 'PLAIN', trades: [], feedItems: [], token: tok, watchCreators: CREW }), false);
});

test('max holder share: even split passes, whale fails, sells reduce net', () => {
  const trade = (trader, side, amount) => ({ trader, side, tokenAmount: String(amount) });
  // 4 buyers, 25% each -> 2500 bps.
  const even = [trade('0xa', 'buy', 100), trade('0xb', 'buy', 100), trade('0xc', 'buy', 100), trade('0xd', 'buy', 100)];
  assert.equal(maxHolderShareBps({ trades: even }), 2500);
  // BERRY case: one wallet 61.45% -> 6145 bps.
  const berry = [trade('0x9e1b', 'buy', 177340567), trade('0x9e1b', 'buy', 68365677), trade('0x0042', 'buy', 154144444)];
  assert.equal(maxHolderShareBps({ trades: berry }), 6145);
  // Sells reduce the whale's net: whale buys 90, sells 80 -> net 10 of 100 -> 1000 bps.
  const dumped = [trade('0xa', 'buy', 90), trade('0xa', 'sell', 80), trade('0xb', 'buy', 10)];
  assert.equal(maxHolderShareBps({ trades: dumped }), 1000);
  assert.equal(maxHolderShareBps({ trades: [] }), null);
  assert.equal(maxHolderShareBps({ trades: null }), null);
});

test('progress exit sells 100% on the curve at >=75% progress (sniper v2)', () => {
  const opts = { currentValueWei: eth('0.011'), progressBps: 7500, progressExitBps: 7500, progressExitMinOutsideBps: 500, outsideBuys: 2 };
  // Baseline 7000 bps at buy, now 7500: +500 bps outside buying + 2 outside buys -> fires.
  assert.deepEqual(types(exitActionsFor(pos({ progressBpsAtBuy: 7000 }), NOW, false, opts)), ['progress-exit-curve']);
  assert.equal(exitActionsFor(pos({ progressBpsAtBuy: 7000 }), NOW, false, opts)[0].fractionBps, 10000);
  // Below the exit line: no progress exit (value +10% is below take-profit).
  assert.deepEqual(exitActionsFor(pos({ progressBpsAtBuy: 7000 }), NOW, false, { ...opts, progressBps: 7499 }), []);
  // Fires on the remainder after a take-profit half-sell.
  assert.deepEqual(types(exitActionsFor(pos({ soldBps: 5000, progressBpsAtBuy: 7000 }), NOW, false, opts)), ['progress-exit-curve']);
  // Graduated positions follow the liftoff schedule, not the progress exit.
  assert.deepEqual(types(exitActionsFor(pos({ progressBpsAtBuy: 7000 }), NOW, true, { ...opts, progressBps: 10000 })), ['sell-half-router']);
});

test('progress exit needs outside progress after our buy — own buy pushing to 75% does not fire (OR9733218, user 2026-11-12)', () => {
  const opts = { currentValueWei: eth('0.011'), progressBps: 7500, progressExitBps: 7500, progressExitMinOutsideBps: 500, outsideBuys: 2 };
  // OR9733218: our 0.075 buy pushed progress to 75% by itself, sold 18s
  // later at -0.00149 ETH. Baseline == current (delta 0) -> no exit.
  assert.deepEqual(exitActionsFor(pos({ progressBpsAtBuy: 7500 }), NOW, false, opts), []);
  // Only +300 bps outside buying (delta < 500) -> still no exit.
  assert.deepEqual(exitActionsFor(pos({ progressBpsAtBuy: 7200 }), NOW, false, opts), []);
  // Exactly +500 bps outside buying -> fires.
  assert.deepEqual(types(exitActionsFor(pos({ progressBpsAtBuy: 7000 }), NOW, false, opts)), ['progress-exit-curve']);
  // No baseline (position bought before the rule) -> fail-closed, no exit.
  assert.deepEqual(exitActionsFor(pos(), NOW, false, opts), []);
  // Below 75% even with a big outside delta -> no exit.
  assert.deepEqual(exitActionsFor(pos({ progressBpsAtBuy: 1000 }), NOW, false, { ...opts, progressBps: 7000 }), []);
});

test('progress exit needs 2 distinct outside buys — 1 buy or an uncounted scan does not fire (user 2026-11-13)', () => {
  const base = { currentValueWei: eth('0.011'), progressBps: 7600, progressExitBps: 7500, progressExitMinOutsideBps: 500, progressExitMinBuys: 2, progressExitCapBps: 8500 };
  // +600 bps outside buying, but only 1 outside buy counted -> holds.
  assert.deepEqual(exitActionsFor(pos({ progressBpsAtBuy: 7000 }), NOW, false, { ...base, outsideBuys: 1 }), []);
  // Same wallet buying twice is still 1 distinct buyer -> holds.
  assert.deepEqual(exitActionsFor(pos({ progressBpsAtBuy: 7000 }), NOW, false, { ...base, outsideBuys: 1 }), []);
  // Lookup failed (outsideBuys undefined) -> fail-closed, holds.
  assert.deepEqual(exitActionsFor(pos({ progressBpsAtBuy: 7000 }), NOW, false, { ...base, outsideBuys: undefined }), []);
  // 2 distinct outside buys -> fires, 100% in one sell.
  const fired = exitActionsFor(pos({ progressBpsAtBuy: 7000 }), NOW, false, { ...base, outsideBuys: 2 });
  assert.deepEqual(types(fired), ['progress-exit-curve']);
  assert.equal(fired[0].fractionBps, 10000);
  // 3 buys also fires.
  assert.deepEqual(types(exitActionsFor(pos({ progressBpsAtBuy: 7000 }), NOW, false, { ...base, outsideBuys: 3 })), ['progress-exit-curve']);
});

test('progress exit safety cap at 85% fires without the 2-buy count (user 2026-11-13)', () => {
  const base = { currentValueWei: eth('0.011'), progressExitBps: 7500, progressExitMinOutsideBps: 500, progressExitMinBuys: 2, progressExitCapBps: 8500 };
  // 8500 bps, +1500 outside, ZERO outside buys counted -> cap fires (a
  // jackpot buy already ate ~67% of the curve; waiting would graduate it).
  const fired = exitActionsFor(pos({ progressBpsAtBuy: 7000 }), NOW, false, { ...base, progressBps: 8500, outsideBuys: 0 });
  assert.deepEqual(types(fired), ['progress-exit-curve']);
  assert.equal(fired[0].fractionBps, 10000);
  // 8400 bps (below the cap) with only 1 buy -> still holds.
  assert.deepEqual(exitActionsFor(pos({ progressBpsAtBuy: 7000 }), NOW, false, { ...base, progressBps: 8400, outsideBuys: 1 }), []);
  // Cap still needs the outside-progress gate: 8500 with only +100 bps
  // outside (our own buy pushed it there) -> holds.
  assert.deepEqual(exitActionsFor(pos({ progressBpsAtBuy: 8400 }), NOW, false, { ...base, progressBps: 8500, outsideBuys: 0 }), []);
  // Cap fires on the remainder after a take-profit half-sell too.
  assert.deepEqual(types(exitActionsFor(pos({ soldBps: 5000, progressBpsAtBuy: 7000 }), NOW, false, { ...base, progressBps: 8500, outsideBuys: 0 })), ['progress-exit-curve']);
});

test('progressBpsAtBuy: pre-buy progress + our tokens share of the curve', () => {
  // 340M tokens bought (0.047 ETH at 0% took ~43% of the curve):
  // 340_000_000 / 793_100_000 * 10000 = 4286 bps.
  assert.equal(progressBpsAtBuy({ preBuyProgressBps: 1000, buyTokensWei: eth('340000000') }), 5286);
  assert.equal(progressBpsAtBuy({ preBuyProgressBps: 0, buyTokensWei: eth('0') }), 0);
  assert.equal(progressBpsAtBuy({ preBuyProgressBps: 5000, buyTokensWei: eth('793100000') }), 15000);
});

test('config validation rejects out-of-range progress-exit outside-progress values', () => {
  const base = {
    enabled: true, buyEth: '0.05', maxProgressBps: 3000,
    maxAgeMin: 10, minDistinctBuyers: 2, sniperWallet: 1, slippageBps: 100, gasReserveEth: '0.002',
    progressExitMinOutsideBps: 500,
  };
  assert.deepEqual(validateSniperConfig(base), []);
  assert.ok(validateSniperConfig({ ...base, progressExitMinOutsideBps: -1 }).length > 0, 'negative rejected');
  assert.ok(validateSniperConfig({ ...base, progressExitMinOutsideBps: 10001 }).length > 0, '>10000 rejected');
  assert.ok(validateSniperConfig({ ...base, progressExitMinOutsideBps: '500' }).length > 0, 'string rejected');
});

test('config validation rejects out-of-range holder-share and progress-exit values', () => {
  const base = {
    enabled: true, buyEth: '0.05', maxBuysPerDayUtc: 3, maxProgressBps: 3000,
    maxAgeMin: 10, minDistinctBuyers: 2, sniperWallet: 1, slippageBps: 100, gasReserveEth: '0.002',
    maxHolderShareBps: 3000, progressExitBps: 7500,
  };
  assert.deepEqual(validateSniperConfig(base), []);
  for (const field of ['maxHolderShareBps', 'progressExitBps']) {
    assert.ok(validateSniperConfig({ ...base, [field]: 0 }).length > 0, `${field}=0 rejected`);
    assert.ok(validateSniperConfig({ ...base, [field]: 10001 }).length > 0, `${field}=10001 rejected`);
    assert.ok(validateSniperConfig({ ...base, [field]: '3000' }).length > 0, `${field} as string rejected`);
  }
});

test('no-trade exit fires at 30 min with no trades after our buy (user 2026-11-12)', () => {
  const p = pos(); // bought exactly 30 min ago
  const actions = exitActionsFor(p, NOW, false, { lastTradeMs: p.boughtAtMs });
  assert.deepEqual(types(actions), ['no-trade-curve']);
  assert.equal(actions[0].fractionBps, 10000);
});

test('no-trade exit fires when there are no other trades at all (lastTradeMs 0)', () => {
  assert.deepEqual(types(exitActionsFor(pos(), NOW, false, { lastTradeMs: 0 })), ['no-trade-curve']);
});

test('no-trade exit does NOT fire when someone traded after our buy', () => {
  const p = pos();
  assert.deepEqual(exitActionsFor(p, NOW, false, { lastTradeMs: p.boughtAtMs + 10 * 60000 }), []);
});

test('no-trade exit does NOT fire before 30 min', () => {
  const young = pos({ boughtAtMs: NOW - 29 * 60000 });
  assert.deepEqual(exitActionsFor(young, NOW, false, { lastTradeMs: young.boughtAtMs }), []);
});

test('no-trade exit does NOT fire when the trade lookup failed (lastTradeMs undefined)', () => {
  assert.deepEqual(exitActionsFor(pos(), NOW, false, {}), []);
});

test('lastTradeMsExcludingBuy ignores our buy tx, converts seconds to ms', () => {
  const buyTx = '0xAAA';
  const trades = [
    { txHash: '0xAAA', timestamp: 1794416000 }, // our buy — ignored
    { txHash: '0xBBB', timestamp: 1794416100 },
    { txHash: '0xCCC', timestamp: 1794415900 },
  ];
  assert.equal(lastTradeMsExcludingBuy({ trades, buyTx }), 1794416100000);
  assert.equal(lastTradeMsExcludingBuy({ trades: [{ txHash: '0xAAA', timestamp: 1794416000 }], buyTx }), 0);
  assert.equal(lastTradeMsExcludingBuy({ trades: null, buyTx }), null);
  assert.equal(lastTradeMsExcludingBuy({ trades: [], buyTx }), 0);
});

test('qualifyingBuyersFromTrades counts only distinct outside buys >= min size after our buy (trade-list fallback)', () => {
  const buyTx = '0xAAA';
  const buyTs = 1794416000; // our buy, in seconds
  const boughtAtMs = buyTs * 1000;
  const exclude = new Set(['0x004218a3cff962910daa98c4566a1c4212ae4d4a', '0xbce48917c41bb45ad15f859e4bf0e4eea74bad5c']);
  const t = (trader, side, nativeAmount, ts, txHash = '0xT') => ({ trader, side, nativeAmount, timestamp: ts, txHash });
  const trades = [
    t('0x1111111111111111111111111111111111111111', 'buy', '0.1', buyTs, buyTx), // our own buy — excluded
    t('0x2222222222222222222222222222222222222222', 'buy', '0.054', buyTs + 60), // counts
    t('0x2222222222222222222222222222222222222222', 'buy', '0.055', buyTs + 120), // same wallet — still 1
    t('0x3333333333333333333333333333333333333333', 'buy', '0.03', buyTs + 180), // counts (exactly min)
    t('0x4444444444444444444444444444444444444444', 'buy', '0.029', buyTs + 240), // below min — ignored
    t('0x5555555555555555555555555555555555555555', 'buy', '0.06', buyTs - 60), // before our buy — ignored
    t('0x6666666666666666666666666666666666666666', 'sell', '0.09', buyTs + 300), // sell — ignored
    t('0x004218a3CFf962910dAA98c4566A1C4212Ae4d4A', 'buy', '0.05', buyTs + 360), // excluded (guard wallet) — ignored
  ];
  const out = qualifyingBuyersFromTrades({ trades, buyTx, boughtAtMs, minNativeWei: eth('0.03'), exclude });
  assert.deepEqual([...out].sort(), ['0x2222222222222222222222222222222222222222', '0x3333333333333333333333333333333333333333']);
  assert.deepEqual([...qualifyingBuyersFromTrades({ trades: [], buyTx, boughtAtMs, minNativeWei: eth('0.03'), exclude })], []);
  assert.deepEqual([...qualifyingBuyersFromTrades({ trades: null, buyTx, boughtAtMs, minNativeWei: eth('0.03'), exclude })], []);
});

test('config validation accepts the 2-buy confirmation fields, rejects bad values', () => {
  const base = {
    enabled: true, buyEth: '0.05', maxBuysPerDayUtc: null, maxProgressBps: 3000,
    maxAgeMin: 10, minDistinctBuyers: 2, sniperWallet: 1, slippageBps: 100, gasReserveEth: '0.002',
    maxHolderShareBps: 3000, progressExitBps: 7500, progressExitMinOutsideBps: 500,
    progressExitMinBuys: 2, progressExitMinBuyTokens: '100000000', progressExitMinBuyEth: '0.03', progressExitCapBps: 8500,
  };
  assert.deepEqual(validateSniperConfig(base), []);
  assert.ok(validateSniperConfig({ ...base, progressExitMinBuys: 0 }).length > 0, '0 buys rejected');
  assert.ok(validateSniperConfig({ ...base, progressExitMinBuys: 11 }).length > 0, '11 buys rejected');
  assert.ok(validateSniperConfig({ ...base, progressExitMinBuys: '2' }).length > 0, 'string rejected');
  assert.ok(validateSniperConfig({ ...base, progressExitCapBps: 7500 }).length > 0, 'cap == exit rejected');
  assert.ok(validateSniperConfig({ ...base, progressExitCapBps: 7000 }).length > 0, 'cap < exit rejected');
  assert.ok(validateSniperConfig({ ...base, progressExitCapBps: 10001 }).length > 0, 'cap > 10000 rejected');
  assert.ok(validateSniperConfig({ ...base, progressExitMinBuyTokens: '0' }).length > 0, '0 tokens rejected');
  assert.ok(validateSniperConfig({ ...base, progressExitMinBuyTokens: 'abc' }).length > 0, 'non-numeric rejected');
  assert.ok(validateSniperConfig({ ...base, progressExitMinBuyEth: '0' }).length > 0, '0 ETH rejected');
  assert.ok(validateSniperConfig({ ...base, progressExitMinBuyEth: 'abc' }).length > 0, 'non-numeric rejected');
});

test('config validation accepts noTradeExitMin 30, rejects 0', () => {
  const base = {
    enabled: true, buyEth: '0.05', maxBuysPerDayUtc: null, maxProgressBps: 3000,
    maxAgeMin: 10, minDistinctBuyers: 2, sniperWallet: 1, slippageBps: 100, gasReserveEth: '0.002',
    maxHolderShareBps: 3000, progressExitBps: 7500, noTradeExitMin: 30,
  };
  assert.deepEqual(validateSniperConfig(base), []);
  assert.ok(validateSniperConfig({ ...base, noTradeExitMin: 0 }).length > 0);
});

test('maxSellFracBps: significant holder dumping is caught, dust flippers ignored', () => {
  const trades = [
    { trader: '0xWHALE', side: 'buy', tokenAmount: '500000000', nativeAmount: '0.03' },
    { trader: '0xWHALE', side: 'sell', tokenAmount: '500000000', nativeAmount: '0.02' },
    { trader: '0xSMALL', side: 'buy', tokenAmount: '1000000', nativeAmount: '0.0001' },
    { trader: '0xSMALL', side: 'sell', tokenAmount: '1000000', nativeAmount: '0.0001' },
    { trader: '0xHOLD', side: 'buy', tokenAmount: '400000000', nativeAmount: '0.02' },
  ];
  const r = maxSellFracBps({ trades });
  assert.equal(r.worstBps, 10000);
  assert.equal(r.trader, '0xwhale');
  // A holder who sold 20% of their buys.
  const partial = [
    { trader: '0xA', side: 'buy', tokenAmount: '100', nativeAmount: '0.03' },
    { trader: '0xA', side: 'sell', tokenAmount: '20', nativeAmount: '0.006' },
    { trader: '0xB', side: 'buy', tokenAmount: '100', nativeAmount: '0.03' },
  ];
  assert.equal(maxSellFracBps({ trades: partial }).worstBps, 2000);
  assert.equal(maxSellFracBps({ trades: [] }), null);
  // Small holder (<10% share) dumping 100% is ignored — only the
  // significant holder counts, and they sold nothing.
  const dustDumper = [
    { trader: '0xBIG', side: 'buy', tokenAmount: '950', nativeAmount: '0.03' },
    { trader: '0xSMALL', side: 'buy', tokenAmount: '50', nativeAmount: '0.001' },
    { trader: '0xSMALL', side: 'sell', tokenAmount: '50', nativeAmount: '0.001' },
  ];
  assert.deepEqual(maxSellFracBps({ trades: dustDumper }), { worstBps: 0, trader: '0xbig' });
});

test('gbPatternBuy: single GB-sized buyer matches, two buyers or wrong size do not', () => {
  const one = [{ trader: '0xSLOT0', side: 'buy', tokenAmount: '100', nativeAmount: '0.03' }];
  const r = gbPatternBuy({ trades: one, minEthWei: eth('0.01'), maxEthWei: eth('0.05') });
  assert.equal(r.buyer, '0xslot0');
  assert.equal(r.boughtNativeWei, eth('0.03'));
  const two = [...one, { trader: '0xOTHER', side: 'buy', tokenAmount: '50', nativeAmount: '0.02' }];
  assert.equal(gbPatternBuy({ trades: two, minEthWei: eth('0.01'), maxEthWei: eth('0.05') }), null);
  const tiny = [{ trader: '0xSLOT0', side: 'buy', tokenAmount: '100', nativeAmount: '0.001' }];
  assert.equal(gbPatternBuy({ trades: tiny, minEthWei: eth('0.01'), maxEthWei: eth('0.05') }), null);
  const big = [{ trader: '0xSLOT0', side: 'buy', tokenAmount: '100', nativeAmount: '0.1' }];
  assert.equal(gbPatternBuy({ trades: big, minEthWei: eth('0.01'), maxEthWei: eth('0.05') }), null);
  const soldSome = [
    { trader: '0xSLOT0', side: 'buy', tokenAmount: '100', nativeAmount: '0.03' },
    { trader: '0xSLOT0', side: 'sell', tokenAmount: '10', nativeAmount: '0.003' },
  ];
  assert.equal(gbPatternBuy({ trades: soldSome, minEthWei: eth('0.01'), maxEthWei: eth('0.05') }).buyer, '0xslot0');
});

test('gbPatternBuy: 0.054 ETH crew slot-0 buy qualifies at the widened 0.06 max (user 2026-11-12)', () => {
  // OR8139045: watched crew wallets #1/#2 bought 0.0537/0.0538 ETH each —
  // just above the old 0.05 cap, so the GB-pattern missed it. Window is
  // now 0.01-0.06 ETH (config gbPatternBuyEthMax 0.06).
  const crew = [{ trader: '0xCREW1', side: 'buy', tokenAmount: '100', nativeAmount: '0.0538' }];
  assert.equal(gbPatternBuy({ trades: crew, minEthWei: eth('0.01'), maxEthWei: eth('0.06') }).buyer, '0xcrew1');
  assert.equal(gbPatternBuy({ trades: crew, minEthWei: eth('0.01'), maxEthWei: eth('0.05') }), null);
  const tooBig = [{ trader: '0xCREW1', side: 'buy', tokenAmount: '100', nativeAmount: '0.07' }];
  assert.equal(gbPatternBuy({ trades: tooBig, minEthWei: eth('0.01'), maxEthWei: eth('0.06') }), null);
});

test('anomaly exit fires when a significant holder dumped >20% (user 2026-11-12)', () => {
  const actions = exitActionsFor(pos(), NOW, false, { worstSellFracBps: 2500 });
  assert.deepEqual(types(actions), ['anomaly-sell-curve']);
  assert.equal(actions[0].fractionBps, 10000);
  // Exactly at the threshold does not fire (strictly greater).
  assert.deepEqual(exitActionsFor(pos(), NOW, false, { worstSellFracBps: 2000 }), []);
  // Not checked this scan -> no fire.
  assert.deepEqual(exitActionsFor(pos(), NOW, false, {}), []);
  // Custom threshold respected.
  assert.deepEqual(types(exitActionsFor(pos(), NOW, false, { worstSellFracBps: 1600, maxSellFracBps: 1500 })), ['anomaly-sell-curve']);
});

test('config validation accepts holder-sell and GB-pattern fields, rejects bad values', () => {
  const base = {
    enabled: true, buyEth: '0.05', maxBuysPerDayUtc: null, maxProgressBps: 3000,
    maxAgeMin: 10, minDistinctBuyers: 2, sniperWallet: 1, slippageBps: 100, gasReserveEth: '0.002',
    maxHolderShareBps: 3000, progressExitBps: 7500, noTradeExitMin: 30,
    maxSellFracBps: 2000, gbPatternSingleBuyer: true, gbPatternBuyEthMin: '0.01', gbPatternBuyEthMax: '0.06',
    crewSingleBuyer: true,
  };
  assert.deepEqual(validateSniperConfig(base), []);
  assert.ok(validateSniperConfig({ ...base, maxSellFracBps: 0 }).length > 0);
  assert.ok(validateSniperConfig({ ...base, maxSellFracBps: 10001 }).length > 0);
  assert.ok(validateSniperConfig({ ...base, gbPatternSingleBuyer: 'yes' }).length > 0);
  assert.ok(validateSniperConfig({ ...base, crewSingleBuyer: 'yes' }).length > 0);
  assert.ok(validateSniperConfig({ ...base, gbPatternBuyEthMin: 'abc' }).length > 0);
});
