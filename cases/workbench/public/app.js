import { chartOptions, formatValue, warningLabel } from './charts.js';

const $ = id => document.getElementById(id);
const typeLabels = { line: '折线', bar: '柱状', candlestick: 'K 线' };
const element = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });
const option = (value, label) => Object.assign(element('option', label), { value });
const narrow = matchMedia('(max-width: 655px)');
let catalog;
let template;
let result;
let chart;
let pending;
let dirty = true;

function notice(message = '', error = false) {
  $('feedback').textContent = message;
  $('feedback').dataset.error = String(error);
  $('feedback').hidden = !message;
}

function actions() {
  $('share').disabled = $('export').disabled = !result || dirty || Boolean(pending);
}

function changed() {
  pending?.abort();
  pending = null;
  dirty = true;
  $('share-field').hidden = true;
  actions();
}

function formNotice(message = '', field) {
  for (const input of $('controls').querySelectorAll('[aria-invalid]')) {
    input.removeAttribute('aria-invalid');
    input.removeAttribute('aria-describedby');
  }
  const feedback = $('form-feedback');
  feedback.textContent = message;
  feedback.hidden = !message;
  feedback.dataset.error = String(Boolean(field));
  if (!field) return;
  const target = field.startsWith('series') ? $('metrics').querySelector('input')
    : ['snapshot', 'instrument', 'start', 'end'].includes(field) ? $(field) : $('apply');
  target?.setAttribute('aria-invalid', 'true');
  target?.setAttribute('aria-describedby', feedback.id);
  target?.focus();
}

function edit() {
  changed();
  notice();
  formNotice('有未应用的设置。');
}

async function json(url, options) {
  const response = await fetch(url, options);
  const payload = await response.json();
  if (!response.ok) {
    throw Object.assign(new Error(payload.error?.message ?? '请求失败'), { field: payload.error?.field });
  }
  return payload;
}

const snapshot = () => template.snapshots.find(item => item.id === $('snapshot').value);
const instrument = () => snapshot().instruments.find(item => item.id === $('instrument').value);

function scopeLabel(item) {
  return item.relatedSymbol ? `${item.label} · ${item.relatedSymbol}` : item.label;
}

function instrumentOptions(selected) {
  const items = snapshot().instruments;
  $('instrument').replaceChildren(...items.map(item => option(item.id, scopeLabel(item))));
  if (items.some(item => item.id === selected)) $('instrument').value = selected;
}

function resetDates() {
  const limits = instrument();
  $('start').value = limits.start;
  $('end').value = limits.end;
}

function showAvailableDates() {
  const { start, end } = instrument();
  $('available-dates').textContent = `数据范围 ${start} 至 ${end}`;
}

function setControls(config) {
  template = catalog.templates.find(item => item.id === config.template);
  for (const button of $('templates').children) {
    button.setAttribute('aria-current', String(button.dataset.template === template.id));
  }
  $('snapshot').replaceChildren(...template.snapshots.map(item => option(item.id,
    item.mode === 'sample' ? '模拟样例' : `授权快照 · ${item.instruments[0].end} · ${item.id.slice(9, 15)}`)));
  $('snapshot').value = config.snapshot;
  instrumentOptions(config.instrument);
  showAvailableDates();
  $('start').value = config.start;
  $('end').value = config.end;
  $('metrics').replaceChildren(...template.metrics.map(metric => {
    const selected = config.series.find(item => item.metric === metric.id);
    const row = document.createElement('div');
    row.className = 'metric';
    const label = element('label', metric.label);
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = Boolean(selected);
    check.dataset.metric = metric.id;
    label.prepend(check);
    const types = document.createElement('select');
    types.setAttribute('aria-label', `${metric.label}图型`);
    types.replaceChildren(...metric.chartTypes.map(type => option(type, typeLabels[type])));
    types.value = selected?.type ?? metric.type;
    row.append(label, types);
    return row;
  }));
}

function readControls() {
  return {
    version: 1, template: template.id, snapshot: $('snapshot').value, instrument: $('instrument').value,
    start: $('start').value, end: $('end').value,
    series: [...$('metrics').querySelectorAll('input:checked')].map(check => ({
      metric: check.dataset.metric, type: check.closest('.metric').querySelector('select').value
    }))
  };
}

function showResult(output) {
  const { data, instrument: item } = output;
  $('title').textContent = template.title;
  $('market').textContent = '中国市场 · 日频';
  $('description').textContent = template.description;
  $('chart-title').textContent = scopeLabel(item);
  $('source-badge').textContent = data.source;
  $('source-badge').hidden = false;
  const range = data.actualRange;
  const coverage = data.status === 'partial' ? ' · 数据有缺失或警告' : '';
  $('chart-range').textContent = range ? `${range.start} 至 ${range.end} · ${data.dates.length} 个数据日${coverage}` : '所选区间无数据日';
  $('empty').hidden = data.status !== 'empty';
  $('chart').hidden = data.status === 'empty';
  $('chart').setAttribute('aria-label', `${scopeLabel(item)} ${data.series.map(series => series.label).join('、')}`);
  const lead = data.series[0];
  const last = lead.values.findLastIndex(value => value !== null);
  $('quote').hidden = last < 0;
  if (last >= 0) {
    const value = lead.values[last];
    $('quote-label').textContent = lead.label;
    $('quote-value').textContent = `${formatValue(Array.isArray(value) ? value[1] : value)} ${lead.unit}`;
    $('quote-date').textContent = data.dates[last];
  }

  const list = document.createElement('ul');
  for (const series of data.series) {
    const codes = [...new Set(series.warnings.flatMap(entry => entry.codes).map(warningLabel))];
    const warning = codes.length ? ` · ${series.warnings.length} 日有警告（${codes.join('、')}）` : '';
    list.append(element('li', `${series.label}（${series.unit}） · ${series.description} 缺失 ${series.missingDays} 日${warning}`));
  }
  $('data-notes').replaceChildren(
    element('p', `${data.source} · 所选日期 ${output.config.start} 至 ${output.config.end}`), list
  );

  if (data.status === 'empty') {
    chart?.clear();
    return;
  }
  $('chart').classList.toggle('single', new Set(data.series.map(series => series.panel)).size === 1);
  chart ??= window.echarts.init($('chart'));
  chart.resize();
  chart.setOption(chartOptions(output, $('chart').clientWidth < 560), { notMerge: true });
}

function clearView() {
  result = undefined;
  $('chart').hidden = true;
  $('quote').hidden = true;
  $('source-badge').hidden = true;
  $('chart-title').textContent = '历史走势';
  $('chart-range').textContent = '';
  $('empty').hidden = true;
  $('data-notes').replaceChildren();
  $('title').textContent = '可视化工作台';
  $('market').textContent = '';
  $('description').textContent = '';
}

async function run(config, { replaying = false, fromForm = false, message = '' } = {}) {
  const wasDirty = dirty;
  changed();
  formNotice();
  const request = new AbortController();
  pending = request;
  notice('正在加载图表…');
  try {
    const output = await json('/api/resolve', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: request.signal,
      body: JSON.stringify(config)
    });
    if (pending !== request) return false;
    setControls(output.config);
    showResult(output);
    if (!replaying && location.search !== new URL(output.viewUrl, location.href).search) {
      history.pushState({}, '', output.viewUrl);
    }
    result = output;
    dirty = false;
    notice(message);
    return true;
  } catch (error) {
    if (pending === request) {
      if (replaying) clearView();
      else dirty = wasDirty;
      if (fromForm) {
        notice();
        formNotice(error.message, error.field ?? 'apply');
      } else {
        notice(error.message, true);
        if (dirty && result) formNotice('有未应用的设置。');
      }
    }
    return false;
  } finally {
    if (pending === request) pending = null;
    actions();
  }
}

function replay() {
  const token = new URLSearchParams(location.search).get('view');
  if (token === null) return run(catalog.templates[0].example, { replaying: true });
  try {
    if (!/^[\w-]{1,11000}$/.test(token)) throw new Error();
    const bytes = Uint8Array.from(atob(token.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
    return run(JSON.parse(new TextDecoder().decode(bytes)), { replaying: true });
  } catch {
    changed();
    clearView();
    formNotice();
    notice('无法读取视图链接。请选择模板或导入配置。', true);
  }
}

$('controls').addEventListener('submit', async event => {
  event.preventDefault();
  if (await run(readControls(), { fromForm: true }) && narrow.matches) $('settings').open = false;
});
$('controls').addEventListener('input', edit);
$('snapshot').addEventListener('change', () => {
  instrumentOptions($('instrument').value);
  showAvailableDates();
});
$('instrument').addEventListener('change', showAvailableDates);
$('full-range').addEventListener('click', () => { resetDates(); edit(); });
$('import').addEventListener('click', () => $('config-file').click());
$('config-file').addEventListener('change', async event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  try {
    if (file.size > 8192) throw new Error('配置不能超过 8 KiB');
    const config = JSON.parse(await file.text());
    await run(config, { message: '配置已导入。' });
  } catch (error) {
    notice(error instanceof SyntaxError ? '配置须为有效的 JSON。' : error.message, true);
  }
});
$('export').addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(result.config, null, 2) + '\n'], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `ftshare-${result.config.template}-${result.config.instrument}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
$('share').addEventListener('click', async () => {
  const url = new URL(result.viewUrl, location.href).href;
  try {
    await navigator.clipboard.writeText(url);
    notice('视图链接已复制。');
  } catch {
    $('share-url').value = url;
    $('share-field').hidden = false;
    $('share-url').select();
  }
});

async function init() {
  try {
    catalog = await json('/api/catalog');
    for (const item of catalog.templates) {
      const button = element('button', item.label);
      button.type = 'button';
      button.dataset.template = item.id;
      button.onclick = () => run(item.example);
      $('templates').append(button);
    }
    setControls(catalog.templates[0].example);
    await replay();
    window.addEventListener('popstate', replay);
    let compact;
    new ResizeObserver(() => {
      if (!chart || $('chart').hidden || !result) return;
      const next = $('chart').clientWidth < 560;
      chart.resize();
      if (compact !== undefined && compact !== next) chart.setOption(chartOptions(result, next), { notMerge: true });
      compact = next;
    }).observe($('chart'));
  } catch (error) {
    notice(error.message, true);
  }
}

function setSettingsLayout() {
  $('settings').open = !narrow.matches;
}
narrow.addEventListener('change', setSettingsLayout);
setSettingsLayout();
$('controls').noValidate = true;
$('apply').disabled = true;
init().finally(() => { $('apply').disabled = !template; });
