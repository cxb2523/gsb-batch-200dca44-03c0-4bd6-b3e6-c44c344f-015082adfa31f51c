import { compute } from './signal.mjs';

const families = ['沪深300', '上证50', '中证500', '中证1000', '中证2000', '中证A500', '创业板', '科创', '其他宽基'];
const codes = ['000001', '000300', '000016', '000905', '000852', '399006', '000688'];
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

function weekdays(year, count) {
  const day = new Date(Date.UTC(year, 0, 1));
  const days = [];
  while (days.length < count) {
    if (day.getUTCDay() % 6) days.push(day.toISOString().slice(0, 10));
    day.setUTCDate(day.getUTCDate() + 1);
  }
  return days;
}

function forward(prices, day, window) {
  const end = prices[day + 1 + window];
  return end == null ? null : end / prices[day + 1] - 1;
}

export function createSample() {
  const random = randomFrom(744021);
  const noise = () => random() + random() + random() - 1.5;
  const date = weekdays(2022, 1280);
  const warmup = 150;
  const x = date.slice(warmup);
  const engine = { x, sse_t150: [] };
  const overview = { x, flows: {}, top: [], meta: [] };
  const prices = codes.map((_, index) => [3000 + index * 240]);
  const groups = ['all', 'hj', 'nonhj', ...families];
  const sizes = families.map((_, index) => 125 + (families.length - index) * 50);
  const breakdown = [];
  const totalFlow = [];
  const huijinFlow = [];
  for (const group of groups) engine['fr_' + group] = [];
  for (const family of families) overview.flows[family] = [];

  for (let day = 1; day < date.length; day++) {
    const shock = day % 157 < 4 ? -0.022 : day % 113 < 4 ? 0.019 : 0;
    const market = 0.00015 + 0.004 * Math.sin(day / 46) + 0.02 * noise() + shock;
    prices.forEach((series, index) => {
      series.push(series.at(-1) * (1 + market * (0.8 + index * 0.09) + (index ? 0.009 * noise() : 0)));
    });

    const marketPressure = day % 157 < 4 && day % 2 === 0 ? 0.72 : day % 113 < 4 ? -0.50 : 0;
    const flow = sizes.map(size => (0.3 * noise() - market * 10 + marketPressure) * size / 100);
    const huijin = flow.map((value, index) => value * (0.45 + index * 0.022));
    const totalSize = sum(sizes);
    const sizeHj = sum(sizes.map((size, index) => size * (0.38 + index * 0.014)));
    if (day >= warmup) {
      const dateIndex = day - warmup;
      const familyFlows = Object.fromEntries(families.map((family, index) => [family, flow[index]]));
      const total = sum(flow);
      const hj = sum(huijin);
      const ratios = [total / totalSize, hj / sizeHj, (total - hj) / (totalSize - sizeHj),
        ...flow.map((value, index) => value / sizes[index])];
      groups.forEach((group, index) => engine['fr_' + group].push(dateIndex ? 100 * ratios[index] : null));
      families.forEach((family, index) => overview.flows[family].push(flow[index]));
      breakdown.push(familyFlows);
      totalFlow.push(total);
      huijinFlow.push(hj);
      engine.sse_t150.push(prices[0][day] / prices[0][day - 150] - 1);
    }
    for (const [index, size] of sizes.entries()) sizes[index] = size * (1 + market) + flow[index];
  }

  codes.forEach((code, index) => { engine['idx_' + code] = prices[index].slice(warmup); });
  overview.sse = engine.idx_000001;
  overview.meta = families.flatMap((family, i) => [0, 1].map((fund, index) => ({
    code: 'SIM-' + String(2 * i + fund + 1).padStart(2, '0'),
    name: family + '样例 ETF ' + (fund ? 'B' : 'A'),
    family, track: family, huijin: !fund, inception: x[0],
    aum_last: sizes[i] * (index ? 0.62 - i * 0.014 : 0.38 + i * 0.014)
  })));
  const byFlow = x.map((_, index) => index).sort((a, b) => totalFlow[b] - totalFlow[a]);
  overview.top = [...byFlow.slice(0, 20), ...byFlow.slice(-20).reverse()].map(day => ({
    date: x[day], flow: totalFlow[day], hj: huijinFlow[day], fam: breakdown[day],
    ret1: day ? overview.sse[day] / overview.sse[day - 1] - 1 : null,
    f5: forward(overview.sse, day, 5), f20: forward(overview.sse, day, 20), f60: forward(overview.sse, day, 60)
  }));
  return { engine, overview };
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

export function analyzeSample(engine) {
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
  const replicate = {}, control = {}, source = {}, price_split = {}, paths = {};
  const accumulated = [0];
  for (const flow of engine.fr_all) accumulated.push(accumulated.at(-1) + (flow ?? 0));
  const k = Array.from({ length: 81 }, (_, i) => i - 20);
  for (const mode of modes) {
    const label = mode === 'full' ? '全样本' : '扩展窗口';
    const baseline = signals(mode);
    const price = signals(mode, 'price');
    replicate[mode] = group(baseline);
    for (const cal of ['dev', 'flow', 'price']) control[cal + '|' + mode] = group(signals(mode, cal));
    for (const flow of ['all', 'hj', 'nonhj']) source[flow + '|' + mode] = group(signals(mode, 'dev', flow));

    price_split[mode] = eventDays(price, 'buy').map(day => ({
      date: x[day],
      confirmed: baseline.buy.slice(0, day + 1).some((signal, index) => signal &&
        Date.parse(x[day]) - Date.parse(x[index]) <= 10 * 86400000),
      R5: price.R[day], F5: price.F[day],
      f5: forward(prices, day, 5), f20: forward(prices, day, 20), f60: forward(prices, day, 60)
    }));

    for (const [name, result, side] of [['背离买入', baseline, 'buy'], ['纯价格大跌', price, 'buy'],
      ['背离卖出（保留）', baseline, 'sell_keep'], ['纯价格大涨', price, 'sell_keep']]) {
      const days = eventDays(result, side).filter(day => day >= 20 && day + 60 < x.length);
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
  return { replicate, control, source, price_split, paths };
}
