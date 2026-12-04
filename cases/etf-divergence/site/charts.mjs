const modules = new Map();
const colors = { line: '#376ebd', inflow: '#cf454c', outflow: '#138d71', rank: '#7556aa', grid: '#e8edf3' };
const valueAxis = (name, extra = {}) => ({
  type: 'value', name, nameTextStyle: { color: '#506175' },
  axisLabel: { color: '#506175' }, splitLine: { lineStyle: { color: colors.grid } }, ...extra
});
const dateAxis = (dates, gridIndex = 0) => ({
  type: 'category', data: dates, gridIndex, boundaryGap: false,
  axisLabel: { color: '#506175', hideOverlap: true }, axisLine: { lineStyle: { color: '#bdc9d6' } }
});
const seriesBase = { animation: false, emphasis: { focus: 'series' } };
const line = (name, data, color, extra = {}) => ({
  ...seriesBase, name, data, type: 'line', showSymbol: false, connectNulls: false,
  lineStyle: { width: 1.6, color }, itemStyle: { color }, ...extra
});
const bars = (name, data, color, extra = {}) => ({
  ...seriesBase, name, data, type: 'bar', itemStyle: { color }, ...extra
});
const flowColor = ({ value }) => value > 0 ? colors.inflow : colors.outflow;
const zoom = (xAxisIndex, range) => ['inside', 'slider'].map(type => ({
  type, xAxisIndex, filterMode: 'none', ...(type === 'slider' ? { bottom: 10, height: 22 } : {}),
  ...(range ? { startValue: range[0], endValue: range[1] } : {})
}));
const legendArea = { top: 8, left: 8, right: 8, textStyle: { color: '#334155' } };
const legend = { ...legendArea, type: 'scroll', itemGap: 12, pageButtonGap: 6, pageIconSize: 11 };
const signalLegendLabels = {
  背离买入信号: '背离买入',
  保留卖出信号: '保留卖出',
  取消卖出信号: '取消卖出',
  '累计净申赎（占规模 %）': '累计净申赎'
};

function chartTheme({ xAxis, yAxis, legend, title }) {
  const dark = document.documentElement.dataset.theme === 'dark';
  const ink = dark ? '#c0d4db' : '#506175';
  const grid = dark ? '#28414b' : colors.grid;
  const list = value => Array.isArray(value) ? value : value ? [value] : [];
  return {
    textStyle: { color: ink },
    xAxis: list(xAxis).map(axis => ({ axisLabel: { ...axis.axisLabel, color: ink }, axisLine: { lineStyle: { color: dark ? '#49616d' : '#bdc9d6' } } })),
    yAxis: list(yAxis).map(axis => ({
      axisLabel: { ...axis.axisLabel, color: ink },
      nameTextStyle: { ...axis.nameTextStyle, color: ink },
      splitLine: { ...axis.splitLine, lineStyle: { color: grid } }
    })),
    legend: list(legend).map(item => ({ textStyle: { ...item.textStyle, color: ink } })),
    title: list(title).map(item => ({ textStyle: { ...item.textStyle, color: ink } }))
  };
}

window.addEventListener?.('ftshare:theme-change', () => {
  for (const chart of modules.values()) chart.setOption(chartTheme(chart.getOption()));
});

function draw(id, options) {
  const node = document.getElementById(id);
  let chart = modules.get(id);
  if (!chart) {
    chart = window.echarts.init(node);
    modules.set(id, chart);
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => chart.resize()).observe(node);
  }
  chart.resize();
  chart.setOption({ tooltip: { trigger: 'axis', confine: true }, ...options }, true);
  if (document.documentElement?.dataset.theme === 'dark') chart.setOption(chartTheme(options));
}

export function resizeCharts() {
  for (const chart of modules.values()) if (chart.getDom().clientWidth > 0) chart.resize();
}

export function drawSignalChart({ dates, name, prices, markers, flows, ranks, threshold, range }) {
  const margins = { left: 52, right: 38 };
  // Leave a gutter for each axis title and the previous panel's lowest tick.
  const groups = [
    { ...margins, top: 102, height: 208 },
    { ...margins, top: 356, height: 98 },
    { ...margins, top: 500, bottom: 72 }
  ];
  const panelAxis = (title, extra) => valueAxis(title, {
    nameGap: 17, nameTextStyle: { color: '#506175', align: 'left', fontWeight: 600 }, ...extra
  });
  draw('rep-chart', {
    grid: groups,
    legend: {
      ...legendArea, padding: 0, itemWidth: 20, itemHeight: 12, itemGap: 8,
      formatter: label => signalLegendLabels[label] ?? label
    },
    axisPointer: { link: [{ xAxisIndex: [0, 1, 2] }] },
    xAxis: groups.map((_, i) => {
      const axis = dateAxis(dates, i);
      return i === 2 ? axis : { ...axis, axisLabel: { show: false }, axisTick: { show: false } };
    }),
    yAxis: [
      panelAxis('指数（点）', { scale: true }),
      panelAxis('净申赎（%）', { gridIndex: 1 }),
      panelAxis('分位', { gridIndex: 2, min: 0, max: 1 })
    ],
    dataZoom: zoom([0, 1, 2], range),
    series: [
      line(name, prices, colors.line),
      ...markers.map(({ label, values, color, rotation }) => ({
        ...seriesBase, type: 'scatter', name: label, data: values, symbol: 'triangle', symbolRotate: rotation,
        symbolSize: point => 5 + point[2] * 3, itemStyle: { color },
        tooltip: { trigger: 'item', valueFormatter: value => String(value) }
      })),
      bars('累计净申赎（占规模 %）', flows, flowColor, { xAxisIndex: 1, yAxisIndex: 1 }),
      line('背离分位', ranks, colors.rank, { xAxisIndex: 2, yAxisIndex: 2,
        markLine: { symbol: 'none', data: [{ yAxis: threshold }, { yAxis: 1 - threshold }] } })
    ]
  });
}

export function drawFlowChart(id, dates, measures, price, { cumulative = false, gaps } = {}) {
  draw(id, {
    grid: { left: 68, right: 65, top: 72, bottom: 68 },
    legend, xAxis: dateAxis(dates), yAxis: [
      valueAxis(cumulative ? '累计净申赎（亿元）' : '净申赎（亿元）'),
      valueAxis('上证指数（点）', { position: 'right', scale: true, splitLine: { show: false } })
    ],
    dataZoom: zoom([0]),
    series: [
      ...measures.map(({ name, values, color }) => cumulative ? line(name, values, color) :
        bars(name, values, color, { stack: 'flows' })),
      line('上证指数', price, '#c87b19', { yAxisIndex: 1, z: 6,
        lineStyle: { width: 1.6, color: '#c87b19', type: 'dashed' } }),
      ...(gaps?.some(Number.isFinite) ? [{
        name: '净申赎数据不完整', type: 'scatter', data: gaps, symbol: 'diamond', symbolSize: 7,
        itemStyle: { color: '#a96d19' }, z: 7,
        tooltip: { valueFormatter: () => '查阅覆盖状态' }
      }] : [])
    ]
  });
}

export function drawEventBars(id, labels, groups, title) {
  draw(id, {
    title: { text: title, left: 'center', textStyle: { fontSize: 13 } },
    grid: { top: 75, bottom: 42, left: 56, right: 26 },
    tooltip: { trigger: 'axis', confine: true, valueFormatter: value => value == null ? '—' : Number(value).toFixed(2) + '%' },
    legend: { ...legend, top: 29, show: groups.length > 1 },
    xAxis: { ...dateAxis(labels), boundaryGap: true },
    yAxis: valueAxis('收益（%）'),
    series: groups.map(group => bars(group.name, group.values, group.color, { barMaxWidth: 48 }))
  });
}

export function drawEventPath(path) {
  draw('path-chart', {
    grid: { top: 60, bottom: 60, left: 70, right: 70 },
    legend, xAxis: { ...dateAxis(path.k), name: '交易日' },
    yAxis: [valueAxis('累计收益（%）'), valueAxis('累计净申赎（%）', { position: 'right', splitLine: { show: false } })],
    series: [
      line('25% 分位', path.ret_lo, '#a1a8dc'),
      line('75% 分位', path.ret_hi, '#a1a8dc'),
      line('平均上证收益（' + path.n + ' 个事件）', path.ret, colors.line,
        { markLine: { symbol: 'none', data: [{ xAxis: '0' }] } }),
      line('平均净申赎（占规模）', path.flow, colors.inflow, { yAxisIndex: 1 })
    ]
  });
}
