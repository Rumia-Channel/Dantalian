import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = await readFile(new URL("../../static/js/offline-availability.js", import.meta.url), "utf8");
const flush = async (rounds = 6) => { for (let i = 0; i < rounds; i += 1) await new Promise(setImmediate); };

function createHarness({ online = false, books = [], audio = {} } = {}) {
  const listeners = new Map();
  const documentListeners = new Map();
  const state = { books, audio };
  const sandbox = {
    console,
    Promise,
    setTimeout,
    clearTimeout,
    navigator: { onLine: online },
    document: {
      documentElement: { dataset: {} },
      head: { appendChild() {} },
      querySelectorAll: () => [],
      createElement: () => ({ dataset: {}, addEventListener() {} }),
      addEventListener(type, listener) {
        if (!documentListeners.has(type)) documentListeners.set(type, []);
        documentListeners.get(type).push(listener);
      },
    },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    epubCache: {
      async list() { return state.books.map((key) => ({ key })); },
    },
    narouClient: {
      bookKey(id, connection) {
        const source = String(connection?.source || "").replace(/\/+$/, "");
        return `narou:${id}@${source}`;
      },
    },
    getAudioCacheSnapshot: async () => ({ ...state.audio }),
    audioCacheHasTrack(snapshot, track) {
      return Boolean(snapshot[track.file_hash]);
    },
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
    },
    dispatchEvent(event) {
      for (const listener of [...(listeners.get(event.type) || [])]) listener(event);
      return true;
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(source, context, { filename: "static/js/offline-availability.js" });
  return {
    sandbox,
    state,
    api: sandbox.OfflineAvailability,
    dispatch(type, detail) { sandbox.dispatchEvent({ type, detail }); },
  };
}

test("offline availability classifies cached books, tracks, albums and playlists", async () => {
  const page = createHarness({
    online: false,
    books: ["epub:hash-a", "narou:7@https://narou.example"],
    audio: { "track-a.wav": { format: "original", size: 100 } },
  });
  await flush();
  const api = page.api;
  assert.equal(api.isOffline(), true);
  assert.equal(page.sandbox.document.documentElement.dataset.offline, "true");

  assert.equal(api.isBookAvailableOffline({ sourceType: "book", files: [{ file_hash: "hash-a" }] }), true);
  assert.equal(api.isBookAvailableOffline({ sourceType: "book", files: [{ file_hash: "hash-b" }] }), false);
  assert.equal(api.isBookAvailableOffline({ sourceType: "book", files: [] }), false);
  assert.equal(api.isBookAvailableOffline({ sourceType: "narou", narou_id: 7, source: "https://narou.example/" }), true);
  assert.equal(api.isBookAvailableOffline({ sourceType: "narou", narou_id: 8, source: "https://narou.example" }), false);
  assert.equal(api.isBookFileAvailableOffline({ file_hash: "hash-a" }), true);

  assert.equal(api.isTrackAvailableOffline({ file_hash: "track-a.wav" }), true);
  assert.equal(api.isTrackAvailableOffline({ file_hash: "track-b.wav" }), false);
  assert.equal(api.isAlbumAvailableOffline({ tracks: [{ file_hash: "track-a.wav" }, { file_hash: "track-b.wav" }] }), true);
  assert.equal(api.isAlbumAvailableOffline({ tracks: [{ file_hash: "track-b.wav" }] }), false);
  assert.equal(api.isPlaylistAvailableOffline({ tracks: [{ track: { file_hash: "track-a.wav" } }] }), true);
  assert.equal(api.isPlaylistAvailableOffline({ tracks: [{ track: { file_hash: "track-b.wav" } }] }), false);
  assert.equal(api.isItemAvailableOffline({ sourceType: "cd", tracks: [{ file_hash: "track-b.wav" }] }), false);
});

test("offline availability returns to allowing everything when back online", async () => {
  const page = createHarness({ online: false, books: [], audio: {} });
  await flush();
  assert.equal(page.api.isBookAvailableOffline({ sourceType: "book", files: [{ file_hash: "hash-a" }] }), false);
  assert.equal(page.api.isTrackAvailableOffline({ file_hash: "track-a.wav" }), false);

  page.sandbox.navigator.onLine = true;
  page.dispatch("online");
  await flush();
  assert.equal(page.api.isOffline(), false);
  assert.equal(page.sandbox.document.documentElement.dataset.offline, "false");
  assert.equal(page.api.isBookAvailableOffline({ sourceType: "book", files: [{ file_hash: "hash-a" }] }), true);
  assert.equal(page.api.isTrackAvailableOffline({ file_hash: "track-a.wav" }), true);
  assert.equal(page.api.isItemAvailableOffline({ sourceType: "cd", tracks: [] }), true);
});

test("cache change events refresh the offline snapshots", async () => {
  const page = createHarness({ online: false, books: [], audio: {} });
  await flush();
  assert.equal(page.api.isBookAvailableOffline({ sourceType: "book", files: [{ file_hash: "hash-a" }] }), false);

  page.state.books.push("epub:hash-a");
  page.state.audio["track-a.wav"] = { format: "original", size: 100 };
  page.dispatch("dantalian:epub-cache-changed");
  page.dispatch("dantalian:audio-cache-changed");
  await flush();
  assert.equal(page.api.isBookAvailableOffline({ sourceType: "book", files: [{ file_hash: "hash-a" }] }), true);
  assert.equal(page.api.isTrackAvailableOffline({ file_hash: "track-a.wav" }), true);
});