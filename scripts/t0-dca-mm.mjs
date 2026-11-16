// $T0 DCA via the MM wallet (user-approved 2026-11-15 ~08:42 WIB).
// RULES (locked by user delegation):
//   - Buys come ONLY from the MM wallet (0x877Ff3661d13a295ABBf781466e421e01DE59623,
//     key MM_WALLET_PRIVATE_KEY in .env). Fleet wallets never touch this DCA.
//   - Ladder: 4 slices as PERCENTAGES of the MM wallet balance at buy time
//     (user-approved 2026-11-15 ~09:02 WIB — no hardcoded nominals, so the
//     ladder scales automatically when the user tops up funding):
//     #1 20% @ <=0.00025, #2 25% @ <=0.00020, #3 30% @ <=0.00015,
//     #4 35% @ <=0.00010. Percentages rise so each slice stays roughly
//     equal in ETH even as the balance shrinks. Each slice fires once.
//     Cap: a slice never exceeds 2% of the pair's ETH reserves (pair-depth
//     guard — a huge top-up must not turn one buy into a whale trade).
//     Buy only while spot <= slice maxPrice. One slice max per tick.
//   - NO averaging down: only these 4 ladder slices, no extra buys.
//   - Exit: when DCA profit (realized ETH + current T0 value - DCA modal)
//     >= 25% of the DCA modal, sell ~25% of holdings per tick. While
//     profit >= target, no new buys. DCA accounting is SEPARATE from the
//     old fleet plan (state/t0-plan.json, closed 2026-11-14, profit
//     +22.03 ETH banked).
//   - BUY GATES (user-approved 2026-11-15 ~08:52 WIB): a level hit alone
//     is NOT a buy. Both must pass, fail-closed (any fetch/compute failure
//     refuses the buy — a missed tick just waits for the next one):
//     (a) genuine buying (MM rule): dip >=10% below the 1h high AND
//         recovery >=10% above the 1h low AND the current 1h candle green.
//     (b) outside buying: at least one BUY by a wallet that is not ours
//         (MM wallet + fleet wallets excluded; guard wallets count as
//         outside, same as the GB fill gate) within the last 1h.
//   - Creator pause: if the $T0 creator/tim wallet sells >= 5 jt T0 vs its
//     baseline, or the staking contract unstakes >= 5 jt T0 vs its baseline,
//     buys pause (state.creatorPaused) until the user says resume.
//     Threshold 5 jt is Chi's judgment call — user may change it.
//   - Gas reserve: a buy only fires if >= 0.02 ETH remains in the MM
//     wallet afterwards. User funds the MM wallet daily.
// Usage:
//   node scripts/t0-dca-mm.mjs status
//   node scripts/t0-dca-mm.mjs tick [--live]        (1 buy slice max + 1 sell slice max per tick)
//   node scripts/t0-dca-mm.mjs buy-slice --slice N [--live]
//   node scripts/t0-dca-mm.mjs resume              (clear creator pause, re-baseline)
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
const statePath = join(root, 'state', 't0-dca-mm.json');

const GAS_RESERVE_WEI = ethers.parseEther('0.02');
const TARGET_PROFIT_PCT = 25; // exit when DCA profit >= 25% of DCA modal
const SLICE_CAP_PAIR_PCT = 2; // a slice never exceeds 2% of pair ETH reserves
const SELL_FRACTION_BPS = 2500; // 25% of remaining T0 per tick
const MIN_SELL_GAP_MS = 30 * 60 * 1000; // no sells within 30 min of a buy
const BUY_SLIPPAGE_BPS = 100;
const SELL_SLIPPAGE_BPS = 200;
const ROUTER_FEE_BPS = 100; // 1% — conservative quote for buys (real fee <= 1%)
const DIP_PCT = 10; // buy gate (a): dip >=10% below the 1h high
const RECOVERY_PCT = 10; // buy gate (a): recovery >=10% above the 1h low
const OUTSIDE_BUY_WINDOW_MS = 3600 * 1000; // buy gate (b): outside buy within last 1h

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) args[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return args;
}

function seedState() {
  return {
    version: 1,
    wallet: '0x877Ff3661d13a295ABBf781466e421e01DE59623',
    walletLabel: 'MM',
    token: TOKEN,
    targetProfitPct: TARGET_PROFIT_PCT,
    sellSliceFractionBps: SELL_FRACTION_BPS,
    gasReserveEth: '0.02',
    creatorAddress: CREATOR,
    stakingAddress: STAKING,
    // Baselines are set on first run (first tick records live balances).
    creatorBaselineT0: null,
    stakingBaselineT0: null,
    creatorPauseThresholdT0: '5000000',
    creatorPaused: false,
    creatorPausedNote: null,
    buySlices: [
      { id: 1, pct: 20, maxPrice: '0.00025', filledEth: '0', status: 'pending' },
      { id: 2, pct: 25, maxPrice: '0.00020', filledEth: '0', status: 'pending' },
      { id: 3, pct: 30, maxPrice: '0.00015', filledEth: '0', status: 'pending' },
      { id: 4, pct: 35, maxPrice: '0.00010', filledEth: '0', status: 'pending' },
    ],
    buys: [],
    sells: [],
    lastBuyAtMs: null,
    lastSellAtMs: null,
    approvedAtMs: Date.now(),
    approvedNote: 'User 2026-11-15 ~08:42 WIB: DCA $T0 via wallet MM; user funding wallet MM tiap hari.',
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

const PAIR_ABI = [
  'function token0() view returns (address)',
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
];

async function pairReserves(provider) {
  const pair = new ethers.Contract(T0_PAIR, PAIR_ABI, provider);
  const [token0, reserves] = await Promise.all([pair.token0(), pair.getReserves()]);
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

function realizedWei(state) {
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
  const total = await erc20(TOKEN, provider).balanceOf(mmAddress);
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
  const creatorBal = await t0.balanceOf(CREATOR);
  const stakingBal = await t0.balanceOf(STAKING);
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
 * Buy gates (user-approved 2026-11-15 ~08:52 WIB): a level hit alone is
 * NOT a buy. Both must pass, fail-closed (any fetch/compute failure
 * refuses the buy — a missed tick just waits for the next one):
 *   (a) genuine buying (MM rule): dip >=10% below the 1h high AND
 *       recovery >=10% above the 1h low AND the current 1h candle green.
 *       High/low are taken over the last 6h of candles only: the endpoint
 *       returns ~12h, and older candles still carry pre-graduation curve
 *       prices (~1e-10 ETH) that would make the "low" meaningless and the
 *       recovery check vacuous.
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
  const balBefore = await erc20(TOKEN, provider).balanceOf(address);
  const deadline = Math.floor(Date.now() / 1000) + 1200;
  const tx = await broadcast(
    buildRouterBuyRequest({ token: TOKEN, minOut, to: address, valueWei: amountWei, deadline }),
    { confirm: true, signer },
  );
  const receipt = await tx.wait(1);
  if (receipt.status !== 1) throw new Error(`Buy reverted: ${tx.hash}`);
  const balAfter = await erc20(TOKEN, provider).balanceOf(address);
  const tokensOut = balAfter - balBefore;
  console.log(`  MM bought ${ethers.formatEther(tokensOut)} T0 (tx ${tx.hash}, gas ${receipt.gasUsed}).`);
  return { tokensOut, tx: tx.hash, dryRun: false };
}

async function executeSell(provider, env, address, amountInWei, live) {
  const signer = new ethers.Wallet(env.MM_WALLET_PRIVATE_KEY, provider);
  const balBefore = await provider.getBalance(address);
  if (!live) {
    const { amountOut } = await quoteSellFromReserves(provider, TOKEN, amountInWei);
    console.log(`  [dry-run] MM would sell ${ethers.formatEther(amountInWei)} T0 -> ~${ethers.formatEther(amountOut)} ETH.`);
    return { ethOut: amountOut, tx: null, dryRun: true };
  }
  const allowance = await erc20(TOKEN, provider).allowance(address, CONTRACTS.tzeroSwapRouter);
  if (allowance < amountInWei) {
    const approveTx = await broadcast(
      buildApproveRequest({ token: TOKEN, spender: CONTRACTS.tzeroSwapRouter, amountWei: amountInWei }),
      { confirm: true, signer },
    );
    const approveReceipt = await approveTx.wait(1);
    if (approveReceipt.status !== 1) throw new Error(`Approve reverted: ${approveTx.hash}`);
  }
  const { amountOut } = await quoteSellFromReserves(provider, TOKEN, amountInWei);
  const minOut = computeMinOut(amountOut, SELL_SLIPPAGE_BPS);
  const deadline = Math.floor(Date.now() / 1000) + 1200;
  const tx = await broadcast(
    buildRouterSellRequest({ token: TOKEN, amountIn: amountInWei, minOut, to: address, deadline }),
    { confirm: true, signer },
  );
  const receipt = await tx.wait(1);
  if (receipt.status !== 1) throw new Error(`Sell reverted: ${tx.hash}`);
  const balAfter = await provider.getBalance(address);
  const gasWei = BigInt(receipt.gasUsed) * BigInt(tx.gasPrice ?? 0n);
  const ethOut = (balAfter - balBefore) + gasWei;
  console.log(`  MM sold ${ethers.formatEther(amountInWei)} T0 for ${ethers.formatEther(ethOut)} ETH (tx ${tx.hash}).`);
  return { ethOut, tx: tx.hash, dryRun: false };
}

/** Slice size = slice.pct % of the MM balance right now, capped by the
 *  gas reserve and by SLICE_CAP_PAIR_PCT % of the pair's ETH reserves.
 *  A slice fires once; on success it is done. */
async function runBuySlice(state, provider, env, mmAddress, slice, live) {
  if (slice.status !== 'pending') {
    console.log(`  Slice #${slice.id}: status ${slice.status} — buys paused, refusing.`);
    return { filledWei: 0n };
  }
  if (state.creatorPaused) {
    console.log(`  Slice #${slice.id}: creator pause aktif (${state.creatorPausedNote}) — refusing.`);
    return { filledWei: 0n };
  }
  const bal = await provider.getBalance(mmAddress);
  const available = bal - GAS_RESERVE_WEI;
  if (available <= 0n) {
    console.log(`  Slice #${slice.id}: saldo MM ${ethers.formatEther(bal)} ETH di bawah cadangan gas — skipping.`);
    return { filledWei: 0n };
  }
  const { ethRes } = await pairReserves(provider);
  const pairCapWei = (ethRes * BigInt(SLICE_CAP_PAIR_PCT)) / 100n;
  let amountWei = (bal * BigInt(slice.pct)) / 100n;
  if (amountWei > pairCapWei) {
    console.log(`  Slice #${slice.id}: ${slice.pct}% dari saldo = ${ethers.formatEther(amountWei)} ETH, dibatasi cap pair ${SLICE_CAP_PAIR_PCT}% (${ethers.formatEther(pairCapWei)} ETH).`);
    amountWei = pairCapWei;
  }
  if (amountWei > available) {
    console.log(`  Slice #${slice.id}: hanya ${ethers.formatEther(available)} ETH tersedia (cadangan gas dijaga).`);
    amountWei = available;
  }
  if (amountWei <= 0n) {
    console.log(`  Slice #${slice.id}: jumlah beli 0 — skipping.`);
    return { filledWei: 0n };
  }
  try {
    const r = await executeBuy(provider, env, mmAddress, amountWei, live);
    if (!r.dryRun) {
      state.buys.push({
        walletIndex: 'MM', amountEth: ethers.formatEther(amountWei),
        tokensOut: ethers.formatEther(r.tokensOut), buyTx: r.tx, atMs: Date.now(), sliceId: slice.id,
      });
      state.lastBuyAtMs = Date.now();
      slice.filledEth = ethers.formatEther(amountWei);
      slice.status = 'done';
      saveState(state);
    }
    return { filledWei: amountWei };
  } catch (err) {
    console.log(`  Slice #${slice.id} FAILED: ${err.message}`);
    return { filledWei: 0n };
  }
}

async function runSellSlice(state, provider, env, mmAddress, live, fractionBps = SELL_FRACTION_BPS) {
  const bal = await erc20(TOKEN, provider).balanceOf(mmAddress);
  if (bal === 0n) return { soldWei: 0n };
  const amountIn = (bal * BigInt(fractionBps)) / 10000n;
  if (amountIn === 0n) return { soldWei: 0n };
  try {
    const r = await executeSell(provider, env, mmAddress, amountIn, live);
    if (!r.dryRun) {
      state.sells.push({
        walletIndex: 'MM', amountT0: ethers.formatEther(amountIn),
        ethOut: ethers.formatEther(r.ethOut), sellTx: r.tx, atMs: Date.now(),
      });
      state.lastSellAtMs = Date.now();
      saveState(state);
    }
    return { soldWei: r.ethOut };
  } catch (err) {
    console.log(`  Sell FAILED: ${err.message}`);
    return { soldWei: 0n };
  }
}

const cmd = process.argv[2];
const args = parseArgs(process.argv.slice(3));
const live = args.live === true || args.live === 'true';

if (cmd !== 'status' && cmd !== 'tick' && cmd !== 'buy-slice' && cmd !== 'resume') {
  console.log('Usage: node scripts/t0-dca-mm.mjs <status|tick|buy-slice --slice N|resume> [--live]');
  process.exit(2);
}

const env = loadEnv(root);
const provider = getProvider();
const mmAddress = mmWallet(env);
const state = loadState();

if (cmd === 'status') {
  const pos = await positionValueWei(provider, mmAddress);
  const modal = modalWei(state);
  const realized = realizedWei(state);
  const profit = realized + pos.valueWei - modal;
  const targetWei = (modal * BigInt(state.targetProfitPct ?? TARGET_PROFIT_PCT)) / 100n;
  const mmBal = await provider.getBalance(mmAddress);
  const pairCapWei = (pos.ethRes * BigInt(SLICE_CAP_PAIR_PCT)) / 100n;
  console.log(`$T0 DCA (MM wallet) status:`);
  console.log(`  MM wallet: ${mmAddress} — saldo ${ethers.formatEther(mmBal)} ETH`);
  console.log(`  spot: ${pos.spot.toFixed(8)} ETH/T0 (reserves ${ethers.formatEther(pos.ethRes)} ETH / ${ethers.formatEther(pos.t0Res)} T0)`);
  console.log(`  holdings: ${ethers.formatEther(pos.totalT0Wei)} T0 = ${ethers.formatEther(pos.valueWei)} ETH`);
  console.log(`  DCA modal: ${ethers.formatEther(modal)} ETH | realized: ${ethers.formatEther(realized)} ETH`);
  console.log(`  DCA profit (realized + value - modal): ${ethers.formatEther(profit)} ETH (target +${state.targetProfitPct ?? TARGET_PROFIT_PCT}% of modal = ${ethers.formatEther(targetWei)} ETH)`);
  console.log(`  creator pause: ${state.creatorPaused ? `AKTIF (${state.creatorPausedNote})` : 'tidak aktif'} (baseline creator ${state.creatorBaselineT0 ?? '-'} T0, staking ${state.stakingBaselineT0 ?? '-'} T0)`);
  for (const s of state.buySlices) {
    if (s.status === 'pending') {
      let sizeWei = (mmBal * BigInt(s.pct)) / 100n;
      if (sizeWei > pairCapWei) sizeWei = pairCapWei;
      console.log(`  slice #${s.id}: ${s.pct}% @ <=${s.maxPrice} — pending (~${ethers.formatEther(sizeWei)} ETH at current balance, cap ${ethers.formatEther(pairCapWei)} ETH)`);
    } else {
      console.log(`  slice #${s.id}: ${s.pct}% @ <=${s.maxPrice} — ${s.status} (filled ${s.filledEth} ETH)`);
    }
  }
  console.log(`  sells so far: ${state.sells.length} | last buy: ${state.lastBuyAtMs ? new Date(state.lastBuyAtMs).toISOString() : 'never'} | last sell: ${state.lastSellAtMs ? new Date(state.lastSellAtMs).toISOString() : 'never'}`);
  process.exit(0);
}

if (cmd === 'resume') {
  const t0 = erc20(TOKEN, provider);
  state.creatorBaselineT0 = ethers.formatEther(await t0.balanceOf(CREATOR));
  state.stakingBaselineT0 = ethers.formatEther(await t0.balanceOf(STAKING));
  state.creatorPaused = false;
  state.creatorPausedNote = null;
  saveState(state);
  console.log(`Creator pause dicabut. Baseline baru: creator ${state.creatorBaselineT0} T0, staking ${state.stakingBaselineT0} T0.`);
  process.exit(0);
}

if (cmd === 'buy-slice') {
  const sliceId = Number(args.slice);
  const slice = state.buySlices.find((s) => s.id === sliceId);
  if (!slice) throw new Error(`No buy slice #${sliceId}`);
  const pos = await positionValueWei(provider, mmAddress);
  console.log(`Spot ${pos.spot.toFixed(8)} vs slice #${sliceId} max ${slice.maxPrice}.`);
  if (pos.spot > Number(slice.maxPrice)) {
    console.log(`  Spot above slice max — refusing to buy this slice now.`);
    process.exit(3);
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
  const { filledWei } = await runBuySlice(state, provider, env, mmAddress, slice, live);
  if (live) saveState(state);
  console.log(`Slice #${sliceId}: filled ${ethers.formatEther(filledWei)} ETH; slice status ${slice.status}.`);
  if (!live) console.log('DRY-RUN — no transaction sent. Re-run with --live to execute.');
  process.exit(0);
}

// ---- tick: at most one buy slice, then at most one sell slice.
{
  const pauseReason = await creatorCheck(provider, state);
  if (pauseReason && !state.creatorPaused) {
    state.creatorPaused = true;
    state.creatorPausedNote = pauseReason;
    saveState(state);
    console.log(`Creator pause AKTIF: ${pauseReason} — buys paused sampai user bilang resume.`);
  }
  const pos = await positionValueWei(provider, state.wallet);
  const mmBal = await provider.getBalance(mmAddress);
  console.log(`Tick: spot ${pos.spot.toFixed(8)} | MM saldo ${ethers.formatEther(mmBal)} ETH | holdings ${ethers.formatEther(pos.totalT0Wei)} T0 = ${ethers.formatEther(pos.valueWei)} ETH.`);
  let bought = false;
  const nextSlice = state.buySlices.find((s) => s.status === 'pending');
  if (nextSlice) {
    if (state.creatorPaused) {
      console.log(`Buy slice #${nextSlice.id} ditahan: creator pause aktif.`);
    } else if (pos.spot <= Number(nextSlice.maxPrice)) {
      console.log(`Buy slice #${nextSlice.id} armed (spot <= ${nextSlice.maxPrice}) — checking buy gates...`);
      const gate = await buyGate(env, mmAddress);
      if (!gate.ok) {
        console.log(`  Buy gates BLOCKED: ${gate.reason} — slice stays pending.`);
      } else {
        console.log(`  Buy gates PASS: ${gate.detail}.`);
        const { filledWei } = await runBuySlice(state, provider, env, mmAddress, nextSlice, live);
        if (filledWei > 0n) bought = true;
        if (live) saveState(state);
        console.log(`  Slice #${nextSlice.id}: filled ${ethers.formatEther(filledWei)} ETH; status ${nextSlice.status}.`);
      }
    } else {
      console.log(`Buy slice #${nextSlice.id} waiting: spot ${pos.spot.toFixed(8)} > max ${nextSlice.maxPrice}.`);
    }
  } else {
    console.log('All buy slices filled.');
  }

  // Sell gate: only when no buy fired this tick and last buy is >30 min old.
  const sinceBuyMs = state.lastBuyAtMs ? Date.now() - state.lastBuyAtMs : Infinity;
  if (!bought && sinceBuyMs > MIN_SELL_GAP_MS) {
    const posAfter = await positionValueWei(provider, mmAddress);
    const modal = modalWei(state);
    const realized = realizedWei(state);
    const profit = realized + posAfter.valueWei - modal;
    const targetWei = (modal * BigInt(state.targetProfitPct ?? TARGET_PROFIT_PCT)) / 100n;
    console.log(`Sell check: DCA profit ${ethers.formatEther(profit)} ETH (target +${state.targetProfitPct ?? TARGET_PROFIT_PCT}% of modal = ${ethers.formatEther(targetWei)} ETH).`);
    if (modal > 0n && profit >= targetWei) {
      console.log(`Profit target hit — selling ~25% of holdings.`);
      const { soldWei } = await runSellSlice(state, provider, env, mmAddress, live);
      if (live) saveState(state);
      console.log(`  Sold for ${ethers.formatEther(soldWei)} ETH.`);
    } else {
      console.log('Profit target not reached — holding.');
    }
  } else if (bought) {
    console.log('Buy fired this tick — sell check skipped (30-min post-buy gap).');
  } else {
    console.log(`Sell check skipped: last buy ${Math.round(sinceBuyMs / 60000)} min ago (< 30 min).`);
  }
  if (live) saveState(state);
  if (!live) console.log('DRY-RUN — no transaction sent. Re-run with --live to execute.');
}
