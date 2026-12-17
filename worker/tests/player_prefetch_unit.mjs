import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const prefetchUrl = new URL("../../static/js/player/prefetch.js", import.meta.url);
const prefetchSource = await readFile(prefetchUrl, "utf8");
const playerDir = new URL("../../static/js/player/", import.meta.url);
const sourceFiles = await Promise.all([
  "audio-source.js", "audio-cache.js", "prefetch.js",
].map((name) => readFile(new URL(name, playerDir), "utf8").then((text) => ({ name, text }))));

const OPUS_MIME = 'audio/ogg; codecs="opus"';
const AAC_MIME = "audio/aac";

const enabledSettings = {
  "audio.data_saver.enabled": "true",
  "audio.data_saver.extensions": "wav,flac",
};
const disabledSettings = {
  "audio.data_saver.enabled": "false",
  "audio.data_saver.extensions": "wav,flac",
};
const readyPlayability = (size = 5000) => ({
  original: { available: true, size_bytes: size },
  opus: { available: true, size_bytes: 640 },
  aac: { available: true, size_bytes: 800 },
  preferred_format: "opus",
});

function track(id, hash) {
  return { id, file_hash: hash, file_name: `Song ${id}.flac`, title: `Song ${id}` };
}

function entriesOf(count, startId = 1) {
  return Array.from({ length: count }, (_, index) => {
    const id = startId + index;
    return { track: track(id, `hash${id}.flac`), album: { id: 1, title: "Album" } };
  });
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function flush(times = 12) {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function createIndexedDb() {
  const records = new Map();
  const run = (action) => {
    const request = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        action(request);
        if (request.onsuccess) request.onsuccess();
      } catch (error) {
        request.error = error;
        if (request.onerror) request.onerror();
      }
    });
    return request;
  };
  const db = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => ({}),
    close: () => {},
    transaction() {
      const transaction = { oncomplete: null, onerror: null, onabort: null, _activeCursors: 0 };
      const scheduleComplete = () => {
        if (transaction._activeCursors > 0) return;
        queueMicrotask(() => queueMicrotask(() => {
          if (transaction._activeCursors === 0 && transaction.oncomplete) transaction.oncomplete();
        }));
      };
      transaction.objectStore = () => ({
        get: (key) => run((request) => { request.result = records.get(key); }),
        put: (record) => run((request) => {
          records.set(record.fileHash, record);
          request.result = record.fileHash;
        }),
        delete: (key) => run(() => { records.delete(key); }),
        openCursor: () => {
          const request = { result: null, error: null, onsuccess: null, onerror: null };
          const entries = [...records.entries()].map(([key, value]) => ({ key, value }));
          let index = 0;
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            transaction._activeCursors -= 1;
            scheduleComplete();
          };
          transaction._activeCursors += 1;
          const step = () => {
            queueMicrotask(() => {
              if (index >= entries.length) {
                request.result = null;
                if (request.onsuccess) request.onsuccess();
                finish();
                return;
              }
              const entry = entries[index++];
              let advanced = false;
              const cursor = {
                key: entry.key,
                value: entry.value,
                continue() {
                  if (advanced) return;
                  advanced = true;
                  step();
                },
              };
              request.result = cursor;
              if (request.onsuccess) request.onsuccess();
              if (!advanced) finish();
            });
          };
          step();
          return request;
        },
      });
      scheduleComplete();
      return transaction;
    },
  };
  return {
    open() {
      const request = {
        result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null,
      };
      queueMicrotask(() => {
        request.result = db;
        if (request.onupgradeneeded) request.onupgradeneeded();
        if (request.onsuccess) request.onsuccess();
      });
      return request;
    },
    records,
  };
}

function successfulAudioBody(url) {
  const parsed = new URL(url, "https://library.test");
  if (parsed.pathname.startsWith("/api/audio/stream/")) {
    const format = parsed.searchParams.get("format") || "opus";
    const fileName = decodeURIComponent(parsed.pathname.split("/").pop() || "audio");
    const stem = fileName.includes(".") ? fileName.slice(0, fileName.lastIndexOf(".")) : fileName;
    return {
      ok: true,
      status: 200,
      url: `https://library.test/audio/encoded/${format}/${stem}.${format}`,
      blob: async () => ({ size: 640, type: format === "aac" ? AAC_MIME : "audio/ogg" }),
    };
  }
  return {
    ok: true,
    status: 200,
    url: `https://library.test${parsed.pathname}`,
    blob: async () => ({ size: 5000, type: "audio/flac" }),
  };
}

// The real audio-source.js / audio-cache.js run in the same context as prefetch.js,
// so the manager is exercised against the production candidate and cache code.
function createPage({
  canPlayType = { [OPUS_MIME]: "probably", [AAC_MIME]: "maybe" },
  settings = enabledSettings,
  playability = readyPlayability(),
  cachedFormats = {},
  playabilityGate = null,
  withPlayabilityCache = true,
  audioBody = null,
  hidden = false,
} = {}) {
  const fetchedUrls = [];
  const objectUrls = [];
  const revokedSet = new Set();
  const revokedUrls = { includes: (url) => revokedSet.has(url), push: (url) => revokedSet.add(url) };
  const manifest = new Map();
  let objectUrlCounter = 0;

  class TestURL extends URL {
    static createObjectURL(blob) {
      objectUrlCounter += 1;
      const url = `blob:library.test/${objectUrlCounter}`;
      objectUrls.push({ url, blob });
      return url;
    }
    static revokeObjectURL(url) {
      revokedSet.add(url);
    }
  }

  const fetchStub = async (url) => {
    fetchedUrls.push(url);
    if (url === "/api/settings") {
      return { ok: true, status: 200, json: async () => settings };
    }
    if (url.startsWith("/api/audio/playability/")) {
      if (playabilityGate) await playabilityGate.promise;
      if (!playability) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => playability };
    }
    if (url.startsWith("/audio/") || url.startsWith("/api/audio/stream/")) {
      if (audioBody) return audioBody(url);
    }
    throw new Error(`Unexpected request: ${url}`);
  };

  const documentStub = {
    hidden,
    createElement: () => ({ canPlayType: (mime) => canPlayType[mime] || "" }),
  };
  const indexedDb = createIndexedDb();
  const sandbox = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    setImmediate,
    queueMicrotask,
    URL: TestURL,
    URLSearchParams,
    document: documentStub,
    fetch: fetchStub,
    indexedDB: indexedDb,
    localStorage: {
      getItem: (key) => (manifest.has(key) ? manifest.get(key) : null),
      setItem: (key, value) => manifest.set(key, String(value)),
      removeItem: (key) => manifest.delete(key),
    },
    window: { location: { href: "https://library.test/music/" } },
  });
  for (const file of sourceFiles) vm.runInContext(file.text, sandbox);
  const call = (expression) => vm.runInContext(expression, sandbox);
  // The vm context has its own class identity; call bring-up helpers through it.
  const writeCachedRecord = async (fileHash, format, size = 640) => {
    await call(`writeAudioCacheRecord(${JSON.stringify({
      fileHash,
      blob: { size, type: "audio/ogg" },
      format,
      mime: "audio/ogg",
      size,
      cachedAt: "2026-01-01T00:00:00.000Z",
      trackId: null,
      cdId: null,
      title: "",
    })})`);
  };
  const createManager = (options = {}) => call(`new AudioPrefetchManager(${JSON.stringify(options)})`);

  return {
    sandbox,
    call,
    fetchedUrls,
    objectUrls,
    revokedUrls,
    revokedSet,
    indexedDb,
    writeCachedRecord,
    createManager,
    playabilityCalls: () => fetchedUrls.filter((url) => url.startsWith("/api/audio/playability/")),
    loadPolicy: () => call("loadAudioDataSaverPolicy()"),
    documentStub,
    audioBodyRequests: () => fetchedUrls.filter((url) =>
      url.startsWith("/audio/") || url.startsWith("/api/audio/stream/")),
  };
}

test("prefetch.js and audio-source.js stay classic scripts", () => {
  for (const { name, text } of sourceFiles) {
    assert.doesNotMatch(text, /^\s*(import|export)\b/m, `${name} must not use module syntax`);
    assert.doesNotMatch(text, /\bexport\s+(default|const|function|class|\{)/, `${name} must not use inline export`);
  }
});

test("prefetch.js exposes AudioPrefetchManager on globalThis and module.exports", () => {
  assert.match(prefetchSource, /root\.AudioPrefetchManager\s*=|globalThis\.AudioPrefetchManager\s*=/);
  assert.match(prefetchSource, /module\.exports\s*=\s*\{\s*AudioPrefetchManager/);
  const sandbox = vm.createContext({});
  vm.runInContext(prefetchSource, sandbox);
  assert.equal(typeof sandbox.AudioPrefetchManager, "function", "classic script attaches the global");
});

test("module.exports carries AudioPrefetchManager and the audio source API", async () => {
  const exportPath = (url) => fileURLToPath(url);
  const exported = require(exportPath(prefetchUrl));
  assert.equal(typeof exported.AudioPrefetchManager, "function");
  const sourceExported = require(exportPath(playerDir + "audio-source.js"));
  for (const name of [
    "fetchAudioPlayabilityCached", "getCachedAudioPlayability", "invalidateAudioPlayabilityCache",
    "audioSourceSelectionSync", "audioSourceSelection",
  ]) {
    assert.equal(typeof sourceExported[name], "function", `${name} is exported`);
  }
});

test("the playability cache deduplicates concurrent requests and reuses the result", async () => {
  const gate = deferred();
  const page = createPage({ playabilityGate: gate });
  await page.loadPolicy();
  const first = page.call(`fetchAudioPlayabilityCached(${JSON.stringify(track(1, "hash1.flac"))}, "flac")`);
  const second = page.call(`fetchAudioPlayabilityCached(${JSON.stringify(track(1, "hash1.flac"))}, "flac")`);
  const direct = page.call(`fetchAudioPlayabilityCached(${JSON.stringify(track(1, "hash1.flac"))}, "flac")`);
  await flush();
  gate.resolve();
  const results = await Promise.all([first, second, direct]);
  assert.deepEqual(JSON.parse(JSON.stringify(results[0])), readyPlayability());
  assert.equal(page.playabilityCalls().length, 1, "one in-flight request for three callers");

  await page.call(`fetchAudioPlayabilityCached(${JSON.stringify(track(1, "hash1.flac"))}, "flac")`);
  assert.equal(page.playabilityCalls().length, 1, "the cached value is reused");

  const cached = page.call(`getCachedAudioPlayability(${JSON.stringify(track(1, "hash1.flac"))})`);
  assert.deepEqual(JSON.parse(JSON.stringify(cached)), readyPlayability());
  assert.equal(page.call(`getCachedAudioPlayability(${JSON.stringify(track(2, "hash2.flac"))})`), null);
});

test("the playability cache caps entries at 128 and expires after five minutes", async () => {
  let now = 1_000_000;
  const page = createPage();
  page.sandbox.Date = class extends Date {
    static now() { return now; }
  };
  await page.loadPolicy();
  for (let index = 0; index < 130; index += 1) {
    await page.call(`fetchAudioPlayabilityCached(${JSON.stringify(track(index, `hash${index}.flac`))}, "flac")`);
  }
  assert.equal(page.playabilityCalls().length, 130);
  assert.equal(page.call("audioPlayabilityCache.size"), 128, "oldest entries are evicted");
  assert.equal(
    page.call(`getCachedAudioPlayability(${JSON.stringify(track(0, "hash0.flac"))})`),
    null,
    "the oldest entry is evicted",
  );
  assert.ok(page.call(`getCachedAudioPlayability(${JSON.stringify(track(129, "hash129.flac"))})`));

  now += 5 * 60 * 1000 + 1;
  assert.equal(
    page.call(`getCachedAudioPlayability(${JSON.stringify(track(129, "hash129.flac"))})`),
    null,
    "entries expire after the TTL",
  );
});

test("a policy reload invalidates the playability cache", async () => {
  const page = createPage();
  await page.loadPolicy();
  await page.call(`fetchAudioPlayabilityCached(${JSON.stringify(track(1, "hash1.flac"))}, "flac")`);
  assert.ok(page.call(`getCachedAudioPlayability(${JSON.stringify(track(1, "hash1.flac"))})`));
  await page.loadPolicy();
  assert.equal(page.call(`getCachedAudioPlayability(${JSON.stringify(track(1, "hash1.flac"))})`), null);
  await page.call(`fetchAudioPlayabilityCached(${JSON.stringify(track(1, "hash1.flac"))}, "flac")`);
  assert.equal(page.playabilityCalls().length, 2, "the entry is refetched after the policy change");
});

test("audioSourceSelectionSync uses the cached playability and falls back otherwise", async () => {
  const page = createPage();
  await page.loadPolicy();
  const before = page.call(`audioSourceSelectionSync(${JSON.stringify(track(1, "hash1.flac"))})`);
  assert.equal(before.fromPlayabilityCache, false);
  assert.deepEqual(
    [...before.urls],
    [
      "/api/audio/stream/hash1.flac?ext=flac&format=opus",
      "/api/audio/stream/hash1.flac?ext=flac&format=aac",
      "/audio/hash1.flac",
    ],
  );
  assert.deepEqual([...before.sizes], [null, null, null]);

  await page.call(`fetchAudioPlayabilityCached(${JSON.stringify(track(1, "hash1.flac"))}, "flac")`);
  const after = page.call(`audioSourceSelectionSync(${JSON.stringify(track(1, "hash1.flac"))})`);
  assert.equal(after.fromPlayabilityCache, true);
  assert.deepEqual([...after.sizes], [640, 800, 5000]);
});

test("schedule resolves the metadata window and prefetches only immediate audio bodies", async () => {
  const page = createPage({ audioBody: successfulAudioBody });
  await page.loadPolicy();
  const manager = page.createManager();
  manager.schedule(entriesOf(20));
  await flush();
  assert.equal(page.playabilityCalls().length, 12, "lookaheadMetadata defaults to 12");
  const bodyRequests = page.audioBodyRequests();
  assert.equal(bodyRequests.length, 3, "only lookaheadBlob tracks download bodies");
  const bodyHashes = new Set(bodyRequests.map((url) =>
    new URL(url, "https://library.test").pathname.split("/").pop()));
  assert.deepEqual([...bodyHashes].sort(), ["hash1.flac", "hash2.flac", "hash3.flac"]);
  assert.equal(page.objectUrls.length, 3, "the immediate audio bodies become Blob URLs");
  assert.equal(manager.lookaheadMetadata, 12);
  assert.equal(manager.lookaheadBlob, 3);
  assert.equal(manager.maxConcurrency, 2);
  assert.equal(manager.maxBlobUrls, 4);

  manager.schedule(entriesOf(20));
  await flush();
  assert.equal(page.playabilityCalls().length, 12, "an unchanged queue does not re-resolve");
  assert.equal(page.audioBodyRequests().length, 3, "an unchanged queue reuses the prepared bodies");
  manager.dispose();
});

test("metadata resolution honors maxConcurrency and deduplicates tracks", async () => {
  const page = createPage();
  await page.loadPolicy();
  // Count concurrent playability requests through a gated fetch wrapper.
  const gate = deferred();
  const state = { running: 0, peak: 0 };
  const originalFetch = page.sandbox.fetch;
  page.sandbox.fetch = async (url) => {
    if (!String(url).startsWith("/api/audio/playability/")) return originalFetch(url);
    state.running += 1;
    state.peak = Math.max(state.peak, state.running);
    await gate.promise;
    state.running -= 1;
    return originalFetch(url);
  };

  const entries = entriesOf(6);
  const manager = page.createManager();
  // The same track repeated must only be resolved once.
  manager.schedule([entries[0], entries[0], ...entries.slice(1)]);
  await flush();
  assert.equal(state.peak, 2, "at most two playability requests in flight");
  gate.resolve();
  await flush();
  assert.equal(page.playabilityCalls().length, 6, "duplicate entries are collapsed");
  manager.dispose();
});

test("blob preparation only covers the immediate tracks and is capped", async () => {
  const page = createPage();
  await page.loadPolicy();
  const entries = entriesOf(8);
  for (const entry of entries) {
    await page.writeCachedRecord(entry.track.file_hash, "opus", 640);
  }
  const manager = page.createManager();
  manager.schedule(entries);
  await flush();
  assert.equal(page.objectUrls.length, 3, "only lookaheadBlob (3) Blob URLs are created");
  const first = manager.peek(entries[0]);
  assert.ok(first, "the next track is prepared");
  assert.match(first.url, /^blob:library\.test\//);
  assert.equal(first.size, 640);
  assert.equal(first.format, "opus");
  assert.equal(first.entry, entries[0]);
});

test("an IndexedDB hit does not fetch the audio body over the network", async () => {
  const page = createPage({
    audioBody: async () => { throw new Error("network must not be used"); },
  });
  await page.loadPolicy();
  const entry = entriesOf(1)[0];
  await page.writeCachedRecord(entry.track.file_hash, "opus", 640);
  await page.call(`fetchAudioPlayabilityCached(${JSON.stringify(entry.track)}, "flac")`);
  page.fetchedUrls.length = 0;

  const manager = page.createManager();
  manager.schedule([entry]);
  await flush();
  assert.equal(page.fetchedUrls.length, 0, "neither metadata nor the body hits the network");
  assert.ok(manager.peek(entry)?.url, "the IndexedDB artifact is still prepared");
  manager.dispose();
});

test("an IndexedDB miss prefetches the body while visible and take returns its Blob URL", async () => {
  const page = createPage({ audioBody: successfulAudioBody });
  await page.loadPolicy();
  const entry = entriesOf(1)[0];
  const manager = page.createManager();
  manager.schedule([entry]);
  await flush(20);

  assert.deepEqual(page.audioBodyRequests(), [
    "/api/audio/stream/hash1.flac?ext=flac&format=opus&cache=true&wait=true",
  ]);
  const prepared = manager.peek(entry);
  assert.ok(prepared, "the network body is prepared");
  assert.match(prepared.url, /^blob:library\.test\//);
  assert.equal(prepared.format, "opus");
  assert.equal(prepared.size, 640);
  assert.equal(page.objectUrls[0].blob.size, 640);
  assert.equal(page.indexedDb.records.size, 0, "prefetch does not write the persistent cache");

  const taken = manager.take(entry);
  assert.ok(taken);
  assert.equal(taken.url, prepared.url);
  assert.equal(taken.format, "opus");
  manager.dispose();
});

test("document.hidden prevents starting a network body prefetch", async () => {
  const page = createPage({ audioBody: successfulAudioBody, hidden: true });
  await page.loadPolicy();
  const originalPrefetch = page.sandbox.fetchAudioPrefetchSource;
  assert.equal(typeof originalPrefetch, "function", "the classic script exposes the prefetch fetcher");
  let prefetchCalls = 0;
  page.sandbox.fetchAudioPrefetchSource = async (item) => {
    prefetchCalls += 1;
    return originalPrefetch(item);
  };

  const entry = entriesOf(1)[0];
  const manager = page.createManager();
  manager.schedule([entry]);
  await flush(20);
  assert.equal(prefetchCalls, 0, "the network prefetcher is not started while hidden");
  assert.deepEqual(page.audioBodyRequests(), []);
  assert.equal(manager.peek(entry), null, "nothing is prepared without IndexedDB or network input");
  manager.dispose();
});

test("a compressed prefetch does not adopt an original redirect", async () => {
  const originalRedirectBody = (url) => {
    const parsed = new URL(url, "https://library.test");
    const fileName = decodeURIComponent(parsed.pathname.split("/").pop() || "audio");
    return {
      ok: true,
      status: 200,
      url: `https://library.test/audio/${fileName}`,
      blob: async () => ({ size: 5000, type: "audio/flac" }),
    };
  };
  const page = createPage({ audioBody: originalRedirectBody });
  await page.loadPolicy();
  const entry = entriesOf(1)[0];
  const manager = page.createManager();
  manager.schedule([entry]);
  await flush(20);

  assert.deepEqual(page.audioBodyRequests(), [
    "/api/audio/stream/hash1.flac?ext=flac&format=opus&cache=true&wait=true",
    "/api/audio/stream/hash1.flac?ext=flac&format=aac&cache=true&wait=true",
  ]);
  assert.equal(page.objectUrls.length, 0, "the redirected original never becomes a compressed Blob URL");
  assert.equal(manager.peek(entry), null);
  assert.equal(page.indexedDb.records.size, 0);
  manager.dispose();
});

test("a track whose known prefetch size exceeds the memory cap is not downloaded", async () => {
  const oversized = 65 * 1024 * 1024;
  const page = createPage({
    audioBody: successfulAudioBody,
    playability: {
      original: { available: true, size_bytes: oversized },
      opus: { available: true, size_bytes: oversized },
      aac: { available: true, size_bytes: oversized },
      preferred_format: "opus",
    },
  });
  await page.loadPolicy();
  const entry = entriesOf(1)[0];
  const manager = page.createManager();
  manager.schedule([entry]);
  await flush(20);

  assert.deepEqual(page.audioBodyRequests(), []);
  assert.equal(page.objectUrls.length, 0);
  assert.equal(manager.peek(entry), null);
  manager.dispose();
});

test("a failed network prefetch drops the record and leaves network fallback candidates", async () => {
  const failingAudioBody = async () => ({
    ok: false,
    status: 503,
    url: "https://library.test/unavailable",
    blob: async () => ({ size: 0 }),
  });
  const page = createPage({ audioBody: failingAudioBody });
  await page.loadPolicy();
  const entry = entriesOf(1)[0];
  await page.call(`fetchAudioPlayabilityCached(${JSON.stringify(entry.track)}, "flac")`);
  const manager = page.createManager();
  manager.schedule([entry]);
  await flush(20);

  assert.equal(manager.peek(entry), null, "the failed record is removed");
  assert.equal(page.indexedDb.records.size, 0, "the failure does not write the persistent cache");
  const fallback = manager.resolveSyncFallback(entry);
  assert.equal(fallback.fromPlayabilityCache, true);
  assert.deepEqual([...fallback.urls], [
    "/api/audio/stream/hash1.flac?ext=flac&format=opus",
    "/api/audio/stream/hash1.flac?ext=flac&format=aac",
    "/audio/hash1.flac",
  ]);
  assert.ok(fallback.urls.every((url) => !url.startsWith("blob:")), "fallback candidates stay network URLs");
  manager.dispose();
});

test("take hands out a Blob URL once and never revokes it afterwards", async () => {
  const page = createPage();
  await page.loadPolicy();
  const entries = entriesOf(4);
  for (const entry of entries) await page.writeCachedRecord(entry.track.file_hash, "opus");
  const manager = page.createManager();
  manager.schedule(entries);
  await flush();
  const taken = manager.take(entries[0]);
  assert.ok(taken);
  const url = taken.url;
  assert.equal(manager.take(entries[0]), null, "a prepared source is handed out once");
  assert.equal(page.revokedUrls.includes(url), false);

  manager.invalidateAll();
  await flush();
  assert.equal(page.revokedUrls.includes(url), false, "the consumer owns the taken URL");
  manager.dispose();
});

test("queue changes increment the generation and discard stale completions", async () => {
  const gate = deferred();
  const page = createPage();
  await page.loadPolicy();
  const originalGetCached = page.sandbox.getCachedAudioSource;
  page.sandbox.getCachedAudioSource = async (item) => {
    await gate.promise;
    return originalGetCached(item);
  };
  const entries = entriesOf(4);
  for (const entry of entries) await page.writeCachedRecord(entry.track.file_hash, "opus");

  const manager = page.createManager();
  manager.schedule(entries);
  await flush();
  const generationBefore = manager._generation;
  // An older track's blob finishes after the queue changed: shuffle/repeat reorder the queue.
  const shuffled = [entries[2], entries[3], entries[0], entries[1]];
  manager.schedule(shuffled);
  assert.ok(manager._generation > generationBefore);
  assert.equal(manager._blobs.size, 3);
  gate.resolve();
  await flush(20);

  // The old generation (hash1/hash2/hash3) finished after the queue changed and must not leak its URLs.
  assert.ok(page.objectUrls.length >= 3, "the current generation produced its Blob URLs");
  assert.ok(page.revokedSet.size >= 1, "every stale result was revoked");
  const live = [...manager._blobs.values()].map((record) => record.url).filter(Boolean);
  assert.equal(live.length, 3);
  for (const url of page.revokedSet) {
    assert.equal(live.includes(url), false, "a revoked URL is not still live");
  }
  for (const entry of shuffled.slice(0, 3)) {
    assert.ok(manager.peek(entry), "the current generation is prepared");
  }
  manager.dispose();
  const afterDispose = page.objectUrls.map((item) => item.url).filter((url) => !page.revokedUrls.includes(url));
  assert.deepEqual(afterDispose, [], "dispose revokes every owned Blob URL");
});

test("the Blob URL pool never exceeds maxBlobUrls", async () => {
  const page = createPage();
  await page.loadPolicy();
  const entries = entriesOf(6);
  for (const entry of entries) await page.writeCachedRecord(entry.track.file_hash, "opus");
  const manager = page.createManager({ lookaheadBlob: 6, maxBlobUrls: 4, lookaheadMetadata: 6 });
  manager.schedule(entries);
  await flush(30);
  const live = page.objectUrls.map((item) => item.url).filter((url) => !page.revokedUrls.includes(url));
  assert.equal(live.length, 4, "exactly maxBlobUrls Blob URLs stay live");
  for (const entry of entries.slice(0, 4)) {
    assert.ok(manager.peek(entry), "the nearest tracks are prepared");
  }
  for (const entry of entries.slice(4)) {
    assert.equal(manager.peek(entry).url, null, "later tracks wait for a free slot");
  }
  assert.equal(manager.pendingCount() <= 6, true);
  manager.dispose();
  const liveAfterDispose = page.objectUrls.map((item) => item.url)
    .filter((url) => !page.revokedUrls.includes(url));
  assert.deepEqual(liveAfterDispose, [], "dispose revokes every owned Blob URL");
});

test("invalidateFileHash drops only that track and releases its Blob URL", async () => {
  const page = createPage();
  await page.loadPolicy();
  const entries = entriesOf(4);
  for (const entry of entries) await page.writeCachedRecord(entry.track.file_hash, "opus");
  const manager = page.createManager();
  manager.schedule(entries);
  await flush();
  const target = manager.peek(entries[1]);
  const targetUrl = target.url;
  const otherUrl = manager.peek(entries[0]).url;
  assert.ok(targetUrl && otherUrl);
  manager.invalidateFileHash("hash2.flac");
  // The entry is dropped; the record keeps the revoked state for diagnostics.
  assert.ok(target.state === "revoked" && target.url === null, "the released entry is marked revoked");
  assert.equal(manager.peek(entries[1]), null, "a revoked entry is no longer handed out");
  assert.ok(page.revokedSet.has(targetUrl), "the invalidated artifact is revoked");
  assert.equal(page.revokedSet.has(otherUrl), false);
  assert.ok(manager.peek(entries[0]));
  manager.dispose();
});

test("the manager follows data saver policy changes without a new queue", async () => {
  // Disabled first: the cached original is the only usable artifact.
  const page = createPage({ settings: disabledSettings });
  await page.loadPolicy();
  const entries = entriesOf(3);
  for (const entry of entries) await page.writeCachedRecord(entry.track.file_hash, "original", 5000);
  const manager = page.createManager();
  manager.schedule(entries);
  await flush();
  assert.ok(manager.peek(entries[0]), "the cached original is used when the data saver is off");
  const preparedBefore = manager._blobs.size;

  // Enabling the data saver changes which cached artifacts are usable: a new generation is started.
  await page.call(`audioDataSaverPolicy = { enabled: true, extensions: new Set(["flac"]) };`);
  assert.equal(
    await page.call("audioSourceCandidates(" + JSON.stringify(track(1, "hash1.flac")) + ").length"),
    3,
    "the new policy is visible to the audio source module",
  );
  manager.schedule(entries);
  assert.equal(manager._generation, 2, "a policy change starts a new generation");
  await flush();
  assert.equal(manager.peek(entries[0]), null, "the now-unusable original is dropped");
  assert.ok(preparedBefore > 0);
  manager.dispose();
});

test("resolveSyncFallback returns candidates without waiting", async () => {
  const page = createPage();
  await page.loadPolicy();
  const manager = page.createManager();
  // No metadata prefetch happened yet: the fallback still produces the data saver order.
  const before = manager.resolveSyncFallback({ track: track(1, "hash1.flac") });
  assert.equal(before.fromPlayabilityCache, false);
  assert.equal(before.urls.length, 3);
  assert.equal(before.sizes.length, 3);

  manager.schedule([entriesOf(1)[0], { track: track(2, "hash2.flac") }]);
  await flush();
  const after = manager.resolveSyncFallback({ track: track(1, "hash1.flac") });
  assert.equal(after.fromPlayabilityCache, true);
  assert.deepEqual([...after.sizes], [640, 800, 5000]);
  assert.equal(manager.resolveSyncFallback(null).urls.length, 0);
  manager.dispose();
});

test("isBodyReady and takeResolved distinguish metadata-only playability from a fetched audio body", async () => {
  const neverFinishes = new Promise(() => {});
  const page = createPage({ audioBody: () => neverFinishes });
  await page.loadPolicy();
  const [entry] = entriesOf(1);
  const manager = page.createManager();
  manager.schedule([entry]);
  await flush();

  const pending = manager.peek(entry);
  assert.ok(pending);
  assert.equal(pending.state, "pending");
  assert.equal(manager.isBodyReady(entry), false);
  const metadata = manager.resolveSyncFallback(entry);
  assert.equal(metadata.fromPlayabilityCache, true, "the lightweight playability metadata is already resolved");
  assert.ok(metadata.urls.length > 0);
  const resolved = manager.takeResolved(entry);
  assert.ok(resolved);
  assert.equal(resolved.cachedUrl, null, "network fallback URLs are not a prefetched body");
  assert.equal(resolved.audioBodyReady, false);
  assert.equal(resolved.fromPlayabilityCache, true);
  assert.equal(manager.isBodyReady(entry), false);
  manager.dispose();
});

test("isBodyReady and takeResolved report a cached audio body as ready", async () => {
  const page = createPage();
  await page.loadPolicy();
  const [entry] = entriesOf(1);
  await page.writeCachedRecord(entry.track.file_hash, "opus");
  const manager = page.createManager();
  manager.schedule([entry]);
  await flush(25);

  assert.equal(manager.isBodyReady(entry), true);
  const resolved = manager.takeResolved(entry);
  assert.ok(resolved.cachedUrl);
  assert.equal(resolved.audioBodyReady, true);
  assert.equal(manager.isBodyReady(entry), false, "the body is handed out exactly once");
  assert.equal(page.audioBodyRequests().length, 0, "IndexedDB hits need no network body request");
  manager.dispose();
});

test("take/peek/invalidate use logical entry identity, not track identity", async () => {
  const page = createPage();
  await page.loadPolicy();
  const first = { track: track(1, "hash1.flac"), album: { id: 1 } };
  const second = { track: track(1, "hash1.flac"), album: { id: 2 } };
  await page.writeCachedRecord("hash1.flac", "opus");
  const manager = page.createManager();
  manager.schedule([first, second]);
  await flush();
  // Identical track entries are collapsed into one prefetch unit.
  assert.ok(manager.peek(first));
  assert.equal(page.objectUrls.length, 1);
  manager.take(second);
  assert.equal(manager.peek(second), null);
  manager.dispose();
});

test("getAudioCacheSnapshot lists cached records without reading blobs", async () => {
  const page = createPage({ settings: disabledSettings });
  await page.loadPolicy();
  await page.writeCachedRecord("hash1.flac", "original", 5000);
  await page.writeCachedRecord("hash2.flac", "original", 1200);
  const snapshot = JSON.stringify(await page.call("getAudioCacheSnapshot()"));
  assert.equal(
    snapshot,
    JSON.stringify({
      "hash1.flac": { format: "original", size: 5000 },
      "hash2.flac": { format: "original", size: 1200 },
    }),
  );
  assert.equal(page.call(`audioCacheHasTrack(${snapshot}, ${JSON.stringify(track(1, "hash1.flac"))})`), true);
  assert.equal(page.call(`audioCacheHasTrack(${snapshot}, ${JSON.stringify(track(3, "missing.flac"))})`), false);
});

test("audioCacheHasTrack applies the current data saver policy", async () => {
  const page = createPage({ settings: enabledSettings });
  await page.loadPolicy();
  const entry = track(1, "hash1.flac");
  await page.writeCachedRecord(entry.file_hash, "original", 5000);
  let snapshot = JSON.stringify(await page.call("getAudioCacheSnapshot()"));
  assert.equal(
    page.call(`audioCacheHasTrack(${snapshot}, ${JSON.stringify(entry)})`),
    false,
    "an original cache is not usable while the data saver expects a compressed variant",
  );
  await page.writeCachedRecord(entry.file_hash, "opus", 640);
  snapshot = JSON.stringify(await page.call("getAudioCacheSnapshot()"));
  assert.equal(page.call(`audioCacheHasTrack(${snapshot}, ${JSON.stringify(entry)})`), true);

  const unsupported = createPage({
    settings: enabledSettings,
    canPlayType: { [OPUS_MIME]: "", [AAC_MIME]: "" },
  });
  await unsupported.loadPolicy();
  await unsupported.writeCachedRecord(entry.file_hash, "opus", 640);
  const unsupportedSnapshot = JSON.stringify(await unsupported.call("getAudioCacheSnapshot()"));
  assert.equal(
    unsupported.call(`audioCacheHasTrack(${unsupportedSnapshot}, ${JSON.stringify(entry)})`),
    false,
    "a compressed cache this browser cannot decode is not considered playable",
  );
});
