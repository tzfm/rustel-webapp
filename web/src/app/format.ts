// Where the places of a score go when it is formatted. The formatter of native rustel makes the
// text, in `format.wasm`.

/** Whether a format can add and remove the character: space and separators. */
const isLayout = (code: number): boolean => code <= 32 || code === 44 || code === 59;

/** Where the code at an offset of `prev` stands in `next`, the same score in another layout. */
export function followLayout(prev: string, next: string, at: number): number {
  let pos = 0;
  const skipLayout = () => {
    while (isLayout(next.charCodeAt(pos))) pos += 1;
  };
  for (let i = 0; i < at; i += 1) {
    if (isLayout(prev.charCodeAt(i))) continue;
    const before = pos;
    skipLayout();
    // The format can drop the parentheses of a lone parameter.
    pos = prev[i] === next[pos] ? pos + 1 : before;
  }
  if (at < prev.length && !isLayout(prev.charCodeAt(at))) {
    skipLayout();
    return pos;
  }
  // Between two pieces of code, as far as the old layout and the new one agree.
  let from = at;
  while (from > 0 && isLayout(prev.charCodeAt(from - 1))) from -= 1;
  for (; from < at && prev[from] === next[pos]; from += 1) pos += 1;
  return pos;
}
