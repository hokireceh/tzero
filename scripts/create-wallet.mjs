// Create the automation wallet — TESTNET ONLY.
// Usage: node scripts/create-wallet.mjs
// Idempotent: if .env already contains TZERO_WALLET_PRIVATE_KEY, it prints
// the existing address and exits WITHOUT generating a new wallet.
// The private key is written to .env (mode 600) and NEVER printed anywhere
// — not to stdout, not to logs. Only the public address is printed.
// This wallet is for Base Sepolia test ETH only. Never reuse it for
// mainnet or real funds.
import { ethers } from 'ethers';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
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
if (env.TZERO_WALLET_PRIVATE_KEY) {
  const existing = new ethers.Wallet(env.TZERO_WALLET_PRIVATE_KEY);
  // eslint-disable-next-line no-console
  console.log(`Wallet already exists in .env — address: ${existing.address}`);
  process.exit(0);
}

const wallet = ethers.Wallet.createRandom();
const lines = [
  '# Automation wallet — Base Sepolia TESTNET ONLY. Never use for mainnet.',
  '# Private key below. Never commit .env, never share it, never paste it in chat.',
  `TZERO_WALLET_ADDRESS=${wallet.address}`,
  `TZERO_WALLET_PRIVATE_KEY=${wallet.privateKey}`,
  '',
];
writeFileSync(envPath, lines.join('\n'), { mode: 0o600 });
chmodSync(envPath, 0o600);
// eslint-disable-next-line no-console
console.log(`Created automation wallet — address: ${wallet.address}`);
console.log('Private key saved to .env (mode 600). It is NOT printed here.');
console.log('Fund it with Base Sepolia test ETH via the faucet links in src/tzero/faucet.mjs.');
