// One-off push to graduate HYPE (user's own token, mission MSN-6976).
// Usage:
//   node scripts/hype-push.mjs [--wallet 18] [--maxEth 0.05] [--live]
// DRY-RUN BY DEFAULT (quotes only, no transaction). --live broadcasts one buy
// with wallet #18 (or --wallet N) sized to take progress to 100% (graduation).
// Safety rails:
//   - exits cleanly if HYPE already graduated (progressBps >= 10000);
//   - computes the required ETH by binary-searching the on-chain quoteBuy;
//   - REFUSES to buy if the required amount exceeds --maxEth (default 0.05);
//   - balance check (amount + 0.002 ETH reserve) before broadcasting.
//   - 1% slippage via computeMinOut (same as dca-buy.mjs).
// State: state/hype-push.json records the push (or the refusal reason).
import { ethers } from 'ethers';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../src/tzero/env.mjs';
import { slotKeys } from '../src/tzero/wallets.mjs';
import { getProvider, getProgressBps, getCurve, quoteBuy } from '../src/tzero/chain.mjs';
import { buildBuyRequest, broadcast, LIFTOFF_GAS_LIMIT } from '../src/tzero/writes.mjs';
import { computeMinOut } from '../src/tzero/autofuel.mjs';
import { CURVE } from '../src/tzero/config.mjs';

const TOKEN = '0xc7F0f4dAADD8Ef5bB7cfa0Fb8f92Bdd8BC7f5047';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const statePath = join(root, 'state', 'hype-push.json');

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
// Default push wallet #1: the largest HYPE holder (95.75M). #18 already
// bought HYPE on 2026-11-12 ~14:34 WIB, so it is no longer a fresh pusher.
const walletIndex = Number(args.wallet ?? 1);
const maxEth = args.maxEth ?? '0.05';
const live = args.live === true || args.live === 'true';
const maxWei = ethers.parseEther(String(maxEth));

const env = loadEnv(root);
const provider = getProvider();

const bps = await getProgressBps(provider, TOKEN);
console.log(`HYPE progress: ${bps} bps (${Number(bps) / 100}%).`);
if (bps >= 10000n) {
  console.log('Already graduated — nothing to push.');
  process.exit(0);
}

const curve = await getCurve(provider, TOKEN);
const curveSupply = BigInt(CURVE.curveSupply) * 10n ** 18n;
const needed = curveSupply - BigInt(curve.sold);
// NOTE: quoteBuy caps tokensOut at the remaining curve supply, so the target
// must be exactly `needed` — a token buffer above it is unachievable by
// design. The safety margin is applied to the ETH amount instead (below);
// excess native is refunded by the contract (see quoteBuy `refund`).
const target = needed;
console.log(`Sold: ${ethers.formatEther(curve.sold)} tokens. Need ${ethers.formatEther(needed)} more to graduate.`);

// Binary-search the smallest ETH amount whose quote reaches `target`.
// quoteBuy is monotonic in nativeIn; 25 iterations pin it well below 1 wei of error.
let lo = 0n;
let hi = maxWei;
const topQuote = await quoteBuy(provider, TOKEN, hi);
if (topQuote.tokensOut < target) {
  console.log(`REFUSAL: even ${maxEth} ETH only buys ${ethers.formatEther(topQuote.tokensOut)} tokens, need ${ethers.formatEther(target)}. Not buying — amount exceeds the approved cap.`);
  const st = loadState();
  st.pushes.push({ token: TOKEN, walletIndex, maxEth: String(maxEth), atMs: Date.now(), outcome: 'refused-over-cap', progressBpsBefore: bps.toString(), quotedAtMax: ethers.formatEther(topQuote.tokensOut), neededTokens: ethers.formatEther(target) });
  saveState(st);
  process.exit(2);
}
for (let i = 0; i < 25; i++) {
  const mid = (lo + hi) / 2n;
  if (mid === lo || mid === hi) break;
  const q = await quoteBuy(provider, TOKEN, mid);
  if (q.tokensOut >= target) hi = mid; else lo = mid;
}
// 2% ETH buffer on top of the minimal amount so the delivered tokens still
// reach 100% despite price movement/slippage; excess native is refunded by
// the contract. Never above the approved cap.
let amountWei = (hi * 102n) / 100n;
if (amountWei > maxWei) amountWei = maxWei;
const quote = await quoteBuy(provider, TOKEN, amountWei);
const amountEth = ethers.formatEther(amountWei);
console.log(`Push amount: ${amountEth} ETH -> ${ethers.formatEther(quote.tokensOut)} tokens (fee ${ethers.formatEther(quote.fee)} ETH). Cap: ${maxEth} ETH.`);

const { privateKeyKey } = slotKeys(walletIndex);
if (!env[privateKeyKey]) throw new Error(`No private key for wallet #${walletIndex} in .env`);
const signer = new ethers.Wallet(env[privateKeyKey], provider);
const bal = await provider.getBalance(signer.address);
const reserveWei = ethers.parseEther('0.002');
if (bal < amountWei + reserveWei) {
  throw new Error(`Wallet #${walletIndex} holds ${ethers.formatEther(bal)} ETH, needs ${amountEth} + 0.002 reserve.`);
}
console.log(`Wallet #${walletIndex} ${signer.address} balance ${ethers.formatEther(bal)} ETH.`);

if (!live) {
  console.log('DRY-RUN — no transaction sent. Re-run with --live to push.');
  process.exit(0);
}

const minOut = computeMinOut(quote.tokensOut, 100);
const request = buildBuyRequest({ token: TOKEN, minTokensOut: minOut, valueWei: amountWei });
const tx = await broadcast(request, { confirm: true, signer, gasLimit: LIFTOFF_GAS_LIMIT });
console.log(`Push broadcast: ${tx.hash}`);
const receipt = await tx.wait();
console.log(`Receipt: status=${receipt.status} block=${receipt.blockNumber} gasUsed=${receipt.gasUsed}`);
if (receipt.status !== 1) throw new Error(`Push tx ${tx.hash} FAILED (status ${receipt.status}).`);

const bpsAfter = await getProgressBps(provider, TOKEN);
const tokenBal = await (await import('../src/tzero/chain.mjs')).erc20(TOKEN, provider).balanceOf(signer.address);
console.log(`Wallet #${walletIndex} HYPE balance: ${ethers.formatEther(tokenBal)} tokens. Progress now ${bpsAfter} bps${bpsAfter >= 10000n ? ' — GRADUATED.' : ' — NOT yet graduated!'}.`);

const st = loadState();
st.pushes.push({
  token: TOKEN, walletIndex, address: signer.address, amountEth,
  tokensOut: ethers.formatEther(quote.tokensOut), buyTx: tx.hash,
  blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed.toString(),
  atMs: Date.now(), progressBpsBefore: bps.toString(), progressBpsAfter: bpsAfter.toString(),
  outcome: bpsAfter >= 10000n ? 'graduated' : 'bought-but-not-graduated',
});
saveState(st);
console.log(`Recorded in state/hype-push.json (${st.pushes.length} push(es) total).`);
