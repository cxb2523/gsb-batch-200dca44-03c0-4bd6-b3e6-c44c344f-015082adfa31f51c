// Validate an already prepared chart view. Only presentation fields may reach the site.
function object(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) throw Error('Unexpected VIX chart field');
}

function items(value, allowed) {
  if (!Array.isArray(value)) throw Error('Expected VIX chart items');
  for (const row of value) object(row, allowed);
}

export function validateVixCharts(view) {
  object(view, ['asOf', 'minDate', 'calendar', 'series', 'etfs', 'quality', 'audit', 'update']);
  if (!Array.isArray(view.calendar) || !view.calendar.length || view.calendar.length > 252 ||
      view.calendar.at(-1) !== view.asOf || view.calendar[0] !== view.minDate ||
      view.calendar.some(date => !/^\d{4}-\d{2}-\d{2}$/.test(date))) throw Error('Invalid VIX chart calendar');
  for (const [series, fields] of [[view.series, ['date', 'close', 'vix', 'status', 'warning']],
    [view.etfs, ['date', 'close', 'netFlow', 'flowStatus', 'qualityFlags']]]) {
    items(series, ['id', 'name', 'symbol', 'records']);
    for (const item of series) items(item.records, fields);
  }
  if (view.update) object(view.update, ['runId']);
  if (view.quality) {
    object(view.quality, ['completeThrough', 'status', 'funds', 'issues']);
    items(view.quality.funds, ['id', 'latest', 'pending']);
    for (const fund of view.quality.funds) object(fund.latest, ['price', 'vix', 'flow']);
    items(view.quality.issues, ['symbol', 'date', 'code', 'severity']);
  }
  if (view.audit) { object(view.audit, ['flows']); items(view.audit.flows, ['symbol', 'first']); }
  return view;
}
