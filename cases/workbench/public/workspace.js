import { chartOptions, formatValue, warningLabel } from './charts.js';
import { searchInstruments } from './catalog.js';
import { boardExtent, lastCompleteEtfRange, observationIndex, observationScope, overviewEntries } from './observations.js';
import { chartCsv, chartTable } from './table.js';
import { authorUrl, readDraft, readView, saveDraft } from './drafts.js';
import { requireViewConfig } from './view-config.js';

const $ = id => document.getElementById(id);
const types = { line: '折线', bar: '柱状', candlestick: 'K 线' };
const make = (tag, text) => Object.assign(document.createElement(tag), { textContent: text ?? '' });
const copy = value => structuredClone(value);
const routeQuery = new URLSearchParams(location.search);
let activeDraft = routeQuery.get('draft');
let authoring = routeQuery.get('author') === '1' || activeDraft !== null || routeQuery.has('copy');
let catalog;
let board;
let active = 0;
let editing = -1;
let formulaEditing = -1;
let current;
let request;
let plots = [];
let drawerTab = 'picker';
let selectedDataset = '';
let resultLimit = 10;
let pickerStage = 'search';
let observedDates = [];
let guiding = false;
let firstRangeManuallySet = false;
const compactScreen = matchMedia('(max-width: 655px)');
const calendarCache = new Map();
const visitedPresets = new Map();
const viewLabels = { etf: 'ETF 资金', vix: 'VIX 波动', index: '宽基指数', market: '行情 K 线', research: '公式研究' };
const periodLabels = { day: '日线', week: '周线', month: '月线', quarter: '季度', year: '年度' };
const adjustmentLabels = { none: '不复权', forward: '前复权', backward: '后复权' };
const referenceMetricLabel = (data, identity, item) => data.id === 'fund' && identity.symbol && item.id === 'value'
  ? identity.label.split(' · ').at(-1) : item.label;

function button(text, action, label) {
  const control = make('button', text);
  control.type = 'button';
  control.onclick = action;
  if (label) control.setAttribute('aria-label', label);
  return control;
}

function options(id, entries, selected) {
  $(id).replaceChildren(...entries.map(([value, text]) => Object.assign(make('option', text), { value })));
  if (entries.some(([value]) => value === selected)) $(id).value = selected;
}

function notice(message = '', error = false) {
  const target = $('drawer').open ? 'drawer-status' : 'status';
  for (const id of ['drawer-status', 'status']) {
    $(id).textContent = id === target ? message : '';
    $(id).dataset.error = String(error);
    $(id).hidden = !message || id !== target;
  }
}

async function json(path, init) {
  const timeout = AbortSignal.timeout(12000);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const response = await fetch(path, { ...init, signal }).catch(error => {
    if (error.name === 'TimeoutError') throw new Error('等待超时，请重试。');
    throw error;
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error?.message ?? '请求失败');
  return payload;
}

const dataset = () => catalog.datasets.find(item => item.id === $('dataset').value);
const snapshot = () => dataset().snapshots.find(item => item.id === $('snapshot').value);
const instrument = () => snapshot().instruments.find(item => item.id === $('instrument').value);
const metric = () => dataset().metrics.find(item => item.id === $('metric').value);
const selected = () => board?.charts[active];
const hasSeries = config => config?.charts.some(chart => chart.series.length) ?? false;
const firstGuidedChart = () => guiding && !hasSeries(board);
const instrumentLabel = item => [item.label, item.relatedSymbol ?? item.symbol].filter(Boolean).join(' · ');

function seriesLabel(ref) {
  const data = catalog.datasets.find(item => item.id === ref.dataset);
  const symbol = data.snapshots.find(item => item.id === ref.snapshot)?.instruments.find(item => item.id === ref.instrument);
  const item = data.metrics.find(entry => entry.id === ref.metric);
  return [symbol?.label, item?.label, ref.transform === 'index100' ? '基准 100' : ''].filter(Boolean).join(' · ');
}

function pickerDetails() {
  const item = instrument();
  $('chosen-label').textContent = item ? instrumentLabel(item) : '';
  $('chosen-source').textContent = item ? `${dataset().label} · ${snapshot().source}` : '';
  $('coverage').textContent = item ? [`${item.start} 至 ${item.end}`, periodLabels[item.frequency ?? dataset().frequency],
    adjustmentLabels[item.adjustment]].filter(Boolean).join(' · ') : '';
  $('method').textContent = metric()?.description ?? '';
}

function pickerTransforms(selected) {
  const available = [['raw', '原值']];
  if (metric()?.canNormalize && $('type').value === 'line') available.push(['index100', '基准 100']);
  options('transform', available, selected);
}

function pickerTypes(type, transform) {
  const item = metric();
  options('type', item.chartTypes.map(key => [key, types[key]]), type ?? item.type);
  pickerTransforms(transform);
  pickerDetails();
  guideChartTypes();
}

function guideChartTypes() {
  const field = $('guide-chart-types');
  const first = firstGuidedChart() && pickerStage === 'detail';
  field.hidden = !first;
  $('standard-type').hidden = first;
  $('transform-field').hidden = first;
  if (!first || !metric()) return;
  const explanations = { line: '看趋势', bar: '比每期数值', candlestick: '看开高低收' };
  $('guide-chart-options').replaceChildren(...metric().chartTypes.map(id => {
    const choice = button('', () => {
      $('type').value = id;
      pickerTransforms();
      for (const item of $('guide-chart-options').children) {
        item.setAttribute('aria-pressed', String(item === choice));
      }
    }, `${types[id]}，${explanations[id]}`);
    choice.setAttribute('aria-pressed', String($('type').value === id));
    choice.append(make('strong', types[id]), make('span', explanations[id]));
    return choice;
  }));
}

function pickerInstruments(selected) {
  const instruments = snapshot().instruments;
  $('instrument').value = instruments.find(item => item.id === selected)?.id ?? instruments[0].id;
  pickerDetails();
}

function setPicker(ref) {
  $('dataset').value = ref.dataset;
  const data = dataset();
  const snapshots = data.snapshots.filter(item => item.instruments.some(identity => identity.id === ref.instrument));
  const available = snapshots.length ? snapshots : data.snapshots;
  options('snapshot', available.map(item => [item.id, item.mode === 'sample' ? '模拟样例' : `授权快照 · ${item.id.slice(9, 15)}`]),
    ref.snapshot ?? data.defaultSnapshot);
  $('snapshot-field').hidden = available.length < 2;
  pickerInstruments(ref.instrument);
  const identity = instrument();
  options('metric', data.metrics.filter(item => !identity.availableMetrics || identity.availableMetrics.includes(item.id))
    .map(item => [item.id, [referenceMetricLabel(data, identity, item), identity.units?.[item.id] ?? item.unit].filter(Boolean).join(' · ')]), ref.metric);
  $('period-field').hidden = !data.periods;
  options('period', (data.periods ?? []).map(id => [id, periodLabels[id]]), ref.period);
  pickerTypes(ref.type, ref.transform);
  setPickerStage('detail');
}

const categoryLabels = { market: '证券行情', index: '市场指数', etf: 'ETF 资金', vix: 'VIX 波动', ohlc: 'K 线样例' };
const securityFilters = {
  'cn-stock': ['A 股', 'CN', 'stock'], 'hk-stock': ['港股', 'HK', 'stock'], 'us-stock': ['美股', 'US', 'stock'],
  'listed-etf': ['ETF', '', 'etf'], 'public-fund': ['基金', '', 'fund'], 'market-index': ['指数', '', 'index']
};
let catalogRequest;
let catalogPage;

const pickChartData = item => {
  setPicker(item);
  $('metric').focus();
};

function loadSourceForm(item) {
  const maxDays = item.onDemand.maxDays;
  const until = new Date();
  const since = new Date(until.getTime() - (Math.min(90, maxDays) - 1) * 86400000);
  const form = make('form');
  const fields = make('div');
  fields.className = 'side-by-side';
  const dateField = (label, value) => {
    const wrapper = make('label', label);
    const field = Object.assign(make('input'), { type: 'date', value: value.toISOString().slice(0, 10), required: true });
    wrapper.append(field);
    fields.append(wrapper);
    return field;
  };
  const start = dateField('起始日期', since);
  const end = dateField('结束日期', until);
  const submit = Object.assign(make('button', `加载 FtShare ${item.onDemand.label}`), { type: 'submit' });
  const status = make('p', `单次最多 ${maxDays} 个自然日。`);
  status.setAttribute('role', 'status');
  form.append(fields, submit, status);
  form.onsubmit = async event => {
    event.preventDefault();
    submit.disabled = true;
    status.textContent = '正在加载数据…';
    try {
      const result = await json('/api/load', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instrument: item.id, start: start.value, end: end.value })
      });
      catalog = await json('/api/catalog');
      catalogPage = undefined;
      if (!form.isConnected || $('instrument-sources').hidden) return;
      const ids = new Set(result.chartData.map(row => `${row.snapshot}:${row.instrument}`));
      const loaded = [...result.chartData, ...item.chartData.filter(row => !ids.has(`${row.snapshot}:${row.instrument}`))];
      openInstrumentSources({ ...item, chartData: loaded }, result.state === 'stale' ? '取数暂不可用，已加载上次缓存。' : '已加载 FtShare 数据。');
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  };
  return form;
}

function openInstrumentSources(item, notice) {
  const panel = $('instrument-sources');
  const back = button('返回结果', () => {
    panel.hidden = true;
    $('catalog-results').hidden = false;
    renderResults();
    $('catalog-search').focus();
  });
  const show = item.chartData.filter(source => source.metrics.length);
  const sources = show.map(source => {
    const choice = button('', () => pickChartData(source));
    const name = source.dataset === 'fund' ? source.label : source.datasetLabel;
    choice.append(make('strong', name), make('span', [
      source.mode === 'sample' ? '模拟样例' : 'FtShare 快照',
      `${source.start} 至 ${source.end}`, ...source.metrics.slice(0, 4).map(metric => metric.label)
    ].join(' · ')));
    return choice;
  });
  panel.replaceChildren(make('h3', `${item.name} · ${item.symbol}`),
    ...(notice ? [make('p', notice)] : []),
    ...(sources.length ? sources : [make('p', '当前实例暂无可画数据。')]),
    ...(item.onDemand ? [loadSourceForm(item)] : []), back);
  panel.hidden = false;
  $('catalog-results').hidden = true;
  $('catalog-more').hidden = true;
  (sources[0] ?? panel.querySelector('input') ?? back).focus();
}

async function renderResults() {
  catalogRequest?.abort();
  const controller = new AbortController();
  catalogRequest = controller;
  const q = $('catalog-search').value.trim();
  const type = securityFilters[selectedDataset];
  const local = type ? { total: 0, results: [] } : searchInstruments(catalog.datasets, {
    q, dataset: selectedDataset, limit: resultLimit
  });
  $('instrument-sources').hidden = true;
  $('catalog-results').hidden = false;
  for (const filter of $('catalog-filters').children) {
    filter.setAttribute('aria-pressed', String(filter.dataset.category === selectedDataset));
  }
  let directory = { total: 0, results: [] };
  let unavailable = false;
  if (type || (!selectedDataset && q)) {
    const query = new URLSearchParams({ q });
    if (type?.[1]) query.set('market', type[1]);
    if (type) query.set('assetType', type[2]);
    const key = query.toString();
    const loaded = catalogPage?.key === key ? catalogPage : { key, total: 0, results: [] };
    if (!loaded.results.length || (loaded.results.length < resultLimit && loaded.results.length < loaded.total)) {
      $('catalog-count').textContent = '正在查找标的…';
      if (!loaded.results.length) $('catalog-results').replaceChildren();
      $('catalog-more').hidden = true;
      query.set('limit', Math.min(resultLimit - loaded.results.length, 50));
      query.set('offset', loaded.results.length);
      try {
        const page = await json('/api/instruments?' + query, { signal: controller.signal });
        if (controller.signal.aborted) return;
        catalogPage = { key, total: page.total, results: [...loaded.results, ...page.results] };
      } catch {
        unavailable = !controller.signal.aborted;
      }
      if (controller.signal.aborted) return;
    }
    directory = catalogPage?.key === key ? { total: catalogPage.total, results: catalogPage.results.slice(0, resultLimit) } : loaded;
  }
  const covered = new Set(directory.results.flatMap(item => item.chartData.map(row => `${row.dataset}:${row.instrument}`)));
  const identities = directory.results.map(item => {
    const title = `${item.name} · ${item.symbol}`;
    const row = button('', () => openInstrumentSources(item), `${title}，${item.category}`);
    const state = item.chartData.some(source => source.mode === 'snapshot') ? 'FtShare 快照' :
      item.onDemand ? '可加载 FtShare 数据' : item.chartData.length ? '模拟样例' : '暂无可画数据';
    row.append(make('strong', title), make('span', `${item.category} · ${state}`));
    return row;
  });
  const supplementary = local.results.filter(item => !covered.has(`${item.dataset}:${item.instrument}`)).map(item => {
    const title = [item.label, item.symbol ?? item.relatedSymbol].filter(Boolean).join(' · ');
    const result = button('', () => pickChartData(item), `${title}，${item.datasetLabel}`);
    result.append(make('strong', title),
      make('span', [item.datasetLabel, item.assetClass, periodLabels[item.frequency], ...item.metrics.slice(0, 3).map(metric => metric.label)]
        .filter(Boolean).join(' · ')));
    return result;
  });
  const total = directory.total + Math.max(0, local.total - (local.results.length - supplementary.length));
  $('catalog-count').textContent = unavailable ? '标的目录暂时不可用。' :
    total ? `${total} 个匹配` : '没有匹配结果。试试证券简称或换一个类别。';
  $('catalog-more').hidden = directory.results.length >= directory.total && local.results.length >= local.total;
  $('catalog-results').replaceChildren(...identities, ...supplementary);
}

function setPickerStage(stage) {
  pickerStage = stage;
  $('catalog-picker').hidden = stage !== 'search';
  $('picker').hidden = stage !== 'detail';
  if (stage === 'search') renderResults();
  guideChartTypes();
  pickerMode();
  setDrawerHeading();
}

function pickerMode() {
  $('add-series').textContent = editing < 0 ? '加入图表' : '保存序列';
  $('cancel-edit').hidden = editing < 0;
  $('add-series').hidden = firstGuidedChart();
  $('add-and-view').classList.toggle('primary', firstGuidedChart());
  $('add-and-view').textContent = firstGuidedChart() ? '生成图表' : editing < 0 ? '添加并查看' : '保存并查看';
  const full = editing < 0 && (selected()?.series.length ?? 0) >= catalog.limits.seriesPerChart;
  $('add-series').disabled = $('add-and-view').disabled = full;
}

function showDrawerTab(tab) {
  drawerTab = selected() && ['editor', 'formulas'].includes(tab) ? tab : 'picker';
  $('editor').hidden = drawerTab !== 'editor';
  $('dataset-panel').hidden = drawerTab !== 'picker';
  $('formulas-panel').hidden = drawerTab !== 'formulas';
  $('show-picker').setAttribute('aria-pressed', String(drawerTab === 'picker'));
  $('show-editor').setAttribute('aria-pressed', String(drawerTab === 'editor'));
  $('show-formulas').setAttribute('aria-pressed', String(drawerTab === 'formulas'));
}

function setDrawerHeading() {
  const first = firstGuidedChart() && drawerTab === 'picker';
  $('drawer-title').textContent = first ? pickerStage === 'search' ? '选择第一条数据' : '选择指标与图型' : '图表编辑';
  $('drawer-switch').hidden = first;
}

function openDrawer(tab) {
  showDrawerTab(tab);
  setDrawerHeading();
  notice();
  if (!$('drawer').open) $('drawer').showModal();
  const field = drawerTab === 'editor' ? 'chart-name' : drawerTab === 'formulas' ? 'formula-expression'
    : pickerStage === 'search' ? 'catalog-search' : 'metric';
  $(field).focus();
}

function openCatalog() {
  setPickerStage('search');
  openDrawer('picker');
}

function selectStarter(id, instrumentId, metric) {
  const dataset = catalog.datasets.find(item => item.id === id);
  const source = dataset.snapshots.find(item => item.id === dataset.defaultSnapshot && item.instruments.some(hit => hit.id === instrumentId))
    ?? dataset.snapshots.find(item => item.mode === 'sample' && item.instruments.some(hit => hit.id === instrumentId));
  if (!source) return openCatalog();
  setPicker({ dataset: id, snapshot: source.id, instrument: instrumentId, metric });
  openDrawer('picker');
}

function showCustomRange() {
  $('board-actions').open = true;
  $('range-custom').open = true;
  $('start').focus();
}

function renderCreationNext() {
  const region = $('creation-next');
  region.hidden = !guiding || !hasSeries(board);
  region.replaceChildren();
  if (region.hidden) return;
  const title = make('div');
  title.append(make('strong', '第一张图已经生成'), make('span', '接下来可以继续比较、调整日期，或分享看板。'));
  const actions = make('div');
  actions.append(
    button('添加对比序列', () => { activate(active); openCatalog(); }),
    button('调整日期', showCustomRange),
    button('复制链接', () => $('share').click()),
    button('完成', () => { guiding = false; renderCreationNext(); })
  );
  region.append(title, actions);
}

function writeFormula(formula) {
  $('formula-expression').value = formula?.expression ?? '';
  $('formula-label').value = formula?.label ?? '';
  $('formula-unit').value = formula?.unit ?? '';
  $('formula-align').value = formula?.align ?? 'intersection';
  $('formula-placement').value = formula?.placement ?? 'panel';
  $('formula-age').value = formula?.maxAge ?? 45;
  $('formula-age-field').hidden = $('formula-align').value !== 'previous';
  $('formula-event').open = Boolean(formula?.threshold);
  $('formula-threshold').value = formula?.threshold?.value ?? '';
  $('formula-direction').value = formula?.threshold?.direction ?? 'both';
}

function resetFormula() {
  formulaEditing = -1;
  writeFormula();
}

function renderFormulaEditor(chart) {
  const formulas = chart.formulas ?? [];
  $('calculate-formula').disabled = !chart.series.length ||
    (formulaEditing < 0 && formulas.length === catalog.limits.formulasPerChart);
  $('calculate-formula').textContent = formulaEditing >= 0 ? '更新公式' : '计算并画图';
  $('new-formula').hidden = formulaEditing < 0;
  $('formula-series').replaceChildren(...chart.series.filter(ref => ref.key).map(ref => button(
    `${ref.key} · ${seriesLabel(ref)}`, () => {
      const input = $('formula-expression');
      input.setRangeText(ref.key, input.selectionStart, input.selectionEnd, 'end');
      input.focus();
    }
  )));
  const [first, second] = chart.series;
  const available = current?.charts[active]?.data.series ?? [];
  const derived = available.filter(item => item.expression);
  const unitFor = key => available.find(item => item.key === key)?.unit;
  const average = first ? [button('20 期均值', () => writeFormula({
    expression: `SMA(${first.key}, 20)`, label: '20 期均值',
    unit: unitFor(first.key), placement: 'overlay'
  }))] : [];
  if (first && second && unitFor(first.key) && unitFor(first.key) === unitFor(second.key)) average.unshift(button('相对差值', () => writeFormula({
    expression: `(${first.key} / ${second.key} - 1) * 100`, label: '相对差值', unit: '%'
  })));
  $('formula-examples').replaceChildren(...average);
  $('formula-list').replaceChildren(...formulas.map((formula, i) => {
    const row = make('div');
    row.className = 'series-row';
    const result = derived[i];
    const last = result?.values.findLast(value => value !== null);
    const status = result ? last === undefined ? '无有效值' : `${formatValue(last)} ${result.unit}` : '';
    const edit = button([formula.label, status].filter(Boolean).join(' · '), () => {
      formulaEditing = i;
      writeFormula(formula);
      renderFormulaEditor(chart);
      $('formula-expression').focus();
    }, `编辑公式 ${formula.label}`);
    const remove = button('移除', () => {
      const draft = copy(board);
      draft.charts[active].formulas.splice(i, 1);
      resetFormula();
      resolve(draft);
    }, `移除公式 ${formula.label}`);
    row.append(edit, remove);
    return row;
  }));
}

function editor() {
  active = Math.min(active, Math.max(0, board.charts.length - 1));
  $('charts').replaceChildren(...board.charts.map((chart, index) => {
    const item = button(chart.title, () => {
      activate(index);
      $('canvas').children[index]?.scrollIntoView({ block: 'nearest' });
    });
    item.setAttribute('aria-current', String(index === active));
    return item;
  }));
  $('charts').hidden = board.charts.length < 2;
  const chart = selected();
  $('drawer-context').textContent = chart?.title ?? '新图表';
  $('show-editor').disabled = !chart;
  $('show-formulas').disabled = !chart?.series.length;
  showDrawerTab(drawerTab);
  $('add-chart').disabled = $('duplicate-chart').disabled = board.charts.length >= catalog.limits.charts;
  pickerMode();
  if (!chart) return;
  $('chart-name').value = chart.title;
  $('layout').value = chart.layout;
  $('up-chart').disabled = active === 0;
  $('down-chart').disabled = active === board.charts.length - 1;
  $('series').replaceChildren(...chart.series.map((ref, index) => {
    const row = make('div');
    row.className = 'series-row';
    const label = seriesLabel(ref);
    const edit = button(label, () => {
      editing = index;
      setPicker(ref);
      pickerMode();
      openDrawer('picker');
    }, `编辑 ${label}`);
    const remove = button('移除', () => {
      if (current?.charts[active]?.data.series.some(item => item.dependencies?.includes(ref.key))) {
        notice(`公式正在引用序列 ${ref.key}。请先改写或移除相关公式。`, true);
        return;
      }
      board.charts[active].series.splice(index, 1);
      editing = -1;
      update();
    }, `移除 ${label}`);
    row.append(edit, remove);
    return row;
  }));
  renderFormulaEditor(chart);
  $('annotation-list').replaceChildren(...(chart.annotations ?? []).map((mark, index) => {
    const row = make('div');
    row.className = 'series-row';
    row.append(make('span', `${mark.label} · ${mark.date ?? mark.value}`), button('移除', () => {
      chart.annotations.splice(index, 1);
      update();
    }, `移除标记 ${mark.label}`));
    return row;
  }));
}

function activate(index) {
  active = index;
  editing = -1;
  resetFormula();
  editor();
  for (const [i, card] of [...$('canvas').children].entries()) card.classList.toggle('selected', active === i);
}

function showTable(data) {
  const { header, rows } = chartTable(data, 40);
  const region = make('div');
  region.className = 'data-table';
  region.tabIndex = 0;
  region.setAttribute('aria-label', '图表数据表');
  const table = make('table');
  const head = make('tr');
  head.append(...header.map(label => make('th', label)));
  const thead = make('thead');
  thead.append(head);
  const tbody = make('tbody');
  for (const row of rows.toReversed()) {
    const tr = make('tr');
    tr.append(...row.map(value => make('td', typeof value === 'number' ? formatValue(value) : value ?? '—')));
    tbody.append(tr);
  }
  table.append(thead, tbody);
  region.append(table);
  return region;
}

function downloadBlob(content, type, name) {
  const href = URL.createObjectURL(new Blob([content], { type }));
  Object.assign(make('a'), { href, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

function render(charts) {
  for (const { chart } of plots) chart.dispose();
  plots = [];
  $('canvas').replaceChildren();
  if (!charts.length) {
    const empty = make('div');
    empty.className = 'card empty-board';
    const title = make('h2', '创建第一张图');
    const start = button('搜索数据', openCatalog);
    start.className = 'primary';
    const shortcuts = make('div');
    shortcuts.className = 'creation-shortcuts';
    for (const [label, id, symbol, metric] of [
      ['沪深300 收盘点位', 'index', 'csi300', 'close'],
      ['宽基 ETF 净申赎', 'etf', 'all', 'flow'],
      ['沪深300 VIX', 'vix', 'csi300', 'vix']
    ]) shortcuts.append(button(label, () => selectStarter(id, symbol, metric)));
    const choices = make('div');
    choices.className = 'creation-starters';
    choices.append(make('h3', '选择一个常用指标'), shortcuts);
    empty.append(title, make('p', '先选一条数据，再选择折线、柱状等图型。生成后可以继续添加对比。'), start, choices);
    $('canvas').append(empty);
    return;
  }
  for (const [index, { config, data }] of charts.entries()) {
    const card = make('article');
    card.className = `card${active === index ? ' selected' : ''}`;
    const head = make('div');
    head.className = 'plot-head';
    const labels = make('div');
    labels.append(make('h2', config.title));
    const sources = [...new Set(data.series.map(item => item.source))];
    const frequencies = [...new Set(data.series.map(item => periodLabels[item.frequency]).filter(Boolean))];
    const range = data.actualRange ? `${data.actualRange.start} 至 ${data.actualRange.end} · ${data.dates.length} 个日期` : '所选区间无数据日';
    const subtitle = make('p', data.series.length
      ? [range, ...frequencies, ...sources, data.status === 'partial' ? '含缺失或警告' : ''].filter(Boolean).join(' · ') : '请从数据目录加入指标');
    subtitle.className = 'secondary';
    labels.append(subtitle);
    const controls = make('div');
    controls.className = 'chart-buttons';
    controls.append(
      button('添加序列', () => { activate(index); openCatalog(); }, `添加序列 ${config.title}`),
      button('编辑图表', () => { activate(index); openDrawer('editor'); }, `编辑图表 ${config.title}`)
    );
    if (config.series.length) {
      controls.prepend(button('公式', () => { activate(index); openDrawer('formulas'); }, `编辑公式 ${config.title}`));
    }
    head.append(labels, controls);
    card.append(head);
    $('canvas').append(card);
    if (!data.series.length) continue;

    if (data.status === 'empty') {
      const empty = make('p', '所选区间暂无可用数据。');
      empty.className = 'empty';
      card.append(empty);
    } else {
      const container = make('div');
      container.className = 'plot';
      const panels = new Set(data.series.map(item => item.panel)).size;
      container.dataset.paired = String(panels === 2);
      if (panels > 2) container.style.height = `${panels * 150 + 95}px`;
      container.setAttribute('role', 'img');
      card.append(container);
      const chart = window.echarts.init(container);
      const plot = { chart, container, data, annotations: config.annotations };
      chart.on('legendselectchanged', event => { plot.selection = event.selected; });
      stylePlot(plot);
      plots.push(plot);
      let table;
      const toggle = button('查看数据', () => {
        if (!table) {
          table = showTable(data);
          container.after(table);
        } else table.hidden = !table.hidden;
        container.hidden = !table.hidden;
        toggle.textContent = table.hidden ? '查看数据' : '返回图表';
        if (table.hidden) chart.resize();
      });
      controls.append(toggle, button('CSV', () => downloadBlob(chartCsv(data), 'text/csv;charset=utf-8', `${config.title}.csv`), '导出图表 CSV'));
    }
    const info = make('details');
    info.className = 'plot-notes';
    info.append(make('summary', '序列与数据口径'));
    if (data.series.some(item => item.transform === 'index100')) {
      info.append(make('p', data.baseDate ? `共同归一基准日 ${data.baseDate}` : '区间内无共同有效基准日'));
    }
    const list = make('ul');
    for (const item of data.series) {
      const warnings = [...new Set(item.warnings.flatMap(entry => entry.codes).map(warningLabel))];
      const stats = item.stats ? `区间涨跌 ${formatValue(item.stats.changePct)}% · 最大回撤 ${formatValue(item.stats.maxDrawdownPct)}%` : '';
      list.append(make('li', [item.label, item.unit, item.source, periodLabels[item.frequency], adjustmentLabels[item.adjustment],
        item.description, stats, `缺失 ${item.missingDays} 项`, ...warnings].filter(Boolean).join(' · ')));
    }
    info.append(list);
    card.append(info);
    const events = data.series.flatMap(item => (item.events ?? []).map(event => ({ ...event, label: item.label })))
      .sort((a, b) => b.date.localeCompare(a.date));
    if (config.formulas?.some(formula => formula.threshold)) {
      const panel = make('details');
      panel.className = 'plot-notes';
      panel.append(make('summary', `阈值事件 · ${events.length} 次`));
      if (!events.length) panel.append(make('p', '区间内没有穿越。'));
      const history = make('ul');
      history.append(...events.slice(0, 30).map(event => make('li',
        `${event.date} · ${event.label} · ${event.direction === 'up' ? '向上' : '向下'}穿越 · ${formatValue(event.value)}`)));
      if (events.length > 30) panel.append(make('p', '显示最近 30 次事件。'));
      panel.append(history);
      card.append(panel);
    }
  }
}

function stylePlot(plot) {
  const dark = document.documentElement.dataset.theme === 'dark';
  const compact = plot.container.clientWidth < 560;
  const option = chartOptions({ data: plot.data, annotations: plot.annotations }, compact, {
    mode: dark ? 'dark' : 'light', etf: true, selected: plot.selection,
    seriesSelected: label => plot.selection?.[label]
  });
  const previous = plot.chart.getOption()?.dataZoom;
  option.dataZoom.forEach((item, index) => {
    const zoom = previous?.[index];
    if (zoom) Object.assign(item, { start: zoom.start, end: zoom.end });
  });
  plot.chart.setOption(option, { notMerge: true });
  plot.compact = compact;
}

function setBoardHeading() {
  $('board-title').textContent = board.title;
  const modes = current?.charts.flatMap(chart => chart.data.series.map(series => series.mode)) ?? [];
  const source = modes.includes('sample') ? modes.includes('snapshot') ? '含模拟样例' : '模拟样例' : modes.length ? '授权快照' : '';
  $('board-meta').textContent = hasSeries(board) ? [`${board.start} 至 ${board.end}`, source, `${board.charts.length} 张图表`].filter(Boolean).join(' · ') : '';
  document.querySelector('.studio').dataset.starting = String(firstGuidedChart() && !board.charts.length);
  for (const item of $('presets').children) item.setAttribute('aria-pressed', String(item.dataset.preset === board.preset));
}

function renderOverview(output) {
  const entries = overviewEntries(output);
  $('market-overview').hidden = entries.length === 0;
  $('market-overview').replaceChildren(...entries.map(entry => {
    const card = button('', () => {
      activate(entry.chart);
      $('canvas').children[entry.chart]?.scrollIntoView({ block: 'start' });
    });
    card.className = 'overview-card';
    const signed = ['flow', 'cumulative', 'return'].includes(entry.metric);
    const prefix = signed && entry.value > 0 ? '+' : '';
    const number = make('strong', prefix + formatValue(entry.value));
    if (signed && entry.value) number.dataset.direction = entry.value > 0 ? 'up' : 'down';
    const value = make('span');
    value.className = 'overview-value';
    value.append(number, make('small', entry.unit));
    const date = entry.date ? `${entry.date}${entry.observation && entry.value === null ? ' · 数据缺失' : ''}` : '所选区间暂无数据';
    card.append(make('span', entry.label), value, make('span', date));
    return card;
  }));
}

function selectScope(scope, id) {
  for (const chart of board.charts) {
    for (const ref of chart.series) {
      if (ref.dataset === scope.dataset) ref.instrument = id;
    }
  }
  update();
}

function setObservationDate(date) {
  if (!date) return;
  if (date < board.start) board.start = observedDates[0];
  board.end = date;
  update();
}

function updateObservationButtons() {
  const index = observationIndex(observedDates, board.end);
  $('observation-date').value = observedDates[index] ?? '';
  $('previous-day').disabled = index <= 0;
  $('next-day').disabled = index >= observedDates.length - 1;
  $('latest-day').disabled = !observedDates.length || index >= observedDates.length - 1;
}

function renderMarketControls(scope) {
  const chart = board.charts.find(item => item.series.some(ref => ref.dataset === 'market' && ref.metric === 'ohlc'));
  const group = chart?.series.filter(ref => ref.dataset === 'market');
  const label = make('label', '证券 ');
  const select = make('select');
  select.id = 'market-symbol';
  select.onchange = () => selectScope(scope, select.value);
  label.append(select);
  $('scope-control').append(label);
  options(select.id, scope.instruments.map(item => [item.id, instrumentLabel(item)]), scope.instrument);
  if (!group?.length) return;
  const controls = make('div');
  controls.className = 'year-actions';
  for (const period of ['day', 'week', 'month']) {
    const control = button(periodLabels[period], () => {
      for (const item of board.charts) {
        for (const ref of item.series) if (ref.dataset === 'market') ref.period = period;
      }
      update();
    });
    control.setAttribute('aria-pressed', String(group.every(item => item.period === period)));
    controls.append(control);
  }
  const dataset = catalog.datasets.find(item => item.id === 'market');
  const indicators = make('select');
  indicators.id = 'indicator';
  indicators.setAttribute('aria-label', '添加指标');
  controls.append(indicators);
  $('scope-control').append(controls);
  const bundles = { boll: ['upper', 'sma20', 'lower'], MACD: ['macd', 'signal', 'histogram'], KDJ: ['kdj_k', 'kdj_d', 'kdj_j'] };
  options(indicators.id, [['', '添加指标'], ...dataset.metrics.filter(item => !['ohlc', 'close'].includes(item.id))
    .map(item => [item.id, item.label]), ['boll', 'BOLL'], ['MACD', 'MACD（整组）'], ['KDJ', 'KDJ（整组）']]);
  indicators.onchange = () => {
    const metrics = bundles[indicators.value] ?? [indicators.value];
    if (!indicators.value) return;
    const additions = metrics.filter(metric => !group.some(item => item.metric === metric));
    if (chart.series.length + additions.length > catalog.limits.seriesPerChart) {
      notice('图表序列已满。可在图表设置里移除序列，或新增一张图表。', true);
      indicators.value = '';
      return;
    }
    chart.series.push(...additions.map(metric => ({ ...group[0], metric,
      type: dataset.metrics.find(item => item.id === metric).type, transform: 'raw' })));
    update();
  };
}

async function renderObservation(output) {
  const scope = observationScope(catalog, output.config);
  $('observation').hidden = !scope;
  $('observation-dates').hidden = true;
  observedDates = [];
  $('scope-control').replaceChildren();
  if (!scope) return;
  if (scope.dataset === 'market') {
    renderMarketControls(scope);
    return;
  }
  if (scope.dataset === 'etf') {
    const label = make('label', '宽基分类 ');
    const select = make('select');
    select.id = 'broad-scope';
    select.onchange = () => selectScope(scope, select.value);
    label.append(select);
    $('scope-control').append(label);
    options(select.id, scope.instruments.map(item => [item.id, item.label]), scope.instrument);
    const extent = boardExtent(catalog, output.config);
    const controls = make('div');
    controls.className = 'year-actions';
    for (let year = Number(extent.start.slice(0, 4)); year <= Number(extent.end.slice(0, 4)); year++) {
      const start = `${year}-01-01`;
      const end = `${year}-12-31`;
      controls.append(button(`${year} 年`, () => {
        board.start = start < extent.start ? extent.start : start;
        board.end = end > extent.end ? extent.end : end;
        update();
      }));
    }
    const range = lastCompleteEtfRange(output);
    if (range && (range.start !== output.config.start || range.end !== output.config.end)) {
      controls.append(button('区间内最近完整段', () => { Object.assign(board, range); update(); }));
    }
    $('scope-control').append(controls);
    return;
  }
  const row = make('div');
  row.className = 'instrument-tabs';
  row.setAttribute('aria-label', 'VIX 指数');
  for (const item of scope.instruments) {
    const control = button(item.label, () => selectScope(scope, item.id));
    control.setAttribute('aria-pressed', String(item.id === scope.instrument));
    row.append(control);
  }
  $('scope-control').append(row);
  const query = new URLSearchParams({ dataset: scope.dataset, snapshot: scope.snapshot, instrument: scope.instrument }).toString();
  try {
    if (!calendarCache.has(query)) calendarCache.set(query, await json('/api/dates?' + query));
    if (current !== output) return;
    observedDates = calendarCache.get(query).dates;
    $('observation-date').min = observedDates[0];
    $('observation-date').max = observedDates.at(-1);
    updateObservationButtons();
    $('observation-dates').hidden = false;
  } catch (error) {
    if (current === output) notice(error.message, true);
  }
}

function sharing(enabled) {
  $('export').disabled = $('share').disabled = !enabled;
  $('preview-board').disabled = !enabled;
  $('share-url').hidden = true;
}

async function resolve(config, { incoming = false, message = '' } = {}) {
  request?.abort();
  const controller = new AbortController();
  request = controller;
  $('save-draft').disabled = true;
  sharing(false);
  notice('正在更新图表…');
  try {
    const output = await json('/api/resolve', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requireViewConfig(config)), signal: controller.signal
    });
    if (request !== controller) return;
    if (incoming) { active = 0; editing = -1; resetFormula(); }
    current = output;
    board = copy(output.config);
    if (board.preset) visitedPresets.set(board.preset, copy(board));
    $('board-name').value = board.title;
    $('start').value = board.start;
    $('end').value = board.end;
    setBoardHeading();
    editor();
    render(output.charts);
    renderCreationNext();
    renderOverview(output);
    renderObservation(output);
    history.replaceState({}, '', authoring ? authorUrl('/workbench', output.viewUrl, activeDraft) : output.viewUrl);
    sharing(board.charts.some(chart => chart.series.length));
    $('save-draft').disabled = false;
    notice(message);
    return true;
  } catch (error) {
    if (request !== controller) return;
    sharing(Boolean(current?.charts.some(chart => chart.config.series.length)));
    $('save-draft').disabled = !current;
    notice(error.message, true);
    return false;
  }
}

function update() {
  editor();
  resolve(copy(board));
}

function blank() {
  const snapshots = catalog.datasets.flatMap(data => data.snapshots.filter(item => item.id === data.defaultSnapshot));
  const ranges = snapshots.flatMap(item => item.instruments);
  const start = ranges.map(item => item.start).sort()[0];
  const end = ranges.map(item => item.end).sort().at(-1);
  return { version: 2, title: '我的看板', start, end, charts: [] };
}

const freshChart = () => ({ title: `图表 ${board.charts.length + 1}`, layout: 'overlay', series: [] });

function fromLegacy(config) {
  const data = catalog.datasets.find(item => item.id === config.template);
  if (!data || !Array.isArray(config.series)) throw new Error('旧版配置格式有误。');
  return {
    version: 2, title: data.label, start: config.start, end: config.end,
    charts: [{
      title: data.label, layout: 'overlay',
      series: config.series.map(item => ({ dataset: data.id, snapshot: config.snapshot, instrument: config.instrument,
        metric: item.metric, type: item.type, transform: 'raw' }))
    }]
  };
}

function load(config, message) {
  if (config?.version === 1) config = fromLegacy(config);
  if (config?.version !== 2) throw new Error('无法识别配置版本。');
  const previous = catalog.presets.find(preset => preset.config.title === config.title);
  if (!config.preset && previous) config = { ...config, preset: previous.id };
  return resolve(config, { incoming: true, message });
}

function recentStart({ start, end }, days) {
  const date = new Date(Date.parse(end) - (days - 1) * 86400000).toISOString().slice(0, 10);
  return date > start ? date : start;
}

function showPreset(preset) {
  guiding = false;
  const config = copy(visitedPresets.get(preset.id) ?? preset.config);
  if (['etf', 'market'].includes(preset.id) && !visitedPresets.has(preset.id)) config.start = recentStart(config, 90);
  return load(config);
}

function startCustomBoard() {
  guiding = true;
  firstRangeManuallySet = false;
  $('catalog-search').value = '';
  selectedDataset = '';
  return load(blank());
}

function addChart(chart) {
  if (board.charts.length >= catalog.limits.charts) return;
  board.charts.push(chart);
  active = board.charts.length - 1;
  editing = -1;
  update();
}

function move(step) {
  const destination = active + step;
  if (destination < 0 || destination >= board.charts.length) return;
  [board.charts[active], board.charts[destination]] = [board.charts[destination], board.charts[active]];
  active = destination;
  update();
}

$('snapshot').onchange = () => setPicker({
  dataset: $('dataset').value, snapshot: $('snapshot').value, instrument: $('instrument').value,
  metric: $('metric').value, type: $('type').value, transform: $('transform').value, period: $('period').value
});
$('change-instrument').onclick = () => {
  setPickerStage('search');
  $('catalog-search').focus();
};
$('catalog-search').oninput = () => { resultLimit = 10; renderResults(); };
$('catalog-more').onclick = async () => {
  const firstNew = resultLimit;
  resultLimit += 10;
  await renderResults();
  $('catalog-results').children[firstNew]?.focus();
};
$('catalog-search').addEventListener('keydown', event => {
  if (!['ArrowDown', 'Enter'].includes(event.key) || event.isComposing) return;
  const first = $('catalog-results').querySelector('button');
  if (!first) return;
  event.preventDefault();
  if (event.key === 'Enter') first.click();
  else first.focus();
});
$('catalog-results').addEventListener('keydown', event => {
  if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
  const item = event.target.closest('button');
  if (!item) return;
  event.preventDefault();
  if (event.key === 'ArrowDown') item.nextElementSibling?.focus();
  else (item.previousElementSibling ?? $('catalog-search')).focus();
});
$('metric').onchange = () => pickerTypes();
$('type').onchange = () => pickerTransforms();
$('cancel-edit').onclick = () => { editing = -1; pickerMode(); };
$('new-board').onclick = () => location.assign('/create');
$('previous-day').onclick = () => setObservationDate(observedDates[observationIndex(observedDates, board.end) - 1]);
$('next-day').onclick = () => setObservationDate(observedDates[observationIndex(observedDates, board.end) + 1]);
$('latest-day').onclick = () => setObservationDate(observedDates.at(-1));
$('observation-date').onchange = () => setObservationDate(
  observedDates[Math.max(0, observationIndex(observedDates, $('observation-date').value))]
);
$('add-chart').onclick = () => { addChart(freshChart()); openCatalog(); };
$('open-library').onclick = () => { editing = -1; pickerMode(); openCatalog(); };
$('show-picker').onclick = () => showDrawerTab('picker');
$('show-editor').onclick = () => showDrawerTab('editor');
$('show-formulas').onclick = () => showDrawerTab('formulas');
$('formula-align').onchange = () => { $('formula-age-field').hidden = $('formula-align').value !== 'previous'; };
$('new-formula').onclick = () => {
  resetFormula();
  renderFormulaEditor(selected());
  $('formula-expression').focus();
};
$('formula-form').onsubmit = async event => {
  event.preventDefault();
  const draft = copy(board);
  const formulas = draft.charts[active].formulas ??= [];
  const threshold = $('formula-threshold').valueAsNumber;
  const value = {
    expression: $('formula-expression').value, label: $('formula-label').value, unit: $('formula-unit').value,
    align: $('formula-align').value, placement: $('formula-placement').value, maxAge: $('formula-age').valueAsNumber,
    ...(Number.isFinite(threshold) ? { threshold: { value: threshold, direction: $('formula-direction').value } } : {})
  };
  const index = formulaEditing < 0 ? formulas.length : formulaEditing;
  formulas[index] = value;
  if (await resolve(draft, { message: '已计算公式。' })) {
    formulaEditing = index;
    renderFormulaEditor(selected());
  }
};
$('drawer').addEventListener('close', () => {
  $('drawer-status').hidden = true;
  editing = -1;
  pickerMode();
});
$('duplicate-chart').onclick = () => addChart({ ...copy(selected()), title: `${selected().title.slice(0, 44)} 副本` });
$('remove-chart').onclick = () => { board.charts.splice(active, 1); editing = -1; update(); };
$('up-chart').onclick = () => move(-1);
$('down-chart').onclick = () => move(1);
$('save-chart-name').onclick = () => { selected().title = $('chart-name').value.trim() || selected().title; update(); };
$('layout').onchange = () => { selected().layout = $('layout').value; update(); };
$('annotation-kind').onchange = () => {
  const price = $('annotation-kind').value === 'price';
  $('annotation-price-field').hidden = !price;
  $('annotation-date-field').hidden = price;
};
$('add-annotation').onclick = async () => {
  const chart = selected();
  const kind = $('annotation-kind').value;
  if (kind === 'price' && !current?.charts[active]?.data.series.some(series =>
    series.group === 'price' && series.transform === 'raw')) {
    notice('添加水平价位前，请在图中加入一条原值行情序列。', true);
    return;
  }
  const label = $('annotation-label').value.trim();
  const mark = kind === 'price' ? { kind, label, value: $('annotation-price').valueAsNumber }
    : { kind, label, date: $('annotation-date').value };
  const draft = copy(board);
  draft.charts[active].annotations = [...(chart.annotations ?? []), mark];
  if (await resolve(draft, { message: '已添加标记。' })) $('annotation-label').value = '';
};
$('save-board-name').onclick = () => {
  board.title = $('board-name').value.trim() || '我的看板';
  $('board-settings').open = false;
  update();
};
for (const scope of ['chart', 'board']) {
  $(`${scope}-name`).addEventListener('keydown', event => {
    if (event.key === 'Enter') $(`save-${scope}-name`).click();
  });
}
$('range').noValidate = true;
$('range').onsubmit = event => {
  event.preventDefault();
  const { value: start } = $('start');
  const { value: end } = $('end');
  if (!start || !end || start > end) {
    notice(!start || !end ? '请选择起始和结束日期。' : '结束日期应不早于起始日期。', true);
    $(start ? 'end' : 'start').focus();
    return;
  }
  Object.assign(board, { start, end });
  if (!hasSeries(board)) firstRangeManuallySet = true;
  $('range-custom').open = false;
  update();
};
$('range-presets').onclick = event => {
  const control = event.target.closest('[data-days]');
  if (!control) return;
  const extent = boardExtent(catalog, board.charts.some(chart => chart.series.length) ? board : blank());
  if (board.preset === 'vix' && board.end >= extent.start && board.end <= extent.end) extent.end = board.end;
  const days = Number(control.dataset.days);
  board.start = Number.isFinite(days) ? recentStart(extent, days) : extent.start;
  board.end = extent.end;
  if (!hasSeries(board)) firstRangeManuallySet = true;
  update();
};
$('picker').onsubmit = async event => {
  event.preventDefault();
  const first = firstGuidedChart();
  const view = first || event.submitter?.id === 'add-and-view';
  const ref = Object.fromEntries(['dataset', 'snapshot', 'instrument', 'metric', 'type', 'transform'].map(id => [id, $(id).value]));
  if (dataset().periods) ref.period = $('period').value;
  const draft = copy(board);
  if (!draft.charts[active]) draft.charts.push(freshChart());
  const chart = draft.charts[active];
  if (chart.series.some((item, index) => index !== editing && Object.keys(ref).every(key => ref[key] === item[key]))) {
    notice('相同序列已在该图中。', true);
    return;
  }
  const adding = editing < 0;
  if (adding) chart.series.push(ref);
  else chart.series[editing] = { ...ref, key: chart.series[editing].key };
  if (first) {
    chart.title = seriesLabel(ref);
    if (!firstRangeManuallySet) {
      const coverage = instrument();
      draft.end = coverage.end;
      draft.start = recentStart(coverage, 90);
    }
  }
  const applied = await resolve(draft, { message: adding && !first ? '已加入图表。' : adding ? '' : '已保存序列。' });
  if (applied) {
    editing = -1;
    pickerMode();
  }
  if (applied && view) {
    $('drawer').close();
    const card = $('canvas').children[active];
    const target = first ? $('creation-next') : card;
    target?.scrollIntoView({ block: 'nearest' });
    target?.querySelector('button')?.focus({ preventScroll: true });
  }
};
$('import').onclick = () => $('file').click();
$('file').onchange = async event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  try {
    if (file.size > 8192) throw new Error('配置不能超过 8 KiB。');
    await load(requireViewConfig(JSON.parse(await file.text())), '配置已导入。');
  } catch (error) {
    notice(error instanceof SyntaxError ? '配置须为有效的 JSON。' : error.message, true);
  }
};
$('export').onclick = () => {
  downloadBlob(JSON.stringify(current.config, null, 2), 'application/json', 'ftshare-board.json');
};
$('save-draft').onclick = () => {
  if (!current) return;
  try {
    activeDraft = saveDraft(current.config, activeDraft).id;
    authoring = true;
    $('presets').hidden = true;
    history.replaceState({}, '', authorUrl('/workbench', current.viewUrl, activeDraft));
    notice('已保存到当前浏览器。');
  } catch (error) {
    notice(error.message, true);
  }
};
$('preview-board').onclick = () => {
  if (current) location.assign(authorUrl('/preview', current.viewUrl, activeDraft));
};
$('share').onclick = async () => {
  const href = new URL(current.viewUrl, location.href).href;
  try {
    await navigator.clipboard.writeText(href);
    notice('视图链接已复制。');
  } catch {
    $('share-url').value = href;
    $('share-url').hidden = false;
    $('share-url').select();
  }
};

async function init() {
  catalog = await json('/api/catalog');
  const presets = Object.keys(viewLabels).map(id => catalog.presets.find(item => item.id === id)).filter(Boolean);
  $('presets').replaceChildren(...presets.map(preset => {
    const view = button(viewLabels[preset.id], () => showPreset(preset));
    view.dataset.preset = preset.id;
    return view;
  }));
  $('presets').hidden = authoring;
  $('catalog-filters').replaceChildren(...[['', '全部'], ...Object.entries(securityFilters).map(([id, [label]]) => [id, label]),
    ...catalog.datasets.map(item => [item.id, categoryLabels[item.id] ?? item.label])]
    .map(([id, label]) => {
      const filter = button(label, () => { selectedDataset = id; resultLimit = 10; renderResults(); });
      filter.dataset.category = id;
      return filter;
    }));
  setPickerStage('search');
  board = blank();
  $('board-name').value = board.title;
  $('start').value = board.start;
  $('end').value = board.end;
  setBoardHeading();
  editor();
  document.querySelector('.studio').inert = false;
  const query = routeQuery;
  const token = query.get('view');
  if (token !== null) {
    try {
      const config = readView(token);
      guiding = config?.version === 2 && !config.preset && !config.charts?.some(chart => chart.series?.length);
      if (!(await load(config))) render([]);
    } catch {
      render([]);
      notice('无法读取视图链接。请选择示例或导入配置。', true);
    }
  } else if (activeDraft !== null) {
    try {
      const draft = readDraft(activeDraft);
      if (!draft) throw new Error('这份草稿在当前浏览器中不可用。');
      guiding = !hasSeries(draft.config);
      if (!(await load(copy(draft.config)))) render([]);
    } catch (error) {
      render([]);
      notice(error.message, true);
    }
  } else if (query.has('copy')) {
    const id = query.get('copy');
    const template = ['etf', 'vix'].includes(id) && presets.find(item => item.id === id);
    if (template) {
      const config = copy(template.config);
      config.title = config.title.slice(0, 44) + ' 副本';
      if (id === 'etf') config.start = recentStart(config, 90);
      if (!(await load(config, '已复制到编辑区。保存草稿后可继续编辑。'))) render([]);
    } else {
      render([]);
      notice('这个案例暂时没有可编辑模板。', true);
    }
  } else if (query.get('preset') === 'blank') {
    await startCustomBoard();
  } else if (!(await showPreset(presets.find(item => item.id === query.get('preset')) ?? presets[0]))) {
    render([]);
  }
}
const themeControl = $('theme');
if (themeControl) {
  function applyTheme(dark) {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    themeControl.textContent = dark ? '浅色' : '深色';
    themeControl.setAttribute('aria-pressed', String(dark));
    plots.forEach(stylePlot);
  }
  applyTheme(localStorage.getItem('ftshare-workbench-theme') === 'dark');
  themeControl.onclick = () => {
    const dark = document.documentElement.dataset.theme !== 'dark';
    applyTheme(dark);
    localStorage.setItem('ftshare-workbench-theme', dark ? 'dark' : 'light');
  };
} else {
  window.addEventListener('ftshare:theme-change', () => plots.forEach(stylePlot));
}
function setCompactControls() {
  for (const id of ['more-actions', 'board-actions']) $(id).open = !compactScreen.matches;
}
compactScreen.addEventListener('change', setCompactControls);
setCompactControls();
window.addEventListener('resize', () => {
  for (const plot of plots) {
    plot.chart.resize();
    if (plot.compact !== (plot.container.clientWidth < 560)) stylePlot(plot);
  }
});
init().catch(error => {
  document.querySelector('.studio').inert = false;
  notice(error.message, true);
});
