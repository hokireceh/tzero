// Offline unit tests for the $T0 aggressive grid (scripts/t0-grid-mm.mjs).
// No network. Run: npm test  (node --test tests/)
import assert from 'node:assert/strict';
import test from 'node:test';
import { ethers } from 'ethers';
import {
  GRID_LEVELS,
  anchorFillPrice,
  applySellToCostBasis,
  gridLevelPrice,
  rearmLevels,
  resetGrid,
  selectDeepestLevel,
  sellTriggerReached,
} from '../scripts/t0-grid-mm.mjs';

const eth = (s) => ethers.parseEther(s);

test('gridLevelPrice: -10% steps off the anchor price', () => {
  assert.equal(gridLevelPrice(0.0005, 1000), 0.00045);
  assert.equal(gridLevelPrice(0.0005, 2000), 0.0004);
  assert.equal(gridLevelPrice(0.0005, 5000), 0.00025);
  assert.equal(gridLevelPrice(0.0005, 0), 0.0005);
});

test('anchorFillPrice: execution price from a fill', () => {
  // 1.5 ETH for 3000 T0 -> 0.0005 ETH/T0.
  assert.equal(anchorFillPrice(eth('1.5'), eth('3000')), '0.0005');
  assert.throws(() => anchorFillPrice(eth('1'), 0n), /tokensOut is 0/);
});

test('selectDeepestLevel: picks the lowest crossed available level', () => {
  const levels = GRID_LEVELS.map((l) => ({ ...l, filled: false }));
  // Spot 0.0005 = anchor: nothing crossed.
  assert.equal(selectDeepestLevel(0.0005, levels, 0.0005), null);
  // Spot 0.00044: only level #1 (0.00045) crossed.
  assert.equal(selectDeepestLevel(0.0005, levels, 0.00044).id, 1);
  // Spot 0.00031: levels #1-#4 crossed (0.00045/0.0004/0.00035/0.0003 is NOT
  // crossed: 0.00031 > 0.0003) -> deepest is #3.
  assert.equal(selectDeepestLevel(0.0005, levels, 0.00031).id, 3);
  // Spot 0.0002: all crossed -> deepest is #5.
  assert.equal(selectDeepestLevel(0.0005, levels, 0.0002).id, 5);
  // Filled levels are skipped: #5 filled, spot 0.0002 -> #4.
  const withFilled = levels.map((l) => ({ ...l, filled: l.id === 5 }));
  assert.equal(selectDeepestLevel(0.0005, withFilled, 0.0002).id, 4);
  // All filled -> null. Bad anchor -> null.
  assert.equal(selectDeepestLevel(0.0005, levels.map((l) => ({ ...l, filled: true })), 0.0002), null);
  assert.equal(selectDeepestLevel(null, levels, 0.0002), null);
  assert.equal(selectDeepestLevel(0, levels, 0.0002), null);
});

test('applySellToCostBasis: VWAP realized profit math', () => {
  // Bought 3000 T0 for 1.5 ETH (avg 0.0005). Sell 1500 T0 for 0.9 ETH:
  // cost 0.75, profit +0.15, basis left 0.75, held 1500.
  const r = applySellToCostBasis({
    costBasisWei: eth('1.5'), tokensHeldWei: eth('3000'),
    amountInWei: eth('1500'), ethOutWei: eth('0.9'),
  });
  assert.equal(r.costOfSoldWei, eth('0.75'));
  assert.equal(r.profitWei, eth('0.15'));
  assert.equal(r.newCostBasisWei, eth('0.75'));
  assert.equal(r.newTokensHeldWei, eth('1500'));

  // Losing sell: 1500 T0 for 0.6 ETH -> profit -0.15.
  const loss = applySellToCostBasis({
    costBasisWei: eth('1.5'), tokensHeldWei: eth('3000'),
    amountInWei: eth('1500'), ethOutWei: eth('0.6'),
  });
  assert.equal(loss.profitWei, eth('-0.15'));

  // Full sell drains the basis exactly.
  const full = applySellToCostBasis({
    costBasisWei: eth('1.5'), tokensHeldWei: eth('3000'),
    amountInWei: eth('3000'), ethOutWei: eth('2.0'),
  });
  assert.equal(full.newCostBasisWei, 0n);
  assert.equal(full.newTokensHeldWei, 0n);
  assert.equal(full.profitWei, eth('0.5'));

  // No tracked holdings (e.g. dust/untracked balance): cost 0, profit = proceeds.
  const untracked = applySellToCostBasis({
    costBasisWei: 0n, tokensHeldWei: 0n,
    amountInWei: eth('100'), ethOutWei: eth('0.05'),
  });
  assert.equal(untracked.costOfSoldWei, 0n);
  assert.equal(untracked.profitWei, eth('0.05'));

  // Selling more than tracked holdings caps cost at the basis, never negative.
  const over = applySellToCostBasis({
    costBasisWei: eth('1'), tokensHeldWei: eth('1000'),
    amountInWei: eth('2000'), ethOutWei: eth('0.5'),
  });
  assert.equal(over.costOfSoldWei, eth('1'));
  assert.equal(over.newCostBasisWei, 0n);
  assert.equal(over.newTokensHeldWei, 0n);
});

test('sellTriggerReached: +10% of capital, zero capital never triggers', () => {
  const base = { realizedGrossWei: eth('0'), holdingsValueWei: eth('0'), capitalWei: eth('10'), triggerPct: 10 };
  assert.equal(sellTriggerReached({ ...base, holdingsValueWei: eth('10.99') }), false);
  assert.equal(sellTriggerReached({ ...base, holdingsValueWei: eth('11') }), true);
  assert.equal(sellTriggerReached({ ...base, holdingsValueWei: eth('12') }), true);
  // Realized gross counts too: 5 realized + 6 value vs 10 capital = +1 = trigger.
  assert.equal(sellTriggerReached({
    realizedGrossWei: eth('5'), holdingsValueWei: eth('6'),
    capitalWei: eth('10'), triggerPct: 10,
  }), true);
  assert.equal(sellTriggerReached({ ...base, capitalWei: 0n, holdingsValueWei: eth('99') }), false);
});

test('rearmLevels: all levels available again, input untouched', () => {
  const levels = GRID_LEVELS.map((l) => ({ ...l, filled: true }));
  const rearmed = rearmLevels(levels);
  assert.ok(rearmed.every((l) => l.filled === false));
  assert.ok(levels.every((l) => l.filled === true));
  assert.notEqual(rearmed, levels);
});

test('resetGrid: anchor pending again, levels re-armed', () => {
  const state = {
    anchor: { status: 'filled', fillPrice: '0.0005', filledEth: '1.5', atMs: 123 },
    gridLevels: GRID_LEVELS.map((l) => ({ ...l, filled: true })),
  };
  resetGrid(state);
  assert.deepEqual(state.anchor, { status: 'pending', fillPrice: null, filledEth: '0', atMs: null });
  assert.ok(state.gridLevels.every((l) => l.filled === false));
});
