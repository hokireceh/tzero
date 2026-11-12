// Offline unit tests for the Telegram alert formatting (Bot API 10.4).
// User, 2026-11-12: alerts use parse_mode 'HTML' — dynamic text that comes
// from the launchpad (token symbols, mission names are user-generated)
// MUST be escaped, or a '<' in a name makes sendMessage fail to parse.
import assert from 'node:assert/strict';
import test from 'node:test';
import { escapeHtml } from '../src/telegram/notify.mjs';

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
