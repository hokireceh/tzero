// One-off DCA buy for a specific token (manual picks, e.g. user-spotted tokens).
// Usage:
//   node scripts/dca-buy.mjs --token 0x... --amount 0.01 --wallet 1 [--label HYPE-1] [--live]
// DRY-RUN BY DEFAULT (quotes only, no transaction). --live broadcasts one buy
// on the bonding curve via the shared builders (buildBuyRequest + broadcast).
// Only buys while the token is still on the curve (progressBps < 10000);
// graduated tokens must be bought on the AMM instead (not implemented here).
// State: state/dca.json records each tranche (token, wallet, amount, tx, receipt).
import { ethers } from 'ethers';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../src/tzero/env.mjs';
import { slotKeys } from '../src/tzero/wallets.mjs';
import { getProvider, getProgressBps, quoteBuy, erc20 } from '../src/tzero/chain.mjs';
import { buildBuyRequest, broadcast, LIFTOFF_GAS_LIMIT } from '../src/tzero/writes.mjs';
import { computeMinOut } from '../src/tzero/autofuel.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const statePath = join(root, 'state', 'dca.json');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) args[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return args;
}

function loadState() {
  if (!existsSync(statePath)) return { version: 1, tranches: [] };
  return JSON.parse(readFileSync(statePath, 'utf8'));
}

function saveState(s) {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify(s, null, 2) + '\n');
}

const args = parseArgs(process.argv.slice(2));
const token = args.token;
const amountEth = args.amount ?? '0.01';
const walletIndex = Number(args.wallet ?? 1);
const label = args.label ?? null;
const live = args.live === true || args.live === 'true';
if (!token || !/^0x[0-9a-fA-F]{40}$/.test(token)) throw new Error('needs --token 0x... (40 hex chars)');
if (!(Number(amountEth) > 0)) throw new Error('needs --amount ETH > 0');

const env = loadEnv(root);
const provider = getProvider();
const { privateKeyKey } = slotKeys(walletIndex);
if (!env[privateKeyKey]) throw new Error(`No private key for wallet #${walletIndex} in .env`);
const signer = new ethers.Wallet(env[privateKeyKey], provider);
const amountWei = ethers.parseEther(amountEth);

const bal = await provider.getBalance(signer.address);
const reserveWei = ethers.parseEther('0.002');
if (bal < amountWei + reserveWei) {
  throw new Error(`Wallet #${walletIndex} holds ${ethers.formatEther(bal)} ETH, needs ${amountEth} + 0.002 reserve.`);
}

const bps = await getProgressBps(provider, token);
console.log(`Token ${token} progress: ${bps} bps (${Number(bps) / 100}%).`);
if (bps >= 10000n) throw new Error('Token already graduated — curve buys are closed. Use the AMM/router path instead.');

const quote = await quoteBuy(provider, token, amountWei);
const minOut = computeMinOut(quote.tokensOut, 100);
console.log(`Quote: ${amountEth} ETH -> ${ethers.formatEther(quote.tokensOut)} tokens (min out ${ethers.formatEther(minOut)} @ 100bps slippage, fee ${ethers.formatEther(quote.fee)} ETH).`);
console.log(`Wallet #${walletIndex} ${signer.address} balance ${ethers.formatEther(bal)} ETH.`);

if (!live) {
  console.log('DRY-RUN — no transaction sent. Re-run with --live to buy.');
  process.exit(0);
}

const request = buildBuyRequest({ token, minTokensOut: minOut, valueWei: amountWei });
const tx = await broadcast(request, { confirm: true, signer, gasLimit: LIFTOFF_GAS_LIMIT });
console.log(`Buy broadcast: ${tx.hash}`);
const receipt = await tx.wait();
console.log(`Receipt: status=${receipt.status} block=${receipt.blockNumber} gasUsed=${receipt.gasUsed}`);
if (receipt.status !== 1) throw new Error(`Buy tx ${tx.hash} FAILED (status ${receipt.status}).`);

const tokenBal = await erc20(token, provider).balanceOf(signer.address);
const bpsAfter = await getProgressBps(provider, token);
console.log(`Wallet #${walletIndex} HYPE balance: ${ethers.formatEther(tokenBal)} tokens. Progress now ${bpsAfter} bps.`);

const state = loadState();
state.tranches.push({
  token, label, walletIndex, address: signer.address,
  amountEth, tokensOut: ethers.formatEther(tokenBal),
  buyTx: tx.hash, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed.toString(),
  boughtAtMs: Date.now(), progressBpsAtBuy: bps.toString(),
});
saveState(state);
console.log(`Recorded in state/dca.json (${state.tranches.length} tranche(s) total).`);
