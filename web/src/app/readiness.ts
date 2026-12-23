// The readiness chip of the header. It tells of the problems of the score, and
// whether its sounds are ready, on their way, or failed.

import type { SampleStatusEvent } from "../protocol.ts";

export interface ReadinessHost {
  /** The errors of the score. */
  getProblems(): number;
  /** The text of the score in the editor. */
  getText(): string;
  /** Counts the evaluations and the stops. */
  evaluations(): number;
  /** A click on the chip. */
  onOpen(): void;
  /** Whether a score waits for its sounds. */
  waits(): boolean;
}

interface Failure {
  sound: string;
  /** The evaluation before it. */
  after: number;
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

/** Whether the text names a sound. A sound of a bank has the name of the bank in front of its own. */
function names(text: string, sound: string): boolean {
  const has = (word: string) => {
    const escaped = word.replace(/\W/g, "\\$&");
    return new RegExp(`(?<!\\w)${escaped}(?!\\w)`, "i").test(text);
  };
  const cut = sound.indexOf("_");
  return has(sound) || (cut > 0 && has(sound.slice(0, cut)) && has(sound.slice(cut + 1)));
}

export class Readiness {
  private readonly host: ReadinessHost;
  private readonly chip = document.getElementById("problem-badge");
  /** The sounds asked for since the last evaluation, and whether each has come or failed. */
  private readonly loads = new Map<string, boolean>();
  private readonly failed = new Map<string, Failure>();
  private evaluation = 0;

  constructor(host: ReadinessHost) {
    this.host = host;
    this.chip?.addEventListener("click", () => host.onOpen());
    this.refresh();
  }

  onSampleStatus({ sound, variant, state }: SampleStatusEvent): void {
    const key = `${sound}:${variant}`;
    if (state === "loading") this.loads.set(key, false);
    else if (this.loads.has(key)) this.loads.set(key, true);
    if (state === "failed") this.failed.set(key, { sound, after: this.host.evaluations() });
    else this.failed.delete(key);
    this.refresh();
  }

  refresh(): void {
    const { chip, host, loads } = this;
    if (chip === null) return;
    const evaluation = host.evaluations();
    if (evaluation !== this.evaluation || ![...loads.values()].includes(false)) {
      for (const [key, done] of loads) if (done) loads.delete(key);
    }
    this.evaluation = evaluation;
    const problems = host.getProblems();
    const text = host.getText();
    const failed = [...this.failed.values()]
      .filter(({ sound, after }) => after === evaluation || names(text, sound))
      .map(({ sound }) => sound);
    const came = [...loads.values()].filter(Boolean).length;
    const [kind, sign, words, title] =
      problems > 0
        ? ["is-err", "✗", plural(problems, "problem"), "Jump to the first error"]
        : failed.length > 0
          ? [
              "is-warn",
              "⚠",
              `${plural(failed.length, "sound")} failed`,
              `Failed: ${failed.join(", ")}`,
            ]
          : loads.size > 0 || host.waits()
            ? [
                "is-warn",
                "◐",
                `loading${loads.size > 0 ? ` ${came}/${loads.size}` : ""}`,
                "The sounds load",
              ]
            : ["is-ok", "✓", "ready", "The sounds are ready"];
    chip.className = `go-chip ${kind}`;
    chip.title = `${title} · Open the log`;
    const label = document.createElement("span");
    label.textContent = ` ${words}`;
    chip.replaceChildren(sign, label);
  }
}
