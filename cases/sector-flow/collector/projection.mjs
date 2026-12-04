const select = (value, keys) => Object.fromEntries(keys.filter(k => value?.[k] !== undefined).map(k => [k, value[k]]));
export function projection(source, day) {
  if (source?.date !== day || !Number.isInteger(source.last) || source.last < 0 || source.last > 241 ||
      !Array.isArray(source.boards) || !source.boards.length || !Array.isArray(source.market?.indices) ||
      !source.boards.every(b => typeof b.name === 'string' && /^BK\d+$/.test(b.code) && Array.isArray(b.v)
        && b.v.some(Number.isFinite) && b.v.every(v => v === null || Number.isFinite(v)))) throw Error('Invalid sector observation');
  const data = select(source, ['date','live','last','asof','fetched','sdk','map','minuteCoverage','latestPublished',
    'industryCount','conceptCount','selection','catalogDate','inputCount','outputCount','rankingAt']);
  const codes = new Set();
  function quote(row) {
    if (!row) return null;
    const out = select(row, ['m','n']);
    for (const side of ['up','down']) {
      out[side] = (row[side] ?? []).map(([code,price,change]) => {
        if (!/^\d{6}$/.test(code) || !Number.isFinite(price) || !Number.isFinite(change)) throw Error('Invalid stock quote');
        codes.add(code);
        return [code,price,change];
      });
    }
    return out;
  }
  data.boards = source.boards.map(b => ({ ...select(b,['code','name','kind','n','matched','v','settled','official','level']),
    q:b.q.map(quote), latestQ:quote(b.latestQ) }));
  data.names = Object.fromEntries([...codes].filter(c => typeof source.names?.[c] === 'string').map(c => [c,source.names[c]]));
  const m = source.market;
  data.market = { points:m.points.map(p => select(p,['m','n','v','raw'])), indices:m.indices.map(i => select(i,['name','code','points','prev'])),
    dapan:select(m.dapan,['main_net']), livePoint:m.livePoint ? select(m.livePoint,['m','n','v','raw']) : null, ...select(m,['count']) };
  const prohibited = /(?:ftshare_sk_|ghp_|github_pat_)[A-Za-z0-9_-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}|\/(?:Users|home)\/[^/]+\//i;
  if (prohibited.test(JSON.stringify(data))) throw Error('Unexpected metadata in sector source');
  return data;
}
