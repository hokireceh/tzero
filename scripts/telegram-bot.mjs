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
  getProvider, erc20, getCurve, quoteSell, quoteSellFromReserves, getProgressBps,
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const fmtEth = (v) => ethers.formatEther(v);
const eth4 = (v) => Number(ethers.formatEther(v)).toFixed(4); // ringkas, 4 desimal

async function api(method, params = {}) {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(`${API}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
      });
      const j = await res.json();
      if (!j.ok) throw new Error(`${method}: ${j.description ?? res.status}`);
      return j.result;
    } catch (e) {
      last = e;
      await sleep(1200 * (i + 1));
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

// ---------- renderers ----------
async function statusText() {
  const state = readState();
  const s = summarizePnl(state.positions);
  const today = dailyRealizedNetWei({ positions: state.positions });
  const slots = listWalletSlots(env);
  const balLines = [];
  for (const sl of slots) {
    try {
      const bal = await provider.getBalance(sl.address);
      const openN = (state.positions ?? []).filter((p) => p.status === 'open' && (p.walletIndex ?? 1) === sl.index).length;
      balLines.push(`• #${sl.index} ${short(sl.address)} — <b>${fmtEth(bal).slice(0, 8)} ETH</b>${openN ? ` (${openN} open)` : ''}`);
    } catch { balLines.push(`• #${sl.index} ${short(sl.address)} — saldo gagal`); }
  }
  const cfg = JSON.parse(readFileSync(guardConfigPath, 'utf8'));
  return [
    `📊 <b>Status Sniper Jaga</b> (${new Date().toISOString().slice(11, 19)} UTC)`,
    `Net total: <b>${s.netEth.startsWith('-') ? '🔴' : '🟢'} ${eth4(s.netWei)} ETH</b> (${s.closed} closed, ${s.open} open)`,
    `Realized hari ini: <b>${eth4(today)} ETH</b>`,
    `Buy hari ini: ${state.buysToday ?? 0} | sniper: ${cfg.enabled ? '🟢 <b>ON</b>' : '⏸ <b>PAUSED</b>'}`,
    '<b>Wallet:</b>',
    ...balLines,
  ].join('\n');
}

async function openText() {
  const state = readState();
  const open = (state.positions ?? []).filter((p) => p.status === 'open');
  if (open.length === 0) return '📦 Tidak ada posisi open.';
  const lines = [];
  let unreal = 0n, costTotal = 0n, unrealNet = 0n, known = 0;
  for (const p of open) {
    let val = null;
    try {
      const bal = await erc20(p.token, provider).balanceOf(signerOf(p.walletIndex).address);
      if (bal > 0n) val = (await sellValueWei(p.token, bal)).quote;
    } catch { /* quote gagal — tampilkan tanpa nilai */ }
    const ageMin = Math.round((Date.now() - (p.boughtAtMs ?? 0)) / 60000);
    let prog = '';
    try { prog = ` | progress ${Math.round(Number(await getProgressBps(provider, p.token)) / 100)}%`; } catch { /* ignore */ }
    // Estimasi PnL unrealized: nilai jual bruto sekarang minus biaya beli
    // (buy + gas). Sell gas (~0.000001 ETH) diabaikan — arah tren yang penting.
    const costWei = BigInt(p.buyEthWei ?? '0') + BigInt(p.buyGasWei ?? '0');
    let pnl = '';
    if (val !== null) {
      const net = val - costWei;
      unreal += val; costTotal += costWei; unrealNet += net; known += 1;
      const pct = costWei > 0n ? ` (${(Number(ethers.formatEther(net)) / Number(ethers.formatEther(costWei)) * 100).toFixed(1)}%)` : '';
      pnl = ` | ${net < 0n ? '🔴' : '🟢'} est. PnL <b>${net < 0n ? '' : '+'}${fmtEth(net).slice(0, 8)} ETH</b>${pct}`;
    }
    lines.push(`• <b>$${escapeHtml(p.symbol ?? p.token.slice(0, 8))}</b> ${ageMin}m${prog} | ${val === null ? 'nilai n/a' : `nilai ${fmtEth(val).slice(0, 8)} ETH`}${pnl} | slot ${p.walletIndex ?? 1}`);
  }
  const totalPct = costTotal > 0n ? ` (${(Number(ethers.formatEther(unrealNet)) / Number(ethers.formatEther(costTotal)) * 100).toFixed(1)}%)` : '';
  return [
    `📦 <b>${open.length} posisi open</b> — nilai ≈ <b>${fmtEth(unreal).slice(0, 9)} ETH</b>`,
    `Est. PnL gabungan${known < open.length ? ` (${known}/${open.length} terquote)` : ''}: <b>${unrealNet < 0n ? '🔴' : '🟢'} ${unrealNet < 0n ? '' : '+'}${fmtEth(unrealNet).slice(0, 9)} ETH</b>${totalPct}`,
    ...lines,
    '',
    'Ketuk <b>💸 Jual posisi</b> di bawah untuk force sell.',
  ].join('\n');
}

async function pnlText() {
  const state = readState();
  const s = summarizePnl(state.positions);
  const days = [];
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
    days.push(`• ${dayStr}: ${n} posisi, net <b>${eth4(net)} ETH</b>`);
  }
  const spentOf = (p) => BigInt(p.buyEthWei ?? '0') + BigInt(p.buyGasWei ?? '0');
  const recvOf = (p) => (p.sells ?? []).reduce((x, sl) => x + BigInt(sl.nativeOutWei ?? '0'), 0n);
  const netOfWei = (p) => recvOf(p) - spentOf(p); // received minus spent (BigInt)
  const sorted = [...(state.positions ?? [])].sort((a, b) => (netOfWei(a) < netOfWei(b) ? 1 : -1)); // paling untung dulu
  const best = sorted[0], worst = sorted[sorted.length - 1];
  const netOf = (p) => eth4(netOfWei(p));
  return [
    '💰 <b>PnL Sniper Jaga</b>',
    `Total: beli <b>${fmtEth(s.spentWei).slice(0, 8)}</b> → terima <b>${fmtEth(s.receivedWei).slice(0, 8)}</b> | net <b>${eth4(s.netWei)} ETH</b>`,
    ...days,
    best && worst ? `🏆 Terbaik: $${escapeHtml(best.symbol ?? '?')} ${netOf(best)} | 💀 Terburuk: $${escapeHtml(worst.symbol ?? '?')} ${netOf(worst)}` : '',
  ].filter(Boolean).join('\n');
}

async function walletText() {
  const state = readState();
  const slots = listWalletSlots(env);
  const lines = [];
  for (const sl of slots) {
    const bal = await provider.getBalance(sl.address);
    const held = (state.positions ?? []).filter((p) => p.status === 'open' && (p.walletIndex ?? 1) === sl.index)
      .map((p) => `$${p.symbol ?? p.token.slice(0, 6)}`).join(', ');
    lines.push(`• <b>#${sl.index}</b> <code>${sl.address}</code>\n   ${fmtEth(bal).slice(0, 9)} ETH${held ? ` | pegang: ${escapeHtml(held)}` : ''}`);
  }
  return ['👛 <b>Saldo Wallet</b>', ...lines].join('\n');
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
  return `✅ <b>$${escapeHtml(r.label)}</b> dijual → <b>+${fmtEth(r.deltaWei).slice(0, 9)} ETH</b> masuk wallet (net gas; bruto ${fmtEth(r.nativeOutWei).slice(0, 9)}, gas ${fmtEth(r.gasWei).slice(0, 7)})\ntx <code>${r.txHash}</code>`;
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
  // /api/points/{address} (last ~20 actions each) + on-chain balance check,
  // skipping open sniper positions (the exit logic owns those).
  const state = readState();
  const lines = [], items = [];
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
      const openPos = (state.positions ?? []).find((p) => p.status === 'open' && p.token.toLowerCase() === t);
      if (openPos) continue; // posisi sniper open — milik exit logic
      let bal;
      try { bal = await erc20(t, provider).balanceOf(sl.address); } catch { continue; }
      if (bal === 0n) continue;
      try {
        const { quote } = await sellValueWei(t, bal);
        lines.push(`• $${escapeHtml(sym)} (slot #${sl.index}) → ${fmtEth(quote).slice(0, 8)} ETH`);
        items.push({ token: t, symbol: sym, walletIndex: sl.index });
        total += quote;
        n += 1;
      } catch { lines.push(`• $${escapeHtml(sym)} (slot #${sl.index}) → quote gagal (skip)`); }
    }
  }
  if (n === 0) return { text: '🧹 Tidak ada token non-sniper dengan saldo di wallet manapun. Bersih ✨', items: [] };
  return { text: [`🧹 <b>Sweep preview</b> — ${n} token, total ≈ <b>${fmtEth(total).slice(0, 9)} ETH</b>:`, ...lines].join('\n'), items };
}

async function sweepExecute(items) {
  // items come from sweepPreview: {token, symbol, walletIndex} — each token
  // is sold FROM THE WALLET HOLDING IT (wallet #1 or #2), not always slot 1.
  const state = readState();
  const out = [];
  for (const it of items) {
    const t = it.token;
    const sym = it.symbol ?? t.slice(0, 6);
    const openPos = (state.positions ?? []).find((p) => p.status === 'open' && p.token.toLowerCase() === String(t).toLowerCase());
    if (openPos) continue; // sama seperti preview — konsisten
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
  if (text === '📊 Status') return api('sendMessage', { ...MARKUP, chat_id: CHAT, text: await statusText(), reply_markup: { inline_keyboard: [[{ text: '🔄 Refresh', callback_data: 'refresh' }]] } });
  if (text === '📦 Posisi Open') return api('sendMessage', { ...MARKUP, chat_id: CHAT, text: await openText(), reply_markup: { inline_keyboard: [[{ text: '💸 Jual posisi…', callback_data: 'sellmenu' }]] } });
  if (text === '💰 PnL') return api('sendMessage', { ...MARKUP, chat_id: CHAT, text: await pnlText() });
  if (text === '👛 Wallet') return api('sendMessage', { ...MARKUP, chat_id: CHAT, text: await walletText() });
  if (text === '⏸ Sniper') {
    const cfg = JSON.parse(readFileSync(guardConfigPath, 'utf8'));
    if (cfg.enabled) {
      return api('sendMessage', { ...MARKUP, chat_id: CHAT, text: '⏸ Pause sniper jaga? Tidak akan ada buy baru mulai scan berikutnya.\n<i>(posisi open tetap diurus exit logic)</i>', reply_markup: { inline_keyboard: [[{ text: '⏸ Ya, pause', callback_data: 'pause:yes' }, { text: '❌ Batal', callback_data: 'noop' }]] } });
    }
    return api('sendMessage', { ...MARKUP, chat_id: CHAT, text: ' Sniper sedang <b>PAUSED</b>. Resume sekarang?', reply_markup: { inline_keyboard: [[{ text: '▶️ Ya, resume', callback_data: 'resume:yes' }, { text: '❌ Batal', callback_data: 'noop' }]] } });
  }
  if (text === '🧹 Sweep') {
    const prev = await sweepPreview();
    return api('sendMessage', { ...MARKUP, chat_id: CHAT, text: prev.text, reply_markup: prev.items.length ? { inline_keyboard: [[{ text: '✅ Jual semua', callback_data: 'sweep:yes' }, { text: '❌ Batal', callback_data: 'noop' }]] } : undefined });
  }
  return api('sendMessage', { ...MARKUP, chat_id: CHAT, text: 'Ketuk tombol di bawah 👇', reply_markup: REPLY_KEYBOARD });
}

async function onCallback(cq) {
  try { await api('answerCallbackQuery', { callback_query_id: cq.id }); } catch { /* query could be expired — still process the action */ }
  const data = cq.data ?? '';
  const msg = cq.message;
  try {
    if (data === 'refresh') {
      return await api('editMessageText', { ...MARKUP, chat_id: CHAT, message_id: msg.message_id, text: await statusText(), reply_markup: { inline_keyboard: [[{ text: '🔄 Refresh', callback_data: 'refresh' }]] } });
    }
    if (data === 'sellmenu') {
      const state = readState();
      const open = (state.positions ?? []).filter((p) => p.status === 'open');
      if (open.length === 0) return await api('editMessageText', { ...MARKUP, chat_id: CHAT, message_id: msg.message_id, text: '📦 Tidak ada posisi open.' });
      const rows = [];
      for (let i = 0; i < open.length; i += 2) {
        rows.push(open.slice(i, i + 2).map((p) => ({ text: `💸 $${p.symbol ?? p.token.slice(0, 6)}`, callback_data: `sell:${p.token}:${p.walletIndex ?? 1}` })));
      }
      rows.push([{ text: '❌ Batal', callback_data: 'noop' }]);
      return await api('editMessageText', { ...MARKUP, chat_id: CHAT, message_id: msg.message_id, text: 'Pilih posisi yang mau dijual 100%:', reply_markup: { inline_keyboard: rows } });
    }
    if (data.startsWith('sell:')) {
      const [, token, wIdx] = data.split(':');
      const state = readState();
      const pos = (state.positions ?? []).find((p) => p.token.toLowerCase() === token.toLowerCase() && p.status === 'open' && (p.walletIndex ?? 1) === Number(wIdx));
      if (!pos) return await api('editMessageText', { ...MARKUP, chat_id: CHAT, message_id: msg.message_id, text: 'Posisi sudah tidak open.' });
      await api('editMessageText', { ...MARKUP, chat_id: CHAT, message_id: msg.message_id, text: `⏳ Menjual $${escapeHtml(pos.symbol ?? token)}…` });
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
      return await api('sendMessage', { ...MARKUP, chat_id: CHAT, text: formatSellResult(r) });
    }
    if (data === 'pause:yes' || data === 'resume:yes') {
      const cfg = JSON.parse(readFileSync(guardConfigPath, 'utf8'));
      cfg.enabled = data === 'resume:yes';
      const errors = validateSniperConfig(cfg);
      if (errors.length > 0) throw new Error(`config invalid: ${errors[0]}`);
      atomicSave(guardConfigPath, cfg);
      return await api('editMessageText', { ...MARKUP, chat_id: CHAT, message_id: msg.message_id, text: cfg.enabled ? '▶️ Sniper <b>RESUMED</b> — buy baru mulai scan berikutnya.' : '⏸ Sniper <b>PAUSED</b> — tidak ada buy baru mulai scan berikutnya.\n<i>(posisi open tetap diurus exit logic)</i>' });
    }
    if (data === 'sweep:yes') {
      await api('editMessageText', { ...MARKUP, chat_id: CHAT, message_id: msg.message_id, text: '🧹 Menjual semua token non-sniper… (bisa 1-2 menit)' });
      const prev = await sweepPreview();
      const result = await sweepExecute(prev.items);
      return await api('sendMessage', { ...MARKUP, chat_id: CHAT, text: `🧹 <b>Sweep selesai</b>\n${result}` });
    }
  } catch (e) {
    console.log(`[bot] callback ${data} error: ${e.message}`);
    try { await api('sendMessage', { ...MARKUP, chat_id: CHAT, text: `❌ Gagal: ${escapeHtml(e.message.slice(0, 140))}` }); } catch { /* ignore */ }
  }
}

// ---------- main loop ----------
export { statusText, openText, pnlText, walletText, sweepPreview }; // smoke-test hooks (read-only)

async function main() {
  const me = await api('getMe');
  console.log(`[bot] @${me.username} siap — long-polling untuk chat ${CHAT}`);
  await api('sendMessage', { ...MARKUP, chat_id: CHAT, text: '🤖 <b>Bot kontrol siap.</b> Ketuk tombol di bawah 👇', reply_markup: REPLY_KEYBOARD });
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
      updates = await api('getUpdates', { timeout: 25, offset, allowed_updates: ['message', 'callback_query'] });
    } catch (e) {
      console.log(`[bot] poll error: ${e.message} — retry 5s`);
      await sleep(5000);
      continue;
    }
    for (const u of updates) {
      offset = u.update_id + 1;
      if (u.message?.chat?.id === CHAT && u.message.text) {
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
