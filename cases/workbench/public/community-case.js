import { renderPreview } from './preview-render.js';

const byId = id => document.getElementById(id);
const charts = byId('preview-charts');
try {
  renderPreview(JSON.parse(byId('case-board').textContent), byId('preview-title'), byId('preview-summary'), charts);
} catch {
  byId('case-status').textContent = '图表暂时无法显示，请刷新页面。';
} finally {
  charts.setAttribute('aria-busy', 'false');
}
