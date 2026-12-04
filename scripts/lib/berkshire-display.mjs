const base = '/api/berkshire-13f/';
const quarter = /^[0-9]{4}Q[1-4]$/;
const visitors = new Map();
const period = 15 * 60_000;
const headers = {
  'cache-control': 'private, no-store',
  'cross-origin-resource-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex, nofollow'
};

function fail(status, error, extra = {}) {
  return Response.json({ error }, { status, headers: { ...headers, ...extra } });
}

function admit(visitor, route, kind, now) {
  let entry = visitors.get(visitor);
  if (!entry || now >= entry.expires) {
    if (visitors.size >= 4096) {
      for (const [id, old] of visitors) if (now >= old.expires) visitors.delete(id);
      if (visitors.size >= 4096) return 60;
    }
    entry = { expires: now + period, reset: now, count: 0, quarters: new Set(), pages: new Set(), points: new Set() };
    visitors.set(visitor, entry);
  }
  if (now >= entry.reset) {
    entry.reset = now + 10_000;
    entry.count = 0;
    entry.quarters.clear();
  }
  if (++entry.count > 48) return Math.ceil((entry.reset - now) / 1000);
  const budget = {
    quarter: [entry.quarters, 14, entry.reset], point: [entry.points, 32, entry.expires],
    positions: [entry.pages, 16, entry.expires], moves: [entry.pages, 16, entry.expires]
  }[kind];
  if (!budget) return 0;
  const [seen, max, reset] = budget;
  if (!seen.has(route) && seen.size >= max) return Math.ceil((reset - now) / 1000);
  seen.add(route);
  return 0;
}

const number = Number.isFinite;
const string = v => typeof v === 'string' && v.length <= 180;
const nullable = check => v => v === null || check(v);
const percent = nullable(number);
const day = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const png = v => typeof v === 'string' && v.length <= 65_536 && /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]+$/.test(v);
const tuple = (...types) => row => Array.isArray(row) && row.length === types.length && types.every((test, i) => test(row[i]));
const list = (limit, test) => rows => Array.isArray(rows) && rows.length <= limit && rows.every(test);
const pair = tuple(percent, percent);
const move = tuple(string, string, percent);
const position = tuple(string, nullable(string), number, number, number, nullable(string), percent, percent);
const isQuarter = s => typeof s === 'string' && quarter.test(s);
const eventLink = s => {
  if (typeof s !== 'string' || s.length > 512) return false;
  try {
    const url = new URL(s);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch { return false; }
};
const schemas = {
  calendar: { quarters: list(240, isQuarter), curve: png, axis: tuple(number, number, number), through: day },
  quarter: { label: isQuarter, filed: day, positions: Number.isSafeInteger, total: number, top5: number, top15: number,
    coverage: percent, returns: pair, cumulative: pair, day, leaders: list(15, tuple(string, nullable(string), number)),
    movesCount: Number.isSafeInteger, largestMoves: list(4, move), months: Number.isSafeInteger,
    heat: png, curveToDate: png, concentration: png },
  point: { quarter: isQuarter, date: day, cumulative: pair },
  positions: { page: Number.isSafeInteger, pages: Number.isSafeInteger, rows: list(8, position) },
  moves: { page: Number.isSafeInteger, pages: Number.isSafeInteger, rows: list(8, move) }
};

// Read only the fields needed to render this view, including when storage contains extra fields.
function displayFields(kind, stored) {
  const view = {};
  for (const [field, check] of Object.entries(schemas[kind])) {
    if (!check(stored[field])) throw new Error('Invalid display view');
    view[field] = stored[field];
  }
  if (kind === 'calendar' && stored.events !== undefined) {
    if (!list(100, tuple(day, string, string, string, eventLink))(stored.events)) throw new Error('Invalid events');
    view.events = stored.events;
  }
  return view;
}

export async function berkshireDisplay(request, env = {}) {
  const url = new URL(request.url);
  const path = url.pathname.slice(base.length);
  const [kind, label, page, ...extra] = path.split('/');
  const hasPage = kind === 'positions' || kind === 'moves';
  const valid = kind === 'calendar' ? path === 'calendar' :
    (hasPage || kind === 'point' || kind === 'quarter') && isQuarter(label) &&
    (hasPage ? /^[1-9][0-9]?$/.test(page) : page === undefined) && !extra.length;
  if (request.method !== 'GET') return fail(405, '仅支持页面读取', { allow: 'GET' });
  if (!url.pathname.startsWith(base) || !valid || url.search) return fail(404, '无此视图');
  if (request.headers.get('sec-fetch-site') !== 'same-origin' || request.headers.get('sec-fetch-mode') === 'navigate' ||
      (request.headers.has('origin') && request.headers.get('origin') !== url.origin)) return fail(403, '请从看板进入');
  const wait = admit(request.headers.get('cf-connecting-ip') || 'local', path, kind, Date.now());
  if (wait) return fail(429, '查看过于频繁，请稍后再试', { 'retry-after': String(wait) });
  if (!env.BERKSHIRE_VIEW_PREFIX || !env.FTSHARE_CACHE) return fail(503, '展示数据暂不可用');
  try {
    const text = await env.FTSHARE_CACHE.get(env.BERKSHIRE_VIEW_PREFIX + path);
    if (text == null) return fail(kind === 'calendar' ? 503 : 404, '本期数据暂不可用');
    if (typeof text !== 'string' || text.length > 200_000) return fail(503, '本期数据暂不可用');
    const view = displayFields(kind, JSON.parse(text));
    if ((hasPage && (view.page !== Number(page) || view.page > view.pages)) ||
        (kind === 'quarter' && view.label !== label) || (kind === 'point' && view.quarter !== label))
      return fail(503, '本期数据暂不可用');
    return Response.json(view, { headers });
  } catch { return fail(503, '本期数据暂不可用'); }
}
