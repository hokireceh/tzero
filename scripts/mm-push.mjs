// One-off push buy from the MM wallet (manual, user-approved per transaction).
// Usage:
//   node scripts/mm-push.mjs --token 0x... --amount 0.2 [--live]
// DRY-RUN BY DEFAULT (quotes only, no transaction). --live broadcasts one buy
// on the bonding curve via the shared builders (buildBuyRequest + broadcast).
// Only buys while the token is still on the curve (progressBps < 10000).
// State: state/mm-push.json records each push (token, wallet, amount, tx, receipt).
import { ethers } from 'ethers';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../src/tzero/env.mjs';
import { getProvider, getProgressBps, quoteBuy } from '../src/tzero/chain.mjs';
import { buildBuyRequest, broadcast, LIFTOFF_GAS_LIMIT } from '../src/tzero/writes.mjs';
import { computeMinOut } from '../src/tzero/autofuel.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const statePath = join(root, 'state', 'mm-push.json');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) args[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return args;
}

function loadState() {
  if (!existsSync(statePath)) return { version: 1, pushes: [] };
  return JSON.parse(readFileSync(statePath, 'utf8'));
}

function saveState(s) {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify(s, null, 2) + '\n');
}

const args = parseArgs(process.argv.slice(2));
const token = args.token;
const amountEth = args.amount ?? '0.1';
const live = args.live === true || args.live === 'true';
if (!token || !/^0x[0-9a-fA-F]{40}$/.test(token)) throw new Error('needs --token 0x... (40 hex chars)');
if (!(Number(amountEth) > 0)) throw new Error('needs --amount ETH > 0');

const env = loadEnv(root);
const provider = getProvider();
const key = env.MM_WALLET_PRIVATE_KEY;
if (!key) throw new Error('MM_WALLET_PRIVATE_KEY missing from .env');
const signer = new ethers.Wallet(key, provider);
if (env.MM_WALLET_ADDRESS && ethers.getAddress(env.MM_WALLET_ADDRESS) !== signer.address) {
  throw new Error('MM_WALLET_ADDRESS does not match MM_WALLET_PRIVATE_KEY');
}
const amountWei = ethers.parseEther(amountEth);

const bal = await provider.getBalance(signer.address);
const reserveWei = ethers.parseEther('0.002');
if (bal < amountWei + reserveWei) {
  throw new Error(`MM wallet holds ${ethers.formatEther(bal)} ETH, needs ${amountEth} + 0.002 reserve.`);
}

const bpsBefore = await getProgressBps(provider, token);
console.log(`Token ${token} progress: ${bpsBefore} bps (${Number(bpsBefore) / 100}%).`);
if (bpsBefore >= 10000n) throw new Error('Token already graduated — curve buys are closed.');

const quote = await quoteBuy(provider, token, amountWei);
const minOut = computeMinOut(quote.tokensOut, 100);
console.log(`Quote: ${amountEth} ETH -> ${ethers.formatEther(quote.tokensOut)} tokens (min out ${ethers.formatEther(minOut)} @ 100bps slippage, fee ${ethers.formatEther(quote.fee)} ETH, refund ${ethers.formatEther(quote.refund)} ETH).`);
console.log(`MM wallet ${signer.address} balance ${ethers.formatEther(bal)} ETH.`);

if (!live) {
  console.log('DRY-RUN — no transaction sent. Re-run with --live to buy.');
  process.exit(0);
}

const request = buildBuyRequest({ token, minTokensOut: minOut, valueWei: amountWei });
const tx = await broadcast(request, { confirm: true, signer, gasLimit: LIFTOFF_GAS_LIMIT });
console.log(`Push broadcast: ${tx.hash}`);
const receipt = await tx.wait();
console.log(`Receipt: block ${receipt.blockNumber}, status ${receipt.status}, gas used ${receipt.gasUsed}.`);
const bpsAfter = await getProgressBps(provider, token);
console.log(`Progress after: ${bpsAfter} bps (${Number(bpsAfter) / 100}%). Graduated: ${bpsAfter >= 10000n}.`);

const state = loadState();
state.pushes.push({
  token,
  wallet: signer.address,
  amountEth,
  effectiveEth: ethers.formatEther(amountWei - quote.refund),
  refundEth: ethers.formatEther(quote.refund),
  tokensOut: quote.tokensOut.toString(),
  tx: tx.hash,
  blockNumber: receipt.blockNumber,
  status: Number(receipt.status),
  progressBeforeBps: Number(bpsBefore),
  progressAfterBps: Number(bpsAfter),
  atMs: Date.now(),
  note: 'User-approved MM push (option a, 2026-11-15 ~17:03 WIB) to unblock GB deadlock.',
});
saveState(state);
console.log('Recorded in state/mm-push.json.');
