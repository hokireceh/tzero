// Points signal — payload builder only.
// POST /api/points/signal is UNVERIFIED (bundle-only). This module builds
// and validates the payload exactly as the frontend does; it does NOT sign
// anything and does NOT send anything. Signing happens in the user's own
// wallet; sending happens only when the caller explicitly calls
// submitSignal() with a signature obtained from the user.
// Message template (must match the frontend byte-for-byte):
//   Tzero Pre-flight Points: link my X post
//   Wallet: ${address}
//   Post: ${tweetId}
//   Follow @T0dotfun: ${follow ? "yes" : "no"}
//   Issued at: ${issuedAt}
//   Nonce: ${nonce}
import { randomBytes } from 'node:crypto';
import { API_BASE } from './config.mjs';
import { fetchJson } from './http.mjs';

export function parseTweetUrl(tweetUrl) {
  let url;
  try {
    url = new URL(String(tweetUrl));
  } catch {
    throw new Error(`Invalid tweet URL: ${tweetUrl}`);
  }
  if (url.protocol !== 'https:') {
    throw new Error(`Tweet URL must use https: ${tweetUrl}`);
  }
  const host = url.hostname.toLowerCase().replace(/^(www\.|mobile\.)/, '');
  if (host !== 'x.com' && host !== 'twitter.com') {
    throw new Error(`Tweet URL host must be x.com or twitter.com, got ${url.hostname}`);
  }
  const parts = url.pathname.split('/').filter(Boolean);
  let tweetId = null;
  if (parts.length === 3 && parts[1] === 'status') tweetId = parts[2];
  else if (parts.length === 4 && parts[0] === 'i' && parts[1] === 'web' && parts[2] === 'status') {
    tweetId = parts[3];
  }
  if (!tweetId || !/^\d+$/.test(tweetId)) {
    throw new Error(`Could not extract a numeric tweet id from ${tweetUrl}`);
  }
  // Frontend strips leading zeros from the tweet id.
  return tweetId.replace(/^0+/, '') || '0';
}

export function buildSignalMessage({ address, tweetId, follow, issuedAt, nonce }) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error(`Invalid address: ${address}`);
  return [
    'Tzero Pre-flight Points: link my X post',
    `Wallet: ${address}`,
    `Post: ${tweetId}`,
    `Follow @T0dotfun: ${follow ? 'yes' : 'no'}`,
    `Issued at: ${issuedAt}`,
    `Nonce: ${nonce}`,
  ].join('\n');
}

export function newSignalPayload({ address, tweetUrl, follow = false }) {
  const tweetId = parseTweetUrl(tweetUrl);
  const issuedAt = new Date().toISOString();
  const nonce = randomBytes(12).toString('hex'); // 12 random bytes -> 24 hex chars
  const message = buildSignalMessage({ address, tweetId, follow, issuedAt, nonce });
  return {
    address: address.toLowerCase(),
    tweetUrl,
    follow,
    issuedAt,
    nonce,
    message, // sign this exact message with personal_sign; never send the message itself
  };
}

/**
 * Submit a signal AFTER the user has signed `payload.message` in their own
 * wallet. `signature` must be the personal_sign result for that message.
 * The endpoint is unverified — the caller must expect rejection and report it.
 */
export async function submitSignal(payload, signature, fetchFn) {
  if (!payload || typeof payload !== 'object') throw new Error('Missing signal payload');
  if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]+$/.test(signature)) {
    throw new Error('Missing or invalid signature: the user must sign the message in their wallet first');
  }
  const body = {
    address: payload.address,
    tweetUrl: payload.tweetUrl,
    follow: payload.follow,
    issuedAt: payload.issuedAt,
    nonce: payload.nonce,
    signature,
  };
  return fetchJson(`${API_BASE}/api/points/signal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
    fetchFn,
  });
}
