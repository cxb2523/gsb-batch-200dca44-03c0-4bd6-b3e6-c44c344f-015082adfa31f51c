const string = value => typeof value === 'string' && value.length <= 256;
const number = Number.isFinite;
const object = (value, fields) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(key => Object.hasOwn(fields, key) && fields[key](value[key]));
const list = (item, max) => value => Array.isArray(value) && value.length <= max && value.every(item);
const ref = value => object(value, { dataset: string, snapshot: string, instrument: string, period: string,
  metric: string, type: string, transform: string, key: string });
const formula = value => object(value, { label: string, unit: string, expression: string, align: string,
  maxAge: number, placement: string, threshold: value => object(value, { value: number, direction: string }) });
const mark = value => object(value, { kind: string, value: number, date: string, label: string });
const chart = value => object(value, { title: string, layout: string, series: list(ref, 8),
  formulas: list(formula, 3), annotations: list(mark, 8) });

export function requireViewConfig(value) {
  const valid = value?.version === 1
    ? object(value, { version: number, template: string, snapshot: string, instrument: string, period: string,
      start: string, end: string, series: list(entry => object(entry, { metric: string, type: string }), 8) })
    : value?.version === 2 && object(value, { version: number, preset: string, title: string, start: string,
      end: string, charts: list(chart, 4) });
  if (!valid) throw Object.assign(new Error('请选择工作台导出的看板配置。配置中不能包含数据明细。'),
    { status: 422, code: 'CONFIG_ONLY', field: 'body' });
  return value;
}
