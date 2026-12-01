// Strict-CSP-safe dynamic CSS sheet (style-src 'self': zero <style> tags, zero inline style="...").
// All dynamic panel widths, heights, and split-tree ratios write into one adopted CSSStyleSheet.

export class LayoutStyleSheet {
  private readonly sheet: CSSStyleSheet;
  private readonly rootVars = new Map<string, string>();
  private readonly rules = new Map<string, string>();
  private dirty = false;

  constructor() {
    this.sheet = new CSSStyleSheet();
    if (typeof document !== "undefined" && Array.isArray(document.adoptedStyleSheets)) {
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, this.sheet];
    }
  }

  setVar(name: string, value: string): void {
    if (this.rootVars.get(name) === value) return;
    this.rootVars.set(name, value);
    this.dirty = true;
  }

  setRule(selector: string, body: string): void {
    if (this.rules.get(selector) === body) return;
    this.rules.set(selector, body);
    this.dirty = true;
  }

  deleteRulesByPrefix(prefix: string): void {
    let changed = false;
    for (const key of this.rules.keys()) {
      if (key.startsWith(prefix)) {
        this.rules.delete(key);
        changed = true;
      }
    }
    if (changed) this.dirty = true;
  }

  flush(): void {
    if (!this.dirty) return;
    this.dirty = false;
    const chunks: string[] = [];
    if (this.rootVars.size > 0) {
      const decls: string[] = [];
      for (const [k, v] of this.rootVars) decls.push(`${k}:${v}`);
      chunks.push(`:root{${decls.join(";")}}`);
    }
    for (const [sel, body] of this.rules) {
      chunks.push(`${sel}{${body}}`);
    }
    this.sheet.replaceSync(chunks.join("\n"));
  }
}
