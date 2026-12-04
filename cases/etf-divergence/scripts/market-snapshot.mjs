import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chinaDate, dateISO, fundDaily } from '../../etf/src/server/model.js';
import { fundStartDate } from '../../etf/src/assets/flow-math.js';

export const indexes = ['000001.SH', '000300.SH', '000016.SH', '000905.SH', '000852.SH', '399006.SZ', '000688.SH'];
export const familyByIndex = {
  '000300': '沪深300', '000016': '上证50', '000905': '中证500', '000852': '中证1000',
  '932000': '中证2000', '399006': '创业板', '399673': '创业板', '000688': '科创',
  '000698': '科创', '000510': '中证A500', '000010': '其他宽基', '000001': '其他宽基',
  '000906': '其他宽基', '930050': '其他宽基', '399330': '其他宽基'
};
const families = [...new Set(Object.values(familyByIndex))];
function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}
const isValue = value => typeof value === 'number' && Number.isFinite(value);
const optionalReal = value => value === null || isValue(value);
const fundSymbol = value => /^[0-9]{6}\.(SH|SZ)$/.test(value);
const sum = values => values.reduce((total, value) => total + value, 0);
const dayClose = row => chinaDate(Number(row.ts_millis));
const pcfTools = ['ft_v2_etf_pre_single', 'ft_v1_etf_pcf_etf_pcf_download'];
const toolNames = ['ft_v2_etf_share', 'ft_v2_etf_net_value', 'ft_v1_index_candlesticks'];

function uniqueByDate(rows, key, value, label) {
  if (!Array.isArray(rows) || !rows.length) throw new Error('Missing ' + label);
  const result = new Map();
  for (const row of rows) {
    const date = key(row);
    if (!isDate(date) || !isValue(Number(value(row))) || Number(value(row)) <= 0) {
      throw new Error('Invalid ' + label + ' observation');
    }
    const previous = result.get(date);
    if (previous && Number(value(previous)) !== Number(value(row))) {
      throw new Error('Conflicting ' + label + ' records on ' + date);
    }
    result.set(date, row);
  }
  return result;
}

export async function readMarketArchive(directory, options = {}) {
  const hash = createHash('sha256');
  async function load(name) {
    const bytes = await readFile(join(directory, name));
    hash.update(name + '\n').update(bytes);
    return JSON.parse(bytes);
  }
  const universe = await load('universe.json');
  const files = {};
  for (const row of universe) {
    if (!fundSymbol(row.symbol) || !isDate(row.inception) || !familyByIndex[row.track] || files[row.symbol]) {
      throw new Error('Invalid or duplicate research universe member');
    }
    const code = row.symbol.slice(0, 6);
    files[row.symbol] = { shares: await load('share/' + code + '.json'), navs: await load('nav/' + code + '.json') };
  }
  const market = {};
  for (const symbol of indexes) market[symbol] = await load('index/' + symbol.slice(0, 6) + '.json');
  return assembleSnapshot({ universe, files, market, options, digest: hash.digest('hex') });
}

function assembleSnapshot({ universe, files, market, options, digest }) {
  const indexMaps = {};
  for (const symbol of indexes) {
    indexMaps[symbol] = uniqueByDate(market[symbol], dayClose, row => row.close, symbol + ' index');
  }
  // The ChiNext index had the longest coverage in the supplied market archive.
  const calendar = [...indexMaps['399006.SZ'].keys()].sort();
  const nextShareDay = options.nextShareDay;
  if (nextShareDay && (!isDate(nextShareDay) || nextShareDay <= calendar.at(-1))) throw Error('Invalid next trading date for Shenzhen share attribution');
  const shareCalendar = nextShareDay ? [...calendar,nextShareDay] : calendar;
  const x = calendar.slice(1);
  const daily = new Map();
  const startByFund = new Map();
  const meta = universe.map(fund => {
    const { shares, navs } = files[fund.symbol];
    const regularShares = shares.filter(row => row.statistics_period === '日' && Number(row.fund_share) > 0);
    const regularNav = navs.filter(row => Number(row.unit_nav) > 0);
    const quotedShares = uniqueByDate(regularShares, row => dateISO(row.trade_date), row => row.fund_share, fund.symbol + ' shares');
    const quotedNav = uniqueByDate(regularNav, row => dateISO(row.nav_date), row => row.unit_nav, fund.symbol + ' NAV');
    const config = { symbol: fund.symbol, inception_date: fund.inception, listed_date: fund.listed_date };
    startByFund.set(fund.symbol, fundStartDate(config));
    const rows = fundDaily(config, [...quotedShares.values()], [...quotedNav.values()], shareCalendar);
    daily.set(fund.symbol, rows);
    return { code: fund.symbol, name: fund.name, family: familyByIndex[fund.track], track: fund.track_name,
      inception: fund.inception, aum_last: null, aum_date: null };
  });

  const overview = { x, flows: {}, total: [], coverage: { valid: [], expected: [] }, topIn: [], topOut: [], meta };
  const engine = { x, sse_t150: [] };
  const members = new Map(families.map(family => [family, meta.filter(fund => fund.family === family)]));
  members.set('all', meta);
  for (const group of members.keys()) engine['fr_' + group] = [];
  for (const family of families) overview.flows[family] = [];
  for (const symbol of indexes) {
    const rows = indexMaps[symbol];
    engine['idx_' + symbol.slice(0, 6)] = x.map(date => rows.has(date) ? Number(rows.get(date).close) : null);
  }
  const prices = overview.sse = engine.idx_000001;
  for (const [i, date] of x.entries()) {
    const previous = calendar[i];
    const priorIndex = i >= 149 ? Number(indexMaps['000001.SH'].get(calendar[i - 149])?.close) : null;
    engine.sse_t150.push(priorIndex > 0 && prices[i] !== null ? prices[i] / priorIndex - 1 : null);
    for (const [group, funds] of members) {
      const eligible = funds.filter(fund => date >= startByFund.get(fund.code));
      const records = eligible.map(fund => daily.get(fund.code));
      const flows = records.map(rows => rows[date]?.flow ?? null);
      const valid = flows.filter(isValue).length;
      const total = eligible.length && valid === eligible.length ? sum(flows) : null;
      const previousAum = records.map(rows => aum(rows[previous]));
      const denominator = previousAum.length && previousAum.every(isValue) ? sum(previousAum) : null;
      engine['fr_' + group].push(total !== null && denominator > 0 ? total / denominator * 100 : null);
      if (group === 'all') {
        overview.total.push(total);
        overview.coverage.valid.push(valid);
        overview.coverage.expected.push(eligible.length);
      } else {
        overview.flows[group].push(total);
      }
    }
    for (const fund of meta) {
      const value = aum(daily.get(fund.code)[date]);
      if (value !== null) {
        fund.aum_last = value;
        fund.aum_date = date;
      }
    }
  }
  const complete = overview.total.flatMap((value, i) => value === null ? [] : [i]);
  const marketDate = x[prices.findLastIndex(isValue)];
  const flowDate = x[complete.at(-1)];
  const source = {
    provider: 'FtShare', kind: options.kind ?? 'archive', digest, tools: toolNames,
    reportedStart: x[0], marketDate, flowDate, fundCount: meta.length,
    completeDays: complete.length, observedDays: x.length
  };
  if (Object.values(files).some(({navs}) => navs.some(r => r.filename && /^[a-f0-9]{64}$/.test(r.sha256) &&
      r.source === 'FtShare ft_v2_etf_pre_single + ft_v1_etf_pcf_etf_pcf_download'))) source.tools = [...toolNames, ...pcfTools];
  if (options.retrievedAt) source.retrievedAt = options.retrievedAt;
  if (options.refreshWindow) source.refreshWindow = options.refreshWindow;
  function describe(i) {
    const ret = window => prices[i + 1 + window] > 0 && prices[i + 1] > 0 ? prices[i + 1 + window] / prices[i + 1] - 1 : null;
    return { date: x[i], flow: overview.total[i], ret1: prices[i - 1] > 0 && prices[i] > 0 ? prices[i] / prices[i - 1] - 1 : null,
      f5: ret(5), f20: ret(20), f60: ret(60),
      fam: Object.fromEntries(families.map(family => [family, overview.flows[family][i]])) };
  }
  overview.topIn = complete.filter(i => overview.total[i] > 0).sort((a, b) => overview.total[b] - overview.total[a]).slice(0, 20).map(describe);
  overview.topOut = complete.filter(i => overview.total[i] < 0).sort((a, b) => overview.total[a] - overview.total[b]).slice(0, 20).map(describe);
  return validateMarketSnapshot({ schema: 1, source, engine, overview });
}

function aum(row) {
  if (!(Number(row?.shares) > 0 && Number(row?.nav) > 0)) return null;
  return Number(row.shares) * Number(row.nav) / 1e8;
}

export function validateMarketSnapshot(snapshot) {
  const { schema, source, engine, overview } = snapshot ?? {};
  if (schema !== 1 || source?.provider !== 'FtShare' || !['archive', 'api'].includes(source.kind) ||
      !/^[a-f0-9]{64}$/.test(source.digest) || !isDate(source.marketDate) || !isDate(source.flowDate) ||
      source.flowDate > source.marketDate || !Array.isArray(overview?.meta) ||
      overview.meta.length !== source.fundCount || !overview.meta.length ||
      overview.meta.some(fund => !fundSymbol(fund.code)) || new Set(overview.meta.map(fund => fund.code)).size !== source.fundCount) {
    throw new Error('FtShare source, dates or research universe not validated');
  }
  const dates = engine?.x;
  if (!Array.isArray(dates) || !dates.length || dates.some((date, i) => !isDate(date) || i && date <= dates[i - 1]) ||
      source.reportedStart !== dates[0] || source.observedDays !== dates.length) {
    throw new Error('Invalid FtShare trading date sequence');
  }
  const indexKeys = indexes.map(symbol => 'idx_' + symbol.slice(0, 6));
  const flowKeys = ['all', ...families].map(group => 'fr_' + group);
  const series = [overview.total, overview.sse, engine.sse_t150,
    ...indexKeys.map(key => engine[key]), ...flowKeys.map(key => engine[key]),
    ...families.map(family => overview.flows?.[family])];
  if (series.some(values => !Array.isArray(values) || values.length !== dates.length || !values.every(optionalReal)) ||
      source.flowDate !== dates[overview.total.findLastIndex(isValue)] ||
      source.marketDate !== dates[overview.sse.findLastIndex(isValue)] ||
      source.completeDays !== overview.total.filter(isValue).length || source.completeDays < 2) {
    throw new Error('Invalid FtShare series or coverage');
  }
  const { valid, expected } = overview.coverage ?? {};
  if (!Array.isArray(overview.x) || overview.x.length !== dates.length ||
      !Array.isArray(valid) || !Array.isArray(expected) || valid.length !== dates.length || expected.length !== dates.length ||
      dates.some((date, i) => overview.x[i] !== date || overview.sse[i] !== engine.idx_000001[i] ||
        !Number.isInteger(valid[i]) || !Number.isInteger(expected[i]) || valid[i] < 0 ||
        valid[i] > expected[i] || expected[i] > source.fundCount ||
        isValue(overview.total[i]) !== (expected[i] > 0 && valid[i] === expected[i]))) {
    throw new Error('Invalid FtShare basket coverage');
  }
  const meta = overview.meta.map(({ code, name, family, track, inception, aum_last, aum_date }) => {
    if (typeof name !== 'string' || typeof track !== 'string' || !families.includes(family) || !isDate(inception) ||
        !optionalReal(aum_last) || !(aum_date === null || isDate(aum_date))) {
      throw new Error('Invalid FtShare basket metadata');
    }
    return { code, name, family, track, inception, aum_last, aum_date };
  });
  const flows = Object.fromEntries(families.map(family => [family, overview.flows[family]]));
  const datesByIndex = new Map(dates.map((date, i) => [date, i]));
  function extremeRows(rows, direction) {
    if (!Array.isArray(rows) || rows.length > 20) throw new Error('Invalid FtShare extreme days');
    return rows.map(({ date, flow, ret1, f5, f20, f60 }) => {
      const i = datesByIndex.get(date);
      if (!isValue(flow) || flow * direction <= 0 || overview.total[i] !== flow || ![ret1, f5, f20, f60].every(optionalReal)) {
        throw new Error('Invalid FtShare extreme day ' + date);
      }
      return { date, flow, ret1, f5, f20, f60, fam: Object.fromEntries(families.map(family => [family, flows[family][i]])) };
    });
  }
  const { kind, digest, reportedStart, marketDate, flowDate, fundCount, completeDays, observedDays } = source;
  const provenance = { provider: 'FtShare', kind, digest, tools: toolNames,
    reportedStart, marketDate, flowDate, fundCount, completeDays, observedDays };
  if (kind === 'api') {
    const { start, end } = source.refreshWindow ?? {};
    if (!isDate(start) || !isDate(end) || start > end || !Number.isFinite(Date.parse(source.retrievedAt))) {
      throw new Error('Invalid FtShare collection time');
    }
    provenance.retrievedAt = new Date(source.retrievedAt).toISOString();
    provenance.refreshWindow = { start, end };
    provenance.tools = [...toolNames, 'ft_v1_time_trading_calendar'];
    if (pcfTools.every(tool => source.tools?.includes(tool))) provenance.tools.push(...pcfTools);
  }
  return {
    schema, source: provenance,
    engine: { x: dates, sse_t150: engine.sse_t150, ...Object.fromEntries([...indexKeys, ...flowKeys].map(key => [key, engine[key]])) },
    overview: { x: dates, total: overview.total, sse: overview.sse, flows, coverage: { valid, expected }, meta,
      topIn: extremeRows(overview.topIn, 1), topOut: extremeRows(overview.topOut, -1) }
  };
}
