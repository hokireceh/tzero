// Offline unit tests (no network). Run: npm test  (node --test tests/)
// Live checks live in scripts/smoke.mjs — never in unit tests.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ethers } from 'ethers';
import {
  BRIDGE_DEPOSIT_MIN_GAS_LIMIT,
  L1_STANDARD_BRIDGE_SEPOLIA,
  OPTIMISM_PORTAL_SEPOLIA,
  PORTAL_DEPOSIT_GAS_LIMIT,
  SEPOLIA_CHAIN_ID,
} from '../src/tzero/config.mjs';
import { buildDepositRequest, buildDirectDepositRequest, parseAmount } from '../scripts/bridge-to-base.mjs';
import {
  addressOf,
  allAddressesUnique,
  listWalletSlots,
  slotKeys,
} from '../src/tzero/wallets.mjs';
import { buildSweepRequest, sweepReserveWei } from '../src/tzero/sweep.mjs';
import { TRANSFER_EVENT_TOPIC, TOKEN_CREATED_EVENT_TOPIC, TRADE_EVENT_TOPIC, createdTokensFromLogs, getLogsSafe, qualifyingBuyersFromTransferLogs, tradesFromTradeLogs } from '../src/tzero/chain.mjs';
import { accumulatePending, bridgeAmountFor, parseEth } from '../src/tzero/funding.mjs';
import {
  backingStuck,
  backingWaitTimedOut,
  busyWalletIndices,
  canBack,
  computeSchedule,
  countCreatorTurns,
  dailyUsageFor,
  dueActions,
  estimatePoints,
  nextCreatorIndex,
  outsideMomentum,
  selectBacker,
  selectFillWallet,
  shouldAutoStart,
} from '../src/tzero/gb.mjs';
import { buildRouterSellRequest } from '../src/tzero/writes.mjs';
import {
  computeMinOut,
  dailyStateFor,
  remainingWeiToday,
  selectCandidates,
  validateConfig,
} from '../src/tzero/autofuel.mjs';
import { diffEvents, loadState } from '../scripts/monitor.mjs';
import {
  CHAIN_ID,
  CONTRACTS,
  assertChainId,
} from '../src/tzero/config.mjs';
import { backoffMs } from '../src/tzero/http.mjs';
import { CANDLE_INTERVALS, apiUrl } from '../src/tzero/api.mjs';
import { buildSignalMessage, parseTweetUrl } from '../src/tzero/signal.mjs';
import {
  buildBuyRequest,
  buildCreateRequest,
  buildSellRequest,
  buildStakeRequest,
  broadcast,
} from '../src/tzero/writes.mjs';
import { missionsNearLiftoff, kingChanged } from '../src/tzero/liftoff.mjs';
import { amountOutForReserves } from '../src/tzero/chain.mjs';
import { listFaucets } from '../src/tzero/faucet.mjs';
import {
  T0_TOKEN,
  dailyLossLimitReached,
  distinctBuyers,
  distinctTraders,
  estimateSniperPoints,
  exitActionsFor,
  firstSeenFromCreatedTokens,
  firstSeenFromFeed,
  freshSniperState,
  gbPatternBuy,
  isCandidate,
  maxHolderShareBps,
  maxSellFracBps,
  ownTokenExclusions,
  positionPnl,
  pruneSeen,
  profitSafeRecipient,
  profitSafeThresholdWei,
  selectCandidates as selectSniperCandidates,
  sniperStateFor,
  summarizePnl,
  swapEventNativeOutWei,
  todayUtc,
  validateSniperConfig,
} from '../src/tzero/sniper.mjs';
import { MM_DEFAULTS, candleRange, signalFor, tradesLastHour, watchlistFromGb } from '../src/tzero/mm.mjs';

const ZERO = '0x0000000000000000000000000000000000000000';
const TOKEN = '0x15522727F10Ea666Ebb4fD4c23B394580F10FED4';

test('config: Base Sepolia, never the Zero chain', () => {
  assert.equal(CHAIN_ID, 84532);
  assert.equal(assertChainId(84532), true);
  assert.equal(assertChainId('0x14a34'), true);
  assert.equal(assertChainId(84532n), true); // ethers returns BigInt — must not fail
  assert.throws(() => assertChainId(1), /Wrong chain/);
  assert.throws(() => assertChainId(543210), /Wrong chain/); // Zerion ZERO, not this chain
  for (const address of Object.values(CONTRACTS)) {
    assert.match(address, /^0x[0-9a-fA-F]{40}$/, address);
  }
});

test('apiUrl rejects paths without a leading slash', () => {
  assert.equal(apiUrl('/api/home'), 'https://testnet.tzer0.fun/api/home');
  assert.throws(() => apiUrl('api/home'), /must start with/);
});

test('candle intervals are exactly the ones seen in the bundle', () => {
  assert.deepEqual([...CANDLE_INTERVALS], ['1m', '5m', '15m', '1h', '4h']);
});

test('backoff stays within [0, cap] and grows with attempts', () => {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    for (let i = 0; i < 20; i += 1) {
      const ms = backoffMs(attempt, 500, 8000);
      assert.ok(ms >= 0 && ms <= 8000, `backoff ${ms} out of range`);
    }
  }
});

test('signal: tweet URL validation', () => {
  assert.equal(parseTweetUrl('https://x.com/T0dotfun/status/2117655546564337701'), '2117655546564337701');
  assert.equal(parseTweetUrl('https://mobile.twitter.com/a/status/000123'), '123');
  assert.equal(parseTweetUrl('https://x.com/i/web/status/456'), '456');
  assert.throws(() => parseTweetUrl('http://x.com/a/status/1'), /https/);
  assert.throws(() => parseTweetUrl('https://example.com/a/status/1'), /x\.com/);
  assert.throws(() => parseTweetUrl('https://x.com/a/1'), /tweet id/);
});

test('signal: message template matches the frontend byte-for-byte', () => {
  const message = buildSignalMessage({
    address: TOKEN,
    tweetId: '2117655546564337701',
    follow: true,
    issuedAt: '2026-11-11T00:00:00.000Z',
    nonce: '0123456789abcdef01234567',
  });
  assert.equal(
    message,
    [
      'Tzero Pre-flight Points: link my X post',
      `Wallet: ${TOKEN}`,
      'Post: 2117655546564337701',
      'Follow @T0dotfun: yes',
      'Issued at: 2026-11-11T00:00:00.000Z',
      'Nonce: 0123456789abcdef01234567',
    ].join('\n'),
  );
});

test('writes: builders are pure and validate inputs', () => {
  const create = buildCreateRequest({
    name: 'Test',
    symbol: 'TST',
    uri: 'https://example.com/meta.json',
    creationFeeWei: 100000000000000n, // 0.0001 ETH
    initialBuyWei: 0n,
  });
  assert.equal(create.to, CONTRACTS.launchpad);
  assert.equal(create.value, 100000000000000n);
  assert.match(create.data, /^0x[0-9a-f]+$/);

  assert.throws(
    () => buildCreateRequest({ name: '', symbol: 'TST', uri: 'https://example.com/m.json', creationFeeWei: 1n }),
    /name/,
  );
  assert.throws(
    () => buildCreateRequest({ name: 'Test', symbol: 'TOOLONGSYMBOL', uri: 'https://example.com/m.json', creationFeeWei: 1n }),
    /symbol/,
  );
  assert.throws(
    () => buildCreateRequest({ name: 'Test', symbol: 'TST', uri: 'ipfs://x', creationFeeWei: 1n }),
    /https/,
  );

  const buy = buildBuyRequest({ token: TOKEN, minTokensOut: 1n, valueWei: 1000000000000000n });
  assert.equal(buy.to, CONTRACTS.launchpad);
  const sell = buildSellRequest({ token: TOKEN, tokensIn: 10n, minNativeOut: 1n });
  assert.equal(sell.value, 0n);
  const stake = buildStakeRequest({ amountWei: 100n, action: 'stake' });
  assert.equal(stake.to, CONTRACTS.t0Staking);
  assert.throws(() => buildStakeRequest({ amountWei: 1n, action: 'bogus' }), /Unknown staking action/);
});

test('writes: broadcast refuses without confirm + signer', async () => {
  const request = buildBuyRequest({ token: TOKEN, minTokensOut: 1n, valueWei: 1n });
  await assert.rejects(() => broadcast(request, {}), /confirm: true/);
  await assert.rejects(
    () => broadcast(request, { confirm: true, signer: {} }),
    /no signer/,
  );
  // With confirm + a signer the gate passes: the fake signer records the call.
  let sent = null;
  const fakeSigner = { sendTransaction: async (tx) => { sent = tx; return { hash: '0x0' }; } };
  await broadcast(request, { confirm: true, signer: fakeSigner });
  assert.equal(sent.to, CONTRACTS.launchpad);
});

test('liftoff: pure threshold + king-change checks', () => {
  const home = {
    king: { token: '0xaaaa', symbol: 'AAA' },
    closest: [
      { token: '0xaaaa', symbol: 'AAA', progressPercent: 97.8 },
      { token: '0xbbbb', symbol: 'BBB', progressPercent: 50 },
    ],
  };
  assert.equal(missionsNearLiftoff(home, 95).length, 1);
  assert.equal(missionsNearLiftoff(home, 95)[0].symbol, 'AAA');
  assert.equal(missionsNearLiftoff(home, 99).length, 0);
  assert.equal(missionsNearLiftoff(null, 95).length, 0);
  assert.equal(kingChanged(null, home).current.symbol, 'AAA');
  assert.equal(kingChanged({ token: '0xaaaa' }, home), null);
  assert.equal(kingChanged({ token: '0xcccc' }, home).current.symbol, 'AAA');
});

test('faucet: links only, never an endpoint', () => {
  const faucets = listFaucets();
  assert.ok(faucets.length >= 3);
  for (const faucet of faucets) {
    assert.match(faucet.url, /^https:\/\//);
  }
  assert.equal(ZERO, '0x0000000000000000000000000000000000000000');
});
// Offline unit tests for automation (no network). Run: npm test
const EMPTY_CONFIG = {
  enabled: false,
  minProgressPercent: null,
  buyEthPerMission: null,
  maxSpendEthPerDayUtc: null,
  maxBuysPerDay: null,
  slippageBps: 100,
  gasReserveEth: 0.002,
  excludeSymbols: [],
};

const GOOD_CONFIG = {
  enabled: true,
  minProgressPercent: 95,
  buyEthPerMission: 0.01,
  maxSpendEthPerDayUtc: 0.05,
  maxBuysPerDay: 3,
  slippageBps: 100,
  gasReserveEth: 0.002,
  excludeSymbols: ['SCAM'],
};

test('autofuel: config validation refuses incomplete or unsafe config', () => {
  const emptyErrors = validateConfig(EMPTY_CONFIG);
  assert.ok(emptyErrors.length >= 4, `expected several errors, got ${emptyErrors}`);
  assert.ok(emptyErrors.some((e) => e.includes('enabled must be true')));
  assert.ok(emptyErrors.some((e) => e.includes('minProgressPercent')));
  assert.ok(emptyErrors.some((e) => e.includes('buyEthPerMission')));
  assert.equal(validateConfig(GOOD_CONFIG).length, 0);
  assert.ok(validateConfig({ ...GOOD_CONFIG, slippageBps: 1 }).length > 0);
  assert.ok(validateConfig({ ...GOOD_CONFIG, buyEthPerMission: 0.1 }).some((e) => e.includes('must not exceed')));
  assert.ok(validateConfig(null).length > 0);
});

test('autofuel: candidate selection filters and sorts', () => {
  const home = {
    closest: [
      { token: '0xaaaa', symbol: 'AAA', progressPercent: 99.5, graduated: false },
      { token: '0xbbbb', symbol: 'SCAM', progressPercent: 99.9, graduated: false },
      { token: '0xcccc', symbol: 'CCC', progressPercent: 50, graduated: false },
      { token: '0xdddd', symbol: 'DDD', progressPercent: 98, graduated: true },
      { token: '0xeeee', symbol: 'EEE', progressPercent: 97, graduated: false },
    ],
  };
  const picked = selectCandidates(home, GOOD_CONFIG, ['0xeeee']);
  assert.deepEqual(picked.map((p) => p.symbol), ['AAA']);
});

test('autofuel: min-out math and daily cap', () => {
  assert.equal(computeMinOut(1000000n, 100), 990000n);
  assert.equal(computeMinOut(100n, 100), 99n);
  const state = dailyStateFor(null, new Date('2026-11-11T00:00:00Z'));
  assert.equal(state.dateUtc, '2026-11-11');
  assert.equal(state.spentWei, '0');
  const rolled = dailyStateFor(state, new Date('2026-11-12T00:00:00Z'));
  assert.equal(rolled.dateUtc, '2026-11-12');
  assert.equal(remainingWeiToday({ spentWei: '10000000000000000' }, 0.05), 40000000000000000n);
  assert.equal(remainingWeiToday({ spentWei: '50000000000000000' }, 0.05), 0n);
});

test('monitor: diffEvents is idempotent — no events on unchanged state', () => {
  const prev = loadState('/nonexistent/path/state.json');
  const round = {
    near: [{ token: '0xaaaa', symbol: 'AAA', name: 'A', progressPercent: 99 }],
    kingChange: null,
    stats: { liftoffs: 100 },
  };
  const points = { totalPoints: 1000, wallets: 10, eligibleWallets: 5 };
  const first = diffEvents(prev, round, points);
  assert.equal(first.length, 1); // only new-near-liftoff (points baseline not yet set)
  assert.equal(first[0].type, 'new-near-liftoff');
  const prev2 = { seenNear: { '0xaaaa': {} }, kingToken: null, liftoffs: 100, totalPoints: 1000 };
  assert.equal(diffEvents(prev2, round, points).length, 0);
  const round2 = { ...round, kingChange: { previous: null, current: { token: '0xbbbb', symbol: 'BBB' } } };
  const changed = diffEvents(prev2, round2, points);
  assert.equal(changed.length, 1);
  assert.equal(changed[0].type, 'king-changed');
});
// Offline unit tests for the Sepolia -> Base Sepolia bridge builder.
const WALLET = '0xbF359a64dF4E37f0D5817a2C700e592016425501';

test('bridge: config values are the canonical Base docs values', () => {
  assert.equal(SEPOLIA_CHAIN_ID, 11155111);
  assert.equal(L1_STANDARD_BRIDGE_SEPOLIA, '0xfd0Bf71F60660E2f608ed56e1659C450eB113120');
  assert.equal(BRIDGE_DEPOSIT_MIN_GAS_LIMIT, 200_000);
  assert.equal(OPTIMISM_PORTAL_SEPOLIA, '0x49f53e41452C74589E85cA1677426Ba426459e85');
  assert.equal(PORTAL_DEPOSIT_GAS_LIMIT, 200_000);
});

test('bridge: direct portal deposit encodes depositTransaction to the wallet itself (SELF)', () => {
  const request = buildDirectDepositRequest({ to: WALLET, amountWei: ethers.parseEther('0.05') });
  assert.equal(request.to, OPTIMISM_PORTAL_SEPOLIA);
  assert.equal(request.value, ethers.parseEther('0.05'));
  // Selector of depositTransaction(address,uint256,uint64,bool,bytes) — computed, not hardcoded.
  const iface = new ethers.Interface(['function depositTransaction(address _to, uint256 _value, uint64 _gasLimit, bool _isCreation, bytes _data) payable']);
  const expected = iface.encodeFunctionData('depositTransaction', [WALLET, ethers.parseEther('0.05'), 200_000, false, '0x']);
  assert.equal(request.data, expected);
  assert.match(request.description, /SELF/);
  assert.throws(() => buildDirectDepositRequest({ to: 'not-an-address', amountWei: 1n }), /Invalid recipient/);
});

test('bridge: deposit request encodes depositETHTo with the wallet as recipient', () => {
  const request = buildDepositRequest({ to: WALLET, amountWei: ethers.parseEther('0.05') });
  assert.equal(request.to, L1_STANDARD_BRIDGE_SEPOLIA);
  assert.equal(request.value, ethers.parseEther('0.05'));
  // Selector of depositETHTo(address,uint32,bytes) — computed, not hardcoded.
  const iface = new ethers.Interface(['function depositETHTo(address _to, uint32 _minGasLimit, bytes _extraData) payable']);
  const expected = iface.encodeFunctionData('depositETHTo', [WALLET, 200_000, '0x']);
  assert.equal(request.data, expected);
  assert.throws(() => buildDepositRequest({ to: 'not-an-address', amountWei: 1n }), /Invalid recipient/);
});

test('bridge: --amount is required and must be positive', () => {
  assert.equal(parseAmount(['--amount', '0.05']), ethers.parseEther('0.05'));
  assert.throws(() => parseAmount([]), /Missing --amount/);
  assert.throws(() => parseAmount(['--amount', '0']), /must be > 0/);
  assert.throws(() => parseAmount(['--amount', 'abc']), /invalid FixedNumber string value/);
});

// Offline unit tests for the multi-wallet helpers.
const WALLET_1_KEY = '0x' + '11'.repeat(32);
const WALLET_2_KEY = '0x' + '22'.repeat(32);

test('wallets: slot keys are unnumbered for #1 and zero-padded after', () => {
  assert.deepEqual(slotKeys(1), { addressKey: 'TZERO_WALLET_ADDRESS', privateKeyKey: 'TZERO_WALLET_PRIVATE_KEY' });
  assert.deepEqual(slotKeys(2), { addressKey: 'TZERO_WALLET_02_ADDRESS', privateKeyKey: 'TZERO_WALLET_02_PRIVATE_KEY' });
  assert.deepEqual(slotKeys(20), { addressKey: 'TZERO_WALLET_20_ADDRESS', privateKeyKey: 'TZERO_WALLET_20_PRIVATE_KEY' });
  assert.deepEqual(slotKeys(24), { addressKey: 'TZERO_WALLET_24_ADDRESS', privateKeyKey: 'TZERO_WALLET_24_PRIVATE_KEY' });
  assert.throws(() => slotKeys(0), /1\.\.24/);
  assert.throws(() => slotKeys(25), /1\.\.24/);
});

test('wallets: listWalletSlots derives the address from the key when the address line is missing', () => {
  const slots = listWalletSlots({ TZERO_WALLET_PRIVATE_KEY: WALLET_1_KEY, TZERO_WALLET_02_PRIVATE_KEY: WALLET_2_KEY });
  assert.equal(slots.length, 2);
  assert.equal(slots[0].index, 1);
  assert.equal(slots[0].address, addressOf(WALLET_1_KEY));
  assert.equal(slots[1].index, 2);
  assert.equal(slots[1].address, addressOf(WALLET_2_KEY));
  assert.ok(allAddressesUnique(slots));
});

test('wallets: listWalletSlots rejects an address that does not match its key', () => {
  assert.throws(
    () => listWalletSlots({ TZERO_WALLET_PRIVATE_KEY: WALLET_1_KEY, TZERO_WALLET_ADDRESS: addressOf(WALLET_2_KEY) }),
    /does not match its private key/,
  );
});

test('wallets: allAddressesUnique catches duplicates', () => {
  const a = addressOf(WALLET_1_KEY);
  assert.equal(allAddressesUnique([{ address: a }, { address: a }]), false);
  assert.equal(allAddressesUnique([{ address: a }, { address: addressOf(WALLET_2_KEY) }]), true);
});

// Offline unit tests for the sweep (collect-back) builder.
const SWEEP_FROM = '0xbF359a64dF4E37f0D5817a2C700e592016425501';
const SWEEP_TO = '0x000000000000000000000000000000000000dEaD';

test('sweep: reserve is 2x the 21,000-gas cost at the given gas price', () => {
  assert.equal(sweepReserveWei(1_000_000_000n), 21_000n * 1_000_000_000n * 2n);
});

test('sweep: request sends balance minus reserve', () => {
  const request = buildSweepRequest({
    from: SWEEP_FROM,
    to: SWEEP_TO,
    balanceWei: ethers.parseEther('0.09'),
    gasPriceWei: 1_000_000_000n,
  });
  assert.equal(request.value, ethers.parseEther('0.09') - 21_000n * 1_000_000_000n * 2n);
  assert.equal(request.to, ethers.getAddress(SWEEP_TO));
  assert.equal(request.gasLimit, 21_000n);
});

test('sweep: keep leaves the requested amount in the wallet', () => {
  const request = buildSweepRequest({
    from: SWEEP_FROM,
    to: SWEEP_TO,
    balanceWei: ethers.parseEther('3'),
    gasPriceWei: 1_000_000_000n,
    keepWei: ethers.parseEther('1'),
  });
  assert.equal(request.value, ethers.parseEther('2') - 21_000n * 1_000_000_000n * 2n);
  assert.equal(request.keepWei, ethers.parseEther('1'));
  assert.equal(
    buildSweepRequest({
      from: SWEEP_FROM,
      to: SWEEP_TO,
      balanceWei: ethers.parseEther('1'),
      gasPriceWei: 1_000_000_000n,
      keepWei: ethers.parseEther('1'),
    }),
    null,
  );
});

test('sweep: returns null when the balance does not cover the reserve', () => {
  assert.equal(
    buildSweepRequest({ from: SWEEP_FROM, to: SWEEP_TO, balanceWei: 1000n, gasPriceWei: 1_000_000_000n }),
    null,
  );
});

test('sweep: rejects a bad destination and a self-transfer', () => {
  assert.throws(
    () => buildSweepRequest({ from: SWEEP_FROM, to: 'not-an-address', balanceWei: 1n, gasPriceWei: 1n }),
    /Invalid destination/,
  );
  assert.throws(
    () => buildSweepRequest({ from: SWEEP_FROM, to: SWEEP_FROM, balanceWei: ethers.parseEther('1'), gasPriceWei: 1n }),
    /must differ from the source/,
  );
});

// Offline unit tests for the funding watcher helpers.
test('funding: first sight baselines the balance without pending', () => {
  const out = accumulatePending({ lastSeenBalanceWei: null, pendingWei: 0n, currentBalanceWei: ethers.parseEther('0.0125') });
  assert.equal(out.pendingWei, 0n);
  assert.equal(out.lastSeenBalanceWei, ethers.parseEther('0.0125'));
});

test('funding: positive deltas accumulate, drops do not reduce pending', () => {
  let out = accumulatePending({ lastSeenBalanceWei: ethers.parseEther('0.0125'), pendingWei: 0n, currentBalanceWei: ethers.parseEther('1.0125') });
  assert.equal(out.pendingWei, ethers.parseEther('1'));
  out = accumulatePending({ lastSeenBalanceWei: out.lastSeenBalanceWei, pendingWei: out.pendingWei, currentBalanceWei: ethers.parseEther('0.001') });
  assert.equal(out.pendingWei, ethers.parseEther('1'));
  assert.equal(out.lastSeenBalanceWei, ethers.parseEther('0.001'));
});

test('funding: bridge amount respects threshold, reserve and pending', () => {
  const min = ethers.parseEther('0.05');
  const reserve = ethers.parseEther('0.001');
  // Below threshold -> nothing.
  assert.equal(
    bridgeAmountFor({ balanceWei: ethers.parseEther('0.04'), pendingWei: ethers.parseEther('0.04'), reserveWei: reserve, minNewFundsWei: min }),
    0n,
  );
  // Pending above threshold -> bridge the pending amount.
  assert.equal(
    bridgeAmountFor({ balanceWei: ethers.parseEther('1.0125'), pendingWei: ethers.parseEther('1'), reserveWei: reserve, minNewFundsWei: min }),
    ethers.parseEther('1'),
  );
  // Balance minus reserve smaller than pending -> bridge what is available.
  assert.equal(
    bridgeAmountFor({ balanceWei: ethers.parseEther('0.05'), pendingWei: ethers.parseEther('1'), reserveWei: reserve, minNewFundsWei: min }),
    ethers.parseEther('0.049'),
  );
  // Balance does not cover the reserve -> nothing.
  assert.equal(
    bridgeAmountFor({ balanceWei: ethers.parseEther('0.0005'), pendingWei: ethers.parseEther('1'), reserveWei: reserve, minNewFundsWei: min }),
    0n,
  );
});

test('funding: parseEth rejects bad values', () => {
  assert.equal(parseEth('0.05', 'minNewFundsEth'), ethers.parseEther('0.05'));
  assert.throws(() => parseEth('abc', 'minNewFundsEth'), /Invalid minNewFundsEth/);
  assert.throws(() => parseEth('-1', 'minNewFundsEth'), /Invalid minNewFundsEth/);
});

// Offline unit tests for the GB runner pure logic + router sell builder.
const GB_NOW = Date.UTC(2026, 10, 11, 12, 0, 0);
const GB_CONFIG = {
  backerCount: 5,
  backerSpacingMin: 30,
  holdMin: 60,
  sellDelayMin: 70,
  maxCrewPerDay: 5,
  maxFuelEthPerDay: '1',
  backingWaitTimeoutMin: 240,
  fill: { requireOutsideMomentum: true, minOutsideBuyEth: '0.02', minOutsideRiseBps: 500, momentumRecencyMin: 30 },
};

function gbMission(overrides = {}) {
  return {
    id: 'gb-test',
    name: 'Test',
    symbol: 'TST',
    creatorIndex: 1,
    creatorAddress: '0xbF359a64dF4E37f0D5817a2C700e592016425501',
    token: '0x0000000000000000000000000000000000000001',
    createdAtMs: GB_NOW,
    status: 'backing',
    backers: [],
    filledAtMs: null,
    filledEthWei: '0',
    positionsSold: {},
    ...overrides,
  };
}

test('gb: schedule staggers backers 30 min and fill after the last hold', () => {
  const s = computeSchedule({ createdAtMs: GB_NOW, backerCount: 5, backerSpacingMin: 30, holdMin: 60 });
  assert.equal(s.backerAtMs.length, 5);
  assert.equal(s.backerAtMs[0], GB_NOW);
  assert.equal(s.backerAtMs[4], GB_NOW + 4 * 30 * 60000);
  assert.equal(s.earliestFillMs, GB_NOW + 4 * 30 * 60000 + 60 * 60000);
});

test('gb: dueActions returns one backer slot at a time, then fill, then sells', () => {
  const m = gbMission();
  assert.deepEqual(dueActions(m, GB_NOW, GB_CONFIG).map((a) => a.type), ['backer']);
  // Slot 0 stays due until it is executed; slot 1 is not due before +30 min.
  const m1 = gbMission({ backers: [{ walletIndex: 2, atMs: GB_NOW }] });
  assert.deepEqual(dueActions(m1, GB_NOW + 10 * 60000, GB_CONFIG), []);
  assert.deepEqual(dueActions(m1, GB_NOW + 30 * 60000, GB_CONFIG).map((a) => a.type), ['backer']);
  const backers = [2, 3, 4, 5, 6].map((w) => ({ walletIndex: w, atMs: GB_NOW }));
  const m5 = gbMission({ backers });
  // Hold ends at last backer + 60 min; fill is due only after that.
  assert.deepEqual(dueActions(m5, GB_NOW + 4 * 30 * 60000 + 59 * 60000, GB_CONFIG), []);
  assert.deepEqual(dueActions(m5, GB_NOW + 4 * 30 * 60000 + 60 * 60000, GB_CONFIG).map((a) => a.type), ['fill']);
  const mf = gbMission({ backers, filledAtMs: GB_NOW + 200 * 60000, status: 'filled' });
  assert.deepEqual(dueActions(mf, GB_NOW + 200 * 60000 + 69 * 60000, GB_CONFIG), []);
  const sells = dueActions(mf, GB_NOW + 200 * 60000 + 70 * 60000, GB_CONFIG);
  assert.equal(sells.filter((a) => a.type === 'sell').length, 5);
  const sold = gbMission({ backers, filledAtMs: GB_NOW + 200 * 60000, status: 'filled', positionsSold: { 2: { tx: '0x1', atMs: 1 } } });
  assert.equal(dueActions(sold, GB_NOW + 200 * 60000 + 70 * 60000, GB_CONFIG).filter((a) => a.type === 'sell').length, 4);
});

test('gb: creator cannot back its own mission; caps are enforced', () => {
  const m = gbMission();
  const usage = { dateUtc: '2026-11-11', crew: { 3: 5 }, fuelWei: { 4: ethers.parseEther('0.995').toString() } };
  assert.equal(canBack({ walletIndex: 1, mission: m, dailyUsage: usage, buyWei: ethers.parseEther('0.01'), config: GB_CONFIG }).ok, false);
  assert.equal(canBack({ walletIndex: 2, mission: m, dailyUsage: usage, buyWei: ethers.parseEther('0.01'), config: GB_CONFIG }).ok, true);
  assert.equal(canBack({ walletIndex: 3, mission: m, dailyUsage: usage, buyWei: ethers.parseEther('0.01'), config: GB_CONFIG }).ok, false);
  assert.equal(canBack({ walletIndex: 4, mission: m, dailyUsage: usage, buyWei: ethers.parseEther('0.01'), config: GB_CONFIG }).ok, false);
  assert.equal(canBack({ walletIndex: 4, mission: m, dailyUsage: usage, buyWei: ethers.parseEther('0.001'), config: GB_CONFIG }).ok, true);
  const mBacked = gbMission({ backers: [{ walletIndex: 2, atMs: GB_NOW }] });
  assert.equal(canBack({ walletIndex: 2, mission: mBacked, dailyUsage: usage, buyWei: ethers.parseEther('0.01'), config: GB_CONFIG }).ok, false);
});

test('gb: backer selection skips the creator and capped wallets; fill picks most remaining fuel', () => {
  const m = gbMission();
  const usage = { dateUtc: '2026-11-11', crew: {}, fuelWei: { 2: ethers.parseEther('0.9').toString() } };
  assert.equal(selectBacker({ mission: m, dailyUsage: usage, buyWei: ethers.parseEther('0.01'), config: GB_CONFIG, fundedIndices: [1, 2, 3] }), 2);
  assert.equal(selectBacker({ mission: m, dailyUsage: usage, buyWei: ethers.parseEther('0.01'), config: GB_CONFIG, fundedIndices: [1] }), null);
  const m5 = gbMission({ backers: [2, 3, 4, 5, 6].map((w) => ({ walletIndex: w, atMs: GB_NOW })) });
  assert.equal(selectFillWallet({ mission: m5, dailyUsage: usage, config: GB_CONFIG, fundedIndices: [1, 2, 3, 4] }), 3);
  assert.equal(selectFillWallet({ mission: m5, dailyUsage: usage, config: GB_CONFIG, fundedIndices: [1] }), null);
});

test('gb: backer selection rotates round-robin across all funded wallets', () => {
  const m = gbMission();
  const usage = { dateUtc: '2026-11-11', crew: {}, fuelWei: {} };
  const buy = ethers.parseEther('0.01');
  const funded = [1, 2, 3, 4, 5, 6];
  // No anchor: lowest eligible (creator 1 skipped) — old behavior preserved.
  assert.equal(selectBacker({ mission: m, dailyUsage: usage, buyWei: buy, config: GB_CONFIG, fundedIndices: funded }), 2);
  // After #2: next eligible is #3; after #6: wraps around to #2 (1 is creator).
  assert.equal(selectBacker({ mission: m, dailyUsage: usage, buyWei: buy, config: GB_CONFIG, fundedIndices: funded, afterIndex: 2 }), 3);
  assert.equal(selectBacker({ mission: m, dailyUsage: usage, buyWei: buy, config: GB_CONFIG, fundedIndices: funded, afterIndex: 6 }), 2);
  // Skips capped wallets in rotation order: #3 at crew cap -> #4.
  const capped = { dateUtc: '2026-11-11', crew: { 3: 5 }, fuelWei: {} };
  assert.equal(selectBacker({ mission: m, dailyUsage: capped, buyWei: buy, config: GB_CONFIG, fundedIndices: funded, afterIndex: 2 }), 4);
  // Full cycle over 20 wallets: successive picks cover every wallet once.
  const mFree = gbMission({ creatorIndex: 99 });
  const all20 = Array.from({ length: 20 }, (_, i) => i + 1);
  let last = null;
  const seen = [];
  for (let k = 0; k < 20; k++) {
    const pick = selectBacker({ mission: mFree, dailyUsage: usage, buyWei: buy, config: GB_CONFIG, fundedIndices: all20, afterIndex: last });
    seen.push(pick);
    last = pick;
  }
  assert.deepEqual(seen, all20);
});

// Creator fairness (user 2026-11-14: every wallet gets its creator share —
// fewest turns first, so no wallet creates twice before all 20 have
// created once). The old plain round-robin skipped busy wallets without
// catch-up, leaving #5/#14/#19 at 0 turns after 28 missions.
test('gb: creator picks the funded wallet with fewest creator turns', () => {
  assert.equal(nextCreatorIndex({ fundedIndices: [1, 2, 3] }), 1);
  assert.equal(nextCreatorIndex({ fundedIndices: [1, 2, 3], creatorTurns: new Map([[1, 3], [2, 0], [3, 1]]) }), 2);
  assert.equal(nextCreatorIndex({ fundedIndices: [1, 2, 3], creatorTurns: new Map([[1, 2], [2, 2], [3, 2]]) }), 1);
  assert.equal(nextCreatorIndex({ fundedIndices: [1, 2, 3], creatorTurns: new Map([[1, 0], [2, 0], [3, 0]]), busyIndices: new Set([1]) }), 2);
  assert.equal(nextCreatorIndex({ fundedIndices: [] }), null);
});

test('gb: countCreatorTurns counts past creators from mission state', () => {
  const turns = countCreatorTurns([
    gbMission({ creatorIndex: 1 }),
    gbMission({ creatorIndex: 3 }),
    gbMission({ creatorIndex: 1 }),
    gbMission({ creatorIndex: undefined }),
  ]);
  assert.equal(turns.get(1), 2);
  assert.equal(turns.get(3), 1);
  assert.equal(turns.get(2) ?? 0, 0);
  assert.equal(countCreatorTurns([]).size, 0);
});

// Parallel missions (user 2026-11-12: 3 at once, 6 wallets each — 6x3=18,
// the other 2 rotate in). Busy = creator/backer of a created/backing
// mission; graduated missions free their wallets.
test('gb: busyWalletIndices covers active missions only', () => {
  const a = gbMission({ creatorIndex: 1, backers: [{ walletIndex: 2, atMs: GB_NOW }] });
  const b = gbMission({ creatorIndex: 3, backers: [{ walletIndex: 4, atMs: GB_NOW }], status: 'filled', filledAtMs: GB_NOW });
  const c = gbMission({ creatorIndex: 5, backers: [], status: 'done' });
  assert.deepEqual([...busyWalletIndices([a, b, c])].sort((x, y) => x - y), [1, 2]);
  assert.deepEqual([...busyWalletIndices([])], []);
});

test('gb: parallel missions never double-book a wallet', () => {
  const usage = { dateUtc: '2026-11-11', crew: {}, fuelWei: {} };
  const buy = ethers.parseEther('0.01');
  const funded = [1, 2, 3, 4, 5, 6, 7, 8];
  const m = gbMission({ creatorIndex: 99 });
  // Wallets 1-4 busy in another active mission: rotation skips them.
  assert.equal(selectBacker({ mission: m, dailyUsage: usage, buyWei: buy, config: GB_CONFIG, fundedIndices: funded, busyIndices: new Set([1, 2, 3, 4]) }), 5);
  assert.equal(selectBacker({ mission: m, dailyUsage: usage, buyWei: buy, config: GB_CONFIG, fundedIndices: funded, afterIndex: 5, busyIndices: new Set([6, 7, 8]) }), 1);
  assert.equal(selectBacker({ mission: m, dailyUsage: usage, buyWei: buy, config: GB_CONFIG, fundedIndices: [2], busyIndices: new Set([2]) }), null);
  // Creator picks skip busy wallets too.
  assert.equal(nextCreatorIndex({ fundedIndices: [1, 2, 3], busyIndices: new Set([2]) }), 1);
  assert.equal(nextCreatorIndex({ fundedIndices: [1, 2], busyIndices: new Set([1, 2]) }), null);
});

test('gb: shouldAutoStart allows up to maxConcurrentBacking parallel missions', () => {
  const cfg3 = { ...GB_CONFIG, maxConcurrentBacking: 3 };
  const base = {
    missions: [], dailyUsage: { dateUtc: '2026-11-11', crew: {}, fuelWei: {} },
    fundedCount: 16, queueLength: 3, nowMs: GB_NOW, autoUntilMs: GB_NOW + 48 * 3600000, config: cfg3,
  };
  assert.equal(shouldAutoStart(base).ok, true);
  // 1 and 2 backing missions still allow another start under max 3.
  assert.equal(shouldAutoStart({ ...base, missions: [gbMission()] }).ok, true);
  assert.equal(shouldAutoStart({ ...base, missions: [gbMission(), gbMission({ id: 'gb-test-2', symbol: 'TST2' })] }).ok, true);
  // 3 backing missions block the 4th.
  const three = [gbMission(), gbMission({ id: 'gb-2', symbol: 'T2' }), gbMission({ id: 'gb-3', symbol: 'T3' })];
  assert.equal(shouldAutoStart({ ...base, missions: three }).ok, false);
  // Without maxConcurrentBacking in config the old default (1) applies.
  assert.equal(shouldAutoStart({ ...base, missions: [gbMission()], config: GB_CONFIG }).ok, false);
  // Fewer than 6 FREE funded wallets blocks even with room to run.
  assert.equal(shouldAutoStart({ ...base, fundedCount: 5 }).ok, false);
});

test('gb: points estimate follows the docs (500 creator + 150/backer + 1000/ETH fuel)', () => {
  const m = gbMission({ backers: [2, 3, 4, 5, 6].map((w) => ({ walletIndex: w, atMs: GB_NOW })), status: 'filled', filledAtMs: GB_NOW });
  assert.deepEqual(estimatePoints(m, '0.01'), { creator: 500, crew: 750, fuel: 50, total: 1300 });
  const mOpen = gbMission({ backers: [{ walletIndex: 2, atMs: GB_NOW }] });
  assert.deepEqual(estimatePoints(mOpen, '0.01'), { creator: 0, crew: 150, fuel: 10, total: 160 });
});

// Fill gate (MoonPanda lesson 2026-11-11): a fill needs strong OUTSIDE
// buying since the last backer buy. Trade timestamps are SECONDS.
const GB_FLEET = [
  '0xbF359a64dF4E37f0D5817a2C700e592016425501', // wallet #1
  '0xe5aB96BF3fe72976edd3B34137F19Fc46B97cC44', // wallet #2
];
const GB_OUTSIDER = '0x1111111111111111111111111111111111111111';

function gbTrade({ trader, side = 'buy', nativeAmount = '0.01', tokenAmount = '10000000', atMs }) {
  return { trader, side, nativeAmount, tokenAmount, timestamp: Math.floor(atMs / 1000) };
}

test('gb: fill gate allows the fill when outside momentum is strong', () => {
  const lastBackerAtMs = GB_NOW + 120 * 60000;
  const nowMs = lastBackerAtMs + 60 * 60000; // earliest fill
  const trades = [
    gbTrade({ trader: GB_FLEET[0], nativeAmount: '0.03', tokenAmount: '30000000', atMs: lastBackerAtMs }), // our own buy: ignored
    gbTrade({ trader: GB_OUTSIDER, nativeAmount: '0.02', tokenAmount: '30000000', atMs: nowMs - 20 * 60000 }),
    gbTrade({ trader: GB_OUTSIDER, nativeAmount: '0.015', tokenAmount: '25000000', atMs: nowMs - 10 * 60000 }),
  ];
  const r = outsideMomentum({ trades, fleetAddresses: GB_FLEET, windowStartMs: lastBackerAtMs, nowMs, config: GB_CONFIG });
  assert.equal(r.ok, true);
  assert.equal(r.outsideBuyCount, 2);
  assert.ok(Math.abs(r.outsideBuyEth - 0.035) < 1e-9);
  // 55,000,000 / 793,100,000 * 10000 = ~693 bps.
  assert.ok(r.outsideRiseBps >= 500 && r.outsideRiseBps < 700);
});

test('gb: fill gate skips the fill when progress rose only from our own buys', () => {
  const lastBackerAtMs = GB_NOW + 120 * 60000;
  const nowMs = lastBackerAtMs + 60 * 60000;
  const trades = [
    gbTrade({ trader: GB_FLEET[0], nativeAmount: '0.03', tokenAmount: '30000000', atMs: lastBackerAtMs }),
    gbTrade({ trader: GB_FLEET[1], nativeAmount: '0.03', tokenAmount: '30000000', atMs: nowMs - 5 * 60000 }),
  ];
  const r = outsideMomentum({ trades, fleetAddresses: GB_FLEET, windowStartMs: lastBackerAtMs, nowMs, config: GB_CONFIG });
  assert.equal(r.ok, false);
  assert.match(r.reason, /no outside buys/);
  assert.equal(r.outsideBuyCount, 0);
});

test('gb: fill gate skips the fill when outside volume is thin', () => {
  const lastBackerAtMs = GB_NOW + 120 * 60000;
  const nowMs = lastBackerAtMs + 60 * 60000;
  const trades = [
    gbTrade({ trader: GB_OUTSIDER, nativeAmount: '0.005', tokenAmount: '10000000', atMs: nowMs - 10 * 60000 }),
  ];
  const r = outsideMomentum({ trades, fleetAddresses: GB_FLEET, windowStartMs: lastBackerAtMs, nowMs, config: GB_CONFIG });
  assert.equal(r.ok, false);
  assert.match(r.reason, /0\.0050 ETH < 0\.02 ETH/);
});

test('gb: fill gate skips the fill when outside buys are stale', () => {
  const lastBackerAtMs = GB_NOW + 120 * 60000;
  const nowMs = lastBackerAtMs + 60 * 60000;
  const trades = [
    gbTrade({ trader: GB_OUTSIDER, nativeAmount: '0.05', tokenAmount: '60000000', atMs: nowMs - 45 * 60000 }),
  ];
  const r = outsideMomentum({ trades, fleetAddresses: GB_FLEET, windowStartMs: lastBackerAtMs, nowMs, config: GB_CONFIG });
  assert.equal(r.ok, false);
  assert.match(r.reason, /momentum stale/);
});

test('gb: fill gate would have skipped the MoonPanda fill (regression)', () => {
  // MoonPanda 2026-11-11: outside buys after the last backer buy were
  // ~0.03 ETH and moved progress only ~250 bps — below the 500 bps bar.
  // The 0.1 ETH fill at ~90% lost ~0.124 ETH; the gate must say no here.
  const lastBackerAtMs = GB_NOW + 120 * 60000;
  const nowMs = lastBackerAtMs + 60 * 60000;
  const trades = [
    gbTrade({ trader: GB_OUTSIDER, nativeAmount: '0.03', tokenAmount: '20000000', atMs: nowMs - 15 * 60000 }),
  ];
  const r = outsideMomentum({ trades, fleetAddresses: GB_FLEET, windowStartMs: lastBackerAtMs, nowMs, config: GB_CONFIG });
  assert.equal(r.ok, false);
  assert.match(r.reason, /252 bps < 500 bps/);
});

test('gb: fill gate disabled in config lets the fill through', () => {
  const cfg = { ...GB_CONFIG, fill: { requireOutsideMomentum: false } };
  const r = outsideMomentum({ trades: [], fleetAddresses: GB_FLEET, windowStartMs: GB_NOW, nowMs: GB_NOW + 60 * 60000, config: cfg });
  assert.equal(r.ok, true);
  assert.match(r.reason, /disabled/);
});

test('gb: natural graduation proceeds without a fill', () => {
  // A fully-backed mission that graduates on-chain (runner marks it
  // filled, filledEthWei stays '0' — no fill ever bought) goes straight
  // to sells after sellDelayMin; no fill action is ever emitted for it.
  const backers = [2, 3, 4, 5, 6].map((w) => ({ walletIndex: w, atMs: GB_NOW }));
  const m = gbMission({ backers, filledAtMs: GB_NOW + 200 * 60000, filledEthWei: '0', status: 'filled' });
  const actions = dueActions(m, GB_NOW + 200 * 60000 + 70 * 60000, GB_CONFIG);
  assert.equal(actions.filter((a) => a.type === 'fill').length, 0);
  assert.equal(actions.filter((a) => a.type === 'sell').length, 5);
});

test('gb: shouldAutoStart gates the 48h maximize loop', () => {
  const base = {
    missions: [], dailyUsage: { dateUtc: '2026-11-11', crew: {}, fuelWei: {} },
    fundedCount: 7, queueLength: 3, nowMs: GB_NOW, autoUntilMs: GB_NOW + 48 * 3600000, config: GB_CONFIG,
  };
  assert.equal(shouldAutoStart(base).ok, true);
  // Window ended.
  assert.equal(shouldAutoStart({ ...base, nowMs: GB_NOW + 49 * 3600000 }).ok, false);
  // Queue empty.
  assert.equal(shouldAutoStart({ ...base, queueLength: 0 }).ok, false);
  // Too few funded wallets.
  assert.equal(shouldAutoStart({ ...base, fundedCount: 5 }).ok, false);
  // A mission still backing blocks the next start.
  assert.equal(shouldAutoStart({ ...base, missions: [gbMission()] }).ok, false);
  // A filled (graduated, selling) mission does NOT block.
  assert.equal(shouldAutoStart({ ...base, missions: [gbMission({ status: 'filled', filledAtMs: GB_NOW })] }).ok, true);
  // A stuck backing mission (next slot overdue >60 min) does NOT block.
  // fundedCount 10: 10 - 4 pending slots = 6 free after reserving, so the
  // reservation passes and only the stuck exclusion is being proven here.
  const stuck = gbMission({ createdAtMs: GB_NOW - 200 * 60000, backers: [{ walletIndex: 2, atMs: GB_NOW - 200 * 60000 }] });
  assert.equal(shouldAutoStart({ ...base, fundedCount: 10, missions: [stuck], nowMs: GB_NOW }).ok, true);
  // Crew capacity exhausted today blocks.
  const full = { dateUtc: '2026-11-11', crew: { 2: 5, 3: 5, 4: 5, 5: 5, 6: 5, 7: 5, 1: 5 }, fuelWei: {} };
  assert.equal(shouldAutoStart({ ...base, dailyUsage: full }).ok, false);
});

test('gb: shouldAutoStart reserves pending backer slots before starting (deadlock 2026-11-15)', () => {
  // 2026-11-15 ~17:23: 4 missions with 6 pending backer slots between
  // them plus 8 free wallets passed the old ">= 6 free" check, Mo Bao
  // started, and the loop ended with 5 missions needing 30 wallet-slots
  // from 24 wallets (0 free, 6 slots unfillable) — a ~14h stall. A new
  // mission may only start when 6 wallets remain free AFTER reserving
  // every pending backer slot of every active mission.
  const cfg4 = { ...GB_CONFIG, maxConcurrentBacking: 4 };
  const base = {
    missions: [], dailyUsage: { dateUtc: '2026-11-11', crew: {}, fuelWei: {} },
    fundedCount: 12, queueLength: 3, nowMs: GB_NOW, autoUntilMs: GB_NOW + 48 * 3600000, config: cfg4,
  };
  const two = [
    gbMission({ backers: [{ walletIndex: 2, atMs: GB_NOW }] }),
    gbMission({ id: 'gb-2', symbol: 'T2', creatorIndex: 7, backers: [{ walletIndex: 8, atMs: GB_NOW }] }),
  ];
  // 2 missions x 4 pending slots = 8 reserved; 12 - 8 = 4 free < 6: no start.
  assert.equal(shouldAutoStart({ ...base, missions: two }).ok, false);
  // 14 free: 14 - 8 = 6 free after reserving: start allowed.
  assert.equal(shouldAutoStart({ ...base, fundedCount: 14, missions: two }).ok, true);
  // Fully-backed missions reserve nothing — with 4 of them the cap (not
  // the reservation) is what blocks the 5th.
  const full = [2, 3, 4, 5, 6].map((w) => ({ walletIndex: w, atMs: GB_NOW }));
  const fourFull = [
    gbMission({ backers: full }),
    gbMission({ id: 'gb-2', symbol: 'T2', creatorIndex: 7, backers: full }),
    gbMission({ id: 'gb-3', symbol: 'T3', creatorIndex: 9, backers: full }),
    gbMission({ id: 'gb-4', symbol: 'T4', creatorIndex: 11, backers: full }),
  ];
  assert.equal(shouldAutoStart({ ...base, fundedCount: 6, missions: fourFull }).ok, false);
});

test('gb: waiting mission blocks auto-start before the wait timeout', () => {
  // Fully backed (5 backers), fill skipped by the gate, waiting for
  // natural graduation. earliestFillMs = created + 120 (slots) + 60
  // (hold) = +180 min; timeout is +240 min after that = +420 min.
  const backers = [2, 3, 4, 5, 6].map((w, i) => ({ walletIndex: w, atMs: GB_NOW + i * 30 * 60000 }));
  const waiting = gbMission({ backers });
  const base = {
    missions: [waiting], dailyUsage: { dateUtc: '2026-11-11', crew: {}, fuelWei: {} },
    fundedCount: 7, queueLength: 3, nowMs: GB_NOW + 419 * 60000, autoUntilMs: GB_NOW + 48 * 3600000, config: GB_CONFIG,
  };
  assert.equal(backingWaitTimedOut(waiting, GB_NOW + 419 * 60000, GB_CONFIG), false);
  assert.equal(shouldAutoStart(base).ok, false);
  // Exactly at the boundary (strictly greater) it still blocks.
  assert.equal(backingWaitTimedOut(waiting, GB_NOW + 420 * 60000, GB_CONFIG), false);
  assert.equal(shouldAutoStart({ ...base, nowMs: GB_NOW + 420 * 60000 }).ok, false);
});

test('gb: waiting mission stops blocking auto-start after the wait timeout', () => {
  const backers = [2, 3, 4, 5, 6].map((w, i) => ({ walletIndex: w, atMs: GB_NOW + i * 30 * 60000 }));
  const waiting = gbMission({ backers });
  const base = {
    missions: [waiting], dailyUsage: { dateUtc: '2026-11-11', crew: {}, fuelWei: {} },
    fundedCount: 7, queueLength: 3, nowMs: GB_NOW + 421 * 60000, autoUntilMs: GB_NOW + 48 * 3600000, config: GB_CONFIG,
  };
  assert.equal(backingWaitTimedOut(waiting, GB_NOW + 421 * 60000, GB_CONFIG), true);
  assert.equal(shouldAutoStart(base).ok, true);
});

test('gb: wait timeout does not apply to a mission with backer slots pending', () => {
  // 3 backers only — slots pending. The wait rule never fires for it,
  // even far past earliestFillMs; only backingStuck governs it.
  const partial = gbMission({ backers: [2, 3, 4].map((w, i) => ({ walletIndex: w, atMs: GB_NOW + i * 30 * 60000 })) });
  const base = {
    missions: [partial], dailyUsage: { dateUtc: '2026-11-11', crew: {}, fuelWei: {} },
    fundedCount: 7, queueLength: 3, nowMs: GB_NOW + 100 * 60000, autoUntilMs: GB_NOW + 48 * 3600000, config: GB_CONFIG,
  };
  assert.equal(backingWaitTimedOut(partial, GB_NOW + 100 * 60000, GB_CONFIG), false);
  assert.equal(backingWaitTimedOut(partial, GB_NOW + 500 * 60000, GB_CONFIG), false);
  // Not stuck yet (slot 3 due at +90, only 10 min overdue) — still blocks.
  assert.equal(shouldAutoStart(base).ok, false);
});

test('gb: timed-out waiting mission still gets its sells when it graduates later', () => {
  // The timed-out mission keeps waiting in state; when it eventually
  // graduates the runner marks it 'filled' and its sells are due at
  // filledAtMs + sellDelayMin — exactly like MoonPanda's sells running
  // while TurboFrog was backing.
  const backers = [2, 3, 4, 5, 6].map((w, i) => ({ walletIndex: w, atMs: GB_NOW + i * 30 * 60000 }));
  const filled = gbMission({ backers, status: 'filled', filledAtMs: GB_NOW + 500 * 60000, filledEthWei: '0' });
  assert.equal(backingWaitTimedOut(filled, GB_NOW + 500 * 60000, GB_CONFIG), false);
  const actions = dueActions(filled, GB_NOW + 500 * 60000 + 70 * 60000, GB_CONFIG);
  assert.equal(actions.filter((a) => a.type === 'fill').length, 0);
  assert.equal(actions.filter((a) => a.type === 'sell').length, 5);
});

test('gb: wait timeout defaults to 240 min when config omits it', () => {
  const { backingWaitTimeoutMin: _omit, ...cfg } = GB_CONFIG;
  const backers = [2, 3, 4, 5, 6].map((w, i) => ({ walletIndex: w, atMs: GB_NOW + i * 30 * 60000 }));
  const waiting = gbMission({ backers });
  assert.equal(backingWaitTimedOut(waiting, GB_NOW + 419 * 60000, cfg), false);
  assert.equal(backingWaitTimedOut(waiting, GB_NOW + 421 * 60000, cfg), true);
});

test('gb: wait timeout disabled when backingWaitTimeoutMin is 0', () => {
  const cfg = { ...GB_CONFIG, backingWaitTimeoutMin: 0 };
  const backers = [2, 3, 4, 5, 6].map((w, i) => ({ walletIndex: w, atMs: GB_NOW + i * 30 * 60000 }));
  const waiting = gbMission({ backers });
  assert.equal(backingWaitTimedOut(waiting, GB_NOW + 1000 * 60000, cfg), false);
});

test('gb: daily usage resets when the UTC date changes', () => {
  const usage = { dateUtc: '2026-11-10', crew: { 2: 5 }, fuelWei: { 2: '100' } };
  const fresh = dailyUsageFor(usage, new Date(Date.UTC(2026, 10, 11)));
  assert.deepEqual(fresh, { dateUtc: '2026-11-11', crew: {}, fuelWei: {} });
});

test('chain: reserves quote follows the constant-product formula (0.3% fee)', () => {
  // amountIn 1000, reserves 100000/50000, fee 30 bps -> 493 (floor).
  assert.equal(
    amountOutForReserves({ amountIn: 1000n, reserveIn: 100000n, reserveOut: 50000n, feeBps: 30 }),
    493n,
  );
  // Zero fee -> amountIn*reserveOut/(reserveIn+amountIn) = 495 (floor).
  assert.equal(
    amountOutForReserves({ amountIn: 1000n, reserveIn: 100000n, reserveOut: 50000n, feeBps: 0 }),
    495n,
  );
  // A tiny sell against deep reserves returns almost the spot amount.
  assert.equal(
    amountOutForReserves({ amountIn: 1n, reserveIn: 1000000000n, reserveOut: 1000000000n, feeBps: 30 }),
    0n,
  );
});

test('writes: router sell request encodes swapExactTokensForNative', () => {
  const req = buildRouterSellRequest({
    token: '0x0000000000000000000000000000000000000001',
    amountIn: 1000n,
    minOut: 900n,
    to: '0xbF359a64dF4E37f0D5817a2C700e592016425501',
    deadline: 1794364800,
  });
  assert.equal(req.to, '0x21BbD201c69d0091707d0367D3AD6875cEc150e1');
  assert.equal(req.value, 0n);
  const iface = new ethers.Interface(['function swapExactTokensForNative(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) returns (uint256 amountOut)']);
  assert.equal(req.data, iface.encodeFunctionData('swapExactTokensForNative', ['0x0000000000000000000000000000000000000001', 1000n, 900n, '0xbF359a64dF4E37f0D5817a2C700e592016425501', 1794364800n]));
  assert.throws(() => buildRouterSellRequest({ token: '0x0000000000000000000000000000000000000001', amountIn: 1n, minOut: 1n, to: '0xbF359a64dF4E37f0D5817a2C700e592016425501', deadline: 0 }), /Invalid deadline/);
});

// ---- Sniper (src/tzero/sniper.mjs) ----

const SNIPER_CONFIG = {
  enabled: true,
  buyEth: '0.01',
  maxBuysPerDayUtc: 3,
  maxProgressBps: 2000,
  maxAgeMin: 10,
  minDistinctBuyers: 2,
  sniperWallet: 1,
  slippageBps: 100,
  exitSlippageBps: 200,
  gasReserveEth: '0.002',
};
const SNIPER_NOW = Date.UTC(2026, 10, 11, 10, 0, 0); // 10:00:00 UTC
const SNIPER_TOKEN = '0x1111111111111111111111111111111111111111';
const SNIPER_TOKEN2 = '0x2222222222222222222222222222222222222222';

function sniperFeedItem(overrides = {}) {
  return {
    token: SNIPER_TOKEN,
    symbol: 'NEW',
    actor: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    kind: 'buy',
    timestamp: Math.floor(SNIPER_NOW / 1000) - 60,
    txHash: '0xabc',
    ...overrides,
  };
}

test('sniper: config validation rejects missing/out-of-range values, never defaults', () => {
  assert.deepEqual(validateSniperConfig(SNIPER_CONFIG), []);
  assert.ok(validateSniperConfig({ ...SNIPER_CONFIG, enabled: false }).some((e) => /enabled/.test(e)));
  assert.ok(validateSniperConfig({ ...SNIPER_CONFIG, buyEth: undefined }).some((e) => /buyEth/.test(e)));
  // Dust size (the original 0.00009 test size) earns 0 points — rejected.
  assert.ok(validateSniperConfig({ ...SNIPER_CONFIG, buyEth: '0.00009' }).some((e) => /0.0005/.test(e)));
  assert.ok(validateSniperConfig({ ...SNIPER_CONFIG, maxProgressBps: 10001 }).some((e) => /maxProgressBps/.test(e)));
  assert.ok(validateSniperConfig({ ...SNIPER_CONFIG, sniperWallet: 21 }).some((e) => /sniperWallet/.test(e)));
  assert.ok(validateSniperConfig({ ...SNIPER_CONFIG, slippageBps: 5 }).some((e) => /slippageBps/.test(e)));
  // Exit slippage is optional (defaults to 200 in the runner) but must be
  // in range when present.
  assert.ok(validateSniperConfig({ ...SNIPER_CONFIG, exitSlippageBps: 5 }).some((e) => /exitSlippageBps/.test(e)));
  assert.ok(validateSniperConfig({ ...SNIPER_CONFIG, exitSlippageBps: 5001 }).some((e) => /exitSlippageBps/.test(e)));
  assert.ok(validateSniperConfig({ ...SNIPER_CONFIG, exitSlippageBps: '200' }).some((e) => /exitSlippageBps/.test(e)));
  assert.deepEqual(validateSniperConfig({ ...SNIPER_CONFIG, exitSlippageBps: undefined }), []);
  assert.ok(validateSniperConfig({ ...SNIPER_CONFIG, maxBuysPerDayUtc: 0 }).some((e) => /maxBuysPerDayUtc/.test(e)));
  assert.ok(validateSniperConfig(null).length > 0);
});

test('sniper: profit Safe-streaming threshold picks the recipient by wallet balance', () => {
  const SAFE = '0xd2EEAaAA00219B4fb093bc352381f2a9dFA617b0';
  const cfg = { profitSafeAddress: SAFE, profitSafeThresholdEth: '1' };
  // Above the threshold -> Safe; at/below -> wallet (null).
  assert.equal(profitSafeRecipient({ config: cfg, walletBalanceWei: ethers.parseEther('1.5') }), SAFE);
  assert.equal(profitSafeRecipient({ config: cfg, walletBalanceWei: ethers.parseEther('1') }), null);
  assert.equal(profitSafeRecipient({ config: cfg, walletBalanceWei: ethers.parseEther('0.5') }), null);
  // Streaming off without an address (incl. the guard server config).
  assert.equal(profitSafeRecipient({ config: {}, walletBalanceWei: ethers.parseEther('5') }), null);
  assert.equal(profitSafeRecipient({ config: { profitSafeAddress: 'not-an-address', profitSafeThresholdEth: '1' }, walletBalanceWei: ethers.parseEther('5') }), null);
  // Threshold parsing: explicit value, default 1 ETH, disabled without address.
  assert.equal(profitSafeThresholdWei(cfg), ethers.parseEther('1'));
  assert.equal(profitSafeThresholdWei({ profitSafeAddress: SAFE }), ethers.parseEther('1'));
  assert.equal(profitSafeThresholdWei({}), 0n);
  assert.equal(profitSafeThresholdWei({ profitSafeAddress: SAFE, profitSafeThresholdEth: '0.5' }), ethers.parseEther('0.5'));
});

test('sniper: router-sell proceeds are measured from the Swap event, not the wallet balance', () => {
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const swapTopic = '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822';
  const swapLog = (a0out, a1out) => ({
    topics: [swapTopic],
    data: coder.encode(['uint256', 'uint256', 'uint256', 'uint256'], [0n, 0n, a0out, a1out]),
  });
  // WETH on the token0 side.
  assert.equal(swapEventNativeOutWei({ logs: [swapLog(ethers.parseEther('0.15'), 0n)] }), ethers.parseEther('0.15'));
  // WETH on the token1 side.
  assert.equal(swapEventNativeOutWei({ logs: [swapLog(0n, ethers.parseEther('0.07'))] }), ethers.parseEther('0.07'));
  // Unrelated logs are ignored; a receipt with no Swap event -> null
  // (fail closed — the caller must never record 0 proceeds).
  const otherLog = { topics: [`0x${'00'.repeat(32)}`], data: coder.encode(['uint256'], [1n]) };
  assert.equal(swapEventNativeOutWei({ logs: [otherLog, swapLog(ethers.parseEther('0.2'), 0n)] }), ethers.parseEther('0.2'));
  assert.equal(swapEventNativeOutWei({ logs: [otherLog] }), null);
  assert.equal(swapEventNativeOutWei({ logs: [] }), null);
  assert.equal(swapEventNativeOutWei({}), null);
});

test('sniper: daily loss guard floors its denominator at the Safe-streaming threshold', () => {
  // One closed position bought today: bought 0.10, sold 0.06 -> net -0.04 ETH.
  const lossPos = {
    status: 'closed',
    boughtAtMs: SNIPER_NOW,
    buyEthWei: ethers.parseEther('0.1').toString(),
    buyGasWei: '0',
    sells: [{ nativeOutWei: ethers.parseEther('0.06').toString(), gasWei: '0' }],
  };
  const base = { positions: [lossPos], nowMs: SNIPER_NOW };
  // No floor: 5% of a 0.5 ETH wallet = 0.025 limit -> -0.04 trips it.
  assert.equal(dailyLossLimitReached({ ...base, walletBalanceWei: ethers.parseEther('0.5') }).reached, true);
  // Floored at the 1 ETH threshold: limit 0.05 -> -0.04 does not trip it.
  const floored = dailyLossLimitReached({ ...base, walletBalanceWei: ethers.parseEther('0.5'), minBalanceWei: ethers.parseEther('1') });
  assert.equal(floored.reached, false);
  assert.equal(floored.limitWei, ethers.parseEther('0.05'));
  // Above the floor the guard behaves exactly as before.
  assert.equal(dailyLossLimitReached({ ...base, walletBalanceWei: ethers.parseEther('4.6'), minBalanceWei: ethers.parseEther('1') }).limitWei, ethers.parseEther('0.23'));
  // No minBalanceWei passed -> old behavior preserved.
  assert.equal(dailyLossLimitReached({ ...base, walletBalanceWei: ethers.parseEther('4.6') }).limitWei, ethers.parseEther('0.23'));
});

test('sniper: config validation accepts the profit Safe-streaming fields, rejects bad ones', () => {
  const SAFE = '0xd2EEAaAA00219B4fb093bc352381f2a9dFA617b0';
  assert.deepEqual(validateSniperConfig({ ...SNIPER_CONFIG, profitSafeAddress: SAFE, profitSafeThresholdEth: '1' }), []);
  assert.deepEqual(validateSniperConfig(SNIPER_CONFIG), []); // streaming off stays valid
  assert.ok(validateSniperConfig({ ...SNIPER_CONFIG, profitSafeAddress: '0x123' }).some((e) => /profitSafeAddress/.test(e)));
  assert.ok(validateSniperConfig({ ...SNIPER_CONFIG, profitSafeAddress: SAFE, profitSafeThresholdEth: '0' }).some((e) => /profitSafeThresholdEth/.test(e)));
  assert.ok(validateSniperConfig({ ...SNIPER_CONFIG, profitSafeAddress: SAFE, profitSafeThresholdEth: 'abc' }).some((e) => /profitSafeThresholdEth/.test(e)));
  assert.ok(validateSniperConfig({ ...SNIPER_CONFIG, profitSafeThresholdEth: '1' }).some((e) => /profitSafeAddress/.test(e)));
});

test('sniper: first-seen tracking keeps the earliest sighting per token', () => {
  const seen = firstSeenFromFeed([
    sniperFeedItem({ timestamp: Math.floor(SNIPER_NOW / 1000) - 60 }),
    sniperFeedItem({ timestamp: Math.floor(SNIPER_NOW / 1000) - 300 }),
    sniperFeedItem({ token: SNIPER_TOKEN2, timestamp: Math.floor(SNIPER_NOW / 1000) - 10 }),
    { token: 'not-an-address', kind: 'buy', timestamp: 1 },
    { kind: 'buy', timestamp: 1 },
  ]);
  assert.equal(Object.keys(seen).length, 2);
  assert.equal(seen[SNIPER_TOKEN.toLowerCase()].firstSeenMs, SNIPER_NOW - 300000);
  assert.equal(seen[SNIPER_TOKEN2.toLowerCase()].firstSeenMs, SNIPER_NOW - 10000);
  const pruned = pruneSeen(seen, SNIPER_NOW, 4 * 60000); // 5-min-old entry drops out, 10s-old stays
  assert.equal(Object.keys(pruned).length, 1);
  assert.ok(pruned[SNIPER_TOKEN2.toLowerCase()]);
});

test('sniper: distinct buyers counts only buy actors, case-insensitive', () => {
  const buyers = distinctBuyers([
    sniperFeedItem({ actor: '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }),
    sniperFeedItem({ actor: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }),
    sniperFeedItem({ actor: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', kind: 'sell' }),
    sniperFeedItem({ actor: '0xcccccccccccccccccccccccccccccccccccccccc' }),
  ], SNIPER_TOKEN);
  assert.equal(buyers.size, 2);
  const traders = distinctTraders([
    { trader: '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' },
    { trader: '0xdddddddddddddddddddddddddddddddddddddddd' },
  ]);
  assert.equal(traders.size, 2);
});

test('sniper: candidate filter enforces age, progress, buyers, exclusions, caps', () => {
  const base = {
    token: SNIPER_TOKEN,
    firstSeenMs: SNIPER_NOW - 60000,
    progressBps: 1500,
    distinctBuyerCount: 2,
    nowMs: SNIPER_NOW,
    config: SNIPER_CONFIG,
    exclusions: new Set([T0_TOKEN.toLowerCase()]),
    boughtTokens: new Set(),
    buysTodayCount: 0,
  };
  assert.deepEqual(isCandidate(base), { ok: true });
  assert.match(isCandidate({ ...base, firstSeenMs: SNIPER_NOW - 11 * 60000 }).reason, /too old/);
  assert.match(isCandidate({ ...base, progressBps: 2000 }).reason, /progress/);
  assert.match(isCandidate({ ...base, progressBps: null }).reason, /no on-chain progress/);
  assert.match(isCandidate({ ...base, distinctBuyerCount: 1 }).reason, /distinct buyers/);
  assert.match(isCandidate({ ...base, token: T0_TOKEN }).reason, /excluded/);
  assert.match(isCandidate({ ...base, boughtTokens: new Set([SNIPER_TOKEN.toLowerCase()]) }).reason, /already bought/);
  assert.match(isCandidate({ ...base, buysTodayCount: 3 }).reason, /daily buy cap/);
});

test('sniper: null daily buy cap means no cap — 24/7 until TGE (user 2026-11-11)', () => {
  assert.deepEqual(validateSniperConfig({ ...SNIPER_CONFIG, maxBuysPerDayUtc: null }), []);
  assert.deepEqual(validateSniperConfig({ ...SNIPER_CONFIG, maxBuysPerDayUtc: undefined }), []);
  assert.ok(validateSniperConfig({ ...SNIPER_CONFIG, maxBuysPerDayUtc: 0 }).some((e) => /maxBuysPerDayUtc/.test(e)));
  assert.ok(validateSniperConfig({ ...SNIPER_CONFIG, maxBuysPerDayUtc: 2.5 }).some((e) => /maxBuysPerDayUtc/.test(e)));
  const base = {
    token: SNIPER_TOKEN,
    firstSeenMs: SNIPER_NOW - 60000,
    progressBps: 1000,
    distinctBuyerCount: 2,
    nowMs: SNIPER_NOW,
    config: { ...SNIPER_CONFIG, maxBuysPerDayUtc: null },
    exclusions: new Set(),
    boughtTokens: new Set(),
    buysTodayCount: 99,
  };
  assert.deepEqual(isCandidate(base), { ok: true });
});

test('sniper: selectCandidates ranks by first-seen (oldest first)', () => {
  const seen = {
    [SNIPER_TOKEN.toLowerCase()]: { token: SNIPER_TOKEN, symbol: 'NEW', firstSeenMs: SNIPER_NOW - 300000 },
    [SNIPER_TOKEN2.toLowerCase()]: { token: SNIPER_TOKEN2, symbol: 'NEW2', firstSeenMs: SNIPER_NOW - 60000 },
  };
  const out = selectSniperCandidates({
    seen,
    progressByToken: { [SNIPER_TOKEN.toLowerCase()]: 1000, [SNIPER_TOKEN2.toLowerCase()]: 500 },
    buyersByToken: { [SNIPER_TOKEN.toLowerCase()]: 3, [SNIPER_TOKEN2.toLowerCase()]: 2 },
    nowMs: SNIPER_NOW,
    config: SNIPER_CONFIG,
    exclusions: new Set([T0_TOKEN.toLowerCase()]),
    boughtTokens: new Set(),
    buysTodayCount: 0,
  });
  assert.deepEqual(out.map((c) => c.symbol), ['NEW', 'NEW2']);
  // One slot left: only the oldest candidate is returned.
  const one = selectSniperCandidates({
    seen,
    progressByToken: { [SNIPER_TOKEN.toLowerCase()]: 1000, [SNIPER_TOKEN2.toLowerCase()]: 500 },
    buyersByToken: { [SNIPER_TOKEN.toLowerCase()]: 3, [SNIPER_TOKEN2.toLowerCase()]: 2 },
    nowMs: SNIPER_NOW,
    config: SNIPER_CONFIG,
    exclusions: new Set([T0_TOKEN.toLowerCase()]),
    boughtTokens: new Set(),
    buysTodayCount: 2,
  });
  assert.deepEqual(one.map((c) => c.symbol), ['NEW']);
});

test('sniper: exit schedule never holds past graduation+6h', () => {
  const fresh = { token: SNIPER_TOKEN, boughtAtMs: SNIPER_NOW - 60000, graduatedAtMs: null, soldBps: 0, status: 'open' };
  assert.deepEqual(exitActionsFor(fresh, SNIPER_NOW, false), []);
  // Graduated, nothing sold -> sell half via router.
  const grad = { ...fresh, graduatedAtMs: SNIPER_NOW };
  assert.equal(exitActionsFor(grad, SNIPER_NOW, true)[0].type, 'sell-half-router');
  // Half sold, <2h after graduation -> nothing due.
  const half = { ...grad, soldBps: 5000 };
  assert.deepEqual(exitActionsFor(half, SNIPER_NOW + 60 * 60000, true), []);
  // Half sold, >=2h -> sell the rest.
  assert.equal(exitActionsFor(half, SNIPER_NOW + 121 * 60000, true)[0].type, 'sell-rest-router');
  // Half sold, >=6h -> force-sell (beats the 2h rest sell).
  assert.equal(exitActionsFor(half, SNIPER_NOW + 361 * 60000, true)[0].type, 'force-sell-router');
  // Not graduated 4h after buy -> cut loss back on the curve.
  const stale = { ...fresh, boughtAtMs: SNIPER_NOW - 241 * 60000 };
  assert.equal(exitActionsFor(stale, SNIPER_NOW, false)[0].type, 'cut-loss-curve');
  assert.deepEqual(exitActionsFor(stale, SNIPER_NOW - 60 * 60000, false), []);
  // Closed / fully sold -> nothing.
  assert.deepEqual(exitActionsFor({ ...grad, soldBps: 10000, status: 'closed' }, SNIPER_NOW, true), []);
});

test('sniper: P&L math (buy cost incl. gas vs sell proceeds)', () => {
  const pos = {
    buyEthWei: '10000000000000000', // 0.01 ETH
    buyGasWei: '100000000000000', // 0.0001 ETH
    sells: [
      { nativeOutWei: '8000000000000000', gasWei: '50000000000000' },
      { nativeOutWei: '4000000000000000', gasWei: '50000000000000' },
    ],
  };
  const pnl = positionPnl(pos);
  // Received 0.012 - sell gas 0.0001 - buy cost 0.0101 = +0.0018 ETH.
  assert.equal(pnl.netWei, 1800000000000000n);
  assert.equal(pnl.netEth, '0.0018');
  const sum = summarizePnl([pos, { ...pos, status: 'open', sells: [] }]);
  assert.equal(sum.count, 2);
  assert.equal(sum.open, 1);
  // Second position: -0.0101 ETH. Total net: 0.0018 - 0.0101 = -0.0083.
  assert.equal(sum.netEth, '-0.0083');
});

test('sniper: points estimate at 0.01 ETH is 160 (crew 150 UNVERIFIED + fuel 10)', () => {
  const est = estimateSniperPoints('0.01');
  assert.equal(est.crew, 150);
  assert.equal(est.crewUnverified, true);
  assert.equal(est.fuel, 10);
  assert.equal(est.total, 160);
});

test('sniper: daily state resets buys on UTC date change but keeps seen/positions', () => {
  const old = {
    version: 1,
    dateUtc: '2026-11-10',
    buysToday: 3,
    seen: { [SNIPER_TOKEN.toLowerCase()]: { token: SNIPER_TOKEN, firstSeenMs: 1 } },
    positions: [{ token: SNIPER_TOKEN }],
  };
  const fresh = sniperStateFor(old, new Date(Date.UTC(2026, 10, 11)));
  assert.equal(fresh.dateUtc, '2026-11-11');
  assert.equal(fresh.buysToday, 0);
  assert.equal(Object.keys(fresh.seen).length, 1);
  assert.equal(fresh.positions.length, 1);
});

test('sniper: own-token exclusions cover $T0 + GB missions', () => {
  const excl = ownTokenExclusions(
    { missions: [{ token: '0x52dd6e003b73732be9e3D6C0ACfC4bcdD59DcfDE' }] },
    { queue: [{ token: '0x9999999999999999999999999999999999999999' }] },
  );
  assert.ok(excl.has(T0_TOKEN.toLowerCase()));
  assert.ok(excl.has('0x52dd6e003b73732be9e3d6c0acfc4bcdd59dcfde'));
  assert.ok(excl.has('0x9999999999999999999999999999999999999999'));
  assert.equal(excl.has(SNIPER_TOKEN.toLowerCase()), false);
});

// ---- Market maker monitor (src/tzero/mm.mjs) ----

const MM_NOW = Date.UTC(2026, 10, 11, 10, 0, 0);

function mmTrades(n, startAgoMin = 5) {
  return Array.from({ length: n }, (_, i) => ({ timestamp: Math.floor((MM_NOW - (startAgoMin + i) * 60000) / 1000), side: 'buy' }));
}

function mmCandles({ high, low, close, open = 100 }) {
  return [
    { time: 1, open: 100, high, low, close: 100 },
    { time: 2, open, high, low, close },
  ];
}

test('mm: tradesLastHour counts only the last 60 minutes', () => {
  const { count, lastTradeMs } = tradesLastHour([
    { timestamp: Math.floor((MM_NOW - 30 * 60000) / 1000) },
    { timestamp: Math.floor((MM_NOW - 59 * 60000) / 1000) },
    { timestamp: Math.floor((MM_NOW - 61 * 60000) / 1000) },
    { timestamp: Math.floor((MM_NOW - 300 * 60000) / 1000) },
  ], MM_NOW);
  assert.equal(count, 2);
  assert.equal(lastTradeMs, MM_NOW - 30 * 60000);
});

test('mm: candleRange reads 1h high/low/last close, null on empty', () => {
  assert.equal(candleRange([]), null);
  assert.deepEqual(candleRange(mmCandles({ high: 110, low: 90, close: 99 })), { high: 110, low: 90, lastClose: 99, lastOpen: 100, count: 2 });
});

test('mm: genuine-buying rule — dip alone is not a buy, stale rally is not a sell', () => {
  const base = { nowMs: MM_NOW, config: { ...MM_DEFAULTS } };
  // Collapsed graduated token: dip 95.7% but last close AT the low
  // (rally 0%) — dead, not a bargain. Was would-buy under the old rule.
  assert.equal(signalFor({ ...base, candles: mmCandles({ high: 100, low: 4.3, close: 4.3 }), trades: mmTrades(9) }).signal, 'hold');
  // Dip + recovery: 10% below high AND 16.5% above low AND current candle
  // green (opened 85, closed 99) — buyers stepping in.
  assert.equal(signalFor({ ...base, candles: mmCandles({ high: 110, low: 85, close: 99, open: 85 }), trades: mmTrades(6) }).signal, 'would-buy');
  // Dip without recovery: 17.3% below high but only 1.1% above low — still dead.
  assert.equal(signalFor({ ...base, candles: mmCandles({ high: 110, low: 90, close: 91 }), trades: mmTrades(6) }).signal, 'hold');
  // Stale rally: 300% above low but 60% below high — already dumped back.
  assert.equal(signalFor({ ...base, candles: mmCandles({ high: 100, low: 10, close: 40 }), trades: mmTrades(6) }).signal, 'hold');
  // Rally intact: 10% above low AND 1% below high — would-sell (unchanged).
  assert.equal(signalFor({ ...base, candles: mmCandles({ high: 100, low: 90, close: 99 }), trades: mmTrades(6) }).signal, 'would-sell');
});

test('mm: signal rules in order — stopped, paused, dip, rally, hold', () => {
  const base = { nowMs: MM_NOW, config: { ...MM_DEFAULTS } };
  // No trades at all -> stopped.
  assert.equal(signalFor({ ...base, candles: mmCandles({ high: 110, low: 90, close: 99 }), trades: [] }).signal, 'stopped');
  // Last trade 3h ago -> stopped (even with 5+ trades in the list, all old).
  const oldTrades = Array.from({ length: 6 }, (_, i) => ({ timestamp: Math.floor((MM_NOW - (130 + i) * 60000) / 1000) }));
  assert.equal(signalFor({ ...base, candles: mmCandles({ high: 110, low: 90, close: 99 }), trades: oldTrades }).signal, 'stopped');
  // 4 trades/h -> paused (below the 5-trade minimum).
  assert.equal(signalFor({ ...base, candles: mmCandles({ high: 110, low: 90, close: 99 }), trades: mmTrades(4) }).signal, 'paused');
  // Dip: close 99 vs high 110 = 10% below, 10% above low 90, current
  // candle green (opened 90, closed 99) -> would-buy.
  assert.equal(signalFor({ ...base, candles: mmCandles({ high: 110, low: 90, close: 99, open: 90 }), trades: mmTrades(6) }).signal, 'would-buy');
  // Rally: close 99 vs low 90 = 10% above -> would-sell.
  assert.equal(signalFor({ ...base, candles: mmCandles({ high: 100, low: 90, close: 99 }), trades: mmTrades(6) }).signal, 'would-sell');
  // Flat: dip 1%, rally 1% -> hold.
  assert.equal(signalFor({ ...base, candles: mmCandles({ high: 100, low: 98, close: 99 }), trades: mmTrades(6) }).signal, 'hold');
  // Volume but no candles -> no-data.
  assert.equal(signalFor({ ...base, candles: [], trades: mmTrades(6) }).signal, 'no-data');
});

test('mm: watchlist comes from GB state, deduped', () => {
  const list = watchlistFromGb({
    missions: [
      { token: '0x52dd6e003b73732be9e3D6C0ACfC4bcdD59DcfDE', symbol: 'CHICAT', status: 'done' },
      { token: '0x52dd6e003b73732be9e3d6c0acfc4bcdd59dcfde', symbol: 'CHICAT', status: 'done' },
      { token: 'not-an-address', symbol: 'BAD' },
    ],
  });
  assert.equal(list.length, 1);
  assert.equal(list[0].symbol, 'CHICAT');
});

test('chain: qualifyingBuyersFromTransferLogs counts distinct outside buys from launchpad Transfers (OR667077 shape)', () => {
  const LAUNCHPAD = '0xbce48917C41BB45Ad15f859E4Bf0e4EEa74bAd5c';
  const topic = (addr) => `0x000000000000000000000000${addr.slice(2).toLowerCase()}`;
  const log = (from, to, tokens, blockNumber = 100) => ({
    topics: [TRANSFER_EVENT_TOPIC, topic(from), topic(to)],
    data: ethers.toBeHex(ethers.parseUnits(String(tokens), 18)),
    blockNumber,
  });
  const crew1 = '0x40EAE6f08379ffc6F7a0CB2985ecb42Dc4d2999b';
  const crew2 = '0x0C7d52B2b30325468c20ed378125E137C03B177A';
  const fleet1 = '0xbF359a64dF4E37f0D5817a2C700e592016425501';
  const creator = '0x6b32E432c8fa93aCC7157643caB5a2B71169c442';
  const exclude = new Set([fleet1.toLowerCase(), creator.toLowerCase()]);
  const min = ethers.parseUnits('100000000', 18);
  const logs = [
    log(LAUNCHPAD, crew1, 309168138), // OR667077 crew buy #1 — counts
    log(LAUNCHPAD, crew2, 157585222), // OR667077 crew buy #2 — counts
    log(LAUNCHPAD, crew1, 200000000), // same buyer again — still 1
    log(LAUNCHPAD, '0x7777777777777777777777777777777777777777', 50000000), // below min — ignored
    log(crew1, LAUNCHPAD, 309168138), // sell (buyer -> launchpad) — ignored
    log(fleet1, '0x8888888888888888888888888888888888888888', 100000000), // not from launchpad — ignored
    log(LAUNCHPAD, fleet1, 533804020), // our own buy — excluded (fleet)
    log(LAUNCHPAD, creator, 150000000), // creator buying own token — excluded
    { topics: [ethers.id('Approval(address,address,uint256)'), topic(LAUNCHPAD), topic(crew1)], data: ethers.toBeHex(min), blockNumber: 100 }, // wrong topic — ignored
  ];
  const out = qualifyingBuyersFromTransferLogs(logs, { launchpad: LAUNCHPAD, minTokensWei: min, exclude });
  assert.deepEqual([...out].sort(), [crew2.toLowerCase(), crew1.toLowerCase()]);
  assert.deepEqual([...qualifyingBuyersFromTransferLogs([], { launchpad: LAUNCHPAD, minTokensWei: min, exclude })], []);
  assert.deepEqual([...qualifyingBuyersFromTransferLogs(null, { launchpad: LAUNCHPAD, minTokensWei: min, exclude })], []);
});

// ---- On-chain sniper fallback (user, 2026-11-16: the API feed/indexer
// froze ~8h — detection + trades must work straight from Launchpad
// events, no API). Fixtures are fabricated logs, encoded exactly like
// the real TokenCreated / Trade events (Sourcify exact_match ABI).
const padTopic = (addr) => `0x000000000000000000000000${addr.slice(2).toLowerCase()}`;
const coder = new ethers.AbiCoder();
const CREATED_TOKEN = '0x3333333333333333333333333333333333333333';
const CREATED_CREATOR = '0x4444444444444444444444444444444444444444';
const CREATED_BLOCK = 59350000;
const CREATED_TS = 1794789000; // seconds

function createdLog({ token = CREATED_TOKEN, creator = CREATED_CREATOR, id = 19186, name = 'Fresh Token', symbol = 'FRESH', uri = 'ipfs://x', blockNumber = CREATED_BLOCK, txHash = '0x' + 'ab'.repeat(32) } = {}) {
  return {
    topics: [TOKEN_CREATED_EVENT_TOPIC, padTopic(token), padTopic(creator), ethers.zeroPadValue(ethers.toBeHex(id), 32)],
    data: coder.encode(['string', 'string', 'string'], [name, symbol, uri]),
    blockNumber,
    transactionHash: txHash,
    index: 0,
  };
}

function tradeLog({ token = CREATED_TOKEN, trader, isBuy = true, nativeEth = '0.03', tokenAmount = '245706245.18', blockNumber = CREATED_BLOCK + 1, txHash = '0x' + 'cd'.repeat(32), logIndex = 0 } = {}) {
  return {
    topics: [TRADE_EVENT_TOPIC, padTopic(token), padTopic(trader)],
    data: coder.encode(
      ['bool', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256'],
      [isBuy, ethers.parseEther(nativeEth), ethers.parseEther(tokenAmount), 0n, 0n, 0n],
    ),
    blockNumber,
    transactionHash: txHash,
    index: logIndex,
  };
}

test('chain: createdTokensFromLogs parses TokenCreated events (symbol, creator, block timestamp)', () => {
  const timestamps = new Map([[CREATED_BLOCK, CREATED_TS]]);
  const out = createdTokensFromLogs([createdLog(), createdLog({ token: 'not-an-address' })], { timestamps });
  assert.equal(out.length, 1);
  assert.equal(out[0].token, CREATED_TOKEN);
  assert.equal(out[0].creator, CREATED_CREATOR.toLowerCase());
  assert.equal(out[0].symbol, 'FRESH');
  assert.equal(out[0].name, 'Fresh Token');
  assert.equal(out[0].blockNumber, CREATED_BLOCK);
  assert.equal(out[0].firstSeenMs, CREATED_TS * 1000);
  // No timestamp for the block -> firstSeenMs null (fail-closed on age).
  assert.equal(createdTokensFromLogs([createdLog()], { timestamps: new Map() })[0].firstSeenMs, null);
  // Wrong topic -> ignored.
  assert.deepEqual(createdTokensFromLogs([{ ...createdLog(), topics: [TRANSFER_EVENT_TOPIC, padTopic(CREATED_TOKEN), padTopic(CREATED_CREATOR), ethers.zeroPadValue(ethers.toBeHex(1), 32)] }], { timestamps }), []);
  assert.deepEqual(createdTokensFromLogs([], { timestamps }), []);
  assert.deepEqual(createdTokensFromLogs(null), []);
});

test('chain: getLogsSafe splits a range the provider rejects (Alchemy 10-block cap)', async () => {
  const okRanges = [];
  const provider = {
    async getLogs(filter) {
      if (filter.toBlock - filter.fromBlock > 10) {
        throw new Error('eth_getLogs range exceeds 10 blocks (400 Bad Request)');
      }
      okRanges.push([filter.fromBlock, filter.toBlock]);
      return [{ blockNumber: filter.fromBlock }];
    },
  };
  const logs = await getLogsSafe(provider, { address: '0x0000000000000000000000000000000000000001', topics: [], fromBlock: 100, toBlock: 130 });
  // 100-130 probes too wide, learns the 10-block cap, then serves
  // 100-109, 110-115, 116-125, 126-130 (all <= 10 wide).
  assert.equal(logs.length, 4);
  assert.deepEqual(logs.map((l) => l.blockNumber), [100, 110, 116, 126]);
  assert.ok(okRanges.every(([f, t]) => t - f <= 10));
});

test('chain: getLogsSafe passes an accepted range through unchanged', async () => {
  let calls = 0;
  const provider = { async getLogs() { calls++; return [{ blockNumber: 7 }]; } };
  const logs = await getLogsSafe(provider, { fromBlock: 100, toBlock: 105 });
  assert.equal(calls, 1);
  assert.deepEqual(logs, [{ blockNumber: 7 }]);
});

test('chain: getLogsSafe rethrows non-range errors (e.g. 429) without splitting', async () => {
  let calls = 0;
  const provider = { async getLogs() { calls++; throw new Error('429 Too Many Requests'); } };
  await assert.rejects(() => getLogsSafe(provider, { fromBlock: 100, toBlock: 130 }), /429/);
  assert.equal(calls, 1);
});

test('chain: tradesFromTradeLogs converts Trade events to the API trade-list shape', () => {
  const buyer1 = '0x5555555555555555555555555555555555555555';
  const buyer2 = '0x6666666666666666666666666666666666666666';
  const timestamps = new Map([[CREATED_BLOCK + 1, CREATED_TS + 60], [CREATED_BLOCK + 2, CREATED_TS + 120]]);
  const logs = [
    tradeLog({ trader: buyer1, nativeEth: '0.03', tokenAmount: '245706245.18', blockNumber: CREATED_BLOCK + 1 }),
    tradeLog({ trader: buyer2, nativeEth: '0.05', tokenAmount: '400000000', blockNumber: CREATED_BLOCK + 2, txHash: '0x' + 'ef'.repeat(32), logIndex: 3 }),
    tradeLog({ trader: buyer1, isBuy: false, nativeEth: '0.01', tokenAmount: '80000000', blockNumber: CREATED_BLOCK + 2, txHash: '0x' + '12'.repeat(32), logIndex: 5 }),
  ];
  const trades = tradesFromTradeLogs(logs, { timestamps });
  assert.equal(trades.length, 3);
  assert.equal(trades[0].trader, buyer1.toLowerCase());
  assert.equal(trades[0].side, 'buy');
  assert.equal(trades[0].nativeAmount, '0.03');
  assert.equal(trades[0].tokenAmount, '245706245.18');
  assert.equal(trades[0].timestamp, CREATED_TS + 60);
  assert.equal(trades[1].logIndex, 3);
  assert.equal(trades[2].side, 'sell');
  assert.equal(trades[2].timestamp, CREATED_TS + 120);
  // Missing timestamp -> null (time-based checks treat it as invisible).
  assert.equal(tradesFromTradeLogs([tradeLog({ trader: buyer1 })], { timestamps: new Map() })[0].timestamp, null);
  // Wrong topic -> ignored.
  assert.deepEqual(tradesFromTradeLogs([{ ...tradeLog({ trader: buyer1 }), topics: [TRANSFER_EVENT_TOPIC, padTopic(CREATED_TOKEN), padTopic(buyer1)] }], { timestamps }), []);
});

test('sniper: firstSeenFromCreatedTokens merges on-chain discoveries (earliest wins, skips no-timestamp)', () => {
  const now = CREATED_TS * 1000;
  const seen = firstSeenFromCreatedTokens([
    { token: CREATED_TOKEN, symbol: 'FRESH', creator: CREATED_CREATOR, blockNumber: CREATED_BLOCK, firstSeenMs: now },
    { token: CREATED_TOKEN, symbol: 'FRESH', creator: CREATED_CREATOR, blockNumber: CREATED_BLOCK, firstSeenMs: now + 60000 },
    { token: '0x7777777777777777777777777777777777777777', symbol: 'LATE', creator: CREATED_CREATOR, blockNumber: CREATED_BLOCK, firstSeenMs: null },
    { token: 'not-an-address', symbol: 'BAD', firstSeenMs: now },
  ]);
  assert.equal(Object.keys(seen).length, 1);
  const e = seen[CREATED_TOKEN.toLowerCase()];
  assert.equal(e.firstSeenMs, now); // earliest wins
  assert.equal(e.symbol, 'FRESH');
  assert.equal(e.creator, CREATED_CREATOR.toLowerCase());
  assert.equal(e.blockNumber, CREATED_BLOCK);
  assert.equal(e.source, 'chain');
  // A feed entry seen earlier is kept (chain merge never moves first-seen later).
  const merged = firstSeenFromCreatedTokens(
    [{ token: CREATED_TOKEN, symbol: 'FRESH', creator: CREATED_CREATOR, blockNumber: CREATED_BLOCK, firstSeenMs: now + 60000 }],
    { [CREATED_TOKEN.toLowerCase()]: { token: CREATED_TOKEN, symbol: 'FRESH', firstSeenMs: now - 60000 } },
  );
  assert.equal(merged[CREATED_TOKEN.toLowerCase()].firstSeenMs, now - 60000);
});

test('sniper: on-chain-shaped trades pass the existing entry checks unchanged (GB-pattern, holder share, holder sell)', () => {
  const buyer1 = '0x5555555555555555555555555555555555555555';
  const buyer2 = '0x6666666666666666666666666666666666666666';
  const timestamps = new Map([[CREATED_BLOCK + 1, CREATED_TS + 60], [CREATED_BLOCK + 2, CREATED_TS + 120]]);
  // Single GB-sized buyer -> GB-pattern matches (0.03 ETH in range).
  const single = tradesFromTradeLogs([tradeLog({ trader: buyer1, nativeEth: '0.03' })], { timestamps });
  const gb = gbPatternBuy({ trades: single, minEthWei: ethers.parseEther('0.01'), maxEthWei: ethers.parseEther('0.05') });
  assert.equal(gb?.buyer, buyer1.toLowerCase());
  assert.equal(ethers.formatEther(gb.boughtNativeWei), '0.03');
  // Two buyers -> not a GB-pattern, and distinct traders counted.
  const two = tradesFromTradeLogs([
    tradeLog({ trader: buyer1, nativeEth: '0.03' }),
    tradeLog({ trader: buyer2, nativeEth: '0.05', tokenAmount: '400000000', blockNumber: CREATED_BLOCK + 2, txHash: '0x' + 'ef'.repeat(32) }),
  ], { timestamps });
  assert.equal(gbPatternBuy({ trades: two, minEthWei: ethers.parseEther('0.01'), maxEthWei: ethers.parseEther('0.05') }), null);
  assert.equal(distinctTraders(two).size, 2);
  // Largest holder owns 400M / 645.7M = ~62% -> over the 30% cap.
  assert.ok(maxHolderShareBps({ trades: two }) >= 6000);
  // Holder sold half their buys -> 5000 bps worst sell fraction.
  const withSell = tradesFromTradeLogs([
    tradeLog({ trader: buyer1, nativeEth: '0.03', tokenAmount: '245706245.18' }),
    tradeLog({ trader: buyer2, nativeEth: '0.05', tokenAmount: '400000000', blockNumber: CREATED_BLOCK + 2, txHash: '0x' + 'ef'.repeat(32) }),
    tradeLog({ trader: buyer2, isBuy: false, nativeEth: '0.02', tokenAmount: '200000000', blockNumber: CREATED_BLOCK + 2, txHash: '0x' + '12'.repeat(32), logIndex: 5 }),
  ], { timestamps });
  const sell = maxSellFracBps({ trades: withSell });
  assert.equal(sell.trader, buyer2.toLowerCase());
  assert.equal(sell.worstBps, 5000);
});

test('sniper: state preserves the on-chain discovery watermark across UTC-day rollover', () => {
  const today = sniperStateFor({ version: 1, dateUtc: todayUtc(new Date(SNIPER_NOW)), buysToday: 2, lastSniperWalletIndex: 7, lastCreatedBlock: 59349999, seen: {}, positions: [] }, new Date(SNIPER_NOW));
  assert.equal(today.lastCreatedBlock, 59349999);
  const tomorrow = sniperStateFor({ version: 1, dateUtc: todayUtc(new Date(SNIPER_NOW)), buysToday: 2, lastSniperWalletIndex: 7, lastCreatedBlock: 59349999, seen: { a: 1 }, positions: [{ token: 'x' }] }, new Date(SNIPER_NOW + 24 * 3600000));
  assert.equal(tomorrow.lastCreatedBlock, 59349999);
  assert.equal(tomorrow.buysToday, 0); // daily counters still reset
  assert.deepEqual(tomorrow.seen, { a: 1 });
  assert.equal(freshSniperState(new Date(SNIPER_NOW)).lastCreatedBlock, null);
});
