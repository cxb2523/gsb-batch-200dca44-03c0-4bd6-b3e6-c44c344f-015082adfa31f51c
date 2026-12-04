import { compute } from './signal.mjs';

const horizons = [5, 10, 20, 60];
const modes = ['full', 'expanding'];
const sides = ['buy', 'sell_keep', 'sell_cancel'];
const sum = values => values.reduce((total, value) => total + value, 0);
const mean = values => values.length ? sum(values) / values.length : null;
const quantile = (sorted, fraction) => {
  const offset = (sorted.length - 1) * fraction;
  const left = Math.floor(offset);
  return sorted[left] + (sorted[Math.ceil(offset)] - sorted[left]) * (offset - left);
};

function randomFrom(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

function forward(prices, day, window) {
  const end = prices[day + 1 + window];
  const start = prices[day + 1];
  return start > 0 && end > 0 ? end / start - 1 : null;
}

function eventDays(result, side) {
  const raw = side === 'buy' ? result.buy : result.sell;
  const allowed = side === 'buy' ? raw : side === 'sell_keep' ? result.keep : result.cancel;
  const clusters = side === 'buy' ? result.B.cid : result.S.cid;
  const events = [];
  let previousCluster = 0;
  raw.forEach((signal, day) => {
    if (!signal || clusters[day] === previousCluster) return;
    previousCluster = clusters[day];
    if (allowed[day]) events.push(day);
  });
  return events;
}

export function analyzeMarket(engine) {
  const { x, idx_000001: prices } = engine;
  const random = randomFrom(230818);
  const baselines = Object.fromEntries(horizons.map(window => [window,
    x.map((_, day) => forward(prices, day, window)).filter(value => value !== null)]));
  const results = new Map();
  function signals(mode, cal = 'dev', flow = 'all') {
    const key = [mode, cal, flow].join('/');
    if (!results.has(key)) {
      results.set(key, compute(engine, { idx: '000001', mode, cal, flow, w: 5, q: 0.025, L: 5, trend: true, sign: true }));
    }
    return results.get(key);
  }

  function stats(events) {
    const values = { n: events.length, dates: events.map(day => x[day]) };
    for (const window of horizons) {
      const base = baselines[window];
      const returns = events.map(day => forward(prices, day, window)).filter(value => value !== null);
      const average = mean(returns);
      let above = 0, below = 0;
      const runs = returns.length > 1 ? 2000 : 0;
      for (let i = 0; i < runs; i++) {
        let sample = 0;
        for (let j = 0; j < returns.length; j++) sample += base[Math.floor(random() * base.length)];
        if (sample / returns.length >= average) above++;
        if (sample / returns.length <= average) below++;
      }
      values[window] = {
        n: returns.length,
        excess: average === null ? null : average - mean(base),
        win: mean(returns.map(value => Number(value > 0))),
        p_boot: runs ? above / runs : null,
        p_low: runs ? below / runs : null
      };
    }
    return values;
  }
  const group = result => Object.fromEntries(sides.map(side => [side, stats(eventDays(result, side))]));
  const replicate = {}, control = {}, price_split = {}, paths = {};
  const accumulated = [0];
  for (const flow of engine.fr_all) accumulated.push(accumulated.at(-1) + (flow ?? 0));
  const k = Array.from({ length: 81 }, (_, i) => i - 20);
  for (const mode of modes) {
    const label = mode === 'full' ? '全样本' : '扩展窗口';
    const baseline = signals(mode);
    const price = signals(mode, 'price');
    replicate[mode] = group(baseline);
    for (const cal of ['dev', 'flow', 'price']) control[cal + '|' + mode] = group(signals(mode, cal));

    price_split[mode] = eventDays(price, 'buy').map(day => {
      let first = day;
      while (first > 0 && Date.parse(x[day]) - Date.parse(x[first - 1]) <= 10 * 86400000) first--;
      const confirmed = baseline.buy.slice(first, day + 1).some(Boolean);
      const known = baseline.pc.slice(first, day + 1).every(Number.isFinite);
      return {
        date: x[day], confirmed: confirmed ? true : known ? false : null,
        R5: price.R[day], F5: price.F[day],
        f5: forward(prices, day, 5), f20: forward(prices, day, 20), f60: forward(prices, day, 60)
      };
    });

    for (const [name, result, side] of [['背离买入', baseline, 'buy'], ['纯价格大跌', price, 'buy'],
      ['背离卖出（保留）', baseline, 'sell_keep'], ['纯价格大涨', price, 'sell_keep']]) {
      const days = eventDays(result, side).filter(day => day >= 20 && day + 60 < x.length &&
        prices.slice(day - 20, day + 61).every(Number.isFinite) &&
        engine.fr_all.slice(day - 19, day + 61).every(Number.isFinite));
      if (!days.length) continue;
      const returns = k.map(offset => days.map(day => Math.log(prices[day + offset] / prices[day]) * 100)
        .sort((a, b) => a - b));
      paths[name + ' · ' + label] = {
        k, n: days.length, ret: returns.map(mean),
        ret_lo: returns.map(row => quantile(row, 0.25)), ret_hi: returns.map(row => quantile(row, 0.75)),
        flow: k.map(offset => mean(days.map(day => accumulated[day + offset + 1] - accumulated[day + 1])))
      };
    }
  }
  return { replicate, control, price_split, paths };
}
