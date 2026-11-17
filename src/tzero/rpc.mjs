// Resilient RPC transport (default: Base Sepolia, chain 84532).
// Decision (user, 2026-11-17 ~19:56 WIB — option (a)): retry/backoff 429
// on gb-runner + publicnode as the second fallback. Infura stays the
// primary; nothing here upgrades to a paid plan or changes provider.
//
// The pool is chain-parameterized (endpoints + chainId constructor
// options) — watch-funding runs a second instance for Sepolia L1 (chain
// 11155111) with the same timeout/rotation/budget machinery. The
// provider is always built with the pool's chainId (staticNetwork), so
// signers attached to it sign for the right chain.
//
// Why this exists: on 2026-11-17 Infura 429'd all day (burst per second,
// NOT the daily quota — Core plan: 3M credits/day, 500 credits/sec) and
// the GB loop stalled — gb-autostart hung >600 s with no output and
// gb-runner ticks timed out. Root causes found in diagnosis:
//   1. ethers v6 JsonRpcProvider has NO per-request timeout by default
//      (FetchRequest defaults to 300_000 ms), so one stalled call can
//      hang a whole run; gb-autostart had no retry or timeout at all.
//   2. gb-runner's local withRetry retried the SAME throttling endpoint
//      and never rotated to another RPC.
//   3. tx.wait() was unwrapped — a 429 during the wait orphaned the
//      position (tx landed, state never recorded it).
// This module fixes all three: 15 s per-request timeout, endpoint
// rotation (primary -> sepolia.base.org -> publicnode, chain id verified
// on every fallback before use), a run-wide retry budget so a tick fails
// fast instead of hanging, and receipt polling that survives rotation.
// Reads are idempotent, so retrying/rotating them is safe. Broadcasts are
// NEVER blindly retried — a 429 on a send has an unknown outcome, so the
// caller verifies by balance delta and fails closed when verification is
// inconclusive (see the verify helpers in scripts/gb-runner.mjs).
// The RPC key (if any) lives in .env and is NEVER logged or written here:
// rotation logs use endpoint indices only, never URLs.
import { ethers } from 'ethers';
import { CHAIN_ID, RPC_URL } from './config.mjs';

export const RPC_CHAIN_ID_HEX = '0x14a34';
export const RPC_REQUEST_TIMEOUT_MS = 15_000;
export const RPC_RUN_BUDGET_MS = 120_000;
export const BROADCAST_PACE_MS = 1000;
export const RPC_FALLBACK_URLS = [
  'https://sepolia.base.org',
  'https://base-sepolia-rpc.publicnode.com',
];
// Primary first, then the public fallbacks; deduped in case the primary
// IS one of the fallbacks (e.g. TZERO_RPC_URL unset).
export const RPC_ENDPOINTS = [...new Set([RPC_URL, ...RPC_FALLBACK_URLS])];

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** True when err is a provider rate limit (429 / -32005 / -32007 /
 *  'compute units'). Mirrors the sniper's isRateLimitError
 *  (scripts/sniper.mjs) plus Infura's -32005 code. */
export function isRateLimitError(err) {
  const msg = err?.error?.message ?? err?.message ?? '';
  return (
    err?.error?.code === -32007 ||
    err?.error?.code === -32005 ||
    err?.error?.code === 429 ||
    err?.code === 429 ||
    /request limit|rate limit|429|too many requests|compute units/i.test(msg)
  );
}

/** Retryable transport failures: rate limits plus timeouts / dropped
 *  connections. A hung Infura edge looks like a TIMEOUT, not a 429 —
 *  both mean "try again (elsewhere)", never "give up immediately". */
export function isRetryableRpcError(err) {
  if (isRateLimitError(err)) return true;
  const code = err?.code ?? err?.error?.code ?? '';
  if (code === 'TIMEOUT' || code === 'SERVER_ERROR' || code === 'NETWORK_ERROR') return true;
  const msg = err?.error?.message ?? err?.message ?? '';
  return /timeout|timed out|fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|socket hang up|network error|503|502|bad gateway|service unavailable/i.test(
    msg,
  );
}

function createProvider(url, timeoutMs, chainId) {
  const req = new ethers.FetchRequest(url);
  req.timeout = timeoutMs;
  return new ethers.JsonRpcProvider(req, chainId, { staticNetwork: true });
}

/**
 * A rotating set of RPC endpoints sharing one retry budget for the run.
 * `provider` always points at the current endpoint; `onRotate(provider,
 * index)` fires after every successful rotation so the caller can
 * rebind its local `provider` variable (closures read it at call time).
 */
export class RpcEndpointPool {
  constructor({
    endpoints = RPC_ENDPOINTS,
    chainId = CHAIN_ID,
    runBudgetMs = RPC_RUN_BUDGET_MS,
    requestTimeoutMs = RPC_REQUEST_TIMEOUT_MS,
    onRotate = null,
  } = {}) {
    if (!Array.isArray(endpoints) || endpoints.length === 0) {
      throw new Error('RpcEndpointPool needs at least one endpoint');
    }
    this.endpoints = [...endpoints];
    this.chainId = chainId;
    this.chainIdHex = `0x${chainId.toString(16)}`;
    this.deadlineAt = Date.now() + runBudgetMs;
    this.runBudgetMs = runBudgetMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.onRotate = typeof onRotate === 'function' ? onRotate : null;
    this.index = 0;
    this.provider = createProvider(this.endpoints[0], requestTimeoutMs, this.chainId);
    this.rotations = 0;
  }

  get urlIndex() {
    return this.index;
  }

  get endpointCount() {
    return this.endpoints.length;
  }

  remainingMs() {
    return this.deadlineAt - Date.now();
  }

  /** Verify the current endpoint answers with the expected chain id. */
  async checkChain() {
    const id = await this.call(() => this.provider.send('eth_chainId', []), { attempts: 3 });
    if (id !== this.chainIdHex) {
      throw new Error(`Wrong chain: ${id}, expected ${this.chainIdHex} (chain ${this.chainId})`);
    }
    return id;
  }

  /**
   * Move to the next endpoint (round-robin) and verify its chain id
   * before it is used for anything — writes especially must never go to
   * an unverified endpoint. Throws when no endpoint verifies.
   */
  async rotate(reason) {
    const tried = new Set([this.index]);
    let lastErr = null;
    while (tried.size < this.endpoints.length) {
      this.index = (this.index + 1) % this.endpoints.length;
      tried.add(this.index);
      this.provider = createProvider(this.endpoints[this.index], this.requestTimeoutMs, this.chainId);
      try {
        const id = await this.provider.send('eth_chainId', []);
        if (id !== this.chainIdHex) throw new Error(`Wrong chain: ${id}, expected ${this.chainIdHex}`);
        this.rotations += 1;
        if (this.onRotate) this.onRotate(this.provider, this.index);
        return this.provider;
      } catch (err) {
        lastErr = err;
      }
    }
    throw new Error(
      `All ${this.endpoints.length} RPC endpoints failed (${reason ?? 'rotate'}): ${lastErr?.message ?? lastErr}`,
    );
  }

  /**
   * Run fn() with backoff+jitter, rotating endpoints on retryable
   * failures. Total time is capped by the run budget — once it is spent
   * the call throws immediately so the run fails fast instead of hanging
   * until the cron timeout. Non-retryable errors throw at once.
   */
  async call(fn, { attempts = 5, baseDelayMs = 500, maxDelayMs = 8000 } = {}) {
    let delay = baseDelayMs;
    for (let i = 0; ; i++) {
      try {
        return await fn();
      } catch (err) {
        if (!isRetryableRpcError(err)) throw err;
        if (i >= attempts - 1) throw err;
        if (this.remainingMs() <= 0) {
          throw new Error(
            `RPC retry budget exhausted (${this.runBudgetMs} ms): ${err?.error?.message ?? err?.message ?? err}`,
          );
        }
        await sleep(delay + Math.random() * 200);
        delay = Math.min(delay * 2, maxDelayMs);
        if (this.remainingMs() <= 0) {
          throw new Error(
            `RPC retry budget exhausted (${this.runBudgetMs} ms): ${err?.error?.message ?? err?.message ?? err}`,
          );
        }
        await this.rotate(isRateLimitError(err) ? 'rate-limited' : 'transport error');
      }
    }
  }
}

/**
 * Receipt wait that survives endpoint rotation: polls
 * getTransactionReceipt on the pool's CURRENT provider (so a 429 on the
 * send endpoint does not orphan the tx), bounded by timeoutMs. Returns
 * the receipt (same shape as tx.wait()). Throws on timeout — the caller
 * must then reconcile by hash/balance, never assume success/failure.
 */
export async function waitForReceipt(pool, tx, { timeoutMs = 120_000, pollMs = 2000 } = {}) {
  const started = Date.now();
  for (;;) {
    const receipt = await pool.call(() => pool.provider.getTransactionReceipt(tx.hash), { attempts: 3 });
    if (receipt) return receipt;
    if (Date.now() - started > timeoutMs) {
      throw new Error(
        `Receipt wait timed out after ${timeoutMs} ms for ${tx.hash} — outcome unknown, reconcile by hash/balance before retrying.`,
      );
    }
    await sleep(pollMs);
  }
}
