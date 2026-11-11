// Faucet session watcher — READ-ONLY monitoring of a pk910 PoW faucet
// mining session by default. It only calls GET /api/getSessionStatus
// (public, no auth). With --claim it ALSO calls POST /api/claimReward —
// but ONLY when the session has an explicit per-session approval recorded
// in state (autoClaim: true) AND the mined balance reached the target.
// Claiming is never the default: every session needs the user's own
// approval, one session at a time. It NEVER calls /startSession.
//
// Usage:
//   node scripts/watch-faucet-session.mjs --session <uuid> [--target 2.5] [--claim]
// Prints a report line only when something reportable happened:
//   - the mined balance crossed a 0.5 ETH milestone not yet reported
//   - the session status changed (no longer "running")
//   - a claim appeared (details.claim non-null) or was executed by --claim
//   - the session is unknown / the API errors
// Otherwise prints "no change" and exits 0. State lives in
// state/faucet-session-state.json so milestones are reported once.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { ethers } from 'ethers';
import { fetchJson, fetchWithRetry } from '../src/tzero/http.mjs';

const FAUCET_API = 'https://sepolia-faucet.pk910.de/api';
const STATE_PATH = new URL('../state/faucet-session-state.json', import.meta.url).pathname;
const MILESTONE_STEP_ETH = 0.5;

function parseArgs(argv) {
  const out = { target: 2.5, claim: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--session') out.session = argv[++i];
    else if (argv[i] === '--target') out.target = Number(argv[++i]);
    else if (argv[i] === '--state') out.state = argv[++i];
    else if (argv[i] === '--claim') out.claim = true;
    else throw new Error(`unknown arg: ${argv[i]}`);
  }
  if (!out.session) throw new Error('usage: watch-faucet-session.mjs --session <uuid> [--target 2.5] [--claim]');
  return out;
}

function loadState(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return {};
  }
}

function saveState(path, state) {
  mkdirSync(new URL('../state/', import.meta.url).pathname, { recursive: true });
  writeFileSync(path, JSON.stringify(state, null, 2) + '\n');
}

/**
 * Claim the session's mined reward. Wire format verified from the
 * faucet's own client bundle (powfaucet.js, submitClaim/claimReward):
 * POST /api/claimReward, Content-Type application/json, body
 * {"session": "<uuid>"}. No wallet, no signature — the session UUID
 * is the only credential. Returns the parsed JSON response; the client
 * treats status === "failed" as an error (with failedCode/failedReason).
 */
async function claimSession(session) {
  const res = await fetchWithRetry(`${FAUCET_API}/claimReward`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session }),
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON from claimReward: ${text.slice(0, 200)}`);
  }
}

function formatEta(hours) {
  if (!Number.isFinite(hours) || hours <= 0) return 'n/a';
  if (hours < 1) return `~${Math.round(hours * 60)} menit`;
  return `~${hours.toFixed(1)} jam`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const statePath = args.state ?? STATE_PATH;
  const state = loadState(statePath);
  const nowMs = Date.now();

  let res;
  try {
    res = await fetchJson(
      `${FAUCET_API}/getSessionStatus?session=${encodeURIComponent(args.session)}&details=1`,
    );
  } catch (e) {
    console.log(`FAUCET SESSION ERROR: ${e.message}`);
    process.exitCode = 1;
    return;
  }
  if (!res || typeof res !== 'object' || !('status' in res)) {
    console.log(`FAUCET SESSION ERROR: unexpected response for session ${args.session}`);
    process.exitCode = 1;
    return;
  }

  const balanceEth = Number(ethers.formatEther(BigInt(res.balance ?? '0')));
  const status = res.status;
  const target = (res.target ?? '').toLowerCase();
  const hashrate = res.details?.data?.['pow.hashrate'];
  const shareCount = res.details?.data?.['pow.shareCount'];
  const claim = res.details?.claim ?? null;
  const timeoutMs = (res.tasks?.[0]?.timeout ?? 0) * 1000;

  const prev = state[args.session] ?? {};
  const prevBalance = typeof prev.lastBalanceEth === 'number' ? prev.lastBalanceEth : null;
  const prevMilestone = typeof prev.lastMilestoneEth === 'number' ? prev.lastMilestoneEth : 0;
  const prevStatus = prev.lastStatus ?? null;
  const prevClaim = prev.claimSeen ?? false;

  // Mining rate + rough ETA from the previous check (only when both exist).
  let ratePerHour = null;
  if (prevBalance !== null && prev.lastCheckMs && nowMs > prev.lastCheckMs) {
    const dtH = (nowMs - prev.lastCheckMs) / 3_600_000;
    if (dtH > 0) ratePerHour = (balanceEth - prevBalance) / dtH;
  }
  const etaToTarget = ratePerHour !== null && ratePerHour > 0
    ? (args.target - balanceEth) / ratePerHour
    : null;

  const crossedMilestone = Math.floor(balanceEth / MILESTONE_STEP_ETH) * MILESTONE_STEP_ETH;
  const events = [];
  if (crossedMilestone > prevMilestone) {
    events.push(`milestone ${crossedMilestone.toFixed(1)} ETH`);
  }
  if (prevStatus !== null && status !== prevStatus) {
    events.push(`status berubah: ${prevStatus} -> ${status}`);
  }
  if (claim && !prevClaim) {
    events.push(`claim terdeteksi (${JSON.stringify(claim).slice(0, 200)})`);
  }
  if (timeoutMs && nowMs > timeoutMs && status === 'running') {
    events.push('jendela mining 12 jam habis tapi status masih running');
  }

  // Auto-claim (opt-in, per-session approval only): --claim AND the state
  // entry has autoClaim: true AND balance reached the target AND the
  // session is still running AND no claim has been recorded yet.
  // The claim sends the mined reward to the session's fixed target
  // address (no wallet interaction). A failed claim is reported as an
  // event and retried on the next run (balance stays >= target).
  let claimResult = null;
  let claimError = null;
  const claimApproved = prev.autoClaim === true;
  const claimDone = prev.claimed === true || prevClaim;
  if (args.claim && !claimDone && status === 'running' && balanceEth >= args.target) {
    if (!claimApproved) {
      events.push('klaim DITAHAN: sesi ini belum ada approval auto-claim (autoClaim bukan true di state)');
    } else {
      try {
        claimResult = await claimSession(args.session);
        if (claimResult && claimResult.status === 'failed') {
          throw new Error(
            `[${claimResult.failedCode ?? '?'}] ${claimResult.failedReason ?? 'claim failed'}`,
          );
        }
        events.push(`KLAIM BERHASIL: ${balanceEth.toFixed(4)} ETH -> ${target || '(target sesi)'}`);
      } catch (e) {
        claimError = e.message;
        events.push(`KLAIM GAGAL: ${claimError}`);
      }
    }
  }

  const next = {
    ...prev,
    lastBalanceEth: balanceEth,
    lastMilestoneEth: Math.max(prevMilestone, crossedMilestone),
    lastStatus: status,
    lastCheckMs: nowMs,
    claimSeen: prevClaim || Boolean(claim) || Boolean(claimResult),
    target,
  };
  if (claimResult) {
    next.claimed = true;
    next.claimedAtMs = nowMs;
    next.claimedEth = balanceEth;
    next.claimResponse = claimResult;
  }
  if (claimError) next.lastClaimError = claimError;
  saveState(statePath, { ...state, [args.session]: next });

  if (events.length === 0) {
    console.log(
      `no change: session ${args.session.slice(0, 8)}… status=${status} balance=${balanceEth.toFixed(4)} ETH`
      + (hashrate ? ` hashrate=${Math.round(hashrate)} H/s` : ''),
    );
    return;
  }

  console.log(`FAUCET SESSION ${args.session}`);
  console.log(`  status: ${status} | target: ${target || '(unknown)'}`);
  console.log(`  balance: ${balanceEth.toFixed(4)} ETH (target klaim ${args.target} ETH)`);
  if (hashrate) console.log(`  hashrate: ${Math.round(hashrate)} H/s | shares: ${shareCount ?? '?'}`);
  if (timeoutMs) {
    console.log(`  jendela mining berakhir: ${new Date(timeoutMs).toISOString()} (${new Date(timeoutMs).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })} WIB)`);
  }
  if (ratePerHour !== null) {
    console.log(`  laju sejak cek terakhir: ${ratePerHour.toFixed(4)} ETH/jam | ETA ke ${args.target} ETH: ${formatEta(etaToTarget)}`);
  }
  console.log(`  peristiwa: ${events.join('; ')}`);
}

main().catch((e) => {
  console.log(`FAUCET SESSION ERROR: ${e.message}`);
  process.exitCode = 1;
});
