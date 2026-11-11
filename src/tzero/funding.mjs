// Funding watcher — pure helpers, no network, no signing.
// Tracks, per wallet, Sepolia ETH that arrived since the last check
// ("pending") and decides how much of it to bridge to Base Sepolia.
import { ethers } from 'ethers';

export const DEFAULT_MIN_NEW_FUNDS_ETH = '0.05';
export const DEFAULT_GAS_RESERVE_ETH = '0.001';

/**
 * Accumulate newly-seen funds for one wallet.
 * - First sight (lastSeenBalanceWei null/undefined): baseline the current
 *   balance, accumulate nothing — existing funds are not "new".
 * - Later: any positive balance delta is added to pending.
 * Returns { pendingWei, lastSeenBalanceWei } (both bigint).
 */
export function accumulatePending({ lastSeenBalanceWei, pendingWei, currentBalanceWei }) {
  const current = BigInt(currentBalanceWei);
  const pending = BigInt(pendingWei ?? 0);
  if (lastSeenBalanceWei === null || lastSeenBalanceWei === undefined) {
    return { pendingWei: pending, lastSeenBalanceWei: current };
  }
  const last = BigInt(lastSeenBalanceWei);
  const delta = current - last;
  return {
    pendingWei: delta > 0n ? pending + delta : pending,
    lastSeenBalanceWei: current,
  };
}

/**
 * How much to bridge now: the pending amount, capped by what the wallet
 * holds above the gas reserve. Returns 0n when the pending amount is below
 * the threshold or the balance does not cover the reserve.
 */
export function bridgeAmountFor({ balanceWei, pendingWei, reserveWei, minNewFundsWei }) {
  const balance = BigInt(balanceWei);
  const pending = BigInt(pendingWei);
  const reserve = BigInt(reserveWei);
  if (pending < BigInt(minNewFundsWei)) return 0n;
  const available = balance - reserve;
  if (available <= 0n) return 0n;
  return pending < available ? pending : available;
}

/** Parse an ETH decimal string to wei. Throws on invalid input. */
export function parseEth(value, label) {
  try {
    const wei = ethers.parseEther(String(value));
    if (wei < 0n) throw new Error('negative');
    return wei;
  } catch {
    throw new Error(`Invalid ${label}: ${value}`);
  }
}
