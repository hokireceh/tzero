// Offline unit tests for the sniper daily loss guard (user, 2026-11-11:
// max 5% loss/day on the sniper wallet). No network. Run: npm test.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ethers } from 'ethers';
import {
  dailyLossLimitReached,
  dailyRealizedNetWei,
  validateSniperConfig,
} from '../src/tzero/sniper.mjs';

const NOW = new Date('2026-11-11T15:00:00Z').getTime();
const YESTERDAY = new Date('2026-11-10T15:00:00Z').getTime();
const eth = (s) => ethers.parseEther(s).toString();

// Closed position that lost 0.01 ETH (bought 0.01, sold back 0).
const lostPos = (boughtAtMs) => ({
  token: '0x0000000000000000000000000000000000000001',
  boughtAtMs,
  status: 'closed',
  buyEthWei: eth('0.01'),
  buyGasWei: eth('0'),
  sells: [],
});

test('dailyRealizedNetWei counts only closed positions bought today', () => {
  const positions = [
    lostPos(NOW), // -0.01 today, closed
    { ...lostPos(NOW), status: 'open' }, // open: unrealized, ignored
    lostPos(YESTERDAY), // closed yesterday: ignored
  ];
  assert.equal(dailyRealizedNetWei({ positions, nowMs: NOW }), -ethers.parseEther('0.01'));
});

test('dailyRealizedNetWei is 0 with no closed positions today', () => {
  assert.equal(dailyRealizedNetWei({ positions: [], nowMs: NOW }), 0n);
  assert.equal(
    dailyRealizedNetWei({ positions: [{ ...lostPos(NOW), status: 'open' }], nowMs: NOW }),
    0n,
  );
});

test('dailyLossLimitReached: 5% of a 2.5 ETH wallet = 0.125 ETH', () => {
  const balance = ethers.parseEther('2.5');
  const guard = dailyLossLimitReached({
    positions: [],
    walletBalanceWei: balance,
    maxDailyLossBps: 500,
    nowMs: NOW,
  });
  assert.equal(guard.reached, false);
  assert.equal(guard.limitWei, ethers.parseEther('0.125'));
});

test('dailyLossLimitReached: reached when realized loss hits the limit', () => {
  // 13 closed losing positions of 0.01 ETH = -0.13 > -0.125 limit.
  const positions = Array.from({ length: 13 }, () => lostPos(NOW));
  const guard = dailyLossLimitReached({
    positions,
    walletBalanceWei: ethers.parseEther('2.5'),
    maxDailyLossBps: 500,
    nowMs: NOW,
  });
  assert.equal(guard.reached, true);
  assert.equal(guard.realizedNetWei, -ethers.parseEther('0.13'));
});

test('dailyLossLimitReached: not reached below the limit', () => {
  // 3 losing positions (max realistic day: 3 buys x 0.01) = -0.03 < 0.125.
  const positions = Array.from({ length: 3 }, () => lostPos(NOW));
  const guard = dailyLossLimitReached({
    positions,
    walletBalanceWei: ethers.parseEther('2.5'),
    maxDailyLossBps: 500,
    nowMs: NOW,
  });
  assert.equal(guard.reached, false);
  assert.equal(guard.realizedNetWei, -ethers.parseEther('0.03'));
});

test('validateSniperConfig accepts maxDailyLossBps 500, rejects 0 and 10001', () => {
  const base = {
    enabled: true,
    buyEth: '0.01',
    maxBuysPerDayUtc: 3,
    maxProgressBps: 5000,
    maxAgeMin: 10,
    minDistinctBuyers: 2,
    sniperWallet: 1,
    slippageBps: 100,
    gasReserveEth: '0.002',
  };
  assert.deepEqual(validateSniperConfig({ ...base, maxDailyLossBps: 500 }), []);
  assert.ok(validateSniperConfig({ ...base, maxDailyLossBps: 0 }).length > 0);
  assert.ok(validateSniperConfig({ ...base, maxDailyLossBps: 10001 }).length > 0);
});
