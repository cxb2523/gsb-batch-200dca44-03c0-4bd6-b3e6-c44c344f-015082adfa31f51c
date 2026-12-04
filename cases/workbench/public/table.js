function columns(data) {
  return data.series.flatMap(series => series.type === 'candlestick'
    ? ['开', '高', '低', '收'].map((part, index) => ({
      label: `${series.label} · ${part} (${series.unit})`,
      value: i => series.values[i]?.[[0, 3, 2, 1][index]] ?? null
    }))
    : [{ label: `${series.label} (${series.unit})`, value: i => series.values[i] }]);
}

export function chartTable(data, limit = Infinity) {
  const fields = columns(data);
  const offset = Math.max(0, data.dates.length - limit);
  return {
    header: ['日期', ...fields.map(field => field.label)],
    rows: data.dates.slice(offset).map((date, i) => [date, ...fields.map(field => field.value(i + offset))])
  };
}

export function chartCsv(data) {
  const { header, rows } = chartTable(data);
  const escapeCell = value => {
    if (value === null || value === undefined) return '';
    if (typeof value === 'number') return String(value);
    const text = /^[=+\-@\t\r\n]/.test(value) ? "'" + value : value;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  return '\uFEFF' + [header, ...rows].map(row => row.map(escapeCell).join(',')).join('\r\n') + '\r\n';
}
