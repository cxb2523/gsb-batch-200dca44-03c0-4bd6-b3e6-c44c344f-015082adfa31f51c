import { authorUrl, readView, saveDraft } from './drafts.js';
import { renderPreview } from './preview-render.js';
import { canContribute, contributionFiles, zipFiles } from './case-export.js';
import { requireViewConfig } from './view-config.js';

const $ = id => document.getElementById(id);
const status = message => { $('preview-status').textContent = message; };
const query = new URLSearchParams(location.search);
let draftId = query.get('draft');

async function load() {
  const config = requireViewConfig(readView(query.get('view')));
  if (config.version !== 2) throw new Error('该看板配置无法预览。');
  const response = await fetch('/api/resolve', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(config),
    signal: AbortSignal.timeout(12000)
  });
  const output = await response.json();
  if (!response.ok) throw new Error(output.error?.message ?? '预览暂不可用。');
  if (!output.charts.some(item => item.data.series.length)) throw new Error('先添加一张图，再预览看板。');
  renderPreview(output, $('preview-title'), $('preview-summary'), $('preview-charts'));
  status('');
  document.title = output.config.title + ' · FtShare 预览';
  $('preview-actions').hidden = false;
  $('edit').href = authorUrl('/workbench', output.viewUrl, draftId);
  $('preview-save').onclick = () => {
    try {
      draftId = saveDraft(output.config, draftId).id;
      $('edit').href = authorUrl('/workbench', output.viewUrl, draftId);
      history.replaceState({}, '', authorUrl('/preview', output.viewUrl, draftId));
      status('已保存到当前浏览器。');
    } catch (error) { status(error.message); }
  };
  $('preview-share').onclick = async () => {
    const href = new URL(authorUrl('/preview', output.viewUrl), location.origin).href;
    try {
      await navigator.clipboard.writeText(href);
      $('preview-link').hidden = true;
      status('预览链接已复制。');
    } catch {
      $('preview-link').value = href;
      $('preview-link').hidden = false;
      $('preview-link').select();
    }
  };
  const allowed = canContribute(output);
  $('prepare').onclick = () => {
    $('contribution').hidden = false;
    $('contribution-title').focus();
  };
  if (!allowed) {
    $('contribution-note').textContent = '只可公开贡献有图可预览的模拟样例。请在编辑页改用样例数据。';
    $('contribution-form').hidden = true;
    return;
  }
  const form = $('contribution-form');
  form.onsubmit = event => {
    event.preventDefault();
    const button = form.querySelector('button');
    button.disabled = true;
    try {
      const fields = Object.fromEntries(new FormData(form));
      const blob = zipFiles(contributionFiles(output, fields));
      const href = URL.createObjectURL(blob);
      const link = Object.assign(document.createElement('a'), { href, download: fields.slug.trim() + '.zip' });
      link.click();
      setTimeout(() => URL.revokeObjectURL(href), 1000);
      status('配置包已下载。用工作台导入 view.json 即可复现。');
    } catch (error) { status(error.message); }
    finally { button.disabled = false; }
  };
}

const retry = $('preview-retry');
function start() {
  retry.hidden = true;
  status('正在生成预览…');
  $('preview-charts').setAttribute('aria-busy', 'true');
  load().catch(error => {
    status(error.name === 'TimeoutError' ? '生成预览超时，请重试。' : error.message);
    retry.hidden = false;
  }).finally(() => $('preview-charts').setAttribute('aria-busy', 'false'));
}
retry.onclick = start;
start();
