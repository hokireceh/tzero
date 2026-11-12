// Monitor runner — READ-ONLY, one-shot, stateful, idempotent.
// Usage: node scripts/monitor.mjs [--json]
// Checks /api/home + /api/feed + /api/points/stats (+ wallet test-ETH
// balance when TZERO_WALLET_ADDRESS is set in .env), compares with
// state/monitor-state.json, and prints the events that are NEW since the
// last run. Running it twice with no changes prints no events.
// Events: new-near-liftoff (>= threshold, first seen), king-changed,
// liftoff-count-increased, wallet-balance-changed (only when it moves).
// If TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID are set in .env, events are
// also sent via Telegram (best effort; failures are logged, never fatal).
// Exit code is always 0 on a completed check; failures throw (non-zero).
import { ethers } from 'ethers';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getProvider } from '../src/tzero/chain.mjs';
import { CONTRACTS, POLL_INTERVAL_S, RPC_URL } from '../src/tzero/config.mjs';
import { loadEnv } from '../src/tzero/env.mjs';
import { pollOnce } from '../src/tzero/liftoff.mjs';
import { getPointsStats } from '../src/tzero/points.mjs';
import { sendMessage, editMessageText, escapeHtml } from '../src/telegram/notify.mjs';

export const STATE_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'state', 'monitor-state.json');
export const DEFAULT_THRESHOLD = 95;

export function loadState(path = STATE_PATH) {
  if (!existsSync(path)) return { seenNear: {}, kingToken: null, kingSymbol: null, liftoffs: null, walletBalanceEth: null, totalPoints: null, lastRun: null, statusMessage: null };
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { seenNear: {}, kingToken: null, kingSymbol: null, liftoffs: null, walletBalanceEth: null, totalPoints: null, lastRun: null, statusMessage: null };
  }
}

export function saveState(state, path = STATE_PATH) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
}

/** Pure diff: given the previous state and a fresh round, list new events. */
export function diffEvents(prev, round, points) {
  const events = [];
  for (const mission of round.near) {
    if (!prev.seenNear[mission.token]) {
      events.push({ type: 'new-near-liftoff', ...mission });
    }
  }
  if (round.kingChange) {
    events.push({ type: 'king-changed', from: round.kingChange.previous?.symbol ?? null, to: round.kingChange.current.symbol });
  }
  const liftoffs = round.stats?.liftoffs;
  if (typeof liftoffs === 'number' && prev.liftoffs != null && liftoffs > prev.liftoffs) {
    events.push({ type: 'liftoff-count-increased', from: prev.liftoffs, to: liftoffs });
  }
  if (points && typeof points.totalPoints === 'number' && prev.totalPoints != null && points.totalPoints !== prev.totalPoints) {
    events.push({ type: 'points-snapshot', totalPoints: points.totalPoints, wallets: points.wallets, eligibleWallets: points.eligibleWallets });
  }
  return events;
}

/** HTML-formatted for Telegram parse_mode 'HTML' (Bot API 10.4). Dynamic
 * text (symbol/name are user-generated on the launchpad) is escaped. */
export function formatEvent(event) {
  const esc = escapeHtml;
  switch (event.type) {
    case 'new-near-liftoff':
      return `🗼 <b>Near liftoff</b>: $${esc(event.symbol)} (${esc(event.name)}) at <b>${event.progressPercent}%</b> — <code>${esc(event.token)}</code>`;
    case 'king-changed':
      return `👑 <b>King of the pad</b>: $${esc(event.from ?? 'none')} → $${esc(event.to)}`;
    case 'liftoff-count-increased':
      return `🚀 <b>Liftoffs</b>: ${event.from} → ${event.to}`;
    case 'points-snapshot':
      return `⭐ <b>Points</b>: ${event.totalPoints} total (${event.wallets} wallets, ${event.eligibleWallets} eligible)`;
    case 'wallet-balance-changed':
      return `💰 <b>Wallet #1 balance</b>: ${event.from} → <b>${event.to}</b> ETH`;
    default:
      return esc(JSON.stringify(event));
  }
}

/** Pure: the status card text (no timestamp line — Telegram already shows
 * when the message was last edited, and a clock line would make the text
 * differ on every run, defeating the skip-unchanged check below). */
export function formatStatusCard({ state, events, walletBalanceEth }) {
  const lines = ['🛰 <b>Tzero monitor</b>'];
  if (events.length > 0) {
    lines.push('<b>Baru:</b>');
    for (const event of events) lines.push(`• ${formatEvent(event)}`);
  }
  const king = state.kingSymbol ? `$${escapeHtml(state.kingSymbol)}` : 'none';
  lines.push(`👑 King: ${king}`);
  lines.push(`🚀 Liftoffs: ${state.liftoffs ?? '—'}`);
  if (walletBalanceEth != null) lines.push(`💰 Wallet #1: <b>${walletBalanceEth}</b> test ETH`);
  return lines.join('\n');
}

/** ONE status card per chat: send once, then editMessageText on every run
 * (user, 2026-11-12: no new-message spam). Falls back to a fresh send when
 * the old card is gone (deleted, or too old to edit). Skips the API call
 * entirely when the text is unchanged since the last card (fix, 2026-11-13:
 * the old code edited on every run even with nothing new). Never fatal. */
export async function upsertStatusCard(env, state, events, walletBalanceEth) {
  const creds = { token: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID };
  const text = formatStatusCard({ state, events, walletBalanceEth });

  const saved = state.statusMessage;
  if (saved?.messageId) {
    if (saved.text === text) return; // unchanged — no API call at all
    try {
      await editMessageText({ ...creds, messageId: saved.messageId, text });
      state.statusMessage = { ...saved, text };
      return;
    } catch (err) {
      if (/message is not modified/i.test(err.message)) {
        state.statusMessage = { ...saved, text };
        return;
      }
      // eslint-disable-next-line no-console
      console.log(`  [telegram] edit failed (${err.message}) — sending a new card.`);
    }
  }
  const sent = await sendMessage({ ...creds, text });
  state.statusMessage = { chatId: String(creds.chatId), messageId: sent.message_id, text };
  // eslint-disable-next-line no-console
  console.log(`  [telegram] status card sent (message_id ${sent.message_id}).`);
}

export async function runMonitor({ thresholdPercent = DEFAULT_THRESHOLD, statePath = STATE_PATH } = {}) {
  const env = loadEnv();
  const prev = loadState(statePath);
  const round = await pollOnce({
    thresholdPercent,
    previousKing: prev.kingToken ? { token: prev.kingToken, symbol: prev.kingSymbol } : null,
  });
  const points = await getPointsStats().catch(() => null);
  const events = diffEvents(prev, round, points);

  let walletBalanceEth = prev.walletBalanceEth;
  if (env.TZERO_WALLET_ADDRESS) {
    try {
      const balance = await getProvider(RPC_URL).getBalance(env.TZERO_WALLET_ADDRESS);
      walletBalanceEth = ethers.formatEther(balance);
      if (prev.walletBalanceEth !== null && walletBalanceEth !== prev.walletBalanceEth) {
        events.push({ type: 'wallet-balance-changed', from: prev.walletBalanceEth, to: walletBalanceEth });
      }
    } catch {
      // Balance read is best effort; a failed read must not fail the check.
    }
  }

  const next = {
    seenNear: { ...prev.seenNear },
    kingToken: round.home.king?.token ?? prev.kingToken,
    kingSymbol: round.home.king?.symbol ?? prev.kingSymbol,
    liftoffs: round.stats?.liftoffs ?? prev.liftoffs,
    walletBalanceEth,
    totalPoints: points?.totalPoints ?? prev.totalPoints ?? null,
    lastRun: new Date().toISOString(),
  };
  for (const mission of round.near) {
    next.seenNear[mission.token] = {
      symbol: mission.symbol,
      name: mission.name,
      firstSeen: prev.seenNear[mission.token]?.firstSeen ?? next.lastRun,
      lastProgressPercent: mission.progressPercent,
    };
  }
  // Optional Telegram delivery — ONE live status card, edited in place
  // (user, 2026-11-12: "pakai place to edit, jangan spam pesan baru").
  // Discrete trade alerts live in the sniper; the monitor only maintains
  // this single card. Best effort, never fatal.
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    try {
      await upsertStatusCard(env, next, events, walletBalanceEth);
    } catch (err) {
      // Card delivery must never fail the monitor run.
      // eslint-disable-next-line no-console
      console.log(`  [telegram] status card failed: ${err.message}`);
    }
  }
  saveState(next, statePath);

  return {
    events,
    summary: {
      missionsLaunched: round.stats?.missionsLaunched,
      liveMissions: round.stats?.liveMissions,
      liftoffs: round.stats?.liftoffs,
      nearLiftoffCount: round.near.length,
      feedItems: round.feedItems,
      walletBalanceEth,
      pollIntervalSFloor: POLL_INTERVAL_S.home,
      contractsChecked: Object.keys(CONTRACTS).length,
    },
  };
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const asJson = process.argv.includes('--json');
  const result = await runMonitor();
  if (asJson) {
    // eslint-disable-next-line no-console
    console.log(JSON.stringify(result, null, 2));
  } else {
    if (result.events.length === 0) {
      // eslint-disable-next-line no-console
      console.log('No new events since the last run.');
    } else {
      for (const event of result.events) {
        // eslint-disable-next-line no-console
        console.log(`- ${formatEvent(event)}`);
      }
    }
    // eslint-disable-next-line no-console
    console.log(
      `Summary: ${result.summary.missionsLaunched} launched, ${result.summary.liveMissions} live, ` +
        `${result.summary.liftoffs} liftoffs, ${result.summary.nearLiftoffCount} near liftoff` +
        (result.summary.walletBalanceEth != null ? `, wallet ${result.summary.walletBalanceEth} test ETH` : ''),
    );
  }
}
