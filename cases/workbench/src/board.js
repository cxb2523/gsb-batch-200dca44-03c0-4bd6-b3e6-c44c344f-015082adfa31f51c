import { encodeView } from './view.js';
import { isDate } from './adapters.js';
import { evaluateFormula, formulaFunctions, parseFormula } from './formulas.js';

const normalizable = new Set(['close', 'index', 'price', 'vix', 'ohlc']);
const colors = ['#265dc4', '#dd7434', '#198475', '#7547b8', '#b2486c'];

export function boardCatalog(templates, registry) {
  const datasets = registry.map(dataset => ({
    ...dataset,
    metrics: dataset.metrics.map(metric => ({ ...metric, canNormalize: normalizable.has(metric.id) }))
  }));
  const presets = templates.map(template => {
    const { template: dataset, start, end, snapshot, instrument, series } = template.example;
    const charts = template.id === 'vix' ? [{
      title: '恐慌指数、ETF 价格与净申赎',
      layout: 'overlay',
      series: series.map(item => ({ dataset, snapshot, instrument, ...item, transform: 'raw' }))
    }] : [...new Set(template.metrics.map(metric => metric.panel))].map(panel => ({
      title: panel === 0 ? template.title : template.metrics.find(metric => metric.panel === panel).label,
      layout: 'overlay',
      series: series.filter(item => template.metrics.find(metric => metric.id === item.metric).panel === panel)
        .map(item => ({ dataset, snapshot, instrument, ...item, transform: 'raw' }))
    }));
    return { id: dataset, label: template.label, config: { version: 2, preset: dataset, title: template.title, start, end, charts } };
  });
  const index = datasets.find(item => item.id === 'index');
  if (index) appendIndexPresets(presets, index);
  const market = datasets.find(item => item.id === 'market');
  if (market) appendMarketPreset(presets, market);
  return { datasets, presets, supportedVersions: [1, 2], formulaFunctions,
    limits: { charts: 4, seriesPerChart: 8, formulasPerChart: 3 } };
}

function appendIndexPresets(presets, index) {
  const { id: snapshot, instruments } = index.snapshots.find(item => item.id === index.defaultSnapshot);
  const benchmark = ['sh', 'sz', 'csi300'].map(id => instruments.find(item => item.id === id)).filter(Boolean);
  const comparison = benchmark.length ? benchmark : instruments.slice(0, 3);
  const start = comparison.map(item => item.start).sort().at(-1);
  const end = comparison.map(item => item.end).sort()[0];
  const title = '宽基指数对比';
  presets.unshift({
    id: 'index', label: title,
    config: {
      version: 2, preset: 'index', title, start: start <= end ? start : comparison[0].start,
      end: start <= end ? end : comparison[0].end,
      charts: [{
        title, layout: 'overlay', series: comparison.map(({ id: instrument }) => ({
          dataset: 'index', snapshot, instrument, metric: 'close', type: 'line', transform: 'index100'
        }))
      }]
    }
  });
  presets.push({
    id: 'research', label: '公式研究', config: {
      version: 2, preset: 'research', title: '宽基相对表现',
      start: presets.find(item => item.id === 'index').config.start,
      end: presets.find(item => item.id === 'index').config.end,
      charts: [{
        title: '基准化走势与相对强弱', layout: 'overlay',
        series: comparison.slice(0, 2).map(({ id: instrument }, i) => ({
          key: 'AB'[i], dataset: 'index', snapshot, instrument, metric: 'close', type: 'line', transform: 'index100'
        })),
        formulas: comparison.length >= 2 ? [{
          label: 'A 相对 B 的涨跌幅', unit: '%', expression: '(A / B - 1) * 100',
          align: 'intersection', placement: 'panel', threshold: { value: 0, direction: 'both' }
        }] : []
      }]
    }
  });
}

function appendMarketPreset(presets, market) {
  const snapshot = market.snapshots.find(item => item.id === market.defaultSnapshot);
  const first = snapshot.instruments[0];
  const preset = {
    id: 'market', label: '行情 K 线', config: {
      version: 2, preset: 'market', title: '证券行情', start: first.start, end: first.end,
      charts: [{ title: 'K 线与成交量', layout: 'stacked', series: ['ohlc', 'sma20', 'volume'].map(metric => ({
        dataset: 'market', snapshot: snapshot.id, instrument: first.id, period: 'day',
        metric, type: market.metrics.find(item => item.id === metric).type, transform: 'raw'
      })) }]
    }
  };
  const research = presets.findIndex(item => item.id === 'research');
  presets.splice(research < 0 ? presets.length : research, 0, preset);
}

function status(series) {
  if (!series.some(item => item.values.some(value => value !== null))) return 'empty';
  return series.some(item => item.missingDays || item.warnings.length) ? 'partial' : 'ready';
}

function priceStats(values) {
  const prices = values.map(value => Array.isArray(value) ? value[1] : value).filter(value => value > 0);
  if (prices.length < 2) return null;
  let peak = prices[0], drawdown = 0;
  for (const price of prices) {
    peak = Math.max(peak, price);
    drawdown = Math.min(drawdown, (price / peak - 1) * 100);
  }
  return { changePct: (prices.at(-1) / prices[0] - 1) * 100, maxDrawdownPct: drawdown };
}

function chartData(entries, formulas, layout) {
  const dates = [...new Set(entries.flatMap(item => item.dates))].sort();
  const normalized = entries.filter(item => item.config.transform === 'index100');
  const baseDate = normalized.length ? dates.find(date => normalized.every(item => item.byDate.get(date) > 0)) ?? null : null;
  const groups = [];
  const series = entries.map(({ config, byDate, metric, label, source, mode, frequency, adjustment }, index) => {
    const rebased = config.transform === 'index100';
    const unit = rebased ? '基准 100' : metric.unit;
    const values = dates.map(date => {
      const value = byDate.get(date) ?? null;
      if (!rebased) return value;
      return baseDate && date >= baseDate && value !== null ? value / byDate.get(baseDate) * 100 : null;
    });
    const groupKey = !rebased && metric.group && metric.group !== 'price' ? `${unit}:${metric.group}` : unit;
    if (!groups.includes(groupKey)) groups.push(groupKey);
    const group = groups.indexOf(groupKey);
    const panel = layout === 'stacked' ? group : Math.floor(group / 2);
    const axis = layout === 'stacked' ? 0 : group % 2;
    return {
      ...metric, id: `series-${index + 1}`, metric: config.metric,
      label: rebased ? `${label} · 基准 100` : label,
      unit, color: colors[index % colors.length], panel, axis, values, source, mode, frequency, adjustment, transform: config.transform,
      instrument: config.instrument,
      key: config.key,
      observationIndices: dates.flatMap((date, i) => byDate.has(date) ? [i] : []),
      ...(config.dataset === 'market' && ['ohlc', 'close'].includes(config.metric) ? { stats: priceStats(values) } : {}),
      missingDays: dates.filter((date, i) => byDate.has(date) && values[i] === null).length
    };
  });
  const sources = new Map(series.map(item => [item.key, {
    ...item, observations: new Set(item.observationIndices),
    values: item.type === 'candlestick' ? item.values.map(value => value?.[1] ?? null) : item.values
  }]));
  for (const { config, parsed } of formulas) {
    const calculated = evaluateFormula(parsed, sources, dates, config.align, config.maxAge, config.threshold);
    const axis = config.placement === 'overlay' ? series.find(item => item.unit === config.unit && !item.expression) : null;
    const modes = parsed.dependencies.map(key => sources.get(key).mode);
    series.push({
      id: `formula-${series.length + 1}`, label: config.label, unit: config.unit, type: 'line', metric: 'formula',
      color: colors[series.length % colors.length], panel: axis?.panel ?? Math.max(-1, ...series.map(item => item.panel)) + 1,
      axis: axis?.axis ?? 0, expression: config.expression, dependencies: parsed.dependencies, transform: 'raw',
      description: `${config.expression} · ${config.align === 'previous' ? `从过去取值，最多 ${config.maxAge} 天` : '共同观测日'}`,
      mode: modes.includes('sample') ? 'sample' : 'snapshot', source: '公式计算', warnings: [], ...calculated
    });
  }
  return {
    dates, series, baseDate, status: status(series),
    actualRange: dates.length ? { start: dates[0], end: dates.at(-1) } : null
  };
}

function composeSeries(input, field, catalog, start, end, resolveSingle, error) {
  const dataset = catalog.datasets.find(item => item.id === input?.dataset);
  if (!dataset) throw error(`${field}.dataset`, 'UNKNOWN_DATASET', '找不到数据集');
  const transform = input.transform ?? 'raw';
  const metric = dataset.metrics.find(item => item.id === input.metric);
  if (transform !== 'raw' && (transform !== 'index100' || !metric?.canNormalize || input.type !== 'line')) {
    throw error(`${field}.transform`, 'INVALID_TRANSFORM', '基准 100 适用于价格、指数或 VIX 折线');
  }
  let resolved;
  try {
    resolved = resolveSingle({
      version: 1, template: dataset.id, start, end,
      snapshot: input.snapshot, instrument: input.instrument, period: input.period, series: [{ metric: input.metric, type: input.type }]
    });
  } catch (cause) {
    if (!cause.field || ['start', 'end'].includes(cause.field)) throw cause;
    throw error(`${field}.${cause.field.replace(/^series\[0\]\./, '')}`, cause.code, cause.message, cause.status);
  }
  const { snapshot, instrument, period, series: [selection] } = resolved.config;
  const { dates, series: [plot], source, mode } = resolved.data;
  const identity = resolved.instrument;
  const label = plot.id === 'value' ? identity.label : plot.id === 'price' ? `${identity.label} · ${identity.relatedSymbol} 前复权`
    : plot.id === 'index' ? plot.label : `${identity.label} · ${plot.label}`;
  return {
    config: { dataset: dataset.id, snapshot, instrument, ...selection, transform, ...(period ? { period } : {}) },
    dates, source, mode, metric: plot, label, frequency: resolved.frequency, adjustment: identity.adjustment,
    byDate: new Map(dates.map((date, index) => [date, plot.values[index]]))
  };
}

function formulaConfig(input, keys, field, error) {
  function invalid(property, message) {
    throw error(`${field}.${property}`, 'INVALID_FORMULA', message);
  }
  let parsed;
  try {
    parsed = parseFormula(input?.expression);
  } catch (cause) {
    invalid('expression', cause.message);
  }
  for (const key of parsed.dependencies) {
    if (!keys.has(key)) invalid('expression', `图表中没有序列 ${key}`);
  }
  const align = input.align ?? 'intersection';
  const placement = input.placement ?? 'panel';
  const maxAge = input.maxAge ?? 45;
  if (!['intersection', 'previous'].includes(align)) invalid('align', '请选择共同观测日或从过去取值');
  if (!['overlay', 'panel'].includes(placement)) invalid('placement', '请选择同单位叠加或独立子图');
  if (align === 'previous' && (!Number.isInteger(maxAge) || maxAge < 1 || maxAge > 366)) {
    invalid('maxAge', '最长数据年龄须为 1 至 366 天');
  }
  const threshold = input.threshold;
  if (threshold != null && (!Number.isFinite(threshold.value) || !['up', 'down', 'both'].includes(threshold.direction))) {
    invalid('threshold', '请选择有限阈值和穿越方向');
  }
  return { config: {
    label: title(input.label, '公式曲线'), unit: title(input.unit, '值').slice(0, 16),
    expression: input.expression.trim(), align, placement, ...(align === 'previous' ? { maxAge } : {}),
    ...(threshold == null ? {} : { threshold: { value: threshold.value, direction: threshold.direction } })
  }, parsed };
}

export function composeBoard(input, catalog, resolveSingle, error) {
  const { start, end } = input;
  for (const field of ['start', 'end']) {
    if (!isDate(input[field])) throw error(field, 'INVALID_DATE', '日期须为有效的 YYYY-MM-DD');
  }
  if (start > end) throw error('end', 'INVALID_RANGE', '结束日期应不早于起始日期');
  if (!Array.isArray(input.charts) || input.charts.length > catalog.limits.charts) {
    throw error('charts', 'INVALID_CHARTS', '看板最多包含 4 张图');
  }
  const charts = input.charts.map((chart, i) => {
    const field = `charts[${i}]`;
    if (!Array.isArray(chart?.series) || chart.series.length > catalog.limits.seriesPerChart) {
      throw error(`${field}.series`, 'INVALID_SERIES', `每张图最多包含 ${catalog.limits.seriesPerChart} 条序列`);
    }
    const layout = chart.layout ?? 'overlay';
    if (!['overlay', 'stacked'].includes(layout)) throw error(`${field}.layout`, 'INVALID_LAYOUT', '请选择叠加或按单位分图');
    const entries = chart.series.map((item, j) => composeSeries(item, `${field}.series[${j}]`, catalog, start, end, resolveSingle, error));
    const selections = entries.map(item => item.config);
    if (new Set(selections.map(item => JSON.stringify(item))).size !== selections.length) {
      throw error(`${field}.series`, 'DUPLICATE_SERIES', '相同序列已在该图中');
    }
    const keys = new Set();
    for (const [j, reference] of chart.series.entries()) {
      if (reference.key === undefined) continue;
      if (typeof reference.key !== 'string' || !/^[A-Z]$/.test(reference.key) || keys.has(reference.key)) {
        throw error(`${field}.series[${j}].key`, 'INVALID_KEY', '序列代号须为唯一的大写字母');
      }
      keys.add(reference.key);
      selections[j].key = reference.key;
    }
    for (const selection of selections) {
      if (selection.key) continue;
      const key = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].find(letter => !keys.has(letter));
      keys.add(key);
      selection.key = key;
    }
    const requestedFormulas = chart.formulas ?? [];
    if (!Array.isArray(requestedFormulas) || requestedFormulas.length > catalog.limits.formulasPerChart) {
      throw error(`${field}.formulas`, 'INVALID_FORMULAS', '每张图最多包含 3 条公式曲线');
    }
    const formulas = requestedFormulas.map((formula, j) => formulaConfig(formula, keys, `${field}.formulas[${j}]`, error));
    if (new Set(formulas.map(item => item.config.label)).size !== formulas.length) {
      throw error(`${field}.formulas`, 'DUPLICATE_FORMULA_LABEL', '公式名称须各不相同');
    }
    const annotations = chart.annotations ?? [];
    if (!Array.isArray(annotations) || annotations.length > 8) throw error(`${field}.annotations`, 'INVALID_ANNOTATIONS', '最多可添加 8 个参考标记');
    const marks = annotations.map((item, index) => {
      if (item?.kind === 'price' && Number.isFinite(item.value)) {
        return { kind: 'price', value: item.value, label: title(item.label, '参考价位') };
      }
      if (item?.kind === 'date' && isDate(item.date)) return { kind: 'date', date: item.date, label: title(item.label, '事件') };
      throw error(`${field}.annotations[${index}]`, 'INVALID_ANNOTATION', '请输入有效的日期或参考价位');
    });
    return {
      config: { title: title(chart.title, `图表 ${i + 1}`), layout, series: selections,
        ...(marks.length ? { annotations: marks } : {}),
        ...(formulas.length ? { formulas: formulas.map(item => item.config) } : {}) },
      data: chartData(entries, formulas, layout)
    };
  });
  const config = { version: 2, title: title(input.title, '我的看板'), start, end, charts: charts.map(item => item.config) };
  if (catalog.presets.some(preset => preset.id === input.preset)) config.preset = input.preset;
  return { config, charts, viewUrl: `/workbench?view=${encodeView(config)}` };
}

function title(value, fallback) {
  return typeof value === 'string' ? value.trim().slice(0, 48) || fallback : fallback;
}
