// Reusable DP scratch buffers for edit distance (avoids allocations per check)
let dpPrev = new Uint16Array(64);
let dpCurr = new Uint16Array(64);

export function editDistance(a: string, b: string, maxDist: number): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  if (m === 0) return n;
  if (n === 0) return m;
  if (dpPrev.length < n + 1) {
    dpPrev = new Uint16Array(n + 16);
    dpCurr = new Uint16Array(n + 16);
  }
  for (let j = 0; j <= n; j += 1) dpPrev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    dpCurr[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const v = Math.min(dpPrev[j] + 1, dpCurr[j - 1] + 1, dpPrev[j - 1] + cost);
      dpCurr[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = dpPrev;
    dpPrev = dpCurr;
    dpCurr = tmp;
  }
  return dpPrev[n];
}
