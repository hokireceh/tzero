// GB auto-start — starts queued token missions when the maximize loop
// allows it (see shouldAutoStart in src/tzero/gb.mjs). Up to
// maxConcurrentBacking missions may back at once (user, 2026-11-12:
// 3 in parallel, 6 wallets each — 6x3=18, the other 2 rotate in).
// The token drafts live in state/gb-queue.json (name/symbol/metadata URI,
// prepared in advance: image generated + uploaded + metadata uploaded).
// Token names/symbols are the user's call by delegation: the user said
// "atur aja full otomatis maximalkan" (2026-11-11) for a 48-hour run;
// the queue was prepared by Chi under that delegation.
// ROLLING WINDOW (user, 2026-11-14: maximize daily, no more 1x24
// windows): when the auto window has expired but the queue still has
// drafts, this script rolls autoUntilMs forward 24h and persists it,
// so the loop keeps running day after day. A missing autoUntilMs is
// never invented, and an empty queue never triggers a roll.
//
// Usage:
//   node scripts/gb-autostart.mjs [--live]
// DRY-RUN BY DEFAULT: without --live (or enabled:false in config/gb.json)
// it only prints the decision and never pops the queue or creates.
// Live pops up to maxConcurrentBacking drafts (one per loop iteration),
// runs `gb-runner.mjs start --live` for each, and pushes a draft back
// to the front of the queue if its start fails, so a failed start
// never loses a token draft.
// Run this right before `gb-runner.mjs tick` in the same cron slot.
import { spawnSync } from 'node:child_process';
import { ethers } from 'ethers';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../src/tzero/env.mjs';
import { RpcEndpointPool } from '../src/tzero/rpc.mjs';
import { busyWalletIndices, dailyUsageFor, shouldAutoStart } from '../src/tzero/gb.mjs';
import { listWalletSlots } from '../src/tzero/wallets.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const configPath = join(root, 'config', 'gb.json');
const statePath = join(root, 'state', 'gb.json');
const queuePath = join(root, 'state', 'gb-queue.json');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, 'utf8'));
}

function saveJson(path, obj) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(obj, null, 2)}\n`);
}

async function main() {
  const live = process.argv.includes('--live');
  const config = loadJson(configPath, {});
  const env = loadEnv(root);
  const slots = listWalletSlots(env);
  // Resilient RPC (2026-11-17, option (a)): the old code did bare
  // provider.send / getBalance calls with ethers' 300 s default timeout
  // and no retry at all — one stalled Infura call hung the whole run
  // past the 600 s cron timeout. Now every read goes through the pool:
  // 15 s per-request timeout, retry/backoff with endpoint rotation
  // (Infura -> sepolia.base.org -> publicnode), run-wide budget so the
  // run fails fast instead of hanging. `provider` is a `let`: the pool
  // rebinds it on every rotation.
  let provider = null;
  const pool = new RpcEndpointPool({
    onRotate: (p, i) => {
      provider = p;
      // eslint-disable-next-line no-console
      console.log(`RPC rotated to fallback endpoint ${i + 1}/${pool.endpointCount} (previous endpoint rate-limited or stalled).`);
    },
  });
  provider = pool.provider;
  const withRetry = (fn, attempts = 5) => pool.call(fn, { attempts });
  await pool.checkChain();

  const buyWei = ethers.parseEther(String(config.backerEth ?? '0.01'));
  const reserveWei = ethers.parseEther(String(config.gasReserveEth ?? '0.002'));

  const balances = new Map();
  for (const slot of slots) {
    balances.set(slot.index, await withRetry(() => provider.getBalance(slot.address)));
    await sleep(200);
  }
  const fundedIndices = slots
    .filter((s) => balances.get(s.index) >= buyWei + reserveWei)
    .map((s) => s.index);

  // ROLLING WINDOW (user, 2026-11-14: maximize daily, no more 1x24
  // windows): the auto window only gates auto-start. When it has expired
  // but the queue still has drafts, roll it forward 24h so the loop keeps
  // running day after day. Live + enabled persists the new window to
  // config/gb.json; dry-run only prints the decision and writes nothing.
  // A missing autoUntilMs is never invented, and an empty queue never
  // triggers a roll — both keep the existing 'window ended' behavior.
  const ROLL_WINDOW_MS = 24 * 3600 * 1000;
  const queueForRoll = loadJson(queuePath, { version: 1, queue: [] });
  if (
    typeof config.autoUntilMs === 'number'
    && Date.now() >= config.autoUntilMs
    && (queueForRoll.queue ?? []).length > 0
  ) {
    const rolledUntilMs = Date.now() + ROLL_WINDOW_MS;
    if (live && config.enabled === true) {
      config.autoUntilMs = rolledUntilMs;
      saveJson(configPath, config);
      // eslint-disable-next-line no-console
      console.log(`Auto-start: window expired — rolled autoUntilMs to ${new Date(rolledUntilMs).toISOString()} (queue depth ${(queueForRoll.queue ?? []).length}).`);
    } else {
      // eslint-disable-next-line no-console
      console.log(`Auto-start: window expired — would roll autoUntilMs to ${new Date(rolledUntilMs).toISOString()} (DRY-RUN, not written).`);
    }
    config.autoUntilMs = rolledUntilMs;
  }

  // Start up to maxConcurrentBacking missions per run (user, 2026-11-12:
  // 3 in parallel, 6 wallets each — 6x3=18, the other 2 rotate in).
  // Each iteration reloads state + queue from disk (the spawned start
  // writes state), recomputes the busy set, and re-decides — so the
  // missions started in this run already count toward the limit and
  // their wallets are excluded from the next pick.
  const maxConcurrent = config.maxConcurrentBacking ?? 1;
  let started = 0;
  for (let attempt = 0; attempt < maxConcurrent; attempt++) {
    const state = loadJson(statePath, { version: 1, lastCreatorIndex: null, lastBackerIndex: null, dailyUsage: null, missions: [] });
    const queue = loadJson(queuePath, { version: 1, queue: [] });
    state.dailyUsage = dailyUsageFor(state.dailyUsage);
    const busy = busyWalletIndices(state.missions ?? []);
    const freeFunded = fundedIndices.filter((i) => !busy.has(i));
    const decision = shouldAutoStart({
      missions: state.missions ?? [],
      dailyUsage: state.dailyUsage,
      fundedCount: freeFunded.length,
      queueLength: (queue.queue ?? []).length,
      nowMs: Date.now(),
      autoUntilMs: config.autoUntilMs ?? null,
      config,
    });
    if (!decision.ok) {
      // eslint-disable-next-line no-console
      console.log(`Auto-start: no — ${decision.reason}.`);
      break;
    }
    const draft = queue.queue[0];
    // eslint-disable-next-line no-console
    console.log(`Auto-start: ${draft.name} (${draft.symbol}) — ${freeFunded.length} free funded wallets, queue depth ${(queue.queue ?? []).length}.`);
    if (!live || config.enabled !== true) {
      // eslint-disable-next-line no-console
      console.log('DRY-RUN — queue untouched, nothing created. Re-run with --live and enabled:true to start.');
      break;
    }
    queue.queue.shift();
    saveJson(queuePath, queue);
    // Bound the child run: without a timeout a stalled gb-runner start
    // (e.g. an RPC hang) would hang this script forever — that is one
    // of the ways the 2026-11-17 autostart runs hung >600 s. The child
    // has its own RPC resilience + run budget; 180 s is its hard cap.
    const res = spawnSync(
      process.execPath,
      [join(root, 'scripts', 'gb-runner.mjs'), 'start', '--name', draft.name, '--symbol', draft.symbol, '--uri', draft.uri, '--live'],
      { cwd: root, encoding: 'utf8', timeout: 180_000 },
    );
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.error) {
      queue.queue.unshift(draft);
      saveJson(queuePath, queue);
      throw new Error(`gb-runner start spawn failed (${res.error.code ?? res.error.message}) — draft ${draft.symbol} pushed back to the queue.`);
    }
    if (res.status !== 0) {
      queue.queue.unshift(draft);
      saveJson(queuePath, queue);
      throw new Error(`gb-runner start failed (exit ${res.status}) — draft ${draft.symbol} pushed back to the queue.`);
    }
    started += 1;
    // eslint-disable-next-line no-console
    console.log(`Auto-start: ${draft.name} (${draft.symbol}) created; queue depth now ${(queue.queue ?? []).length}.`);
  }
  if (started > 0) {
    // eslint-disable-next-line no-console
    console.log(`Auto-start: ${started} mission(s) started this run.`);
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(`GB auto-start failed: ${err.message}`);
  process.exit(1);
});
