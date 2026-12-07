import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import vm from "node:vm";

const sourceUrl = new URL("../../static/js/player/diagnostics.js", import.meta.url);
const source = await readFile(sourceUrl, "utf8");

function createPage({ storageWrites = [] } = {}) {
  const sandbox = vm.createContext({
    console,
    URL,
    URLSearchParams,
    // Any persistent write is a bug: the buffer must stay memory-only.
    localStorage: {
      setItem: (...args) => { storageWrites.push(["localStorage.setItem", args]); },
      removeItem: (...args) => { storageWrites.push(["localStorage.removeItem", args]); },
      getItem: () => null,
      clear: () => { storageWrites.push(["localStorage.clear"]); },
    },
    sessionStorage: {
      setItem: (...args) => { storageWrites.push(["sessionStorage.setItem", args]); },
    },
    indexedDB: {
      open: (...args) => { storageWrites.push(["indexedDB.open", args]); throw new Error("indexedDB disabled"); },
    },
    document: { hidden: false, visibilityState: "visible" },
  });
  vm.runInContext(source, sandbox, { filename: "static/js/player/diagnostics.js" });
  const call = (expression) => vm.runInContext(expression, sandbox);
  const create = (options) => {
    sandbox.__options = options || {};
    return call("new PlaybackDiagnostics(__options)");
  };
  return { sandbox, call, create };
}

test("diagnostics.js is a classic script exposing a global and module.exports", () => {
  assert.doesNotMatch(source, /^\s*(import|export)\b/m, "no top-level import/export");
  assert.doesNotMatch(source, /\bexport\s+(default|const|function|class|\{)/, "no inline export");

  const page = createPage();
  assert.equal(typeof page.sandbox.PlaybackDiagnostics, "function");
  assert.equal(typeof page.call("playbackDiagnosticsSanitizeUrl"), "function");

  const require = createRequire(import.meta.url);
  const filePath = sourceUrl.pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const loaded = require(filePath);
  assert.equal(typeof loaded.PlaybackDiagnostics, "function");
  assert.equal(loaded.PLAYBACK_DIAGNOSTICS_DEFAULT_CAPACITY, 300);
});

test("entries carry the structured fields with monotonically increasing seq", () => {
  const page = createPage();
  const diagnostics = page.create({ now: () => 1000 });
  const first = diagnostics.record("load", {
    trackId: 42,
    queueIndex: 3,
    state: "loading",
    playRequested: true,
    readyState: 1,
    networkState: 2,
    audioContextState: "running",
    outputMode: "gain",
    detail: { reason: "next" },
  });
  const second = diagnostics.record("play");
  assert.equal(first.seq, 1);
  assert.equal(second.seq, 2);
  assert.equal(first.ts, 1000);
  assert.equal(first.event, "load");
  assert.equal(first.trackId, 42);
  assert.equal(first.queueIndex, 3);
  assert.equal(first.state, "loading");
  assert.equal(first.playRequested, true);
  assert.equal(first.readyState, 1);
  assert.equal(first.networkState, 2);
  assert.equal(first.audioContextState, "running");
  assert.equal(first.outputMode, "gain");
  assert.deepEqual(JSON.parse(JSON.stringify(first.detail)), { reason: "next" });
  // Unspecified fields stay explicit nulls rather than disappearing.
  assert.equal(second.detail, null);
  assert.equal(second.trackId, null);
  assert.equal(second.playRequested, null);

  const entries = diagnostics.getEntries();
  assert.equal(entries.length, 2);
  assert.deepEqual([...entries.map((entry) => entry.event)], ["load", "play"]);
});

test("the default ring buffer keeps 300 entries and the configured capacity is honoured", () => {
  const page = createPage();
  const diagnostics = page.create();
  for (let index = 0; index < 350; index += 1) diagnostics.record("tick", { queueIndex: index });
  const entries = diagnostics.getEntries();
  assert.equal(entries.length, 300);
  assert.equal(entries[0].seq, 51, "the oldest entries were dropped");
  assert.equal(entries[299].seq, 350);
  assert.equal(entries[299].queueIndex, 349);

  const small = page.create({ capacity: 5 });
  for (let index = 0; index < 12; index += 1) small.record("tick", { trackId: index });
  const smallEntries = small.getEntries();
  assert.equal(smallEntries.length, 5);
  assert.deepEqual([...smallEntries.map((entry) => entry.trackId)], [7, 8, 9, 10, 11]);
});

test("URLs are reduced to pathname plus safe params", () => {
  const page = createPage();
  const sanitize = page.call("playbackDiagnosticsSanitizeUrl");

  const signed = sanitize(
    "https://bucket.example.com/audio/song.flac?X-Amz-Signature=abc123&X-Amz-Credential=nope&X-Amz-Date=20260101T000000Z&ext=flac&format=opus",
  );
  assert.equal(signed, "/audio/song.flac?ext=flac&format=opus");

  assert.equal(sanitize("/audio/song.flac?token=deadbeef&sig=zzz"), "/audio/song.flac");
  assert.equal(sanitize("/audio/song.flac?key=abc&auth=1&cookie=2&secret=3&credential=4"), "/audio/song.flac");
  assert.equal(sanitize("https://library.test/api/audio/stream/a.flac?ext=flac&format=aac"), "/api/audio/stream/a.flac?ext=flac&format=aac");
  assert.equal(sanitize("/audio/song.flac"), "/audio/song.flac");
  assert.equal(sanitize("https://library.test/audio/song.flac#position=5"), "/audio/song.flac");
});

test("blob and data URLs never expose their origin or payload", () => {
  const page = createPage();
  const sanitize = page.call("playbackDiagnosticsSanitizeUrl");
  assert.equal(sanitize("blob:https://library.test/1a2b3c4d-0000"), "blob:[cached]");
  assert.equal(sanitize("blob:null/abc"), "blob:[cached]");
  assert.equal(sanitize("data:audio/ogg;base64,AAAA"), "data:[inline]");
});

test("details and headers are scrubbed, never storing cookies or Authorization", () => {
  const page = createPage();
  const diagnostics = page.create();
  const entry = diagnostics.record("fetch", {
    detail: {
      message: "GET /audio/song.flac?X-Amz-Signature=deadbeef&ext=flac failed",
      authorization: "Bearer super-secret-token",
      Cookie: "session=abcdef",
      request: "Authorization: Basic dXNlcjpwYXNz",
      list: ["?token=abc=def", "safe value"],
      signatureHeader: "x-amz-signature=1",
    },
  });
  const text = JSON.stringify(entry);
  assert.doesNotMatch(text, /deadbeef|super-secret-token|dXNlcjpwYXNz|abcdef|basic/i);
  assert.doesNotMatch(text, /X-Amz-Signature|\?token=|x-amz-signature/);
  // A bare query with no URL path keeps only the redaction marker.
  assert.deepEqual([...entry.detail.list], ["?[redacted]", "safe value"]);
  assert.equal(entry.detail.authorization, undefined);
  assert.equal(entry.detail.Cookie, undefined);
  assert.ok(entry.detail.signatureHeader === undefined, "secret-named keys are dropped");
  assert.match(entry.detail.message, /\/audio\/song\.flac/);
});

test("Error details record name and message only, without a stack", () => {
  const page = createPage();
  const diagnostics = page.create();
  const error = new Error("decode failed at /audio/x.flac?token=leak");
  error.stack = "Error: decode failed\n    at secret-internal.js:1:1";
  const entry = diagnostics.record("error", { detail: error });
  assert.equal(entry.detail.name, "Error");
  // The secret parameter value is removed; the surviving path stays readable.
  assert.equal(entry.detail.message, "decode failed at /audio/x.flac");
  assert.equal(entry.detail.stack, undefined);
  assert.doesNotMatch(JSON.stringify(entry), /secret-internal/);
});

test("recordUrl keeps only the sanitized URL", () => {
  const page = createPage();
  const diagnostics = page.create();
  const entry = diagnostics.recordUrl("source", "/api/audio/stream/a.flac?X-Amz-Signature=zzz&format=opus&token=1", {
    trackId: 9,
    detail: { attempt: 1 },
  });
  assert.equal(entry.detail.url, "/api/audio/stream/a.flac?format=opus");
  assert.equal(entry.detail.attempt, 1);
  assert.equal(entry.trackId, 9);
  assert.doesNotMatch(JSON.stringify(entry), /zzz|token=/);
});

test("getSummary reports counts, dropped entries and the last event", () => {
  const page = createPage();
  const diagnostics = page.create({ capacity: 3, now: () => 5 });
  diagnostics.record("a");
  diagnostics.record("b");
  diagnostics.record("a");
  diagnostics.record("a");
  const summary = diagnostics.getSummary();
  assert.equal(summary.capacity, 3);
  assert.equal(summary.count, 3);
  assert.equal(summary.dropped, 1);
  assert.equal(summary.firstSeq, 2);
  assert.equal(summary.lastSeq, 4);
  assert.equal(summary.lastTs, 5);
  assert.deepEqual(JSON.parse(JSON.stringify(summary.events)), { b: 1, a: 2 });
  assert.equal(summary.lastEvent, "a");
  assert.equal(summary.lastEntry.seq, 4);

  const empty = page.create().getSummary();
  assert.equal(empty.count, 0);
  assert.equal(empty.lastEvent, null);
  assert.deepEqual(JSON.parse(JSON.stringify(empty.events)), {});
});

test("exportJson is parseable and contains the sanitized entries", () => {
  const page = createPage();
  const diagnostics = page.create({ now: () => 77 });
  diagnostics.record("load", { trackId: 1 });
  diagnostics.record("seek", { detail: { url: "/audio/x.flac?sig=bad&ext=flac" } });
  const parsed = JSON.parse(diagnostics.exportJson());
  assert.equal(parsed.generatedAt, 77);
  assert.equal(parsed.count, 2);
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.entries[1].detail.url, "/audio/x.flac?ext=flac");
  assert.doesNotMatch(diagnostics.exportJson(), /sig=bad/);
});

test("clear empties the buffer but seq keeps increasing", () => {
  const page = createPage();
  const diagnostics = page.create();
  diagnostics.record("a");
  diagnostics.record("b");
  diagnostics.clear();
  assert.deepEqual(diagnostics.getEntries().length, 0);
  assert.equal(diagnostics.size(), 0);
  const next = diagnostics.record("c");
  assert.equal(next.seq, 3);
});

test("subscribe delivers entries and unsubscribe stops delivery", () => {
  const page = createPage();
  const diagnostics = page.create();
  const received = [];
  const unsubscribe = diagnostics.subscribe((entry) => received.push(entry.event));
  diagnostics.record("one");
  diagnostics.record("two");
  assert.deepEqual([...received], ["one", "two"]);

  // A throwing subscriber must not break recording or other subscribers.
  const other = [];
  diagnostics.subscribe(() => { throw new Error("boom"); });
  diagnostics.subscribe((entry) => other.push(entry.event));
  assert.doesNotThrow(() => diagnostics.record("three"));
  assert.deepEqual([...other], ["three"]);

  unsubscribe();
  diagnostics.record("four");
  assert.deepEqual([...received], ["one", "two", "three"], "nothing is delivered after unsubscribe");
  // Unsubscribing twice is harmless.
  assert.doesNotThrow(() => unsubscribe());
  assert.equal(typeof diagnostics.subscribe(undefined), "function");
});

test("recording never touches persistent storage", () => {
  const storageWrites = [];
  const page = createPage({ storageWrites });
  const diagnostics = page.create();
  for (let index = 0; index < 400; index += 1) {
    diagnostics.record("tick", { detail: { index } });
  }
  diagnostics.getSummary();
  diagnostics.exportJson();
  diagnostics.clear();
  assert.deepEqual(storageWrites, []);
});

test("returned entries are copies so callers cannot mutate the buffer", () => {
  const page = createPage();
  const diagnostics = page.create();
  const entry = diagnostics.record("load", { detail: { nested: { value: 1 } } });
  entry.detail.nested.value = 999;
  entry.event = "tampered";
  const [stored] = diagnostics.getEntries();
  assert.equal(stored.event, "load");
  assert.equal(stored.detail.nested.value, 1);
});

test("the environment fallback fills unset state fields", () => {
  const page = createPage();
  const diagnostics = page.create({
    environment: { readyState: 4, networkState: 1, audioContextState: "suspended", outputMode: "element" },
  });
  const entry = diagnostics.record("tick", { visibilityState: "hidden" });
  assert.equal(entry.readyState, 4);
  assert.equal(entry.networkState, 1);
  assert.equal(entry.audioContextState, "suspended");
  assert.equal(entry.outputMode, "element");
  assert.equal(entry.visibilityState, "hidden", "the explicit value wins");
});
