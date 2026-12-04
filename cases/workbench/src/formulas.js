const supported = {
  ABS: { description: '绝对值', arity: 1 },
  LAG: { description: '前 N 个观测', arity: 2 },
  SMA: { description: 'N 期移动平均', arity: 2 },
  SUM: { description: 'N 期滚动合计', arity: 2 },
  ROC: { description: '相对 N 期前的变化百分比', arity: 2 },
  ZSCORE: { description: 'N 期滚动 Z 分数', arity: 2 }
};

export const formulaFunctions = Object.entries(supported).map(([name, { description, arity }]) =>
  ({ name, description, arity }));

export function parseFormula(expression) {
  if (typeof expression !== 'string' || !expression.trim() || expression.length > 220) {
    throw new Error('公式须为 1 至 220 个字符');
  }
  const tokens = expression.match(/(?:\d+(?:\.\d*)?|\.\d+)|[a-zA-Z]+|[+*/(),-]|\S/g) ?? [];
  let cursor = 0;
  const dependencies = new Set();
  const expect = token => {
    if (tokens[cursor++] !== token) throw new Error(`缺少“${token}”`);
  };
  function atom() {
    const token = tokens[cursor++];
    if (token === '+' || token === '-') return { unary: token, child: atom() };
    if (token === '(') {
      const result = chain(0);
      expect(')');
      return result;
    }
    if (/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(token ?? '') && Number.isFinite(Number(token))) {
      return { number: Number(token) };
    }
    const key = (token ?? '').toUpperCase();
    if (/^[A-Z]$/.test(key) && tokens[cursor] !== '(') {
      dependencies.add(key);
      return { key };
    }
    if (!Object.hasOwn(supported, key)) throw new Error(token ? `无法识别“${token}”` : '公式缺少数值或序列');
    expect('(');
    const child = chain(0);
    let number;
    if (supported[key].arity === 2) {
      expect(',');
      const size = tokens[cursor++];
      if (!/^\d+$/.test(size ?? '') || Number(size) < 1 || Number(size) > 252) {
        throw new Error('滚动周期须为 1 至 252 的整数');
      }
      number = Number(size);
    }
    expect(')');
    return { fn: key, child, size: number };
  }
  function chain(level) {
    if (level === 2) return atom();
    let node = chain(level + 1);
    const operators = level ? ['*', '/'] : ['+', '-'];
    while (operators.includes(tokens[cursor])) {
      const operator = tokens[cursor++];
      node = { operator, left: node, right: chain(level + 1) };
    }
    return node;
  }
  const tree = chain(0);
  if (cursor !== tokens.length) throw new Error(`无法识别“${tokens[cursor]}”`);
  if (!dependencies.size) throw new Error('公式至少引用一条数据序列');
  return { tree, dependencies: [...dependencies] };
}

const finite = value => Number.isFinite(value) ? value : null;

function calculate(tree, inputs, length) {
  if (tree.key) return inputs.get(tree.key);
  if (tree.number !== undefined) return Array(length).fill(tree.number);
  if (tree.operator) {
    const left = calculate(tree.left, inputs, length);
    const right = calculate(tree.right, inputs, length);
    return left.map((a, i) => {
      const b = right[i];
      if (a === null || b === null) return null;
      if (tree.operator === '+') return finite(a + b);
      if (tree.operator === '-') return finite(a - b);
      if (tree.operator === '*') return finite(a * b);
      return b === 0 ? null : finite(a / b);
    });
  }
  const values = calculate(tree.child, inputs, length);
  if (tree.unary) return values.map(value => value === null || tree.unary === '+' ? value : -value);
  if (tree.fn === 'ABS') return values.map(value => value === null ? null : Math.abs(value));
  const size = tree.size;
  if (tree.fn === 'LAG') return values.map((_, i) => values[i - size] ?? null);
  if (tree.fn === 'ROC') return values.map((value, i) => {
    const prior = values[i - size];
    return value === null || !prior ? null : finite((value / prior - 1) * 100);
  });
  let total = 0;
  let missing = 0;
  return values.map((value, i) => {
    const expired = values[i - size];
    total += (value ?? 0) - (expired ?? 0);
    missing += Number(value === null) - Number(expired === null);
    if (i + 1 < size || missing) return null;
    if (tree.fn === 'SUM') return finite(total);
    const mean = total / size;
    if (tree.fn === 'SMA') return finite(mean);
    const window = values.slice(i + 1 - size, i + 1);
    const std = Math.sqrt(window.reduce((sum, number) => sum + (number - mean) ** 2, 0) / size);
    return std > 0 ? finite((value - mean) / std) : null;
  });
}

export function evaluateFormula(parsed, sources, dates, align, maxAge, threshold) {
  const inputs = parsed.dependencies.map(key => sources.get(key));
  const stamps = align === 'previous' ? dates.map(Date.parse) : null;
  const indices = align === 'previous' ? inputs[0].observationIndices
    : inputs[0].observationIndices.filter(i => inputs.every(source => source.observations.has(i)));
  const matched = new Map(parsed.dependencies.map((key, j) => {
    const source = inputs[j];
    let pointer = -1;
    const values = indices.map(i => {
      if (align !== 'previous' || j === 0) return source.values[i];
      while (source.observationIndices[pointer + 1] <= i) pointer++;
      const found = source.observationIndices[pointer];
      if (found === undefined || stamps[i] - stamps[found] > maxAge * 86400000) return null;
      return source.values[found];
    });
    return [key, values];
  }));
  const output = calculate(parsed.tree, matched, indices.length);
  const values = Array(dates.length).fill(null);
  const events = [];
  for (const [i, index] of indices.entries()) {
    const value = values[index] = output[i];
    const prior = output[i - 1];
    if (!threshold || !Number.isFinite(prior) || value === null) continue;
    const direction = prior < threshold.value && value >= threshold.value ? 'up'
      : prior > threshold.value && value <= threshold.value ? 'down' : null;
    if (direction && (threshold.direction === 'both' || threshold.direction === direction)) {
      events.push({ date: dates[index], value, direction });
    }
  }
  return { values, observationIndices: indices, missingDays: output.filter(value => value === null).length, events };
}
