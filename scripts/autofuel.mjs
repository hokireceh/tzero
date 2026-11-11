// Autofuel runner — DRY-RUN BY DEFAULT. Nothing is broadcast unless ALL
// of these hold: config/automation.json has enabled=true AND every
// financial parameter is set AND the runner is called with --live.
//   node scripts/autofuel.mjs            -> dry-run (prints the plan only)
//   node scripts/autofuel.mjs --live     -> broadcasts (needs funded wallet)
// Idempotent: one buy per mission ever (state/autofuel-state.json), daily
// spend cap per UTC day, on-chain progress re-check before every buy.
// Exit 0 on a completed run; non-zero if a live broadcast failed.
import { ethers } from 'ethers';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeMinOut,
  dailyStateFor,
  ethToWei,
  remainingWeiToday,
  selectCandidates,
  validateConfig,
} from '../src/tzero/autofuel.mjs';
import { getCurve, getProgressBps, getProvider, quoteBuy } from '../src/tzero/chain.mjs';
import { RPC_URL } from '../src/tzero/config.mjs';
import { loadEnv } from '../src/tzero/env.mjs';
import { getHome } from '../src/tzero/api.mjs';
import { buildBuyRequest, broadcast } from '../src/tzero/writes.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_PATH = join(ROOT, 'config', 'automation.json');
const STATE_PATH = join(ROOT, 'state', 'autofuel-state.json');

function loadJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, 'utf8'));
}

function saveState(state) {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`);
}

export async function runAutofuel({ live = false, configPath = CONFIG_PATH, statePath = STATE_PATH } = {}) {
  const config = loadJson(configPath, null);
  const errors = validateConfig(config);
  if (live && errors.length > 0) {
    throw new Error(`Autofuel refused (live):\n- ${errors.join('\n- ')}`);
  }
  const dryRun = !live;
  if (dryRun && errors.length > 0) {
    // Dry-run still shows the plan shape, but says plainly what is missing.
    // eslint-disable-next-line no-console
    console.log(`Dry-run note — config incomplete, nothing would be bought:\n- ${errors.join('\n- ')}`);
  }

  const env = loadEnv(ROOT);
  const provider = getProvider(RPC_URL);
  let signer = null;
  let walletAddress = env.TZERO_WALLET_ADDRESS ?? null;
  if (live) {
    if (!env.TZERO_WALLET_PRIVATE_KEY) throw new Error('Missing TZERO_WALLET_PRIVATE_KEY in .env');
    signer = new ethers.Wallet(env.TZERO_WALLET_PRIVATE_KEY, provider);
    walletAddress = signer.address;
  }

  const state = dailyStateFor(loadJson(statePath, null));
  const buyWei = ethToWei(config?.buyEthPerMission ?? 0);
  const home = await getHome();
  const boughtTokens = new Set(state.buys.map((b) => b.token.toLowerCase()));
  const candidates = dryRun || errors.length > 0
    ? []
    : selectCandidates(home, config, boughtTokens).slice(0, config.maxBuysPerDay);

  const plan = [];
  const failures = [];
  let remaining = remainingWeiToday(state, config?.maxSpendEthPerDayUtc ?? 0);

  for (const candidate of candidates) {
    try {
      if (remaining < buyWei) {
        plan.push({ ...candidate, action: 'skip', reason: 'daily cap reached' });
        continue;
      }
      // On-chain re-check (API progress can lag the chain).
      const [progressBps, curve] = await Promise.all([
        getProgressBps(provider, candidate.token),
        getCurve(provider, candidate.token),
      ]);
      if (curve.graduated || progressBps >= 10000n) {
        plan.push({ ...candidate, action: 'skip', reason: 'already graduated on-chain' });
        continue;
      }
      if (Number(progressBps) < config.minProgressPercent * 100) {
        plan.push({ ...candidate, action: 'skip', reason: `on-chain progress ${Number(progressBps) / 100}% below threshold` });
        continue;
      }
      const quote = await quoteBuy(provider, candidate.token, buyWei);
      const minTokensOut = computeMinOut(quote.tokensOut, config.slippageBps);
      const request = buildBuyRequest({ token: candidate.token, minTokensOut, valueWei: buyWei });
      const entry = {
        ...candidate,
        action: dryRun ? 'would-buy' : 'bought',
        buyEth: config.buyEthPerMission,
        quoteTokensOut: quote.tokensOut.toString(),
        quoteFeeWei: quote.fee.toString(),
        minTokensOut: minTokensOut.toString(),
      };
      if (dryRun) {
        plan.push(entry);
        continue;
      }
      const balance = await provider.getBalance(walletAddress);
      const reserve = ethToWei(config.gasReserveEth);
      if (balance < buyWei + reserve) {
        plan.push({ ...candidate, action: 'skip', reason: `insufficient balance (${ethers.formatEther(balance)} ETH, need ${config.buyEthPerMission} + ${config.gasReserveEth} reserve)` });
        continue;
      }
      const tx = await broadcast(request, { confirm: true, signer, gasLimit: 3_000_000 });
      const receipt = await tx.wait(1);
      if (receipt.status !== 1) throw new Error(`Transaction reverted: ${tx.hash}`);
      entry.txHash = tx.hash;
      plan.push(entry);
      state.buys.push({ token: candidate.token.toLowerCase(), symbol: candidate.symbol, eth: config.buyEthPerMission, txHash: tx.hash, ts: new Date().toISOString() });
      state.spentWei = (BigInt(state.spentWei) + buyWei).toString();
      remaining -= buyWei;
      saveState(state);
    } catch (err) {
      failures.push({ token: candidate.token, symbol: candidate.symbol, error: err.shortMessage ?? err.message });
    }
  }

  if (!dryRun) saveState(state);
  return { dryRun, plan, failures, spentTodayEth: ethers.formatEther(BigInt(state.spentWei)), walletAddress };
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const live = process.argv.includes('--live');
  let result;
  try {
    result = await runAutofuel({ live });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`Autofuel refused: ${err.message}`);
    process.exit(1);
  }
  // eslint-disable-next-line no-console
  console.log(result.dryRun ? 'DRY-RUN — nothing was broadcast.' : 'LIVE RUN complete.');
  for (const entry of result.plan) {
    // eslint-disable-next-line no-console
    console.log(`- ${entry.action} $${entry.symbol} (${entry.token}) ${entry.buyEth ? `${entry.buyEth} ETH` : ''}${entry.txHash ? ` tx ${entry.txHash}` : ''}${entry.reason ? ` — ${entry.reason}` : ''}`);
  }
  for (const failure of result.failures) {
    // eslint-disable-next-line no-console
    console.error(`FAILED $${failure.symbol}: ${failure.error}`);
  }
  // eslint-disable-next-line no-console
  console.log(`Spent today (UTC): ${result.spentTodayEth} ETH. Wallet: ${result.walletAddress ?? 'not set'}`);
  if (result.failures.length > 0) process.exit(1);
}
