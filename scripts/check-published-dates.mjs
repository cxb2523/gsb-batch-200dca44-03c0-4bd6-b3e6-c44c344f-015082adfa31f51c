// Read-only comparison of existing chart projections and verified display results.
import { validateVixCharts } from './lib/vix-display.mjs';
import { readFile } from 'node:fs/promises';

const [vixPath, divergencePath] = process.argv.slice(2);
if (!vixPath || !divergencePath) throw new Error('Usage: node scripts/check-published-dates.mjs <approved VIX chart view> <local divergence snapshot>');

const origin = 'https://etf.jtxaionline.com';
async function published(name, page) {
  const response = await fetch(origin + '/api/' + name + '/charts', {
    headers: { referer: origin + page }, signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error(name + ' chart request returned ' + response.status);
  return response.json();
}

function compare(name, local, live) {
  if (![local, live].every(date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date))) {
    throw new Error(name + ' is missing a comparison date');
  }
  const state = local === live ? 'match' : local > live ? 'production-behind' : 'local-behind';
  if (state !== 'match') process.exitCode = 1;
  console.log([name, local, live, state].join('\t'));
}

const [localVix, liveVix, localDivergence, liveDivergence] = await Promise.all([
  readFile(vixPath, 'utf8').then(JSON.parse).then(validateVixCharts), published('vix', '/vix/'),
  readFile(divergencePath, 'utf8').then(JSON.parse), published('divergence', '/cases/etf-divergence/')
]);
if (!localVix.quality.funds.length) throw new Error('Empty local VIX fund list');
const localFunds = new Map(localVix.quality.funds.map(fund => [fund.id, fund.latest]));
const liveFunds = new Map(liveVix.quality.funds.map(fund => [fund.id, fund.latest]));
console.log('series\tlocal\tproduction\tstatus');
for (const id of new Set([...localFunds.keys(), ...liveFunds.keys()])) {
  for (const field of ['vix', 'price', 'flow']) {
    compare('vix/' + id + '/' + field, localFunds.get(id)?.[field], liveFunds.get(id)?.[field]);
  }
}
for (const field of ['marketDate', 'flowDate']) {
  compare('divergence/' + field, localDivergence.source[field], liveDivergence.source[field]);
}
