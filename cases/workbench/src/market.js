import { isDate } from './adapters.js';

const finite = Number.isFinite;
const sum = values => values.reduce((result, value) => result + value, 0);
const round = value => finite(value) ? Number(value.toFixed(8)) : null;

export const marketPeriods = ['day', 'week', 'month'];
export const marketNames = {
  '600519.SH': ['贵州茅台', 'A股', 'CNY', '股'], '000300.SH': ['沪深300', '指数', '点', '股'],
  '510300.SH': ['沪深300ETF', 'ETF', 'CNY', '份'], '00700.HK': ['腾讯控股', '港股', 'HKD', '股'],
  'AAPL.US': ['苹果', '美股', 'USD', '股'], 'IF2612.CFE': ['沪深300股指期货', '期货', '点', '手'],
  '113052.SH': ['兴业转债', '可转债', 'CNY', '张'], 'USD/CNY': ['美元兑人民币', '外汇', 'CNY/USD', '']
};

function number(value) {
  if (value === null || value === undefined || value === '') return null;
  return typeof value === 'number' || typeof value === 'string' ? round(Number(value)) : null;
}

function tradingDate(raw, timezone) {
  if (isDate(raw.date)) return raw.date;
  if (!Number.isSafeInteger(raw.ts_millis) || raw.ts_millis < 1e11) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(raw.ts_millis);
  const get = type => parts.find(part => part.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function marketSnapshot(input) {
  if (!Array.isArray(input?.instruments)) throw new Error('行情快照须包含 instruments');
  const seen = new Set();
  return input.instruments.map(item => {
    if (typeof item?.symbol !== 'string' || !/^[A-Z0-9._/-]{1,28}$/.test(item.symbol) ||
        typeof item.label !== 'string' || !item.label.trim() || !Array.isArray(item.rows) || seen.has(item.symbol)) {
      throw new Error('行情标的、名称或行格式有误');
    }
    const { symbol, label, rows, assetClass = '行情', priceUnit = 'CNY', volumeUnit = '股', amountUnit = priceUnit === '点' ? 'CNY' : priceUnit,
      adjustment = 'none', timezone = 'Asia/Shanghai' } = item;
    if (!['none', 'forward', 'backward'].includes(adjustment) ||
        [assetClass, priceUnit, volumeUnit, amountUnit].some(value => typeof value !== 'string' || value.length > 16)) {
      throw new Error(`行情单位或复权参数有误（${symbol}）`);
    }
    seen.add(symbol);
    const points = rows.map(raw => {
      const date = tradingDate(raw, timezone);
      const [open, close, low, high] = ['open', 'close', 'low', 'high'].map(key => number(raw[key]));
      const valid = [open, close, low, high].every(finite) && low <= Math.min(open, close) && high >= Math.max(open, close);
      if (!date || !valid) throw new Error(`无效行情记录（${symbol}）`);
      const volume = number(raw.volume);
      const amount = number(raw.turnover ?? raw.amount);
      return { date, ohlc: [open, close, low, high], volume: volume >= 0 ? volume : null, amount: amount >= 0 ? amount : null };
    }).sort((a, b) => a.date.localeCompare(b.date));
    if (points.some((row, i) => i > 0 && row.date === points[i - 1].date)) throw new Error(`行情日期重复（${symbol}）`);
    return {
      id: symbol, symbol, label, assetClass, adjustment, units: {
        ohlc: priceUnit, close: priceUnit, sma20: priceUnit, ema20: priceUnit, upper: priceUnit,
        lower: priceUnit, macd: priceUnit, signal: priceUnit, histogram: priceUnit, atr14: priceUnit,
        volume: volumeUnit || '数量', amount: amountUnit, vwap: priceUnit
      },
      hasComparableVolume: ['A股', 'ETF', '港股', '美股'].includes(assetClass) &&
        ['股', '份'].includes(volumeUnit) && amountUnit === priceUnit,
      rows: points
    };
  });
}

function periodKey(date, period) {
  if (period === 'month') return date.slice(0, 7);
  const day = new Date(date);
  day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7);
  return day.toISOString().slice(0, 10);
}

function aggregate(rows, period) {
  if (period === 'day') return rows;
  const groups = new Map();
  for (const row of rows) {
    const key = periodKey(row.date, period);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const total = (group, key) => group.every(row => finite(row[key])) ? sum(group.map(row => row[key])) : null;
  return [...groups.values()].map(group => ({
    date: group.at(-1).date,
    ohlc: [group[0].ohlc[0], group.at(-1).ohlc[1],
      Math.min(...group.map(row => row.ohlc[2])), Math.max(...group.map(row => row.ohlc[3]))],
    volume: total(group, 'volume'), amount: total(group, 'amount')
  }));
}

function ema(values, size) {
  let previous = null;
  const alpha = 2 / (size + 1);
  const window = [];
  return values.map(value => {
    if (!finite(value)) return null;
    if (previous === null) {
      window.push(value);
      if (window.length < size) return null;
      previous = sum(window) / size;
    } else previous += (value - previous) * alpha;
    return previous;
  });
}

function wilders(values, size) {
  let previous = null;
  const seed = [];
  return values.map(value => {
    if (!finite(value)) return null;
    if (previous === null) {
      seed.push(value);
      if (seed.length < size) return null;
      previous = sum(seed) / size;
    } else previous = (previous * (size - 1) + value) / size;
    return previous;
  });
}

export function marketRows(source, period, end, hasComparableVolume) {
  const bars = aggregate(source.filter(row => row.date <= end), period);
  const closes = bars.map(row => row.ohlc[1]);
  const changes = closes.map((close, i) => i ? close - closes[i - 1] : null);
  const gains = wilders(changes.map(change => change === null ? null : Math.max(0, change)), 14);
  const losses = wilders(changes.map(change => change === null ? null : Math.max(0, -change)), 14);
  const ranges = bars.map(({ ohlc: [, , low, high] }, i) => i
    ? Math.max(high - low, Math.abs(high - closes[i - 1]), Math.abs(low - closes[i - 1])) : high - low);
  const atr = wilders(ranges, 14);
  const fast = ema(closes, 12);
  const slow = ema(closes, 26);
  const ema20 = ema(closes, 20);
  const dif = fast.map((value, i) => slow[i] === null ? null : value - slow[i]);
  const signal = ema(dif, 9);
  let k = 50, d = 50;
  return bars.map((row, i) => {
    const close = closes[i];
    const window = closes.slice(Math.max(0, i - 19), i + 1);
    const average = window.length === 20 ? sum(window) / 20 : null;
    const deviation = average === null ? null : Math.sqrt(sum(window.map(value => (value - average) ** 2)) / 20);
    const previous = closes[i - 1];
    const kdj = i >= 8;
    if (kdj) {
      const range = bars.slice(i - 8, i + 1);
      const low = Math.min(...range.map(item => item.ohlc[2]));
      const high = Math.max(...range.map(item => item.ohlc[3]));
      const rsv = high === low ? 50 : (close - low) / (high - low) * 100;
      k = (2 * k + rsv) / 3;
      d = (2 * d + k) / 3;
    }
    return { ...row, close,
      return: previous ? round((close / previous - 1) * 100) : null,
      sma20: round(average), ema20: round(ema20[i]),
      upper: average === null ? null : round(average + 2 * deviation),
      lower: average === null ? null : round(average - 2 * deviation),
      macd: round(dif[i]), signal: round(signal[i]),
      histogram: signal[i] === null ? null : round(dif[i] - signal[i]),
      rsi14: gains[i] === null ? null : losses[i] === 0 ? (gains[i] === 0 ? 50 : 100)
        : round(100 - 100 / (1 + gains[i] / losses[i])),
      kdj_k: kdj ? round(k) : null, kdj_d: kdj ? round(d) : null, kdj_j: kdj ? round(3 * k - 2 * d) : null,
      vwap: hasComparableVolume && row.volume > 0 && finite(row.amount) ? round(row.amount / row.volume) : null,
      atr14: round(atr[i]), warnings: {}
    };
  });
}
