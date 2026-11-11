// Guard monitor for HYPE (user's own token, mission MSN-6976).
// READ-ONLY: checks on-chain progress + API mission state, never trades.
// Usage: node scripts/watch-hype.mjs
// Exit 0 + prints status. Alerts (for the cron to report) when:
//   - progress >= 8000 bps (80%, approaching graduation), or
//   - progress jumped >= 1000 bps since the last check, or
//   - the token graduated (progress >= 10000 — guard failed, report at once).
// State: state/hype-watch.json (last progress, last alert time).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getMission } from '../src/tzero/api.mjs';
import { getProvider, getProgressBps } from '../src/tzero/chain.mjs';

const TOKEN = '0xc7F0f4dAADD8Ef5bB7cfa0Fb8f92Bdd8BC7f5047';
const ALERT_BPS = 8000;
const JUMP_BPS = 1000;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const statePath = join(root, 'state', 'hype-watch.json');

function loadState() {
  if (!existsSync(statePath)) return { version: 1, lastProgressBps: null, lastAlertMs: 0 };
  return JSON.parse(readFileSync(statePath, 'utf8'));
}
function saveState(s) {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify(s, null, 2) + '\n');
}

const provider = getProvider();
const bps = Number(await getProgressBps(provider, TOKEN));
const state = loadState();
const prev = state.lastProgressBps;
const jump = prev === null ? 0 : bps - prev;

let mission = null;
try { mission = await getMission(TOKEN); } catch { /* API lag is fine; chain is authoritative */ }
const holders = mission?.mission?.holders ?? mission?.holders ?? null;
const trades = mission?.mission?.trades ?? mission?.trades ?? null;

const alerts = [];
if (bps >= 10000) alerts.push(`GRADUATED — HYPE hit ${bps} bps, guard failed`);
else if (bps >= ALERT_BPS) alerts.push(`HYPE progress ${bps} bps (>= ${ALERT_BPS} alert threshold) — brake-sell may be needed`);
else if (jump >= JUMP_BPS) alerts.push(`HYPE jumped +${jump} bps since last check (now ${bps} bps)`);

console.log(`HYPE progress: ${bps} bps (${(bps / 100).toFixed(2)}%)${prev !== null ? ` (was ${prev} bps, ${jump >= 0 ? '+' : ''}${jump})` : ''}${holders !== null ? ` | holders: ${holders}` : ''}${trades !== null && trades !== undefined ? ` | trades: ${typeof trades === 'number' ? trades : (trades.length ?? '?')}` : ''}`);
if (alerts.length) console.log('ALERT: ' + alerts.join(' | '));
else console.log('No alert — well below graduation.');

state.lastProgressBps = bps;
if (alerts.length) state.lastAlertMs = Date.now();
saveState(state);
