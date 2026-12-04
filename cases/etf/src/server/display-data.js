const displayFields = (value, fields) => Object.fromEntries(
  fields.filter(key => value?.[key] !== undefined).map(key => [key, value[key]])
);

function minuteProfile(seed, rows, before) {
  const complete = rows.filter(([date, row]) =>
    date < before && !row.quality && row.bars.length === seed.minute_slots.length && row.bars.every(Number.isFinite)
  );
  const average = (items, field) => seed.minute_slots.map((_, i) => items.length
    ? items.reduce((sum, [, row]) => sum + row[field][i], 0) / items.length
    : null);
  const flows = new Map(seed.history.dates.map((date, i) => [date, seed.history.netflow[i]]));
  const normal = complete.filter(([date]) => Number.isFinite(flows.get(date)) && flows.get(date) <= 100);
  const event = complete.filter(([date]) => flows.get(date) > 100 &&
    !(date >= '2024-09-24' && date <= '2024-10-18') && !(date >= '2026-01-14' && date <= '2026-01-30'));
  const recentDates = new Set(seed.calendar.filter(date => date < before).slice(-20));
  const recent = complete.filter(([date, row]) => recentDates.has(date) && row.cumulative.every(Number.isFinite));
  const sampleDates = [...normal, ...event].map(([date]) => date).sort();
  const baselines = Object.fromEntries([20, 60].map(window => {
    const sample = complete.slice(0, window);
    return [window, { dates: sample.map(([date]) => date), bars: average(sample, 'bars') }];
  }));
  return {
    baselines,
    average: { count: recent.length, values: average(recent, 'cumulative') },
    cases: { event: average(event, 'bars'), normal: average(normal, 'bars'), eventCount: event.length,
      normalCount: normal.length, first: sampleDates[0] ?? null, last: sampleDates.at(-1) ?? null }
  };
}

export function displayMinuteProfile(seed, date) {
  if (!date) return undefined;
  return seed.minute_profiles?.findLast(item => item.from <= date)?.profile;
}

export function displayLive(value) {
  const live = displayFields(value, ['provider', 'date', 'fetched_at', 'slots', 'bars', 'coverage', 'closes',
    'pre_close', 'cumulative', 'amount', 'last_complete_minute', 'expected_flow_date', 'trading_dates']);
  if (value.warnings?.length) live.warnings = ['partial_coverage'];
  if (Array.isArray(value.table)) live.table = value.table.map(row =>
    displayFields(row, ['symbol', 'code', 'name', 'price', 'amount', 'pct']));
  return live;
}

// The deployment receives chart projections. The source collection and reconciliation archive stays private.
export function createDisplaySeed(seed) {
  if (seed.demo || seed.presentation === 2) return seed;
  const rows = Object.entries(seed.minutes).sort(([a], [b]) => b.localeCompare(a));
  const cutoffs = [...new Set([seed.live_snapshot?.date, seed.latest_market_date].filter(Boolean))].sort();
  const allArchived = minuteProfile(seed, rows, '9999-12-31');
  const last = rows[0]?.[0];
  const afterLast = last ? new Date(Date.parse(last) + 864e5).toISOString().slice(0, 10) : '0000-01-01';
  const minuteProfiles = cutoffs.filter(date => date < afterLast).map(from => ({ from, profile: minuteProfile(seed, rows, from) }));
  minuteProfiles.push({ from: afterLast, profile: allArchived });
  const minimumArchiveDate = seed.calendar.at(-25) ?? '0000-01-01';
  return {
    ...displayFields(seed, ['schema', 'provider', 'built_at', 'formula', 'flow_policy', 'latest_flow_date',
      'latest_market_date', 'minute_slots']),
    presentation: 2,
    sources: seed.sources,
    fund_count: seed.universe.length,
    universe: seed.universe.filter(row => row.is_core_basket).map(row =>
      displayFields(row, ['symbol', 'name', 'bucket', 'is_core_basket'])),
    calendar: seed.calendar.slice(-25),
    history: displayFields(seed.history, ['dates', 'amount', 'idx', 'netflow', 'flow_coverage', 'flow_expected']),
    broad: {
      ...displayFields(seed.broad, ['dates', 'cats', 'total', 'series', 'coverage']),
      issues: Object.fromEntries(Object.entries(seed.broad.issues ?? {}).map(([date, issues]) => [date,
        issues.map(item => displayFields(item, ['symbol', 'name', 'bucket', 'reasons']))]))
    },
    minutes: Object.fromEntries(rows.filter(([date, row]) => date >= minimumArchiveDate && !row.quality)
      .slice(0, 20).map(([date, row]) => [date, { cumulative: row.cumulative }])),
    minute_profiles: minuteProfiles,
    core_fund_daily: seed.core_fund_daily && { date: seed.core_fund_daily.date,
      rows: seed.core_fund_daily.rows.map(row => displayFields(row, ['symbol', 'flow'])) },
    cloud_update: displayFields(seed.cloud_update, ['archive_id', 'collected_at']),
    live_snapshot: seed.live_snapshot && displayLive(seed.live_snapshot)
  };
}
