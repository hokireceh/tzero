// Multi-wallet helpers for the automation fleet.
// Wallet #1 is the original automation wallet:
//   TZERO_WALLET_ADDRESS / TZERO_WALLET_PRIVATE_KEY
// Wallets #2..#24 use zero-padded slot keys:
//   TZERO_WALLET_02_ADDRESS / TZERO_WALLET_02_PRIVATE_KEY, ... _24.
// Private keys live ONLY in .env (mode 600) and are never printed.
// This module only derives/handles public addresses.
import { ethers } from 'ethers';

export const TOTAL_WALLETS = 24;

/** Env key names for a wallet slot. Slot 1 is the legacy unnumbered pair. */
export function slotKeys(index) {
  if (!Number.isInteger(index) || index < 1 || index > TOTAL_WALLETS) {
    throw new Error(`Wallet index must be an integer 1..${TOTAL_WALLETS}, got ${index}`);
  }
  if (index === 1) {
    return { addressKey: 'TZERO_WALLET_ADDRESS', privateKeyKey: 'TZERO_WALLET_PRIVATE_KEY' };
  }
  const n = String(index).padStart(2, '0');
  return { addressKey: `TZERO_WALLET_${n}_ADDRESS`, privateKeyKey: `TZERO_WALLET_${n}_PRIVATE_KEY` };
}

/** Derive the checksummed address for a private key. Throws on a bad key. */
export function addressOf(privateKey) {
  return new ethers.Wallet(privateKey).address;
}

/**
 * List the wallet slots present in a parsed env object.
 * Returns [{ index, address, hasKey }] sorted by index. The address is
 * taken from the *_ADDRESS key when present, otherwise derived from the
 * private key (so a hand-edited .env missing the address line still works).
 */
export function listWalletSlots(env) {
  const out = [];
  for (let i = 1; i <= TOTAL_WALLETS; i++) {
    const { addressKey, privateKeyKey } = slotKeys(i);
    const key = env[privateKeyKey];
    if (!key) continue;
    const address = env[addressKey] || addressOf(key);
    if (!ethers.isAddress(address)) throw new Error(`Invalid address for wallet #${i}: ${address}`);
    if (addressOf(key) !== ethers.getAddress(address)) {
      throw new Error(`Wallet #${i}: *_ADDRESS does not match its private key`);
    }
    out.push({ index: i, address: ethers.getAddress(address), hasKey: true });
  }
  return out;
}

/** True when every address in the list is unique (checksummed compare). */
export function allAddressesUnique(slots) {
  const seen = new Set();
  for (const s of slots) {
    const a = ethers.getAddress(s.address);
    if (seen.has(a)) return false;
    seen.add(a);
  }
  return true;
}
