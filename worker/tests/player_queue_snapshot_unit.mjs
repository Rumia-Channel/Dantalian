import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import vm from "node:vm";

const sourceUrl = new URL("../../static/js/player/queue-snapshot.js", import.meta.url);
const source = await readFile(sourceUrl, "utf8");
const SNAPSHOT_KEY = "dantalian_player_queue_v1";

// localStorage のスタブ。quota: true で setItem が常に QuotaExceededError を投げる。
function createStorage({ data = new Map(), quota = false } = {}) {
  return {
    data,
    quota,
    setItemCalls: 0,
    getItem(key) { return data.has(key) ? data.get(key) : null; },
    setItem(key, value) {
      this.setItemCalls += 1;
      if (this.quota) throw Object.assign(new Error("quota exceeded"), { name: "QuotaExceededError" });
      data.set(key, String(value));
    },
    removeItem(key) { data.delete(key); },
  };
}

function createPage({ storage = createStorage() } = {}) {
  const sandbox = vm.createContext({ localStorage: storage });
  vm.runInContext(source, sandbox, { filename: "static/js/player/queue-snapshot.js" });
  const call = (expression) => vm.runInContext(expression, sandbox);
  return { sandbox, call, storage };
}

// 直列化前後のフィールドを確認できるように、復元対象外の余分なフィールドも混ぜたエントリを作る。
function makeEntry(index, { albumId = 7, mediaType = "music" } = {}) {
  return {
    track: {
      id: index + 1,
      file_hash: `hash-${index + 1}`,
      file_name: `track-${index + 1}.flac`,
      title: `Track ${index + 1}`,
      track_number: index + 1,
      disc_number: 1,
      duration_seconds: 180 + index,
      lyrics: "should not be serialized",
    },
    album: {
      id: albumId,
      title: `Album ${albumId}`,
      media_type: mediaType,
      artist_name: "Artist",
      cover_url: `covers/${albumId}.webp`,
      tracks: [{ id: 1 }],
      playlist_id: 3,
    },
  };
}

test("queue-snapshot.js is a classic script exposing a global and module.exports", () => {
  assert.doesNotMatch(source, /^\s*(import|export)\b/m, "no top-level import/export");
  assert.doesNotMatch(source, /\bexport\s+(default|const|function|class|\{)/, "no inline export");

  const page = createPage();
  assert.equal(typeof page.sandbox.PlayerQueueSnapshot, "object");
  assert.equal(typeof page.call("PlayerQueueSnapshot.capture"), "function");
  assert.equal(typeof page.call("PlayerQueueSnapshot.restore"), "function");
  assert.equal(typeof page.call("PlayerQueueSnapshot.clear"), "function");

  const require = createRequire(import.meta.url);
  const filePath = sourceUrl.pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const loaded = require(filePath);
  assert.equal(typeof loaded.PlayerQueueSnapshot.capture, "function");
  assert.equal(loaded.PLAYER_QUEUE_SNAPSHOT_KEY, SNAPSHOT_KEY);
  assert.equal(loaded.PLAYER_QUEUE_SNAPSHOT_MAX_ENTRIES, 300);
});

test("capture serializes only the restore fields and restore round-trips them", () => {
  const page = createPage();
  const entry = makeEntry(0);
  assert.equal(page.call("PlayerQueueSnapshot.capture")([entry], 0), true);

  const restored = page.call("PlayerQueueSnapshot.restore")();
  assert.equal(restored.index, 0);
  assert.equal(typeof restored.savedAt, "number");
  assert.deepEqual(Object.keys(restored.entries[0].track).sort(),
    ["disc_number", "file_hash", "file_name", "id", "title", "track_number"]);
  assert.deepEqual(Object.keys(restored.entries[0].album).sort(),
    ["artist_name", "cover_url", "id", "media_type", "title"]);
  assert.equal(restored.entries[0].track.id, 1);
  assert.equal(restored.entries[0].track.file_hash, "hash-1");
  assert.equal(restored.entries[0].album.media_type, "music");
  // 元のエントリは書き換えない。
  assert.equal(entry.track.duration_seconds, 180);
  assert.equal(entry.track.lyrics, "should not be serialized");
  assert.equal(entry.album.tracks.length, 1);
});

test("capture caps the queue at 300 entries and clamps the index", () => {
  const page = createPage();
  const entries = Array.from({ length: 350 }, (_, index) => makeEntry(index));
  const capture = page.call("PlayerQueueSnapshot.capture");

  capture(entries, 5);
  let restored = page.call("PlayerQueueSnapshot.restore")();
  assert.equal(restored.entries.length, 300, "entries past the cap are truncated from the end");
  assert.equal(restored.entries.at(-1).track.id, 300);
  assert.equal(restored.index, 5, "an index inside the range is kept");

  capture(entries, 349);
  restored = page.call("PlayerQueueSnapshot.restore")();
  assert.equal(restored.entries.length, 300);
  assert.equal(restored.index, 299, "an index past the truncation is clamped");

  capture(entries, -3);
  restored = page.call("PlayerQueueSnapshot.restore")();
  assert.equal(restored.index, 0, "a negative index is clamped");
});

test("restore returns null for missing, broken or malformed snapshots", () => {
  const page = createPage();
  const restore = page.call("PlayerQueueSnapshot.restore");
  assert.equal(restore(), null, "nothing saved yet");
  const cases = [
    "{broken",
    "null",
    "42",
    '"text"',
    '{"index":0}',
    '{"entries":{},"index":0,"savedAt":1}',
    '{"entries":[],"index":"x","savedAt":1}',
  ];
  for (const raw of cases) {
    page.storage.data.set(SNAPSHOT_KEY, raw);
    assert.equal(restore(), null, `raw: ${raw}`);
  }
});

test("quota write failures are swallowed without throwing", () => {
  const storage = createStorage({ quota: true });
  const page = createPage({ storage });
  assert.equal(page.call("PlayerQueueSnapshot.capture")([makeEntry(0)], 0), false);
  assert.equal(storage.setItemCalls, 1);
  assert.equal(storage.data.size, 0, "nothing was persisted");
  assert.equal(page.call("PlayerQueueSnapshot.restore")(), null);

  // localStorage が存在しない環境でも例外を投げない。
  const bare = vm.createContext({});
  vm.runInContext(source, bare, { filename: "static/js/player/queue-snapshot.js" });
  assert.equal(vm.runInContext("PlayerQueueSnapshot.capture([{ track: { file_hash: 'x' } }], 0)", bare), false);
  assert.equal(vm.runInContext("PlayerQueueSnapshot.restore()", bare), null);
  assert.equal(vm.runInContext("PlayerQueueSnapshot.clear()", bare), false);
});

test("capture does not write when the queue has no valid entries", () => {
  const page = createPage();
  const capture = page.call("PlayerQueueSnapshot.capture");
  assert.equal(capture([], 0), false);
  assert.equal(capture([{ track: { title: "no file hash" } }], 0), false);
  assert.equal(page.storage.setItemCalls, 0);
  assert.equal(page.call("PlayerQueueSnapshot.restore")(), null);
});

test("clear removes the snapshot and tolerates a missing key", () => {
  const page = createPage();
  page.call("PlayerQueueSnapshot.capture")([makeEntry(0)], 0);
  assert.notEqual(page.call("PlayerQueueSnapshot.restore")(), null);
  assert.equal(page.call("PlayerQueueSnapshot.clear")(), true);
  assert.equal(page.call("PlayerQueueSnapshot.restore")(), null);
  assert.equal(page.call("PlayerQueueSnapshot.clear")(), true, "clearing an absent key is harmless");
});
