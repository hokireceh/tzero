// Telegram control bot for the Tzero guard server (user, 2026-11-14:
// "sayang banget kalau cuman buat broadcast" — reply + inline keyboards,
// no slash commands). Long-polls getUpdates; NO webhooks, no trading-logic
// changes. Read-only handlers: Status / Posisi Open / PnL / Wallet.
// Action handlers (each behind an inline Ya/Batal confirm, chat-whitelisted):
//   ⏸ Sniper  — pause/resume via config/sniper-guard.json enabled (atomic save)
//   💸 Force sell — sell ONE open sniper position now, then record the sell
//     into state/sniper.json (atomic save + 75s self-heal re-verify, because
//     a concurrent scan could otherwise clobber the entry — the same
//     lost-update class Muse fixed with the atomic save + heartbeat).
//   🧹 Sweep — sell every non-sniper token balance in the guard wallet.
// Runs under systemd (tzero-telegram-bot.service, Restart=always).
import { readFileSync, renameSync, writeFileSync, realpathSync } from 'node:fs';
import { ethers } from 'ethers';
import { loadEnv } from '../src/tzero/env.mjs';
import {
  getProvider, erc20, getCurve, quoteSell, quoteSellFromReserves, getProgressBps, getPairAddress,
} from '../src/tzero/chain.mjs';
import { RPC_URL, CONTRACTS } from '../src/tzero/config.mjs';
import { broadcast, buildApproveRequest, buildRouterSellRequest, buildSellRequest } from '../src/tzero/writes.mjs';
import { computeMinOut } from '../src/tzero/autofuel.mjs';
import { listWalletSlots, slotKeys } from '../src/tzero/wallets.mjs';
import { summarizePnl, dailyRealizedNetWei, validateSniperConfig } from '../src/tzero/sniper.mjs';
import { escapeHtml } from '../src/telegram/notify.mjs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const env = loadEnv(root);
const TOKEN = env.TELEGRAM_BOT_TOKEN;
const CHAT = Number(env.TELEGRAM_CHAT_ID);
const API = `https://api.telegram.org/bot${TOKEN}`;
const provider = getProvider(RPC_URL);
const EXIT_SLIP = 200; // bps — same tolerance as the sniper's exits
const statePath = join(root, 'state', 'sniper.json');
const guardConfigPath = join(root, 'config', 'sniper-guard.json');
// Tokens the sweep must NEVER touch. T0 (user, 2026-11-15: "token T0 itu
// harusnya gak masuk untuk di jual") — the platform token; the sniper
// already never snipes it, and the manual sale of Nov 14 was an explicit
// one-off instruction, not a rule. HYPE + CHIDOG (Chi, 2026-11-15): the
// user's long-term holds — the sniper only ever sells tokens it bought
// itself, so the sweep must not dump them either. Guard #2 (skip
// sniper-bought tokens) does NOT cover these: they were never bought by
// the sniper, they were created/held.
const SWEEP_NEVER_SELL = new Set([
  String(CONTRACTS.t0Token).toLowerCase(),
  '0xc7f0f4daadd8ef5bb7cfa0fb8f92bdd8bc7f5047', // HYPE — token milik user, long-term hold
  '0x6946a22996980d3b374986b31a74a4db25cb7f40', // CHIDOG — misi GB, guard wallet hold
]);
// Sweep guard #3 (user-approved, 2026-11-15): show "% of pool" per token in
// the preview and flag anything above this threshold as MENGUASAI POOL —
// a WARNING, not a block (selling is still the user's conscious button tap;
// cf. the $HYPE sale that drained ~94.6% of its 10.84 ETH pool).
const POOL_WARN_PCT = 50;
// Local mirror of the pair ABI (chain.mjs keeps it private): token0/token1
// to locate the WNATIVE side, getReserves for the ETH-side reserve.
const PAIR_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
];

// Share of the token's liquidity pool that selling `balanceWei` would consume:
// graduated → amountOut / ETH-side reserve of the TzeroSwap pair (0.3% fee
// formula, same semantics as yesterday's quote verification); still on the
// curve → balance / tokens sold on the curve. Returns a percentage or null
// when it cannot be computed (empty reserves, sold=0, quote failure).
async function poolSharePct(token, balanceWei) {
  const curve = await getCurve(provider, token);
  if (curve.graduated) {
    const pairAddress = curve.pair && curve.pair !== ethers.ZeroAddress ? curve.pair : await getPairAddress(provider, token);
    if (pairAddress === ethers.ZeroAddress) return null;
    const pair = new ethers.Contract(pairAddress, PAIR_ABI, provider);
    const [token0, token1] = await Promise.all([pair.token0(), pair.token1()]);
    const [reserve0, reserve1] = await pair.getReserves();
    const side0 = String(token0).toLowerCase() === String(token).toLowerCase();
    const reserveIn = side0 ? reserve0 : reserve1;
    const reserveOut = side0 ? reserve1 : reserve0;
    if (reserveIn === 0n || reserveOut === 0n) return null;
    const out = (balanceWei * 9970n * reserveOut) / (reserveIn * 10000n + balanceWei * 9970n); // feeComplement 10000-30
    return Number(out * 10000n / reserveOut) / 100;
  }
  if (curve.sold === 0n) return null;
  return Number(balanceWei * 10000n / curve.sold) / 100;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const fmtEth = (v) => ethers.formatEther(v);
const eth4 = (v) => Number(ethers.formatEther(v)).toFixed(4); // ringkas, 4 desimal

async function api(method, params = {}, timeoutMs = 30000) {
  // Every call gets a hard abort deadline. Without this a hanging TCP
  // connection (Telegram DC slowness, seen live 2026-11-15: getMe 41s,
  // one fetch stuck forever) freezes the getUpdates loop indefinitely —
  // process alive, bot silent. Long-poll getUpdates needs > its 25s
  // server-side wait, hence 40s there. A timed-out call counts as a
  // normal failure and hits the same retry/backoff path below.
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(`${API}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const j = await res.json();
      if (!j.ok) throw new Error(`${method}: ${j.description ?? res.status}`);
      return j.result;
    } catch (e) {
      last = e;
      // Exponential backoff with jitter (AGENTS: never hammer an endpoint).
      await sleep(1200 * (i + 1) + Math.floor(Math.random() * 800));
    }
  }
  throw last;
}

const REPLY_KEYBOARD = {
  keyboard: [
    [{ text: '📊 Status' }, { text: '📦 Posisi Open' }],
    [{ text: '💰 PnL' }, { text: '👛 Wallet' }],
    [{ text: '⏸ Sniper' }, { text: '🧹 Sweep' }],
  ],
  is_persistent: true,
  resize_keyboard: true,
};
const MARKUP = { parse_mode: 'HTML', link_preview_options: { is_disabled: true } };

// ---------- modern formatting (Bot API 10.4, 2026-11-09) ----------
// Cards are sent as RICH MESSAGES (sendRichMessage, Bot API 10.1+) and edited
// the same way (editMessageText + rich_message). Degradation is graceful:
// any rich-only tag is converted back to the plain-HTML subset via
// richToPlain() and resent as a normal sendMessage if the rich path fails.
// Chain = Base Sepolia (84532) → the Etherscan-family explorer is
// sepolia.basescan.org (sepolia.etherscan.io is plain Sepolia 11155111; our
// txs do not exist there).
const EXPLORER = 'https://sepolia.basescan.org';
const txLink = (h) => `<a href="${EXPLORER}/tx/${h}"><code>${h.slice(0, 10)}…${h.slice(-6)}</code></a>`;
const addrLink = (a) => `<a href="${EXPLORER}/address/${a}"><code>${short(a)}</code></a>`;
const tokenLink = (a, label) => `<a href="${EXPLORER}/token/${a}">${label}</a>`;
const EFFECT_CONFETTI = '5104881245755180586'; // 🎉 — private-chat message effect

async function typing() {
  try { await api('sendChatAction', { chat_id: CHAT, action: 'typing' }); } catch { /* cosmetic */ }
}

async function react(msgId, emoji) {
  try { await api('setMessageReaction', { chat_id: CHAT, message_id: msgId, reaction: [{ type: 'emoji', emoji }] }); }
  catch { /* reactions are cosmetic — never fail an action over them */ }
}

// Convert rich-only tags (h1..h6 / table / ul / details / footer / hr / p / br)
// into the plain-HTML subset that ordinary sendMessage accepts.
function richToPlain(html) {
  return html
    .replace(/<details[^>]*><summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/g, (_m, s, b) => `<blockquote expandable>${s}\n${b}</blockquote>`)
    .replace(/<table[^>]*>[\s\S]*?<\/table>/g, (m) => [...m.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)]
      .map((r) => [...r[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)].map((c) => c[1].trim()).join(' | '))
      .join('\n'))
    .replace(/<ul[^>]*>([\s\S]*?)<\/ul>/g, (m, inner) => [...inner.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)].map((x) => `• ${x[1]}`).join('\n'))
    .replace(/<ol[^>]*>([\s\S]*?)<\/ol>/g, (m, inner) => [...inner.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)].map((x, i) => `${i + 1}. ${x[1]}`).join('\n'))
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/g, '<b>$2</b>\n')
    .replace(/<footer[^>]*>([\s\S]*?)<\/footer>/g, '<i>$1</i>')
    .replace(/<hr\s*\/?>/g, '———————————')
    .replace(/<br\s*\/?>/g, '\n')
    .replace(/<\/?p>/g, '');
}

async function sendCard(html, opts = {}) {
  // Rich path first (reply_parameters is the modern replacement of
  // reply_to_message_id). On failure: effect-free retry, then plain message.
  const base = {
    chat_id: CHAT,
    rich_message: { html },
    ...(opts.markup ? { reply_markup: opts.markup } : {}),
    ...(opts.replyTo ? { reply_parameters: { message_id: opts.replyTo, allow_sending_without_reply: true } } : {}),
  };
  try {
    return await api('sendRichMessage', { ...base, ...(opts.effect ? { message_effect_id: opts.effect } : {}) });
  } catch (e) {
    if (opts.effect && /effect/i.test(e.message)) {
      try { return await api('sendRichMessage', base); } catch { /* fall through */ }
    }
  }
  const plain = {
    ...MARKUP, chat_id: CHAT, text: richToPlain(html),
    ...(opts.markup ? { reply_markup: opts.markup } : {}),
    ...(opts.replyTo ? { reply_parameters: { message_id: opts.replyTo, allow_sending_without_reply: true } } : {}),
  };
  console.log('[bot] sendCard: rich gagal → fallback plain sendMessage');
  return api('sendMessage', plain);
}

async function editCard(messageId, html, markup) {
  try {
    return await api('editMessageText', { chat_id: CHAT, message_id: messageId, rich_message: { html }, ...(markup ? { reply_markup: markup } : {}) });
  } catch { /* message may be plain / not modified — try the plain edit */ }
  console.log('[bot] editCard: rich edit gagal → fallback plain editMessageText');
  return api('editMessageText', { ...MARKUP, chat_id: CHAT, message_id: messageId, text: richToPlain(html), ...(markup ? { reply_markup: markup } : {}) });
}

function readState() {
  return JSON.parse(readFileSync(statePath, 'utf8'));
}

function atomicSave(path, obj) {
  const tmp = `${path}.tmp.bot.${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`);
  renameSync(tmp, path);
}

function signerOf(walletIndex) {
  const keys = slotKeys(walletIndex ?? 1);
  return new ethers.Wallet(env[keys.privateKeyKey], provider);
}

async function sellValueWei(token, balanceWei) {
  const curve = await getCurve(provider, token);
  const q = curve.graduated
    ? await quoteSellFromReserves(provider, token, balanceWei)
    : await quoteSell(provider, token, balanceWei);
  return { curve, quote: curve.graduated ? q.amountOut : q.nativeOut };
}

// ---------- renderers (rich-HTML, Bot API 10.x) ----------
async function statusHtml() {
  const state = readState();
  const s = summarizePnl(state.positions);
  const today = dailyRealizedNetWei({ positions: state.positions });
  const cfg = JSON.parse(readFileSync(guardConfigPath, 'utf8'));
  const rows = [];
  for (const sl of listWalletSlots(env)) {
    try {
      const bal = await provider.getBalance(sl.address);
      const openN = (state.positions ?? []).filter((p) => p.status === 'open' && (p.walletIndex ?? 1) === sl.index).length;
      rows.push(`<tr><td>#${sl.index} ${addrLink(sl.address)}</td><td align="right"><b>${fmtEth(bal).slice(0, 8)} ETH</b></td><td align="right">${openN ? `${openN} open` : '—'}</td></tr>`);
    } catch { rows.push(`<tr><td>#${sl.index} ${addrLink(sl.address)}</td><td align="right" colspan="2">saldo gagal</td></tr>`); }
  }
  return [
    '<h3>📊 Status Sniper Jaga</h3>',
    `<p>Net total: ${s.netEth.startsWith('-') ? '🔴' : '🟢'} <b>${eth4(s.netWei)} ETH</b> · ${s.closed} closed · ${s.open} open<br>` +
    `Realized hari ini: <b>${eth4(today)} ETH</b> · Buy hari ini: ${state.buysToday ?? 0}<br>` +
    `Sniper: ${cfg.enabled ? '🟢 <b>ON</b>' : '⏸ <b>PAUSED</b>'} · <footer>${new Date().toISOString().slice(11, 19)} UTC</footer></p>`,
    `<table bordered compact><tr><th>Wallet</th><th>Saldo</th><th>Open</th></tr>${rows.join('')}</table>`,
  ].join('\n');
}

async function openHtml() {
  const state = readState();
  const open = (state.positions ?? []).filter((p) => p.status === 'open');
  if (open.length === 0) return '<h3>📦 Posisi Open</h3><p>Tidak ada posisi open — wallet siap menyambar.</p>';
  const rows = [];
  let unreal = 0n, costTotal = 0n, unrealNet = 0n, known = 0;
  for (const p of open) {
    let val = null;
    try {
      const bal = await erc20(p.token, provider).balanceOf(signerOf(p.walletIndex).address);
      if (bal > 0n) val = (await sellValueWei(p.token, bal)).quote;
    } catch { /* quote gagal — tampilkan tanpa nilai */ }
    const ageMin = Math.round((Date.now() - (p.boughtAtMs ?? 0)) / 60000);
    let prog = '—';
    try { prog = `${Math.round(Number(await getProgressBps(provider, p.token)) / 100)}%`; } catch { /* ignore */ }
    // Estimasi PnL unrealized: nilai jual bruto sekarang minus biaya beli
    // (buy + gas). Sell gas (~0.000001 ETH) diabaikan — arah tren yang penting.
    const costWei = BigInt(p.buyEthWei ?? '0') + BigInt(p.buyGasWei ?? '0');
    let pnl = 'n/a';
    if (val !== null) {
      const net = val - costWei;
      unreal += val; costTotal += costWei; unrealNet += net; known += 1;
      const pct = costWei > 0n ? ` (${(Number(ethers.formatEther(net)) / Number(ethers.formatEther(costWei)) * 100).toFixed(1)}%)` : '';
      pnl = `${net < 0n ? '🔴' : '🟢'} ${net < 0n ? '' : '+'}${fmtEth(net).slice(0, 8)}${pct}`;
    }
    rows.push(`<tr><td><b>${tokenLink(p.token, `$${escapeHtml(p.symbol ?? p.token.slice(0, 8))}`)}</b></td><td align="right">${ageMin}m</td><td align="right">${prog}</td><td align="right">${val === null ? 'n/a' : `${fmtEth(val).slice(0, 8)} ETH`}</td><td align="right">${pnl}</td></tr>`);
  }
  const totalPct = costTotal > 0n ? ` (${(Number(ethers.formatEther(unrealNet)) / Number(ethers.formatEther(costTotal)) * 100).toFixed(1)}%)` : '';
  return [
    '<h3>📦 Posisi Open</h3>',
    `<p>Nilai gabungan ≈ <b>${fmtEth(unreal).slice(0, 9)} ETH</b><br>` +
    `Est. PnL gabungan${known < open.length ? ` (${known}/${open.length} terquote)` : ''}: ${unrealNet < 0n ? '🔴' : '🟢'} <b>${unrealNet < 0n ? '' : '+'}${fmtEth(unrealNet).slice(0, 9)} ETH</b>${totalPct}</p>`,
    `<table bordered compact><tr><th>Token</th><th>Umur</th><th>Progress</th><th>Nilai</th><th>Est. PnL</th></tr>${rows.join('')}</table>`,
    '<footer>Ketuk 💸 Jual posisi untuk force sell. PnL bruto (gas jual kecil diabaikan).</footer>',
  ].join('\n');
}

async function pnlHtml() {
  const state = readState();
  const s = summarizePnl(state.positions);
  const rows = [];
  for (let d = 0; d < 3; d++) {
    const dayStart = Date.now() - d * 86400000;
    const dayStr = new Date(dayStart).toISOString().slice(0, 10);
    const start = Date.parse(`${dayStr}T00:00:00Z`);
    let net = 0n, n = 0;
    for (const p of state.positions ?? []) {
      if ((p.boughtAtMs ?? 0) < start || (p.boughtAtMs ?? 0) >= start + 86400000) continue;
      n += 1;
      if (p.status === 'open') continue;
      for (const sl of p.sells ?? []) net += BigInt(sl.nativeOutWei ?? '0') - BigInt(sl.gasWei ?? '0');
      net -= BigInt(p.buyEthWei ?? '0') + BigInt(p.buyGasWei ?? '0');
    }
    rows.push(`<tr><td>${dayStr}</td><td align="right">${n}</td><td align="right"><b>${eth4(net)} ETH</b></td></tr>`);
  }
  const spentOf = (p) => BigInt(p.buyEthWei ?? '0') + BigInt(p.buyGasWei ?? '0');
  const recvOf = (p) => (p.sells ?? []).reduce((x, sl) => x + BigInt(sl.nativeOutWei ?? '0'), 0n);
  const netOfWei = (p) => recvOf(p) - spentOf(p); // received minus spent (BigInt)
  const sorted = [...(state.positions ?? [])].sort((a, b) => (netOfWei(a) < netOfWei(b) ? 1 : -1)); // paling untung dulu
  const best = sorted[0], worst = sorted[sorted.length - 1];
  const netOf = (p) => eth4(netOfWei(p));
  return [
    '<h3>💰 PnL Sniper Jaga</h3>',
    `<p>Beli <b>${fmtEth(s.spentWei).slice(0, 8)}</b> → terima <b>${fmtEth(s.receivedWei).slice(0, 8)}</b> ETH · net ${s.netEth.startsWith('-') ? '🔴' : '🟢'} <b>${eth4(s.netWei)} ETH</b></p>`,
    `<table bordered compact><tr><th>Hari (UTC)</th><th>Posisi</th><th>Net</th></tr>${rows.join('')}</table>`,
    best && worst ? `<blockquote>🏆 Terbaik: <b>$${escapeHtml(best.symbol ?? '?')}</b> ${netOf(best)}<br>💀 Terburuk: <b>$${escapeHtml(worst.symbol ?? '?')}</b> ${netOf(worst)}</blockquote>` : '',
  ].filter(Boolean).join('\n');
}

async function walletHtml() {
  const state = readState();
  const slots = listWalletSlots(env);
  const rows = [];
  for (const sl of slots) {
    const bal = await provider.getBalance(sl.address);
    const held = (state.positions ?? []).filter((p) => p.status === 'open' && (p.walletIndex ?? 1) === sl.index)
      .map((p) => `$${p.symbol ?? p.token.slice(0, 6)}`).join(', ');
    rows.push(`<tr><td><b>#${sl.index}</b> ${addrLink(sl.address)}</td><td align="right"><b>${fmtEth(bal).slice(0, 9)} ETH</b></td><td>${held ? escapeHtml(held) : '—'}</td></tr>`);
  }
  return [
    '<h3>👛 Saldo Wallet</h3>',
    `<table bordered compact><tr><th>Slot</th><th>Saldo</th><th>Pegang</th></tr>${rows.join('')}</table>`,
    '<footer>Alamat klikable → explorer.</footer>',
  ].join('\n');
}

// ---------- actions ----------
// Sell 100% of the token balance held by wallet `walletIndex`. Returns the
// REAL accounting (like the sniper's sellProceeds): gasWei covers the approve
// (if any) + the sell tx, and nativeOutWei = wallet delta + gasWei, so the
// ledger's net P&L stays honest instead of recording phantom zeros.
export async function execSell(token, walletIndex, label) {
  const signer = signerOf(walletIndex);
  const bal = await erc20(token, provider).balanceOf(signer.address);
  if (bal === 0n) return null;
  const ethBefore = await provider.getBalance(signer.address);
  let gasWei = 0n;
  let tx;
  const curve = await getCurve(provider, token);
  if (curve.graduated) {
    const allowance = await erc20(token, provider).allowance(signer.address, CONTRACTS.tzeroSwapRouter);
    if (allowance < bal) {
      const a = await broadcast(buildApproveRequest({ token, spender: CONTRACTS.tzeroSwapRouter, amountWei: bal }), { confirm: true, signer });
      const ra = await a.wait(1);
      if (ra.status !== 1) throw new Error('approve reverted');
      gasWei += BigInt(ra.gasUsed) * BigInt(ra.gasPrice ?? 0n);
    }
    const { amountOut } = await quoteSellFromReserves(provider, token, bal);
    const minOut = (amountOut * BigInt(10000 - EXIT_SLIP)) / 10000n;
    tx = await broadcast(buildRouterSellRequest({ token, amountIn: bal, minOut, to: ethers.getAddress(signer.address), deadline: Math.floor(Date.now() / 1000) + 1200 }), { confirm: true, signer });
  } else {
    // Curve sell via the launchpad — approve the LAUNCHPAD (router allowance is irrelevant here).
    const allowancePad = await erc20(token, provider).allowance(signer.address, CONTRACTS.launchpad);
    if (allowancePad < bal) {
      const a = await broadcast(buildApproveRequest({ token, spender: CONTRACTS.launchpad, amountWei: bal }), { confirm: true, signer });
      const ra = await a.wait(1);
      if (ra.status !== 1) throw new Error('approve reverted');
      gasWei += BigInt(ra.gasUsed) * BigInt(ra.gasPrice ?? 0n);
    }
    const q = await quoteSell(provider, token, bal);
    const minOut = computeMinOut(q.nativeOut, EXIT_SLIP);
    tx = await broadcast(buildSellRequest({ token, tokensIn: bal, minNativeOut: minOut }), { confirm: true, signer });
  }
  const receipt = await tx.wait(1);
  if (receipt.status !== 1) throw new Error(`sell reverted ${tx.hash}`);
  gasWei += BigInt(receipt.gasUsed) * BigInt(receipt.gasPrice ?? 0n);
  const ethAfter = await provider.getBalance(signer.address);
  const deltaWei = ethAfter - ethBefore; // native out minus ALL gas spent here
  const nativeOutWei = deltaWei + gasWei; // gross native received (ledger semantics)
  return { label, token, walletIndex, txHash: tx.hash, nativeOutWei, gasWei, deltaWei, graduated: curve.graduated };
}

export function formatSellResult(r) {
  return `<h4>✅ $${escapeHtml(r.label)} dijual → <b>+${fmtEth(r.deltaWei).slice(0, 9)} ETH</b> masuk wallet</h4>` +
    `<p>${r.graduated ? 'Router' : 'Curve'} · bruto ${fmtEth(r.nativeOutWei).slice(0, 9)} · gas ${fmtEth(r.gasWei).slice(0, 7)} · tx ${txLink(r.txHash)}</p>`;
}

function recordManualSell({ token, walletIndex, txHash, nativeOutWei, gasWei }) {
  const state = readState();
  const pos = (state.positions ?? []).find((p) => p.token.toLowerCase() === token.toLowerCase() && p.status === 'open' && (p.walletIndex ?? 1) === (walletIndex ?? 1));
  if (!pos) return false;
  pos.sells = pos.sells ?? [];
  pos.sells.push({ tx: txHash, atMs: Date.now(), type: 'manual-telegram', fractionBps: 10000, nativeOutWei: nativeOutWei.toString(), gasWei: gasWei.toString() });
  pos.soldBps = 10000;
  pos.status = 'closed';
  atomicSave(statePath, state);
  return true;
}

// Self-heal: a concurrent scan's save could clobber the entry above; re-check
// once after 75s and re-apply if the position came back open (same tx data).
function scheduleSellVerify(token, walletIndex, entry) {
  setTimeout(() => {
    (async () => {
      const state = readState();
      const pos = (state.positions ?? []).find((p) => p.token.toLowerCase() === token.toLowerCase() && (p.walletIndex ?? 1) === (walletIndex ?? 1));
      if (pos && pos.status === 'open') {
        pos.sells = pos.sells ?? [];
        pos.sells.push(entry);
        pos.soldBps = 10000;
        pos.status = 'closed';
        atomicSave(statePath, state);
        console.log(`[bot] self-heal: re-applied manual sell for $${pos.symbol ?? token}`);
      }
    })().catch((e) => console.log(`[bot] verify error: ${e.message}`));
  }, 75000).unref();
}

async function sweepPreview() {
  // Scan EVERY wallet slot (wallet #2 included): token discovery via
  // /api/points/{address} (last ~20 actions each) + on-chain balance check.
  // Guard #2: skip every token the sniper EVER bought (any status, not just
  // open) — those belong to the sniper's exit logic; a sweep in the middle
  // of a concurrent exit scan would race it. Guard #1 (SWEEP_NEVER_SELL)
  // and guard #3 (% of pool) apply per token below.
  const state = readState();
  const sniperAll = new Set((state.positions ?? []).map((p) => String(p.token).toLowerCase()));
  const lines = [], items = [], dangerous = [];
  let total = 0n, n = 0;
  for (const sl of listWalletSlots(env)) {
    let actions = [];
    try {
      const res = await fetch(`https://testnet.tzer0.fun/api/points/${sl.address.toLowerCase()}`);
      actions = (await res.json()).actions ?? [];
    } catch { continue; } // API gagal untuk slot ini — skip slot, jangan crash
    const seen = new Map();
    for (const a of actions) if (a.token) seen.set(String(a.token).toLowerCase(), a.symbol ?? '?');
    for (const [t, sym] of seen.entries()) {
      if (sniperAll.has(t)) continue; // pernah dibeli sniper (apapun statusnya) — milik exit logic
      let bal;
      try { bal = await erc20(t, provider).balanceOf(sl.address); } catch { continue; }
      if (bal === 0n) continue;
      if (SWEEP_NEVER_SELL.has(t)) {
        lines.push(`• $${escapeHtml(sym)} (slot #${sl.index}) — <b>dikecualikan</b>, tidak dijual oleh sweep`);
        continue;
      }
      try {
        const { quote } = await sellValueWei(t, bal);
        let share = null;
        try { share = await poolSharePct(t, bal); } catch { /* tak terhitung — tampilkan tanpa % */ }
        const pctTxt = share === null ? '' : ` · <b>${share >= 10 ? share.toFixed(0) : share.toFixed(1)}%</b> dari pool`;
        lines.push(`• $${escapeHtml(sym)} (slot #${sl.index}) → ${fmtEth(quote).slice(0, 8)} ETH${pctTxt}`);
        if (share !== null && share > POOL_WARN_PCT) {
          dangerous.push(`$${escapeHtml(sym)} (${share.toFixed(1)}%, slot #${sl.index})`);
        }
        items.push({ token: t, symbol: sym, walletIndex: sl.index });
        total += quote;
        n += 1;
      } catch { lines.push(`• $${escapeHtml(sym)} (slot #${sl.index}) → quote gagal (skip)`); }
    }
  }
  if (n === 0) return { text: '<h3>🧹 Sweep preview</h3><p>Tidak ada token non-sniper dengan saldo di wallet manapun. Bersih ✨</p>', items: [], dangerous };
  const warn = dangerous.length
    ? `<p>⚠️ <b>MENGUASAI POOL</b>: ${dangerous.join(', ')}<br><i>Jual token ini menguras mayoritas isi pool — pastikan memang mau.</i></p>`
    : '';
  return {
    text: [
      `<h3>🧹 Sweep preview</h3>`,
      `<p>${n} token, total ≈ <b>${fmtEth(total).slice(0, 9)} ETH</b>:</p>`,
      `<ul>${lines.map((l) => `<li>${l}</li>`).join('')}</ul>`,
      warn,
    ].filter(Boolean).join('\n'),
    items,
    dangerous,
  };
}

async function sweepExecute(items) {
  // items come from sweepPreview: {token, symbol, walletIndex} — each token
  // is sold FROM THE WALLET HOLDING IT (wallet #1 or #2), not always slot 1.
  // Double-guard (recomputed HERE, not from the preview's snapshot): a buy
  // or exit may have landed between preview and the user's confirm tap.
  const state = readState();
  const sniperAll = new Set((state.positions ?? []).map((p) => String(p.token).toLowerCase()));
  const out = [];
  for (const it of items) {
    const t = it.token;
    const sym = it.symbol ?? t.slice(0, 6);
    if (SWEEP_NEVER_SELL.has(String(t).toLowerCase())) continue; // guard #1 — jangan pernah dijual
    if (sniperAll.has(String(t).toLowerCase())) continue; // guard #2 — pernah dibeli sniper, status apapun
    try {
      const r = await execSell(t, it.walletIndex ?? 1, sym);
      if (!r) continue; // saldo 0 / sudah terjual
      out.push(formatSellResult(r));
      console.log(`[bot] sweep $${sym} (slot #${it.walletIndex ?? 1}): ok (tx ${r.txHash})`);
    } catch (e) {
      out.push(`❌ $${escapeHtml(sym)}: ${escapeHtml(e.message.slice(0, 80))}`);
      console.log(`[bot] sweep $${sym}: ${e.message}`);
    }
    await sleep(800);
  }
  return out.length ? out.join('\n') : 'Tidak ada yang terjual (semua saldo kosong).';
}

// ---------- dispatch ----------
async function onMessage(text, msgId) {
  if (text === '📊 Status') return sendCard(await statusHtml(), { markup: { inline_keyboard: [[{ text: '🔄 Refresh', callback_data: 'refresh' }]] }, replyTo: msgId });
  if (text === '📦 Posisi Open') return sendCard(await openHtml(), { markup: { inline_keyboard: [[{ text: '💸 Jual posisi…', callback_data: 'sellmenu' }]] }, replyTo: msgId });
  if (text === '💰 PnL') return sendCard(await pnlHtml(), { replyTo: msgId });
  if (text === '👛 Wallet') return sendCard(await walletHtml(), { replyTo: msgId });
  if (text === '⏸ Sniper') {
    const cfg = JSON.parse(readFileSync(guardConfigPath, 'utf8'));
    if (cfg.enabled) {
      return sendCard('<h3>⏸ Pause sniper jaga?</h3><p>Tidak akan ada buy baru mulai scan berikutnya.<br><i>(posisi open tetap diurus exit logic)</i></p>', { markup: { inline_keyboard: [[{ text: '⏸ Ya, pause', callback_data: 'pause:yes', style: 'danger' }, { text: '❌ Batal', callback_data: 'noop' }]] }, replyTo: msgId });
    }
    return sendCard('<h3>▶️ Resume sniper?</h3><p>Sniper sedang <b>PAUSED</b>.</p>', { markup: { inline_keyboard: [[{ text: '▶️ Ya, resume', callback_data: 'resume:yes', style: 'success' }, { text: '❌ Batal', callback_data: 'noop' }]] }, replyTo: msgId });
  }
  if (text === '🧹 Sweep') {
    const prev = await sweepPreview();
    const row = prev.items.length ? [{ text: prev.dangerous.length ? '⚠️ Jual semua' : '✅ Jual semua', callback_data: 'sweep:yes', style: 'danger' }, { text: '❌ Batal', callback_data: 'noop' }] : undefined;
    return sendCard(prev.text, { markup: row ? { inline_keyboard: [row] } : undefined, replyTo: msgId });
  }
  return sendCard('<p>Ketuk tombol di bawah 👇</p>', { markup: REPLY_KEYBOARD, replyTo: msgId });
}

async function onCallback(cq) {
  try { await api('answerCallbackQuery', { callback_query_id: cq.id }); } catch { /* query could be expired — still process the action */ }
  const data = cq.data ?? '';
  const msg = cq.message;
  await typing();
  try {
    if (data === 'refresh') {
      return await editCard(msg.message_id, await statusHtml(), { inline_keyboard: [[{ text: '🔄 Refresh', callback_data: 'refresh' }]] });
    }
    if (data === 'sellmenu') {
      const state = readState();
      const open = (state.positions ?? []).filter((p) => p.status === 'open');
      if (open.length === 0) return await editCard(msg.message_id, '<h3>📦 Posisi Open</h3><p>Tidak ada posisi open.</p>');
      const rows = [];
      for (let i = 0; i < open.length; i += 2) {
        rows.push(open.slice(i, i + 2).map((p) => ({ text: `💸 $${p.symbol ?? p.token.slice(0, 6)}`, callback_data: `sellpick:${p.token}:${p.walletIndex ?? 1}` })));
      }
      rows.push([{ text: '❌ Batal', callback_data: 'noop' }]);
      return await editCard(msg.message_id, '<h3>💸 Force sell</h3><p>Pilih posisi yang mau dijual 100%:</p>', { inline_keyboard: rows });
    }
    // Force sell is two taps now (Chi, 2026-11-15): picking a position only
    // shows a confirm card — the old one-tap sell fired a 100% sale on a
    // mis-tap, while the header promised every action a Ya/Batal confirm.
    if (data.startsWith('sellpick:')) {
      const [, token, wIdx] = data.split(':');
      const state = readState();
      const pos = (state.positions ?? []).find((p) => p.token.toLowerCase() === token.toLowerCase() && p.status === 'open' && (p.walletIndex ?? 1) === Number(wIdx));
      if (!pos) return await editCard(msg.message_id, '<p>Posisi sudah tidak open.</p>');
      return await editCard(msg.message_id, `<h3>💸 Force sell?</h3><p>Jual 100% <b>$${escapeHtml(pos.symbol ?? token)}</b> sekarang? Ini melewati exit logic sniper (TP/SL/progress).</p>`, { inline_keyboard: [[{ text: '✅ Ya, jual 100%', callback_data: `sell:${token}:${wIdx}`, style: 'danger' }, { text: '❌ Batal', callback_data: 'noop' }]] });
    }
    if (data.startsWith('sell:')) {
      const [, token, wIdx] = data.split(':');
      const state = readState();
      const pos = (state.positions ?? []).find((p) => p.token.toLowerCase() === token.toLowerCase() && p.status === 'open' && (p.walletIndex ?? 1) === Number(wIdx));
      if (!pos) return await editCard(msg.message_id, '<p>Posisi sudah tidak open.</p>');
      await editCard(msg.message_id, `<p>⏳ Menjual <b>$${escapeHtml(pos.symbol ?? token)}</b>…</p>`);
      const r = await execSell(token, Number(wIdx), pos.symbol ?? token);
      // Recheck state AFTER the sell (the exit loop may have raced us) and
      // record the REAL nativeOut/gas so the P&L ledger stays honest.
      const fresh = readState();
      const fp = (fresh.positions ?? []).find((p) => p.token.toLowerCase() === token.toLowerCase() && p.status === 'open' && (p.walletIndex ?? 1) === Number(wIdx));
      const entry = { tx: r.txHash, atMs: Date.now(), type: 'manual-telegram', fractionBps: 10000, nativeOutWei: r.nativeOutWei.toString(), gasWei: r.gasWei.toString() };
      if (fp) {
        recordManualSell({ token, walletIndex: Number(wIdx), txHash: r.txHash, nativeOutWei: r.nativeOutWei, gasWei: r.gasWei });
        scheduleSellVerify(token, Number(wIdx), entry);
      }
      await react(msg.message_id, '🎉');
      return await sendCard(formatSellResult(r), { effect: EFFECT_CONFETTI, replyTo: msg.message_id });
    }
    if (data === 'pause:yes' || data === 'resume:yes') {
      const cfg = JSON.parse(readFileSync(guardConfigPath, 'utf8'));
      cfg.enabled = data === 'resume:yes';
      const errors = validateSniperConfig(cfg);
      if (errors.length > 0) throw new Error(`config invalid: ${errors[0]}`);
      atomicSave(guardConfigPath, cfg);
      const html = cfg.enabled
        ? '<h3>▶️ Sniper RESUMED</h3><p>Buy baru mulai scan berikutnya.</p>'
        : '<h3>⏸ Sniper PAUSED</h3><p>Tidak ada buy baru mulai scan berikutnya.<br><i>(posisi open tetap diurus exit logic)</i></p>';
      return await editCard(msg.message_id, html);
    }
    if (data === 'sweep:yes') {
      await editCard(msg.message_id, '<p>🧹 Menjual semua token non-sniper… (bisa 1-2 menit)</p>');
      const prev = await sweepPreview();
      const result = await sweepExecute(prev.items);
      await react(msg.message_id, '🎉');
      return await sendCard(`<h3>🧹 Sweep selesai</h3>${result}`, { effect: EFFECT_CONFETTI, replyTo: msg.message_id });
    }
  } catch (e) {
    console.log(`[bot] callback ${data} error: ${e.message}`);
    try { await sendCard(`<h3>❌ Gagal</h3><p><code>${escapeHtml(e.message.slice(0, 140))}</code></p>`, { replyTo: msg.message_id }); } catch { /* ignore */ }
  }
}

// ---------- main loop ----------
export { statusHtml, openHtml, pnlHtml, walletHtml, sweepPreview, richToPlain, SWEEP_NEVER_SELL }; // smoke-test hooks (read-only)

async function main() {
  const me = await api('getMe');
  console.log(`[bot] @${me.username} siap — long-polling untuk chat ${CHAT}`);
  await sendCard('<h3>🤖 Bot kontrol siap</h3><p>Ketuk tombol di bawah 👇</p>', { markup: REPLY_KEYBOARD });
  // Flush any pending updates WITHOUT acting on them: an old inline
  // confirmation (e.g. a stale sweep/pause confirm) must never fire after a
  // restart. Just advance the offset past everything already queued.
  let offset = 0;
  for (;;) {
    const pending = await api('getUpdates', { timeout: 0, offset: offset || -1 });
    if (pending.length === 0) break;
    offset = pending[pending.length - 1].update_id + 1;
    console.log(`[bot] flush ${pending.length} update lama (tidak dieksekusi)`);
  }
  for (;;) {
    let updates = [];
    try {
      updates = await api('getUpdates', { timeout: 25, offset, allowed_updates: ['message', 'callback_query'] }, 40000);
    } catch (e) {
      console.log(`[bot] poll error: ${e.message} — retry 5s`);
      await sleep(5000);
      continue;
    }
    for (const u of updates) {
      offset = u.update_id + 1;
      if (u.message?.chat?.id === CHAT && u.message.text) {
        await typing();
        await onMessage(u.message.text.trim(), u.message.message_id).catch((e) => console.log(`[bot] message error: ${e.message}`));
      } else if (u.callback_query?.message?.chat?.id === CHAT) {
        await onCallback(u.callback_query).catch((e) => console.log(`[bot] callback error: ${e.message}`));
      }
    }
  }
}

// Only auto-run when executed directly (node scripts/telegram-bot.mjs);
// importing this module for smoke tests must NOT start the bot or send a
// greeting message.
const isMainScript = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMainScript) {
  main().catch((e) => { console.error(`[bot] fatal: ${e.message}`); process.exit(1); });
}
