// Sniper runner: trace NEW tokens from other users via the live trade
// feed (GET /api/feed) AND via on-chain TokenCreated events (fallback,
// user 2026-11-16: the API feed/indexer froze ~8h and the feed-only
// sniper went blind), and buy tiny amounts early, with strict exit
// discipline so we never become exit liquidity.
// Usage:
//   node scripts/sniper.mjs scan [--live]   — one scan (dry-run by default)
//   node scripts/sniper.mjs points          — check the sniper wallet's
//     /api/points (provisional) — the crew +150 check for outside missions
// DRY-RUN BY DEFAULT. Live needs enabled:true in config/sniper.json AND
// --live. State lives in state/sniper.json (first-seen map + positions +
// daily buy count). A dry-run scan sends NO transaction and writes no
// live state changes beyond first-seen tracking.
// Buy size (user-delegated, 2026-11-11): 0.01 ETH/token, max 3/day (UTC),
// wallet #1 only. Exits on every scan (PROFIT-FIRST, user 2026-11-11
// 21:45 WIB — sniper is for profit, points come from GB): take-profit
// sells 50% at +50% vs buy cost, stop-loss sells 100% at -30% vs
// remaining cost (curve before graduation, router after); backstops:
// 50% at graduation via the router, remaining 50% at graduation+2h; not
// graduated within 4h of buy -> sell 100% back on the curve; force-sell
// any remainder at graduation+6h. The 60-min fuel hold never gates selling.
// Private keys are never printed.
import { ethers } from 'ethers';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONTRACTS } from '../src/tzero/config.mjs';
import { loadEnv } from '../src/tzero/env.mjs';
import { getFeed, getMission, getMissionTrades } from '../src/tzero/api.mjs';
import { getPointsFor } from '../src/tzero/points.mjs';
import {
  countOutsideBuys,
  erc20,
  getCurve,
  getNewTokensFromEvents,
  getOnChainTrades,
  getProgressBps,
  quoteBuy,
  quoteSell,
  quoteSellFromReserves,
} from '../src/tzero/chain.mjs';
import { computeMinOut } from '../src/tzero/autofuel.mjs';
import {
  LIFTOFF_GAS_LIMIT,
  broadcast,
  buildApproveRequest,
  buildBuyRequest,
  buildRouterSellRequest,
  buildSellRequest,
} from '../src/tzero/writes.mjs';
import { BROADCAST_PACE_MS, RpcEndpointPool, isRateLimitError, waitForReceipt } from '../src/tzero/rpc.mjs';
import { listWalletSlots, slotKeys } from '../src/tzero/wallets.mjs';
import { sendMessage, createThrottledSender } from '../src/telegram/notify.mjs';
import { formatBuyAlert, formatSellAlert } from '../src/telegram/alerts.mjs';
import {
  buyWeiOf,
  buyWeiRange,
  opportunityBuyWei,
  progressBpsAtBuy,
  dailyLossLimitReached,
  distinctBuyers,
  distinctTraders,
  estimateSniperPoints,
  exitActionsFor,
  firstSeenFromCreatedTokens,
  firstSeenFromFeed,
  gbPatternBuy,
  blockedTrader,
  isCrewToken,
  isCrewSeriesSymbol,
  lastTradeMsExcludingBuy,
  maxHolderShareBps,
  maxProgressBpsFor,
  maxSellFracBps,
  nextSniperWalletIndex,
  ownTokenExclusions,
  positionPnl,
  pruneSeen,
  profitSafeRecipient,
  profitSafeThresholdWei,
  qualifyingBuyersFromTrades,
  sniperStateFor,
  summarizePnl,
  swapEventNativeOutWei,
  todayUtc,
  validateSniperConfig,
} from '../src/tzero/sniper.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// TZERO_SNIPER_CONFIG_FILE lets a server run a role-specific config (e.g.
// 'sniper-guard.json' on the guard-wallet server, per the mirror rule:
// blockedTraders = the 20 fleet wallets there) without touching the fleet's
// config/sniper.json. Default is unchanged: 'sniper.json'.
const configPath = join(root, 'config', process.env.TZERO_SNIPER_CONFIG_FILE ?? 'sniper.json');
const statePath = join(root, 'state', 'sniper.json');
const gbStatePath = join(root, 'state', 'gb.json');
const gbQueuePath = join(root, 'state', 'gb-queue.json');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resilient RPC (2026-11-17, user: "ya boleh" — migrate sniper to the
 * RpcEndpointPool): isRateLimitError, BROADCAST_PACE_MS and the
 * retry-with-rotation transport now come from src/tzero/rpc.mjs
 * (same pool gb-runner uses since commit 9d80498). The withRetry alias
 * over pool.call lives inside main() so every closure below reads the
 * CURRENT provider at call time. */
/** Run-wide RPC retry budget for one scan. The pool only spends it on
 * retryable failures — a healthy scan never touches it. 600 s covers a
 * healthy slow scan (51–426 s observed) with headroom, but fails fast
 * instead of hanging 30–48 min when every endpoint is throttled or
 * stalled (pid 11706, 2026-11-17). */
const SNIPER_RPC_RUN_BUDGET_MS = 600_000;

function loadJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, 'utf8'));
}

function saveJson(path, obj) {
  mkdirSync(dirname(path), { recursive: true });
  // Atomic write (temp + rename): a scan killed mid-save can never leave
  // a torn state file behind.
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`);
  renameSync(tmp, path);
}

function parseArgs(argv) {
  return { command: argv[0] ?? 'scan', live: argv.includes('--live') };
}

/** Best-effort Telegram alert (user, 2026-11-12). Never fatal: a Telegram
 * failure must not fail a scan or block a follow-up transaction. Sends
 * are throttled to ~1/sec (Telegram's per-chat limit) so a burst — a buy
 * + several sells in one scan — never loses alerts to rate limits. */
const sendAlertThrottled = createThrottledSender(({ token, chatId, text }) => sendMessage({ token, chatId, text }));
async function notifyTelegram(env, text) {
  if (!env?.TELEGRAM_BOT_TOKEN || !env?.TELEGRAM_CHAT_ID) return;
  try {
    const r = await sendAlertThrottled({ token: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID, text });
    // eslint-disable-next-line no-console
    console.log(`  [telegram] sent (message_id ${r.message_id}).`);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.log(`  [telegram] failed: ${err.message}`);
  }
}

/** ETH proceeds of a CURVE sell tx from the wallet's balance delta + gas
 * cost. Curve sells always pay the selling wallet (launchpad.sell has no
 * recipient parameter), so the delta is exact. Router sells use
 * swapEventNativeOutWei instead — when proceeds stream to the Safe the
 * wallet delta is ~0 and would record every streamed sell as a loss.
 * Reads go through the pool (retry + rotation); pool.provider is read
 * at call time so a rotated endpoint is used. */
async function sellProceeds(pool, walletAddress, balanceBeforeWei, receipt) {
  const balanceAfterWei = await pool.call(() => pool.provider.getBalance(walletAddress));
  const gasWei = BigInt(receipt.gasUsed) * BigInt(receipt.gasPrice ?? 0n);
  return { nativeOutWei: balanceAfterWei - balanceBeforeWei + gasWei, gasWei };
}

async function ensureAllowance(pool, signer, token, spender, amountWei, live) {
  const allowance = await pool.call(() => erc20(token, pool.provider).allowance(signer.address, spender));
  if (allowance >= amountWei) return null;
  if (!live) {
    // eslint-disable-next-line no-console
    console.log(`  [dry-run] would approve ${spender} for ${ethers.formatEther(amountWei)} of ${token}.`);
    return null;
  }
  const tx = await broadcast(buildApproveRequest({ token, spender, amountWei }), { confirm: true, signer });
  // Receipt wait survives endpoint rotation (pool) — a 429 during the
  // wait no longer orphans the tx (sniper $TURTL / $0.01ETH, 2026-11-17).
  const receipt = await waitForReceipt(pool, tx);
  if (receipt.status !== 1) throw new Error(`Approve reverted: ${tx.hash}`);
  return tx.hash;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadJson(configPath, {});
  const env = loadEnv(root);
  const slots = listWalletSlots(env);
  const slotByIndex = new Map(slots.map((s) => [s.index, s]));
  // Resilient RPC (2026-11-17, user: "ya boleh" — migrate sniper to the
  // RpcEndpointPool, same as gb-runner since commit 9d80498): 15 s
  // per-request timeout, retry/backoff with endpoint rotation
  // (Infura -> sepolia.base.org -> publicnode), run-wide budget so a
  // scan fails fast instead of hanging 30–48 min on a stalled endpoint.
  // `provider` is a `let`: the pool rebinds it on every rotation and all
  // closures below read it at call time, so later reads/writes use the
  // live endpoint. No URL (and no key) is ever logged. The raw
  // JsonRpcProvider had no per-request timeout (ethers default 300 s),
  // which is how one stalled getChainId ate 2–3 min (pid 2506).
  let provider = null;
  const pool = new RpcEndpointPool({
    runBudgetMs: SNIPER_RPC_RUN_BUDGET_MS,
    onRotate: (p, i) => {
      provider = p;
      // eslint-disable-next-line no-console
      console.log(`RPC rotated to fallback endpoint ${i + 1}/${pool.endpointCount} (previous endpoint rate-limited or stalled).`);
    },
  });
  provider = pool.provider;
  // Same call shape as the old local withRetry, now pool-backed.
  const withRetry = (fn, attempts = 5) => pool.call(fn, { attempts });
  await pool.checkChain();

  // ---- points command: check the points of every wallet that holds a
  // sniper position (positions rotate across wallets since 2026-11-11, so
  // there is no single sniper wallet anymore). Falls back to the config
  // wallet when no positions exist yet.
  // This is the crew +150 verification for outside missions: after the
  // first sniped mission liftoffs, the sniper wallet should show +150
  // crew (UNVERIFIED — the rule was recorded in a GB context).
  if (args.command === 'points') {
    const sniperState = sniperStateFor(loadJson(statePath, null));
    const indices = [...new Set((sniperState.positions ?? []).map((p) => p.walletIndex ?? (config.sniperWallet ?? 1)))];
    if (indices.length === 0) indices.push(config.sniperWallet ?? 1);
    for (const idx of indices) {
      const wallet = slotByIndex.get(idx);
      if (!wallet) throw new Error(`Sniper wallet #${idx} not found in .env`);
      const points = await getPointsFor(wallet.address);
      // eslint-disable-next-line no-console
      console.log(`Sniper wallet #${idx} (${wallet.address}):`);
      // eslint-disable-next-line no-console
      console.log(JSON.stringify(points, null, 2));
    }
    // eslint-disable-next-line no-console
    console.log('NOTE: crew +150 for OUTSIDE (non-GB) missions is UNVERIFIED. After a sniped mission liftoffs, compare this total with the pre-liftoff total: +160 pts (150 crew + 10 fuel @ 0.01 ETH) confirms crew applies to outside missions; +10 pts only means crew does NOT apply.');
    return;
  }
  if (args.command !== 'scan') throw new Error(`Unknown command: ${args.command} (use scan|points)`);

  // Run lock (user, 2026-11-11: scans every 1 min — never let two scans
  // overlap and double-buy). A lock younger than the TTL skips this
  // scan; a stale lock is ignored so a crashed scan cannot block later
  // scans. Released on process exit (normal or error); SIGKILL is
  // covered by TTL. TTL 300s (user, 2026-11-12: "atur aja") — scans run
  // 51-426s, longer than the old 90s TTL, so a long scan's lock could
  // expire mid-run and a second scan could start and double-buy.
  const lockPath = join(root, 'state', 'sniper.lock');
  const lockTtlMs = 300000;
  try {
    if (Date.now() - statSync(lockPath).mtimeMs < lockTtlMs) {
      // eslint-disable-next-line no-console
      console.log('Previous sniper scan still running — skipping this scan.');
      return;
    }
  } catch { /* no lock file — proceed */ }
  mkdirSync(join(root, 'state'), { recursive: true });
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, atMs: Date.now() }));
  // Lock heartbeat (2026-11-13: a scan ran >300s, its lock went stale by
  // mtime, a second scan started and its end-of-scan save clobbered the
  // first scan's $KOMODO position — lost update, position orphaned).
  // Refresh the lock every 60s so it never looks stale while this scan
  // is alive; unref() so the timer never keeps the process alive after
  // main() ends. A SIGKILL still leaves a stale lock, recovered by TTL.
  const lockHeartbeat = setInterval(() => {
    try { writeFileSync(lockPath, JSON.stringify({ pid: process.pid, atMs: Date.now() })); } catch { /* lock gone — scan is ending */ }
  }, 60000);
  lockHeartbeat.unref();
  process.on('exit', () => { try { unlinkSync(lockPath); } catch { /* already gone */ } });

  const errors = validateSniperConfig(config);
  const live = args.live && config.enabled === true;
  if (args.live && !live) {
    throw new Error(
      `Sniper refused (live):\n- ${errors.length > 0 ? errors.join('\n- ') : 'config.enabled is not true in config/sniper.json'}`,
    );
  }
  // Profit Safe-streaming (user, 2026-11-17): when configured, router
  // sells stream proceeds to the Safe while the selling wallet holds
  // more than the threshold; otherwise proceeds return to the wallet.
  // Logged once per scan (address included) — per-sell logs below only
  // say "-> Safe". 0n = streaming off (no Safe configured).
  const safeThresholdWei = profitSafeThresholdWei(config);
  if (safeThresholdWei > 0n) {
    // eslint-disable-next-line no-console
    console.log(`  profit Safe-streaming ON: router sells stream to ${config.profitSafeAddress} when the selling wallet holds > ${ethers.formatEther(safeThresholdWei)} ETH, otherwise proceeds return to the wallet.`);
  }
  if (!live && errors.length > 0) {
    // eslint-disable-next-line no-console
    console.log(`Dry-run note — config incomplete, nothing would be bought:\n- ${errors.join('\n- ')}`);
  }
  // Anti-sybil: the funded-wallet check uses the MAX buy size, so a
  // wallet picked here can afford any randomized size in the range.
  const buyWei = errors.length > 0 ? 0n : (buyWeiRange(config)?.maxWei ?? buyWeiOf(config));
  const reserveWei = ethers.parseEther(String(config.gasReserveEth ?? '0.002'));
  // Sniper wallets rotate round-robin across ALL funded wallets (user,
  // 2026-11-11: "semuanya muter bulat"). Funded = balance covers a buy +
  // gas reserve, checked on-chain once per scan (same rule as the GB
  // runner). The rotation anchor lives in state (lastSniperWalletIndex)
  // and advances only on a successful live buy.
  const fundedIndices = [];
  for (const slot of slots) {
    const bal = await withRetry(() => provider.getBalance(slot.address));
    if (bal >= buyWei + reserveWei) fundedIndices.push(slot.index);
    await sleep(200);
  }
  const walletFor = (index) => {
    const slot = slotByIndex.get(index);
    if (!slot) throw new Error(`Sniper wallet #${index} not found in .env`);
    return {
      slot,
      signer: live ? new ethers.Wallet(env[slotKeys(index).privateKeyKey], provider) : null,
    };
  };

  const nowMs = Date.now();
  const state = sniperStateFor(loadJson(statePath, null));
  const boughtTokens = new Set((state.positions ?? []).map((p) => p.token.toLowerCase()));
  const exclusions = ownTokenExclusions(loadJson(gbStatePath, {}), loadJson(gbQueuePath, {}));

  // ---- 1. Detection: merge the live trade feed AND on-chain
  // TokenCreated events into first-seen tracking. The feed is the
  // primary source; the chain is the fallback that keeps working when
  // the API feed/indexer freezes (2026-11-16: ~8h stall, sniper blind).
  // A failed feed fetch no longer kills the scan — it just means the
  // chain carries detection alone this minute. Same for a failed
  // on-chain read: the watermark is NOT advanced, so the range is
  // retried next scan instead of silently skipped.
  let feedItems = [];
  try {
    const feed = await getFeed();
    feedItems = feed.items ?? [];
  } catch (err) {
    // eslint-disable-next-line no-console
    console.log(`Feed unavailable (${err.message}) — continuing with on-chain discovery only.`);
  }
  let seen = firstSeenFromFeed(feedItems, state.seen);
  try {
    const latestBlock = await withRetry(() => provider.getBlockNumber());
    if (state.lastCreatedBlock === null || state.lastCreatedBlock === undefined) {
      state.lastCreatedBlock = Math.max(0, latestBlock - 600);
      // eslint-disable-next-line no-console
      console.log(`On-chain discovery initialized at block ${state.lastCreatedBlock} (latest ${latestBlock}).`);
    }
    // Backlog guard: tokens older than ~20 min (600 blocks) can never be
    // candidates (maxAgeMin 10), so chewing a multi-hour backlog only
    // burns RPC budget and stalls the scan (Alchemy 10-block eth_getLogs
    // + 120ms pacing turned an 11.5k-block backlog into a 533s scan on
    // 2026-11-16). Skip ahead; the missed tokens were too old to buy.
    if (latestBlock - state.lastCreatedBlock > 600) {
      const skipped = latestBlock - 600 - state.lastCreatedBlock;
      state.lastCreatedBlock = latestBlock - 600;
      // eslint-disable-next-line no-console
      console.log(`On-chain discovery fast-forward: skipped ${skipped} stale blocks, resumed at ${state.lastCreatedBlock} (latest ${latestBlock}).`);
    }
    if (state.lastCreatedBlock < latestBlock) {
      const fromBlock = state.lastCreatedBlock + 1;
      const { tokens: created, checkedBlock } = await withRetry(() => getNewTokensFromEvents(provider, fromBlock, latestBlock));
      // Records without a block timestamp are skipped inside
      // firstSeenFromCreatedTokens (fail-closed on age: a token must
      // never look fresher than its creation block).
      seen = firstSeenFromCreatedTokens(created, seen);
      state.lastCreatedBlock = checkedBlock;
      if (created.length > 0) {
        // eslint-disable-next-line no-console
        console.log(`On-chain: ${created.length} new token(s) discovered (blocks ${fromBlock}..${latestBlock}).`);
      }
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.log(`On-chain discovery failed (${err.message}) — continuing with feed only.`);
  }
  state.seen = pruneSeen(
    seen,
    nowMs,
    (config.maxAgeMin ?? 10) * 60000 + 10 * 60000,
  );
  // eslint-disable-next-line no-console
  console.log(`Feed: ${feedItems.length} items, tracking ${Object.keys(state.seen).length} first-seen tokens.`);

  // On-chain trades for a candidate, in the API trade-list shape
  // (Trade events from the Launchpad). Used when the mission API lookup
  // fails — the indexer lags/404s on fresh tokens exactly when the
  // sniper needs them. fromBlock is the token's creation block when
  // known (on-chain discovery), else a ~20-min lookback.
  const onChainTradesFor = async (entry) => {
    const latestBlock = await withRetry(() => provider.getBlockNumber());
    // Cap the lookback at 600 blocks (~20 min): a fresh candidate is
    // <10 min old, so all its trades are inside this window; a stale
    // token's creation block would otherwise force a multi-thousand
    // block chew (Alchemy 10-block eth_getLogs + pacing) on every 404.
    const fromBlock = Math.max(entry.blockNumber ?? 0, latestBlock - 600);
    // getOnChainTrades fetches the head block itself (chain.mjs) — a 429
    // there needs the same backoff as any other read, not a bare throw.
    return withRetry(() => getOnChainTrades(provider, entry.token, fromBlock, latestBlock));
  };

  // ---- 2. Candidates: cheap filters first (age / exclusion / buyers),
  // then the on-chain progress re-check (API progress can lag the chain).
  const candidates = [];
  const rejected = [];
  for (const [key, entry] of Object.entries(state.seen)) {
    const ageMin = (nowMs - entry.firstSeenMs) / 60000;
    if (ageMin > (config.maxAgeMin ?? 10)) continue;
    if (exclusions.has(key)) continue;
    if (boughtTokens.has(key)) continue;
    let buyers = distinctBuyers(feedItems, key);
    let missionTrades = null;
    if (buyers.size < (config.minDistinctBuyers ?? 2)) {
      // Fall back to the mission's trade list (the feed only holds 40 items).
      try {
        const res = await getMissionTrades(entry.token, { limit: 100 });
        missionTrades = res.trades ?? [];
        for (const t of distinctTraders(missionTrades, key)) buyers.add(t);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.log(`  ${entry.symbol ?? entry.token}: trades lookup failed (${err.message}) — trying on-chain Trade events.`);
        try {
          missionTrades = await onChainTradesFor(entry);
          for (const t of distinctTraders(missionTrades, key)) buyers.add(t);
        } catch (err2) {
          // eslint-disable-next-line no-console
          console.log(`  ${entry.symbol ?? entry.token}: on-chain trades lookup failed (${err2.message}) — using feed buyers only.`);
        }
      }
    }
    // GB-pattern bypass (user, 2026-11-12: disrupt other crews' GBs —
    // a GB token in its first 10 min has only its slot-0 buyer, so it can
    // never pass minDistinctBuyers: 2). A single buyer whose total buy is
    // GB-sized (default 0.01-0.06 ETH) and who is NOT the creator counts
    // as a GB-pattern candidate. Fail-closed: creator check failing
    // rejects the candidate. The 30-min no-trade exit caps the downside
    // (~-0.001 ETH) if the crew never follows.
    // Crew single-buyer bypass (user, 2026-11-12 18:20 WIB: "mending
    // rugi fee daripada jadi exit liq" — waiting for a 2nd distinct buyer
    // makes us the crew's exit liquidity; OR8139045 graduated ~1 min
    // after its first buys by watched crew wallets #1/#2 at 0.054 ETH
    // each). A single-buyer token that is OR-series / watched-crew counts
    // as a candidate on 1 buyer when crewSingleBuyer is true. This also
    // covers ZERO buyers (user, 2026-11-12 18:30 WIB: OR boleh masuk
    // walau belum ada pembeli): a fresh OR token seen via its feed
    // `create` event has no trades yet, and isCrewToken returns true on
    // the OR symbol alone — so it passes here with missionTrades = [].
    // Fail-closed: needs missionTrades (fetched above) to verify crew-ness;
    // a failed lookup (null) still rejects, and a non-OR token with zero
    // buyers stays rejected. Holder-share is skipped for these exactly like
    // GB-pattern (one buyer owns ~100% by construction); the holder-SELL
    // check below is the guard, and the 30-min no-trade exit caps the
    // downside (~-0.001 ETH) if nobody follows.
    let gbPattern = false;
    let crewSingleBuyer = false;
    if (buyers.size < (config.minDistinctBuyers ?? 2)) {
      let gbReject = null;
      if (config.gbPatternSingleBuyer !== false && missionTrades !== null) {
        const gb = gbPatternBuy({
          trades: missionTrades,
          minEthWei: ethers.parseEther(String(config.gbPatternBuyEthMin ?? '0.01')),
          maxEthWei: ethers.parseEther(String(config.gbPatternBuyEthMax ?? '0.05')),
        });
        if (gb) {
          // Creator comes from the TokenCreated event when the token was
          // discovered on-chain — no API lookup needed (the mission API
          // 404s on fresh tokens while its indexer lags).
          let creator = String(entry.creator ?? '').toLowerCase();
          if (!creator) {
            try {
              const mission = await getMission(entry.token);
              creator = String(mission?.mission?.creator ?? '').toLowerCase();
            } catch (err) {
              gbReject = `GB-pattern creator check failed (${err.message})`;
            }
          }
          if (!gbReject) {
            if (creator && creator !== gb.buyer) gbPattern = true;
            else if (!creator) gbReject = 'GB-pattern buyer check failed (no creator in mission data)';
            else gbReject = 'single buyer is the creator, not a GB backer';
          }
        }
      }
      if (!gbPattern && config.crewSingleBuyer === true && missionTrades !== null) {
        crewSingleBuyer = isCrewToken({ symbol: entry.symbol, trades: missionTrades, feedItems, token: entry.token, watchCreators: config.watchCreators ?? [] });
      }
      if (!gbPattern && !crewSingleBuyer) {
        rejected.push(`${entry.symbol ?? key}: ${gbReject ?? `only ${buyers.size} distinct buyers (min ${config.minDistinctBuyers ?? 2})`}`);
        continue;
      }
    }
    // Holder check (user, 2026-11-11 — sniper v2): no single holder may
    // own >= maxHolderShareBps (default 3000 = 30%) of the tokens sold —
    // a whale can dump on us before the 75% progress exit. Fail-closed:
    // when the trade list cannot be fetched, the candidate is skipped.
    // Skipped for GB-pattern candidates: a single buyer owns 100% by
    // construction — the holder-SELL check below is the guard there.
    if (missionTrades === null) {
      try {
        const res = await getMissionTrades(entry.token, { limit: 100 });
        missionTrades = res.trades ?? [];
      } catch (err) {
        // eslint-disable-next-line no-console
        console.log(`  ${entry.symbol ?? entry.token}: holder-check trades lookup failed (${err.message}) — trying on-chain Trade events.`);
        try {
          missionTrades = await onChainTradesFor(entry);
        } catch (err2) {
          rejected.push(`${entry.symbol ?? key}: holder check failed, trades lookup failed (${err2.message})`);
          continue;
        }
      }
    }
    let holderShareBps = null;
    if (!gbPattern && !crewSingleBuyer) {
      holderShareBps = maxHolderShareBps({ trades: missionTrades });
      if (holderShareBps === null) {
        rejected.push(`${entry.symbol ?? key}: holder check failed, no buy trades found`);
        continue;
      }
      if (holderShareBps >= (config.maxHolderShareBps ?? 3000)) {
        rejected.push(`${entry.symbol ?? key}: largest holder owns ${holderShareBps / 100}% of sold tokens (max ${config.maxHolderShareBps ?? 3000} bps)`);
        continue;
      }
    }
    // Holder-SELL check (user, 2026-11-12: if a significant holder has
    // already sold > maxSellFracBps (default 2000 = 20%) of their own
    // buys, don't enter). The wallet is TAGGED in state.flaggedWallets
    // (informational only — never a cross-token blacklist; a wallet
    // dumping token A says nothing about token B, and the user's own
    // guard wallet is the most frequent early flipper).
    const sell = maxSellFracBps({ trades: missionTrades });
    if (sell && sell.worstBps > (config.maxSellFracBps ?? 2000)) {
      rejected.push(`${entry.symbol ?? key}: holder ${sell.trader.slice(0, 10)}… already sold ${sell.worstBps / 100}% of their buys (max ${((config.maxSellFracBps ?? 2000) / 100)}%)`);
      state.flaggedWallets ??= {};
      const flag = state.flaggedWallets[sell.trader] ?? { count: 0, tokens: [], firstSeenMs: nowMs };
      flag.count += 1;
      flag.lastSeenMs = nowMs;
      flag.lastSellFracBps = sell.worstBps;
      if (!flag.tokens.includes(entry.token)) flag.tokens.push(entry.token);
      state.flaggedWallets[sell.trader] = flag;
      continue;
    }
    // Blocked-trader check (user, 2026-11-12: the guard wallet must never
    // snipe the same token as the fleet sniper). Any buy OR sell by a
    // blocked wallet in this token's trade history rejects the candidate
    // — the fleet never enters a token the guard wallet touched, even
    // manually. missionTrades is always fetched by this point (buyers
    // fallback or holder check above).
    const blocked = blockedTrader(missionTrades, config.blockedTraders ?? []);
    if (blocked) {
      rejected.push(`${entry.symbol ?? key}: blocked wallet ${blocked.slice(0, 10)}… already traded this token — never snipe the same token`);
      continue;
    }
    // OR-crew watch (user, 2026-11-12: three wallets that own / often
    // create OR-ticker tokens). A candidate counts as crew when its symbol
    // is OR-series OR a watched wallet is among its early traders / feed
    // actors — crew tokens get the higher 50% progress cap even if the
    // crew changes tickers, and are caught via cross-buys, not just
    // creations. missionTrades is always fetched by this point (buyers
    // fallback or holder check above), so the trader list is available.
    const crew = isCrewToken({ symbol: entry.symbol, trades: missionTrades, feedItems, token: entry.token, watchCreators: config.watchCreators ?? [] });
    candidates.push({ ...entry, buyers: buyers.size, holderShareBps, gbPattern, crewSingleBuyer, crew });
  }
  const checked = [];
  const maxBuys = config.maxBuysPerDayUtc ?? null;
  for (const c of candidates) {
    if (maxBuys !== null && state.buysToday + checked.length >= maxBuys) {
      rejected.push(`${c.symbol ?? c.token}: daily buy cap reached`);
      continue;
    }
    let progressBps;
    let curve;
    try {
      [progressBps, curve] = await Promise.all([
        withRetry(() => getProgressBps(provider, c.token)),
        withRetry(() => getCurve(provider, c.token)),
      ]);
    } catch (err) {
      // One fresh/unindexed token must not abort the whole scan (ALICE
      // 2026-11-11: curve() reverted with no data right after creation).
      rejected.push(`${c.symbol ?? c.token}: on-chain check failed (${err.message}) — skipped, will retry next scan`);
      continue;
    }
    if (curve.graduated || progressBps >= 10000n) {
      rejected.push(`${c.symbol ?? c.token}: already graduated on-chain`);
      continue;
    }
    const maxProgress = maxProgressBpsFor({ symbol: c.symbol, config, crew: c.crew });
    if (Number(progressBps) >= maxProgress) {
      rejected.push(`${c.symbol ?? c.token}: progress ${Number(progressBps)} bps >= max ${maxProgress}${c.crew ? ' (crew cap)' : isCrewSeriesSymbol(c.symbol) ? ' (crew-series cap)' : ''}`);
      continue;
    }
    checked.push({ ...c, progressBps: Number(progressBps) });
  }
  checked.sort((a, b) => a.firstSeenMs - b.firstSeenMs);
  for (const r of rejected) {
    // eslint-disable-next-line no-console
    console.log(`  skip: ${r}`);
  }

  // ---- 3. Buys.
  // Daily loss guard (user, 2026-11-11): max 5% of the sniper wallet's
  // balance lost per UTC day (config.maxDailyLossBps, default 500). When
  // reached, no new buys this scan — exits still run below. With rotation,
  // the guard measures 5% of the wallet that would take the NEXT buy (the
  // wallet at risk); realized loss is across all sniper positions.
  const nextBuyIndex = nextSniperWalletIndex({ lastIndex: state.lastSniperWalletIndex ?? null, fundedIndices });
  const nextBuyWallet = nextBuyIndex === null ? null : slotByIndex.get(nextBuyIndex);
  const lossGuard = dailyLossLimitReached({
    positions: state.positions ?? [],
    walletBalanceWei: nextBuyWallet ? await withRetry(() => provider.getBalance(nextBuyWallet.address)) : 0n,
    maxDailyLossBps: config.maxDailyLossBps ?? 500,
    nowMs,
    // Safe-streaming floor: wallets converge toward the 1 ETH working
    // capital, so the guard denominator never drops below the threshold
    // (limit never tighter than 5% of 1 ETH). Above the threshold the
    // guard behaves exactly as before.
    minBalanceWei: safeThresholdWei,
  });
  if (lossGuard.reached) {
    // eslint-disable-next-line no-console
    console.log(`  DAILY LOSS LIMIT REACHED: realized ${ethers.formatEther(lossGuard.realizedNetWei)} ETH today, limit -${ethers.formatEther(lossGuard.limitWei)} ETH — no buys this scan (exits still run).`);
  }
  for (const c of checked) {
    if (lossGuard.reached) {
      // eslint-disable-next-line no-console
      console.log(`  skip: daily loss limit reached — no buy for $${c.symbol ?? '?'}.`);
      continue;
    }
    // Opportunity sizing (user, 2026-11-12: "bukan acak tapi lihat
    // peluang"): jackpot <10% progress buys max, OR-crew / GB-pattern
    // buys the crew size, everything else buys min.
    const { wei: buyWeiForThis, tier: buyTier } = opportunityBuyWei({ config, candidate: c });
    const est = estimateSniperPoints(ethers.formatEther(buyWeiForThis));
    // eslint-disable-next-line no-console
    console.log(`Candidate $${c.symbol ?? '?'} (${c.token})${c.source === 'chain' ? ' [ON-CHAIN]' : ''} — first seen ${Math.round((nowMs - c.firstSeenMs) / 1000)}s ago, progress ${c.progressBps} bps, ${c.buyers} distinct buyers${c.gbPattern ? ' [GB-PATTERN single slot-0 buyer]' : c.crewSingleBuyer ? ' [CREW 1-BUYER]' : `, max holder ${c.holderShareBps / 100}%`}${c.crew ? ' [CREW]' : isCrewSeriesSymbol(c.symbol) ? ' [CREW-SERIES]' : ''}. Size ${ethers.formatEther(buyWeiForThis)} ETH [${buyTier}]. Est. points IF liftoff: ${est.total} (crew ${est.crew} UNVERIFIED + fuel ${est.fuel}).`);
    // Rotation: this candidate's buy goes to the next funded wallet in
    // turn (anchor advances only on a successful live buy).
    const buyIndex = nextSniperWalletIndex({ lastIndex: state.lastSniperWalletIndex ?? null, fundedIndices });
    if (buyIndex === null) {
      // eslint-disable-next-line no-console
      console.log(`  skip: no funded sniper wallet available (need ${ethers.formatEther(buyWei)} + ${ethers.formatEther(reserveWei)} reserve).`);
      continue;
    }
    const { slot: buySlot, signer: buySigner } = walletFor(buyIndex);
    if (!live) {
      // eslint-disable-next-line no-console
      console.log(`  [dry-run] would buy ${ethers.formatEther(buyWeiForThis)} ETH [${buyTier}] with wallet #${buyIndex}.`);
      continue;
    }
    const balance = await withRetry(() => provider.getBalance(buySlot.address));
    if (balance < buyWeiForThis + reserveWei) {
      // eslint-disable-next-line no-console
      console.log(`  skip: wallet #${buyIndex} insufficient balance (${ethers.formatEther(balance)} ETH, need ${ethers.formatEther(buyWeiForThis)} + ${ethers.formatEther(reserveWei)} reserve).`);
      continue;
    }
    const quote = await withRetry(() => quoteBuy(provider, c.token, buyWeiForThis));
    const request = buildBuyRequest({ token: c.token, minTokensOut: computeMinOut(quote.tokensOut, config.slippageBps ?? 100), valueWei: buyWeiForThis });
    const tokenBalBefore = await withRetry(() => erc20(c.token, provider).balanceOf(buySlot.address));
    // Pace the send out of the burst of reads above (see BROADCAST_PACE_MS).
    await sleep(BROADCAST_PACE_MS);
    let tx;
    try {
      tx = await broadcast(request, { confirm: true, signer: buySigner, gasLimit: LIFTOFF_GAS_LIMIT });
    } catch (err) {
      if (!isRateLimitError(err)) throw err;
      // Rate-limited send: the tx never reached the mempool, so nothing
      // was bought and the candidate stays eligible — the next scan
      // retries it. Never abort the scan (exits still run) for this.
      // eslint-disable-next-line no-console
      console.log(`  buy $${c.symbol ?? '?'} rate-limited (${err.message}) — skipping, next scan retries.`);
      continue;
    }
    const receipt = await waitForReceipt(pool, tx);
    if (receipt.status !== 1) throw new Error(`Sniper buy reverted: ${tx.hash}`);
    const tokenBalAfter = await withRetry(() => erc20(c.token, provider).balanceOf(buySlot.address));
    const gasWei = BigInt(receipt.gasUsed) * BigInt(receipt.gasPrice ?? 0n);
    state.positions.push({
      token: c.token,
      symbol: c.symbol ?? null,
      walletIndex: buyIndex,
      boughtAtMs: nowMs,
      buyTx: tx.hash,
      buyEthWei: buyWeiForThis.toString(),
      buyTokensWei: (tokenBalAfter - tokenBalBefore).toString(),
      buyGasWei: gasWei.toString(),
      // Progress-exit baseline (user, 2026-11-12: the exit fires only
      // on OUTSIDE progress after our buy — our own buy pushing
      // progress to 75% is not a profit, it is an auto fee loss).
      progressBpsAtBuy: progressBpsAtBuy({ preBuyProgressBps: c.progressBps, buyTokensWei: tokenBalAfter - tokenBalBefore }),
      // 2-buy confirmation (user, 2026-11-13): block number of our buy
      // + cached distinct outside buyers since then (from on-chain
      // Transfer logs; see the exit loop). outsideBuyersCheckedBlock
      // is the last block already scanned for outside buys.
      buyBlock: receipt.blockNumber,
      outsideBuyers: [],
      outsideBuyersCheckedBlock: receipt.blockNumber,
      graduatedAtMs: null,
      soldBps: 0,
      status: 'open',
      sells: [],
    });
    state.buysToday += 1;
    state.lastSniperWalletIndex = buyIndex;
    boughtTokens.add(c.token.toLowerCase());
    // Persist immediately: a crash later in this scan (e.g. the Infura
    // 429 storm 2026-11-17 01:55 WIB) must never orphan a position that
    // already bought on-chain — the end-of-scan save is too late.
    saveJson(statePath, state);
    // eslint-disable-next-line no-console
    console.log(`  BOUGHT ${ethers.formatEther(buyWeiForThis)} ETH [${buyTier}] of $${c.symbol ?? '?'} with wallet #${buyIndex} (tx ${tx.hash}), got ${ethers.formatEther(tokenBalAfter - tokenBalBefore)} tokens, gas ${ethers.formatEther(gasWei)} ETH.`);
    await notifyTelegram(env, formatBuyAlert({ symbol: c.symbol, buyEth: ethers.formatEther(buyWeiForThis), tier: buyTier, walletIndex: buyIndex, progressBps: c.progressBps, txHash: tx.hash }));
    await sleep(200);
  }

  // ---- 4. Exits for every open position (also in dry-run: logged only).
  const open = (state.positions ?? []).filter((p) => p.status === 'open');
  for (const pos of open) {
    try {
      // Exits sell from the wallet that bought the position (positions
      // rotate across wallets since 2026-11-11). Old positions (wallet
      // #1, e.g. DON/CLO/JLT) resolve to #1 — no change for them.
      const posIndex = pos.walletIndex ?? (config.sniperWallet ?? 1);
      const { slot: posWallet, signer: posSigner } = walletFor(posIndex);
      const [progressBps, curve] = await Promise.all([
        withRetry(() => getProgressBps(provider, pos.token)),
        withRetry(() => getCurve(provider, pos.token)),
      ]);
      const graduated = curve.graduated || progressBps >= 10000n;
      if (graduated && !pos.graduatedAtMs) {
        if (live) pos.graduatedAtMs = nowMs;
        // eslint-disable-next-line no-console
        console.log(`  $${pos.symbol ?? pos.token} GRADUATED (first observed now). Check points after this: node scripts/sniper.mjs points`);
      }
      // Profit-first exits (user, 2026-11-11 21:45 WIB): value the
      // remaining balance at the current sell price — quoteSell on the
      // curve, reserves quote once graduated. A failed quote skips only
      // the profit checks (currentValueWei null); time exits still run.
      let currentValueWei = null;
      try {
        const quoteBal = await withRetry(() => erc20(pos.token, provider).balanceOf(posWallet.address));
        if (quoteBal > 0n) {
          currentValueWei = graduated
            ? (await withRetry(() => quoteSellFromReserves(provider, pos.token, quoteBal))).amountOut
            : (await withRetry(() => quoteSell(provider, pos.token, quoteBal))).nativeOut;
        }
      } catch (err) {
        // eslint-disable-next-line no-console
        console.log(`  $${pos.symbol ?? pos.token}: value quote failed (${err.message}) — profit exits skipped this scan.`);
      }
      // Trade-history exits (user, 2026-11-12): no-trade (max 30 min with
      // no transactions after our buy -> sell) and anomaly (a significant
      // holder dumped > maxSellFracBps of their buys -> sell out
      // immediately). One trade-list fetch per open position per scan
      // serves both. A failed lookup skips both rules this scan (values
      // stay undefined) — other exits still run.
      let lastTradeMs;
      let worstSellFracBps;
      let posTrades;
      let outsideBuys;
      if (!graduated) {
        try {
          const res = await withRetry(() => getMissionTrades(pos.token, { limit: 100 }));
          posTrades = res?.trades ?? res ?? [];
          lastTradeMs = lastTradeMsExcludingBuy({ trades: posTrades, buyTx: pos.buyTx });
          const sell = maxSellFracBps({ trades: posTrades });
          worstSellFracBps = sell?.worstBps;
        } catch (err) {
          // eslint-disable-next-line no-console
          console.log(`  $${pos.symbol ?? pos.token}: trade lookup failed (${err.message}) — trying on-chain Trade events.`);
          try {
            const latestBlock = await withRetry(() => provider.getBlockNumber());
            posTrades = await withRetry(() => getOnChainTrades(provider, pos.token, pos.buyBlock ?? Math.max(0, latestBlock - 600), latestBlock));
            lastTradeMs = lastTradeMsExcludingBuy({ trades: posTrades, buyTx: pos.buyTx });
            const sell = maxSellFracBps({ trades: posTrades });
            worstSellFracBps = sell?.worstBps;
          } catch (err2) {
            // eslint-disable-next-line no-console
            console.log(`  $${pos.symbol ?? pos.token}: on-chain trade lookup failed (${err2.message}) — no-trade/anomaly exits skipped this scan.`);
          }
        }
        // 2-BUY CONFIRMATION (user, 2026-11-13): count distinct outside
        // buyers since our buy — from on-chain Transfer logs first
        // (source of truth; the indexer 503s often), cached per
        // position so each scan only fetches new blocks. Falls back to
        // the trade list (>= progressExitMinBuyEth buys) when logs fail;
        // undefined when both fail — the 2-buy trigger is skipped,
        // fail-closed (the 85% cap and other exits still run).
        try {
          const exclude = new Set([
            ...slots.map((s) => s.address.toLowerCase()),
            ...(config.blockedTraders ?? []).map((a) => String(a).toLowerCase()),
            String(curve.creator ?? '').toLowerCase(),
          ]);
          const seen = new Set((pos.outsideBuyers ?? []).map((a) => String(a).toLowerCase()));
          let counted = false;
          if (pos.buyBlock !== undefined && pos.buyBlock !== null) {
            try {
              const latest = await withRetry(() => provider.getBlockNumber());
              const minBuyTokensWei = ethers.parseUnits(String(config.progressExitMinBuyTokens ?? '100000000'), 18);
              const { buyers, checkedBlock } = await withRetry(() => countOutsideBuys(provider, pos.token, pos.outsideBuyersCheckedBlock ?? pos.buyBlock, {
                launchpad: CONTRACTS.launchpad,
                minTokensWei: minBuyTokensWei,
                exclude,
                toBlock: latest,
              }));
              for (const b of buyers) seen.add(b);
              pos.outsideBuyers = [...seen];
              pos.outsideBuyersCheckedBlock = checkedBlock;
              counted = true;
            } catch (err) {
              // eslint-disable-next-line no-console
              console.log(`  $${pos.symbol ?? pos.token}: outside-buy log lookup failed (${err.message}) — trying trade list.`);
            }
          }
          if (!counted && posTrades !== undefined) {
            const fromTrades = qualifyingBuyersFromTrades({
              trades: posTrades,
              buyTx: pos.buyTx,
              boughtAtMs: pos.boughtAtMs,
              minNativeWei: ethers.parseEther(String(config.progressExitMinBuyEth ?? '0.03')),
              exclude,
            });
            for (const b of fromTrades) seen.add(b);
            pos.outsideBuyers = [...seen];
            counted = true;
          }
          if (counted) outsideBuys = seen.size;
        } catch (err) {
          // eslint-disable-next-line no-console
          console.log(`  $${pos.symbol ?? pos.token}: outside-buy count failed (${err.message}) — 2-buy trigger skipped this scan.`);
        }
      }
      // Progress-exit baseline (user, 2026-11-12: the exit fires only
      // on OUTSIDE progress after our buy). Positions bought before
      // this rule have no baseline: record the current progress as the
      // baseline on first evaluation, so the exit unblocks once outside
      // buying adds progressExitMinOutsideBps after that.
      if (pos.progressBpsAtBuy === undefined) {
        pos.progressBpsAtBuy = Number(progressBps);
        // eslint-disable-next-line no-console
        console.log(`  $${pos.symbol ?? pos.token}: progress-exit baseline set to ${Number(progressBps)} bps (bought before the outside-progress rule).`);
      }
      const actions = exitActionsFor(
        { ...pos, graduatedAtMs: pos.graduatedAtMs ?? (graduated ? nowMs : null) },
        nowMs,
        graduated,
        {
          currentValueWei,
          progressBps: Number(progressBps),
          progressExitBps: config.progressExitBps ?? 7500,
          progressExitMinOutsideBps: config.progressExitMinOutsideBps ?? 500,
          progressExitMinBuys: config.progressExitMinBuys ?? 2,
          progressExitCapBps: config.progressExitCapBps ?? 8500,
          outsideBuys,
          takeProfitBps: config.takeProfitBps ?? 5000,
          takeProfitFractionBps: config.takeProfitFractionBps ?? 5000,
          stopLossBps: config.stopLossBps ?? 3000,
          noTradeExitMin: config.noTradeExitMin ?? 30,
          lastTradeMs,
          maxSellFracBps: config.maxSellFracBps ?? 2000,
          worstSellFracBps,
        },
      );
      for (const action of actions) {
        // eslint-disable-next-line no-console
        console.log(`  $${pos.symbol ?? pos.token}: ${action.reason}.`);
        if (!live) {
          // Read-only preview of the streaming decision for router
          // sells (curve sells always return to the wallet).
          let streamNote = '';
          if (!action.type.endsWith('-curve')) {
            const dryBal = await withRetry(() => provider.getBalance(posWallet.address));
            streamNote = profitSafeRecipient({ config, walletBalanceWei: dryBal }) ? ' -> Safe' : ' -> wallet';
          }
          // eslint-disable-next-line no-console
          console.log(`  [dry-run] would ${action.type} (fraction ${action.fractionBps / 100}% of balance)${streamNote}.`);
          continue;
        }
        const balBefore = await withRetry(() => provider.getBalance(posWallet.address));
        const tokenBal = await withRetry(() => erc20(pos.token, provider).balanceOf(posWallet.address));
        if (tokenBal === 0n) {
          pos.soldBps = 10000;
          pos.status = 'closed';
          // eslint-disable-next-line no-console
          console.log('    token balance is 0 — marking closed.');
          continue;
        }
        // amountIn is a fraction of the CURRENT balance (10000 = all of it).
        const amountIn = action.fractionBps >= 10000 ? tokenBal : (tokenBal * BigInt(action.fractionBps)) / 10000n;
        if (amountIn === 0n) {
          // eslint-disable-next-line no-console
          console.log('    sell amount rounds to 0 — skipping (dust position).');
          continue;
        }
        let receipt;
        if (action.type.endsWith('-curve')) {
          // Curve sell (launchpad.sell), including fractional take-profit
          // sells. NOTE: whether sell() pulls tokens via transferFrom
          // (needs approval) is UNVERIFIED from the docs; approve the
          // launchpad first if allowance is insufficient — the same
          // defensive pattern the GB runner uses for router sells.
          await ensureAllowance(pool, posSigner, pos.token, CONTRACTS.launchpad, amountIn, live);
          const quote = await withRetry(() => quoteSell(provider, pos.token, amountIn));
          // Exit slippage (user, 2026-11-12: "atur aja") — exits tolerate
          // 2% (7 reverts at 1% on fast moves); buys stay at 1%.
          // Tolerance is a cap, not a fee: it only bites when the price
          // moved between quote and execution, exactly when the trade
          // would otherwise revert.
          const minOut = computeMinOut(quote.nativeOut, config.exitSlippageBps ?? 200);
          const tx = await broadcast(buildSellRequest({ token: pos.token, tokensIn: amountIn, minNativeOut: minOut }), { confirm: true, signer: posSigner });
          receipt = await waitForReceipt(pool, tx);
          if (receipt.status !== 1) throw new Error(`${action.type} sell reverted: ${tx.hash}`);
          const { nativeOutWei, gasWei } = await sellProceeds(pool, posWallet.address, balBefore, receipt);
          pos.sells.push({ tx: tx.hash, atMs: Date.now(), type: action.type, fractionBps: action.fractionBps, nativeOutWei: nativeOutWei.toString(), gasWei: gasWei.toString() });
          pos.soldBps = Math.min(10000, (pos.soldBps ?? 0) + action.fractionBps);
          if (pos.soldBps >= 10000) pos.status = 'closed';
          saveJson(statePath, state); // persist immediately — see buy save above.
          // eslint-disable-next-line no-console
          console.log(`    ${action.type} sold ${ethers.formatEther(amountIn)} tokens for ${ethers.formatEther(nativeOutWei)} ETH (tx ${tx.hash}). Sold so far: ${pos.soldBps / 100}%.`);
          await notifyTelegram(env, formatSellAlert({ symbol: pos.symbol ?? pos.token, actionType: action.type, nativeOutEth: ethers.formatEther(nativeOutWei), soldBps: pos.soldBps, status: pos.status, txHash: tx.hash, netEth: pos.soldBps >= 10000 ? positionPnl(pos).netEth : null }));
        } else {
          // Router sell (graduated): fraction of the current balance.
          await ensureAllowance(pool, posSigner, pos.token, CONTRACTS.tzeroSwapRouter, amountIn, live);
          const { amountOut } = await withRetry(() => quoteSellFromReserves(provider, pos.token, amountIn));
          const minOut = (amountOut * BigInt(10000 - (config.exitSlippageBps ?? 200))) / 10000n;
          const deadline = Math.floor(Date.now() / 1000) + 1200;
          // Safe-streaming (user, 2026-11-17): proceeds go to the Safe
          // when the selling wallet holds more than the threshold
          // (balBefore, read just above); otherwise back to the wallet
          // so the 1 ETH working capital is never drained. ONLY the
          // `to` field changes — no extra transfer, no new on-chain
          // footprint beyond a field that already existed.
          const safeTo = profitSafeRecipient({ config, walletBalanceWei: balBefore });
          const sellTo = safeTo ?? posWallet.address;
          const tx = await broadcast(
            buildRouterSellRequest({ token: pos.token, amountIn, minOut, to: sellTo, deadline }),
            { confirm: true, signer: posSigner },
          );
          receipt = await waitForReceipt(pool, tx);
          if (receipt.status !== 1) throw new Error(`Router sell reverted: ${tx.hash}`);
          // Proceeds are measured from the Swap event, NOT the wallet
          // balance: when `to` is the Safe the wallet delta is ~0 and
          // would record every streamed sell as a ~100% loss (and trip
          // the daily loss guard). Fail closed when the receipt has no
          // Swap event — the position is left for a reconciled run
          // instead of recording 0 proceeds.
          const swapOutWei = swapEventNativeOutWei(receipt);
          if (swapOutWei === null) throw new Error(`Router sell ${tx.hash}: no Swap event in receipt — cannot measure proceeds, leaving position for reconcile`);
          const gasWei = BigInt(receipt.gasUsed) * BigInt(receipt.gasPrice ?? 0n);
          const nativeOutWei = swapOutWei;
          pos.sells.push({ tx: tx.hash, atMs: Date.now(), type: action.type, fractionBps: action.fractionBps, nativeOutWei: nativeOutWei.toString(), gasWei: gasWei.toString(), ...(safeTo ? { to: safeTo } : {}) });
          pos.soldBps = Math.min(10000, (pos.soldBps ?? 0) + action.fractionBps);
          if (pos.soldBps >= 10000) pos.status = 'closed';
          saveJson(statePath, state); // persist immediately — see buy save above.
          // eslint-disable-next-line no-console
          console.log(`    sold ${ethers.formatEther(amountIn)} tokens for ${ethers.formatEther(nativeOutWei)} ETH (tx ${tx.hash})${safeTo ? ' -> Safe' : ''}. Sold so far: ${pos.soldBps / 100}%.`);
          await notifyTelegram(env, formatSellAlert({ symbol: pos.symbol ?? pos.token, actionType: action.type, nativeOutEth: ethers.formatEther(nativeOutWei), soldBps: pos.soldBps, status: pos.status, txHash: tx.hash, netEth: pos.soldBps >= 10000 ? positionPnl(pos).netEth : null, streamedToSafe: Boolean(safeTo) }));
        }
        await sleep(200);
      }
    } catch (err) {
      // One position's failure must not block the others; next scan retries.
      // eslint-disable-next-line no-console
      console.log(`  $${pos.symbol ?? pos.token} exit failed: ${err.message} — continuing with other positions.`);
    }
  }

  // ---- 5. Summary + state save.
  const pnl = summarizePnl(state.positions ?? []);
  // eslint-disable-next-line no-console
  console.log(`P&L (all sniped positions): spent ${ethers.formatEther(pnl.spentWei)} ETH, received ${ethers.formatEther(pnl.receivedWei)} ETH, net ${pnl.netEth} ETH (${pnl.open} open, ${pnl.closed} closed).`);
  for (const pos of state.positions ?? []) {
    const p = positionPnl(pos);
    // eslint-disable-next-line no-console
    console.log(`  $${pos.symbol ?? pos.token}: ${pos.status}, net ${p.netEth} ETH (buy ${ethers.formatEther(BigInt(pos.buyEthWei ?? '0'))} + gas ${ethers.formatEther(BigInt(pos.buyGasWei ?? '0'))}, sells ${pos.sells.length}).`);
  }
  // Dry-run saves first-seen tracking only (positions/buysToday untouched
  // above); live saves everything.
  saveJson(statePath, state);
  if (!live) {
    // eslint-disable-next-line no-console
    console.log('DRY-RUN — no transaction sent. State saved: first-seen tracking only (positions/buys unchanged). Re-run with --live and enabled:true to execute buys/sells.');
  } else {
    // eslint-disable-next-line no-console
    console.log(`LIVE scan complete. Buys today (UTC ${todayUtc()}): ${state.buysToday}${config.maxBuysPerDayUtc == null ? ' (no daily cap)' : `/${config.maxBuysPerDayUtc}`}.`);
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(`Sniper failed: ${err.message}`);
  process.exit(1);
});
