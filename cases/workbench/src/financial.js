import { isDate } from './adapters.js';

export function financialSnapshot(input) {
  if (!Array.isArray(input?.instruments)) throw new Error('序列快照须包含 instruments');
  const seen = new Set();
  return input.instruments.map(item => {
    if (typeof item?.id !== 'string' || !/^[A-Za-z0-9._/-]{1,40}$/.test(item.id) || seen.has(item.id) ||
        typeof item.label !== 'string' || !item.label.trim() || !['day', 'month', 'quarter', 'year'].includes(item.frequency) ||
        !Array.isArray(item.rows) || !item.rows.length ||
        item.metric !== 'value' ||
        typeof item.unit !== 'string' || !item.unit || item.unit.length > 16 ||
        item.rows.some((row, index) => !isDate(row.date) || (index > 0 && row.date <= item.rows[index - 1].date) ||
          (row.value !== null && !Number.isFinite(row.value)))) throw new Error('序列标识、频率或记录有误');
    seen.add(item.id);
    const { id, label, frequency, metric, unit } = item;
    const symbols = typeof item.symbol === 'string' ? { symbol: item.symbol } : {};
    return {
      id, label, ...symbols, frequency, availableMetrics: [metric], units: { [metric]: unit },
      rows: item.rows.map(({ date, value }) => ({ date, [metric]: value, warnings: {} }))
    };
  });
}
