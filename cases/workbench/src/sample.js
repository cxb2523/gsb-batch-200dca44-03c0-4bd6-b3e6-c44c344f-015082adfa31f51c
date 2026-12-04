import { etfCategories, indexInstruments, vixInstruments } from './templates.js';
import { marketNames } from './market.js';

const dates = Array.from({ length: 365 }, (_, index) => new Date(Date.UTC(2025, 0, index + 1)))
  .filter(date => ![0, 6].includes(date.getUTCDay()))
  .map(date => date.toISOString().slice(0, 10));

const rounded = value => Number(value.toFixed(3));
const closeAt = (index, offset) => 2.25 + offset * .3 + index * .006 +
  Math.sin(index / 10 + offset) * .11 + Math.sin(index / 3) * .035;
const shClose = i => rounded(3120 + i * 1.25 + Math.sin(i / 13) * 110 + Math.cos(i / 4) * 26);
const monthEnds = [
  '2025-01-31', '2025-02-28', '2025-03-31', '2025-04-30', '2025-05-31', '2025-06-30',
  '2025-07-31', '2025-08-31', '2025-09-30', '2025-10-31', '2025-11-30', '2025-12-31'
];
const quarters = monthEnds.filter((_, i) => i % 3 === 2);
const exampleSeries = (id, label, unit, frequency, periods, value) => ({
  id, label, unit, frequency, metric: 'value',
  rows: periods.map((date, i) => ({ date, value: rounded(value(i)) }))
});

export function sampleInputs() {
  const categories = Object.values(etfCategories);
  const series = Object.fromEntries(categories.map((name, offset) => [name, dates.map((_, index) => {
    const pulse = Math.sin(index / 2.2 + offset / 2) + .5 * Math.cos(index / 8 + offset);
    const market = 3.7 * Math.sin(index / 5.5) + 2.4 * Math.cos(index / 17);
    return index === 177 && offset === 0 ? null : rounded(market + pulse * (4 + offset / 3) + 1.3);
  })]));
  const total = dates.map((_, index) => {
    const values = categories.map(name => series[name][index]);
    return values.includes(null) ? null : rounded(values.reduce((sum, value) => sum + value, 0));
  });
  return {
    market: {
      instruments: Object.entries(marketNames).map(([symbol, [label, assetClass, priceUnit, volumeUnit]], offset) => ({
        symbol, label, assetClass, priceUnit, volumeUnit,
        rows: dates.map((date, i) => {
          const base = [1400, 3750, 4, 320, 180, 3800, 120, 7.1][offset];
          const close = rounded(base * (1 + i * .00027 + .085 * Math.sin(i / 15 + offset) + .015 * Math.sin(i * .73)));
          const open = rounded(close * (1 + Math.sin(i * .82 + offset) * .013));
          const volume = volumeUnit ? Math.round(1300000 * (2 + Math.sin(i * .71))) : null;
          return { date, open, close, high: rounded(Math.max(open, close) * 1.006),
            low: rounded(Math.min(open, close) * .993), volume, turnover: volume ? rounded(volume * close) : null };
        })
      }))
    },
    fundamental: { instruments: [
      exampleSeries('revenue', '贵州茅台 · 营业收入（累计）', '亿元', 'quarter', quarters, i => 410 * (i + 1)),
      exampleSeries('profit', '贵州茅台 · 归母净利润（累计）', '亿元', 'quarter', quarters, i => 201 * (i + 1)),
      exampleSeries('pe', '沪深300 · 市盈率（TTM）', '倍', 'day', dates, i => 12 + i * .004 + Math.sin(i / 20))
    ] },
    macro: { instruments: [
      exampleSeries('cn-cpi', '中国 CPI 同比', '%', 'month', monthEnds, i => .6 * Math.sin(i / 2)),
      exampleSeries('cn-pmi', '中国制造业 PMI', '点', 'month', monthEnds, i => 49.5 + Math.sin(i / 2)),
      exampleSeries('cn-gdp', '中国 GDP 同比', '%', 'quarter', quarters, i => 4.7 + i * .16)
    ] },
    fund: { instruments: [exampleSeries('nav-demo', '公募基金 · 单位净值样例', 'CNY', 'day', dates, i => closeAt(i, 0) / 2)] },
    rates: { instruments: [
      exampleSeries('gov-10y', '中国国债收益率 · 10 年', '%', 'day', dates, i => 1.85 - .0009 * i + Math.sin(i / 21) * .06),
      exampleSeries('gov-2y', '中国国债收益率 · 2 年', '%', 'day', dates, i => 1.55 - .0011 * i + Math.sin(i / 19) * .05),
      exampleSeries('lpr-1y', '中国 LPR · 1 年', '%', 'month', monthEnds, i => i < 5 ? 3.1 : 3)
    ] },
    index: {
      calendar: dates,
      series: indexInstruments.map(({ id, symbol }, offset) => ({
        id, symbol,
        records: dates.map((date, i) => ({
          date, close: id === 'sh' ? shClose(i)
            : rounded((2050 + offset * 540) * (1 + i * (.00035 + offset * .00003) + .065 * Math.sin(i / 19 + offset)))
        }))
      }))
    },
    etf: {
      latest_flow_date: dates.at(-1),
      broad: { dates, cats: categories, total, series },
      history: { dates, idx: dates.map((_, i) => shClose(i)) }
    },
    vix: {
      calendar: dates, minDate: dates[0], asOf: dates.at(-1),
      series: vixInstruments.map(({ id, symbol }, offset) => ({
        id, symbol, records: dates.map((date, i) => ({
          date, vix: i === 195 ? null : rounded(19 + Math.sin(i / 11 + offset) * 4 + Math.cos(i / 4) * 2),
          status: i === 195 ? 'missing_source' : 'ok',
          warning: i === 202 ? 'single_expiry_extrapolated' : null
        }))
      })),
      etfs: vixInstruments.map(({ id, relatedSymbol }, offset) => ({
        id, symbol: relatedSymbol, priceBasis: 'forward',
        records: dates.map((date, i) => ({
          date, close: rounded(closeAt(i, offset)),
          netFlow: i === 213 ? null : rounded(Math.sin(i / 2 + offset) * 8 + Math.cos(i / 5) * 4),
          flowStatus: i === 213 ? 'share_missing' : 'ok'
        }))
      }))
    },
    ohlc: dates.map((date, i) => {
      const close = rounded(closeAt(i, 4));
      const open = rounded(closeAt(i - 1, 4) + Math.sin(i * 2) * .055);
      return { date, open, close, high: rounded(Math.max(open, close) + .02 + (i % 7) * .006),
        low: rounded(Math.min(open, close) - .018 - (i % 5) * .006) };
    })
  };
}
