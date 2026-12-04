import { encodeView } from './view.js';
import { adaptEtf, adaptIndex, adaptOhlc, adaptVix, isDate } from './adapters.js';
import { cumulativeWindow } from './flow-math.js';
import { sampleInputs } from './sample.js';
import { datasets, templates } from './templates.js';
import { composeBoard, boardCatalog } from './board.js';
import { marketPeriods, marketRows, marketSnapshot } from './market.js';
import { financialSnapshot } from './financial.js';

const adapters = {
  etf: adaptEtf, index: adaptIndex, vix: adaptVix, ohlc: adaptOhlc, market: marketSnapshot,
  fundamental: financialSnapshot, macro: financialSnapshot, fund: financialSnapshot, rates: financialSnapshot
};
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const error = (field, code, message, status = 422) => Object.assign(new Error(message), { field, code, status });

async function snapshotFor(template, mode, input) {
  const instruments = adapters[template](input);
  if (!instruments.length || instruments.some(instrument => !instrument.rows.length)) {
    throw new Error('快照没有可用交易日');
  }
  const bytes = new TextEncoder().encode(JSON.stringify({ template, mode, instruments }));
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
  if (template === 'market' && mode === 'snapshot') {
    for (const instrument of instruments) {
      const observations = marketRows(instrument.rows, 'day', instrument.rows.at(-1).date, instrument.hasComparableVolume);
      instrument.availableMetrics = datasets.market.metrics.filter(({ id }) =>
        observations.some(row => row[id] !== null && row[id] !== undefined)).map(metric => metric.id);
    }
  }
  return {
    id: `${mode}-${hash}`, mode,
    source: mode === 'sample' ? '模拟样例' : input.provider === 'FTShare+PublicSources'
      ? `FtShare 与公开补充来源 · ${datasets[template].label}快照`
      : `FtShare ${datasets[template].label}快照`,
    instruments
  };
}

function summarize(instrument) {
  const { rows, ...identity } = instrument;
  return { ...identity, start: rows[0].date, end: rows.at(-1).date };
}

function defaultConfig(template, snapshot) {
  const { start, end, id } = summarize(snapshot.instruments[0]);
  return {
    version: 1, template: template.id, snapshot: snapshot.id, instrument: id, start, end,
    series: template.metrics.map(metric => ({ metric: metric.id, type: metric.type }))
  };
}

export async function createEngine(authorized = {}, { includeSamples = true } = {}) {
  const samples = (typeof __FTSHARE_LIVE_ONLY__ === 'undefined' || !__FTSHARE_LIVE_ONLY__) && includeSamples ? sampleInputs() : null;
  const snapshots = Object.fromEntries(await Promise.all(Object.keys(datasets).map(async id => {
    const list = new Map();
    if (samples) {
      const sample = await snapshotFor(id, 'sample', samples[id]);
      list.set(sample.id, sample);
    }
    for (const input of authorized[id] ?? []) {
      if (input.demo === true || input.provider === 'Demo') throw new Error(`${id} 模拟数据不能登记为授权快照`);
      const snapshot = await snapshotFor(id, 'snapshot', input);
      list.delete(snapshot.id);
      list.set(snapshot.id, snapshot);
    }
    return [id, [...list.values()]];
  })));

  const catalog = {
    version: 1,
    templates: Object.values(templates).filter(template => snapshots[template.id].length).map(template => ({
      ...template, example: defaultConfig(template, snapshots[template.id].at(-1)),
      snapshots: snapshots[template.id].map(({ instruments, ...snapshot }) => ({
        ...snapshot, instruments: instruments.map(summarize)
      }))
    }))
  };

  const dataCatalog = Object.values(datasets).filter(dataset => snapshots[dataset.id].length).map(dataset => ({
    ...dataset, defaultSnapshot: snapshots[dataset.id].at(-1).id,
    snapshots: snapshots[dataset.id].map(({ instruments, ...snapshot }) => ({
      ...snapshot, instruments: instruments.map(summarize)
    }))
  }));
  Object.assign(catalog, boardCatalog(catalog.templates, dataCatalog));

  function resolveSingle(input, registry = templates) {
    if (!object(input) || input.version !== 1) throw error('version', 'UNSUPPORTED_VERSION', '配置版本须为 1');
    if (typeof input.template !== 'string' || !Object.hasOwn(registry, input.template)) {
      throw error('template', 'UNKNOWN_TEMPLATE', '找不到该模板');
    }
    const template = registry[input.template];
    const list = snapshots[template.id];
    const snapshot = list.find(item => item.id === input.snapshot);
    if (!snapshot) throw error('snapshot', 'SNAPSHOT_UNAVAILABLE', '此实例没有配置指定的快照', 404);
    const instrument = snapshot.instruments.find(item => item.id === input.instrument);
    if (!instrument) throw error('instrument', 'UNKNOWN_INSTRUMENT', '该快照没有这个标的');
    const market = template.id === 'market';
    const period = market ? input.period ?? 'day' : undefined;
    if (market && !marketPeriods.includes(period)) throw error('period', 'INVALID_PERIOD', '支持日、周、月线');
    for (const field of ['start', 'end']) {
      if (!isDate(input[field])) throw error(field, 'INVALID_DATE', '日期须为有效的 YYYY-MM-DD');
    }
    if (input.start > input.end) throw error('end', 'INVALID_RANGE', '结束日期应不早于起始日期');
    if (!Array.isArray(input.series) || !input.series.length || input.series.length > template.metrics.length) {
      throw error('series', 'INVALID_SERIES', '请选择至少一个指标，每项只选一次');
    }

    const seen = new Set();
    const selections = input.series.map((selection, index) => {
      const metric = template.metrics.find(item => item.id === selection?.metric);
      const field = `series[${index}]`;
      if (!metric || seen.has(metric.id) || (instrument.availableMetrics && !instrument.availableMetrics.includes(metric.id))) {
        throw error(`${field}.metric`, 'INVALID_METRIC', '指标不可用或已选择');
      }
      if (!metric.chartTypes.includes(selection.type)) {
        throw error(`${field}.type`, 'INCOMPATIBLE_CHART', `${metric.label}支持 ${metric.chartTypes.join('、')}`);
      }
      seen.add(metric.id);
      return { ...metric, unit: instrument.units?.[metric.id] ?? metric.unit, type: selection.type };
    });
    const config = {
      version: 1, template: template.id, snapshot: snapshot.id, instrument: instrument.id,
      start: input.start, end: input.end,
      series: selections.map(({ id, type }) => ({ metric: id, type }))
    };
    if (market) config.period = period;
    const available = market ? marketRows(instrument.rows, period, config.end, instrument.hasComparableVolume) : instrument.rows;
    const rows = available.filter(row => row.date >= config.start && row.date <= config.end);
    const dates = rows.map(row => row.date);
    const coverage = cumulativeWindow(dates, rows.map(row => row.flow));
    const series = selections.map(metric => {
      const values = metric.id === 'cumulative' ? coverage.values : rows.map(row => {
        const value = row[metric.id] ?? null;
        return metric.id === 'ohlc' && metric.type === 'line' ? value?.[1] ?? null : value;
      });
      const warnings = rows.flatMap(({ date, warnings }) => {
        const codes = metric.id === 'cumulative'
          ? date === coverage.firstMissingDate ? ['cumulative_interrupted'] : []
          : warnings[metric.id] ?? [];
        return codes.length ? [{ date, codes }] : [];
      });
      return { ...metric, values, warnings, missingDays: values.filter(value => value === null).length };
    });
    const actualRange = dates.length ? { start: dates[0], end: dates.at(-1) } : null;
    const status = !series.some(item => item.missingDays < dates.length) ? 'empty' :
      series.some(item => item.missingDays || item.warnings.length) ? 'partial' : 'ready';
    return {
      config, instrument: summarize(instrument), frequency: period ?? instrument.frequency ?? template.frequency,
      data: { mode: snapshot.mode, source: snapshot.source, status, actualRange, dates, series },
      viewUrl: `/?view=${encodeView(config)}`
    };
  }

  function dates(dataset, snapshot, instrument) {
    if (!Object.hasOwn(snapshots, dataset)) {
      throw error('dataset', 'UNKNOWN_DATASET', '找不到数据集');
    }
    const selected = snapshots[dataset].find(item => item.id === snapshot);
    if (!selected) throw error('snapshot', 'SNAPSHOT_UNAVAILABLE', '此实例没有配置指定的快照', 404);
    const target = selected.instruments.find(item => item.id === instrument);
    if (!target) throw error('instrument', 'UNKNOWN_INSTRUMENT', '该快照没有这个标的');
    return target.rows.map(row => row.date);
  }

  async function registerSnapshot(dataset, input, persist = () => {}) {
    const snapshot = await snapshotFor(dataset, 'snapshot', input);
    const entry = catalog.datasets.find(item => item.id === dataset);
    const existing = entry.snapshots.find(item => item.id === snapshot.id);
    await persist(snapshot.id);
    if (existing) return existing;
    const { instruments, ...identity } = snapshot;
    const summary = { ...identity, instruments: instruments.map(summarize) };
    if (!entry.snapshots.some(item => item.id === summary.id)) {
      snapshots[dataset].push(snapshot);
      entry.snapshots.push(summary);
    }
    return summary;
  }

  return { catalog, dates, registerSnapshot, resolve(input) {
    return input?.version === 2 ? composeBoard(input, catalog, reference => resolveSingle(reference, datasets), error) : resolveSingle(input);
  } };
}
