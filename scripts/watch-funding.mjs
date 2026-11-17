// Funding watcher: check all 20 automation wallets for NEW Sepolia ETH,
// and bridge it to Base Sepolia automatically.
// Usage:
//   node scripts/watch-funding.mjs            -> dry-run (prints the plan, writes state baseline)
//   node scripts/watch-funding.mjs --live     -> broadcasts bridge deposits
// Rules (config/funding.json): bridge when a wallet's pending new funds
// reach minNewFundsEth (default 0.05 ETH); always keep gasReserveEth
// (default 0.001 ETH) on Sepolia per wallet. If enabled:false, --live
// refuses to broadcast. One bridge per wallet per run at most. Every
// bridge is reported with its tx hash; the state file
// (state/funding-state.json) records per-wallet pending amounts, bridged
// totals and tx hashes, so a re-run never bridges the same funds twice.
// Funding arrives in wallet order (#1 -> #20) but the watcher handles any
// order. Private keys are never printed.
import { ethers } from 'ethers';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDirectDepositRequest } from './bridge-to-base.mjs';
import { SEPOLIA_CHAIN_ID, SEPOLIA_RPC_URLS } from '../src/tzero/config.mjs';
import { loadEnv } from '../src/tzero/env.mjs';
import { BROADCAST_PACE_MS, RpcEndpointPool, waitForReceipt } from '../src/tzero/rpc.mjs';
import { accumulatePending, bridgeAmountFor, parseEth } from '../src/tzero/funding.mjs';
import { listWalletSlots, slotKeys } from '../src/tzero/wallets.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const configPath = join(root, 'config', 'funding.json');
const statePath = join(root, 'state', 'funding-state.json');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, 'utf8'));
}

export async function runWatchFunding({ live = false } = {}) {
  const config = loadJson(configPath, {});
  const minNewFundsWei = parseEth(config.minNewFundsEth ?? '0.05', 'minNewFundsEth');
  const reserveWei = parseEth(config.gasReserveEth ?? '0.001', 'gasReserveEth');
  const enabled = config.enabled !== false;
  const env = loadEnv(root);
  const slots = listWalletSlots(env);
  const state = loadJson(statePath, { version: 1, wallets: {} });
  if (!state.wallets) state.wallets = {};

  // Save state IMMEDIATELY after a bridge lands (live only) — a crash
  // later in the run must never lose a recorded bridge. The end-of-run
  // save stays as well. (Same pattern as gb-runner's saveStateNow.)
  const saveStateNow = () => {
    if (!live) return;
    mkdirSync(join(root, 'state'), { recursive: true });
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
  };

  // Resilient RPC (2026-11-17, user: "lo atur aja bagaimana harusnya" —
  // migrate watch-funding to the RpcEndpointPool, same as gb-runner and
  // the sniper): the old code built two raw JsonRpcProviders with no
  // per-request timeout (ethers default 300 s), so one stalled Sepolia
  // read hung the whole run until the 900 s cron timeout. Two pool
  // instances now: L1 Sepolia (balance reads + bridge broadcasts) and
  // Base Sepolia (balance reads, display only). Both: 15 s per-request
  // timeout, retry/backoff with endpoint rotation, 120 s run budget
  // (pool default) so the run fails fast instead of hanging. The L1
  // endpoints come from SEPOLIA_RPC_URLS (publicnode first; rpc.sepolia.org
  // and drpc are dead — the pool fails over past them after the chain-id
  // check). All reads go through pool.call, which re-reads pool.provider
  // at call time, so rotations are respected. No URL (and no key) is
  // ever logged.
  const l1Pool = new RpcEndpointPool({
    endpoints: SEPOLIA_RPC_URLS,
    chainId: SEPOLIA_CHAIN_ID,
    onRotate: (p, i) => {
      // eslint-disable-next-line no-console
      console.log(`L1 Sepolia RPC rotated to fallback endpoint ${i + 1}/${l1Pool.endpointCount} (previous endpoint rate-limited or stalled).`);
    },
  });
  const l2Pool = new RpcEndpointPool({
    onRotate: (p, i) => {
      // eslint-disable-next-line no-console
      console.log(`Base Sepolia RPC rotated to fallback endpoint ${i + 1}/${l2Pool.endpointCount} (previous endpoint rate-limited or stalled).`);
    },
  });
  await l1Pool.checkChain();
  await l2Pool.checkChain();
  const results = [];

  for (const slot of slots) {
    const entry = state.wallets[slot.address] ?? { pendingWei: '0', totalBridgedWei: '0' };
    const sepoliaBal = await l1Pool.call(() => l1Pool.provider.getBalance(slot.address));
    const baseBal = await l2Pool.call(() => l2Pool.provider.getBalance(slot.address));
    const acc = accumulatePending({
      lastSeenBalanceWei: entry.lastSeenBalanceWei ?? null,
      pendingWei: entry.pendingWei ?? '0',
      currentBalanceWei: sepoliaBal,
    });
    let pendingWei = acc.pendingWei;
    let lastSeenBalanceWei = acc.lastSeenBalanceWei;
    const amount = bridgeAmountFor({
      balanceWei: sepoliaBal,
      pendingWei,
      reserveWei,
      minNewFundsWei,
    });
    let txHash = null;
    let skipped = null;
    if (amount > 0n) {
      if (!live || !enabled) {
        skipped = !enabled ? 'auto-bridge disabled in config/funding.json' : 'dry-run';
      } else {
        const { privateKeyKey } = slotKeys(slot.index);
        // Signer from the pool's CURRENT provider (after any rotation
        // during the reads above) — same pattern as gb-runner's signerFor.
        // A signer bound to a stale endpoint would sign for the wrong
        // chain or send into a dead edge.
        const signer = new ethers.Wallet(env[privateKeyKey], l1Pool.provider);
        const request = buildDirectDepositRequest({ to: slot.address, amountWei: amount });
        // Pace the send out of the burst of reads above (skill: space
        // broadcasts >= 1 s when several wallets share one RPC).
        await sleep(BROADCAST_PACE_MS);
        const tx = await signer.sendTransaction({ to: request.to, value: request.value, data: request.data });
        // Receipt wait survives endpoint rotation (pool) and is bounded
        // (120 s) — a 429 during the wait no longer hangs the run or
        // orphans the bridge. On timeout the error carries the tx hash;
        // the run fails fast and the next run re-derives pending from
        // on-chain balances (accumulatePending only grows on positive
        // deltas), so a landed bridge is never re-sent.
        const receipt = await waitForReceipt(l1Pool, tx);
        if (receipt.status !== 1) throw new Error(`Bridge from wallet #${slot.index} reverted: ${tx.hash}`);
        txHash = tx.hash;
        pendingWei -= amount;
        const postBal = await l1Pool.call(() => l1Pool.provider.getBalance(slot.address));
        lastSeenBalanceWei = postBal;
        entry.totalBridgedWei = (BigInt(entry.totalBridgedWei ?? '0') + amount).toString();
        entry.lastBridgeTx = txHash;
        entry.lastBridgeAt = new Date().toISOString();
      }
    }
    state.wallets[slot.address] = {
      ...entry,
      index: slot.index,
      pendingWei: pendingWei.toString(),
      lastSeenBalanceWei: lastSeenBalanceWei.toString(),
    };
    // Save immediately after a bridge lands (live only) so a later crash
    // never loses the recorded bridge (skill: save state first).
    if (txHash) saveStateNow();
    results.push({
      index: slot.index,
      address: slot.address,
      sepoliaEth: ethers.formatEther(sepoliaBal),
      baseEth: ethers.formatEther(baseBal),
      pendingEth: ethers.formatEther(pendingWei),
      bridgedEth: amount > 0n ? ethers.formatEther(amount) : '0',
      txHash,
      skipped,
    });
    await sleep(200); // stay under the public RPCs' rate limits
  }

  mkdirSync(join(root, 'state'), { recursive: true });
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
  return { dryRun: !live, enabled, results };
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  let result;
  try {
    result = await runWatchFunding({ live: process.argv.includes('--live') });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`Funding watch failed: ${err.message}`);
    process.exit(1);
  }
  for (const r of result.results) {
    // eslint-disable-next-line no-console
    console.log(
      `#${String(r.index).padStart(2, '0')} ${r.address}  Sepolia ${r.sepoliaEth}  Base ${r.baseEth}  pending ${r.pendingEth}` +
        (r.txHash
          ? `  BRIDGED ${r.bridgedEth} ETH (tx ${r.txHash})`
          : r.bridgedEth !== '0'
            ? `  would bridge ${r.bridgedEth} ETH (${r.skipped})`
            : ''),
    );
  }
  const bridged = result.results.filter((r) => r.txHash);
  const pending = result.results.filter((r) => r.bridgedEth !== '0' && !r.txHash);
  // eslint-disable-next-line no-console
  console.log(
    result.dryRun
      ? `DRY-RUN — ${pending.length} wallet(s) with bridgeable funds, ${bridged.length} bridged. Nothing broadcast.`
      : `Live run — ${bridged.length} bridge(s) sent, ${pending.length} wallet(s) still pending.`,
  );
}
