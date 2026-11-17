// Pure Telegram alert formatters for sniper trade events (Bot API 10.4,
// parse_mode 'HTML'). All dynamic text is escaped with escapeHtml() —
// token symbols and mission names are user-generated on the launchpad.
// No network here; the runner sends the returned text via notifyTelegram.
// Offline tests: tests/telegram.test.mjs.
import { escapeHtml } from './notify.mjs';

/** Short human label for an exit action type (falls back to the raw type). */
const EXIT_LABELS = {
  'progress-exit-curve': 'progress exit',
  'take-profit-curve': 'take-profit',
  'stop-loss-curve': 'stop-loss',
  'stop-loss-router': 'stop-loss (router)',
  'no-trade-curve': 'no-trade exit',
  'anomaly-sell-curve': 'anomaly exit',
  'cut-loss-curve': 'cut-loss',
  'sell-half-router': 'liftoff 50% (router)',
  'sell-rest-router': 'liftoff rest (router)',
  'force-sell-router': 'force-sell (router)',
};

const exitLabel = (actionType) => EXIT_LABELS[actionType] ?? String(actionType ?? 'sell');

/** Buy alert: size, tier, wallet, progress at entry, tx hash. */
export function formatBuyAlert({ symbol, buyEth, tier, walletIndex, progressBps, txHash }) {
  const progress =
    progressBps === null || progressBps === undefined
      ? '?'
      : `${(Number(progressBps) / 100).toFixed(0)}%`;
  return `🟢 <b>BOUGHT</b> ${escapeHtml(buyEth)} ETH [${escapeHtml(tier)}] of $${escapeHtml(symbol ?? '?')} (wallet #${walletIndex}) @ ${progress} progress\ntx <code>${escapeHtml(txHash)}</code>`;
}

/**
 * Sell alert: exit label, proceeds, % sold, tx hash. When the position
 * just closed (soldBps >= 10000) and `netEth` is given, the final P&L is
 * included — the number that matters. For a partial sell (e.g. the 50%
 * take-profit) no P&L is shown: received is below buy cost until the
 * rest sells, so a net there would mislead.
 */
export function formatSellAlert({ symbol, actionType, nativeOutEth, soldBps, status, txHash, netEth = null, streamedToSafe = false }) {
  const closed = Number(soldBps) >= 10000;
  let pnl = '';
  if (closed && netEth !== null && netEth !== undefined) {
    const net = Number(netEth);
    if (Number.isFinite(net)) {
      pnl = ` — <b>net ${net >= 0 ? '+' : ''}${net.toFixed(4)} ETH</b>`;
    }
  }
  const closedTag = closed || status === 'closed' ? ' — <b>position CLOSED</b>' : '';
  const streamTag = streamedToSafe ? ' → Safe' : '';
  return `🔴 <b>$${escapeHtml(symbol ?? '?')}</b> ${escapeHtml(exitLabel(actionType))} → sold for ${escapeHtml(nativeOutEth)} ETH (${Number(soldBps) / 100}% sold${closedTag}${pnl})${streamTag}\ntx <code>${escapeHtml(txHash)}</code>`;
}
