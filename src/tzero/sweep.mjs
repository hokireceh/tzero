// Sweep (collect-back) helpers — pure functions, no network, no signing.
// A sweep sends (balance - gas reserve) from one automation wallet to a
// destination address the user names. Nothing here touches private keys.
import { ethers } from 'ethers';

// A plain ETH transfer costs exactly 21,000 gas.
export const SWEEP_GAS_LIMIT = 21_000n;
// Reserve 2x the gas cost at the current gas price, so the wallet keeps
// enough to pay for its own sweep transaction.
export const SWEEP_GAS_BUFFER_NUM = 2n;

/** Wei kept in the wallet to pay for the sweep transaction itself. */
export function sweepReserveWei(gasPriceWei) {
  return SWEEP_GAS_LIMIT * BigInt(gasPriceWei) * SWEEP_GAS_BUFFER_NUM;
}

/**
 * Build a sweep transfer request, or null when the balance does not cover
 * the gas reserve (nothing to collect from that wallet).
 * Throws on an invalid address or when the destination is the source wallet.
 */
export function buildSweepRequest({ from, to, balanceWei, gasPriceWei }) {
  if (!ethers.isAddress(from)) throw new Error(`Invalid source address: ${from}`);
  if (!ethers.isAddress(to)) throw new Error(`Invalid destination address: ${to}`);
  if (ethers.getAddress(from) === ethers.getAddress(to)) {
    throw new Error('Destination must differ from the source wallet');
  }
  const reserve = sweepReserveWei(gasPriceWei);
  const balance = BigInt(balanceWei);
  if (balance <= reserve) return null;
  return {
    from: ethers.getAddress(from),
    to: ethers.getAddress(to),
    value: balance - reserve,
    gasLimit: SWEEP_GAS_LIMIT,
    reserveWei: reserve,
  };
}
