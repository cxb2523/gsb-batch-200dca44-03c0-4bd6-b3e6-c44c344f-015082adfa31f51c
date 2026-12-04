const dataPaths = new Set(['/api/board', '/api/live', '/api/cumulative', '/api/vix/charts', '/api/basis/charts', '/api/divergence/charts', '/api/resolve', '/api/search', '/api/instruments', '/api/dates', '/api/catalog', '/api/daily']);
const windowMs = 10_000;
const requestsPerWindow = 12;
const visitorCapacity = 4096;
const visitors = new Map();

// A local burst guard complements the fixed-size views. Counters live in each edge isolate.
export function limitPresentation(request, path, now = Date.now()) {
  if (!dataPaths.has(path) && !path.startsWith('/api/sector-flow/')) return null;
  const site = request.headers.get('sec-fetch-site');
  const origin = request.headers.get('origin');
  if (site === 'cross-site' || site === 'same-site' || (origin && origin !== new URL(request.url).origin)) return Response.json({ error: '请从 FtShare 看板查看数据' },
    { status: 403, headers: { 'cache-control': 'no-store' } });
  const visitor = request.cf && request.headers.get('cf-connecting-ip');
  if (!visitor) return null;
  let entry = visitors.get(visitor);
  if (!entry || now >= entry.until) {
    if (visitors.size >= visitorCapacity && !entry) {
      for (const [key, bucket] of visitors) if (now >= bucket.until) visitors.delete(key);
      if (visitors.size >= visitorCapacity) return Response.json({ error: '请求繁忙，请稍后重试' }, {
        status: 429, headers: { 'retry-after': '10', 'cache-control': 'no-store' }
      });
    }
    entry = { until: now + windowMs, count: 0 };
    visitors.set(visitor, entry);
  }
  if (++entry.count <= requestsPerWindow) return null;
  return Response.json({ error: '请求过于频繁，请稍后重试' }, {
    status: 429, headers: { 'retry-after': String(Math.ceil((entry.until - now) / 1000)), 'cache-control': 'no-store' }
  });
}
