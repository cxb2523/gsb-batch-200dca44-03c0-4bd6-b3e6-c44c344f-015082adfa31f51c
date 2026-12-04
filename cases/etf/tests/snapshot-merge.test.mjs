import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mergeSnapshot } from '../scripts/lib/merge-snapshot.mjs';
import { validateSeed } from '../scripts/lib/seed.mjs';

const example = JSON.parse(await readFile(new URL('../data/demo-seed.json', import.meta.url), 'utf8'));
const live = () => { const s = structuredClone(example); delete s.demo; s.provider = 'FTShare'; return s; };
const DAY = 5;
const category = example.broad.cats[0];

test('recollection retains previously complete historical aggregates when the API no longer returns old records', () => {
  const previous = live(), next = live();
  const oldSeries = previous.broad.series[category][DAY];
  const oldValid = previous.broad.coverage[category].valid[DAY];
  const oldExpected = previous.broad.coverage[category].expected[DAY];
  const oldTotal = previous.broad.total[DAY];
  const oldFlow = previous.history.netflow[DAY];
  // The recollection window no longer carries this day: category value and basket flow vanish.
  next.broad.series[category][DAY] = null;
  next.broad.coverage[category].valid[DAY] = 0;
  next.broad.total[DAY] = null;
  next.broad.issues[next.broad.dates[DAY]] = [{ symbol: '510300.SH', bucket: category, reasons: ['share_missing'] }];
  next.history.netflow[DAY] = null;
  next.history.flow_coverage[DAY] = 0;

  const merged = validateSeed(mergeSnapshot(previous, next), 'live');
  // Old category aggregate and its coverage counts are preserved, not left as a gap.
  assert.equal(merged.broad.series[category][DAY], oldSeries);
  assert.deepEqual([merged.broad.coverage[category].valid[DAY], merged.broad.coverage[category].expected[DAY]], [oldValid, oldExpected]);
  assert.equal(merged.broad.total[DAY], oldTotal);
  // Basket-level flow keeps the old coverage/expected counts as well.
  assert.equal(merged.history.netflow[DAY], oldFlow);
  assert.deepEqual([merged.history.flow_coverage[DAY], merged.history.flow_expected[DAY]], [previous.history.flow_coverage[DAY], previous.history.flow_expected[DAY]]);
  assert.equal(merged.latest_flow_date, previous.latest_flow_date);
  // A retained complete day is neither an issue nor a missing day and is counted as preserved.
  assert.equal(merged.broad.issues[merged.broad.dates[DAY]], undefined);
  assert.equal(merged.source_audit.missing_days, 0);
  assert.equal(merged.source_audit.preserved_category_days, 1);
  assert.equal(merged.source_audit.previous_snapshot_build, previous.built_at);
});

test('a changed expected constituent count blocks reuse of the old aggregate', () => {
  const previous = live(), next = live();
  const grown = previous.broad.coverage[category].expected[DAY] + 1;
  // Simulate a newly listed fund joining the category: the fresh cell is incomplete with a larger expected count.
  next.broad.series[category][DAY] = null;
  next.broad.coverage[category].valid[DAY] = 0;
  next.broad.coverage[category].expected[DAY] = grown;
  next.broad.total[DAY] = null;

  const merged = validateSeed(mergeSnapshot(previous, next), 'live');
  assert.equal(merged.broad.series[category][DAY], null);
  assert.equal(merged.broad.coverage[category].expected[DAY], grown);
  assert.equal(merged.broad.coverage[category].valid[DAY], 0);
  assert.equal(merged.broad.total[DAY], null);
  assert.equal(merged.source_audit.preserved_category_days, 0);
});

test('a day missing in both snapshots is not retained or counted as preserved', () => {
  const previous = live(), next = live();
  previous.broad.series[category][DAY] = null;
  previous.broad.coverage[category].valid[DAY] = 0;
  next.broad.series[category][DAY] = null;
  next.broad.coverage[category].valid[DAY] = 0;

  const merged = validateSeed(mergeSnapshot(previous, next), 'live');
  assert.equal(merged.broad.series[category][DAY], null);
  assert.equal(merged.broad.coverage[category].valid[DAY], 0);
  assert.equal(merged.broad.total[DAY], null);
  assert.equal(merged.source_audit.preserved_category_days, 0);
  // The gap still lies on/before the latest valid flow day, so it is a missing day.
  assert.ok(merged.broad.dates[DAY] <= merged.latest_flow_date);
  assert.equal(merged.source_audit.missing_days, 1);
});

test('missing days stop at the latest valid flow date', () => {
  const previous = live(), next = live();
  const last = next.broad.dates.length - 1;
  // The most recent day failed collection in both snapshots for one category and for the basket flow.
  for (const seed of [previous, next]) {
    seed.broad.series[category][last] = null;
    seed.broad.coverage[category].valid[last] = 0;
    seed.broad.total[last] = null;
    seed.history.netflow[last] = null;
    seed.history.flow_coverage[last] = 0;
  }

  const merged = validateSeed(mergeSnapshot(previous, next), 'live');
  const expectedLatest = merged.broad.dates[last - 1];
  assert.equal(merged.latest_flow_date, expectedLatest);
  assert.equal(merged.broad.dates[last], next.broad.dates[last]);
  assert.ok(merged.broad.dates[last] > merged.latest_flow_date);
  // The null day after the latest valid flow date must not inflate the missing-day count.
  assert.equal(merged.source_audit.missing_days, 0);
  assert.equal(merged.source_audit.preserved_category_days, 0);
});

test('the merged snapshot passes validateSeed across retention, growth and gap cases', () => {
  const previous = live(), next = live();
  const retainIndex = 3, growthIndex = 7, gapIndex = 9;
  // Retainable cell: identical expected count, fresh value missing.
  next.broad.series[category][retainIndex] = null;
  next.broad.coverage[category].valid[retainIndex] = 0;
  next.history.netflow[retainIndex] = null;
  next.history.flow_coverage[retainIndex] = 0;
  // Non-retainable cell: expected constituent count changed.
  next.broad.series[category][growthIndex] = null;
  next.broad.coverage[category].valid[growthIndex] = 0;
  next.broad.coverage[category].expected[growthIndex] = previous.broad.coverage[category].expected[growthIndex] + 1;
  // Gap present in both snapshots.
  for (const seed of [previous, next]) {
    seed.broad.series[category][gapIndex] = null;
    seed.broad.coverage[category].valid[gapIndex] = 0;
  }
  const merged = mergeSnapshot(previous, next);
  assert.doesNotThrow(() => validateSeed(structuredClone(merged), 'live'));
  const validated = validateSeed(merged, 'live');
  assert.equal(validated.broad.series[category][retainIndex], previous.broad.series[category][retainIndex]);
  assert.equal(validated.broad.series[category][growthIndex], null);
  assert.equal(validated.broad.series[category][gapIndex], null);
  assert.equal(validated.source_audit.preserved_category_days, 1);
  // Both the grown-constituent day and the day missing in both snapshots are incomplete.
  assert.equal(validated.source_audit.missing_days, 2);
});

test('changed member classification cannot silently reuse an old aggregate', () => {
  const old = live(), next = live();
  next.universe[0].bucket = '其他宽基';
  assert.throws(() => mergeSnapshot(old, next), /different members/);
  assert.throws(() => mergeSnapshot(example, next));
});

test('a formula change rejects the overwrite instead of merging', () => {
  const previous = live(), next = live();
  next.formula = 'exchange_aligned_shares_verified_events_v99';
  assert.throws(() => mergeSnapshot(previous, next), /different members or formula/);
});

test('a first snapshot with no previous one is returned untouched', () => {
  const next = live();
  assert.equal(mergeSnapshot(null, next), next);
});
