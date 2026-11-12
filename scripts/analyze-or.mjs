// One-off read-only analysis (2026-11-12 ~23:25 WIB): is the OR crew adding
// wallets to counter our sniper? Compares recent OR tokens' trade shapes
// against the known baseline (3 watch wallets, slot-0 ~0.054 ETH, 1-3
// buyers, graduation ~1 min). Run: node scripts/analyze-or.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { ethers } from 'ethers';
import { getFeed, getMissionTrades } from '../src/tzero/api.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

const WATCH = new Set([
  '0x6b32e432c8fa93acc7157643cab5a2b71169c442',
  '0x1865686544079c328a41ddac3dfa393429dc2d74',
  '0x359cbca5652b81fa554af07d198f253dd5819792',
].map((a) => a.toLowerCase()));
const FLEET = new Set(
  (JSON.parse(read('config/wallets.json')).wallets ?? [])
    .map((w) => (typeof w === 'string' ? w : w.address).toLowerCase()),
);
const GUARD = '0x004218a3cffa962910daa98c4566a1c4212ae4d4a'.toLowerCase();

const fmtEth = (w) => Number(ethers.formatEther(BigInt(w))).toFixed(4);
const fmtT = (ms) => new Date(ms).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', second: '2-digit' });

const sniper = JSON.parse(read('state/sniper.json'));
const orPositions = (sniper.positions ?? []).filter((p) => /^OR\d+$/.test(p.symbol ?? ''));
console.log(`=== OUR OR positions in state (${orPositions.length}) ===`);
for (const p of orPositions.slice(-12)) {
  const net = (p.sells ?? []).reduce((a, x) => a + BigInt(x.nativeOutWei ?? 0n), 0n) - BigInt(p.buyEthWei) - (p.sells ?? []).reduce((a, x) => a + BigInt(x.gasWei ?? 0n), 0n);
  console.log(`$${p.symbol} #${p.walletIndex} ${p.status} buy ${fmtEth(p.buyEthWei)} @${fmtT(p.boughtAtMs)} net ${Number(ethers.formatEther(net)).toFixed(4)} sells: ${(p.sells ?? []).map((x) => x.type).join(',') || '-'}`);
}

const feed = await getFeed();
const orItems = feed.items.filter((i) => /^OR\d+$/.test(i.symbol ?? ''));
const tokens = [...new Map(orItems.map((i) => [i.token.toLowerCase(), i])).values()];
console.log(`\n=== OR tokens in current feed (${tokens.length} distinct, ${orItems.length} events) ===`);
for (const t of tokens) {
  const evs = orItems.filter((i) => i.token.toLowerCase() === t.token.toLowerCase());
  const creates = evs.filter((i) => i.kind === 'create');
  const buys = evs.filter((i) => i.kind === 'buy');
  const actor = creates[0]?.actor ?? evs[0]?.actor;
  const tag = actor ? (WATCH.has(actor.toLowerCase()) ? 'WATCH-CREW' : FLEET.has(actor.toLowerCase()) ? 'FLEET' : actor.toLowerCase() === GUARD ? 'GUARD' : 'NEW-WALLET') : '?';
  console.log(`$${t.symbol} ${t.token.slice(0, 10)}... creator/actor ${actor?.slice(0, 10)} [${tag}] events: create=${creates.length} buy=${buys.length} liftoff=${evs.filter((i) => i.kind === 'liftoff').length}`);
}

console.log('\n=== Trade-shape per OUR OR token (full history from /api/missions/trades) ===');
for (const p of orPositions.slice(-7)) {
  try {
    const { trades } = await getMissionTrades(p.token, { limit: 100 });
    const buys = trades.filter((x) => x.side === 'buy').sort((a, b) => a.timestamp - b.timestamp);
    const sells = trades.filter((x) => x.side === 'sell').sort((a, b) => a.timestamp - b.timestamp);
    const buyers = new Map();
    for (const b of buys) {
      const k = (b.trader ?? '').toLowerCase();
      buyers.set(k, (buyers.get(k) ?? 0n) + ethers.parseEther(String(b.nativeAmount ?? '0')));
    }
    const sellers = new Map();
    for (const s of sells) {
      const k = (s.trader ?? '').toLowerCase();
      sellers.set(k, (sellers.get(k) ?? 0n) + ethers.parseEther(String(s.tokenAmount ?? '0')));
    }
    const tag = (a) => (WATCH.has(a) ? '(WATCH)' : FLEET.has(a) ? '(FLEET)' : a === GUARD ? '(GUARD)' : '');
    const distinct = [...buyers.entries()].map(([a, w]) => `${a.slice(0, 10)}:${fmtEth(w)}${tag(a)}`);
    const grad = trades.find((x) => x.kind === 'liftoff');
    console.log(`\n$${p.symbol} ${p.token.slice(0, 12)}: ${buys.length} buys, ${buyers.size} distinct buyers, ${sells.length} sells${grad ? `, GRADUATED ${fmtT(grad.timestamp * 1000)}` : ', not graduated'}`);
    console.log(`   buyers: ${distinct.join('  ')}`);
    if (sells.length) {
      console.log(`   sellers: ${[...sellers.entries()].map(([a, w]) => `${a.slice(0, 10)}:${Number(ethers.formatEther(w)).toFixed(0)}M${tag(a)}`).join('  ')}`);
      for (const s of sells.slice(0, 3)) console.log(`   sell @${fmtT(s.timestamp * 1000)} by ${s.trader.slice(0, 10)}${tag((s.trader ?? '').toLowerCase())} tokens ${Number(ethers.formatEther(ethers.parseEther(String(s.tokenAmount ?? '0')))).toFixed(0)}M`);
    }
    if (buys[0]) console.log(`   first buy ${fmtT(buys[0].timestamp * 1000)} by ${buys[0].trader.slice(0, 10)}${tag((buys[0].trader ?? '').toLowerCase())} ${Number(buys[0].nativeAmount ?? 0).toFixed(4)} ETH`);
  } catch (e) {
    console.log(`\n$${p.symbol}: trades fetch failed — ${e.message.slice(0, 120)}`);
  }
}
console.log('\nDone.');
