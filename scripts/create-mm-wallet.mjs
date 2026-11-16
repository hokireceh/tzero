// Create the dedicated MM / standalone-trading wallet — TESTNET ONLY.
// Usage: node scripts/create-mm-wallet.mjs
// Idempotent: if .env already contains MM_WALLET_PRIVATE_KEY, it prints
// the existing address and exits WITHOUT generating a new wallet.
// The private key is written to .env (mode 600) and NEVER printed anywhere
// — not to stdout, not to logs. Only the public address is printed.
// Purpose (user, 2026-11-14): a wallet OUTSIDE the 24 fleet wallets, so
// market-making trials and future $T0 buys never touch fleet wallets and
// never disturb the GB loop / sniper. This wallet is NOT in
// config/wallets.json, so gb-runner / sniper / t0-plan fleet slots ignore it.
// Fund it manually (user) with Base Sepolia test ETH. Testnet only.
import { ethers } from 'ethers';
import { chmodSync, existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = join(root, '.env');

function readEnv() {
  if (!existsSync(envPath)) return {};
  const out = {};
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

const env = readEnv();
if (env.MM_WALLET_PRIVATE_KEY) {
  const existing = new ethers.Wallet(env.MM_WALLET_PRIVATE_KEY);
  // eslint-disable-next-line no-console
  console.log(`MM wallet already exists in .env — address: ${existing.address}`);
  process.exit(0);
}

const wallet = ethers.Wallet.createRandom();
const lines = [
  '',
  '# MM / standalone-trading wallet — Base Sepolia TESTNET ONLY. Never use for mainnet.',
  '# Created 2026-11-14 for MM trials + future $T0 buys, outside the 24 fleet wallets.',
  '# Private key below. Never commit .env, never share it, never paste it in chat.',
  `MM_WALLET_ADDRESS=${wallet.address}`,
  `MM_WALLET_PRIVATE_KEY=${wallet.privateKey}`,
  '',
];
appendFileSync(envPath, lines.join('\n'));
chmodSync(envPath, 0o600);
// eslint-disable-next-line no-console
console.log(`Created MM wallet — address: ${wallet.address}`);
console.log('Private key saved to .env (mode 600). It is NOT printed here.');
console.log('Fund it manually with Base Sepolia test ETH.');
