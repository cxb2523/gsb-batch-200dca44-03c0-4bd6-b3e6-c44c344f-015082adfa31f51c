import { assetTypes, createInstrumentRegistry, markets } from './instruments.js';
import { searchInstruments } from '../public/catalog.js';
import { isLegacyView } from './view.js';
import { requireViewConfig } from '../public/view-config.js';

export const assetFiles = [
  ['/workbench', 'workspace.html', 'text/html'],
  ['/create', 'create.html', 'text/html'],
  ['/preview', 'preview.html', 'text/html'],
  ['/create.js', 'create.js', 'application/javascript'],
  ['/preview.js', 'preview.js', 'application/javascript'],
  ['/drafts.js', 'drafts.js', 'application/javascript'],
  ['/preview-render.js', 'preview-render.js', 'application/javascript'],
  ['/case-export.js', 'case-export.js', 'application/javascript'],
  ['/community-case.js', 'community-case.js', 'application/javascript'],
  ['/view-config.js', 'view-config.js', 'application/javascript'],
  ['/author.css', 'author.css', 'text/css'],
  ['/legacy', 'index.html', 'text/html'],
  ['/workspace.js', 'workspace.js', 'application/javascript'],
  ['/catalog.js', 'catalog.js', 'application/javascript'],
  ['/observations.js', 'observations.js', 'application/javascript'],
  ['/table.js', 'table.js', 'application/javascript'],
  ['/workspace.css', 'workspace.css', 'text/css'],
  ['/ftai-mark.svg', 'ftai-mark.svg', 'image/svg+xml'],
  ['/workbench-base.css', 'style.css', 'text/css'],
  ['/app.js', 'app.js', 'application/javascript'],
  ['/charts.js', 'charts.js', 'application/javascript']
];

const bodyLimit = 8192;
function send(status, type, payload, extra = {}) {
  return new Response(payload, { status, headers: {
    'Content-Type': `${type}; charset=utf-8`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    'Cache-Control': 'no-store',
    ...extra
  } });
}
const json = (status, payload, extra) => send(status, 'application/json', JSON.stringify(payload), extra);
const failure = (status, code, field, message, extra) => json(status, { error: { code, field, message } }, extra);

async function jsonRequest(request, operation) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return failure(415, 'INVALID_CONTENT_TYPE', 'body', '请求格式须为 application/json');
  }
  const reader = request.body?.getReader();
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let bytes = 0;
  let body = '';
  if (reader) {
    try {
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        bytes += chunk.value.byteLength;
        if (bytes > bodyLimit) return failure(413, 'BODY_TOO_LARGE', 'body', '配置不能超过 8 KiB');
        body += decoder.decode(chunk.value, { stream: true });
      }
      body += decoder.decode();
    } finally {
      reader.releaseLock();
    }
  }
  let input;
  try {
    input = JSON.parse(body);
  } catch {
    return failure(400, 'INVALID_JSON', 'body', '配置须为有效的 JSON');
  }
  try {
    return json(200, await operation(input));
  } catch (error) {
    if (error.status) return failure(error.status, error.code, error.field, error.message);
    console.error(error);
    return failure(500, 'INTERNAL_ERROR', 'body', '无法生成图表');
  }
}

export function createRequestHandler(workbench, assets, registry, { live, authorize } = {}) {
  const findInstruments = createInstrumentRegistry(workbench.catalog.datasets, registry);
  const agentApi = {
    name: 'FtShare 可视化工作台',
    version: workbench.catalog.version,
    catalog: { method: 'GET', path: '/api/catalog', description: '列出模板、快照、标的、指标、可用日期及配置样例。' },
    instruments: {
      method: 'GET', path: '/api/instruments',
      query: { q: '名称、简称或代码', market: markets, assetType: assetTypes, limit: '1 至 50，默认 10', offset: '从 0 开始' },
      description: '与网页共用的标的目录。chartData 列出快照、可画指标和覆盖区间。空数组表示尚无数据，sample 表示模拟样例。'
    },
    search: {
      method: 'GET', path: '/api/search', query: { q: '名称、代码或指标，例如 000300.SH', dataset: '可选数据集 ID', limit: '1 至 50，默认 10' },
      description: '返回可直接用于组图的 dataset、snapshot、instrument，以及该组合的指标、单位和覆盖区间。'
    },
    dates: { method: 'GET', path: '/api/dates', query: ['dataset', 'snapshot', 'instrument'], description: '该快照标的的有序观测日期。' },
    resolve: {
      method: 'POST', path: '/api/resolve', contentType: 'application/json',
      instructions: '用搜索结果的 dataset、snapshot、instrument 查找可用指标。presets[].config 提供版本 2 的看板示例。',
      seriesExample: { ...workbench.catalog.presets[0].config.charts[0].series[0] },
      formulaExample: workbench.catalog.presets.find(item => item.id === 'research').config.charts[0].formulas[0],
      result: '用请求的站点地址拼接响应中的 viewUrl。版本 2 的实际覆盖见 charts[].data.actualRange。版本 1 配置仍可用。',
      error: '根据 error.field 和 error.code 修正配置，可同时参考 error.message。'
    }
  };
  if (live) agentApi.load = {
    method: 'POST', path: '/api/load', contentType: 'application/json',
    example: { instrument: 'stock:CN:600519.SH', start: '2026-10-01', end: '2026-11-24' },
    description: '为目录标的加载固定日期区间。返回 chartData、缓存状态和采集时间，可将引用交给 /api/resolve。'
  };

  return async request => {
    const url = new URL(request.url);
    const path = url.pathname;
    if ((path === '/api' || path.startsWith('/api/')) && authorize && !authorize(request)) {
      return failure(401, 'ACCESS_REQUIRED', null, '此实例的数据接口需要授权');
    }
    if (path === '/api' && request.method === 'GET') return json(200, agentApi);
    if (path === '/api/catalog' && request.method === 'GET') return json(200, workbench.catalog);
    if (path === '/api/instruments' && request.method === 'GET') {
      const query = new URLSearchParams(url.search);
      const q = query.get('q') ?? '';
      const market = query.get('market') ?? '';
      const assetType = query.get('assetType') ?? '';
      const limit = Number(query.get('limit') ?? 10);
      const offset = Number(query.get('offset') ?? 0);
      if (q.length > 100) return failure(422, 'INVALID_QUERY', 'q', '搜索词不能超过 100 字符');
      if (market && !markets.includes(market)) return failure(422, 'INVALID_MARKET', 'market', '不支持该市场');
      if (assetType && !assetTypes.includes(assetType)) return failure(422, 'INVALID_ASSET_TYPE', 'assetType', '不支持该资产类型');
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
        return failure(422, 'INVALID_LIMIT', 'limit', 'limit 须为 1 至 50 的整数');
      }
      if (!Number.isSafeInteger(offset) || offset < 0) return failure(422, 'INVALID_OFFSET', 'offset', 'offset 须为非负整数');
      const found = findInstruments({ q, market, assetType, limit, offset });
      if (!live) return json(200, found);
      return json(200, { ...found, results: found.results.map(item => ({ ...item, onDemand: live.capability(item) })) });
    }
    if (path === '/api/dates' && request.method === 'GET') {
      const query = new URLSearchParams(url.search);
      try {
        const dates = workbench.dates(query.get('dataset'), query.get('snapshot'), query.get('instrument'));
        return json(200, { dates });
      } catch (error) {
        if (!error.status) throw error;
        return failure(error.status, error.code, error.field, error.message);
      }
    }
    if (path === '/api/search' && request.method === 'GET') {
      const query = new URLSearchParams(url.search);
      const q = query.get('q') ?? '';
      const dataset = query.get('dataset') ?? '';
      const limit = Number(query.get('limit') ?? 10);
      if (q.length > 100) return failure(422, 'INVALID_QUERY', 'q', '搜索词不能超过 100 字符');
      if (dataset && !workbench.catalog.datasets.some(item => item.id === dataset)) {
        return failure(422, 'UNKNOWN_DATASET', 'dataset', '找不到数据集');
      }
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
        return failure(422, 'INVALID_LIMIT', 'limit', 'limit 须为 1 至 50 的整数');
      }
      return json(200, searchInstruments(workbench.catalog.datasets, { q, dataset, limit }));
    }
    if (path === '/api/load' && live) {
      if (request.method !== 'POST') return failure(405, 'METHOD_NOT_ALLOWED', null, '此接口不支持此请求方法', { Allow: 'POST' });
      return jsonRequest(request, async input => {
        const item = findInstruments.lookup(input?.instrument);
        const { dataset, snapshot, state, fetchedAt } = await live.load(item, input ?? {});
        findInstruments.addSnapshot(workbench.catalog.datasets.find(entry => entry.id === dataset), snapshot);
        return { state, fetchedAt, chartData: item.chartData.filter(row => row.dataset === dataset && row.snapshot === snapshot.id) };
      });
    }
    if (path === '/api/resolve' && request.method === 'POST') return jsonRequest(request, input => workbench.resolve(requireViewConfig(input)));
    if (['/api', '/api/catalog', '/api/instruments', '/api/search', '/api/dates', '/api/resolve'].includes(path)) {
      return failure(405, 'METHOD_NOT_ALLOWED', null, '此接口不支持此请求方法', { Allow: path === '/api/resolve' ? 'POST' : 'GET' });
    }
    let asset = assets.get(path);
    const isPage = path === '/workbench';
    if (isPage && url.searchParams.has('view')) {
      asset = assets.get(isLegacyView(url.searchParams.get('view')) ? '/legacy' : '/workbench');
    }
    if (asset && (request.method === 'GET' || request.method === 'HEAD')) {
      const headers = isPage ? { Link: '</api>; rel="service-desc"; type="application/json"' } : {};
      return send(200, asset.type, request.method === 'HEAD' ? null : asset.file, headers);
    }
    return failure(404, 'NOT_FOUND', null, '找不到此页面');
  };
}
