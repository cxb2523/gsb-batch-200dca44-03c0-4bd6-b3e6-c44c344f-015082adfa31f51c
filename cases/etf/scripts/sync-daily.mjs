// Run from the authorized, single-writer collector after restoring a verified archive.
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { validateSeed } from './lib/seed.mjs';
import { verifyRadarSnapshot } from './lib/cloud-publication.mjs';
import { createDisplaySeed } from '../src/server/display-data.js';
import { createReadOnlyService } from '../src/server/read-only.js';

function setting(name) {
  if (!process.env[name]) throw new Error('Missing configuration: ' + name);
  return process.env[name];
}
const seed = validateSeed(JSON.parse(await readFile(setting('FTSHARE_SEED_FILE'), 'utf8')), 'live');
if (seed.presentation || !seed.cloud_update?.archive_id) throw new Error('Expected a restored ETF archive');
verifyRadarSnapshot(seed);
const display = JSON.parse(JSON.stringify(createDisplaySeed(seed)));
const origin = new URL(setting('FTSHARE_SITE_ORIGIN'));
if (origin.protocol !== 'https:' || origin.username || origin.password) throw new Error('Expected an HTTPS site origin');
const account = setting('CLOUDFLARE_ACCOUNT_ID'), namespace = setting('FTSHARE_CACHE_NAMESPACE_ID');
if (![account, namespace].every(id => /^[a-f0-9]{32}$/i.test(id))) throw new Error('Invalid storage configuration');
const storage = 'https://api.cloudflare.com/client/v4/accounts/' + account
  + '/storage/kv/namespaces/' + namespace + '/values/etf%3Adaily%3Adisplay%3Av1';
const authorization = 'Bearer ' + setting('CLOUDFLARE_API_TOKEN');
async function stored(method, body) {
  const response = await fetch(storage, {method, body, headers: {authorization}, redirect: 'error', signal: AbortSignal.timeout(30000)});
  if (method === 'GET' && response.status === 404) return null;
  if (!response.ok) throw new Error('Shared storage returned HTTP ' + response.status);
  return response.json();
}
async function published(route) {
  const response = await fetch(new URL('/api/' + route, origin), {headers: {referer: origin.origin + '/etf/'},
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(12000)});
  if (!response.ok) throw new Error('Dashboard returned HTTP ' + response.status);
  return {source: response.headers.get('x-ftshare-daily-source'), data: await response.json()};
}
function checkDates(previous) {
  const stamp = Date.parse(display.cloud_update.collected_at);
  if (!(display.latest_market_date >= previous.latest_market_date && display.latest_flow_date >= previous.latest_flow_date
      && stamp >= Date.parse(previous.cloud_update?.collected_at))) throw new Error('Archive would move a published date backwards');
}
checkDates((await published('health')).data);
const prior = await stored('GET');
if (prior) checkDates(prior);
if (prior?.cloud_update?.archive_id === display.cloud_update.archive_id) {
  if (!isDeepStrictEqual(prior, display)) throw new Error('Archive identifier has conflicting contents');
} else {
  const result = await stored('PUT', JSON.stringify(display));
  if (!result.success) throw new Error('Storage did not confirm the update');
}
for (let attempt = 0; ; attempt++) {
  try {
    const [health, board] = await Promise.all([published('health'), published('board')]);
    const expected = JSON.parse(JSON.stringify(createReadOnlyService(display).seed()));
    if (health.source !== 'published' || board.source !== 'published'
        || health.data.cloud_update?.archive_id !== display.cloud_update.archive_id
        || health.data.latest_market_date !== display.latest_market_date || health.data.latest_flow_date !== display.latest_flow_date
        || !isDeepStrictEqual(board.data, expected)) throw new Error('Dashboard readback differs from the verified archive');
    console.log('ETF daily snapshot verified on the dashboard');
    break;
  } catch (error) {
    if (attempt >= 12) throw error;
    await delay(10000);
  }
}
