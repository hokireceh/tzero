// One-off sell of the MM wallet's full balance of a token on TzeroSwap.
// Usage:
//   node scripts/mm-sell.mjs --token 0x... [--live]
// DRY-RUN BY DEFAULT (quotes only, no transaction). --live approves the
// router (if needed) and swaps the full balance for native via the shared
// builders. Mirrors the GB runner's sell path (quoteSellFromReserves,
// 100bps slippage, 20-min deadline).
// State: state/mm-sell.json records each sell.
import { ethers } from 'ethers';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../src/tzero/env.mjs';
import { getProvider, quoteSellFromReserves, erc20 } from '../src/tzero/chain.mjs';
import { CONTRACTS } from '../src/tzero/config.mjs';
import {
  buildApproveRequest,
  buildRouterSellRequest,
  broadcast,
} from '../src/tzero/writes.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const statePath = join(root, 'state', 'mm-sell.json');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) args[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return args;
}

function loadState() {
  if (!existsSync(statePath)) return { version: 1, sells: [] };
  return JSON.parse(readFileSync(statePath, 'utf8'));
}

function saveState(s) {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify(s, null, 2) + '\n');
}

const args = parseArgs(process.argv.slice(2));
const token = args.token;
const live = args.live === true || args.live === 'true';
if (!token || !/^0x[0-9a-fA-F]{40}$/.test(token)) throw new Error('needs --token 0x... (40 hex chars)');

const env = loadEnv(root);
const provider = getProvider();
const key = env.MM_WALLET_PRIVATE_KEY;
if (!key) throw new Error('MM_WALLET_PRIVATE_KEY missing from .env');
const signer = new ethers.Wallet(key, provider);
if (env.MM_WALLET_ADDRESS && ethers.getAddress(env.MM_WALLET_ADDRESS) !== signer.address) {
  throw new Error('MM_WALLET_ADDRESS does not match MM_WALLET_PRIVATE_KEY');
}

const bal = await erc20(token, provider).balanceOf(signer.address);
console.log(`MM wallet ${signer.address} holds ${ethers.formatEther(bal)} of ${token}.`);
if (bal === 0n) {
  console.log('Zero balance — nothing to sell.');
  process.exit(0);
}

const { pair, amountOut } = await quoteSellFromReserves(provider, token, bal);
const minOut = (amountOut * 9900n) / 10000n;
console.log(`Pair ${pair}: full balance -> >= ${ethers.formatEther(amountOut)} ETH (min out ${ethers.formatEther(minOut)} @ 100bps slippage).`);

if (!live) {
  console.log('DRY-RUN — no transaction sent. Re-run with --live to sell.');
  process.exit(0);
}

const allowance = await erc20(token, provider).allowance(signer.address, CONTRACTS.tzeroSwapRouter);
if (allowance < bal) {
  const approveTx = await broadcast(
    buildApproveRequest({ token, spender: CONTRACTS.tzeroSwapRouter, amountWei: bal }),
    { confirm: true, signer },
  );
  const approveReceipt = await approveTx.wait(1);
  if (approveReceipt.status !== 1) throw new Error(`Approve reverted: ${approveTx.hash}`);
  console.log(`Approve broadcast: ${approveTx.hash}`);
}
const deadline = Math.floor(Date.now() / 1000) + 1200;
const sellTx = await broadcast(
  buildRouterSellRequest({ token, amountIn: bal, minOut, to: signer.address, deadline }),
  { confirm: true, signer },
);
console.log(`Sell broadcast: ${sellTx.hash}`);
const receipt = await sellTx.wait(1);
if (receipt.status !== 1) throw new Error(`Sell reverted: ${sellTx.hash}`);
console.log(`Receipt: block ${receipt.blockNumber}, status ${receipt.status}, gas used ${receipt.gasUsed}.`);

const state = loadState();
state.sells.push({
  token,
  wallet: signer.address,
  amountIn: bal.toString(),
  quotedOutEth: ethers.formatEther(amountOut),
  minOutEth: ethers.formatEther(minOut),
  tx: sellTx.hash,
  blockNumber: receipt.blockNumber,
  status: Number(receipt.status),
  atMs: Date.now(),
});
saveState(state);
console.log('Recorded in state/mm-sell.json.');
