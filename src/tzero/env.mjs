// Minimal .env reader (no dependency). Only reads key=value lines;
// never logs values. Used by monitor/autofuel for the wallet address and
// optional Telegram credentials.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function loadEnv(root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')) {
  const envPath = join(root, '.env');
  const out = {};
  if (!existsSync(envPath)) return out;
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}
