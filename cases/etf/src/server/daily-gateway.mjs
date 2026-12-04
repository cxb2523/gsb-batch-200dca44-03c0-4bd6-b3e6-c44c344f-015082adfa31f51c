// Reuse the existing read-only gateway and its response projections.
export function dailyGateway(create, embedded) {
  const fallback = create({seed: embedded});
  const routes = new Set(['/api/board','/api/health','/api/live','/api/cumulative']);
  let gateway = fallback, latest = embedded, selected = false, nextRead = 0, loading;
  async function reload(store) {
    try {
      const data = await store.get('etf:daily:display:v1', {type:'json',cacheTtl:60});
      if (data?.presentation === 2 && data.cloud_update?.archive_id &&
          typeof data.latest_market_date === 'string' && typeof data.latest_flow_date === 'string' &&
          data.latest_market_date >= (latest.latest_market_date ?? '') && data.latest_flow_date >= (latest.latest_flow_date ?? '') &&
          Date.parse(data.cloud_update.collected_at) >= (latest.cloud_update?.collected_at ? Date.parse(latest.cloud_update.collected_at) : -Infinity)) {
        if (!selected || data.cloud_update.archive_id !== latest.cloud_update.archive_id) {
          gateway = create({seed:data});
          latest = data;
          selected = true;
        }
      }
      nextRead = Date.now()+60000;
    } catch { nextRead = Date.now()+15000; }
  }
  return {async fetch(req,env,ctx) {
    if (!routes.has(new URL(req.url).pathname) || !env?.FTSHARE_CACHE) return fallback.fetch(req,env,ctx);
    if (Date.now()>=nextRead) {
      loading ??= reload(env.FTSHARE_CACHE).finally(()=>{loading=null});
      await loading;
    }
    const response = await gateway.fetch(req,env,ctx);
    const out = new Response(response.body,response);
    out.headers.set('x-ftshare-daily-source',selected?'published':'embedded');
    return out;
  }};
}
