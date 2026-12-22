/** The edit that comments the lines of a selection, or takes the comment away when
 * each line with text has one. `//` goes to the shallowest indent, and blank lines
 * stay as they are. `map` gives the place of an offset after the edit. */
export function commentEdit(
  text: string,
  start: number,
  end: number,
): { from: number; to: number; insert: string; map(at: number): number } {
  const from = text.slice(0, start).lastIndexOf("\n") + 1;
  const stop = text.indexOf("\n", Math.max(start, end - 1));
  const to = stop < 0 ? text.length : stop;
  const rows = text.slice(from, to).split("\n");
  const indent = (row: string) => row.search(/[^ \t]/);
  const full = rows.filter((row) => indent(row) >= 0);
  const off = full.every((row) => row.startsWith("//", indent(row)));
  const left = Math.min(...full.map(indent));
  const marks: [at: number, size: number][] = [];
  let at = from;
  const insert = rows.map((row) => {
    const col = off ? indent(row) : left;
    const line = at;
    at += row.length + 1;
    if (indent(row) < 0) return row;
    const size = off && row[col + 2] !== " " ? 2 : 3;
    marks.push([line + col, size]);
    return row.slice(0, col) + (off ? row.slice(col + size) : `// ${row.slice(col)}`);
  });
  return {
    from,
    to,
    insert: insert.join("\n"),
    map: (p) =>
      marks.reduce((q, [m, size]) => (p < m ? q : q + (off ? -Math.min(p - m, size) : size)), p),
  };
}
