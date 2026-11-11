// Smoke test — READ-ONLY live checks. Exits non-zero on any failure.
// Usage: npm run smoke   (or: node scripts/smoke.mjs)
// Checks: /api/home, /api/points/stats, eth_chainId via direct RPC,
// and that the launchpad has deployed code. No signing, no transactions.
import { getHome } from '../src/tzero/api.mjs';
import { getPointsStats } from '../src/tzero/points.mjs';
import { CHAIN_ID, CONTRACTS } from '../src/tzero/config.mjs';
import { assertProviderChain, getProvider, hasCode } from '../src/tzero/chain.mjs';

const failures = [];
function check(name, ok, detail = '') {
  // eslint-disable-next-line no-console
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(name);
}

const home = await getHome().catch((e) => { check('/api/home', false, e.message); return null; });
if (home) {
  check('/api/home', true, `missionsLaunched=${home.stats?.missionsLaunched} liftoffs=${home.stats?.liftoffs}`);
}

const points = await getPointsStats().catch((e) => { check('/api/points/stats', false, e.message); return null; });
if (points) {
  check('/api/points/stats', true, `season=${points.season} status=${points.status} wallets=${points.wallets}`);
}

const provider = getProvider();
try {
  const chainId = await assertProviderChain(provider);
  check('chainId', chainId === BigInt(CHAIN_ID), `chainId=${chainId}`);
} catch (e) {
  check('chainId', false, e.message);
}

for (const [name, address] of Object.entries(CONTRACTS)) {
  try {
    const code = await hasCode(provider, address);
    check(`code:${name}`, code, address);
  } catch (e) {
    check(`code:${name}`, false, e.message);
  }
}

if (failures.length > 0) {
  // eslint-disable-next-line no-console
  console.error(`\nSmoke FAILED: ${failures.join(', ')}`);
  process.exit(1);
}
// eslint-disable-next-line no-console
console.log('\nSmoke OK: all live read-only checks passed.');
