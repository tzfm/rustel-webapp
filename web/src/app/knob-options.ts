// The list of the options that a call takes, to search and add: `a` on a rail, as in the terminal
// Studio.

import type { RefOption } from "./browser.ts";
import { fuzzyScore } from "./complete.ts";

/** What an option takes: its default, and its travel. */
function detailOf({ range: [min, max], value }: RefOption): string {
  const travel = `${min} to ${max}`;
  return value === undefined ? travel : `${value} · ${travel}`;
}

/** Builds the list, with its first row selected. `choose` takes the option of Enter or of a click,
 * and nothing when Escape closes the list. */
export function optionList(
  call: string,
  options: readonly RefOption[],
  choose: (option?: RefOption) => void,
): HTMLElement {
  const el = document.createElement("div");
  el.className = "knob-form knob-options";
  const search = document.createElement("input");
  search.type = "search";
  search.className = "panel-search browser-search";
  search.placeholder = "search · Enter adds · Esc back";
  search.autocomplete = "off";
  search.spellcheck = false;
  const list = document.createElement("div");
  list.id = "knob-options";
  list.className = "browser-list";
  list.tabIndex = -1;
  for (const [name, value] of [
    ["role", "combobox"],
    ["aria-label", `Add an option of ${call}`],
    ["aria-expanded", "true"],
    ["aria-controls", list.id],
  ]) {
    search.setAttribute(name, value);
  }
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", `The options of ${call}`);
  el.append(search, list);

  let rows: HTMLElement[] = [];
  let found: readonly RefOption[] = [];
  let at = 0;
  const select = (to: number): void => {
    at = Math.max(0, Math.min(rows.length - 1, to));
    for (const [i, row] of rows.entries()) {
      row.classList.toggle("is-selected", i === at);
      row.setAttribute("aria-selected", String(i === at));
    }
    search.setAttribute("aria-activedescendant", rows[at]?.id ?? "");
    rows[at]?.scrollIntoView({ block: "nearest" });
  };
  const draw = (): void => {
    const query = search.value.trim();
    found = options
      .map((option) => ({ option, score: query === "" ? 1 : fuzzyScore(query, option.key) }))
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score)
      .map(({ option }) => option);
    rows = found.map((option, i) => {
      const row = document.createElement("div");
      row.id = `knob-option-${i}`;
      row.className = "b-row";
      row.setAttribute("role", "option");
      const name = document.createElement("span");
      name.className = "b-name";
      name.textContent = option.key;
      const detail = document.createElement("span");
      detail.className = "b-det";
      detail.textContent = detailOf(option);
      row.append(name, detail);
      return row;
    });
    const none = document.createElement("p");
    none.className = "panel-muted";
    none.textContent = `no match: ${query}`;
    list.replaceChildren(...(rows.length > 0 ? rows : [none]));
    select(0);
  };

  search.addEventListener("input", draw);
  // The search field keeps the focus, so a click does not close the list.
  list.addEventListener("mousedown", (e) => e.preventDefault());
  list.addEventListener("click", (e) => {
    const row = rows.findIndex((row) => row.contains(e.target as Node));
    if (row >= 0) choose(found[row]);
  });
  el.addEventListener("keydown", (e) => {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "ArrowDown") select(at + 1);
    else if (e.key === "ArrowUp") select(at - 1);
    else if (e.key === "Escape") choose();
    else if (e.key !== "Enter") return;
    else if (found[at]) choose(found[at]);
    e.preventDefault();
  });
  draw();
  return el;
}
