function metric(id, label, unit, type, description) {
  return {
    id, label, unit, type, description,
    chartTypes: type === 'candlestick' ? ['candlestick', 'line'] : ['line', 'bar']
  };
}

export const vixInstruments = [
  { id: 'csi300', label: '沪深300', symbol: '000300.SH', relatedSymbol: '510300.SH' },
  { id: 'csi1000', label: '中证1000', symbol: '000852.SH', relatedSymbol: '512100.SH' },
  { id: 'sse50', label: '上证50', symbol: '000016.SH', relatedSymbol: '510050.SH' },
  { id: 'csi500', label: '中证500', symbol: '000905.SH', relatedSymbol: '510500.SH' },
  { id: 'chinext', label: '创业板指', symbol: '399006.SZ', relatedSymbol: '159915.SZ' },
  { id: 'star50', label: '科创50', symbol: '000688.SH', relatedSymbol: '588000.SH' }
];

export const etfCategories = {
  csi300: '沪深300', csi1000: '中证1000', csi500: '中证500', star50: '科创50',
  csiA500: '中证A500', chinext: '创业板指', sse50: '上证50', other: '其他宽基',
  chinext50: '创业板50', dual50: '双创50', csi2000: '中证2000', cn2000: '国证2000'
};

export const indexInstruments = [
  { id: 'sh', label: '上证指数', symbol: '000001.SH' },
  { id: 'sz', label: '深证成指', symbol: '399001.SZ' },
  ...vixInstruments.map(({ id, label, symbol }) => ({ id, label, symbol })),
  { id: 'sha', label: '上证A股', symbol: '000002.SH' },
  { id: 'sza', label: '深证A股', symbol: '399107.SZ' }
];

const priceMetric = (id, label, type, description, group = 'price') => ({ ...metric(id, label, '元', type, description), group });
const numericSeries = (id, label, frequency, description) => ({
  id, label, frequency, metrics: [metric('value', '指标值', '', 'line', description)]
});

export const datasets = {
  market: {
    id: 'market', label: '证券行情', frequency: 'day', periods: ['day', 'week', 'month'],
    metrics: [
      priceMetric('ohlc', 'K 线', 'candlestick', '开盘、最高、最低和收盘。'),
      priceMetric('close', '收盘价', 'line', '该周期最后一根有效日线的收盘。'),
      { ...metric('volume', '成交量', '股', 'bar', '周期内成交量合计。缺失时留空。'), group: 'volume' },
      { ...metric('amount', '成交额', 'CNY', 'bar', '周期内成交额合计。缺失时留空。'), group: 'amount' },
      metric('return', '涨跌幅', '%', 'line', '与前一根已知周期行情的收盘对比。'),
      priceMetric('sma20', 'MA 20', 'line', '20 根收盘的简单移动平均。'),
      priceMetric('ema20', 'EMA 20', 'line', '用前 20 根收盘均值初始化。'),
      priceMetric('upper', 'BOLL 上轨', 'line', '20 根收盘均值加 2 倍总体标准差。'),
      priceMetric('lower', 'BOLL 下轨', 'line', '20 根收盘均值减 2 倍总体标准差。'),
      priceMetric('macd', 'MACD DIF', 'line', 'EMA 12 与 EMA 26 之差。', 'macd'),
      priceMetric('signal', 'MACD DEA', 'line', 'DIF 的 9 周期指数均线。', 'macd'),
      priceMetric('histogram', 'MACD 柱', 'bar', 'DIF 减 DEA，未乘以 2。', 'macd'),
      metric('rsi14', 'RSI 14', '0–100', 'line', '14 周期 Wilder 平滑相对强弱。'),
      metric('kdj_k', 'KDJ · K', '值', 'line', '用最近 9 根高低价计算 RSV，以 50 初始化并平滑。'),
      metric('kdj_d', 'KDJ · D', '值', 'line', 'K 值按三分之一权重平滑。'),
      metric('kdj_j', 'KDJ · J', '值', 'line', '3 倍 K 减 2 倍 D。'),
      priceMetric('vwap', '成交均价', 'line', '本周期成交额除以成交量。适用于同币种且成交量以股或份计量的股票与 ETF。'),
      priceMetric('atr14', 'ATR 14', 'line', '14 周期 Wilder 平滑真实波幅。', 'atr')
    ]
  },
  index: {
    id: 'index', label: '宽基与大盘指数',
    frequency: 'day',
    metrics: [
      metric('close', '收盘点位', '点', 'line', '指数日收盘点位。'),
      metric('return', '日涨跌幅', '%', 'line', '按上一交易日收盘点位计算。缺失日期不跨日补算。')
    ]
  },
  etf: {
    id: 'etf', label: 'ETF 资金',
    frequency: 'day',
    metrics: [
      metric('flow', '日度净申赎估算', '亿元', 'bar',
        '沿用 ETF 资金观测台按市场归属日、基金份额差和单位净值计算的净申赎估算。'),
      metric('index', '上证指数', '点', 'line', '上证指数日收盘点位。'),
      metric('cumulative', '区间累计净申赎', '亿元', 'line',
        '从选定区间的首个交易日累计。遇到缺失即停止，后续不续接。')
    ]
  },
  vix: {
    id: 'vix', label: 'VIX 波动',
    frequency: 'day',
    metrics: [
      metric('vix', '恐慌指数（VIX）', '点', 'line',
        '按交易日对齐，保留原始有效性与覆盖警告。'),
      metric('price', 'ETF 价格', '元', 'line', '对应 ETF 的前复权收盘价。'),
      metric('flow', '净申赎估算', '亿元', 'bar', '对应 ETF 的日度净申赎估算。')
    ]
  },
  fundamental: numericSeries('fundamental', '财务与估值', 'mixed', '保留来源计量单位和原始报告口径。'),
  macro: numericSeries('macro', '宏观经济', 'mixed', '按数据所属统计期显示。'),
  fund: numericSeries('fund', '基金净值', 'day', '保留原始净值口径。'),
  rates: numericSeries('rates', '利率与收益率', 'mixed', '保留来源频率和利率口径。'),
  ohlc: {
    id: 'ohlc', label: 'K 线样例',
    frequency: 'day',
    metrics: [
      metric('ohlc', '日 K 线', '元', 'candlestick', '样例为模拟 OHLC。折线显示收盘价。')
    ]
  }
};

const presets = {
  etf: {
    title: '宽基 ETF 资金观测', description: '对照日度净申赎、区间累计与上证指数。',
    layout: [[0, 0, '#197f96'], [0, 1, '#673bad'], [1, 0, '#087f71']]
  },
  vix: {
    title: '波动与资金观察', description: '联看恐慌指数、对应 ETF 价格与日度净申赎。',
    layout: [[0, 0, '#673bad'], [0, 1, '#175cbe'], [1, 0, '#197f96']]
  },
  ohlc: {
    title: 'ETF 日 K 线样例', description: '查看开盘、最高、最低和收盘。',
    layout: [[0, 0, '#175cbe']]
  }
};

export const templates = Object.fromEntries(Object.entries(presets).map(([id, preset]) => {
  const { title, description, layout } = preset;
  const { metrics, ...dataset } = datasets[id];
  return [id, {
    ...dataset, title, description,
    metrics: metrics.map((metric, index) => {
      const [panel, axis, color] = layout[index];
      return { ...metric, panel, axis, color };
    })
  }];
}));
