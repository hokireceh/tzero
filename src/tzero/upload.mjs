// Upload client — endpoints verified against live responses (see docs/endpoints.md).
// GET /api/metadata-upload returns {"enabled":true}; POST /api/metadata-upload
// and POST /api/image-upload both return real Vercel Blob URLs in production
// use — every GB mission's metadata JSON lives on the blob via this flow.
import { API_BASE } from './config.mjs';
import { fetchJson, fetchWithRetry } from './http.mjs';

/** GET /api/metadata-upload — VERIFIED, returns {"enabled":true} (feature flag). */
export async function metadataUploadEnabled(fetchFn) {
  const data = await fetchJson(`${API_BASE}/api/metadata-upload`, { fetchFn });
  return data?.enabled === true;
}

/**
 * POST /api/metadata-upload — VERIFIED (first 200 on 2026-11-11, ChiCat;
 * since then every GB mission's metadata JSON uploaded through this call
 * and re-fetched live from the Vercel Blob URL it returned).
 * Body: {name, symbol, image, description, website, x, telegram}.
 * Success -> {url}; failure -> {error}.
 */
export async function uploadMetadata(fields, fetchFn) {
  const { name, symbol } = fields ?? {};
  if (!name || !symbol) throw new Error('uploadMetadata requires at least name and symbol');
  return fetchJson(`${API_BASE}/api/metadata-upload`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(fields),
    fetchFn,
  });
}

/**
 * POST /api/image-upload — UNVERIFIED.
 * Body is the raw file blob (NOT multipart); header content-type is the
 * file's MIME type. Success -> {url}; failure -> {error}.
 * `file` may be a Buffer, Uint8Array, or Blob.
 */
export async function uploadImage(file, mimeType, fetchFn) {
  if (!mimeType || !mimeType.includes('/')) {
    throw new Error(`uploadImage requires a MIME type, got ${String(mimeType)}`);
  }
  const res = await fetchWithRetry(`${API_BASE}/api/image-upload`, {
    method: 'POST',
    headers: { 'content-type': mimeType, accept: 'application/json' },
    body: file,
    fetchFn,
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON from /api/image-upload: ${text.slice(0, 200)}`);
  }
}
