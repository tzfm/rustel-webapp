// The WAV export: its length, the form of its sheet, the request and the download.

import type { ExportLength, FromFrame, Mix } from "../protocol.ts";
import { type AskFrameFn, reportFailure } from "./ingest.ts";
import { selectField } from "./select-field.ts";
import type { Workstation } from "./workstation.ts";

/** What an export needs from the Studio. */
export interface ExportHost {
  askFrame: AskFrameFn;
  workstation(): Pick<Workstation, "prebakes"> | null;
  activeScene(): { name: string };
  /** The focused score with its unsaved edits, as the engine reads it. */
  getScore(): string;
  getMix(): Mix;
  /** The reason in an answer, with its place in the score. */
  describeFailure(reply: FromFrame): string;
  onLog(line: string, warn?: boolean): void;
  onToast(text: string): void;
}

/** The app waits longer than the frame does, so the reason of the frame arrives. */
const RENDER_MS = 55_000;
const LIMITER_ON = 1;

/** Reads a length with the units of `rustel render --duration`: `8` and `8s` are seconds, `8b` and
 * `8c` are cycles. */
function parseLength(text: string): ExportLength | null {
  const value = Number(text.replace(/[sbc]$/, ""));
  if (!(value > 0)) return null;
  return /[bc]$/.test(text) ? { cycles: value } : { seconds: value };
}

let running = false;

/** Renders the focused score to a file. Without `limiter`, the mixer decides on the limiter. */
async function exportWav(
  host: ExportHost,
  length: ExportLength,
  filename: string,
  limiter?: boolean,
): Promise<void> {
  if (running) throw new Error("another export still renders");
  running = true;
  try {
    const text = host.getScore();
    const setup = host.workstation()?.prebakes;
    const prebakes = setup?.wanted() ?? [];
    const mix = host.getMix();
    if (limiter !== undefined) {
      mix.limitFlags = limiter ? mix.limitFlags | LIMITER_ON : mix.limitFlags & ~LIMITER_ON;
    }
    const reply = await host.askFrame(
      (id) => ({ type: "exportWav", id, text, prebakes, length, mix }),
      undefined,
      RENDER_MS,
    );
    if (reply.type !== "wavReady") throw new Error((setup ?? host).describeFailure(reply));
    const { bytes } = reply;
    downloadBlob(filename, bytes, "audio/wav");
    // A frame of the file is 4 bytes, after a header of 44 with the rate at 24.
    const secs = (bytes.byteLength - 44) / 4 / new DataView(bytes).getUint32(24, true);
    const size = `${secs.toFixed(2)} s, ${Math.round(bytes.byteLength / 1024)} KB`;
    const missing = reply.refused.length > 0 ? ". The log names what it does not hold" : "";
    host.onToast(`Exported ${filename} (${size})${missing}`);
  } finally {
    running = false;
  }
}

/** Runs `:export` with the words after it. Returns the answer of the command line. */
export function exportCommand(host: ExportHost, words: string): string {
  const length = parseLength(words.trim() || "8");
  if (length === null) return "Use :export 8 for seconds, or :export 8b for cycles";
  exportWav(host, length, "rustel-export.wav").catch((error) =>
    reportFailure(host, "Could not export", error),
  );
  return "exporting wav...";
}

/** The form of the export sheet. `close` closes the sheet. */
export function exportForm(host: ExportHost, close: () => void): HTMLElement {
  const form = document.createElement("div");
  form.className = "sheet-form";

  const modeRow = document.createElement("div");
  modeRow.className = "panel-row";
  const durInput = document.createElement("input");
  durInput.type = "number";
  durInput.className = "sheet-input";
  durInput.min = "0";
  durInput.step = "any";
  durInput.value = "8";
  durInput.setAttribute("aria-label", "Length");
  const unitSel = document.createElement("select");
  for (const [val, lbl] of [
    ["s", "seconds"],
    ["c", "cycles"],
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
      unitSel.value = "s";
      durInput.value = String(s);
    });
    presets.append(b);
  }

  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.className = "sheet-input";
  nameInput.value = `${host.activeScene().name}.wav`;

  let includeLimiter = (host.getMix().limitFlags & LIMITER_ON) !== 0;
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
  const syncLimiter = () => {
    limBtn.setAttribute("aria-pressed", String(includeLimiter));
    limBtn.textContent = includeLimiter ? "on" : "off";
  };
  syncLimiter();
  limBtn.addEventListener("click", () => {
    includeLimiter = !includeLimiter;
    syncLimiter();
  });
  limRow.append(limInfo, limBtn);

  const problem = document.createElement("p");
  problem.className = "sheet-msg";
  problem.setAttribute("role", "alert");
  problem.hidden = true;
  const showProblem = (text: string) => {
    problem.textContent = text;
    problem.hidden = text === "";
  };

  const goBtn = document.createElement("button");
  goBtn.type = "button";
  goBtn.className = "tui-act is-accent";
  let busy = false;
  const setBusy = (on: boolean) => {
    busy = on;
    goBtn.textContent = on ? "rendering..." : "[render & download wav]";
  };
  setBusy(false);
  goBtn.addEventListener("click", async () => {
    if (busy) return;
    const length = parseLength(durInput.value + unitSel.value);
    if (length === null) {
      showProblem("The length is a number above 0.");
      durInput.focus();
      return;
    }
    const fname = `${(nameInput.value.trim() || "rustel-export.wav").replace(/\.wav$/i, "")}.wav`;
    showProblem("");
    setBusy(true);
    try {
      await exportWav(host, length, fname, includeLimiter);
      if (form.isConnected) close();
    } catch (error) {
      showProblem(reportFailure(host, "Could not export", error));
    } finally {
      setBusy(false);
    }
  });

  goBtn.dataset.keys = "";
  form.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || !(e.target instanceof HTMLInputElement)) return;
    e.preventDefault();
    goBtn.click();
  });
  form.append(modeRow, presets, nameInput, limRow, problem, goBtn);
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
