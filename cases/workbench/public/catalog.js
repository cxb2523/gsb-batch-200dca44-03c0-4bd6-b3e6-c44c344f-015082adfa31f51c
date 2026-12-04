const normalized = value => String(value ?? '').normalize('NFKC').toLowerCase().trim();

export function searchInstruments(datasets, { q = '', dataset: filter = '', limit = 10 } = {}) {
  const words = normalized(q).split(/\s+/).filter(Boolean);
  const matches = [];
  for (const dataset of datasets) {
    if (filter && dataset.id !== filter) continue;
    const snapshots = [...dataset.snapshots].sort((a, b) =>
      Number(b.id === dataset.defaultSnapshot) - Number(a.id === dataset.defaultSnapshot));
    const seen = new Set();
    const available = snapshots.flatMap(snapshot => snapshot.instruments.flatMap(item => {
      if (seen.has(item.id)) return [];
      seen.add(item.id);
      return [{ snapshot, item }];
    }));
    available.forEach(({ snapshot, item }, order) => {
      const identifiers = [item.label, item.symbol, item.relatedSymbol, item.id,
        item.symbol?.split('.')[0], item.relatedSymbol?.split('.')[0]].map(normalized).filter(Boolean);
      const metrics = dataset.metrics.filter(metric => !item.availableMetrics || item.availableMetrics.includes(metric.id));
      const terms = [...identifiers, normalized(dataset.label), normalized(item.assetClass), ...metrics.map(metric => normalized(metric.label))];
      if (!words.every(word => terms.some(term => term.includes(word)))) return;
      const score = words.reduce((sum, word) => sum + (identifiers.includes(word) ? 3
        : identifiers.some(term => term.includes(word)) ? 1 : 0), 0);
      const exactInstrument = words.length > 0 && words.every(word => identifiers.includes(word));
      matches.push({ score, order, exactInstrument, result: {
        dataset: dataset.id, datasetLabel: dataset.label, snapshot: snapshot.id, source: snapshot.source,
        mode: snapshot.mode, instrument: item.id, label: item.label,
        symbol: item.symbol, relatedSymbol: item.relatedSymbol, start: item.start, end: item.end,
        frequency: item.frequency ?? dataset.frequency, assetClass: item.assetClass, adjustment: item.adjustment,
        periods: dataset.periods,
        metrics: metrics.map(({ id, label, unit, type, canNormalize, chartTypes }) => ({
          id, label, unit: item.units?.[id] ?? unit, type, canNormalize, chartTypes
        }))
      } });
    });
  }
  const exact = matches.filter(item => item.exactInstrument);
  const results = exact.length ? exact : matches;
  results.sort((a, b) => b.score - a.score || a.order - b.order);
  return { total: results.length, results: results.slice(0, limit).map(item => item.result) };
}
