// Create automation wallets #2..#20 (wallet #1 already exists).
// Usage: node scripts/create-wallets.mjs
// Idempotent: slots that already have a private key in .env are reused
// (address derived from the key), never regenerated. New keys are appended
// to .env (mode 600) and NEVER printed — only public addresses are printed.
// A funding checklist with all 20 addresses (no keys) is written to
// config/wallets.json.
// TESTNET ONLY — Base Sepolia test ETH. Never reuse these for mainnet.
import { ethers } from 'ethers';
import { appendFileSync, chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../src/tzero/env.mjs';
import { TOTAL_WALLETS, addressOf, listWalletSlots, slotKeys } from '../src/tzero/wallets.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = join(root, '.env');
const walletsJsonPath = join(root, 'config', 'wallets.json');

const env = loadEnv(root);
if (!env.TZERO_WALLET_PRIVATE_KEY) {
  // eslint-disable-next-line no-console
  console.error('Wallet #1 is missing from .env — run scripts/create-wallet.mjs first.');
  process.exit(1);
}

const created = [];
const reused = [];
for (let i = 2; i <= TOTAL_WALLETS; i++) {
  const { addressKey, privateKeyKey } = slotKeys(i);
  if (env[privateKeyKey]) {
    reused.push({ index: i, address: addressOf(env[privateKeyKey]) });
    continue;
  }
  const wallet = ethers.Wallet.createRandom();
  const lines = [
    `# Automation wallet #${i} — Base Sepolia TESTNET ONLY.`,
    `${addressKey}=${wallet.address}`,
    `${privateKeyKey}=${wallet.privateKey}`,
    '',
  ];
  if (!existsSync(envPath)) {
    writeFileSync(envPath, '', { mode: 0o600 });
  }
  appendFileSync(envPath, lines.join('\n'));
  env[privateKeyKey] = wallet.privateKey;
  env[addressKey] = wallet.address;
  created.push({ index: i, address: wallet.address });
}
chmodSync(envPath, 0o600);
const mode = (statSync(envPath).mode & 0o777).toString(8);
if (mode !== '600') throw new Error(`.env mode is ${mode}, expected 600 — refusing to continue`);

const slots = listWalletSlots(loadEnv(root));
if (slots.length !== TOTAL_WALLETS) {
  throw new Error(`Expected ${TOTAL_WALLETS} wallets in .env, found ${slots.length}`);
}
const addresses = slots.map((s) => s.address);
if (new Set(addresses).size !== addresses.length) {
  throw new Error('Duplicate wallet addresses detected — refusing to write wallets.json');
}
writeFileSync(
  walletsJsonPath,
  `${JSON.stringify({ total: TOTAL_WALLETS, wallets: slots.map((s) => ({ index: s.index, address: s.address })) }, null, 2)}\n`,
);

// eslint-disable-next-line no-console
console.log(`Automation fleet: ${slots.length} wallets (created now: ${created.length}, reused: ${reused.length}).`);
for (const s of slots) {
  // eslint-disable-next-line no-console
  console.log(`  #${String(s.index).padStart(2, '0')}  ${s.address}`);
}
// eslint-disable-next-line no-console
console.log(`Private keys: .env only (mode ${mode}), never printed. Addresses: ${walletsJsonPath}`);
