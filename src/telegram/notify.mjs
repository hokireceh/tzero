// Telegram Bot API client. Verified against Bot API 10.4 (2026-11-09,
// changelog core.telegram.org/bots/api-changelog). getMe + sendMessage are
// long-stable methods. Alerts use parse_mode 'HTML' + link_preview_options
// { is_disabled: true }; every caller MUST escape dynamic text with
// escapeHtml() — token symbols/names are user-generated on the launchpad.
// Token + chat id come ONLY from the user (environment variables). Never
// commit them, never log the token.
const TELEGRAM_API = 'https://api.telegram.org';
// A Telegram call must never hang a scan: 10s is plenty for sendMessage /
// editMessageText, and the callers treat a timeout like any other failure.
export const TELEGRAM_TIMEOUT_MS = 10000;

/** Escape HTML-sensitive characters for parse_mode 'HTML' (pure). */
export function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function requireToken(token) {
  const value = token ?? process.env.TELEGRAM_BOT_TOKEN;
  if (!value) {
    throw new Error('Missing Telegram bot token: set TELEGRAM_BOT_TOKEN (from the user only)');
  }
  return value;
}

async function callApi(token, method, body) {
  const url = `${TELEGRAM_API}/bot${token}/${method}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.ok !== true) {
    const detail = data?.description ?? data?.error_code ?? res.status;
    throw new Error(`Telegram API ${method} failed: ${detail}`);
  }
  return data.result;
}

/**
 * Throttled sender factory: Telegram allows ~1 message/sec to the same
 * chat, so a burst (a buy + several sells in one scan) would otherwise
 * lose alerts to rate-limit errors. Calls are serialized through a
 * promise chain with at least `minGapMs` between sends. A failed send
 * never blocks the next one (the chain survives rejections); the
 * returned promise still rejects to its caller so failures stay visible.
 * Pure factory — testable with a fake sender.
 */
export function createThrottledSender(send, minGapMs = 1100) {
  let chain = Promise.resolve();
  let lastSentAt = 0;
  return (args) => {
    const run = chain.then(async () => {
      const wait = minGapMs - (Date.now() - lastSentAt);
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      try {
        return await send(args);
      } finally {
        // Space attempts, not just successes — a failed send still counts
        // against the per-chat rate limit.
        lastSentAt = Date.now();
      }
    });
    // Keep the chain alive even if one send fails.
    chain = run.catch(() => {});
    return run;
  };
}

/** GET-equivalent health check: GET /bot<token>/getMe, no parameters. */
export async function getMe(token) {
  return callApi(requireToken(token), 'getMe', {});
}

/** POST /bot<token>/editMessageText — edit a message the bot previously sent.
 * Same rules as sendMessage: `text` 1-4096 chars, escaped by the caller,
 * parse_mode 'HTML' + disabled link previews. A no-change edit raises
 * "message is not modified" — callers treat that as success. */
export async function editMessageText({ token, chatId, messageId, text } = {}) {
  const chat = chatId ?? process.env.TELEGRAM_CHAT_ID;
  if (!chat) {
    throw new Error('Missing Telegram chat id: set TELEGRAM_CHAT_ID (from the user only)');
  }
  if (!Number.isInteger(messageId) || messageId < 1) {
    throw new Error(`Invalid Telegram message_id to edit: ${messageId}`);
  }
  if (typeof text !== 'string' || text.length < 1 || text.length > 4096) {
    throw new Error(`Telegram text must be 1-4096 characters, got ${text?.length ?? 0}`);
  }
  return callApi(requireToken(token), 'editMessageText', {
    chat_id: chat,
    message_id: messageId,
    text,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
  });
}

/** POST /bot<token>/sendMessage. `text` is required, 1-4096 chars.
 * parse_mode 'HTML' + disabled link previews (link_preview_options is the
 * modern field that replaced disable_web_page_preview, Bot API 7.0+). */
export async function sendMessage({ token, chatId, text, disableNotification = false } = {}) {
  const chat = chatId ?? process.env.TELEGRAM_CHAT_ID;
  if (!chat) {
    throw new Error('Missing Telegram chat id: set TELEGRAM_CHAT_ID (from the user only)');
  }
  if (typeof text !== 'string' || text.length < 1 || text.length > 4096) {
    throw new Error(`Telegram text must be 1-4096 characters, got ${text?.length ?? 0}`);
  }
  return callApi(requireToken(token), 'sendMessage', {
    chat_id: chat,
    text,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    disable_notification: disableNotification,
  });
}
