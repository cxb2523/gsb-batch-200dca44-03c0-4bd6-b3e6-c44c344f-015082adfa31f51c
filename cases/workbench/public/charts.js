// Chart colors from the FtShare ETF funds dashboard.
const themes = {
  classic: {
    text: '#334b65', muted: '#50657a', grid: '#e8eef5', axis: '#ccd9e7',
    background: '#fff', soft: '#f5f8fc', accent: '#3573d1',
    fill: '#c0d8f768', up: '#bf414e', down: '#16806b'
  },
  light: {
    text: '#163039', muted: '#6e8189', grid: '#e3ebee', axis: '#b7c9ce',
    background: '#fff', soft: '#f7fafa', accent: '#087f73',
    fill: 'rgba(8,127,115,.11)', up: '#ce4657', down: '#138b70',
    blue: '#1267b1', orange: '#d69b29', vix: '#d55e00',
    colors: ['#2b6de0', '#0a9d8f', '#dc9635', '#8b65c7', '#d7607a']
  },
  dark: {
    text: '#dfedf0', muted: '#91a8b2', grid: '#28414b', axis: '#49616b',
    background: '#10242e', soft: '#142c36', accent: '#59d8bd',
    fill: 'rgba(89,216,189,.13)', up: '#ff8a97', down: '#4ad6b0',
    blue: '#70b8ff', orange: '#f1bd63', vix: '#ff9c57',
    colors: ['#71a4ff', '#48cbb5', '#efbd6a', '#b69ae7', '#ef93aa']
  }
};
const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 3 });
const warnings = {
  flow_incomplete: '份额或净值覆盖不足',
  cumulative_interrupted: '累计在此日期中断',
  single_expiry_extrapolated: '单期限外推',
  implied_vol_proxy: '隐含波动率代理值',
  missing_source: '来源缺失',
  share_missing: '份额缺失',
  nav_missing: '单位净值缺失',
  share_consolidation: '份额合并',
  share_change_review: '份额变动待核实',
  coverage_metadata_not_provided: '未提供覆盖信息',
  status_and_coverage_not_provided: '未提供状态及覆盖信息',
  adjusted_contract_restored: '调整合约恢复',
  fewer_than_two_valid_expiries: '有效期限不足',
  fallback_below_7d: '短期限回退',
  extrapolated_30d: '期限外推',
  price_jump: '价格跳变',
  price_missing: '价格缺失',
  share_jump: '份额跳变',
  flow_spike: '净申赎异常'
};

export const formatValue = value => value === null ? '—' : number.format(value);
export const warningLabel = code => warnings[code] ?? '来源警告';

function tooltip(data, labels, seriesSelected) {
  return params => {
    const points = Array.isArray(params) ? params : [params];
    const index = typeof points[0]?.axisValue === 'string' ? data.dates.indexOf(points[0].axisValue) : points[0]?.dataIndex;
    if (index === undefined || index < 0) return '';
    return [data.dates[index], ...data.series.flatMap((series, i) => {
      if (seriesSelected?.(labels[i]) === false) return [];
      const value = series.values[index];
      const label = labels[i];
      const codes = series.warnings.find(entry => entry.date === data.dates[index])?.codes ?? [];
      const flag = codes.length ? `  ·  ${codes.map(warningLabel).join('、')}` : '';
      if (Array.isArray(value)) {
        const [open, close, low, high] = value;
        return `${label}  开 ${formatValue(open)}  收 ${formatValue(close)}  低 ${formatValue(low)}  高 ${formatValue(high)} ${series.unit}${flag}`;
      }
      return `${label}  ${formatValue(value)} ${series.unit}${flag}`;
    })].join('\n');
  };
}

function labelsFor({ data, instrument = {} }) {
  return data.series.map(series => series.id === 'price' && instrument.relatedSymbol
    ? `ETF ${instrument.relatedSymbol}（前复权）` : series.label);
}

export function chartOptions(result, compact, { etf = false, mode = 'light', selected, seriesSelected } = {}) {
  const { data } = result;
  const labels = labelsFor(result);
  const theme = etf ? themes[mode] : themes.classic;
  const seriesColors = data.series.map((item, index) => {
    if (!etf) return item.color;
    const metric = item.metric ?? item.id;
    if (['flow', 'histogram'].includes(metric) && item.type === 'bar') return theme.up;
    if (index === data.series.findIndex(series => series.metric === metric)) {
      if (metric === 'index') return theme.orange;
      if (metric === 'cumulative') return theme.text;
      if (metric === 'vix') return theme.vix;
      if (metric === 'price') return theme.blue;
    }
    return theme.colors[index % theme.colors.length];
  });
  const panels = [...new Set(data.series.map(series => series.panel))].sort();
  const priceIndex = data.series.findIndex(series => series.group === 'price' && series.transform !== 'index100');
  const marks = (result.annotations ?? []).flatMap(mark => mark.kind === 'price' && priceIndex >= 0
    ? [{ name: mark.label, yAxis: mark.value }]
    : mark.kind === 'date' && data.dates.includes(mark.date) ? [{ name: mark.label, xAxis: mark.date }] : []);
  const panelById = new Map(panels.map((id, index) => [id, index]));
  const axes = [];
  for (const panel of panels) {
    const positions = new Map();
    for (const item of data.series.filter(series => series.panel === panel)) {
      const group = positions.get(item.axis) ?? [];
      group.push(item);
      positions.set(item.axis, group);
    }
    for (const [axis, items] of [...positions].sort(([a], [b]) => a - b)) {
      axes.push({
        panel, axis, type: 'value', position: positions.size === 2 && axis === 1 ? 'right' : 'left',
        gridIndex: panelById.get(panel), name: items[0].unit,
        scale: items.every(item => item.type !== 'bar'),
        splitNumber: panels.length > 1 ? 3 : 5,
        nameGap: 14,
        nameTextStyle: { color: theme.muted, fontSize: 11 },
        axisLabel: { color: theme.muted, fontSize: 11, hideOverlap: true },
        axisLine: { lineStyle: { color: theme.axis } },
        splitLine: { show: axes.every(item => item.panel !== panel), lineStyle: { color: theme.grid } }
      });
    }
  }
  const paired = panels.length > 1;
  const top = etf ? 68 : compact ? 62 : 55;
  const horizontal = compact ? 51 : 67;
  const grid = panels.length > 2
    ? panels.map((_, index) => ({ left: horizontal, right: horizontal, top: top + index * 150, height: 112 }))
    : paired
    ? [{ left: horizontal, right: horizontal, top, bottom: '48%' },
      { left: horizontal, right: horizontal, top: '61%', bottom: 66 }]
    : [{ left: horizontal, right: horizontal, top, bottom: 66 }];
  function barColor(item, index) {
    const candles = item.metric === 'volume' && data.series.find(series =>
      series.type === 'candlestick' && series.instrument === item.instrument && series.frequency === item.frequency);
    if (candles) return point => {
      const values = candles.values[point.dataIndex];
      return !values ? seriesColors[index] : values[1] >= values[0] ? theme.up : theme.down;
    };
    return etf && !['flow', 'histogram'].includes(item.metric) ? seriesColors[index]
      : point => point.value < 0 ? theme.down : theme.up;
  }

  return {
    animation: false,
    darkMode: etf && mode === 'dark',
    backgroundColor: 'transparent',
    color: seriesColors,
    textStyle: { color: theme.text, fontFamily: 'Inter, -apple-system, PingFang SC, Microsoft YaHei, sans-serif' },
    grid,
    aria: { enabled: true },
    legend: {
      type: 'scroll', data: labels, selectedMode: etf && labels.length > 1, selected,
      left: etf ? 'center' : compact ? 8 : 16, right: 12, top: 12,
      padding: [0, 14], orient: 'horizontal',
      textStyle: { color: theme.muted, fontSize: 11 },
      pageTextStyle: { color: theme.muted }, pageIconColor: theme.accent,
      pageIconInactiveColor: theme.axis, pageIconSize: 10,
      itemWidth: 14, itemHeight: 10, itemGap: compact ? 10 : 18
    },
    tooltip: {
      trigger: 'axis', renderMode: 'richText', axisPointer: { type: 'line' },
      backgroundColor: theme.background, borderColor: theme.grid, borderWidth: 1, padding: [10, 13],
      confine: true, formatter: tooltip(data, labels, seriesSelected), textStyle: { color: theme.text, fontSize: compact ? 10 : 12 }
    },
    axisPointer: { link: [{ xAxisIndex: 'all' }] },
    xAxis: panels.map((_, gridIndex) => ({
      type: 'category', gridIndex, data: data.dates, boundaryGap: true,
      axisLabel: { show: gridIndex === panels.length - 1, color: theme.muted, fontSize: 11, hideOverlap: true },
      axisLine: { lineStyle: { color: theme.axis } }, axisTick: { show: false }
    })),
    yAxis: axes.map(({ panel, axis, ...item }) => item),
    dataZoom: [
      { type: 'inside', xAxisIndex: panels.map((_, index) => index), zoomOnMouseWheel: 'ctrl', moveOnMouseWheel: false, filterMode: 'none' },
      { type: 'slider', xAxisIndex: panels.map((_, index) => index), height: etf ? 16 : 20, bottom: 14,
        left: horizontal, right: horizontal, filterMode: 'none', showDataShadow: etf ? 'auto' : false,
        borderColor: theme.grid, backgroundColor: theme.soft, fillerColor: theme.fill,
        dataBackground: { lineStyle: { color: theme.axis }, areaStyle: { color: theme.grid } },
        selectedDataBackground: { lineStyle: { color: theme.accent }, areaStyle: { color: theme.accent, opacity: .14 } },
        handleStyle: { color: theme.background, borderColor: theme.accent },
        moveHandleStyle: { color: theme.axis }, textStyle: { color: theme.muted } }
    ],
    series: data.series.map((item, index) => ({
      id: item.id, type: item.type, name: labels[index],
      ...(marks.length && index === Math.max(0, priceIndex) ? { markLine: {
        silent: true, symbol: 'none', label: { formatter: '{b}', color: theme.text },
        lineStyle: { color: theme.accent, type: 'dashed' }, data: marks
      } } : {}),
      ...(item.events?.length ? { markPoint: {
        symbol: 'circle', symbolSize: 7, label: { show: false },
        data: item.events.slice(-24).map(event => ({
          name: event.direction === 'up' ? '向上穿越' : '向下穿越',
          coord: [event.date, event.value], itemStyle: { color: event.direction === 'up' ? theme.up : theme.down }
        }))
      } } : {}),
      ...(item.type === 'line' && item.observationIndices?.length < data.dates.length
        ? { data: item.observationIndices.map(i => [data.dates[i], item.values[i]]), encode: { x: 0, y: 1 } }
        : { data: item.type === 'candlestick' ? item.values.map(value => value ?? ['-', '-', '-', '-']) : item.values }),
      xAxisIndex: panelById.get(item.panel),
      yAxisIndex: axes.findIndex(axis => axis.panel === item.panel && axis.axis === item.axis),
      ...(item.type === 'line' ? { showSymbol: ['month', 'quarter', 'year'].includes(item.frequency) ||
        item.values.filter(value => value !== null).length === 1,
        connectNulls: false, lineStyle: { width: etf ? 1.8 : 2, color: seriesColors[index],
          type: etf && item.metric === 'index' ? 'dashed' : 'solid' } } : {}),
      ...(item.type === 'bar' ? { barMaxWidth: 11,
        itemStyle: { color: barColor(item, index) } } : {}),
      ...(item.type === 'candlestick' ? { itemStyle: {
        color: theme.up, color0: theme.down, borderColor: theme.up, borderColor0: theme.down
      } } : {})
    }))
  };
}
