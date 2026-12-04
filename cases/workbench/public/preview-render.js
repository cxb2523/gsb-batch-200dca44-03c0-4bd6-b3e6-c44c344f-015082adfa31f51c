import { chartOptions } from './charts.js';

export function renderPreview(output, title, summary, target) {
  title.textContent = output.config.title;
  const modes = new Set(output.charts.flatMap(chart => chart.data.series.map(item => item.mode)));
  summary.textContent = [output.config.start + ' 至 ' + output.config.end,
    modes.size === 1 && modes.has('sample') ? '模拟样例' : '含授权快照'].join(' · ');
  const plots = [];
  let index = 0;
  for (const { config, data } of output.charts) {
    if (!data.series.length) continue;
    const card = document.createElement('article');
    card.className = 'author-card';
    card.id = 'chart-' + (++index);
    const label = Object.assign(document.createElement('h2'), { textContent: config.title });
    const range = data.actualRange ? data.actualRange.start + ' 至 ' + data.actualRange.end : '所选日期暂无观测';
    const sources = [...new Set(data.series.map(item => item.source))];
    const note = Object.assign(document.createElement('p'), {
      className: 'preview-note',
      textContent: [range, ...sources, data.status === 'partial' ? '含缺失或警告' : ''].filter(Boolean).join(' · ')
    });
    card.append(label, note);
    target.append(card);
    if (data.status === 'empty') continue;
    const area = document.createElement('div');
    area.className = 'preview-chart';
    const panels = new Set(data.series.map(item => item.panel)).size;
    area.dataset.panels = String(panels);
    if (panels > 2) area.style.height = `${panels * 150 + 95}px`;
    area.setAttribute('role', 'img');
    area.setAttribute('aria-label', config.title);
    card.append(area);
    const chart = echarts.init(area);
    let previousCompact;
    const change = () => {
      chart.resize();
      const compact = area.clientWidth < 560;
      if (compact === previousCompact) return;
      previousCompact = compact;
      chart.setOption(chartOptions({ data, annotations: config.annotations }, compact, { etf: true, mode: 'light' }));
    };
    change();
    plots.push({ area, change });
  }
  const resize = new ResizeObserver(entries => {
    for (const { target } of entries) plots.find(plot => plot.area === target)?.change();
  });
  for (const { area } of plots) resize.observe(area);
}
