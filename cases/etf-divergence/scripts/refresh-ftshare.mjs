import { cp, mkdir, mkdtemp, rename, rm, writeFile, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { collectorClient } from '../../etf/scripts/lib/client.mjs';
import { chinaDate, dateISO, dateInt } from '../../etf/src/server/model.js';
import { indexes, readMarketArchive } from './market-snapshot.mjs';

const [archive, start, end, output, observations] = process.argv.slice(2);
if (!archive || !output || ![start, end].every(date => /^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) ||
    start > end || end > chinaDate() || Date.parse(end) - Date.parse(start) > 200 * 86400000) {
  throw new Error('Usage: node refresh-ftshare.mjs <FtShare archive> <start> <end> <private snapshot> [authorized observations]');
}
const feed = observations ? JSON.parse(await readFile(observations, 'utf8')) : null;
if (feed && (feed.provider !== 'FtShare' || feed.start !== start || feed.end !== end ||
    !Number.isFinite(Date.parse(feed.retrievedAt)))) throw new Error('FtShare observations do not match the requested window');
const client = feed ? null : await collectorClient();
const dates = client && await client.call('ft_v1_time_trading_calendar', {
  market: 'cn', start_date: dateInt(start), end_date: dateInt(end)
});
const calendar = feed ? feed.tradeDates : (Array.isArray(dates.data) ? dates.data[0] : dates.data)?.trade_dates;
if (!Array.isArray(calendar) || !calendar.length) throw new Error('FtShare returned no trading dates for the refresh window');
const tradingDays = new Set(calendar.map(dateISO));
const previous = await readMarketArchive(resolve(archive));
if (start > previous.source.marketDate) throw new Error('The refresh window must overlap the archive');

const temporary = await mkdtemp(join(tmpdir(), 'ftshare-divergence-refresh-'));
try {
  await cp(resolve(archive), temporary, { recursive: true });
  const read = async file => JSON.parse(await readFile(join(temporary, file), 'utf8'));
  const merge = async (file, fresh, date) => {
    if (!Array.isArray(fresh)) throw new Error('FtShare returned an invalid observation set for ' + file);
    const rows = new Map((await read(file)).map(row => [date(row), row]));
    const received = new Set();
    for (const row of fresh) {
      const day = date(row);
      if (!tradingDays.has(day) || day < start || day > end || received.has(day)) {
        throw new Error('Unexpected FtShare date for ' + file);
      }
      received.add(day);
      rows.set(day, row);
    }
    await writeFile(join(temporary, file), JSON.stringify([...rows.values()]), { mode: 0o600 });
  };
  for (const row of await read('universe.json')) {
    if (!/^[0-9]{6}\.(SH|SZ)$/.test(row.symbol)) throw new Error('Invalid ETF symbol in research universe');
    const code = row.symbol.slice(0, 6);
    const params = { etf_code: row.symbol, start_date: dateInt(start), end_date: dateInt(end) };
    const shares = feed ? feed.funds?.[row.symbol]?.shares : await client.pages('ft_v2_etf_share', { ...params, stati_perd: '日' });
    await merge('share/' + code + '.json', shares, item => dateISO(item.trade_date));
    const navs = feed ? feed.funds?.[row.symbol]?.nav : await client.pages('ft_v2_etf_net_value', params);
    await merge('nav/' + code + '.json', navs, item => dateISO(item.nav_date));
  }
  for (const symbol of indexes) {
    const values = feed ? feed.indexes?.[symbol] : (await client.call('ft_v1_index_candlesticks', {
      symbol, interval_unit: 'Day', adjust_kind: 'none',
      since_ts_millis: Date.parse(start + 'T00:00:00+08:00'),
      until_ts_millis: Date.parse(end + 'T23:59:59+08:00'), limit: 200
    })).data;
    await merge('index/' + symbol.slice(0, 6) + '.json', values, row => chinaDate(Number(row.ts_millis)));
  }
  const snapshot = await readMarketArchive(temporary, {
    kind: 'api', retrievedAt: feed?.retrievedAt ?? new Date().toISOString(), refreshWindow: { start, end }
  });
  if (snapshot.source.marketDate < previous.source.marketDate || snapshot.source.flowDate < previous.source.flowDate) {
    throw new Error('FtShare collection cannot move the latest valid observation backward');
  }
  const destination = resolve(output);
  await mkdir(dirname(destination), { recursive: true });
  const pending = destination + '.' + process.pid + '.tmp';
  await writeFile(pending, JSON.stringify(snapshot), { mode: 0o600 });
  await rename(pending, destination);
  console.log(JSON.stringify(snapshot.source));
} finally {
  await rm(temporary, { recursive: true, force: true });
}
