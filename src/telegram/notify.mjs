// Telegram Bot API client (docs: https://core.telegram.org/bots/api, Bot API 10.4).
// Verified from official docs. Token + chat id come ONLY from the user
// (environment variables). Never commit them, never log the token.
const TELEGRAM_API = 'https://api.telegram.org';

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
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.ok !== true) {
    const detail = data?.description ?? data?.error_code ?? res.status;
    throw new Error(`Telegram API ${method} failed: ${detail}`);
  }
  return data.result;
}

/** GET-equivalent health check: GET /bot<token>/getMe, no parameters. */
export async function getMe(token) {
  return callApi(requireToken(token), 'getMe', {});
}

/** POST /bot<token>/sendMessage. `text` is required, 1-4096 chars. */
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
    disable_notification: disableNotification,
  });
}
