/**
 * Wrap a native `<select>` so its visible face stays on the Studio font scale
 * (12 px) with a terminal chevron, while the transparent native `<select>`
 * fills the hit target and stays 16 px on touch screens so iOS Safari opens
 * its native picker without zooming the page.
 */
export function selectField(select: HTMLSelectElement, extraClass = ""): HTMLSpanElement {
  const wrap = document.createElement("span");
  wrap.className = extraClass ? `tui-select ${extraClass}` : "tui-select";

  const label = document.createElement("span");
  label.className = "tui-select-label";
  label.setAttribute("aria-hidden", "true");

  const caret = document.createElement("span");
  caret.className = "tui-select-caret";
  caret.setAttribute("aria-hidden", "true");
  caret.textContent = "▾";

  select.className = "tui-select-native";
  wrap.append(label, caret, select);

  const sync = () => {
    const selected =
      select.selectedOptions?.[0] ??
      (select.selectedIndex >= 0 ? select.options[select.selectedIndex] : undefined);
    label.textContent = selected?.textContent ?? "";
    wrap.classList.toggle("is-disabled", select.disabled);
  };

  const valueDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
  if (valueDesc?.get && valueDesc.set) {
    const getValue = valueDesc.get;
    const setValue = valueDesc.set;
    Object.defineProperty(select, "value", {
      configurable: true,
      get() {
        return getValue.call(this);
      },
      set(next: string) {
        setValue.call(this, next);
        sync();
      },
    });
  }

  const disabledDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "disabled");
  if (disabledDesc?.get && disabledDesc.set) {
    const getDisabled = disabledDesc.get;
    const setDisabled = disabledDesc.set;
    Object.defineProperty(select, "disabled", {
      configurable: true,
      get() {
        return getDisabled.call(this);
      },
      set(next: boolean) {
        setDisabled.call(this, next);
        sync();
      },
    });
  }

  select.addEventListener("change", sync);
  if (typeof MutationObserver !== "undefined") {
    new MutationObserver(sync).observe(select, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }
  sync();
  return wrap;
}
