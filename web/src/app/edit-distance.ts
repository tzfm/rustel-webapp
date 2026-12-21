const MAX_LEN = 256;
// Reusable DP scratch buffers capped at 256 entries.
let dpPrev = new Int32Array(64);
let dpCurr = new Int32Array(64);

export function editDistance(a: string, b: string, maxDist: number): number {
  const m = a.length;
  const n = b.length;
  const inf = maxDist + 1;
  if (m > MAX_LEN || n > MAX_LEN || Math.abs(m - n) > maxDist) return inf;
  if (m === 0) return n;
  if (n === 0) return m;
  const need = n + 1;
  let prev = dpPrev;
  let curr = dpCurr;
  if (prev.length < need) {
    const cap = need <= MAX_LEN ? Math.min(MAX_LEN, need + 16) : need;
    prev = new Int32Array(cap);
    curr = new Int32Array(cap);
    if (cap <= MAX_LEN) {
      dpPrev = prev;
      dpCurr = curr;
    }
  }
  const initEnd = Math.min(n, maxDist);
  for (let j = 0; j <= initEnd; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    const lo = Math.max(1, i - maxDist);
    const hi = Math.min(n, i + maxDist);
    curr[0] = i;
    if (lo > 1) curr[lo - 1] = inf;
    let rowMin = inf;
    const ca = a.charCodeAt(i - 1);
    for (let j = lo; j <= hi; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = j <= i - 1 + maxDist ? prev[j] + 1 : inf;
      const v = Math.min(del, curr[j - 1] + 1, prev[j - 1] + cost);
      curr[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxDist) return inf;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n] > maxDist ? inf : prev[n];
}
