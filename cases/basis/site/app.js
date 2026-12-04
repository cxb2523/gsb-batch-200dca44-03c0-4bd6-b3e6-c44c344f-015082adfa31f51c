import { init, use } from 'echarts/core';
import { BarChart, LineChart } from 'echarts/charts';
import { DataZoomComponent, GridComponent, LegendComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { backtest, contracts, createSample } from './sample.mjs';

use([BarChart, LineChart, DataZoomComponent, GridComponent, LegendComponent, TooltipComponent, CanvasRenderer]);

const byId = id => document.getElementById(id);
const samples = new Map();
const charts = new Map();
const number = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const percent = value => number.format(value) + '%';
const positions = { '-1': '空头', '0': '空仓', '1': '多头' };
const palette = ['#147467', '#4267a8', '#ad7238'];
let rows;
let strategyVisible = false;
let strategyDirty = true;

const resizeObserver = new ResizeObserver(entries => {
  for (const { target } of entries) {
    const chart = charts.get(target);
    if (chart && (chart.getWidth() !== target.clientWidth || chart.getHeight() !== target.clientHeight)) chart.resize();
  }
});

function chartOptions() {
  return {
    animation: false,
    color: palette,
    legend: { top: 0, left: 0, textStyle: { color: '#405650' } },
    tooltip: { trigger: 'axis', confine: true },
    grid: { left: 50, right: 56, top: 53, bottom: 56 },
    xAxis: { type: 'category', data: rows.map(row => row.date), boundaryGap: false,
      axisLabel: { hideOverlap: true, color: '#526661' } },
    dataZoom: [{ type: 'inside', zoomOnMouseWheel: 'ctrl', moveOnMouseWheel: false },
      { type: 'slider', showDataShadow: false, height: 16, bottom: 8 }]
  };
}

function draw(id, options) {
  const target = byId(id);
  if (!charts.has(target)) {
    charts.set(target, init(target));
    resizeObserver.observe(target);
  }
  charts.get(target).setOption(options, { notMerge: true });
  target.setAttribute('aria-busy', 'false');
}

function renderMonitor() {
  const contract = byId('contract').value;
  if (!samples.has(contract)) samples.set(contract, createSample(contract));
  const all = samples.get(contract);
  const end = byId('end').value || all.at(-1).date;
  const available = all.filter(row => row.date <= end);
  rows = available.length ? available.slice(-Number(byId('range').value)) : all.slice(0, 1);
  const latest = rows.at(-1);
  byId('spread').textContent = number.format(latest.spread) + ' 点';
  byId('annual').textContent = percent(latest.annual);
  byId('close').textContent = number.format(latest.close) + ' 点';
  byId('change').textContent = latest.change === null ? '—' : number.format(latest.change) + ' pp';
  byId('window').textContent = contracts[contract].label + ' · ' + rows[0].date + ' 至 ' + latest.date + ' · ' + rows.length + ' 条合成记录';

  draw('basis-chart', {
    ...chartOptions(),
    yAxis: [
      { type: 'value', axisLabel: { formatter: '{value}%', color: '#526661' }, splitLine: { lineStyle: { color: '#e0e9e6' } } },
      { type: 'value', scale: true, axisLabel: { color: '#526661' }, splitLine: { show: false } },
      { type: 'value', show: false }
    ],
    series: [
      { name: '年化基差', type: 'line', showSymbol: false, lineStyle: { width: 1.8 }, data: rows.map(row => row.annual.toFixed(3)) },
      { name: '指数收盘', type: 'line', showSymbol: false, yAxisIndex: 1, lineStyle: { width: 1.6 }, data: rows.map(row => row.close.toFixed(2)) },
      { name: '两期变化（pp）', type: 'bar', yAxisIndex: 2, itemStyle: { opacity: 0.28 },
        data: rows.map(row => row.change === null ? null : row.change.toFixed(3)) }
    ]
  });
  updateStrategy();
}

function validNumber(id, fallback) {
  const input = byId(id);
  return input.validity.valid && input.value ? Number(input.value) : fallback;
}

function renderStrategy() {
  if (!strategyVisible || !strategyDirty) return;
  const result = backtest(rows, validNumber('threshold', 0.4), validNumber('cost', 2));
  byId('return').textContent = percent((result.equity - 1) * 100);
  byId('drawdown').textContent = percent(result.drawdown * 100);
  byId('trades').textContent = String(result.trades);
  byId('position').textContent = positions[result.position];

  draw('strategy-chart', {
    ...chartOptions(),
    yAxis: { type: 'value', scale: true, axisLabel: { formatter: value => value.toFixed(2) },
      splitLine: { lineStyle: { color: '#e0e9e6' } } },
    series: [
      { name: '样例策略', type: 'line', showSymbol: false, data: result.points.map(([value]) => value.toFixed(4)) },
      { name: '同期指数', type: 'line', showSymbol: false, data: result.points.map(([, value]) => value.toFixed(4)) }
    ]
  });
  strategyDirty = false;
}

function updateStrategy() {
  strategyDirty = true;
  renderStrategy();
}

for (const id of ['contract', 'range', 'end']) byId(id).addEventListener('change', renderMonitor);
for (const id of ['threshold', 'cost']) byId(id).addEventListener('change', updateStrategy);

renderMonitor();
const intersection = new IntersectionObserver(([entry]) => {
  strategyVisible = entry.isIntersecting;
  renderStrategy();
}, { rootMargin: '80px' });
intersection.observe(byId('backtest'));
