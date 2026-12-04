function snapshotFor(catalog, reference) {
  const dataset = catalog.datasets.find(item => item.id === reference.dataset);
  return dataset?.snapshots.find(item => item.id === reference.snapshot);
}

export function boardExtent(catalog, board) {
  const selections = board.charts.flatMap(chart => chart.series.map(ref =>
    snapshotFor(catalog, ref)?.instruments.find(item => item.id === ref.instrument))).filter(Boolean);
  if (!selections.length) return { start: board.start, end: board.end };
  return {
    start: selections.reduce((date, item) => item.start < date ? item.start : date, selections[0].start),
    end: selections.reduce((date, item) => item.end > date ? item.end : date, selections[0].end)
  };
}

export function observationScope(catalog, board) {
  const dataset = board.preset;
  if (!['etf', 'vix', 'market'].includes(dataset)) return null;
  const series = board.charts.flatMap(chart => chart.series).filter(ref => ref.dataset === dataset);
  if (!series.length || new Set(series.map(ref => ref.instrument)).size !== 1) return null;
  const snapshots = [...new Set(series.map(ref => ref.snapshot))].map(id => snapshotFor(catalog, { dataset, snapshot: id }));
  const instruments = snapshots[0]?.instruments.filter(item =>
    snapshots.every(snapshot => snapshot?.instruments.some(candidate => candidate.id === item.id)));
  if (!instruments?.length) return null;
  return { dataset, snapshot: series[0].snapshot, instrument: series[0].instrument, instruments };
}

export function observationIndex(dates, cutoff) {
  return dates.findLastIndex(date => date <= cutoff);
}

export function lastCompleteEtfRange(result) {
  for (const chart of result?.charts ?? []) {
    const index = chart.config.series.findIndex(ref => ref.dataset === 'etf' && ref.metric === 'flow');
    if (index < 0) continue;
    const { dates, series } = chart.data;
    const values = series[index].values;
    const end = values.findLastIndex(value => value !== null);
    if (end < 0) return null;
    let start = end;
    while (start > 0 && values[start - 1] !== null) start--;
    return { start: dates[start], end: dates[end] };
  }
  return null;
}

export function overviewEntries(result) {
  const labels = {
    flow: '日度净申赎估算', cumulative: '区间累计净申赎',
    vix: '恐慌指数（VIX）', price: 'ETF 前复权收盘价'
  };
  return result.charts.flatMap(({ config, data }, chart) => data.series.map((series, index) => {
    const ref = config.series[index] ?? { metric: 'formula' };
    const observation = ref.dataset === 'vix' && result.config.preset === 'vix';
    const position = observation ? data.dates.length - 1 : series.values.findLastIndex(value => value !== null);
    const value = series.values[position] ?? null;
    return {
      chart, label: result.config.preset === ref.dataset ? labels[ref.metric] ?? series.label : series.label,
      value: Array.isArray(value) ? value[1] : value,
      date: data.dates[position], unit: series.unit, metric: ref.metric,
      observation
    };
  })).slice(0, 3);
}
