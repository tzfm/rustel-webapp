// The two prebakes: setup code that the engine runs before the scores. The global one is for every
// set, and the local one belongs to its set. A prebake opens in a tab and runs with the update key,
// but it is no score: it keeps its name, and it does not play.

import type { FromFrame, Refusal, ScoreCopy } from "../protocol.ts";
import type { AskFrameFn } from "./ingest.ts";
import type { SceneItem } from "./share.ts";

/** The global prebake, or the local one. The engine runs them in this order. */
export type Scope = 0 | 1;
type Texts = [global: string, local: string];
type Failed = Extract<FromFrame, { type: "failed" }>;

const SCOPES = [0, 1] as const;
const NAMES = ["prebake (global)", "prebake (local)"] as const;
const KEYS = ["rustel.prebake.v1", "rustel.set-prebake.v1"] as const;
/** The scene ids of the tabs. The ids of a replay stay above them. */
const IDS = [-1e9, -1e9 + 1] as const;

const starter = (scope: Scope): string => `// Setup that runs before the scores of ${
  scope === 0 ? "every" : "this"
} set.
//
// Put a helper on globalThis, or register a method:
//   globalThis.riff = () => note("c e g")
//   register('swell', (amount, pat) => pat.gain(amount))
//
// A const stays in here, so a score does not see it.
// samples(...) and preload(...) belong here. setcps, midin and initHydra
// do not, because the setup runs before a score plays.
//
// Play (Ctrl+Enter) applies it. The Options menu opens it again.
`;

export interface PrebakeHost {
  askFrame: AskFrameFn;
  /** The reason in an answer, with its place in the text. */
  describeFailure(reply: FromFrame): string;
  onLog(line: string): void;
  onToast?(text: string): void;
  /** Plays the score of now again, with the setup of now. */
  playAgain(): Promise<void>;
}

/** Why an action is not for the tab of a prebake, or "". */
export function refusalOf(name: string, action: string): string {
  const notScore = `${name} is setup, not a score`;
  const refusals: Record<string, string> = {
    "scene:rename": `${name} keeps its name`,
    "scene:duplicate": `${notScore} - Alt+N makes an empty scene`,
    "scene:rewind": `${name} is setup, not a scene that plays`,
    "scene:delete": "only a score can be deleted",
    "transport:export-wav": `${notScore} - select a scene to export`,
    "file:share": `${notScore} - select a scene to share`,
    "file:share-md": `${notScore} - select a scene to share`,
    "edit:copy-prebakes": `${notScore} - select a scene to copy`,
    tempo: `${name} is setup - the tempo belongs in a score`,
    lang: `${name} is always Strudel`,
  };
  return refusals[action.startsWith("lang:") ? "lang" : action] ?? "";
}

/** What a copy of a score has from its prebakes, in the words of the terminal. */
export function noteOf({ count, badScore, badPrebake, dynamic }: ScoreCopy): string {
  if (badScore) return "copied score as-is - score has a syntax error";
  if (count === 0) {
    if (badPrebake) return "copied score as-is - a prebake has a syntax error";
    return dynamic
      ? "copied score - no static prebake helpers used (prebake has dynamic definitions)"
      : "copied score - no prebake helpers used";
  }
  let more = "";
  if (badPrebake) more = " (another prebake has a syntax error)";
  else if (dynamic) more = " (prebake also has dynamic definitions)";
  return `copied score with ${count} prebake definition${count === 1 ? "" : "s"}${more}`;
}

const read = (key: string): string => {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
};

export class Prebakes {
  private readonly host: PrebakeHost;
  /** The scenes of the open tabs. */
  private readonly tabs: [SceneItem?, SceneItem?] = [];
  /** The texts without the edits in the tabs. */
  private readonly kept: Texts = [read(KEYS[0]), read(KEYS[1])];
  /** What the browser has. It has the edits too, so a reload loses nothing. */
  private readonly stored: Texts = [...this.kept];
  /** What the engine runs before each score. */
  private applied: Texts = ["", ""];
  /** The last text that the engine refused. It does not run again before a score. */
  private refused: Texts = ["", ""];
  /** Ends with the run in the engine. */
  private running: Promise<unknown> | undefined;

  constructor(host: PrebakeHost) {
    this.host = host;
  }

  /** The scenes with a tab. */
  scenes(): SceneItem[] {
    return this.tabs.filter((tab) => tab !== undefined);
  }

  /** The prebake with a scene, or undefined for another scene. */
  scopeOf(sceneId: number): Scope | undefined {
    return SCOPES.find((scope) => IDS[scope] === sceneId);
  }

  /** Gives a prebake its scene. An empty one opens with a few words about it. */
  open(scope: Scope): SceneItem {
    const text = this.kept[scope] || starter(scope);
    this.tabs[scope] ??= {
      id: IDS[scope],
      name: NAMES[scope],
      text,
      savedText: text,
      setup: true,
    };
    return this.tabs[scope];
  }

  /** Forgets the scene and keeps its text. */
  close(scope: Scope): void {
    this.keep(scope);
    this.tabs[scope] = undefined;
  }

  /** The text with the edits in its tab. A blank one is "", and so are the words of an empty one. */
  textOf(scope: Scope): string {
    const tab = this.tabs[scope];
    const text = tab && tab.text !== tab.savedText ? tab.text : this.kept[scope];
    return text.trim() === "" ? "" : text;
  }

  /** The setup that the engine runs before each score. */
  source(): string {
    return this.applied.join("\n");
  }

  /** What the engine is to run before a score. A text that it refused does not run again. */
  wanted(): Texts {
    const pick = (scope: Scope): string => {
      const text = this.textOf(scope);
      return text !== "" && text === this.refused[scope] ? this.applied[scope] : text;
    };
    return [pick(0), pick(1)];
  }

  /** Keeps the text in a tab without a run. */
  keep(scope: Scope): void {
    const tab = this.tabs[scope];
    this.kept[scope] = this.textOf(scope);
    if (tab) tab.savedText = tab.text;
    if (!this.store()) this.host.onToast?.(`${NAMES[scope]} is not kept - the browser has no room`);
  }

  /** Keeps the text in a tab and says so. */
  save(scope: Scope): void {
    this.keep(scope);
    const ran = this.textOf(scope) === this.applied[scope];
    this.host.onToast?.(`${NAMES[scope]} saved${ran ? "" : " - not run"}`);
  }

  /** Writes the texts of now to the browser. False when it has no room for them. */
  store(): boolean {
    for (const scope of SCOPES) {
      const text = this.textOf(scope);
      if (text === this.stored[scope]) continue;
      try {
        if (text) localStorage.setItem(KEYS[scope], text);
        else localStorage.removeItem(KEYS[scope]);
      } catch {
        return false;
      }
      this.stored[scope] = text;
    }
    return true;
  }

  /** Takes the local prebake of another set. The tabs close, as the ones of its scores do. */
  takeSet(local: unknown): void {
    this.keep(0);
    this.tabs.length = 0;
    this.kept[1] = typeof local === "string" ? local.replace(/\r\n?/g, "\n") : "";
    this.refused[1] = "";
    this.store();
  }

  /** What the Settings say about a prebake. */
  stateOf(scope: Scope): string {
    const text = this.textOf(scope);
    const tab = this.tabs[scope];
    const lines = text.replace(/\n$/, "").split("\n").length;
    let state = text ? `${lines} line${lines === 1 ? "" : "s"}` : "empty";
    if (text && text === this.applied[scope]) state = `applied · ${state}`;
    else if (text && text === this.refused[scope]) state = `refused · ${state}`;
    return tab && tab.text !== tab.savedText ? `${state} ●` : state;
  }

  /** Runs the prebake in a tab, and the other one when it changed too. A score that plays then
   * plays on with the new setup. A setup alone starts no sound. */
  async update(scope: Scope): Promise<void> {
    const { host } = this;
    const name = NAMES[scope];
    while (this.running) await this.running;
    const tab = this.open(scope);
    if (tab.text.trim() === "") {
      this.keep(scope);
      host.onToast?.(`${name} is empty - nothing to run`);
      return;
    }
    // The words of an empty prebake run too. They are only comments.
    if (this.textOf(scope) === "") this.kept[scope] = tab.text;
    // The player asks for it, so a refused text runs once more.
    this.refused = ["", ""];
    const texts = this.wanted();
    if (this.holds(texts)) {
      this.keep(scope);
      host.onToast?.(`${name} is unchanged - already applied`);
      return;
    }
    const failure = await this.start(texts);
    if (failure?.prebake === scope) {
      // Its place is in this tab.
      const { error, position } = failure;
      throw Object.assign(new Error(error), { position }) as Refusal;
    }
    if (failure) throw new Error(this.describeFailure(failure));
    host.onToast?.(`${name} applied`);
    await host.playAgain();
  }

  /** Whether a prebake has to run before a score. */
  get changed(): boolean {
    return this.running !== undefined || !this.holds(this.wanted());
  }

  /** Runs the prebakes that changed before a score. Undefined when there are none. */
  before(): Promise<void> | undefined {
    if (this.running) return this.running.then(() => this.before());
    if (!this.changed) return undefined;
    return this.start(this.wanted()).then((failure) => {
      if (failure) throw new Error(this.describeFailure(failure));
    });
  }

  /** A score with the definitions that it uses from the prebakes, and a note about them. */
  async copyOf(text: string): Promise<{ source: string; note: string }> {
    const prebakes: Texts = [this.textOf(0), this.textOf(1)];
    const reply = await this.host.askFrame((id) => ({ type: "copyScore", id, text, prebakes }));
    if (reply.type === "scoreCopy") return { source: reply.source, note: noteOf(reply) };
    throw new Error(this.host.describeFailure(reply));
  }

  private holds([global, local]: Texts): boolean {
    return global === this.applied[0] && local === this.applied[1];
  }

  /** The reason in an answer, with the prebake that it is about. */
  describeFailure(reply: FromFrame): string {
    const reason = this.host.describeFailure(reply);
    const scope = reply.type === "failed" ? reply.prebake : undefined;
    return scope === undefined ? reason : `${NAMES[scope]}: ${reason}`;
  }

  private async start(texts: Texts): Promise<Failed | undefined> {
    const task = this.run(texts);
    this.running = task.catch(() => {});
    try {
      return await task;
    } finally {
      this.running = undefined;
    }
  }

  /** Gives the engine these texts in place of the last ones. When the local one does not go with a
   * new global one, the last local one stays, or none. Returns the first refusal. */
  private async run(texts: Texts): Promise<Failed | undefined> {
    const { host, applied, refused } = this;
    let failure: Failed | undefined;
    for (const local of new Set([texts[1], applied[1], ""])) {
      const next: Texts = [texts[0], local];
      const reply = await host.askFrame((id) => ({ type: "prebake", id, prebakes: next }));
      if (reply.type === "done") {
        this.applied = next;
        break;
      }
      // Without a prebake to blame, the engine did not run them.
      if (reply.type !== "failed" || reply.prebake === undefined) {
        throw new Error(host.describeFailure(reply));
      }
      if (!failure) refused[reply.prebake as Scope] = next[reply.prebake as Scope];
      failure ??= reply;
      if (reply.prebake === 0 || next[0] === applied[0]) break;
    }
    for (const scope of SCOPES) {
      if (this.applied[scope] === applied[scope]) continue;
      if (this.applied[scope]) host.onLog(`${NAMES[scope]} applied`);
      if (this.applied[scope] === this.textOf(scope)) this.keep(scope);
    }
    return failure;
  }
}
