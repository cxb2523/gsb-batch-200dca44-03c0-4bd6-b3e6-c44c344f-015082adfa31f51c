export const assetTypes = ['stock', 'etf', 'fund', 'index', 'future', 'convertible-bond', 'fx'];
export const markets = ['CN', 'HK', 'US', 'GLOBAL'];
const marketClasses = {
  A股: ['stock', 'CN'], 港股: ['stock', 'HK'], 美股: ['stock', 'US'], 指数: ['index'],
  ETF: ['etf'], 期货: ['future', 'CN'], 可转债: ['convertible-bond', 'CN'], 外汇: ['fx', 'GLOBAL']
};
const labels = {
  'stock:CN': 'A 股', 'stock:HK': '港股', 'stock:US': '美股',
  etf: 'ETF', fund: '基金', index: '指数'
};
const normalize = value => value.normalize('NFKC').trim().toUpperCase();
const symbolPattern = /^[A-Z0-9][A-Z0-9./_-]*$/;
const marketsBySuffix = { SH: 'CN', SZ: 'CN', BJ: 'CN', CSI: 'CN', CFE: 'CN', OF: 'CN', HK: 'HK', US: 'US' };
const idFor = ({ assetType, market, symbol }) => `${assetType}:${market}:${symbol}`;
const cleanString = value => typeof value === 'string' && value.trim();

function identity(dataset, item) {
  if (!item.symbol || !symbolPattern.test(item.symbol)) return null;
  const [assetType, classifiedMarket] = (
    dataset === 'index' || dataset === 'vix' ? ['index'] :
    dataset === 'fund' && item.symbol.endsWith('.OF') ? ['fund'] :
    dataset === 'market' && Object.hasOwn(marketClasses, item.assetClass) ? marketClasses[item.assetClass] : []
  );
  const market = marketsBySuffix[item.symbol.split('.').at(-1)] ?? classifiedMarket;
  return assetType && market ? { assetType, market, symbol: item.symbol } : null;
}

function parseRow(row, position) {
  const symbol = cleanString(row?.symbol) && normalize(row.symbol);
  const { assetType, market, name, aliases = [], sourceCodes = {}, trackingIndex } = row ?? {};
  if (!symbol || !symbolPattern.test(symbol) || symbol.length > 40 || !assetTypes.includes(assetType) ||
      !markets.includes(market) || !cleanString(name) || !Array.isArray(aliases) || aliases.some(alias => !cleanString(alias)) ||
      !sourceCodes || typeof sourceCodes !== 'object' || Array.isArray(sourceCodes) ||
      Object.values(sourceCodes).some(code => !cleanString(code)) ||
      (trackingIndex !== undefined && (!cleanString(trackingIndex?.symbol) || !cleanString(trackingIndex?.name)))) {
    throw new Error(`标的目录 instruments[${position}] 格式无效，代码须为字符串`);
  }
  return {
    assetType, market, symbol, name: name.trim(), aliases: aliases.map(alias => alias.trim()), sourceCodes,
    ...(trackingIndex ? { trackingIndex: { symbol: trackingIndex.symbol, name: trackingIndex.name } } : {})
  };
}

export function createInstrumentRegistry(datasets, input) {
  const registry = new Map();
  if (input !== undefined) {
    if (input?.version !== 1 || !Array.isArray(input.instruments)) {
      throw new Error('标的目录须包含 version: 1 和 instruments 数组');
    }
    for (const row of input.instruments.map(parseRow)) {
      const id = idFor(row);
      if (registry.has(id)) throw new Error(`标的目录出现重复标识 ${id}`);
      registry.set(id, { id, ...row, source: 'registry', chartData: [] });
    }
  }
  function addSnapshot(dataset, snapshot) {
    for (const item of snapshot.instruments) {
      const instrument = identity(dataset.id, item);
      if (!instrument) continue;
      const id = idFor(instrument);
      if (!registry.has(id)) {
        registry.set(id, { id, ...instrument, name: item.label, aliases: [], sourceCodes: {}, source: 'chart-data', chartData: [] });
      }
      const record = registry.get(id);
      if (record.chartData.some(source => source.dataset === dataset.id && source.snapshot === snapshot.id &&
          source.instrument === item.id)) continue;
      if (record.name !== item.label && !record.aliases.includes(item.label)) record.aliases.push(item.label);
      record.chartData.push({
        dataset: dataset.id, snapshot: snapshot.id, instrument: item.id, mode: snapshot.mode,
        datasetLabel: dataset.label, label: item.label, source: snapshot.source,
        start: item.start, end: item.end, default: dataset.defaultSnapshot === snapshot.id,
        frequency: item.frequency ?? dataset.frequency,
        metrics: dataset.metrics.filter(metric => !item.availableMetrics || item.availableMetrics.includes(metric.id))
          .map(({ id, label, unit, type, chartTypes }) => ({
            id, label: dataset.id === 'fund' && id === 'value' ? item.label.split(' · ').at(-1) : label,
            unit: item.units?.[id] ?? unit, type, chartTypes
          }))
      });
      record.chartData.sort((a, b) => Number(b.mode === 'snapshot') - Number(a.mode === 'snapshot') ||
        Number(b.default) - Number(a.default) || b.end.localeCompare(a.end));
    }
  }
  for (const dataset of datasets) for (const snapshot of dataset.snapshots) addSnapshot(dataset, snapshot);

  const indexed = [...registry.values()].map(record => {
    record.category = labels[`${record.assetType}:${record.market}`] ?? labels[record.assetType] ?? record.assetType;
    return {
      record, symbol: normalize(record.symbol),
      terms: [...new Set([
        record.symbol, record.symbol.replace(/\.[^.]+$/, ''), record.name, ...record.aliases, ...Object.values(record.sourceCodes)
      ].map(normalize))]
    };
  });
  const search = ({ q, market, assetType, limit, offset = 0 }) => {
    const query = normalize(q).split(/\s+/).filter(Boolean);
    const matches = [];
    for (const entry of indexed) {
      const { record, terms, symbol } = entry;
      if ((market && market !== record.market) || (assetType && assetType !== record.assetType)) continue;
      if (!query.every(word => terms.some(term => term.includes(word)))) continue;
      const ranked = query.length === 1 ? (query[0] === symbol ? 0 : terms.includes(query[0]) ? 1 :
        terms.some(term => term.startsWith(query[0])) ? 2 : 3) : 3;
      matches.push({ record, ranked });
    }
    matches.sort((a, b) => a.ranked - b.ranked ||
      Number(Boolean(b.record.chartData.length)) - Number(Boolean(a.record.chartData.length)) ||
      a.record.id.localeCompare(b.record.id));
    return { total: matches.length, results: matches.slice(offset, offset + limit).map(({ record }) => record) };
  };
  return Object.assign(search, { lookup: id => registry.get(id), addSnapshot });
}
