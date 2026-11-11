// Feed watcher — fast first-seen for the sniper (user, 2026-11-12:
// "kenapa gak cari lagi, sapa tahu dapat lumbung lagi").
//
// The 1-min sniper scan missed OR2052871 (created 01:08 WIB, graduated
// before a scan caught it in the buy window — OR tokens rocket to 50%+
// in ~4 min). This watcher polls /api/feed every ~20s and, the moment a
// fresh hot token appears (OR-series, watched-crew actor, or a single
// GB-sized buyer), triggers an immediate `sniper.mjs scan --live` so the
// buy happens ~20s after the first trade instead of up to ~60s later.
// It never buys itself — the scan re-evaluates every filter, and the
// scan's run lock prevents overlap with the 1-min cron scan.
//
// Usage:
//   node scripts/feed-watch.mjs [--interval 20] [--duration 50] [--dry-run]
// Meant to run under a 1-min cron: each run loops ~50s then exits, so
// runs never overlap. --dry-run logs trigger decisions without spawning
// a scan. Polling every 20s stays within the frontend's own feed
// interval (15s). Triggered tokens are deduped in state/feed-watch.json
// (10-min window) so one token triggers at most one scan.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getFeed, getMission } from '../src/tzero/api.mjs';
import { isHotFreshToken, isHotShape } from '../src/tzero/sniper.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const configPath = join(root, 'config', 'sniper.json');
const statePath = join(root, 'state', 'feed-watch.json');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function saveJson(path, obj) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(obj, null, 2)}\n`);
}

function parseArgs(argv) {
  const out = { intervalSec: 20, durationSec: 50, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--interval' && argv[i + 1]) out.intervalSec = Number(argv[++i]);
    else if (argv[i] === '--duration' && argv[i + 1]) out.durationSec = Number(argv[++i]);
    else if (argv[i] === '--dry-run') out.dryRun = true;
  }
  return out;
}

async function main() {
  const { intervalSec, durationSec, dryRun } = parseArgs(process.argv.slice(2));
  const config = loadJson(configPath, {});
  if (config.enabled !== true) {
    // eslint-disable-next-line no-console
    console.log('Feed watch: sniper disabled in config — exiting without triggering.');
    return;
  }
  const watchCreators = config.watchCreators ?? [];
  const deadlineMs = Date.now() + durationSec * 1000;
  let triggered = 0;
  let polls = 0;
  while (Date.now() < deadlineMs) {
    const nowMs = Date.now();
    const state = loadJson(statePath, { version: 1, triggered: {} });
    // Prune dedupe entries older than 10 min.
    for (const [k, v] of Object.entries(state.triggered ?? {})) {
      if (nowMs - Number(v) > 10 * 60000) delete state.triggered[k];
    }
    let feed;
    try {
      feed = await getFeed();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.log(`Feed watch: feed fetch failed (${err.message}) — retrying next poll.`);
      await sleep(intervalSec * 1000);
      continue;
    }
    polls += 1;
    const feedItems = feed.items ?? [];
    const seenTokens = new Set();
    for (const item of feedItems) {
      const key = String(item?.token ?? '').toLowerCase();
      if (!key || seenTokens.has(key)) continue;
      seenTokens.add(key);
      if (state.triggered?.[key]) continue;
      // Cheap shape check first (feed items only), then verify the token
      // is genuinely fresh via its creation time — the feed window is
      // only ~40 items, so an old token's earliest visible trade can
      // look fresh. Fail-closed: an unresolvable creation time skips the
      // trigger (the 1-min scan still sees the token normally).
      if (!isHotShape({ symbol: item.symbol ?? null, token: item.token, feedItems, watchCreators })) continue;
      let createdAtMs = null;
      try {
        const mission = await getMission(item.token);
        const createdAtSec = Number(mission?.mission?.createdAt ?? 0);
        if (Number.isFinite(createdAtSec) && createdAtSec > 0) createdAtMs = createdAtSec * 1000;
      } catch (err) {
        // eslint-disable-next-line no-console
        console.log(`Feed watch: $${item.symbol ?? '?'} mission lookup failed (${err.message}) — no trigger.`);
        continue;
      }
      const hot = isHotFreshToken({
        symbol: item.symbol ?? null,
        token: item.token,
        feedItems,
        watchCreators,
        nowMs,
        createdAtMs,
      });
      if (!hot) continue;
      // eslint-disable-next-line no-console
      console.log(`Feed watch: HOT fresh token $${item.symbol ?? '?'} (${item.token}) — triggering sniper scan${dryRun ? ' [dry-run, not spawned]' : ''}.`);
      state.triggered[key] = nowMs;
      saveJson(statePath, state);
      triggered += 1;
      if (dryRun) continue;
      const res = spawnSync(
        process.execPath,
        [join(root, 'scripts', 'sniper.mjs'), 'scan', '--live'],
        { cwd: root, encoding: 'utf8' },
      );
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
      if (res.status !== 0) {
        // eslint-disable-next-line no-console
        console.log(`Feed watch: triggered scan exited ${res.status} — continuing to watch.`);
      }
    }
    saveJson(statePath, state);
    const remainMs = deadlineMs - Date.now();
    if (remainMs > 0) await sleep(Math.min(intervalSec * 1000, remainMs));
  }
  // eslint-disable-next-line no-console
  console.log(`Feed watch: done (${polls} polls, ${triggered} scan(s) triggered).`);
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(`Feed watch failed: ${err.message}`);
  process.exit(1);
});
