function insort(a, v) { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] <= v) lo = m + 1; else hi = m } a.splice(lo, 0, v); return lo }
function bisectR(a, v) { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] <= v) lo = m + 1; else hi = m } return lo }
function zexp(x, minN) {  // pandas expanding(minN).mean/std(ddof=1)
  const out = new Array(x.length).fill(null); let n = 0;
  // Welford for stability
  let mean = 0, m2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = x[i];
    if (v != null) { n++; const d = v - mean; mean += d / n; m2 += d * (v - mean) }
    if (v != null && n >= minN) { const sd = Math.sqrt(m2 / (n - 1)); if (sd > 0) out[i] = (v - mean) / sd }
  }
  return out;
}
function zfull(x) {
  const v = x.filter(a => a != null); const m = v.reduce((a, b) => a + b, 0) / v.length;
  const sd = Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (v.length - 1));
  return x.map(a => a == null || !(sd > 0) ? null : (a - m) / sd);
}
function rankPct(x) {  // pandas rank(pct=True), average ties
  const idx = []; x.forEach((v, i) => { if (v != null) idx.push(i) });
  idx.sort((a, b) => x[a] - x[b]); const out = new Array(x.length).fill(null); const n = idx.length;
  for (let i = 0; i < n;) { let j = i; while (j + 1 < n && x[idx[j + 1]] === x[idx[i]]) j++; const r = (i + j) / 2 + 1; for (let k = i; k <= j; k++) out[idx[k]] = r / n; i = j + 1 }
  return out;
}
function expPct(x, minN) {
  const out = new Array(x.length).fill(null), h = [];
  for (let i = 0; i < x.length; i++) { const v = x[i]; if (v == null) continue; insort(h, v); if (h.length >= minN) out[i] = bisectR(h, v) / h.length }
  return out;
}
export function compute(E, o) {
  const N = E.x.length;
  const P = E['idx_' + o.idx], fr = E['fr_' + o.flow], w = o.w, q = o.q, L = o.L, minN = 120;
  const Rr = new Array(N).fill(null), F = new Array(N).fill(null);
  for (let i = 0; i < N; i++) {
    if (i >= w && P[i] != null && P[i - w] != null) Rr[i] = P[i] / P[i - w] - 1;
    if (i >= w - 1) { let s = 0, ok = true; for (let k = i - w + 1; k <= i; k++) { if (fr[k] == null) { ok = false; break } s += fr[k] } if (ok) F[i] = s }
  }
  const okm = Rr.map((r, i) => r != null && F[i] != null);
  const Rm = Rr.map((r, i) => okm[i] ? r : null), Fm = F.map((f, i) => okm[i] ? f : null);
  let zR, zF;
  if (o.mode === 'full') { zR = zfull(Rm); zF = zfull(Fm) } else { zR = zexp(Rm, minN); zF = zexp(Fm, minN) }
  const dev = zR.map((r, i) => {
    if (o.cal === 'dev') return r == null || zF[i] == null ? null : zF[i] - r;
    if (o.cal === 'flow') return zF[i]; return r == null ? null : -r });
  const pc = o.mode === 'full' ? rankPct(dev) : expPct(dev, minN);
  const buy = [], sell = [], keep = [], cancel = [];
  for (let i = 0; i < N; i++) {
    let b = pc[i] != null && pc[i] >= 1 - q && Rr[i] != null && Rr[i] < 0;
    let s = pc[i] != null && pc[i] <= q && Rr[i] != null && Rr[i] > 0;
    if (o.sign && o.cal === 'dev') { b = b && F[i] > 0; s = s && F[i] < 0 }
    buy.push(b); sell.push(s);
    const t = E.sse_t150[i]; const kp = o.trend ? (t != null && t > 0) : true;
    keep.push(s && kp); cancel.push(s && !kp);
  }
  const side = arr => {
    const lvl = new Array(N).fill(0), cid = new Array(N).fill(0), first = new Array(N).fill(false);
    let last = -1e9, c = 0; const seen = new Set();
    for (let i = 0; i < N; i++) {
      if (!arr[i]) continue;
      let d = 0; for (let k = Math.max(0, i - L + 1); k <= i; k++) d += arr[k] ? 1 : 0;
      lvl[i] = Math.min(d, 3);
      if (i - last > L) c++; cid[i] = c; last = i;
      const key = c + '|' + lvl[i]; if (!seen.has(key)) { seen.add(key); first[i] = true }
    }
    return {lvl, cid, first};
  };
  return {P, R: Rr, F, dev, pc, buy, sell, keep, cancel, B: side(buy), S: side(sell)};
}
