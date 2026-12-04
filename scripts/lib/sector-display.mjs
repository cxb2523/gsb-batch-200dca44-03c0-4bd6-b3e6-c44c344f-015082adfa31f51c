// Both publishers validate their records before writing. Visitors only read dated views.
async function readValue(cache, key) {
  try { return await cache?.get(key); } catch { return null; }
}

async function readDay(cache, key, day) {
  const value = await readValue(cache, key);
  if (!value) return null;
  try {
    const {data} = JSON.parse(value);
    if (data?.date !== day || !Number.isInteger(data.last) || data.last < 0 || data.last > 241 ||
        !Array.isArray(data.boards) || !data.boards.some(board => Number.isFinite(board?.v?.[Math.min(data.last, 240)]))) return null;
    return {value, minute: data.last, settled: data.live === false && data.last >= 240};
  } catch { return null; }
}

export async function sectorDisplay(request, cache, now = Date.now()) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, {status:405});
  const path = new URL(request.url).pathname;
  let value;
  if (path === '/api/sector-flow/week') {
    value = await readValue(cache, 'sector:week');
  } else {
    const day = /^\/api\/sector-flow\/day\/(\d{8})$/.exec(path)?.[1];
    const chinaDay = ms => new Date(ms + 8 * 3600000).toISOString().slice(0,10).replaceAll('-','');
    if (!day || day < chinaDay(now - 6 * 86400000) || day > chinaDay(now)) return new Response(null, {status:404});
    const primary = await readDay(cache, 'sector:day:' + day, day);
    let best = primary;
    if (!primary?.settled) {
      const standby = await readDay(cache, 'sector:standby:' + day, day);
      if (standby && (!primary || standby.minute > primary.minute)) best = standby;
    }
    value = best?.value;
  }
  const headers = {'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-robots-tag':'noindex, nofollow','x-content-type-options':'nosniff'};
  if (!value) return new Response(request.method === 'HEAD' ? null : '{"error":"行情快照暂不可用"}', {status:503, headers});
  return new Response(request.method === 'HEAD' ? null : value, {headers});
}
