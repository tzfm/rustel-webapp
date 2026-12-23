import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { planLocalAudioUploads } from "../../src/app/sample-store.ts";
import {
  baseUrl,
  clearManifestCache,
  collectBankAliasPairs,
  createSampleCatalog,
  expandBankAliases,
  expandBase,
  manifestCacheStats,
  readSource,
  repairVcslRelative,
  resolvePackShorthand,
  sha256Hex,
} from "../../src/engine/sample-catalog.ts";
import { SampleManager } from "../../src/engine/samples.ts";

function installMemoryStorage(): { store: Map<string, string>; restore: () => void } {
  const prev = (globalThis as { localStorage?: Storage }).localStorage;
  const store = new Map<string, string>();
  const mock: Storage = {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (k) => store.get(k) ?? null,
    key: (i) => [...store.keys()][i] ?? null,
    removeItem: (k) => {
      store.delete(k);
    },
    setItem: (k, v) => {
      store.set(k, String(v));
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: mock,
    configurable: true,
    writable: true,
  });
  return {
    store,
    restore: () => {
      if (prev === undefined) delete (globalThis as { localStorage?: Storage }).localStorage;
      else Object.defineProperty(globalThis, "localStorage", { value: prev, configurable: true });
    },
  };
}

describe("Studio sample parity", () => {
  test("shorthands, GitHub repo pages, base URLs, and VCSL repair", () => {
    assert.equal(
      resolvePackShorthand("github:alice"),
      "https://raw.githubusercontent.com/alice/samples/main/strudel.json",
    );
    assert.equal(
      resolvePackShorthand("github:alice/kit/dev/sub"),
      "https://raw.githubusercontent.com/alice/kit/dev/sub/strudel.json",
    );
    assert.equal(
      resolvePackShorthand("github:alice/kit/main/custom.json"),
      "https://raw.githubusercontent.com/alice/kit/main/custom.json",
    );
    assert.equal(
      resolvePackShorthand("bubo:waveforms"),
      "https://raw.githubusercontent.com/Bubobubobubobubo/dough-waveforms/main/strudel.json",
    );
    assert.equal(
      resolvePackShorthand("shabda:bass,kick"),
      "https://shabda.ndre.gr/bass,kick.json?strudel=1",
    );
    assert.equal(
      resolvePackShorthand("shabda/speech/en-US/m:hello:2"),
      "https://shabda.ndre.gr/speech/hello:2.json?gender=m&language=en-US&strudel=1",
    );
    assert.equal(
      resolvePackShorthand("shabda/speech:hi"),
      "https://shabda.ndre.gr/speech/hi.json?gender=f&language=en-GB&strudel=1",
    );
    assert.equal(
      resolvePackShorthand("https://github.com/alice/kit.git"),
      "https://raw.githubusercontent.com/alice/kit/main/strudel.json",
    );
    assert.equal(
      resolvePackShorthand("https://www.github.com/alice/kit/blob/v2/drums.json"),
      "https://raw.githubusercontent.com/alice/kit/v2/drums.json",
    );
    assert.equal(
      resolvePackShorthand("https://github.com/alice/kit/issues/1"),
      "https://github.com/alice/kit/issues/1",
    );
    assert.deepEqual(readSource("local:/my/samples"), { kind: "local", path: "/my/samples" });
    assert.equal(baseUrl("https://cdn.example.com"), "https://cdn.example.com/");
    assert.equal(baseUrl("https://cdn.example.com/a/b.json"), "https://cdn.example.com/a/");
    assert.equal(
      expandBase("github:alice/kit"),
      "https://raw.githubusercontent.com/alice/kit/main/",
    );
    assert.equal(
      repairVcslRelative("https://strudel.b-cdn.net/VCSL/", "Struck%20Membranophones/a.wav"),
      "Membranophones/Struck%20Membranophones/a.wav",
    );
    assert.equal(
      repairVcslRelative("https://strudel.b-cdn.net/piano/", "Struck%20Membranophones/a.wav"),
      "Struck%20Membranophones/a.wav",
    );
  });

  test("bank aliases expand case-insensitively, the last one wins, and existing keys stay", () => {
    const banks = new Map<string, string[]>([
      ["RolandTR808_bd", ["https://example.com/808bd.wav"]],
      ["tr808_sd", ["https://example.com/custom.wav"]],
      ["RolandTR808_sd", ["https://example.com/orig.wav"]],
    ]);
    const pairs: [string, string][] = [];
    collectBankAliasPairs({ rolandtr808: ["tr808", "808"] }, pairs);
    expandBankAliases(banks, pairs);
    assert.deepEqual(banks.get("tr808_bd"), ["https://example.com/808bd.wav"]);
    assert.deepEqual(banks.get("808_bd"), ["https://example.com/808bd.wav"]);
    assert.deepEqual(banks.get("tr808_sd"), ["https://example.com/custom.wav"]);
    for (const machine of ["RolandTR808", "RolandTR909"]) {
      const kit = new Map([
        ["RolandTR808_bd", "RolandTR808"],
        ["RolandTR909_bd", "RolandTR909"],
      ]);
      expandBankAliases(kit, [
        ["RolandTR808", "kit"],
        ["RolandTR909", "kit"],
        [machine, "kit"],
      ]);
      assert.equal(kit.get("kit_bd"), machine);
    }
  });

  test("layer precedence, case-folding, array note keys, and score replacement", async () => {
    const origFetch = globalThis.fetch;
    const mem = installMemoryStorage();
    const gMap = JSON.stringify({
      _base: "https://example.com/g/",
      Kick: { C3: ["c3_a.wav", "c3_b.wav"], D3: "d3.wav" },
      snare: "g_sd.wav",
    });
    const g2Map = JSON.stringify({
      _base: "https://example.com/g2/",
      snare: "g2_sd.wav",
    });
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      if (url === "https://example.com/g/strudel.json") return new Response(gMap, { status: 200 });
      if (url === "https://example.com/g2/strudel.json")
        return new Response(g2Map, { status: 200 });
      return new Response("", { status: 404 });
    }) as typeof fetch;
    try {
      const diffs: [string, number][][] = [];
      const cat = createSampleCatalog((d) => diffs.push(d));
      await cat.setGlobalSources([
        { spec: "https://example.com/g/strudel.json", enabled: true },
        { spec: "https://example.com/g2/strudel.json", enabled: true },
        { spec: "https://example.com/g/strudel.json", enabled: true },
      ]);
      const reports = await cat.sourceReports();
      assert.equal(reports[2].status, "duplicate");
      // Collision auto-aliased to snare_1.
      assert.deepEqual(await cat.resolveSource("snare", 0), [
        false,
        0,
        "https://example.com/g/g_sd.wav",
      ]);
      assert.deepEqual(await cat.resolveSource("snare_1", 0), [
        false,
        0,
        "https://example.com/g2/g2_sd.wav",
      ]);
      // Case-folded lookup resolves mixed-case canonical bank.
      assert.deepEqual(await cat.resolveSource("kick", 1), [
        false,
        1,
        "https://example.com/g/c3_b.wav",
      ]);
      // Score overrides global, then removing score restores global.
      await cat.setScoreSpecs([
        { source: { _base: "https://example.com/s/", snare: "s_sd.wav", temp: "t.wav" } },
      ]);
      assert.deepEqual(await cat.resolveSource("snare", 0), [
        false,
        0,
        "https://example.com/s/s_sd.wav",
      ]);
      diffs.length = 0;
      await cat.setScoreSpecs([]);
      assert.deepEqual(await cat.resolveSource("snare", 0), [
        false,
        0,
        "https://example.com/g/g_sd.wav",
      ]);
      assert.ok(diffs.flat().some(([name, count]) => name === "temp" && count === 0));
    } finally {
      globalThis.fetch = origFetch;
      mem.restore();
    }
  });

  test("pinned default manifests verify SHA-256 and reuse localStorage cache", async () => {
    const origFetch = globalThis.fetch;
    const mem = installMemoryStorage();
    const packText = JSON.stringify({ bd: ["bd.wav"] });
    const packSha = await sha256Hex(new TextEncoder().encode(packText));
    const pin = JSON.stringify({
      sources: [
        {
          name: "kit",
          url: "https://example.com/kit.json",
          base: "https://example.com/kit/",
          category: "drums",
          sha256: packSha,
        },
        {
          name: "bad",
          url: "https://example.com/bad.json",
          base: "https://example.com/bad/",
          category: "drums",
          sha256: "0".repeat(64),
        },
      ],
      inline: { base: "https://example.com/dirt/", category: "dirt", banks: { casio: ["hi.wav"] } },
    });
    let kitFetches = 0;
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("sample-banks.json")) return new Response(pin, { status: 200 });
      if (url === "https://example.com/kit.json") {
        kitFetches += 1;
        return new Response(packText, { status: 200 });
      }
      if (url === "https://example.com/bad.json")
        return new Response('{"x":"x.wav"}', { status: 200 });
      return new Response("", { status: 404 });
    }) as typeof fetch;
    try {
      const cat1 = createSampleCatalog();
      await cat1.ensureDefaults();
      assert.equal(kitFetches, 1);
      assert.deepEqual(await cat1.resolveSource("bd", 0), [
        false,
        0,
        "https://example.com/kit/bd.wav",
      ]);
      assert.deepEqual(await cat1.resolveSource("casio", 0), [
        false,
        0,
        "https://example.com/dirt/hi.wav",
      ]);
      assert.equal(await cat1.resolveSource("x", 0), null);
      assert.equal(manifestCacheStats().manifests, 1);

      // Second catalog reuses cached verified kit.json without refetching.
      const cat2 = createSampleCatalog();
      await cat2.ensureDefaults();
      assert.equal(kitFetches, 1);

      // Tampering with cached manifest invalidates and forces refetch.
      mem.store.set("rustel.manifest.v1:https://example.com/kit.json", '{"bd":["tampered.wav"]}');
      const cat3 = createSampleCatalog();
      await cat3.ensureDefaults();
      assert.equal(kitFetches, 2);

      clearManifestCache();
      assert.equal(manifestCacheStats().manifests, 0);
    } finally {
      globalThis.fetch = origFetch;
      mem.restore();
    }
  });

  test("stretch exceeding resident budget with parent fails cleanly without evicting parent", async (t) => {
    // A device with 1 GiB of memory holds 64 MiB of sounds.
    Object.defineProperty(navigator, "deviceMemory", { value: 1, configurable: true });
    t.after(() => Reflect.deleteProperty(navigator, "deviceMemory"));
    const evicted: number[] = [];
    const stretchStates: string[] = [];
    const statusEvents: { stretch?: boolean; state: string }[] = [];
    const mgr = new SampleManager({
      decode: async () =>
        ({
          length: 10_000_000, // 40 MB mono f32
          numberOfChannels: 1,
          sampleRate: 48_000,
          duration: 10_000_000 / 48_000,
          getChannelData: () => new Float32Array(10_000_000),
        }) as unknown as AudioBuffer,
      installToWorklet: () => true,
      evictFromWorklet: (id) => evicted.push(id),
      clearWorkletSamples() {},
      notifyWorkersVariantsBatch() {},
      notifyWorkersReady() {},
      notifyWorkersFontReady() {},
      notifyWorkersState() {},
      notifyWorkersStretchState: (_s, _v, _r, _b, _e, state) => stretchStates.push(state),
      stretchInWorker: async () => ({ pcm: new Float32Array(10_000_000), ch: 1, sr: 48_000 }),
      onStatus: (_s, _v, state, _d, stretch) => statusEvents.push({ state, stretch }),
    });
    await mgr.installLocalFile("big", 0, new Uint8Array([1, 2, 3, 4]).buffer);
    mgr.requestBatch([["big", 0, 1.2, 0, 1]]);
    for (let i = 0; i < 40 && stretchStates.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.deepEqual(evicted, []);
    assert.deepEqual(stretchStates, ["failed"]);
    assert.ok(statusEvents.some((e) => e.state === "failed" && e.stretch === true));
  });

  test("a sound with no source is told, and so is a source which brings none", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const origFetch = globalThis.fetch;
    const mem = installMemoryStorage();
    let sendPack = (): void => undefined;
    const pack = new Promise<void>((resolve) => {
      sendPack = resolve;
    });
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("sample-banks.json")) return Response.json({ sources: [] });
      if (url !== "https://example.com/slow.json") return new Response("", { status: 404 });
      await pack;
      return Response.json({ fresh: "a.wav" });
    }) as typeof fetch;
    try {
      const faults: string[] = [];
      const failed: string[] = [];
      const catalog = createSampleCatalog(undefined, undefined, (fault) => faults.push(fault));
      const mgr = new SampleManager(
        {
          decode: async () => Promise.reject(new Error("no audio here")),
          installToWorklet: () => true,
          evictFromWorklet() {},
          clearWorkletSamples() {},
          notifyWorkersVariantsBatch() {},
          notifyWorkersReady() {},
          notifyWorkersFontReady() {},
          notifyWorkersState() {},
          onStatus: (sound, _v, state, detail) => {
            if (state === "failed") failed.push(`${sound}: ${detail}`);
          },
        },
        catalog,
      );
      const specs = [
        { source: "http://localhost:5432" },
        { source: { kick: "http://localhost:5432/k.wav", snare: "https://example.com/s.wav" } },
        { source: "https://example.com/gone.json" },
        { source: "https://example.com/slow.json" },
      ];
      const loading = catalog.setScoreSpecs(specs);
      mgr.requestBatch([
        ["fresh", 0],
        ["nowhere", 0],
      ]);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(failed, [], "a sound of a pack on its way is not unknown");
      sendPack();
      await loading;
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(failed.sort(), ["fresh: HTTP 404", "nowhere: unknown sound"]);
      assert.deepEqual(faults, [
        "http://localhost:5432: only public https addresses are allowed",
        "http://localhost:5432/k.wav: only public https addresses are allowed",
        "https://example.com/gone.json: HTTP 404",
      ]);
      await catalog.setScoreSpecs(specs);
      assert.equal(faults.length, 3, "the next evaluation does not repeat a source");
    } finally {
      globalThis.fetch = origFetch;
      mem.restore();
    }
  });

  test("a list that did not load gets another try", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const list = "https://example.com/kit/strudel.json";
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => {
      calls += 1;
      return calls < 3 ? new Response("", { status: 503 }) : Response.json({ pad: "pad.wav" });
    });
    const after = async (ms: number, catalog: ReturnType<typeof createSampleCatalog>) => {
      t.mock.timers.tick(ms);
      for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
      return catalog.lookup("pad", 0)?.[2];
    };
    const score = createSampleCatalog();
    const settings = createSampleCatalog();
    for (const [catalog, load] of [
      [score, () => score.setScoreSpecs([{ source: list }])],
      [settings, () => settings.setGlobalSources([{ spec: list, enabled: true }])],
    ] as const) {
      calls = 0;
      await load();
      assert.equal(await after(5000, catalog), undefined);
      assert.equal(await after(5000, catalog), undefined, "the second rest is longer");
      assert.equal(await after(5000, catalog), "https://example.com/kit/pad.wav");
      assert.equal(calls, 3);
    }

    calls = 0;
    await score.setScoreSpecs([{ source: list }]);
    await score.setScoreSpecs([]);
    await after(5000, score);
    assert.equal(calls, 1, "a score without the list does not ask for it");
  });

  test("planLocalAudioUploads groups folders and subfolders, skips hidden files, and sorts numerically", () => {
    const mk = (name: string, rel?: string, type = "audio/wav") => {
      const f = new File([new Uint8Array([1])], name, { type });
      if (rel !== undefined) Object.defineProperty(f, "webkitRelativePath", { value: rel });
      return f;
    };
    const { plan } = planLocalAudioUploads([
      mk("kick_10.wav", "Kit/kicks/kick_10.wav"),
      mk("kick_2.wav", "Kit/kicks/kick_2.wav"),
      mk(".DS_Store", "Kit/kicks/.DS_Store", ""),
      mk("hidden.wav", "Kit/.secret/hidden.wav"),
      mk("rim.wav", "Kit/rim.wav"),
      mk("notes.txt", "Kit/notes.txt", "text/plain"),
      mk("My Snare!.flac", undefined, ""),
    ]);
    assert.deepEqual(
      plan.map((p) => [p.sound, p.variant, p.file.name]),
      [
        ["kicks", 0, "kick_2.wav"],
        ["kicks", 1, "kick_10.wav"],
        ["kit", 0, "rim.wav"],
        ["mysnare", 0, "My Snare!.flac"],
      ],
    );
  });
});
