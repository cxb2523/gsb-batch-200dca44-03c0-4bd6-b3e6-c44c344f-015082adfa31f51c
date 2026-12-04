import { etfCategories, indexInstruments, vixInstruments } from './templates.js';

const number = value => Number.isFinite(value) ? value : null;
const code = value => typeof value === 'string' && /^[a-z0-9_]+$/i.test(value) ? value : null;

export function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function checkDates(dates) {
  if (!Array.isArray(dates) || !dates.length ||
      dates.some((date, index) => !isDate(date) || (index > 0 && date <= dates[index - 1]))) {
    throw new Error('日期须为按升序排列的唯一交易日');
  }
}

function checkSeries(values, dates) {
  if (!Array.isArray(values) || values.length !== dates.length ||
      values.some(value => value !== null && !Number.isFinite(value))) {
    throw new Error('序列长度或数值格式有误');
  }
}

export function adaptIndex(snapshot) {
  checkDates(snapshot.calendar);
  return indexInstruments.flatMap(identity => {
    const series = snapshot.series.find(item => item.id === identity.id);
    if (!series) return [];
    if (series.symbol !== identity.symbol) throw new Error(`指数代码有误（${identity.id}）`);
    checkDates(series.records.map(row => row.date));
    const closes = new Map(series.records.map(row => [row.date, row.close]));
    const values = snapshot.calendar.map(date => closes.get(date) > 0 ? number(closes.get(date)) : null);
    const first = values.findIndex(value => value !== null);
    const last = values.findLastIndex(value => value !== null);
    if (first < 0) return [];
    const rows = snapshot.calendar.slice(first, last + 1).map((date, offset) => {
      const index = first + offset;
      const close = values[index];
      const previous = values[index - 1];
      const dailyReturn = close !== null && previous > 0 ? (close / previous - 1) * 100 : null;
      return { date, close, return: dailyReturn, warnings: close === null ? { close: ['price_missing'] } : {} };
    });
    return [{ ...identity, rows }];
  });
}

export function adaptEtf(snapshot) {
  const { broad, history } = snapshot;
  checkDates(broad.dates);
  checkDates(history.dates);
  checkSeries(broad.total, broad.dates);
  checkSeries(history.idx, history.dates);
  if (!isDate(snapshot.latest_flow_date)) throw new Error('ETF 资金归属日格式有误');
  const indexByDate = new Map(history.dates.map((date, index) => [date, history.idx[index]]));
  const cutoff = snapshot.latest_flow_date;
  const groups = [{ id: 'all', label: '全部宽基', values: broad.total }];
  for (const [id, label] of Object.entries(etfCategories)) {
    if (!broad.cats.includes(label)) continue;
    checkSeries(broad.series[label], broad.dates);
    groups.push({ id, label, values: broad.series[label] });
  }
  return groups.map(({ id, label, values }) => ({
    id, label, rows: broad.dates.flatMap((date, index) => date > cutoff ? [] : [{
      date, flow: values[index], index: indexByDate.get(date) ?? null,
      warnings: values[index] === null ? { flow: ['flow_incomplete'] } : {}
    }])
  }));
}

function vixValue(row) {
  const usable = row?.status === 'ok' ||
    (row?.status === 'provided_value' && row.vixSource === 'user_query_excerpt');
  return usable ? number(row.vix) : null;
}

export function adaptVix(snapshot) {
  checkDates(snapshot.calendar);
  if (!isDate(snapshot.minDate) || !isDate(snapshot.asOf)) throw new Error('VIX 快照观察日期有误');
  const dates = snapshot.calendar.filter(date => date >= snapshot.minDate && date <= snapshot.asOf);
  return vixInstruments.map(instrument => {
    const series = snapshot.series.find(item => item.id === instrument.id);
    const fund = snapshot.etfs.find(item => item.id === instrument.id);
    if (series?.symbol !== instrument.symbol || fund?.symbol !== instrument.relatedSymbol ||
        fund.priceBasis !== 'forward') throw new Error(`VIX 标的关联或价格口径有误（${instrument.id}）`);
    checkDates(series.records.map(row => row.date));
    checkDates(fund.records.map(row => row.date));
    const indexByDate = new Map(series.records.map(row => [row.date, row]));
    const fundByDate = new Map(fund.records.map(row => [row.date, row]));
    return {
      ...instrument,
      rows: dates.map(date => {
        const index = indexByDate.get(date);
        const etf = fundByDate.get(date);
        const vix = vixValue(index);
        // The observation board plots supplied estimates, including flagged estimates.
        const flow = number(etf?.netFlow);
        const coverage = typeof index?.warning === 'string' ? index.warning.split(';').map(code).filter(Boolean) : [];
        const flags = Array.isArray(etf?.qualityFlags) ? etf.qualityFlags.map(code).filter(Boolean) : [];
        return {
          date, vix, price: number(etf?.close), flow,
          warnings: {
            vix: [...coverage, ...(vix === null ? [code(index?.status) ?? 'missing_source'] : [])],
            price: flags.filter(flag => ['price_jump', 'price_missing'].includes(flag)),
            flow: [...flags.filter(flag => ['share_jump', 'flow_spike'].includes(flag)),
              ...(etf?.flowStatus && etf.flowStatus !== 'ok' ? [code(etf.flowStatus)].filter(Boolean) : [])]
          }
        };
      })
    };
  });
}

export function adaptOhlc(rows) {
  checkDates(rows.map(row => row.date));
  return [{
    id: 'demo-etf', label: '样例 ETF',
    rows: rows.map(({ date, open, close, low, high }) => {
      if (![open, close, low, high].every(Number.isFinite) ||
          low > Math.min(open, close) || high < Math.max(open, close)) {
        throw new Error('OHLC 开高低收有误');
      }
      return { date, ohlc: [open, close, low, high], warnings: {} };
    })
  }];
}
