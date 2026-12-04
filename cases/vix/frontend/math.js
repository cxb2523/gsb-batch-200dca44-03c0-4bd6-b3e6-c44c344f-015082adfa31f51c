// Formatting helpers for the published chart view.
export const isNum = value => typeof value === 'number' && Number.isFinite(value);

export function dateAtOrBefore(dates, date) {
  return dates.findLastIndex(day => day <= date);
}

// Index and ETF prices share the first date with a valid price for every line.
export function normalizePrices(dates, groups) {
  const prices = groups.map(rows => new Map(rows.map(row => [row.date, row.close])));
  const baseDate = dates.find(day => prices.length && prices.every(line => isNum(line.get(day)) && line.get(day) > 0)) ?? null;
  const values = prices.map(line => dates.map(day => baseDate && day >= baseDate && isNum(line.get(day))
    ? line.get(day) / line.get(baseDate) * 100 : null));
  return {baseDate, values};
}

export function chartRecords(rows, strict = false) {
  return rows.map((row, index) => {
    const previous = rows[index - 1]?.close;
    const visible = (row.status === 'ok' || row.status === 'provided_value') && isNum(row.vix) && !(strict && row.warning);
    return {...row, vixShown: visible ? row.vix : null,
      returnPct: isNum(row.close) && isNum(previous) && previous > 0 ? (row.close / previous - 1) * 100 : null};
  });
}
