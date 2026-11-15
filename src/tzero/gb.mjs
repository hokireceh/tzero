// GB runner — pure logic. No network, no signing here.
// One GB mission = one schedule, modelled on the user's example:
//   create -> 5 backers ~30 min apart -> fill only after the last
//   backer's 60-min hold completes -> sell from fill + 70 min.
// Points rules (docs /docs/points): creator +500 on liftoff (>=5
// supporting wallets @ >=0.01 ETH); each backer +150 (max 5/day/wallet);
// fuel 1000 pts per 1 ETH held 60 min (LIFO), max 1 ETH/day/wallet;
// buys in your OWN mission = 0 points — so the creator never backs
// its own mission, and the 5 backers are 5 OTHER wallets.
import { ethers } from 'ethers';

export const GB_BACKER_COUNT = 5;
export const GB_HOLD_MIN = 60;

/**
 * Schedule for a mission created at `createdAtMs`:
 * backer slot i is due at createdAt + i * backerSpacingMin;
 * the earliest fill is lastBackerAt + holdMin (never before the last
 * backer's 60-min hold ends).
 */
export function computeSchedule({ createdAtMs, backerCount = GB_BACKER_COUNT, backerSpacingMin = 30, holdMin = GB_HOLD_MIN }) {
  const backerAtMs = [];
  for (let i = 0; i < backerCount; i++) {
    backerAtMs.push(createdAtMs + i * backerSpacingMin * 60000);
  }
  return { backerAtMs, earliestFillMs: backerAtMs[backerAtMs.length - 1] + holdMin * 60000 };
}

/**
 * Which steps of a mission are due at `nowMs` (pure — the runner checks
 * chain state separately before acting on a fill/sell).
 * Mission shape: { status, createdAtMs, backers: [{walletIndex, atMs}],
 * filledAtMs|null, positionsSold: {walletIndex: true} }.
 * Returns [{type:'backer', slot}, {type:'fill'}, {type:'sell', walletIndex}].
 */
export function dueActions(mission, nowMs, config) {
  const out = [];
  if (!mission || mission.status === 'done' || mission.status === 'cancelled') return out;
  const schedule = computeSchedule({
    createdAtMs: mission.createdAtMs,
    backerCount: config.backerCount ?? GB_BACKER_COUNT,
    backerSpacingMin: config.backerSpacingMin ?? 30,
    holdMin: config.holdMin ?? GB_HOLD_MIN,
  });
  const backed = new Set((mission.backers ?? []).map((b) => b.walletIndex));
  if (mission.status === 'created' || mission.status === 'backing') {
    const nextSlot = (mission.backers ?? []).length;
    if (nextSlot < schedule.backerAtMs.length && nowMs >= schedule.backerAtMs[nextSlot]) {
      out.push({ type: 'backer', slot: nextSlot, dueAtMs: schedule.backerAtMs[nextSlot] });
    }
  }
  const backersDone = (mission.backers ?? []).length >= (config.backerCount ?? GB_BACKER_COUNT);
  if (backersDone && !mission.filledAtMs && nowMs >= schedule.earliestFillMs) {
    out.push({ type: 'fill', dueAtMs: schedule.earliestFillMs });
  }
  if (mission.filledAtMs && nowMs >= mission.filledAtMs + (config.sellDelayMin ?? 70) * 60000) {
    for (const b of mission.backers ?? []) {
      if (!mission.positionsSold?.[b.walletIndex]) out.push({ type: 'sell', walletIndex: b.walletIndex });
    }
  }
  return out;
}

/** UTC date string for daily caps. */
export function todayUtc(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

export function freshDailyUsage(date = new Date()) {
  return { dateUtc: todayUtc(date), crew: {}, fuelWei: {} };
}

export function dailyUsageFor(usage, date = new Date()) {
  if (!usage || usage.dateUtc !== todayUtc(date)) return freshDailyUsage(date);
  return { dateUtc: usage.dateUtc, crew: usage.crew ?? {}, fuelWei: usage.fuelWei ?? {} };
}

/**
 * Can this wallet back this mission right now? Enforces: not the creator
 * (own-mission buys earn 0 points), not already a backer, crew cap
 * (maxCrewPerDay) and fuel cap (maxFuelEthPerDay) for the UTC day.
 */
export function canBack({ walletIndex, mission, dailyUsage, buyWei, config }) {
  if (walletIndex === mission.creatorIndex) return { ok: false, reason: 'creator cannot back its own mission (0 points)' };
  if ((mission.backers ?? []).some((b) => b.walletIndex === walletIndex)) {
    return { ok: false, reason: 'already a backer of this mission' };
  }
  const crewToday = dailyUsage.crew?.[walletIndex] ?? 0;
  if (crewToday >= (config.maxCrewPerDay ?? 5)) return { ok: false, reason: `crew cap reached (${crewToday}/day)` };
  const fuelWei = BigInt(dailyUsage.fuelWei?.[walletIndex] ?? '0');
  const capWei = ethers.parseEther(String(config.maxFuelEthPerDay ?? '1'));
  if (fuelWei + BigInt(buyWei) > capWei) return { ok: false, reason: 'fuel cap reached for today' };
  return { ok: true };
}

/**
 * Wallets committed to an ACTIVE mission (user, 2026-11-12: run 3 GB
 * missions in parallel — 6 wallets each, 6x3=18, the other 2 rotate in —
 * so no wallet sits idle). A wallet is busy when it is the creator or a
 * backer of a mission with status 'created' or 'backing'. Missions that
 * graduated ('filled'/'selling'/'done') free their wallets: their
 * positions are being sold or sold, and the balance is still there for
 * the next mission. A stuck or timed-out backing mission still counts
 * its wallets as busy — its backers are committed to it, and the
 * concurrency limit (not the busy set) is what lets new missions start
 * around it.
 */
export function busyWalletIndices(missions) {
  const busy = new Set();
  for (const m of missions ?? []) {
    if (m?.status !== 'created' && m?.status !== 'backing') continue;
    if (Number.isInteger(m.creatorIndex)) busy.add(m.creatorIndex);
    for (const b of m.backers ?? []) if (Number.isInteger(b?.walletIndex)) busy.add(b.walletIndex);
  }
  return busy;
}

/**
 * Pick the next backer: round-robin across funded wallets (user, 2026-11-11:
 * all 24 wallets share the work — the old lowest-index-first pick meant
 * #1–#6 did everything while #7–#20 sat idle). Starts after `afterIndex`
 * (the last backer used) and wraps around; without an anchor, starts from
 * the lowest index. `busyIndices` (wallets committed to another active
 * mission) are skipped, so parallel missions never double-book a wallet.
 * Returns null when nobody can back.
 */
export function selectBacker({ mission, dailyUsage, buyWei, config, fundedIndices, afterIndex = null, busyIndices = new Set() }) {
  const sorted = [...fundedIndices].sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  let start = 0;
  if (afterIndex !== null && afterIndex !== undefined) {
    const nextPos = sorted.findIndex((i) => i > afterIndex);
    start = nextPos === -1 ? 0 : nextPos;
  }
  for (let k = 0; k < sorted.length; k++) {
    const idx = sorted[(start + k) % sorted.length];
    if (busyIndices.has(idx)) continue;
    if (canBack({ walletIndex: idx, mission, dailyUsage, buyWei, config }).ok) return idx;
  }
  return null;
}

/** Fill wallet: the funded, non-creator backer with the most remaining
 *  daily fuel allowance. Returns null when nobody qualifies. */
export function selectFillWallet({ mission, dailyUsage, config, fundedIndices }) {
  const capWei = ethers.parseEther(String(config.maxFuelEthPerDay ?? '1'));
  let best = null;
  let bestRemaining = -1n;
  for (const idx of fundedIndices) {
    if (idx === mission.creatorIndex) continue;
    if (!(mission.backers ?? []).some((b) => b.walletIndex === idx)) continue;
    const remaining = capWei - BigInt(dailyUsage.fuelWei?.[idx] ?? '0');
    if (remaining > bestRemaining) {
      bestRemaining = remaining;
      best = idx;
    }
  }
  return bestRemaining > 0n ? best : null;
}

/** Tokens on the bonding curve (verified on-chain constant). Progress in
 *  bps = tokens sold / GB_CURVE_SUPPLY * 10000. */
export const GB_CURVE_SUPPLY = 793_100_000;

/**
 * Fill gate — outside buying momentum (MoonPanda lesson, 2026-11-11:
 * a 0.1 ETH fill at ~90% progress into thin outside demand lost
 * ~0.124 ETH; ChiCat/ChiDog graduated on their own WITHOUT a fill and
 * did better). A fill may only fire when OUTSIDERS are buying the
 * token hard — our own buys must never be the reason to fill.
 *
 * Trades shape (API /api/missions/{token}/trades, newest first):
 * {trader, side, nativeAmount (ETH, decimal string), tokenAmount
 * (tokens, decimal string), timestamp (SECONDS)}.
 * Window: trades at/after windowStartMs (the last backer buy — after
 * that point only outside buys can move progress until a fill happens).
 * `fleetAddresses` is every wallet of the automation fleet (creator,
 * backers, fill wallet); trades from them are excluded. The user's
 * guard wallet is NOT a fleet wallet, so its trades count as outside
 * momentum — they are real pool inflows, same as any other buyer.
 *
 * Strong = ALL of: outside buy volume >= minOutsideBuyEth, outside
 * buys moved progress >= minOutsideRiseBps, and the most recent
 * outside buy is within momentumRecencyMin of now. Config lives under
 * config.fill ({requireOutsideMomentum, minOutsideBuyEth,
 * minOutsideRiseBps, momentumRecencyMin}); setting
 * requireOutsideMomentum:false disables the gate (escape hatch).
 * Returns {ok, reason, outsideBuyEth, outsideRiseBps, outsideBuyCount,
 * lastOutsideBuyAtMs}.
 */
export function outsideMomentum({ trades, fleetAddresses, windowStartMs, nowMs, config, curveSupply = GB_CURVE_SUPPLY }) {
  const fillCfg = config?.fill ?? {};
  const zero = { outsideBuyEth: 0, outsideRiseBps: 0, outsideBuyCount: 0, lastOutsideBuyAtMs: null };
  if (fillCfg.requireOutsideMomentum === false) {
    return { ok: true, reason: 'fill gate disabled in config (requireOutsideMomentum:false)', ...zero };
  }
  const fleet = new Set((fleetAddresses ?? []).map((a) => String(a).toLowerCase()));
  const minEth = Number(fillCfg.minOutsideBuyEth ?? '0.02');
  const minRiseBps = fillCfg.minOutsideRiseBps ?? 500;
  const recencyMs = (fillCfg.momentumRecencyMin ?? 30) * 60000;
  let buyEth = 0;
  let buyTokens = 0;
  let count = 0;
  let lastMs = null;
  for (const t of trades ?? []) {
    const tsMs = Number(t?.timestamp ?? 0) * 1000;
    if (!Number.isFinite(tsMs) || tsMs < windowStartMs || tsMs > nowMs + 60000) continue;
    if (String(t?.side ?? '').toLowerCase() !== 'buy') continue;
    if (fleet.has(String(t?.trader ?? '').toLowerCase())) continue;
    const eth = Number(t?.nativeAmount ?? 0);
    const tok = Number(t?.tokenAmount ?? 0);
    if (!Number.isFinite(eth) || !Number.isFinite(tok)) continue;
    buyEth += eth;
    buyTokens += tok;
    count += 1;
    if (lastMs === null || tsMs > lastMs) lastMs = tsMs;
  }
  const riseBps = (buyTokens / curveSupply) * 10000;
  const result = { outsideBuyEth: buyEth, outsideRiseBps: riseBps, outsideBuyCount: count, lastOutsideBuyAtMs: lastMs };
  if (count === 0) return { ok: false, reason: 'no outside buys since the last backer buy', ...result };
  if (buyEth < minEth) {
    return { ok: false, reason: `outside buys ${buyEth.toFixed(4)} ETH < ${minEth} ETH since the last backer buy`, ...result };
  }
  if (riseBps < minRiseBps) {
    return { ok: false, reason: `outside buys moved progress only ${Math.round(riseBps)} bps < ${minRiseBps} bps since the last backer buy`, ...result };
  }
  if (lastMs === null || nowMs - lastMs > recencyMs) {
    const minsAgo = lastMs === null ? null : Math.round((nowMs - lastMs) / 60000);
    return { ok: false, reason: `last outside buy ${minsAgo ?? '?'} min ago — momentum stale (need one within ${fillCfg.momentumRecencyMin ?? 30} min)`, ...result };
  }
  return { ok: true, reason: 'strong outside momentum', ...result };
}

/** Count past creator turns per wallet from mission state (all statuses). */
export function countCreatorTurns(missions) {
  const turns = new Map();
  for (const m of missions ?? []) {
    if (Number.isInteger(m.creatorIndex)) turns.set(m.creatorIndex, (turns.get(m.creatorIndex) ?? 0) + 1);
  }
  return turns;
}

/** Next creator: fewest creator turns first (user, 2026-11-14: every
 * wallet gets its creator share — no wallet creates twice before all 20
 * have created once). `creatorTurns` is the count per wallet from
 * countCreatorTurns(state missions); `busyIndices` (wallets committed to
 * another active mission) are skipped. Ties break to the lowest index. */
export function nextCreatorIndex({ fundedIndices, busyIndices = new Set(), creatorTurns = new Map() }) {
  const turns = (i) => (creatorTurns instanceof Map ? (creatorTurns.get(i) ?? 0) : (creatorTurns[i] ?? 0));
  const sorted = [...fundedIndices].sort((a, b) => a - b).filter((i) => !busyIndices.has(i));
  if (sorted.length === 0) return null;
  sorted.sort((a, b) => turns(a) - turns(b) || a - b);
  return sorted[0];
}

/**
 * Points estimate for a mission (docs rules; API data stays provisional).
 * backerEth is the per-backer buy in ETH (string/number).
 */
export function estimatePoints(mission, backerEth) {
  const backers = (mission.backers ?? []).length;
  const graduated = mission.status === 'filled' || mission.status === 'selling' || mission.status === 'done';
  const creator = graduated && backers >= GB_BACKER_COUNT ? 500 : 0;
  const crew = 150 * backers;
  const fuel = Math.floor(backers * Number(backerEth) * 1000);
  return { creator, crew, fuel, total: creator + crew + fuel };
}

/**
 * Is a mission in 'created'/'backing' stuck? Its next backer slot is due
 * but nobody backed for over `stuckAfterMin` minutes (caps/funds dry).
 * A stuck mission must not block the next mission from starting.
 */
export function backingStuck(mission, nowMs, config, stuckAfterMin = 60) {
  if (!mission || (mission.status !== 'created' && mission.status !== 'backing')) return false;
  const schedule = computeSchedule({
    createdAtMs: mission.createdAtMs,
    backerCount: config.backerCount ?? GB_BACKER_COUNT,
    backerSpacingMin: config.backerSpacingMin ?? 30,
    holdMin: config.holdMin ?? GB_HOLD_MIN,
  });
  const nextSlot = (mission.backers ?? []).length;
  if (nextSlot >= schedule.backerAtMs.length) return false;
  return nowMs > schedule.backerAtMs[nextSlot] + stuckAfterMin * 60000;
}

/**
 * Has a fully-backed mission's wait for natural graduation timed out?
 * After all backers bought and the last 60-min hold completed, a mission
 * whose fill keeps getting skipped by the fill gate waits for natural
 * graduation with status 'backing' — and a backing mission blocks
 * auto-start of the next mission. If it still hasn't graduated
 * `backingWaitTimeoutMin` minutes (config, default 240) after the
 * wait anchor, it stops blocking: the next queued mission may start
 * while this one keeps waiting in state. Its tick still runs every
 * run — when it eventually graduates, the runner marks it 'filled'
 * (curve.graduated check) and its sells are scheduled like any other
 * mission; the timeout only lifts the auto-start block, it never
 * cancels or abandons the mission.
 *
 * Anchor: the schedule's `earliestFillMs` (last backer slot due + the
 * 60-min hold) — deterministic from the mission's creation time, so no
 * new state is needed. It is the *scheduled* hold completion, not the
 * actual last backer buy time (a late backer buy shifts the real hold
 * later, but the mission has still had 7h total by the timeout).
 * Only FULLY-backed missions can time out: a mission with backer slots
 * still pending is governed by `backingStuck`, never by this.
 * Set `backingWaitTimeoutMin: 0` to disable the timeout.
 */
export function backingWaitTimedOut(mission, nowMs, config) {
  if (!mission || (mission.status !== 'created' && mission.status !== 'backing')) return false;
  const backerCount = config?.backerCount ?? GB_BACKER_COUNT;
  if ((mission.backers ?? []).length < backerCount) return false;
  const timeoutMin = config?.backingWaitTimeoutMin ?? 240;
  if (!(timeoutMin > 0)) return false;
  const schedule = computeSchedule({
    createdAtMs: mission.createdAtMs,
    backerCount,
    backerSpacingMin: config?.backerSpacingMin ?? 30,
    holdMin: config?.holdMin ?? GB_HOLD_MIN,
  });
  return nowMs > schedule.earliestFillMs + timeoutMin * 60000;
}

/**
 * Should the auto-loop start the next queued mission now? Pure decision
 * for the 48-hour maximize run (user approved 2026-11-11): up to
 * `maxConcurrentBacking` missions (config, default 1) may back at once —
 * user 2026-11-12: 3 in parallel, 6 wallets each (6x3=18, the other 2
 * rotate in), so no wallet sits idle. A new one starts when fewer than
 * that many missions are actively backing (a stuck or timed-out backing
 * mission does not count toward the limit), the queue is non-empty, at
 * least 6 FREE funded wallets remain (fundedCount here counts only
 * wallets not committed to another active mission), today's crew
 * capacity covers 5 more backers, and the auto window (autoUntilMs)
 * has not ended.
 *
 * Wallet reservation (deadlock 2026-11-15, Chi): a mission's footprint is
 * 6 wallets (1 creator + 5 backers), but `fundedCount` only subtracts
 * wallets that already bought — a half-backed mission still OWES its
 * remaining backer slots. On 2026-11-15 ~17:23, 4 missions with 6
 * pending slots between them plus 8 free wallets passed the old
 * ">= 6 free" check, Mo Bao started, and the loop ended with 5
 * missions needing 30 wallet-slots from 24 wallets (0 free, 6 slots
 * unfillable) — a ~14h stall until the ChiBadger push freed wallets.
 * So the free-wallet bar is now "6 free AFTER reserving every pending
 * backer slot of every active mission": a new mission only starts when
 * the existing missions can still finish. This subsumes the old >= 6
 * check (pending slots are >= 0) and leaves the stuck/timeout cap
 * exclusions untouched — a timed-out mission is fully backed, so it
 * reserves nothing and still never blocks.
 * Returns { ok: true } or { ok: false, reason }.
 */
export function shouldAutoStart({ missions, dailyUsage, fundedCount, queueLength, nowMs, autoUntilMs, config }) {
  if (!autoUntilMs) return { ok: false, reason: 'auto window not configured (autoUntilMs missing)' };
  if (nowMs >= autoUntilMs) return { ok: false, reason: 'auto window ended' };
  if (!queueLength || queueLength <= 0) return { ok: false, reason: 'token queue empty' };
  const backerCount = config?.backerCount ?? GB_BACKER_COUNT;
  const pendingSlots = (missions ?? []).reduce((n, m) => {
    if (m?.status !== 'created' && m?.status !== 'backing') return n;
    return n + Math.max(0, backerCount - ((m.backers ?? []).length));
  }, 0);
  const effectiveFree = (fundedCount ?? 0) - pendingSlots;
  if (effectiveFree < 6) {
    return { ok: false, reason: `only ${fundedCount ?? 0} free funded wallet(s) with ${pendingSlots} backer slot(s) still to fill in active mission(s) — need 6 free after reserving them` };
  }
  const maxConcurrent = config?.maxConcurrentBacking ?? 1;
  const backing = (missions ?? []).filter(
    (m) => (m.status === 'created' || m.status === 'backing')
      && !backingStuck(m, nowMs, config)
      && !backingWaitTimedOut(m, nowMs, config),
  );
  if (backing.length >= maxConcurrent) {
    return { ok: false, reason: `${backing.length} mission(s) already backing (max ${maxConcurrent}): ${backing.map((m) => m.symbol ?? m.id).join(', ')}` };
  }
  const usedCrew = Object.values(dailyUsage?.crew ?? {}).reduce((a, b) => a + (b ?? 0), 0);
  const capacity = (fundedCount ?? 0) * (config.maxCrewPerDay ?? 5);
  const need = config.backerCount ?? GB_BACKER_COUNT;
  if (capacity - usedCrew < need) {
    return { ok: false, reason: `crew capacity exhausted today (${usedCrew}/${capacity} used)` };
  }
  return { ok: true };
}
