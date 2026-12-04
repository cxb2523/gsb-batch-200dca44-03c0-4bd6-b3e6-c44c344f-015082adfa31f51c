export const contracts = {
  IH: { label: '上证 50', start: 3250, drift: 0.00005, phase: 0.8 },
  IF: { label: '沪深 300', start: 4400, drift: 0.00008, phase: 1.6 },
  IC: { label: '中证 500', start: 5300, drift: 0.00013, phase: 2.4 },
  IM: { label: '中证 1000', start: 5800, drift: 0.00016, phase: 3.2 }
};

export function createSample(contract) {
  const { start, drift, phase } = contracts[contract];
  const rows = [];
  let close = start;
  for (let stamp = Date.UTC(2021, 0, 4); stamp <= Date.UTC(2025, 11, 31); stamp += 86_400_000) {
    const date = new Date(stamp);
    if (date.getUTCDay() === 0 || date.getUTCDay() === 6) continue;
    const i = rows.length;
    close *= 1 + drift + 0.008 * Math.sin(i * 2.11 + phase) + 0.003 * Math.cos(i * 0.29 + phase);
    const annual = -1.5 - phase * 0.45 + 2.1 * Math.sin(i * 0.041 + phase) +
      0.8 * Math.sin(i * 0.31 + phase) + 0.4 * Math.cos(i * 1.46);
    rows.push({
      date: date.toISOString().slice(0, 10), close, annual,
      spread: close * (annual / 100) * 21 / 365,
      change: i < 2 ? null : annual - rows[i - 2].annual
    });
  }
  return rows;
}

export function backtest(rows, threshold, costBps) {
  let equity = 1;
  let peak = 1;
  let drawdown = 0;
  let position = 0;
  let trades = 0;
  const points = rows.map((row, index) => {
    if (index > 0) {
      const previous = rows[index - 1];
      const signal = previous.change ?? 0;
      const target = signal >= threshold ? 1 : signal <= -threshold ? -1 : 0;
      const turnover = Math.abs(target - position);
      if (turnover) trades++;
      equity *= 1 + target * (row.close / previous.close - 1) - turnover * costBps / 10_000;
      position = target;
      peak = Math.max(peak, equity);
      drawdown = Math.min(drawdown, equity / peak - 1);
    }
    return [equity, row.close / rows[0].close];
  });
  return { points, equity, drawdown, position, trades };
}
