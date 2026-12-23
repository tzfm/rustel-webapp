import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { Prebakes } from "../../src/app/prebakes.ts";
import type { FromFrame, ToFrame } from "../../src/protocol.ts";

const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  },
});
beforeEach(() => store.clear());

/** The prebakes on an engine that refuses the texts with "bad" in them, and a local one with
 * "old" in it when the global one is new. */
function open() {
  const runs: string[] = [];
  const said: string[] = [];
  let played = 0;
  const answer = (message: ToFrame): FromFrame => {
    assert.ok(message.type === "prebake");
    const { id, prebakes } = message;
    runs.push(prebakes.join(" | "));
    const prebake = prebakes.findIndex(
      (text, at) => text.includes("bad") || (at === 1 && text.includes("old") && runs.length > 1),
    );
    if (prebake < 0) return { type: "done", id, generation: 1 } as FromFrame;
    return { type: "failed", id, error: "no", position: { line: 1, column: 2 }, prebake };
  };
  const setup = new Prebakes({
    askFrame: async (build) => answer(build(runs.length)),
    describeFailure: (reply) => (reply.type === "failed" ? `1:2 · ${reply.error}` : ""),
    onLog: () => {},
    onToast: (text) => said.push(text),
    playAgain: async () => {
      played += 1;
    },
  });
  /** Types a text in the tab of a prebake. */
  const type = (scope: 0 | 1, text: string) => {
    setup.open(scope).text = text;
  };
  return { setup, type, runs, said, played: () => played };
}

test("an update runs what changed, and the score of now plays on with it", async () => {
  const { setup, type, runs, said, played } = open();
  type(0, "one");
  type(1, "two");
  assert.equal(setup.stateOf(1), "1 line ●");
  await setup.update(1);
  assert.deepEqual([runs, played()], [["one | two"], 1]);
  assert.deepEqual([setup.stateOf(0), setup.stateOf(1)], ["applied · 1 line", "applied · 1 line"]);

  await setup.update(1);
  assert.deepEqual([runs.length, played()], [1, 1]);
  assert.equal(said.at(-1), "prebake (local) is unchanged - already applied");
  assert.equal(setup.before(), undefined);
});

test("a prebake runs before the next score, and a refused one stops only that score", async () => {
  const { setup, type, runs } = open();
  type(0, "one");
  await setup.before();
  type(0, "bad");
  await assert.rejects(async () => setup.before(), /^Error: prebake \(global\): 1:2 · no$/);
  assert.equal(setup.before(), undefined);
  assert.deepEqual(runs, ["one | ", "bad | "]);
  // An export runs the last good text too, and the tab keeps the edits.
  assert.deepEqual(setup.wanted(), ["one", ""]);
  assert.equal(setup.stateOf(0), "refused · 1 line ●");
  // The player can ask for it again. The mark goes to its own tab.
  await assert.rejects(setup.update(0), { message: "no", position: { line: 1, column: 2 } });
  assert.equal(runs.length, 3);
});

test("a local prebake that does not go with a new global one gives way", async () => {
  const { setup, type, runs } = open();
  type(1, "old");
  await setup.before();
  type(0, "new");
  await assert.rejects(setup.update(0), /prebake \(local\): 1:2 · no/);
  assert.deepEqual(runs, [" | old", "new | old", "new | "]);
  assert.deepEqual(setup.wanted(), ["new", ""]);
  assert.equal(setup.before(), undefined);
});

test("two scores wait for the same run", async () => {
  const { setup, type, runs } = open();
  type(0, "one");
  await Promise.all([setup.before(), setup.before(), setup.update(0)]);
  assert.deepEqual(runs, ["one | "]);
});

test("the browser keeps each edit, and no blank text", () => {
  const { setup, type } = open();
  const { text } = setup.open(0);
  assert.match(text, /^\/\/ Setup that runs before the scores of every set\./);
  assert.deepEqual([setup.textOf(0), setup.stateOf(0)], ["", "empty"]);
  type(0, "one\ntwo\n");
  type(1, " \n");
  setup.store();
  assert.deepEqual([...store.values()], ["one\ntwo\n"]);

  const later = open().setup;
  assert.deepEqual([later.stateOf(0), later.stateOf(1)], ["2 lines", "empty"]);
  assert.equal(later.open(0).savedText, "one\ntwo\n");
});

test("another set brings its own local prebake", async () => {
  const { setup, type, runs } = open();
  type(0, "one");
  type(1, "two");
  await setup.before();
  type(0, "half");
  setup.takeSet("three\r\n");
  assert.deepEqual(setup.scenes(), []);
  assert.deepEqual([setup.textOf(0), setup.textOf(1)], ["half", "three\n"]);
  setup.takeSet({ not: "a text" });
  await setup.before();
  assert.deepEqual(runs, ["one | two", "half | "]);
});

test("a copy takes the prebakes with their edits, and says what the score uses", async () => {
  const copy = { source: "", count: 0, badScore: false, badPrebake: false, dynamic: false };
  let sent: string[] = [];
  const setup = new Prebakes({
    askFrame: async (build) => {
      const message = build(1);
      assert.ok(message.type === "copyScore");
      sent = [message.text, ...message.prebakes];
      return { type: "scoreCopy", id: 1, ...copy };
    },
    describeFailure: () => "",
    onLog: () => {},
    playAgain: async () => {},
  });
  const note = async (part: Partial<typeof copy>) => {
    Object.assign(copy, { count: 0, badScore: false, badPrebake: false, dynamic: false }, part);
    return (await setup.copyOf("score")).note;
  };
  assert.equal(await note({}), "copied score - no prebake helpers used");
  assert.deepEqual(sent, ["score", "", ""]);
  setup.open(1).text = "edited";
  assert.equal(await note({ count: 1 }), "copied score with 1 prebake definition");
  assert.deepEqual(sent, ["score", "", "edited"]);
  assert.match(await note({ count: 2, badPrebake: true }), /2 prebake definitions \(another/);
  assert.match(await note({ count: 2, dynamic: true }), /definitions \(prebake also has dynamic/);
  assert.match(await note({ dynamic: true }), /no static prebake helpers/);
  assert.match(await note({ badPrebake: true }), /as-is - a prebake has a syntax error/);
  assert.match(await note({ badScore: true }), /as-is - score has a syntax error/);
});
