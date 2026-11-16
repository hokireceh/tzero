// Collect (sweep) Base Sepolia ETH from the automation wallets back to one
// address the user names — e.g. to gather faucet funds back after testing.
// Usage:
//   node scripts/sweep.mjs --to 0xYourAddress            -> dry-run (prints the plan)
//   node scripts/sweep.mjs --to 0xYourAddress --live     -> broadcasts the transfers
//   node scripts/sweep.mjs --to 0xYourAddress --wallet 1 -> only wallet #1
//   node scripts/sweep.mjs --to 0xYourAddress --keep 1   -> leave 1 ETH in each wallet
// DRY-RUN BY DEFAULT. Live requires --live and --to.
// Each wallet sends (balance - gas reserve - keep); wallets whose balance
// does not cover the reserve + keep are skipped. Without --keep the sweep
// drains a wallet to ~0 — do NOT use that while the GB loop / sniper are
// live. The destination must be a valid address and must not be one of the
// fleet wallets. Private keys are never printed. This moves ETH between
// addresses ON Base Sepolia (instant) — bridging it back to Sepolia L1 is
// a separate step with a ~7-day challenge period and is NOT done here.
import { ethers } from 'ethers';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RPC_URL } from '../src/tzero/config.mjs';
import { loadEnv } from '../src/tzero/env.mjs';
import { buildSweepRequest } from '../src/tzero/sweep.mjs';
import { TOTAL_WALLETS, listWalletSlots, slotKeys } from '../src/tzero/wallets.mjs';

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

function parseArgs(argv) {
  const toIdx = argv.indexOf('--to');
  if (toIdx === -1 || !argv[toIdx + 1]) {
    throw new Error('Missing --to <address> — the destination address is required.');
  }
  const to = argv[toIdx + 1];
  if (!ethers.isAddress(to)) throw new Error(`Invalid --to address: ${to}`);
  const walletIdx = argv.indexOf('--wallet');
  let wallet = null;
  if (walletIdx !== -1) {
    wallet = Number(argv[walletIdx + 1]);
    if (!Number.isInteger(wallet) || wallet < 1 || wallet > TOTAL_WALLETS) {
      throw new Error(`--wallet must be an integer 1..${TOTAL_WALLETS}`);
    }
  }
  const keepIdx = argv.indexOf('--keep');
  let keepWei = 0n;
  if (keepIdx !== -1) {
    if (!argv[keepIdx + 1]) throw new Error('Missing --keep <eth> — the amount to leave in each wallet.');
    try {
      keepWei = ethers.parseEther(argv[keepIdx + 1]);
    } catch {
      throw new Error(`Invalid --keep amount: ${argv[keepIdx + 1]}`);
    }
    if (keepWei < 0n) throw new Error('--keep must be >= 0');
  }
  return { to: ethers.getAddress(to), live: argv.includes('--live'), wallet, keepWei };
}

export async function runSweep({ to, live = false, wallet = null, keepWei = 0n } = {}) {
  if (!ethers.isAddress(to)) throw new Error(`Invalid destination: ${to}`);
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const env = loadEnv(root);
  const slots = listWalletSlots(env);
  if (slots.some((s) => s.address === ethers.getAddress(to))) {
    throw new Error('Destination must not be one of the automation wallets');
  }
  const selected = wallet === null ? slots : slots.filter((s) => s.index === wallet);
  if (selected.length === 0) throw new Error(`Wallet #${wallet} not found in .env`);
  // Static network: the URL is the known Base Sepolia RPC, so ethers must
  // not re-detect the chain on every call (public RPCs rate-limit that).
  const provider = new ethers.JsonRpcProvider(RPC_URL, 84532, { staticNetwork: true });
  const chainId = await withRetry(() => provider.send('eth_chainId', []));
  if (chainId !== '0x14a34') {
    throw new Error(`Wrong chain: Base Sepolia RPC returned chainId ${chainId}, expected 0x14a34`);
  }
  const feeData = await withRetry(() => provider.getFeeData());
  const gasPrice = feeData.gasPrice ?? 0n;
  const plans = [];
  for (const slot of selected) {
    const { privateKeyKey } = slotKeys(slot.index);
    const signer = new ethers.Wallet(env[privateKeyKey], provider);
    const balance = await withRetry(() => provider.getBalance(slot.address));
    const request = buildSweepRequest({ from: slot.address, to, balanceWei: balance, gasPriceWei: gasPrice, keepWei });
    plans.push({ index: slot.index, address: slot.address, balanceEth: ethers.formatEther(balance), request });
    await sleep(200); // stay under the public RPC's 25 req/s limit
  }
  if (!live) return { dryRun: true, to, plans };
  const results = [];
  for (const plan of plans) {
    if (!plan.request) {
      results.push({ ...plan, skipped: 'balance does not cover the gas reserve' });
      continue;
    }
    const { privateKeyKey } = slotKeys(plan.index);
    const signer = new ethers.Wallet(env[privateKeyKey], provider);
    const tx = await signer.sendTransaction({ to: plan.request.to, value: plan.request.value, gasLimit: plan.request.gasLimit });
    const receipt = await tx.wait(1);
    if (receipt.status !== 1) throw new Error(`Sweep from wallet #${plan.index} reverted: ${tx.hash}`);
    results.push({ ...plan, txHash: tx.hash });
  }
  return { dryRun: false, to, plans: results };
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  let result;
  try {
    result = await runSweep(parseArgs(process.argv.slice(2)));
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`Sweep refused: ${err.message}`);
    process.exit(1);
  }
  const total = result.plans.reduce((sum, p) => sum + (p.request ? p.request.value : 0n), 0n);
  for (const p of result.plans) {
    // eslint-disable-next-line no-console
    console.log(
      `#${String(p.index).padStart(2, '0')} ${p.address}  balance ${p.balanceEth} ETH  -> ` +
        (p.request
          ? `${ethers.formatEther(p.request.value)} ETH to ${result.to}` +
            (p.request.keepWei > 0n ? ` (keep ${ethers.formatEther(p.request.keepWei)} ETH)` : '') +
            (p.txHash ? `  (tx ${p.txHash})` : '')
          : 'skipped (too small to cover gas + keep)'),
    );
  }
  // eslint-disable-next-line no-console
  console.log(
    result.dryRun
      ? `DRY-RUN — total collectable: ${ethers.formatEther(total)} ETH. Nothing broadcast. Re-run with --live to send.`
      : `Swept total: ${ethers.formatEther(total)} ETH to ${result.to}.`,
  );
}
