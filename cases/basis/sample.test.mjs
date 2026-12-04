import assert from 'node:assert/strict';
import test from 'node:test';
import { backtest, contracts, createSample } from './site/sample.mjs';

test('all contracts provide a dated synthetic series with consistent basis and two-period changes', () => {
  for (const contract of Object.keys(contracts)) {
    const rows = createSample(contract);
    assert.equal(rows[0].date, '2021-01-04');
    assert.equal(rows.at(-1).date, '2025-12-31');
    assert.ok(rows.length > 1_200);
    assert.equal(rows[1].change, null);
    assert.equal(rows[2].change, rows[2].annual - rows[0].annual);
    assert.ok(Math.abs(rows[2].spread / rows[2].close * 365 / 21 * 100 - rows[2].annual) < 1e-9);
  }
  assert.notDeepEqual(createSample('IH'), createSample('IM'));
});

test('backtest uses the previous record signal and charges all turnover', () => {
  const rows = [{ close: 100, change: 0.5 }, { close: 110, change: -0.6 }, { close: 110, change: 1 }];
  const result = backtest(rows, 0.4, 2);
  assert.deepEqual(result.points[0], [1, 1]);
  assert.equal(result.trades, 2);
  assert.equal(result.position, -1);
  assert.ok(Math.abs(result.equity - (1.1 - 0.0002) * (1 - 0.0004)) < 1e-9);
  assert.ok(Math.abs(result.drawdown + 0.0004) < 1e-9);
});
