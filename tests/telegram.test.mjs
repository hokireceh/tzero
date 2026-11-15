// Offline unit tests for the Telegram alert formatting (Bot API 10.4).
// User, 2026-11-12: alerts use parse_mode 'HTML' — dynamic text that comes
// from the launchpad (token symbols, mission names are user-generated)
// MUST be escaped, or a '<' in a name makes sendMessage fail to parse.
import assert from 'node:assert/strict';
import test from 'node:test';
import { escapeHtml, editMessageText, createThrottledSender } from '../src/telegram/notify.mjs';
import { formatBuyAlert, formatSellAlert } from '../src/telegram/alerts.mjs';
import { formatStatusCard, upsertStatusCard } from '../scripts/monitor.mjs';
import { SWEEP_NEVER_SELL } from '../scripts/telegram-bot.mjs';

test('telegram: escapeHtml escapes every HTML-sensitive character', () => {
  assert.equal(escapeHtml('A<B>&C"D\'E'), 'A&lt;B&gt;&amp;C&quot;D&#39;E');
  // Plain hex addresses and numbers pass through untouched.
  assert.equal(escapeHtml('0xAbCd1234'), '0xAbCd1234');
  assert.equal(escapeHtml(50), '50');
});

test('telegram: hostile token name cannot inject markup into an alert', () => {
  const evil = '$PEPE<script>alert(1)</script>';
  const alert = `🟢 <b>BOUGHT</b> 0.01 ETH of $${escapeHtml(evil)}`;
  assert.ok(!alert.includes('<script>'), 'raw <script> must not survive');
  assert.ok(alert.includes('&lt;script&gt;'), 'it must be escaped instead');
});

test('telegram: editMessageText validates inputs before any network call', async () => {
  // Bad message_id -> rejected offline (no fetch happens).
  await assert.rejects(
    editMessageText({ token: 't', chatId: 'c', messageId: 0, text: 'hi' }),
    /Invalid Telegram message_id/,
  );
  // Empty text -> rejected offline.
  await assert.rejects(
    editMessageText({ token: 't', chatId: 'c', messageId: 5, text: '' }),
    /1-4096 characters/,
  );
});

test('telegram: formatBuyAlert shows size, tier, wallet, progress, escaped symbol', () => {
  const text = formatBuyAlert({ symbol: 'OR667077', buyEth: '0.1', tier: 'jackpot', walletIndex: 1, progressBps: 500, txHash: '0xabc' });
  assert.ok(text.includes('<b>BOUGHT</b> 0.1 ETH [jackpot]'), 'size + tier');
  assert.ok(text.includes('$OR667077 (wallet #1) @ 5% progress'), 'wallet + progress');
  assert.ok(text.includes('<code>0xabc</code>'), 'tx hash');
  const evil = formatBuyAlert({ symbol: 'X<script>', buyEth: '0.05', tier: 'crew', walletIndex: 2, progressBps: null, txHash: '0xdef' });
  assert.ok(!evil.includes('<script>'), 'hostile symbol escaped');
  assert.ok(evil.includes('@ ? progress'), 'missing progress renders as ?');
});

test('telegram: formatSellAlert shows P&L only when the position closed', () => {
  const closed = formatSellAlert({ symbol: 'OR667077', actionType: 'progress-exit-curve', nativeOutEth: '0.1404', soldBps: 10000, status: 'closed', txHash: '0xabc', netEth: '0.040411166370068512' });
  assert.ok(closed.includes('progress exit → sold for 0.1404 ETH (100% sold'), 'label + proceeds');
  assert.ok(closed.includes('position CLOSED'), 'closed tag');
  assert.ok(closed.includes('net +0.0404 ETH'), 'final P&L shown');
  const partial = formatSellAlert({ symbol: 'OR667077', actionType: 'take-profit-curve', nativeOutEth: '0.07', soldBps: 5000, status: 'open', txHash: '0xabc', netEth: '-0.03' });
  assert.ok(partial.includes('take-profit → sold for 0.07 ETH (50% sold)'), 'partial sell');
  assert.ok(!partial.includes('net'), 'no misleading P&L on a partial sell');
  const loss = formatSellAlert({ symbol: 'OR18760', actionType: 'anomaly-sell-curve', nativeOutEth: '0.0271', soldBps: 10000, status: 'closed', txHash: '0xabc', netEth: '-0.047920399834873828' });
  assert.ok(loss.includes('net -0.0479 ETH'), 'negative P&L keeps its sign');
});

test('telegram: createThrottledSender spaces sends and survives a failure', async () => {
  const started = [];
  const fakeSend = async ({ text }) => {
    started.push(Date.now());
    if (text === 'boom') throw new Error('send failed');
    return { message_id: started.length };
  };
  const send = createThrottledSender(fakeSend, 50);
  const t0 = Date.now();
  const p1 = send({ text: 'one' });
  const p2 = send({ text: 'boom' });
  const p3 = send({ text: 'three' });
  const r1 = await p1;
  assert.equal(r1.message_id, 1);
  await assert.rejects(p2, /send failed/);
  const r3 = await p3;
  assert.equal(r3.message_id, 3, 'a failed send does not block the next one');
  assert.ok(started[1] - started[0] >= 45, 'second send waits the gap');
  assert.ok(started[2] - started[1] >= 45, 'third send waits the gap');
  assert.ok(Date.now() - t0 < 5000, 'whole burst stays fast');
});

test('telegram: upsertStatusCard skips the API call when the card text is unchanged', async () => {
  const state = { kingSymbol: 'BUZZ', liftoffs: 4628, statusMessage: null };
  const events = [];
  const text = formatStatusCard({ state, events, walletBalanceEth: '5.23' });
  assert.ok(text.includes('👑 King: $BUZZ'), 'king line');
  assert.ok(text.includes('🚀 Liftoffs: 4628'), 'liftoff line');
  assert.ok(text.includes('💰 Wallet #1: <b>5.23</b>'), 'balance line');
  assert.ok(!text.includes('updated'), 'no clock line — it would defeat the skip check');
  // Seed the exact text: the card must return without any network call.
  state.statusMessage = { chatId: '1', messageId: 99, text };
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error('must not fetch'); };
  try {
    await upsertStatusCard({ TELEGRAM_BOT_TOKEN: 'fake', TELEGRAM_CHAT_ID: '1' }, state, events, '5.23');
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(calls, 0, 'unchanged card makes zero API calls');
});

// Control bot (scripts/telegram-bot.mjs): sweep never-sell list + force-sell
// callback budget. The bot module imports cleanly offline (no network at
// import time; main() only runs when executed directly).
test('telegram bot: SWEEP_NEVER_SELL holds T0 + HYPE + CHIDOG', () => {
  assert.equal(SWEEP_NEVER_SELL.size, 3);
  assert.equal(SWEEP_NEVER_SELL.has('0x15522727f10ea666ebb4fd4c23b394580f10fed4'), true); // T0
  assert.equal(SWEEP_NEVER_SELL.has('0xc7f0f4daadd8ef5bb7cfa0fb8f92bdd8bc7f5047'), true); // HYPE
  assert.equal(SWEEP_NEVER_SELL.has('0x6946a22996980d3b374986b31a74a4db25cb7f40'), true); // CHIDOG
  assert.equal(SWEEP_NEVER_SELL.has('0xcd6ae05ed17913266cb8e09352fdf4dd3101f6af'), false); // CHIBADGER — sweepable
});

test('telegram bot: force-sell callback data stays within Telegram 64-byte limit', () => {
  // Must match the callback_data built in onCallback (sellmenu / sellpick /
  // sell) — Telegram rejects anything longer than 64 bytes.
  const token = '0xCd6Ae05Ed17913266cb8e09352fdf4DD3101F6aF';
  assert.ok(`sellpick:${token}:24`.length <= 64, 'sellpick fits');
  assert.ok(`sell:${token}:24`.length <= 64, 'sell fits');
});
