// The WAV export: the form of its sheet, the request and the download.

import type { FromFrame } from "../protocol.ts";
import type { AskFrameFn } from "./ingest.ts";
import { selectField } from "./select-field.ts";

/** What the export form needs from the Studio. */
interface ExportHost {
  getCps(): number;
  getActiveSceneName(): string;
  onExportWav(seconds: number, filename: string, limiter: boolean): void;
}

/** The form of the export sheet. `close` closes the sheet. */
export function exportForm(host: ExportHost, close: () => void): HTMLElement {
  const cps = host.getCps();
  const form = document.createElement("div");
  form.className = "sheet-form";

  const modeRow = document.createElement("div");
  modeRow.className = "panel-row";
  const durInput = document.createElement("input");
  durInput.type = "number";
  durInput.className = "sheet-input";
  durInput.min = "1";
  durInput.max = "120";
  durInput.value = "8";
  const unitSel = document.createElement("select");
  for (const [val, lbl] of [
    ["sec", "seconds"],
    ["cyc", `cycles (${(1 / Math.max(0.01, cps)).toFixed(2)}s each)`],
  ]) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = lbl;
    unitSel.append(opt);
  }
  modeRow.append(durInput, selectField(unitSel));

  const presets = document.createElement("div");
  presets.className = "chip-list";
  for (const s of [4, 8, 16, 32]) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip";
    b.textContent = `${s}s`;
    b.addEventListener("click", () => {
      unitSel.value = "sec";
      durInput.value = String(s);
    });
    presets.append(b);
  }

  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.className = "sheet-input";
  nameInput.value = `${host.getActiveSceneName()}.wav`;

  let includeLimiter = true;
  const limRow = document.createElement("div");
  limRow.className = "settings-row";
  const limInfo = document.createElement("div");
  limInfo.className = "settings-info";
  const limLbl = document.createElement("div");
  limLbl.className = "settings-lbl";
  limLbl.textContent = "Include master limiter";
  const limHint = document.createElement("div");
  limHint.className = "settings-hint";
  limHint.textContent =
    "Apply brickwall safety limiter to exported WAV (turn off for raw headroom)";
  limInfo.append(limLbl, limHint);
  const limBtn = document.createElement("button");
  limBtn.type = "button";
  limBtn.className = "settings-toggle";
  limBtn.dataset.exportLimiter = "1";
  limBtn.setAttribute("aria-pressed", "true");
  limBtn.textContent = "on";
  limBtn.addEventListener("click", () => {
    includeLimiter = !includeLimiter;
    limBtn.setAttribute("aria-pressed", String(includeLimiter));
    limBtn.textContent = includeLimiter ? "on" : "off";
  });
  limRow.append(limInfo, limBtn);

  const goBtn = document.createElement("button");
  goBtn.type = "button";
  goBtn.className = "tui-act is-accent";
  goBtn.textContent = "[render & download wav]";
  goBtn.addEventListener("click", () => {
    const raw = Math.max(1, Number(durInput.value) || 8);
    const seconds =
      unitSel.value === "cyc"
        ? Math.min(120, Math.max(1, Math.round(raw / Math.max(0.01, cps))))
        : Math.min(120, Math.max(1, Math.round(raw)));
    const fname = `${(nameInput.value.trim() || "rustel-export.wav").replace(/\.wav$/i, "")}.wav`;
    close();
    host.onExportWav(seconds, fname, includeLimiter);
  });

  goBtn.dataset.keys = "";
  form.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || !(e.target instanceof HTMLInputElement)) return;
    e.preventDefault();
    goBtn.click();
  });
  form.append(modeRow, presets, nameInput, limRow, goBtn);
  return form;
}

export function downloadBlob(filename: string, data: BlobPart, mime: string): void {
  const blob = new Blob([data], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function runExportWav(
  seconds: number,
  filename: string,
  text: string,
  limiter: boolean,
  askFrame: AskFrameFn,
  onFail: (reply: FromFrame) => never,
  onToast: (msg: string) => void,
): Promise<void> {
  onToast(`Rendering ${seconds}s WAV...`);
  const reply = await askFrame(
    (id) => ({ type: "exportWav", id, text, seconds, limiter }),
    undefined,
    55_000,
  );
  if (reply.type === "wavReady" && reply.bytes !== undefined) {
    downloadBlob(filename, reply.bytes, "audio/wav");
    onToast(`Exported ${filename} (${Math.round(reply.bytes.byteLength / 1024)} KB)`);
  } else {
    onFail(reply);
  }
}
