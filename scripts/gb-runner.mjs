// GB runner: one mission = one schedule (create -> 5 backers ~30 min
// apart -> fill after the last 60-min hold -> sell from fill + 70 min).
// Usage:
//   node scripts/gb-runner.mjs start --name NAME --symbol SYM --uri https://... [--creator N] [--live]
//   node scripts/gb-runner.mjs tick [--live]
// DRY-RUN BY DEFAULT. Live needs enabled:true in config/gb.json AND
// --live. `start` creates the mission on-chain (creation fee + optional
// initial buy); `tick` executes due backer buys, chunked fills and
// post-liftoff sells for active missions. State lives in
// state/gb.json (missions + daily caps) and state/positions.json
// (per-wallet holdings). The creator never backs its own mission
// (0 points); creator rotates round-robin over funded wallets.
// A mission needs 6 funded wallets minimum (1 creator + 5 backers).
// Private keys are never printed.
import { ethers } from 'ethers';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../src/tzero/env.mjs';
import { BROADCAST_PACE_MS, RpcEndpointPool, isRateLimitError, waitForReceipt } from '../src/tzero/rpc.mjs';
import {
  busyWalletIndices,
  canBack,
  computeSchedule,
  countCreatorTurns,
  dailyUsageFor,
  dueActions,
  estimatePoints,
  nextCreatorIndex,
  outsideMomentum,
  selectBacker,
  selectFillWallet,
} from '../src/tzero/gb.mjs';
import { getMissionTrades } from '../src/tzero/api.mjs';
import {
  erc20,
  getCurve,
  getLaunchpadConstants,
  getProgressBps,
  launchpad,
  quoteBuy,
  quoteSellFromReserves,
} from '../src/tzero/chain.mjs';
import { computeMinOut } from '../src/tzero/autofuel.mjs';
import {
  LIFTOFF_GAS_LIMIT,
  broadcast,
  buildApproveRequest,
  buildBuyRequest,
  buildCreateRequest,
  buildRouterSellRequest,
} from '../src/tzero/writes.mjs';
import { listWalletSlots, slotKeys } from '../src/tzero/wallets.mjs';
import { CONTRACTS } from '../src/tzero/config.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const configPath = join(root, 'config', 'gb.json');
const statePath = join(root, 'state', 'gb.json');
const positionsPath = join(root, 'state', 'positions.json');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, 'utf8'));
}

function saveJson(path, obj) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(obj, null, 2)}\n`);
}

function parseArgs(argv) {
  const out = { command: argv[0] ?? 'tick', live: argv.includes('--live') };
  for (const flag of ['--name', '--symbol', '--uri', '--creator']) {
    const idx = argv.indexOf(flag);
    if (idx !== -1) out[flag.slice(2)] = argv[idx + 1];
  }
  return out;
}

function eth(value) {
  return ethers.parseEther(String(value));
}

/**
 * Mission trades since windowStartMs (API returns newest first).
 * Paginates with nextBefore until the oldest trade on a page predates
 * the window (or 3 pages / 300 trades — our missions are far below
 * that in a ~1-2 h window). Read-only.
 */
async function fetchTradesSince(token, windowStartMs) {
  const trades = [];
  let before;
  for (let page = 0; page < 3; page++) {
    const res = await withRetry(() => getMissionTrades(token, { limit: 100, before }));
    const pageTrades = res.trades ?? [];
    trades.push(...pageTrades);
    if (!res.nextBefore || pageTrades.length === 0) break;
    const oldestMs = Math.min(...pageTrades.map((t) => Number(t.timestamp ?? 0) * 1000));
    if (oldestMs < windowStartMs) break;
    before = res.nextBefore;
  }
  return trades;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadJson(configPath, {});
  const env = loadEnv(root);
  const slots = listWalletSlots(env);
  const slotByIndex = new Map(slots.map((s) => [s.index, s]));
  // Resilient RPC (2026-11-17, option (a)): 15 s per-request timeout,
  // retry/backoff with endpoint rotation (Infura -> sepolia.base.org ->
  // publicnode), run-wide budget so a tick fails fast instead of hanging.
  // `provider` is a `let`: the pool rebinds it on every rotation and all
  // closures below read it at call time, so later reads/writes use the
  // live endpoint. No URL (and no key) is ever logged.
  let provider = null;
  const pool = new RpcEndpointPool({
    onRotate: (p, i) => {
      provider = p;
      // eslint-disable-next-line no-console
      console.log(`RPC rotated to fallback endpoint ${i + 1}/${pool.endpointCount} (previous endpoint rate-limited or stalled).`);
    },
  });
  provider = pool.provider;
  // Same call shape as the old local withRetry, now pool-backed.
  const withRetry = (fn, attempts = 5) => pool.call(fn, { attempts });
  await pool.checkChain();

  const state = loadJson(statePath, { version: 1, lastCreatorIndex: null, lastBackerIndex: null, dailyUsage: null, missions: [] });
  const positions = loadJson(positionsPath, { version: 1, positions: [] });
  // Save state IMMEDIATELY after every broadcast that lands (live mode
  // only) — a crash mid-tick must never lose a recorded buy/sell and
  // orphan the position on-chain. The end-of-tick save stays as well.
  const saveStateNow = () => {
    if (!args.live || config.enabled !== true) return;
    saveJson(statePath, state);
    saveJson(positionsPath, positions);
  };
  // Broadcast-429 verification helpers (skill: a 429 on a send has an
  // UNKNOWN outcome — never resend blindly, verify by balance delta and
  // fail closed when verification is inconclusive). All close over the
  // current `provider`, so they follow endpoint rotation.
  // A buy that just landed moves the wallet's token balance by ~ the
  // quoted tokensOut (quote is seconds old, fee already in it).
  const verifyBuyLanded = async ({ token, walletAddress, before, expectedTokensOut }) => {
    for (const waitMs of [5000, 10000]) {
      await sleep(waitMs);
      const after = await withRetry(() => erc20(token, provider).balanceOf(walletAddress));
      const delta = after - before;
      if (delta > 0n) {
        const expected = BigInt(expectedTokensOut ?? 0n);
        if (expected > 0n) {
          const ratioBps = (delta * 10000n) / expected;
          if (ratioBps >= 8500n && ratioBps <= 11500n) return true;
          // eslint-disable-next-line no-console
          console.log(`  verify: balance rose ${ethers.formatEther(delta)} tokens but expected ~${ethers.formatEther(expected)} (ratio ${ratioBps} bps) — ambiguous, NOT treating as landed.`);
          return false;
        }
        return true;
      }
    }
    return false;
  };
  // A sell of the full balance that landed leaves 0 tokens behind.
  const verifySellLanded = async ({ token, walletAddress }) => {
    for (const waitMs of [5000, 10000]) {
      await sleep(waitMs);
      const bal = await withRetry(() => erc20(token, provider).balanceOf(walletAddress));
      if (bal === 0n) return true;
    }
    return false;
  };
  // An approve that landed leaves allowance >= the amount to spend.
  const verifyApproveLanded = async ({ token, owner, spender, needed }) => {
    for (const waitMs of [5000, 10000]) {
      await sleep(waitMs);
      const allowance = await withRetry(() => erc20(token, provider).allowance(owner, spender));
      if (allowance >= needed) return true;
    }
    return false;
  };
  // A create that landed bumps the launchpad's token count.
  const verifyCreateLanded = async (tokenCountBefore) => {
    for (const waitMs of [5000, 10000]) {
      await sleep(waitMs);
      const count = await withRetry(() => launchpad(provider).tokenCount());
      if (count > tokenCountBefore) return true;
    }
    return false;
  };
  state.dailyUsage = dailyUsageFor(state.dailyUsage);
  const buyWei = eth(config.backerEth ?? '0.01');
  const reserveWei = eth(config.gasReserveEth ?? '0.002');

  // Funded wallets (Base Sepolia): balance covers a buy + reserve.
  const balances = new Map();
  for (const slot of slots) {
    balances.set(slot.index, await withRetry(() => provider.getBalance(slot.address)));
    await sleep(200);
  }
  const fundedIndices = slots
    .filter((s) => balances.get(s.index) >= buyWei + reserveWei)
    .map((s) => s.index);
  const signerFor = (index) => {
    const { privateKeyKey } = slotKeys(index);
    return new ethers.Wallet(env[privateKeyKey], provider);
  };

  if (args.command === 'start') {
    if (!args.name || !args.symbol) throw new Error('start needs --name and --symbol (token name/symbol are the user’s call).');
    if (!args.uri) throw new Error('start needs --uri https://... (token metadata URI — upload the image first, then pass its URL).');
    // Creator: fewest creator turns first (user, 2026-11-14: every wallet
    // gets its creator share), skipping wallets committed to another active
    // mission (parallel missions never share a wallet).
    const busy = busyWalletIndices(state.missions ?? []);
    const creatorIndex = args.creator
      ? Number(args.creator)
      : nextCreatorIndex({ fundedIndices, busyIndices: busy, creatorTurns: countCreatorTurns(state.missions ?? []) });
    if (!creatorIndex || !slotByIndex.has(creatorIndex)) {
      throw new Error(`No funded creator wallet available (funded now: ${fundedIndices.join(', ') || 'none'}). Fund wallets first.`);
    }
    const { creationFee } = await withRetry(() => getLaunchpadConstants(provider));
    const creator = slotByIndex.get(creatorIndex);
    const creatorBal = balances.get(creatorIndex);
    if (creatorBal < creationFee + reserveWei) {
      throw new Error(`Creator wallet #${creatorIndex} holds ${ethers.formatEther(creatorBal)} ETH, needs ${ethers.formatEther(creationFee)} creation fee + reserve.`);
    }
    const request = buildCreateRequest({ name: args.name, symbol: args.symbol, uri: args.uri, creationFeeWei: creationFee, initialBuyWei: 0n });
    const schedule = computeSchedule({ createdAtMs: Date.now(), backerCount: config.backerCount ?? 5, backerSpacingMin: config.backerSpacingMin ?? 30, holdMin: config.holdMin ?? 60 });
    // eslint-disable-next-line no-console
    console.log(`Plan: create ${args.name} (${args.symbol}) with wallet #${creatorIndex} (${creator.address}), fee ${ethers.formatEther(creationFee)} ETH.`);
    // eslint-disable-next-line no-console
    console.log(`Backer slots at ${schedule.backerAtMs.map((t) => new Date(t).toISOString().slice(11, 16)).join(', ')} UTC; earliest fill ${new Date(schedule.earliestFillMs).toISOString()}.`);
    if (!args.live || config.enabled !== true) {
      // eslint-disable-next-line no-console
      console.log('DRY-RUN — nothing created. Re-run with --live and enabled:true in config/gb.json to create.');
      return;
    }
    const tokenCountBefore = await withRetry(() => launchpad(provider).tokenCount());
    let tx;
    let createVerifiedByCount = false;
    try {
      tx = await broadcast(request, { confirm: true, signer: signerFor(creatorIndex), gasLimit: LIFTOFF_GAS_LIMIT });
    } catch (err) {
      if (!isRateLimitError(err)) throw err;
      // 429 on send: outcome unknown — never resend blindly. A create
      // that landed bumps the launchpad token count.
      // eslint-disable-next-line no-console
      console.log('Create broadcast rate-limited — verifying on-chain by token count (no resend).');
      if (!(await verifyCreateLanded(tokenCountBefore))) {
        throw new Error('Create broadcast rate-limited and token count unchanged — deferred (no resend, no double-create).');
      }
      createVerifiedByCount = true;
    }
    let createTxHash = null;
    let createNote = null;
    if (createVerifiedByCount) {
      // Broadcast 429 path: the create landed but its hash is unknown.
      createNote = 'create-broadcast-429-verified-by-token-count';
      // eslint-disable-next-line no-console
      console.log('Create verified on-chain by token count (broadcast 429, hash unknown).');
    } else {
      let receipt;
      try {
        receipt = await waitForReceipt(pool, tx);
      } catch (err) {
        // Receipt wait failed (429/timeout): the create may still have
        // landed — verify by count before giving up. Hash is known here.
        if (!(await verifyCreateLanded(tokenCountBefore))) throw err;
        createTxHash = tx.hash;
        createNote = 'create-receipt-wait-failed-verified-by-token-count';
        // eslint-disable-next-line no-console
        console.log('Create verified on-chain by token count (receipt wait failed, hash known).');
      }
      if (!createNote) {
        if (receipt.status !== 1) throw new Error(`Create reverted: ${tx.hash}`);
        createTxHash = tx.hash;
      }
    }
    const token = await withRetry(() => launchpad(provider).tokenAt(tokenCountBefore));
    const mission = {
      id: `gb-${Date.now()}`,
      name: args.name,
      symbol: args.symbol,
      uri: args.uri,
      creatorIndex,
      creatorAddress: creator.address,
      token,
      tokenIndex: Number(tokenCountBefore),
      createdAtMs: Date.now(),
      createTx: createTxHash,
      ...(createNote ? { note: createNote } : {}),
      status: 'backing',
      backers: [],
      filledAtMs: null,
      filledEthWei: '0',
      fillTx: [],
      positionsSold: {},
    };
    state.missions.push(mission);
    state.lastCreatorIndex = creatorIndex;
    saveJson(statePath, state);
    // eslint-disable-next-line no-console
    console.log(`Created ${args.name} (${args.symbol}) — token ${token} (tx ${createTxHash ?? 'verified-by-count, hash unknown'}). Backer schedule starts now.`);
    return;
  }

  if (args.command !== 'tick') throw new Error(`Unknown command: ${args.command} (use start|tick)`);

  // ---- tick ----
  const now = Date.now();
  const active = state.missions.filter((m) => m.status !== 'done' && m.status !== 'cancelled');
  if (active.length === 0) {
    // eslint-disable-next-line no-console
    console.log('No active GB missions. Start one with: node scripts/gb-runner.mjs start --name NAME --symbol SYM --uri https://... [--live]');
    return;
  }
  // Wallets committed to an active mission (creator/backer) — parallel
  // missions never double-book a wallet. Seeded from state, then grown
  // during this tick as backer buys land, so two missions due in the
  // same tick still pick different wallets.
  const busy = busyWalletIndices(state.missions ?? []);
  // Per-mission tick, defined as a closure over main()'s locals so a
  // failure in one mission cannot block the others (the loop catches it).
  const tickMission = async (mission) => {
    const curve = await withRetry(() => getCurve(provider, mission.token));
    const progressBps = await withRetry(() => getProgressBps(provider, mission.token));
    if (curve.graduated && !mission.filledAtMs) {
      mission.filledAtMs = now;
      mission.status = 'filled';
      // eslint-disable-next-line no-console
      console.log(`[${mission.id}] ${mission.symbol} graduated on-chain (progress 10000). Fill step skipped.`);
    }
    const actions = dueActions(mission, now, config);
    // eslint-disable-next-line no-console
    console.log(`[${mission.id}] ${mission.symbol} progress ${progressBps} bps, graduated=${curve.graduated}, due: ${actions.map((a) => a.type).join(', ') || 'none'}. Est. points: ${JSON.stringify(estimatePoints(mission, config.backerEth ?? '0.01'))}.`);
    for (const action of actions) {
      if (action.type === 'backer') {
        const idx = selectBacker({ mission, dailyUsage: state.dailyUsage, buyWei, config, fundedIndices, afterIndex: state.lastBackerIndex ?? null, busyIndices: busy });
        if (idx === null) {
          // eslint-disable-next-line no-console
          console.log(`  backer slot ${action.slot}: no wallet can back (caps/funds) — retry next tick.`);
          continue;
        }
        const wallet = slotByIndex.get(idx);
        const quote = await withRetry(() => quoteBuy(provider, mission.token, buyWei));
        const request = buildBuyRequest({ token: mission.token, minTokensOut: computeMinOut(quote.tokensOut, config.slippageBps ?? 100), valueWei: buyWei });
        if (!args.live || config.enabled !== true) {
          // eslint-disable-next-line no-console
          console.log(`  [dry-run] backer slot ${action.slot}: wallet #${idx} would buy ${ethers.formatEther(buyWei)} ETH of ${mission.symbol} (min out ${request.description}).`);
          continue;
        }
        const tokenBalBefore = await withRetry(() => erc20(mission.token, provider).balanceOf(wallet.address));
        // Pace the send out of the burst of reads above (Infura Core:
        // 500 credits/sec — a buy send right after several reads trips
        // 429; same pattern as the sniper's BROADCAST_PACE_MS).
        await sleep(BROADCAST_PACE_MS);
        let tx;
        let buyVerifiedByBalance = false;
        try {
          tx = await broadcast(request, { confirm: true, signer: signerFor(idx), gasLimit: LIFTOFF_GAS_LIMIT });
        } catch (err) {
          if (!isRateLimitError(err)) throw err;
          // 429 on send: outcome unknown — never resend blindly. The
          // buy may have reached the mempool; verify by token-balance
          // delta before deciding anything.
          // eslint-disable-next-line no-console
          console.log(`  backer slot ${action.slot}: buy broadcast rate-limited — verifying on-chain by balance (no resend).`);
          if (!(await verifyBuyLanded({ token: mission.token, walletAddress: wallet.address, before: tokenBalBefore, expectedTokensOut: quote.tokensOut }))) {
            throw new Error(`Backer buy broadcast rate-limited and balance shows no buy landed — deferred to next tick (no resend, no double-buy).`);
          }
          buyVerifiedByBalance = true;
        }
        let buyTxHash = null;
        if (buyVerifiedByBalance) {
          // eslint-disable-next-line no-console
          console.log(`  backer slot ${action.slot}: buy verified on-chain by balance (broadcast 429, hash unknown).`);
        } else {
          let receipt;
          try {
            receipt = await waitForReceipt(pool, tx);
          } catch (err) {
            // Receipt wait failed (429/timeout): the buy may still have
            // landed — verify by balance before giving up.
            if (!(await verifyBuyLanded({ token: mission.token, walletAddress: wallet.address, before: tokenBalBefore, expectedTokensOut: quote.tokensOut }))) throw err;
            buyVerifiedByBalance = true;
            // eslint-disable-next-line no-console
            console.log(`  backer slot ${action.slot}: buy verified on-chain by balance (receipt wait failed, hash known).`);
          }
          if (!buyVerifiedByBalance) {
            if (receipt.status !== 1) throw new Error(`Backer buy reverted: ${tx.hash}`);
          }
          // Hash is known in both the normal path and the
          // receipt-wait-failed-but-verified path.
          buyTxHash = tx.hash;
        }
        mission.backers.push({ walletIndex: idx, address: wallet.address, atMs: now, buyTx: buyTxHash, buyEth: ethers.formatEther(buyWei), ...(buyVerifiedByBalance ? { note: 'buy-broadcast-429-verified-by-balance' } : {}) });
        positions.positions.push({ missionId: mission.id, walletIndex: idx, address: wallet.address, token: mission.token, buyEth: ethers.formatEther(buyWei), boughtAtMs: now, buyTx: buyTxHash, soldAtMs: null, sellTx: null });
        state.dailyUsage.crew[idx] = (state.dailyUsage.crew[idx] ?? 0) + 1;
        state.dailyUsage.fuelWei[idx] = (BigInt(state.dailyUsage.fuelWei[idx] ?? '0') + buyWei).toString();
        state.lastBackerIndex = idx;
        busy.add(idx);
        saveStateNow();
        // eslint-disable-next-line no-console
        console.log(`  backer slot ${action.slot}: wallet #${idx} bought ${ethers.formatEther(buyWei)} ETH (tx ${buyTxHash ?? 'verified-by-balance, hash unknown'}).`);
        await sleep(200);
      }
      if (action.type === 'fill') {
        const minFillBps = (config.minFillProgressPercent ?? 90) * 100;
        if (progressBps < minFillBps) {
          // eslint-disable-next-line no-console
          console.log(`  fill: progress ${progressBps} bps < ${minFillBps} — waiting for organic buys (fill budget untouched).`);
          continue;
        }
        // FILL GATE (MoonPanda lesson 2026-11-11): only fill on strong
        // OUTSIDE buying since the last backer buy. Without it the
        // mission waits for natural graduation (ChiCat/ChiDog did).
        // Fail-closed: a trades lookup error defers the fill, it never
        // authorises one.
        const lastBackerAtMs = (mission.backers ?? []).length > 0
          ? mission.backers[mission.backers.length - 1].atMs
          : mission.createdAtMs;
        let momentum;
        try {
          const trades = await fetchTradesSince(mission.token, lastBackerAtMs);
          momentum = outsideMomentum({
            trades,
            fleetAddresses: slots.map((s) => s.address),
            windowStartMs: lastBackerAtMs,
            nowMs: now,
            config,
          });
        } catch (err) {
          // eslint-disable-next-line no-console
          console.log(`  fill: trades lookup failed (${err.message}) — fill deferred to next tick (fail-closed).`);
          continue;
        }
        if (!momentum.ok) {
          // eslint-disable-next-line no-console
          console.log(`  fill: SKIPPED — ${momentum.reason} (outside ${momentum.outsideBuyEth.toFixed(4)} ETH, +${Math.round(momentum.outsideRiseBps)} bps, ${momentum.outsideBuyCount} buys since last backer buy). Waiting for natural graduation.`);
          continue;
        }
        // eslint-disable-next-line no-console
        console.log(`  fill: outside momentum OK — ${momentum.outsideBuyEth.toFixed(4)} ETH, +${Math.round(momentum.outsideRiseBps)} bps, ${momentum.outsideBuyCount} buys since last backer buy.`);
        const filledWei = BigInt(mission.filledEthWei ?? '0');
        const maxFillWei = eth(config.maxFillEth ?? '0.2');
        if (filledWei >= maxFillWei) {
          // eslint-disable-next-line no-console
          console.log('  fill: budget exhausted without graduation — needs a user decision, stopping fill for this mission.');
          continue;
        }
        const fillIdx = selectFillWallet({ mission, dailyUsage: state.dailyUsage, config, fundedIndices });
        if (fillIdx === null) {
          // eslint-disable-next-line no-console
          console.log('  fill: no wallet qualifies (fuel caps) — retry next tick.');
          continue;
        }
        const perTick = eth(config.maxFillEthPerTick ?? '0.1');
        const amount = filledWei + perTick > maxFillWei ? maxFillWei - filledWei : perTick;
        const quote = await withRetry(() => quoteBuy(provider, mission.token, amount));
        const request = buildBuyRequest({ token: mission.token, minTokensOut: computeMinOut(quote.tokensOut, config.slippageBps ?? 100), valueWei: amount });
        if (!args.live || config.enabled !== true) {
          // eslint-disable-next-line no-console
          console.log(`  [dry-run] fill: wallet #${fillIdx} would buy ${ethers.formatEther(amount)} ETH (progress ${progressBps} bps).`);
          continue;
        }
        const fillWallet = slotByIndex.get(fillIdx);
        const fillBalBefore = await withRetry(() => erc20(mission.token, provider).balanceOf(fillWallet.address));
        await sleep(BROADCAST_PACE_MS);
        let tx;
        let fillVerifiedByBalance = false;
        try {
          tx = await broadcast(request, { confirm: true, signer: signerFor(fillIdx), gasLimit: LIFTOFF_GAS_LIMIT });
        } catch (err) {
          if (!isRateLimitError(err)) throw err;
          // 429 on send: outcome unknown — never resend blindly. Verify
          // by token-balance delta before deciding anything.
          // eslint-disable-next-line no-console
          console.log('  fill: buy broadcast rate-limited — verifying on-chain by balance (no resend).');
          if (!(await verifyBuyLanded({ token: mission.token, walletAddress: fillWallet.address, before: fillBalBefore, expectedTokensOut: quote.tokensOut }))) {
            throw new Error('Fill buy broadcast rate-limited and balance shows no buy landed — deferred to next tick (no resend, no double-fill).');
          }
          fillVerifiedByBalance = true;
        }
        let fillTxHash = null;
        if (fillVerifiedByBalance) {
          // eslint-disable-next-line no-console
          console.log('  fill: buy verified on-chain by balance (broadcast 429, hash unknown).');
        } else {
          let receipt;
          try {
            receipt = await waitForReceipt(pool, tx);
          } catch (err) {
            if (!(await verifyBuyLanded({ token: mission.token, walletAddress: fillWallet.address, before: fillBalBefore, expectedTokensOut: quote.tokensOut }))) throw err;
            fillVerifiedByBalance = true;
            // eslint-disable-next-line no-console
            console.log('  fill: buy verified on-chain by balance (receipt wait failed, hash known).');
          }
          if (!fillVerifiedByBalance) {
            if (receipt.status !== 1) throw new Error(`Fill buy reverted: ${tx.hash}`);
          }
          fillTxHash = tx.hash;
        }
        mission.filledEthWei = (filledWei + amount).toString();
        if (fillTxHash) mission.fillTx.push(fillTxHash);
        if (fillVerifiedByBalance) {
          mission.fillNotes = [...(mission.fillNotes ?? []), { atMs: Date.now(), amountEth: ethers.formatEther(amount), note: 'fill-broadcast-429-verified-by-balance' }];
        }
        state.dailyUsage.fuelWei[fillIdx] = (BigInt(state.dailyUsage.fuelWei[fillIdx] ?? '0') + amount).toString();
        saveStateNow();
        const after = await withRetry(() => getCurve(provider, mission.token));
        if (after.graduated) {
          mission.filledAtMs = Date.now();
          mission.status = 'filled';
          // eslint-disable-next-line no-console
          console.log(`  fill: wallet #${fillIdx} bought ${ethers.formatEther(amount)} ETH (tx ${fillTxHash ?? 'verified-by-balance, hash unknown'}) — LIFTOFF!`);
        } else {
          // eslint-disable-next-line no-console
          console.log(`  fill: wallet #${fillIdx} bought ${ethers.formatEther(amount)} ETH (tx ${fillTxHash ?? 'verified-by-balance, hash unknown'}), not graduated yet.`);
        }
        await sleep(200);
      }
      if (action.type === 'sell') {
        const pos = positions.positions.find((p) => p.missionId === mission.id && p.walletIndex === action.walletIndex && !p.soldAtMs);
        if (!pos) {
          mission.positionsSold[action.walletIndex] = { tx: null, atMs: now, note: 'no position' };
          continue;
        }
        const wallet = slotByIndex.get(action.walletIndex);
        const bal = await withRetry(() => erc20(mission.token, provider).balanceOf(wallet.address));
        if (bal === 0n) {
          mission.positionsSold[action.walletIndex] = { tx: null, atMs: now, note: 'zero balance' };
          pos.soldAtMs = now;
          // eslint-disable-next-line no-console
          console.log(`  sell: wallet #${action.walletIndex} holds 0 ${mission.symbol} — nothing to sell.`);
          continue;
        }
        // Quote from the pair's reserves: router.getAmountsOut reverts on
        // TzeroSwap (factory.getPair is 1-arg; see chain.mjs).
        const { amountOut } = await withRetry(() => quoteSellFromReserves(provider, mission.token, bal));
        const minOut = (amountOut * BigInt(10000 - (config.slippageBps ?? 100))) / 10000n;
        const deadline = Math.floor(Date.now() / 1000) + 1200;
        if (!args.live || config.enabled !== true) {
          // eslint-disable-next-line no-console
          console.log(`  [dry-run] sell: wallet #${action.walletIndex} would swap ${ethers.formatEther(bal)} ${mission.symbol} for >= ${ethers.formatEther(minOut)} ETH.`);
          continue;
        }
        const signer = signerFor(action.walletIndex);
        const allowance = await withRetry(() => erc20(mission.token, provider).allowance(wallet.address, CONTRACTS.tzeroSwapRouter));
        if (allowance < bal) {
          let approveTx;
          let approveVerified = false;
          try {
            approveTx = await broadcast(buildApproveRequest({ token: mission.token, spender: CONTRACTS.tzeroSwapRouter, amountWei: bal }), { confirm: true, signer });
          } catch (err) {
            if (!isRateLimitError(err)) throw err;
            // eslint-disable-next-line no-console
            console.log('  sell: approve broadcast rate-limited — verifying allowance (no resend).');
            if (!(await verifyApproveLanded({ token: mission.token, owner: wallet.address, spender: CONTRACTS.tzeroSwapRouter, needed: bal }))) {
              throw new Error('Approve broadcast rate-limited and allowance unchanged — sell deferred to next tick (no resend).');
            }
            approveVerified = true;
          }
          if (!approveVerified) {
            let approveReceipt;
            try {
              approveReceipt = await waitForReceipt(pool, approveTx);
            } catch (err) {
              if (!(await verifyApproveLanded({ token: mission.token, owner: wallet.address, spender: CONTRACTS.tzeroSwapRouter, needed: bal }))) throw err;
              approveVerified = true;
            }
            if (!approveVerified && approveReceipt.status !== 1) throw new Error(`Approve reverted: ${approveTx.hash}`);
          }
        }
        await sleep(BROADCAST_PACE_MS);
        let sellTx;
        let sellVerifiedByBalance = false;
        try {
          sellTx = await broadcast(
            buildRouterSellRequest({ token: mission.token, amountIn: bal, minOut, to: wallet.address, deadline }),
            { confirm: true, signer },
          );
        } catch (err) {
          if (!isRateLimitError(err)) throw err;
          // 429 on send: outcome unknown — never resend blindly. A sell
          // that landed leaves the wallet with 0 tokens.
          // eslint-disable-next-line no-console
          console.log('  sell: broadcast rate-limited — verifying on-chain by balance (no resend).');
          if (!(await verifySellLanded({ token: mission.token, walletAddress: wallet.address }))) {
            throw new Error('Sell broadcast rate-limited and token balance unchanged — deferred to next tick (no resend, no double-sell).');
          }
          sellVerifiedByBalance = true;
        }
        let sellTxHash = null;
        if (sellVerifiedByBalance) {
          mission.positionsSold[action.walletIndex] = { tx: null, atMs: Date.now(), note: 'sell-broadcast-429-verified-by-balance' };
          pos.soldAtMs = Date.now();
          pos.sellTx = null;
          saveStateNow();
          // eslint-disable-next-line no-console
          console.log(`  sell: wallet #${action.walletIndex} sold ${ethers.formatEther(bal)} ${mission.symbol} (verified by balance, hash unknown).`);
          await sleep(200);
          continue;
        }
        let sellReceipt;
        try {
          sellReceipt = await waitForReceipt(pool, sellTx);
        } catch (err) {
          if (!(await verifySellLanded({ token: mission.token, walletAddress: wallet.address }))) throw err;
          sellVerifiedByBalance = true;
          // eslint-disable-next-line no-console
          console.log('  sell: verified on-chain by balance (receipt wait failed, hash known).');
        }
        if (!sellVerifiedByBalance && sellReceipt.status !== 1) throw new Error(`Sell reverted: ${sellTx.hash}`);
        sellTxHash = sellTx.hash;
        mission.positionsSold[action.walletIndex] = { tx: sellTxHash, atMs: Date.now(), ...(sellVerifiedByBalance ? { note: 'sell-receipt-wait-failed-verified-by-balance' } : {}) };
        pos.soldAtMs = Date.now();
        pos.sellTx = sellTxHash;
        saveStateNow();
        // eslint-disable-next-line no-console
        console.log(`  sell: wallet #${action.walletIndex} sold ${ethers.formatEther(bal)} ${mission.symbol} (tx ${sellTxHash}).`);
        await sleep(200);
      }
    }
    if (mission.status === 'filled' && Object.keys(mission.positionsSold ?? {}).length >= (mission.backers ?? []).length && (mission.backers ?? []).length > 0) {
      mission.status = 'done';
      mission.doneAtMs = Date.now();
      // eslint-disable-next-line no-console
      console.log(`[${mission.id}] done — all positions sold. Est. points: ${JSON.stringify(estimatePoints(mission, config.backerEth ?? '0.01'))}.`);
    }
  };
  for (const mission of active) {
    try {
      await tickMission(mission);
    } catch (err) {
      // One mission's failure (e.g. a sell quote reverting) must not block
      // the other missions' due steps. The next tick retries it.
      // eslint-disable-next-line no-console
      console.log(`[${mission.id}] ${mission.symbol} tick failed: ${err.message} — continuing with other missions.`);
    }
  }
  if (args.live && config.enabled === true) {
    saveJson(statePath, state);
    saveJson(positionsPath, positions);
  } else {
    // eslint-disable-next-line no-console
    console.log('DRY-RUN — no state written, nothing broadcast. Re-run with --live and enabled:true to execute due steps.');
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(`GB runner failed: ${err.message}`);
  process.exit(1);
});
