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
import { getSepoliaProvider, buildDirectDepositRequest } from './bridge-to-base.mjs';
import { RPC_URL } from '../src/tzero/config.mjs';
import { loadEnv } from '../src/tzero/env.mjs';
import { accumulatePending, bridgeAmountFor, parseEth } from '../src/tzero/funding.mjs';
import { listWalletSlots, slotKeys } from '../src/tzero/wallets.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const configPath = join(root, 'config', 'funding.json');
const statePath = join(root, 'state', 'funding-state.json');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Retry a provider call on public-RPC rate limits (backoff + jitter). */
async function withRetry(fn, attempts = 5) {
  let delay = 500;
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      const msg = err?.error?.message ?? err?.message ?? '';
      const rateLimited =
        err?.error?.code === -32007 ||
        err?.error?.code === 429 ||
        /request limit|rate limit|429|too many requests|compute units/i.test(msg);
      if (!rateLimited || i === attempts - 1) throw err;
      await sleep(delay + Math.random() * 200);
      delay *= 2;
    }
  }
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

  const sepolia = await getSepoliaProvider();
  const base = new ethers.JsonRpcProvider(RPC_URL, 84532, { staticNetwork: true });
  const results = [];

  for (const slot of slots) {
    const entry = state.wallets[slot.address] ?? { pendingWei: '0', totalBridgedWei: '0' };
    const sepoliaBal = await withRetry(() => sepolia.getBalance(slot.address));
    const baseBal = await withRetry(() => base.getBalance(slot.address));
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
        const signer = new ethers.Wallet(env[privateKeyKey], sepolia);
        const request = buildDirectDepositRequest({ to: slot.address, amountWei: amount });
        const tx = await signer.sendTransaction({ to: request.to, value: request.value, data: request.data });
        const receipt = await tx.wait(1);
        if (receipt.status !== 1) throw new Error(`Bridge from wallet #${slot.index} reverted: ${tx.hash}`);
        txHash = tx.hash;
        pendingWei -= amount;
        const postBal = await withRetry(() => sepolia.getBalance(slot.address));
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
