// Market-maker monitor — READ-ONLY (dry-run only). No trades, no signer,
// no private keys, no transaction code anywhere in this script.
// Usage:
//   node scripts/mm.mjs watch
// Each run, per own GB token (watchlist from state/gb.json, all missions
// incl. done ones): fetch GET /api/missions/{token}/trades (trades in the
// last 1h) and GET /api/missions/{token}/candles (1h) for the 1h high/low,
// then log the signal. A dip alone is NOT a buy: would-buy needs a dip
// >=10% below the 1h high PLUS a recovery >=10% above the 1h low
// (buyers lifting the price off the low); would-sell needs a rally >=10%
// above the 1h low PLUS the last close still within 10% of the 1h high
// (rally intact). "volume <5 trades/h — MM paused", "no trades for 2h —
// MM stopped for this token". Signals are recorded in state/mm.json.
// Live MM trading is NOT implemented — it needs the user's approval first.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getMissionCandles, getMissionTrades } from '../src/tzero/api.mjs';
import { MM_DEFAULTS, signalFor, watchlistFromGb } from '../src/tzero/mm.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const gbStatePath = join(root, 'state', 'gb.json');
const mmStatePath = join(root, 'state', 'mm.json');

function loadJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, 'utf8'));
}

function saveJson(path, obj) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(obj, null, 2)}\n`);
}

async function main() {
  const command = process.argv[2] ?? 'watch';
  if (command !== 'watch') throw new Error(`Unknown command: ${command} (use watch)`);
  const nowMs = Date.now();
  const gbState = loadJson(gbStatePath, {});
  const watchlist = watchlistFromGb(gbState);
  if (watchlist.length === 0) {
    // eslint-disable-next-line no-console
    console.log('MM watch: no GB tokens in state/gb.json yet — nothing to watch.');
    return;
  }
  // eslint-disable-next-line no-console
  console.log(`MM watch (read-only, no trades): ${watchlist.length} own tokens, dip/rally threshold ${MM_DEFAULTS.dipPct}%, min ${MM_DEFAULTS.minTradesPerHour} trades/h, stop after ${MM_DEFAULTS.stopAfterNoTradesMin} min without trades.`);
  const state = loadJson(mmStatePath, { version: 1, updatedAtMs: null, tokens: {} });
  for (const entry of watchlist) {
    try {
      const [tradesRes, candlesRes] = await Promise.all([
        getMissionTrades(entry.token, { limit: 100 }),
        getMissionCandles(entry.token, '1h'),
      ]);
      const signal = signalFor({
        candles: candlesRes.candles ?? [],
        trades: tradesRes.trades ?? [],
        nowMs,
      });
      state.tokens[entry.token.toLowerCase()] = {
        token: entry.token,
        symbol: entry.symbol,
        status: entry.status,
        ...signal,
        atMs: nowMs,
      };
      // eslint-disable-next-line no-console
      console.log(
        `$${entry.symbol ?? entry.token} [${entry.status ?? '?'}]: ${signal.signal} — ${signal.reason} ` +
          `(trades/h: ${signal.tradesLastHour}, last trade ${signal.lastTradeAgeMin === null ? 'never' : `${Math.round(signal.lastTradeAgeMin)} min ago`}` +
          `${signal.dipPct !== null ? `, dip ${signal.dipPct.toFixed(1)}%, rally ${signal.rallyPct.toFixed(1)}%` : ''})`,
      );
    } catch (err) {
      // One token's failure must not block the others.
      // eslint-disable-next-line no-console
      console.log(`$${entry.symbol ?? entry.token}: watch failed: ${err.message}`);
    }
  }
  state.updatedAtMs = nowMs;
  saveJson(mmStatePath, state);
  // eslint-disable-next-line no-console
  console.log('MM watch complete — signals recorded in state/mm.json. READ-ONLY: no trades were placed.');
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(`MM watch failed: ${err.message}`);
  process.exit(1);
});
