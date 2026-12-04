// Share complete FtShare ETF history reads across local collectors for one hour.
import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const fields = { ft_v2_etf_share: 'trade_date', ft_v2_etf_net_value: 'nav_date' };
const lifetime = 3600000;
function adjacent(date, days) {
  const s = String(date);
  const d = new Date(s.slice(0,4) + '-' + s.slice(4,6) + '-' + s.slice(6) + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return Number(d.toISOString().slice(0,10).replaceAll('-', ''));
}

export function sharedFundPages(directory, fetchPages, now = Date.now) {
  // Scheduled processes already share the collection lock. Serialize same-fund reads within a process.
  const pending = new Map();
  return async function pages(name, args) {
    const field = fields[name];
    const {etf_code, start_date: start, end_date: end, stati_perd, ...extra} = args;
    const symbol = String(etf_code).match(/^(5\d{5})(?:\.SH)?$|^(1\d{5})(?:\.SZ)?$/);
    if (!field || !symbol || Object.keys(extra).length || !Number.isInteger(start) || !Number.isInteger(end) ||
        !/^\d{8}$/.test(String(start)) || !/^\d{8}$/.test(String(end)) || start > end ||
        (field === 'trade_date' ? stati_perd !== '日' : stati_perd !== undefined)) return fetchPages(name,args);
    const code = symbol[1] || symbol[2];
    const file = new URL('fund-' + code + '-' + field + '.json', directory);
    async function readRange() {
      let segments = [];
      try {
        const stored = JSON.parse(await readFile(file, 'utf8'));
        segments = stored.filter(part => part.time <= now() && now() - part.time < lifetime);
      } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      }
      const relevant = segments.filter(p => p.end >= start && p.start <= end).sort((a,b) => a.start-b.start);
      let cursor = start;
      const gaps = [];
      for (const p of relevant) {
        if (cursor < p.start) gaps.push([cursor, adjacent(p.start,-1)]);
        cursor = Math.max(cursor, adjacent(p.end,1));
      }
      if (cursor <= end) gaps.push([cursor,end]);
      const results = relevant.flatMap(p => p.rows.filter(row => row[field] >= start && row[field] <= end));
      const additions = [];
      for (const [from,to] of gaps) {
        const rows = await fetchPages(name,{...args,start_date:from,end_date:to});
        results.push(...rows);
        if (!rows.length) continue;
        if (!rows.every(row => row.trade_code === code+'.OF' && Number(row[field]) >= from && Number(row[field]) <= to &&
             (field !== 'trade_date' || row.statistics_period === '日'))) {
          return gaps.length===1 && from===start && to===end ? rows : fetchPages(name,args);
        }
        // A not-yet-published trailing day can be requested again on the next refresh.
        const last = rows.reduce((latest,row)=>Math.max(latest,Number(row[field])),from);
        additions.push({start:from,end:last,time:now(),rows});
      }
      if (additions.length) {
        const tmp = new URL(file.href + '.' + randomUUID());
        try {
          await writeFile(tmp, JSON.stringify([...segments,...additions]),{flag:'wx',mode:0o600});
          await rename(tmp,file);
        } finally { await rm(tmp,{force:true}); }
      }
      return results.sort((a,b) => Number(b[field])-Number(a[field]));
    }
    const key = file.href;
    const job = (pending.get(key) || Promise.resolve()).catch(()=>{}).then(readRange);
    pending.set(key,job);
    try { return await job; }
    finally { if (pending.get(key) === job) pending.delete(key); }
  };
}
