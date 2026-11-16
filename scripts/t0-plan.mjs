// $T0 accumulation + exit plan (user-approved 2026-11-14 ~19:43 WIB).
// RULES (locked by user delegation):
//   - Every fleet wallet keeps >= 1 ETH; only the surplus above 1 ETH buys $T0.
//   - Buys are DCA slices, level-gated (buy only while spot <= slice maxPrice).
//   - Exit: when total profit (realized ETH + current T0 value - modal) >=
//     10 ETH, sell the whole position in ~10% slices (one slice per tick),
//     so the exit does not eat itself in slippage. A single dump of the
//     full position at the paper trigger would realize ~-17 ETH, not +10.
//   - STANDING RULE (user 2026-11-14 ~22:24 WIB): once the sell target is
//     hit (profit >= +10 ETH), cancel any pending buy slices and focus on
//     selling — no new buys while exiting. Buys resume only on explicit
//     user instruction (flip slice status back to 'pending').
//   - Seeded modal: user bought $T0 with wallets #1-#6 on 2026-11-14
//     18:38-18:40 WIB (26.6642 ETH -> 75,976.07 T0, verified on-chain).
// Usage:
//   node scripts/t0-plan.mjs status
//   node scripts/t0-plan.mjs tick [--live]        (1 buy slice max + 1 sell slice max per tick)
//   node scripts/t0-plan.mjs buy-slice --slice 1 [--live]
// DRY-RUN BY DEFAULT (quotes only, no transaction). --live broadcasts.
import { ethers } from 'ethers';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../src/tzero/env.mjs';
import { listWalletSlots, slotKeys } from '../src/tzero/wallets.mjs';
import {
  getProvider, erc20, quoteSellFromReserves, getPairAddress,
} from '../src/tzero/chain.mjs';
import {
  buildRouterBuyRequest, buildRouterSellRequest, buildApproveRequest, broadcast,
} from '../src/tzero/writes.mjs';
import { computeMinOut } from '../src/tzero/autofuel.mjs';
import { CONTRACTS, T0_PAIR } from '../src/tzero/config.mjs';

const TOKEN = CONTRACTS.t0Token;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const statePath = join(root, 'state', 't0-plan.json');

const FLOOR_WEI = ethers.parseEther('1');
const GAS_RESERVE_WEI = ethers.parseEther('0.002');
const TARGET_PROFIT_WEI = ethers.parseEther('10');
const SELL_FRACTION_BPS = 1000; // 10% of remaining T0 per tick
const MIN_SELL_GAP_MS = 30 * 60 * 1000; // no sells within 30 min of a buy
const BUY_SLIPPAGE_BPS = 100;
const SELL_SLIPPAGE_BPS = 200;
const ROUTER_FEE_BPS = 100; // 1% — conservative quote for buys (real fee <= 1%)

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
    token: TOKEN,
    floorEth: '1',
    targetProfitEth: '10',
    sellSliceFractionBps: SELL_FRACTION_BPS,
    buySlices: [
      { id: 1, eth: '10', maxPrice: '0.00026', filledEth: '0', status: 'pending' },
      { id: 2, eth: '10', maxPrice: '0.00024', filledEth: '0', status: 'pending' },
      { id: 3, eth: '10', maxPrice: '0.00022', filledEth: '0', status: 'pending' },
      { id: 4, eth: '7.12203659920045735', maxPrice: '0.00020', filledEth: '0', status: 'pending' },
    ],
    // Seeded: user's own buys 2026-11-14 18:38-18:40 WIB (verified on-chain).
    buys: [
      { walletIndex: 1, amountEth: '4.4', tokensOut: '13550.49', buyTxPrefix: '0x878dc1be', atMs: 1794652681000, seeded: true },
      { walletIndex: 2, amountEth: '2.0576', tokensOut: '6641.85', buyTxPrefix: '0xeb8b4ad0', atMs: 1794652710000, seeded: true },
      { walletIndex: 3, amountEth: '1.9958', tokensOut: '6249.71', buyTxPrefix: '0x9bebf080', atMs: 1794652730000, seeded: true },
      { walletIndex: 4, amountEth: '6.627', tokensOut: '19494.02', buyTxPrefix: '0x9bc196e5', atMs: 1794652769000, seeded: true },
      { walletIndex: 5, amountEth: '4.8814', tokensOut: '13235.6', buyTxPrefix: '0x5b7e492f', atMs: 1794652797000, seeded: true },
      { walletIndex: 6, amountEth: '6.7025', tokensOut: '16804.4', buyTxPrefix: '0x95d02854', atMs: 1794652844000, seeded: true },
    ],
    sells: [],
    lastBuyAtMs: 1794652844000,
    lastSellAtMs: null,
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

async function totalT0Wei(provider, slots) {
  let total = 0n;
  const perWallet = [];
  for (const s of slots) {
    const bal = await erc20(TOKEN, provider).balanceOf(s.address);
    perWallet.push({ index: s.index, address: s.address, bal });
    total += bal;
  }
  return { total, perWallet };
}

async function positionValueWei(provider, slots) {
  const { ethRes, t0Res } = await pairReserves(provider);
  const { total } = await totalT0Wei(provider, slots);
  const valueWei = total === 0n ? 0n : (total * ethRes) / t0Res;
  return { valueWei, totalT0Wei: total, ethRes, t0Res, spot: spotFloat(ethRes, t0Res) };
}

/** Allocate a buy slice from live surpluses (fattest first), never below floor. */
async function allocateBuy(provider, slots, targetWei) {
  const rows = [];
  for (const s of slots) {
    const bal = await provider.getBalance(s.address);
    const surplus = bal - FLOOR_WEI - GAS_RESERVE_WEI;
    if (surplus > 0n) rows.push({ index: s.index, address: s.address, surplus });
  }
  rows.sort((a, b) => (b.surplus > a.surplus ? 1 : b.surplus < a.surplus ? -1 : 0));
  let remaining = BigInt(targetWei);
  const alloc = [];
  for (const r of rows) {
    if (remaining <= 0n) break;
    const take = r.surplus < remaining ? r.surplus : remaining;
    if (take <= 0n) continue;
    alloc.push({ index: r.index, address: r.address, amountWei: take });
    remaining -= take;
  }
  return { alloc, shortfallWei: remaining };
}

async function executeBuy(provider, env, walletIndex, address, amountWei, live) {
  const { privateKeyKey } = slotKeys(walletIndex);
  const signer = new ethers.Wallet(env[privateKeyKey], provider);
  const { ethRes, t0Res } = await pairReserves(provider);
  const quote = quoteBuyFromReserves(ethRes, t0Res, amountWei);
  const minOut = computeMinOut(quote, BUY_SLIPPAGE_BPS);
  console.log(`  #${walletIndex} buy ${ethers.formatEther(amountWei)} ETH -> ~${ethers.formatEther(quote)} T0 (min ${ethers.formatEther(minOut)}).`);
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
  console.log(`  #${walletIndex} bought ${ethers.formatEther(tokensOut)} T0 (tx ${tx.hash}, gas ${receipt.gasUsed}).`);
  return { tokensOut, tx: tx.hash, dryRun: false };
}

async function executeSell(provider, env, walletIndex, address, amountInWei, live) {
  const { privateKeyKey } = slotKeys(walletIndex);
  const signer = new ethers.Wallet(env[privateKeyKey], provider);
  const balBefore = await provider.getBalance(address);
  if (!live) {
    const { amountOut } = await quoteSellFromReserves(provider, TOKEN, amountInWei);
    console.log(`  [dry-run] #${walletIndex} would sell ${ethers.formatEther(amountInWei)} T0 -> ~${ethers.formatEther(amountOut)} ETH.`);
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
  console.log(`  #${walletIndex} sold ${ethers.formatEther(amountInWei)} T0 for ${ethers.formatEther(ethOut)} ETH (tx ${tx.hash}).`);
  return { ethOut, tx: tx.hash, dryRun: false };
}

async function runBuySlice(state, provider, env, slots, slice, live) {
  if (slice.status !== 'pending') {
    console.log(`  Slice #${slice.id}: status ${slice.status} — buys paused, refusing.`);
    return { filledWei: 0n, fills: [] };
  }
  const targetWei = ethers.parseEther(String(slice.eth)) - ethers.parseEther(String(slice.filledEth ?? '0'));
  if (targetWei <= 0n) {
    slice.status = 'done';
    return { filledWei: 0n, fills: [] };
  }
  const { alloc, shortfallWei } = await allocateBuy(provider, slots, targetWei);
  if (alloc.length === 0) {
    console.log(`  Slice #${slice.id}: no wallet has surplus above the 1 ETH floor — skipping.`);
    return { filledWei: 0n, fills: [] };
  }
  if (shortfallWei > 0n) console.log(`  Slice #${slice.id}: only ${ethers.formatEther(targetWei - shortfallWei)} of ${ethers.formatEther(targetWei)} ETH available above floor.`);
  const fills = [];
  let filledWei = 0n;
  for (const a of alloc) {
    try {
      const r = await executeBuy(provider, env, a.index, a.address, a.amountWei, live);
      if (!r.dryRun) {
        state.buys.push({
          walletIndex: a.index, amountEth: ethers.formatEther(a.amountWei),
          tokensOut: ethers.formatEther(r.tokensOut), buyTx: r.tx, atMs: Date.now(), sliceId: slice.id,
        });
        state.lastBuyAtMs = Date.now();
        filledWei += a.amountWei;
        fills.push({ walletIndex: a.index, amountEth: ethers.formatEther(a.amountWei), tokensOut: ethers.formatEther(r.tokensOut), tx: r.tx });
        slice.filledEth = ethers.formatEther(ethers.parseEther(String(slice.filledEth ?? '0')) + a.amountWei);
        saveState(state);
      } else {
        fills.push({ walletIndex: a.index, amountEth: ethers.formatEther(a.amountWei), tokensOut: ethers.formatEther(r.tokensOut), tx: null, dryRun: true });
        filledWei += a.amountWei;
      }
    } catch (err) {
      console.log(`  Slice #${slice.id} wallet #${a.index} FAILED: ${err.message} — continuing with the next wallet.`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (ethers.parseEther(String(slice.filledEth ?? '0')) >= ethers.parseEther(String(slice.eth)) - ethers.parseEther('0.05')) slice.status = 'done';
  return { filledWei, fills };
}

async function runSellSlice(state, provider, env, slots, live, fractionBps = SELL_FRACTION_BPS) {
  const { total, perWallet } = await totalT0Wei(provider, slots);
  if (total === 0n) return { soldWei: 0n, fills: [] };
  const holders = perWallet
    .filter((w) => w.bal > ethers.parseEther('100'))
    .sort((a, b) => (b.bal > a.bal ? 1 : b.bal < a.bal ? -1 : 0));
  const fills = [];
  let soldEth = 0n;
  for (const h of holders) {
    const amountIn = (h.bal * BigInt(fractionBps)) / 10000n;
    if (amountIn === 0n) continue;
    try {
      const r = await executeSell(provider, env, h.index, h.address, amountIn, live);
      if (!r.dryRun) {
        state.sells.push({
          walletIndex: h.index, amountT0: ethers.formatEther(amountIn),
          ethOut: ethers.formatEther(r.ethOut), sellTx: r.tx, atMs: Date.now(),
        });
        state.lastSellAtMs = Date.now();
        soldEth += r.ethOut;
        fills.push({ walletIndex: h.index, amountT0: ethers.formatEther(amountIn), ethOut: ethers.formatEther(r.ethOut), tx: r.tx });
        saveState(state);
      } else {
        fills.push({ walletIndex: h.index, amountT0: ethers.formatEther(amountIn), ethOut: ethers.formatEther(r.ethOut), tx: null, dryRun: true });
        soldEth += r.ethOut;
      }
    } catch (err) {
      console.log(`  Sell wallet #${h.index} FAILED: ${err.message} — continuing with the next holder.`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return { soldWei: soldEth, fills };
}

const cmd = process.argv[2];
const args = parseArgs(process.argv.slice(3));
const live = args.live === true || args.live === 'true';

if (cmd !== 'status' && cmd !== 'tick' && cmd !== 'buy-slice' && cmd !== 'sell-all') {
  console.log('Usage: node scripts/t0-plan.mjs <status|tick|buy-slice --slice N|sell-all> [--live]');
  process.exit(2);
}

const env = loadEnv(root);
const provider = getProvider();
const slots = listWalletSlots(env);
const state = loadState();

if (cmd === 'status') {
  const pos = await positionValueWei(provider, slots);
  const modal = modalWei(state);
  const realized = realizedWei(state);
  const profit = realized + pos.valueWei - modal;
  console.log(`$T0 plan status:`);
  console.log(`  spot: ${pos.spot.toFixed(8)} ETH/T0 (reserves ${ethers.formatEther(pos.ethRes)} ETH / ${ethers.formatEther(pos.t0Res)} T0)`);
  console.log(`  holdings: ${ethers.formatEther(pos.totalT0Wei)} T0 = ${ethers.formatEther(pos.valueWei)} ETH`);
  console.log(`  modal spent: ${ethers.formatEther(modal)} ETH | realized from sells: ${ethers.formatEther(realized)} ETH`);
  console.log(`  profit (realized + value - modal): ${ethers.formatEther(profit)} ETH (target +10 ETH)`);
  for (const s of state.buySlices) {
    console.log(`  slice #${s.id}: ${s.filledEth}/${s.eth} ETH @ <=${s.maxPrice} — ${s.status}`);
  }
  console.log(`  sells so far: ${state.sells.length} | last buy: ${state.lastBuyAtMs ? new Date(state.lastBuyAtMs).toISOString() : 'never'} | last sell: ${state.lastSellAtMs ? new Date(state.lastSellAtMs).toISOString() : 'never'}`);
  process.exit(0);
}

if (cmd === 'buy-slice') {
  const sliceId = Number(args.slice);
  const slice = state.buySlices.find((s) => s.id === sliceId);
  if (!slice) throw new Error(`No buy slice #${sliceId}`);
  const pos = await positionValueWei(provider, slots);
  console.log(`Spot ${pos.spot.toFixed(8)} vs slice #${sliceId} max ${slice.maxPrice}.`);
  if (pos.spot > Number(slice.maxPrice)) {
    console.log(`  Spot above slice max — refusing to buy this slice now.`);
    process.exit(3);
  }
  const { filledWei, fills } = await runBuySlice(state, provider, env, slots, slice, live);
  if (live) saveState(state);
  console.log(`Slice #${sliceId}: filled ${ethers.formatEther(filledWei)} ETH in ${fills.length} wallet buy(s); slice status ${slice.status}.`);
  if (!live) console.log('DRY-RUN — no transaction sent. Re-run with --live to execute.');
  process.exit(0);
}

// sell-all: sell 100% of every fleet wallet's T0 balance in one run.
// (User 2026-11-14 ~23:42 WIB: "full jual aja" — exit the whole position
// at once instead of 10%/tick, to stop the bleed while spot keeps falling.)
if (cmd === 'sell-all') {
  const pos = await positionValueWei(provider, slots);
  console.log(`Sell-all: holdings ${ethers.formatEther(pos.totalT0Wei)} T0 = ${ethers.formatEther(pos.valueWei)} ETH at spot ${pos.spot.toFixed(8)}.`);
  const { soldWei, fills } = await runSellSlice(state, provider, env, slots, live, 10000);
  if (live) saveState(state);
  console.log(`  Sold ${fills.length} wallet(s) for ${ethers.formatEther(soldWei)} ETH.`);
  if (!live) console.log('DRY-RUN — no transaction sent. Re-run with --live to execute.');
  process.exit(0);
}

// ---- tick: at most one buy slice, then at most one sell slice.
{
  const pos = await positionValueWei(provider, slots);
  console.log(`Tick: spot ${pos.spot.toFixed(8)} | holdings ${ethers.formatEther(pos.totalT0Wei)} T0 = ${ethers.formatEther(pos.valueWei)} ETH.`);
  let bought = false;
  const nextSlice = state.buySlices.find((s) => s.status === 'pending');
  if (nextSlice) {
    if (pos.spot <= Number(nextSlice.maxPrice)) {
      console.log(`Buy slice #${nextSlice.id} armed (spot <= ${nextSlice.maxPrice}).`);
      const { filledWei } = await runBuySlice(state, provider, env, slots, nextSlice, live);
      if (filledWei > 0n) bought = true;
      if (live) saveState(state);
      console.log(`  Slice #${nextSlice.id}: filled ${ethers.formatEther(filledWei)} ETH; status ${nextSlice.status}.`);
    } else {
      console.log(`Buy slice #${nextSlice.id} waiting: spot ${pos.spot.toFixed(8)} > max ${nextSlice.maxPrice}.`);
    }
  } else if (state.buySlices.some((s) => s.status === 'paused' || s.status === 'cancelled')) {
    console.log('Buy slices paused/cancelled — no buys this tick.');
  } else {
    console.log('All buy slices filled.');
  }

  // Sell gate: only when no buy fired this tick and last buy is >30 min old.
  const sinceBuyMs = state.lastBuyAtMs ? Date.now() - state.lastBuyAtMs : Infinity;
  if (!bought && sinceBuyMs > MIN_SELL_GAP_MS) {
    const posAfter = await positionValueWei(provider, slots);
    const modal = modalWei(state);
    const realized = realizedWei(state);
    const profit = realized + posAfter.valueWei - modal;
    console.log(`Sell check: profit ${ethers.formatEther(profit)} ETH (target +10).`);
    if (profit >= TARGET_PROFIT_WEI) {
      // Standing rule (user 2026-11-14): target hit -> cancel pending buys, focus on selling.
      const pendingBuys = state.buySlices.filter((s) => s.status === 'pending');
      if (pendingBuys.length > 0) {
        for (const s of pendingBuys) {
          s.status = 'cancelled';
          s.cancelledAtMs = Date.now();
          s.cancelledNote = 'Target jual tercapai (profit >= +10 ETH) — beli baru dibatalkan, fokus jual.';
        }
        state.buysCancelledAtMs = Date.now();
        console.log(`Target jual tercapai — ${pendingBuys.length} slice beli dibatalkan, fokus jual.`);
      }
      console.log(`Profit target hit — selling ~10% of holdings.`);
      const { soldWei, fills } = await runSellSlice(state, provider, env, slots, live);
      if (live) saveState(state);
      console.log(`  Sold ${fills.length} wallet slice(s) for ${ethers.formatEther(soldWei)} ETH.`);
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
