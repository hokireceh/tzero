// $T0 GRID AGRESIF via the MM wallet (user-delegated 2026-11-15 ~17:03 WIB:
// "lo atur aja pokok aku mau profit minimal 10 eth" — full design delegated
// to Chi, target minimum +10 ETH cumulative REALIZED profit).
// Replaces the fixed-ladder DCA (scripts/t0-dca-mm.mjs + state/t0-dca-mm.json,
// now ARCHIVE — never modified by this script). This script owns its own
// state file state/t0-grid-mm.json.
//
// RULES (locked by user delegation):
//   - Buys come ONLY from the MM wallet (0x877Ff3661d13a295ABBf781466e421e01DE59623,
//     key MM_WALLET_PRIVATE_KEY in .env). Fleet wallets never touch this grid.
//   - ANCHOR: when buyGate() passes, buy at MARKET (no fixed price cap)
//     with 15% of the MM wallet balance at time of buy. The anchor fill
//     price P (actual execution price) becomes the grid anchor.
//   - BUY GRID: 5 levels below the anchor at -10%, -20%, -30%, -40%, -50%
//     of P. Sizes 15% / 20% / 25% / 30% / 35% of the MM balance at time
//     of buy. A level fires only if spot <= level price AND buyGate()
//     passes. Cap: a buy never exceeds 2% of the pair's ETH reserves.
//     At most ONE buy per tick: the DEEPEST crossed available level
//     (lowest level price still >= spot — closest to current price).
//   - RE-ARMING (grid cycles): on ANY sell, ALL level filled flags reset
//     to available, so the grid re-buys dips after taking profit. If
//     holdings reach 0, full reset: anchor pending again, next gate-fire
//     starts a new anchor at market and levels recompute from that fill.
//   - SELL GRID: whenever DCA profit (realized gross + current T0 value
//     - capital deployed) >= +10% of capital deployed, sell 25% of
//     holdings per tick. Dust rule: if holdings are worth <= 0.05 ETH,
//     sell 100% instead, so holdings can actually reach 0.
//   - PROFIT TARGET: cumulative REALIZED profit (sell proceeds minus VWAP
//     cost basis of the tokens sold) >= 10 ETH -> targetHit: stop all new
//     buys, keep selling remaining holdings (25%/tick, dust rule applies)
//     until holdings = 0, then the grid stops for good. NO auto-start of
//     a new grid after target hit — the user decides next.
//   - Creator pause: if the $T0 creator/tim wallet sells >= 5 jt T0 vs its
//     baseline, or the staking contract unstakes >= 5 jt T0 vs its baseline,
//     buys pause (state.creatorPaused) until the user says resume.
//     Threshold 5 jt is Chi's judgment call — user may change it.
//   - Gas reserve: a buy only fires if >= 0.02 ETH remains in the MM
//     wallet afterwards. User funds the MM wallet daily (min 5 ETH).
//   - BUY GATES (user-approved 2026-11-15 ~08:52 WIB): a level hit alone
//     is NOT a buy. Both must pass, fail-closed:
//     (a) genuine buying (MM rule): dip >=10% below the 6h high AND
//         recovery >=10% above the 6h low AND the current 1h candle green.
//     (b) outside buying: at least one BUY by a wallet that is not ours
//         (MM wallet + fleet wallets excluded; guard wallets count as
//         outside, same as the GB fill gate) within the last 1h.
// Usage:
//   node scripts/t0-grid-mm.mjs status
//   node scripts/t0-grid-mm.mjs tick [--live]        (1 buy max + 1 sell max per tick)
//   node scripts/t0-grid-mm.mjs buy-level --level N [--live]   (0 = anchor, 1-5 = grid level)
//   node scripts/t0-grid-mm.mjs resume              (clear creator pause, re-baseline)
// DRY-RUN BY DEFAULT (quotes only, no transaction). --live broadcasts.
import { ethers } from 'ethers';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../src/tzero/env.mjs';
import { listWalletSlots } from '../src/tzero/wallets.mjs';
import { getMissionTrades, getMissionCandles } from '../src/tzero/api.mjs';
import { candleRange } from '../src/tzero/mm.mjs';
import {
  getProvider, erc20, quoteSellFromReserves, getPairAddress,
} from '../src/tzero/chain.mjs';
import {
  buildRouterBuyRequest, buildRouterSellRequest, buildApproveRequest, broadcast,
} from '../src/tzero/writes.mjs';
import { computeMinOut } from '../src/tzero/autofuel.mjs';
import { CONTRACTS, T0_PAIR } from '../src/tzero/config.mjs';

const TOKEN = CONTRACTS.t0Token;
const CREATOR = '0xfe2858a4d7e3a006f17ce0be6c693eccb42de954';
const STAKING = '0x221De22612E65093Fc43164dae84fa6Bd79E6239';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const statePath = join(root, 'state', 't0-grid-mm.json');
const oldDcaStatePath = join(root, 'state', 't0-dca-mm.json');

export const MM_WALLET = '0x877Ff3661d13a295ABBf781466e421e01DE59623';
export const ANCHOR_PCT = 15; // anchor buy = 15% of MM balance at market
export const SELL_TRIGGER_PCT = 10; // sell when DCA profit >= 10% of capital
export const SELL_FRACTION_BPS = 2500; // 25% of holdings per tick
export const TARGET_REALIZED_ETH = '10'; // stop buys at >= 10 ETH realized profit
export const GAS_RESERVE_WEI = ethers.parseEther('0.02');
export const DUST_VALUE_WEI = ethers.parseEther('0.05'); // holdings <= this -> sell 100%
export const MIN_MM_BALANCE_WEI = ethers.parseEther('5'); // alert below 5 ETH
export const GRID_CAP_PAIR_PCT = 2; // a buy never exceeds 2% of pair ETH reserves
export const MIN_SELL_GAP_MS = 30 * 60 * 1000; // no sells within 30 min of a buy
export const BUY_SLIPPAGE_BPS = 100;
export const SELL_SLIPPAGE_BPS = 200;
export const ROUTER_FEE_BPS = 100; // 1% — conservative quote for buys (real fee <= 1%)
export const DIP_PCT = 10; // buy gate (a): dip >=10% below the 6h high
export const RECOVERY_PCT = 10; // buy gate (a): recovery >=10% above the 6h low
export const OUTSIDE_BUY_WINDOW_MS = 3600 * 1000; // buy gate (b): outside buy within last 1h

export const GRID_LEVELS = Object.freeze([
  { id: 1, dropBps: 1000, pct: 15 },
  { id: 2, dropBps: 2000, pct: 20 },
  { id: 3, dropBps: 3000, pct: 25 },
  { id: 4, dropBps: 4000, pct: 30 },
  { id: 5, dropBps: 5000, pct: 35 },
]);

// ---- Pure helpers (exported for offline unit tests) ----

/** Price of a grid level: anchorPrice * (1 - dropBps/10000). */
export function gridLevelPrice(anchorPrice, dropBps) {
  return Number(anchorPrice) * (10000 - Number(dropBps)) / 10000;
}

/**
 * Deepest crossed available level: unfilled, spot <= level price, largest
 * dropBps (lowest level price — closest to current price). Null when no
 * level is crossed or the anchor price is unusable.
 */
export function selectDeepestLevel(anchorPrice, levels, spot) {
  const p = Number(anchorPrice);
  if (!Number.isFinite(p) || p <= 0) return null;
  let best = null;
  for (const l of levels ?? []) {
    if (l?.filled) continue;
    const price = gridLevelPrice(p, l.dropBps);
    if (Number(spot) <= price && (best === null || Number(l.dropBps) > Number(best.dropBps))) best = l;
  }
  return best;
}

/** Anchor execution price (ETH per T0) as a decimal string, from a fill. */
export function anchorFillPrice(amountEthWei, tokensOutWei) {
  const out = BigInt(tokensOutWei);
  if (out === 0n) throw new Error('anchorFillPrice: tokensOut is 0');
  return ethers.formatEther((BigInt(amountEthWei) * 10n ** 18n) / out);
}

/**
 * VWAP cost-basis accounting for one sell. Returns the cost of the sold
 * tokens, the realized profit on this sell, and the updated basis/holdings.
 * Cost of sold is capped at the remaining basis (never negative).
 */
export function applySellToCostBasis({ costBasisWei, tokensHeldWei, amountInWei, ethOutWei }) {
  const basis = BigInt(costBasisWei);
  const held = BigInt(tokensHeldWei);
  const amountIn = BigInt(amountInWei);
  const ethOut = BigInt(ethOutWei);
  let costOfSoldWei = 0n;
  if (held > 0n && amountIn > 0n) {
    costOfSoldWei = (basis * amountIn) / held;
    if (costOfSoldWei > basis) costOfSoldWei = basis;
  }
  return {
    costOfSoldWei,
    profitWei: ethOut - costOfSoldWei,
    newCostBasisWei: basis - costOfSoldWei,
    newTokensHeldWei: held - amountIn < 0n ? 0n : held - amountIn,
  };
}

/** Sell trigger: DCA profit (realized gross + holdings value - capital) >= triggerPct % of capital. */
export function sellTriggerReached({ realizedGrossWei, holdingsValueWei, capitalWei, triggerPct }) {
  const capital = BigInt(capitalWei);
  if (capital <= 0n) return false;
  const profit = BigInt(realizedGrossWei) + BigInt(holdingsValueWei) - capital;
  return profit >= (capital * BigInt(triggerPct)) / 100n;
}

/** Re-arming: every grid level becomes available again (pure copy). */
export function rearmLevels(levels) {
  return (levels ?? []).map((l) => ({ ...l, filled: false }));
}

/** Full grid reset after holdings hit 0: anchor pending again, levels re-armed. */
export function resetGrid(state) {
  state.anchor = { status: 'pending', fillPrice: null, filledEth: '0', atMs: null };
  state.gridLevels = rearmLevels(state.gridLevels);
  return state;
}

// ---- State ----

function seedState() {
  // Carry the creator/staking baselines over from the archived DCA state
  // (read-only — the old file is never written by this script), so a
  // creator dump between the two scripts is not missed by re-baselining.
  let creatorBaselineT0 = null;
  let stakingBaselineT0 = null;
  try {
    if (existsSync(oldDcaStatePath)) {
      const old = JSON.parse(readFileSync(oldDcaStatePath, 'utf8'));
      creatorBaselineT0 = old.creatorBaselineT0 ?? null;
      stakingBaselineT0 = old.stakingBaselineT0 ?? null;
    }
  } catch { /* baselines are recorded on first run instead */ }
  return {
    version: 1,
    wallet: MM_WALLET,
    walletLabel: 'MM',
    token: TOKEN,
    anchorPct: ANCHOR_PCT,
    sellTriggerPct: SELL_TRIGGER_PCT,
    sellSliceFractionBps: SELL_FRACTION_BPS,
    targetRealizedEth: TARGET_REALIZED_ETH,
    gasReserveEth: '0.02',
    dustValueEth: '0.05',
    creatorAddress: CREATOR,
    stakingAddress: STAKING,
    creatorBaselineT0,
    stakingBaselineT0,
    creatorPauseThresholdT0: '5000000',
    creatorPaused: false,
    creatorPausedNote: null,
    anchor: { status: 'pending', fillPrice: null, filledEth: '0', atMs: null },
    gridLevels: GRID_LEVELS.map((l) => ({ ...l, filled: false })),
    buys: [],
    sells: [],
    costBasisWei: '0', // ETH (wei) spent on T0 still held
    tokensHeldWei: '0', // T0 (wei) still held, per state accounting
    realizedProfitWei: '0', // cumulative realized profit, VWAP basis (signed wei)
    targetHit: false,
    targetHitAtMs: null,
    targetCompletedAtMs: null,
    lastBuyAtMs: null,
    lastSellAtMs: null,
    approvedAtMs: Date.now(),
    approvedNote: 'User 2026-11-15 ~17:03 WIB: "lo atur aja pokok aku mau profit minimal 10 eth" — grid agresif, target realized +10 ETH, desain penuh didelegasikan ke Chi.',
  };
}

function loadState() {
  if (!existsSync(statePath)) return seedState();
  return JSON.parse(readFileSync(statePath, 'utf8'));
}

function saveState(s) {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify(s, null, 2) + '\n');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** True when err is a provider rate limit (429 / -32007 / 'compute units') — same detector as scripts/sniper.mjs. */
function isRateLimitError(err) {
  const msg = err?.error?.message ?? err?.message ?? '';
  return (
    err?.error?.code === -32007 ||
    err?.error?.code === 429 ||
    /request limit|rate limit|429|too many requests|compute units/i.test(msg)
  );
}

/**
 * Retry a read on rate-limit errors only (5 attempts, 500ms doubling
 * backoff + jitter). Infura Core bursts 429 when several reads land in
 * one second (2026-11-17: 4 burst incidents in one night; the 02:17 WIB
 * tick died on an eth_call at startup). A 429 in the post-broadcast
 * reads would otherwise orphan a fill (anchor not marked, next tick
 * buys again) — so those reads and tx.wait() below go through this too.
 * Re-polling tx.wait() is safe: it polls the same tx hash.
 */
async function withRetry(fn, attempts = 5) {
  let delay = 500;
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (!isRateLimitError(err) || i === attempts - 1) throw err;
      await sleep(delay + Math.random() * 200);
      delay *= 2;
    }
  }
}

const PAIR_ABI = [
  'function token0() view returns (address)',
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
];

async function pairReserves(provider) {
  const pair = new ethers.Contract(T0_PAIR, PAIR_ABI, provider);
  const [token0, reserves] = await Promise.all([
    withRetry(() => pair.token0()),
    withRetry(() => pair.getReserves()),
  ]);
  const t0Is0 = ethers.getAddress(token0) === ethers.getAddress(TOKEN);
  return {
    ethRes: BigInt(t0Is0 ? reserves[1] : reserves[0]),
    t0Res: BigInt(t0Is0 ? reserves[0] : reserves[1]),
  };
}

function spotFloat(ethRes, t0Res) {
  return Number(ethers.formatEther(ethRes)) / Number(ethers.formatEther(t0Res));
}

/** Constant-product buy quote with a conservative 1% fee. */
function quoteBuyFromReserves(ethRes, t0Res, ethInWei) {
  const inAfterFee = (BigInt(ethInWei) * BigInt(10000 - ROUTER_FEE_BPS)) / 10000n;
  return (BigInt(t0Res) * inAfterFee) / (BigInt(ethRes) + inAfterFee);
}

function modalWei(state) {
  return state.buys.reduce((a, b) => a + ethers.parseEther(String(b.amountEth)), 0n);
}

function realizedGrossWei(state) {
  return state.sells.reduce((a, s) => a + ethers.parseEther(String(s.ethOut)), 0n);
}

function mmWallet(env) {
  const key = env.MM_WALLET_PRIVATE_KEY;
  if (!key) throw new Error('MM_WALLET_PRIVATE_KEY missing from .env');
  const wallet = new ethers.Wallet(key);
  if (env.MM_WALLET_ADDRESS && ethers.getAddress(env.MM_WALLET_ADDRESS) !== wallet.address) {
    throw new Error('MM_WALLET_ADDRESS does not match MM_WALLET_PRIVATE_KEY');
  }
  return wallet.address;
}

async function positionValueWei(provider, mmAddress) {
  const { ethRes, t0Res } = await pairReserves(provider);
  const total = await withRetry(() => erc20(TOKEN, provider).balanceOf(mmAddress));
  const valueWei = total === 0n ? 0n : (total * ethRes) / t0Res;
  return { valueWei, totalT0Wei: total, ethRes, t0Res, spot: spotFloat(ethRes, t0Res) };
}

/**
 * Creator pause check: selling = creator balance drops vs baseline;
 * mass unstake = staking contract balance drops vs baseline.
 * Baselines are recorded on first run. Returns a pause reason or null.
 */
async function creatorCheck(provider, state) {
  const threshold = ethers.parseEther(String(state.creatorPauseThresholdT0));
  const t0 = erc20(TOKEN, provider);
  const creatorBal = await withRetry(() => t0.balanceOf(CREATOR));
  const stakingBal = await withRetry(() => t0.balanceOf(STAKING));
  if (state.creatorBaselineT0 === null || state.stakingBaselineT0 === null) {
    state.creatorBaselineT0 = ethers.formatEther(creatorBal);
    state.stakingBaselineT0 = ethers.formatEther(stakingBal);
    saveState(state);
    console.log(`  Creator baseline recorded: creator ${state.creatorBaselineT0} T0, staking ${state.stakingBaselineT0} T0.`);
    return null;
  }
  const creatorBase = ethers.parseEther(String(state.creatorBaselineT0));
  const stakingBase = ethers.parseEther(String(state.stakingBaselineT0));
  if (creatorBase - creatorBal >= threshold) {
    return `creator jual ${ethers.formatEther(creatorBase - creatorBal)} T0 (baseline ${state.creatorBaselineT0} -> ${ethers.formatEther(creatorBal)})`;
  }
  if (stakingBase - stakingBal >= threshold) {
    return `unstake massal ${ethers.formatEther(stakingBase - stakingBal)} T0 (staking ${state.stakingBaselineT0} -> ${ethers.formatEther(stakingBal)})`;
  }
  return null;
}

/**
 * Buy gates (user-approved 2026-11-15 ~08:52 WIB, carried over from the
 * archived DCA): a level hit alone is NOT a buy. Both must pass,
 * fail-closed (any fetch/compute failure refuses the buy):
 *   (a) genuine buying (MM rule): dip >=10% below the 6h high AND
 *       recovery >=10% above the 6h low AND the current 1h candle green.
 *       High/low are taken over the last 6h of candles only: the endpoint
 *       returns ~12h, and older candles still carry pre-graduation curve
 *       prices (~1e-10 ETH) that would make the "low" meaningless.
 *   (b) outside buying: at least one BUY by a wallet that is not ours
 *       (MM wallet + fleet wallets excluded; guard wallets count as
 *       outside, same as the GB fill gate) within the last 1h.
 */
async function buyGate(env, mmAddress) {
  const nowMs = Date.now();
  try {
    const [tradesRes, candlesRes] = await Promise.all([
      getMissionTrades(TOKEN, { limit: 100 }),
      getMissionCandles(TOKEN, '1h'),
    ]);
    const recentCandles = (candlesRes.candles ?? []).filter(
      (c) => Number(c?.time ?? 0) * 1000 >= nowMs - 6 * 3600 * 1000,
    );
    const range = candleRange(recentCandles);
    if (!range) return { ok: false, reason: 'no usable 1h candles in the last 6h — cannot price a dip/recovery' };
    const dipPct = range.high > 0 ? ((range.high - range.lastClose) / range.high) * 100 : 0;
    const rallyPct = range.low > 0 ? ((range.lastClose - range.low) / range.low) * 100 : 0;
    const greenNow = range.lastClose > range.lastOpen;
    if (dipPct < DIP_PCT) return { ok: false, reason: `dip ${dipPct.toFixed(1)}% < ${DIP_PCT}% — no genuine dip` };
    if (rallyPct < RECOVERY_PCT) return { ok: false, reason: `recovery ${rallyPct.toFixed(1)}% < ${RECOVERY_PCT}% — price still at its low` };
    if (!greenNow) return { ok: false, reason: 'current 1h candle not green — buyers not active right now' };
    const own = new Set([mmAddress.toLowerCase()]);
    for (const s of listWalletSlots(env)) own.add(s.address.toLowerCase());
    const cutoff = nowMs - OUTSIDE_BUY_WINDOW_MS;
    const outsideBuy = (tradesRes.trades ?? []).some((t) => {
      const tsMs = Number(t?.timestamp ?? 0) * 1000;
      return t?.side === 'buy' && Number.isFinite(tsMs) && tsMs > cutoff
        && typeof t?.trader === 'string' && !own.has(t.trader.toLowerCase());
    });
    if (!outsideBuy) return { ok: false, reason: 'no outside buys in the last 1h — nobody buying' };
    return { ok: true, detail: `dip ${dipPct.toFixed(1)}%, recovery ${rallyPct.toFixed(1)}%, candle green, outside buy in last 1h` };
  } catch (err) {
    return { ok: false, reason: `gate check failed (${err.message}) — refusing buy (fail-closed)` };
  }
}

async function executeBuy(provider, env, address, amountWei, live) {
  const signer = new ethers.Wallet(env.MM_WALLET_PRIVATE_KEY, provider);
  const { ethRes, t0Res } = await pairReserves(provider);
  const quote = quoteBuyFromReserves(ethRes, t0Res, amountWei);
  const minOut = computeMinOut(quote, BUY_SLIPPAGE_BPS);
  console.log(`  MM buy ${ethers.formatEther(amountWei)} ETH -> ~${ethers.formatEther(quote)} T0 (min ${ethers.formatEther(minOut)}).`);
  if (!live) return { tokensOut: quote, tx: null, dryRun: true };
  const balBefore = await withRetry(() => erc20(TOKEN, provider).balanceOf(address));
  const deadline = Math.floor(Date.now() / 1000) + 1200;
  const tx = await broadcast(
    buildRouterBuyRequest({ token: TOKEN, minOut, to: address, valueWei: amountWei, deadline }),
    { confirm: true, signer },
  );
  const receipt = await withRetry(() => tx.wait(1));
  if (receipt.status !== 1) throw new Error(`Buy reverted: ${tx.hash}`);
  const balAfter = await withRetry(() => erc20(TOKEN, provider).balanceOf(address));
  const tokensOut = balAfter - balBefore;
  console.log(`  MM bought ${ethers.formatEther(tokensOut)} T0 (tx ${tx.hash}, gas ${receipt.gasUsed}).`);
  return { tokensOut, tx: tx.hash, dryRun: false };
}

async function executeSell(provider, env, address, amountInWei, live) {
  const signer = new ethers.Wallet(env.MM_WALLET_PRIVATE_KEY, provider);
  const balBefore = await withRetry(() => provider.getBalance(address));
  if (!live) {
    const { amountOut } = await withRetry(() => quoteSellFromReserves(provider, TOKEN, amountInWei));
    console.log(`  [dry-run] MM would sell ${ethers.formatEther(amountInWei)} T0 -> ~${ethers.formatEther(amountOut)} ETH.`);
    return { ethOut: amountOut, tx: null, dryRun: true };
  }
  const allowance = await withRetry(() => erc20(TOKEN, provider).allowance(address, CONTRACTS.tzeroSwapRouter));
  if (allowance < amountInWei) {
    const approveTx = await broadcast(
      buildApproveRequest({ token: TOKEN, spender: CONTRACTS.tzeroSwapRouter, amountWei: amountInWei }),
      { confirm: true, signer },
    );
    const approveReceipt = await withRetry(() => approveTx.wait(1));
    if (approveReceipt.status !== 1) throw new Error(`Approve reverted: ${approveTx.hash}`);
  }
  const { amountOut } = await withRetry(() => quoteSellFromReserves(provider, TOKEN, amountInWei));
  const minOut = computeMinOut(amountOut, SELL_SLIPPAGE_BPS);
  const deadline = Math.floor(Date.now() / 1000) + 1200;
  const tx = await broadcast(
    buildRouterSellRequest({ token: TOKEN, amountIn: amountInWei, minOut, to: address, deadline }),
    { confirm: true, signer },
  );
  const receipt = await withRetry(() => tx.wait(1));
  if (receipt.status !== 1) throw new Error(`Sell reverted: ${tx.hash}`);
  const balAfter = await withRetry(() => provider.getBalance(address));
  const gasWei = BigInt(receipt.gasUsed) * BigInt(tx.gasPrice ?? 0n);
  const ethOut = (balAfter - balBefore) + gasWei;
  console.log(`  MM sold ${ethers.formatEther(amountInWei)} T0 for ${ethers.formatEther(ethOut)} ETH (tx ${tx.hash}).`);
  return { ethOut, tx: tx.hash, dryRun: false };
}

/**
 * One grid buy: pct% of the MM balance right now, capped by the gas
 * reserve and by GRID_CAP_PAIR_PCT % of the pair's ETH reserves.
 * `level` is 'anchor' or a grid level object (its filled flag is set on
 * a live fill; the anchor is marked filled with its execution price).
 */
async function runBuy(state, provider, env, mmAddress, pct, level, live) {
  const label = level === 'anchor' ? 'anchor' : `level #${level.id} (-${level.dropBps / 100}%)`;
  if (state.creatorPaused) {
    console.log(`  Buy ${label}: creator pause aktif (${state.creatorPausedNote}) — refusing.`);
    return { filledWei: 0n, tokensOut: 0n };
  }
  if (level !== 'anchor' && level.filled) {
    console.log(`  Buy ${label}: already filled — refusing (re-arm only happens after a sell).`);
    return { filledWei: 0n, tokensOut: 0n };
  }
  const bal = await withRetry(() => provider.getBalance(mmAddress));
  const available = bal - GAS_RESERVE_WEI;
  if (available <= 0n) {
    console.log(`  Buy ${label}: saldo MM ${ethers.formatEther(bal)} ETH di bawah cadangan gas — skipping.`);
    return { filledWei: 0n, tokensOut: 0n };
  }
  const { ethRes } = await pairReserves(provider);
  const pairCapWei = (ethRes * BigInt(GRID_CAP_PAIR_PCT)) / 100n;
  let amountWei = (bal * BigInt(pct)) / 100n;
  if (amountWei > pairCapWei) {
    console.log(`  Buy ${label}: ${pct}% dari saldo = ${ethers.formatEther(amountWei)} ETH, dibatasi cap pair ${GRID_CAP_PAIR_PCT}% (${ethers.formatEther(pairCapWei)} ETH).`);
    amountWei = pairCapWei;
  }
  if (amountWei > available) {
    console.log(`  Buy ${label}: hanya ${ethers.formatEther(available)} ETH tersedia (cadangan gas dijaga).`);
    amountWei = available;
  }
  if (amountWei <= 0n) {
    console.log(`  Buy ${label}: jumlah beli 0 — skipping.`);
    return { filledWei: 0n, tokensOut: 0n };
  }
  try {
    const r = await executeBuy(provider, env, mmAddress, amountWei, live);
    if (!r.dryRun) {
      state.buys.push({
        walletIndex: 'MM', amountEth: ethers.formatEther(amountWei),
        tokensOut: ethers.formatEther(r.tokensOut), buyTx: r.tx, atMs: Date.now(),
        level: level === 'anchor' ? 'anchor' : level.id,
        price: anchorFillPrice(amountWei, r.tokensOut),
      });
      state.lastBuyAtMs = Date.now();
      state.costBasisWei = (BigInt(state.costBasisWei) + amountWei).toString();
      state.tokensHeldWei = (BigInt(state.tokensHeldWei) + r.tokensOut).toString();
      if (level === 'anchor') {
        state.anchor = {
          status: 'filled',
          fillPrice: anchorFillPrice(amountWei, r.tokensOut),
          filledEth: ethers.formatEther(amountWei),
          atMs: Date.now(),
        };
      } else {
        level.filled = true;
      }
      saveState(state);
    }
    return { filledWei: amountWei, tokensOut: r.tokensOut };
  } catch (err) {
    console.log(`  Buy ${label} FAILED: ${err.message}`);
    return { filledWei: 0n, tokensOut: 0n };
  }
}

/**
 * One grid sell: 25% of on-chain holdings (100% when holdings are dust,
 * so the position can actually reach 0). Updates VWAP cost basis and
 * cumulative realized profit, re-arms all grid levels, and on holdings 0
 * performs a full grid reset (unless the +10 ETH target is hit — then the
 * grid stops for good instead of restarting).
 */
async function runSell(state, provider, env, mmAddress, live, fractionBps = SELL_FRACTION_BPS) {
  const bal = await withRetry(() => erc20(TOKEN, provider).balanceOf(mmAddress));
  if (bal === 0n) return { soldEth: 0n, soldT0: 0n };
  const posValue = await positionValueWei(provider, mmAddress);
  let amountIn = (bal * BigInt(fractionBps)) / 10000n;
  const isDust = posValue.valueWei <= DUST_VALUE_WEI;
  if (amountIn === 0n || isDust) amountIn = bal;
  try {
    const r = await executeSell(provider, env, mmAddress, amountIn, live);
    if (!r.dryRun) {
      const basis = applySellToCostBasis({
        costBasisWei: state.costBasisWei,
        tokensHeldWei: state.tokensHeldWei,
        amountInWei: amountIn,
        ethOutWei: r.ethOut,
      });
      state.costBasisWei = basis.newCostBasisWei.toString();
      state.tokensHeldWei = basis.newTokensHeldWei.toString();
      state.realizedProfitWei = (BigInt(state.realizedProfitWei) + basis.profitWei).toString();
      state.sells.push({
        walletIndex: 'MM', amountT0: ethers.formatEther(amountIn),
        ethOut: ethers.formatEther(r.ethOut), sellTx: r.tx, atMs: Date.now(),
        costBasisEth: ethers.formatEther(basis.costOfSoldWei),
        realizedProfitEth: ethers.formatEther(basis.profitWei),
      });
      state.lastSellAtMs = Date.now();
      // Re-arm: every grid level becomes available again.
      state.gridLevels = rearmLevels(state.gridLevels);
      const holdingsAfter = await withRetry(() => erc20(TOKEN, provider).balanceOf(mmAddress));
      if (holdingsAfter === 0n) {
        if (BigInt(state.realizedProfitWei) >= ethers.parseEther(state.targetRealizedEth)) {
          state.targetHit = true;
          state.targetHitAtMs = state.targetHitAtMs ?? Date.now();
          state.targetCompletedAtMs = Date.now();
          console.log(`  TARGET +${state.targetRealizedEth} ETH REALIZED TERCAPAI — holdings 0, grid berhenti. Menunggu instruksi user.`);
        } else {
          resetGrid(state);
          console.log('  Holdings 0 — full grid reset, anchor pending lagi.');
        }
      }
      saveState(state);
    }
    return { soldEth: r.ethOut, soldT0: amountIn };
  } catch (err) {
    console.log(`  Sell FAILED: ${err.message}`);
    return { soldEth: 0n, soldT0: 0n };
  }
}

// ---- CLI (only when run directly; importing this module for tests runs nothing) ----
const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const parseArgs = (argv) => {
    const args = {};
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (a.startsWith('--')) args[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    }
    return args;
  };

  const cmd = process.argv[2];
  const args = parseArgs(process.argv.slice(3));
  const live = args.live === true || args.live === 'true';

  if (cmd !== 'status' && cmd !== 'tick' && cmd !== 'buy-level' && cmd !== 'resume') {
    console.log('Usage: node scripts/t0-grid-mm.mjs <status|tick|buy-level --level N|resume> [--live]');
    console.log('  buy-level N: 0 = anchor, 1-5 = grid level (-10% .. -50% dari harga anchor)');
    process.exit(2);
  }

  const env = loadEnv(root);
  const provider = getProvider();
  const mmAddress = mmWallet(env);
  const state = loadState();
  // Seed the state file on first invocation (even dry-run), so the
  // carried-over creator/staking baselines are on disk and verifiable
  // before the first live tick. Live ticks save state again at the end.
  if (!existsSync(statePath)) saveState(state);

  const targetWei = ethers.parseEther(state.targetRealizedEth);

  if (cmd === 'status') {
    const pos = await positionValueWei(provider, mmAddress);
    const modal = modalWei(state);
    const realizedGross = realizedGrossWei(state);
    const profit = realizedGross + pos.valueWei - modal;
    const triggerWei = (modal * BigInt(state.sellTriggerPct ?? SELL_TRIGGER_PCT)) / 100n;
    const mmBal = await withRetry(() => provider.getBalance(mmAddress));
    const pairCapWei = (pos.ethRes * BigInt(GRID_CAP_PAIR_PCT)) / 100n;
    console.log(`$T0 GRID (MM wallet) status:`);
    console.log(`  MM wallet: ${mmAddress} — saldo ${ethers.formatEther(mmBal)} ETH${mmBal < MIN_MM_BALANCE_WEI ? ' — DI BAWAH MINIMAL 5 ETH, ingatkan user isi ulang!' : ''}`);
    console.log(`  spot: ${pos.spot.toFixed(8)} ETH/T0 (reserves ${ethers.formatEther(pos.ethRes)} ETH / ${ethers.formatEther(pos.t0Res)} T0)`);
    console.log(`  holdings: ${ethers.formatEther(pos.totalT0Wei)} T0 = ${ethers.formatEther(pos.valueWei)} ETH`);
    console.log(`  modal (capital deployed): ${ethers.formatEther(modal)} ETH | realized gross: ${ethers.formatEther(realizedGross)} ETH`);
    console.log(`  realized profit (VWAP): ${ethers.formatEther(BigInt(state.realizedProfitWei))} ETH / target +${state.targetRealizedEth} ETH ${state.targetHit ? '(TARGET HIT — buys stopped)' : ''}`);
    console.log(`  DCA profit (realized + value - modal): ${ethers.formatEther(profit)} ETH (sell trigger +${state.sellTriggerPct ?? SELL_TRIGGER_PCT}% of modal = ${ethers.formatEther(triggerWei)} ETH)`);
    console.log(`  creator pause: ${state.creatorPaused ? `AKTIF (${state.creatorPausedNote})` : 'tidak aktif'} (baseline creator ${state.creatorBaselineT0 ?? '-'} T0, staking ${state.stakingBaselineT0 ?? '-'} T0)`);
    if (state.anchor.status === 'pending') {
      const sizeWei = (mmBal * BigInt(state.anchorPct ?? ANCHOR_PCT)) / 100n;
      console.log(`  anchor: ${state.anchorPct ?? ANCHOR_PCT}% @ MARKET (saat gate kena) — pending (~${ethers.formatEther(sizeWei > pairCapWei ? pairCapWei : sizeWei)} ETH at current balance, cap ${ethers.formatEther(pairCapWei)} ETH)`);
      console.log(`  grid levels: menunggu anchor terisi dulu.`);
    } else {
      console.log(`  anchor: FILLED @ ${state.anchor.fillPrice} ETH/T0 (${state.anchor.filledEth} ETH, ${new Date(state.anchor.atMs).toISOString()})`);
      for (const l of state.gridLevels) {
        const price = gridLevelPrice(Number(state.anchor.fillPrice), l.dropBps);
        let sizeWei = (mmBal * BigInt(l.pct)) / 100n;
        if (sizeWei > pairCapWei) sizeWei = pairCapWei;
        console.log(`  level #${l.id}: ${l.pct}% @ <=${price.toFixed(8)} (-${l.dropBps / 100}%) — ${l.filled ? 'FILLED (re-arm setelah jual)' : `available (~${ethers.formatEther(sizeWei)} ETH)`}`);
      }
    }
    console.log(`  buys: ${state.buys.length} | sells: ${state.sells.length} | last buy: ${state.lastBuyAtMs ? new Date(state.lastBuyAtMs).toISOString() : 'never'} | last sell: ${state.lastSellAtMs ? new Date(state.lastSellAtMs).toISOString() : 'never'}`);
    process.exit(0);
  }

  if (cmd === 'resume') {
    const t0 = erc20(TOKEN, provider);
    state.creatorBaselineT0 = ethers.formatEther(await withRetry(() => t0.balanceOf(CREATOR)));
    state.stakingBaselineT0 = ethers.formatEther(await withRetry(() => t0.balanceOf(STAKING)));
    state.creatorPaused = false;
    state.creatorPausedNote = null;
    saveState(state);
    console.log(`Creator pause dicabut. Baseline baru: creator ${state.creatorBaselineT0} T0, staking ${state.stakingBaselineT0} T0.`);
    process.exit(0);
  }

  if (cmd === 'buy-level') {
    const levelId = Number(args.level);
    if (!Number.isInteger(levelId) || levelId < 0 || levelId > 5) throw new Error(`buy-level: --level harus 0 (anchor) s.d. 5, dapat ${args.level}`);
    const pos = await positionValueWei(provider, mmAddress);
    if (levelId === 0) {
      if (state.anchor.status !== 'pending') {
        console.log('Anchor sudah terisi — buy-level 0 tidak berlaku lagi.');
        process.exit(3);
      }
      if (state.targetHit) {
        console.log('Target +10 ETH tercapai — buys berhenti.');
        process.exit(3);
      }
      console.log(`Anchor buy @ MARKET (spot ${pos.spot.toFixed(8)}), ${state.anchorPct ?? ANCHOR_PCT}% saldo.`);
    } else {
      const level = state.gridLevels.find((l) => l.id === levelId);
      if (state.anchor.status !== 'filled' || !state.anchor.fillPrice) {
        console.log('Anchor belum terisi — grid level belum ada harganya.');
        process.exit(3);
      }
      if (state.targetHit) {
        console.log('Target +10 ETH tercapai — buys berhenti.');
        process.exit(3);
      }
      const price = gridLevelPrice(Number(state.anchor.fillPrice), level.dropBps);
      console.log(`Spot ${pos.spot.toFixed(8)} vs level #${levelId} max ${price.toFixed(8)} (-${level.dropBps / 100}%).`);
      if (pos.spot > price) {
        console.log('  Spot above level price — refusing to buy this level now.');
        process.exit(3);
      }
      if (level.filled) {
        console.log('  Level sudah filled — refusing (re-arm hanya setelah ada jual).');
        process.exit(3);
      }
    }
    const pauseReason = await creatorCheck(provider, state);
    if (pauseReason) {
      state.creatorPaused = true;
      state.creatorPausedNote = pauseReason;
      saveState(state);
      console.log(`  Creator pause AKTIF: ${pauseReason} — refusing to buy.`);
      process.exit(4);
    }
    const gate = await buyGate(env, mmAddress);
    if (!gate.ok) {
      console.log(`  Buy gates BLOCKED: ${gate.reason} — refusing to buy.`);
      process.exit(5);
    }
    console.log(`  Buy gates PASS: ${gate.detail}.`);
    const target = levelId === 0 ? 'anchor' : state.gridLevels.find((l) => l.id === levelId);
    const pct = levelId === 0 ? (state.anchorPct ?? ANCHOR_PCT) : target.pct;
    const { filledWei, tokensOut } = await runBuy(state, provider, env, mmAddress, pct, target, live);
    if (live) saveState(state);
    console.log(`buy-level ${levelId}: filled ${ethers.formatEther(filledWei)} ETH -> ${ethers.formatEther(tokensOut)} T0.`);
    if (!live) console.log('DRY-RUN — no transaction sent. Re-run with --live to execute.');
    process.exit(0);
  }

  // ---- tick: at most one buy, then at most one sell.
  {
    const pauseReason = await creatorCheck(provider, state);
    if (pauseReason && !state.creatorPaused) {
      state.creatorPaused = true;
      state.creatorPausedNote = pauseReason;
      saveState(state);
      console.log(`Creator pause AKTIF: ${pauseReason} — buys paused sampai user bilang resume.`);
    }
    if (BigInt(state.realizedProfitWei) >= targetWei && !state.targetHit) {
      state.targetHit = true;
      state.targetHitAtMs = Date.now();
      saveState(state);
      console.log(`TARGET +${state.targetRealizedEth} ETH REALIZED TERCAPAI (${ethers.formatEther(BigInt(state.realizedProfitWei))} ETH) — buys berhenti, sisa holdings dijual sampai habis.`);
    }
    const pos = await positionValueWei(provider, state.wallet);
    const mmBal = await withRetry(() => provider.getBalance(mmAddress));
    console.log(`Tick: spot ${pos.spot.toFixed(8)} | MM saldo ${ethers.formatEther(mmBal)} ETH | holdings ${ethers.formatEther(pos.totalT0Wei)} T0 = ${ethers.formatEther(pos.valueWei)} ETH.`);
    if (mmBal < MIN_MM_BALANCE_WEI) {
      console.log(`  PERINGATAN: saldo MM ${ethers.formatEther(mmBal)} ETH di bawah minimal 5 ETH — user perlu isi ulang.`);
    }
    let bought = false;
    if (state.targetHit) {
      console.log('Target +10 ETH tercapai — buys berhenti.');
    } else if (state.creatorPaused) {
      console.log('Buys ditahan: creator pause aktif.');
    } else if (state.anchor.status === 'pending') {
      console.log(`Anchor pending (${state.anchorPct ?? ANCHOR_PCT}% @ MARKET) — checking buy gates...`);
      const gate = await buyGate(env, mmAddress);
      if (!gate.ok) {
        console.log(`  Buy gates BLOCKED: ${gate.reason} — anchor stays pending.`);
      } else {
        console.log(`  Buy gates PASS: ${gate.detail}.`);
        const { filledWei } = await runBuy(state, provider, env, mmAddress, state.anchorPct ?? ANCHOR_PCT, 'anchor', live);
        if (filledWei > 0n) bought = true;
        if (live) saveState(state);
        console.log(`  Anchor: filled ${ethers.formatEther(filledWei)} ETH; status ${state.anchor.status}${state.anchor.fillPrice ? ` @ ${state.anchor.fillPrice}` : ''}.`);
      }
    } else {
      const anchorPrice = Number(state.anchor.fillPrice);
      const level = selectDeepestLevel(anchorPrice, state.gridLevels, pos.spot);
      if (!level) {
        const prices = state.gridLevels.map((l) => `#${l.id} <=${gridLevelPrice(anchorPrice, l.dropBps).toFixed(8)}${l.filled ? ' (filled)' : ''}`).join(', ');
        console.log(`No grid level crossed at spot ${pos.spot.toFixed(8)} (anchor ${state.anchor.fillPrice}; levels ${prices}).`);
      } else {
        console.log(`Grid level #${level.id} crossed (-${level.dropBps / 100}%, <=${gridLevelPrice(anchorPrice, level.dropBps).toFixed(8)}) — checking buy gates...`);
        const gate = await buyGate(env, mmAddress);
        if (!gate.ok) {
          console.log(`  Buy gates BLOCKED: ${gate.reason} — level stays available.`);
        } else {
          console.log(`  Buy gates PASS: ${gate.detail}.`);
          const { filledWei } = await runBuy(state, provider, env, mmAddress, level.pct, level, live);
          if (filledWei > 0n) bought = true;
          if (live) saveState(state);
          console.log(`  Level #${level.id}: filled ${ethers.formatEther(filledWei)} ETH; filled=${level.filled}.`);
        }
      }
    }

    // Sell: only when no buy fired this tick and last buy is >30 min old.
    // After targetHit the wind-down sells ignore the +10% trigger (the
    // target itself means we are exiting: sell 25%/tick until holdings 0).
    const sinceBuyMs = state.lastBuyAtMs ? Date.now() - state.lastBuyAtMs : Infinity;
    if (!bought && sinceBuyMs > MIN_SELL_GAP_MS) {
      const posAfter = await positionValueWei(provider, mmAddress);
      if (posAfter.totalT0Wei === 0n) {
        if (state.targetHit && !state.targetCompletedAtMs) {
          state.targetCompletedAtMs = Date.now();
          saveState(state);
          console.log(`TARGET +${state.targetRealizedEth} ETH REALIZED TERCAPAI — holdings 0, grid berhenti. Menunggu instruksi user.`);
        } else {
          console.log('Holdings 0 — nothing to sell.');
        }
      } else {
        const modal = modalWei(state);
        const realizedGross = realizedGrossWei(state);
        const profit = realizedGross + posAfter.valueWei - modal;
        const triggerWei = (modal * BigInt(state.sellTriggerPct ?? SELL_TRIGGER_PCT)) / 100n;
        console.log(`Sell check: DCA profit ${ethers.formatEther(profit)} ETH (trigger +${state.sellTriggerPct ?? SELL_TRIGGER_PCT}% of modal = ${ethers.formatEther(triggerWei)} ETH).`);
        const shouldSell = state.targetHit || (modal > 0n && sellTriggerReached({
          realizedGrossWei: realizedGross,
          holdingsValueWei: posAfter.valueWei,
          capitalWei: modal,
          triggerPct: state.sellTriggerPct ?? SELL_TRIGGER_PCT,
        }));
        if (shouldSell) {
          console.log(`Selling ~25% of holdings${state.targetHit ? ' (target-hit wind-down)' : ''}.`);
          const { soldEth, soldT0 } = await runSell(state, provider, env, mmAddress, live);
          if (live) saveState(state);
          console.log(`  Sold ${ethers.formatEther(soldT0)} T0 for ${ethers.formatEther(soldEth)} ETH. Realized profit total: ${ethers.formatEther(BigInt(state.realizedProfitWei))} ETH / target +${state.targetRealizedEth} ETH.`);
        } else {
          console.log('Sell trigger not reached — holding.');
        }
      }
    } else if (bought) {
      console.log('Buy fired this tick — sell check skipped (30-min post-buy gap).');
    } else {
      console.log(`Sell check skipped: last buy ${Math.round(sinceBuyMs / 60000)} min ago (< 30 min).`);
    }
    if (live) saveState(state);
    if (!live) console.log('DRY-RUN — no transaction sent. Re-run with --live to execute.');
  }
}
