// Offline unit tests for the Telegram alert formatting (Bot API 10.4).
// User, 2026-11-12: alerts use parse_mode 'HTML' — dynamic text that comes
// from the launchpad (token symbols, mission names are user-generated)
// MUST be escaped, or a '<' in a name makes sendMessage fail to parse.
import assert from 'node:assert/strict';
import test from 'node:test';
import { escapeHtml, editMessageText } from '../src/telegram/notify.mjs';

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
