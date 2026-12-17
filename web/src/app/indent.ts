// A new line before a chained method follows the method's indentation.
export function indentAfter(text: string, start: number, end: number): string {
  return (
    /^\n([ \t]+)\.[a-z_$]/i.exec(text.slice(end))?.[1] ??
    text.slice(start, end).split(/[^ \t]/, 1)[0]
  );
}
