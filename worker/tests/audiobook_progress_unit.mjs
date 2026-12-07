import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import vm from "node:vm";

const sourceUrl = new URL("../../static/js/player/audiobook-progress.js", import.meta.url);
const source = await readFile(sourceUrl, "utf8");

const AUDIOBOOK_KEY = "dantalian_audiobook_progress_v1";
const PLAYLIST_KEY = "dantalian_playlist_audiobook_progress_v1";

// ---- フィクスチャ ----

const audiobook = {
  id: 12,
  title: "Audio Book",
  media_type: "audiobook",
  tracks: [
    { id: 1, title: "Chapter 1", file_hash: "aa01.m4b" },
    { id: 2, title: "Chapter 2", file_hash: "aa02.m4b" },
    { id: 3, title: "Missing", file_hash: "" },
  ],
};

const chapter1 = { id: 201, title: "Chapter 1", file_hash: "aa01.m4b" };
const chapter2 = { id: 202, title: "Chapter 2", file_hash: "aa02.m4b" };
const chapter3 = { id: 203, title: "Chapter 3", file_hash: "aa03.m4b" };

const playlist = {
  playlist_id: 7,
  title: "Series",
  tracks: [chapter1, chapter2, chapter3],
  playlistTrackEntries: [
    { track: chapter1, cd: audiobook },
    { track: chapter2, cd: audiobook },
    { track: chapter3, cd: audiobook },
  ],
};

// ---- localStorage ダブル ----

function createStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  const writes = [];
  return {
    values,
    writes,
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      writes.push(key);
      values.set(key, String(value));
    },
    removeItem(key) {
      values.delete(key);
    },
    parse(key) {
      const raw = values.get(key);
      return raw === undefined ? null : JSON.parse(raw);
    },
  };
}

const MANAGED_EVENTS = ["time", "duration", "playstate", "trackchange", "ended", "error"];

// PlayerEngine と同じ on/off/_emit を持つエンジンダブル。
function createEngine({ track = audiobook.tracks[0], album = audiobook, position = 30, duration = 600, playing = true } = {}) {
  const listeners = new Map();
  const state = { track, album, position, duration, playing };
  const engine = {
    state,
    calls: [],
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
    },
    off(event, fn) {
      const list = listeners.get(event) || [];
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
    listenerCount(event) {
      return (listeners.get(event) || []).length;
    },
    emit(event, payload) {
      for (const fn of [...(listeners.get(event) || [])]) fn(payload);
    },
    currentEntry() {
      return state.track ? { track: state.track, album: state.album } : null;
    },
    getDuration() { return state.duration; },
    getPosition() { return state.position; },
    get isPlaying() { return state.playing; },
    // 実エンジン同様、位置設定後は time イベントを送る。
    setPosition(seconds) {
      engine.calls.push(seconds);
      state.position = seconds;
      engine.emit("time", seconds);
      return true;
    },
  };
  return engine;
}

// window / document / localStorage を差し替え可能なページ。
// ホスト側のオブジェクト (別レルム) をそのまま渡すとブラウザと挙動が変わるため、
// イベントリスナーの管理はページ生成時に関数として閉じ込めておく。
function createPage({ storage = createStorage(), withStorage = true, withDom = true } = {}) {
  const windowListeners = new Map();
  const documentListeners = new Map();
  const nowValue = { current: 10_000 };
  const addTo = (map) => (event, handler) => {
    if (!map.has(event)) map.set(event, []);
    map.get(event).push(handler);
  };
  const removeFrom = (map) => (event, handler) => {
    const list = map.get(event) || [];
    const index = list.indexOf(handler);
    if (index >= 0) list.splice(index, 1);
  };
  const windowStub = { addEventListener: addTo(windowListeners), removeEventListener: removeFrom(windowListeners) };
  const documentStub = {
    visibilityState: "visible",
    addEventListener: addTo(documentListeners),
    removeEventListener: removeFrom(documentListeners),
  };
  const globals = { console, queueMicrotask, Date };
  if (withDom) {
    globals.window = windowStub;
    globals.document = documentStub;
  }
  if (withStorage) globals.localStorage = storage;
  const sandbox = vm.createContext(globals);
  vm.runInContext(source, sandbox, { filename: "static/js/player/audiobook-progress.js" });
  const call = (expression) => vm.runInContext(expression, sandbox);
  const ManagerClass = call("AudiobookProgressManager");
  const ManagerRef = sandbox.AudiobookProgressManager;

  // テストはホスト側で直接 manager を操作する (クロスレルムの参照を避ける)。
  // 既定では vm コンテキスト内で組み立てたクラスを使う。テスト用ハーネス (note: サンドボックス無効など,
  // ホスト側の Array.isArray がレルムを跨がない) では static 生成する ManagerRef を渡して切り替える。
  const create = (engineInit = {}, options = {}, { useRef = false } = {}) => {
    const engine = createEngine(engineInit);
    const Manager = useRef ? ManagerRef : ManagerClass;
    const manager = new Manager(engine, { storage, now: () => nowValue.current, ...options });
    return { manager, engine };
  };
  const fire = (map, event) => {
    for (const fn of [...(map.get(event) || [])]) fn({ type: event });
  };
  return {
    sandbox, call, create, storage, windowListeners, documentListeners, nowValue, ManagerClass, ManagerRef,
    hide() { documentStub.visibilityState = "hidden"; fire(documentListeners, "visibilitychange"); },
    show() { documentStub.visibilityState = "visible"; fire(documentListeners, "visibilitychange"); },
    pagehide() { fire(windowListeners, "pagehide"); },
  };
}

// queueMicrotask による遅延書き込みを待つ。
async function flushMicrotasks() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

// ---- テスト ----

test("audiobook-progress.js is a classic script", () => {
  assert.doesNotMatch(source, /^\s*(import|export)\b/m, "no top-level import/export");
  assert.doesNotMatch(source, /\bexport\s+(default|const|function|class|\{)/, "no inline export");
});

test("a value created in one realm is recognised through Array.isArray (no instanceof)", async () => {
  const storage = createStorage();
  const page = createPage({ storage });
  const { manager, engine } = page.create({}, {}, { useRef: true });
  engine.state.position = 40;
  assert.equal(manager.save(true), true);
  assert.equal(manager.getProgress(audiobook).position, 40);
  assert.equal(manager.save(true), true, "second call still works");
  await flushMicrotasks();
  assert.deepEqual(storage.writes, [AUDIOBOOK_KEY]);
});

test("exports the class on the global object and through CommonJS module.exports", () => {
  const page = createPage();
  assert.equal(typeof page.call("AudiobookProgressManager"), "function");
  assert.equal(typeof page.sandbox.AudiobookProgressManager, "function");
  assert.equal(page.call("typeof module"), "undefined", "no module object inside a plain browser/vm page");

  const require = createRequire(import.meta.url);
  const filePath = sourceUrl.pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const loaded = require(filePath);
  assert.equal(typeof loaded.AudiobookProgressManager, "function");
  assert.equal(loaded.AUDIOBOOK_PROGRESS_KEY, AUDIOBOOK_KEY);
  assert.equal(loaded.PLAYLIST_AUDIOBOOK_PROGRESS_KEY, PLAYLIST_KEY);
  assert.equal(loaded.AUDIOBOOK_PROGRESS_WRITE_INTERVAL_MS, 1000);
});

test("isAudiobook / isAudiobookPlaylist / isResumable classify media", () => {
  const { manager } = createPage().create();
  assert.equal(manager.isAudiobook(audiobook), true);
  assert.equal(manager.isAudiobook({ media_type: "cd" }), false);
  assert.equal(manager.isAudiobook(null), false);
  assert.equal(manager.isAudiobookPlaylist(playlist), true);
  assert.equal(manager.isAudiobookPlaylist({ ...playlist, playlist_id: "7" }), true);
  assert.equal(manager.isAudiobookPlaylist({ ...playlist, playlist_id: 0 }), false);
  assert.equal(manager.isAudiobookPlaylist({ ...playlist, playlistTrackEntries: [] }), false);
  assert.equal(manager.isAudiobookPlaylist(null), false);
  assert.equal(manager.isAudiobookPlaylist({
    ...playlist,
    playlistTrackEntries: [{ track: chapter1, cd: { media_type: "cd" } }],
  }), false);
  assert.equal(manager.isResumable(audiobook), true);
  assert.equal(manager.isResumable(playlist), true);
  assert.equal(manager.isResumable({ id: 3, media_type: "cd" }), false);
});

test("save() writes the legacy audiobook key and never blocks synchronously", async () => {
  const storage = createStorage();
  const page = createPage({ storage });
  const { manager, engine } = page.create();
  engine.state.position = 42.5;
  assert.equal(manager.save(true), true);
  assert.deepEqual(storage.writes, [], "localStorage is not touched in the emitting stack");
  await flushMicrotasks();
  assert.deepEqual(storage.writes, [AUDIOBOOK_KEY]);
  const saved = storage.parse(AUDIOBOOK_KEY);
  assert.equal(saved["12"].trackId, 1);
  assert.equal(saved["12"].position, 42.5);
  assert.equal(typeof saved["12"].updatedAt, "number");
});

test("save() from a time event is throttled to 1000ms but keeps memory current", async () => {
  const storage = createStorage();
  const page = createPage({ storage });
  const { manager, engine } = page.create();
  engine.state.position = 10;
  engine.emit("time", 10);
  await flushMicrotasks();
  assert.equal(storage.writes.length, 1);
  assert.equal(storage.parse(AUDIOBOOK_KEY)["12"].position, 10);

  // 同じクロックの中で何度 time が来ても書き込みは増えない。
  for (let i = 0; i < 5; i += 1) {
    engine.state.position += 0.25;
    engine.emit("time", engine.state.position);
  }
  await flushMicrotasks();
  assert.equal(storage.writes.length, 1, "writes below the 1000ms interval are throttled");
  assert.equal(manager.getProgress(audiobook).position, 11.25, "memory still tracks every tick");

  page.nowValue.current += 999;
  engine.state.position = 20;
  engine.emit("time", 20);
  await flushMicrotasks();
  assert.equal(storage.writes.length, 1, "999ms is still below the interval");

  page.nowValue.current += 1;
  engine.state.position = 30;
  engine.emit("time", 30);
  await flushMicrotasks();
  assert.equal(storage.writes.length, 2, "the 1000ms boundary flushes");
  assert.equal(storage.parse(AUDIOBOOK_KEY)["12"].position, 30);
});

test("ended updates the in-memory map immediately and defers localStorage to a microtask", async () => {
  const storage = createStorage();
  const page = createPage({ storage });
  const advances = [];
  const { manager, engine } = page.create();
  engine.state.position = 599.4;
  // エンジンの自動進行 (ended -> advanceAfterEnded) は同じ同期スタックで続く。
  engine.on("ended", () => {
    advances.push({
      writes: storage.writes.length,
      saved: manager.getProgress(audiobook),
      playing: engine.isPlaying,
    });
  });
  engine.emit("ended", chapter1);
  assert.equal(advances.length, 1);
  assert.equal(advances[0].writes, 0, "no synchronous localStorage write during ended");
  assert.equal(advances[0].saved.position, 599.4, "memory already holds the ended position");
  assert.equal(advances[0].saved.track.id, 1);
  assert.deepEqual(storage.writes, []);
  await flushMicrotasks();
  assert.deepEqual(storage.writes, [AUDIOBOOK_KEY]);
  assert.equal(storage.parse(AUDIOBOOK_KEY)["12"].position, 599.4);
});

test("an ended/auto-advance chain is persisted once with the new track", async () => {
  const storage = createStorage();
  const page = createPage({ storage });
  const { manager, engine } = page.create();
  engine.state.position = 600;
  engine.on("ended", () => {
    // 実エンジンの自動進行相当: 次の曲へ切り替えて trackchange を送る。
    engine.state.track = audiobook.tracks[1];
    engine.state.position = 0;
    engine.emit("trackchange", audiobook.tracks[1]);
  });
  engine.emit("ended", chapter1);
  assert.deepEqual(storage.writes, [], "nothing is written synchronously");
  await flushMicrotasks();
  assert.equal(storage.writes.length, 1, "ended + trackchange share one deferred flush");
  assert.equal(storage.parse(AUDIOBOOK_KEY)["12"].trackId, 2);
  assert.equal(manager.getProgress(audiobook).track.id, 2);
});

test("trackchange and error defer their writes as well", async () => {
  const storage = createStorage();
  const page = createPage({ storage });
  const { engine } = page.create();
  engine.state.position = 120;
  engine.emit("trackchange", chapter1);
  assert.deepEqual(storage.writes, []);
  await flushMicrotasks();
  assert.equal(storage.parse(AUDIOBOOK_KEY)["12"].position, 120);

  page.nowValue.current += 5000;
  engine.state.position = 250;
  engine.emit("error", chapter1);
  assert.equal(storage.writes.length, 1, "error is deferred too");
  await flushMicrotasks();
  assert.equal(storage.writes.length, 2);
  assert.equal(storage.parse(AUDIOBOOK_KEY)["12"].position, 250);
});

test("rapid events coalesce into a single deferred flush", async () => {
  const storage = createStorage();
  const page = createPage({ storage });
  const { engine } = page.create();
  engine.state.position = 10;
  engine.emit("trackchange", chapter1);
  engine.emit("ended", chapter1);
  engine.emit("error", chapter1);
  await flushMicrotasks();
  assert.equal(storage.writes.length, 1);
});

test("a playlist writes the playlist key with sourceCdId", async () => {
  const storage = createStorage();
  const page = createPage({ storage });
  const { manager, engine } = page.create({ track: chapter2, album: playlist });
  engine.state.position = 77;
  assert.equal(manager.save(true), true);
  await flushMicrotasks();
  assert.deepEqual(storage.writes, [PLAYLIST_KEY]);
  const saved = storage.parse(PLAYLIST_KEY);
  assert.equal(saved["7"].sourceCdId, 12);
  assert.equal(saved["7"].trackId, 202);
  assert.equal(saved["7"].position, 77);
  assert.equal(storage.values.has(AUDIOBOOK_KEY), false, "the audiobook key stays untouched");
});

test("non-audiobook media is never saved", async () => {
  const storage = createStorage();
  const page = createPage({ storage });
  const cd = { id: 5, media_type: "cd", tracks: [{ id: 1, file_hash: "x.flac" }] };
  const { manager, engine } = page.create({ track: cd.tracks[0], album: cd });
  assert.equal(manager.save(true), false);
  assert.equal(manager.save(false), false);
  engine.emit("time", 3);
  engine.emit("ended", cd.tracks[0]);
  await flushMicrotasks();
  assert.deepEqual(storage.writes, []);
});

test("getProgress reads previously persisted legacy data", () => {
  const storage = createStorage({
    [AUDIOBOOK_KEY]: JSON.stringify({ 12: { trackId: 2, position: 321.5, updatedAt: 1 } }),
    [PLAYLIST_KEY]: JSON.stringify({ 7: { sourceCdId: 12, trackId: 203, position: 40, updatedAt: 1 } }),
  });
  const page = createPage({ storage });
  const { manager } = page.create();
  const book = manager.getProgress(audiobook);
  assert.equal(book.track.id, 2);
  assert.equal(book.position, 321.5);
  assert.equal("sourceCd" in book, false);

  const list = manager.getProgress(playlist);
  assert.equal(list.track.id, 203);
  assert.equal(list.position, 40);
  assert.equal(list.sourceCd.id, 12);
});

test("getProgress rejects stale or malformed entries", () => {
  const otherTrack = { id: 204, title: "Other", file_hash: "aa04.m4b" };
  const storage = createStorage({
    [AUDIOBOOK_KEY]: JSON.stringify({
      12: { trackId: 999, position: 5 },
      13: { trackId: 1, position: -2 },
      14: { trackId: 1 },
      15: 5,
    }),
    [PLAYLIST_KEY]: JSON.stringify({
      7: { sourceCdId: 99, trackId: 201, position: 5 },
      8: { sourceCdId: 12, trackId: 204, position: 5 },
    }),
  });
  const page = createPage({ storage });
  const { manager } = page.create();
  assert.equal(manager.getProgress(audiobook), null, "unknown trackId");
  assert.equal(manager.getProgress({ ...audiobook, id: 13 }), null, "negative position");
  assert.equal(manager.getProgress({ ...audiobook, id: 14 }), null, "missing position");
  assert.equal(manager.getProgress({ ...audiobook, id: 15 }), null, "non-object entry");
  assert.equal(manager.getProgress(playlist), null, "sourceCd mismatch");
  // 再生可能だが playlistTrackEntries に無い曲は、対応する sourceCd が無いので復元しない。
  const listWithoutEntry = { ...playlist, tracks: [...playlist.tracks, otherTrack] };
  assert.equal(manager.getProgress({ ...listWithoutEntry, playlist_id: 8 }), null, "playlist track not in entries");
  assert.equal(manager.getProgress({ id: 12, media_type: "cd", tracks: [] }), null);
  assert.equal(manager.getProgress(null), null);
});

test("unreadable storage degrades to an empty map", () => {
  const storage = createStorage({ [AUDIOBOOK_KEY]: "{not json", [PLAYLIST_KEY]: "[1,2,3]" });
  const page = createPage({ storage });
  const { manager } = page.create();
  assert.equal(manager.getProgress(audiobook), null);
  assert.equal(manager.getProgress(playlist), null);
  assert.equal(manager.save(true), true);
});

test("a throwing setItem never surfaces from the flush", async () => {
  const failures = [];
  const storage = createStorage();
  storage.setItem = () => { throw new Error("QuotaExceededError"); };
  const page = createPage({ storage });
  const { manager, engine } = page.create({}, { diagnostics: (text) => failures.push(text) });
  engine.state.position = 11;
  manager.save(true);
  await flushMicrotasks();
  assert.ok(failures.some((text) => text.includes(AUDIOBOOK_KEY)), "the failure is reported");
  // メモリ上の進捗は残る。
  assert.equal(manager.getProgress(audiobook).position, 11);
});

test("scheduleResume applies the saved position once the duration is known", () => {
  const storage = createStorage();
  const page = createPage({ storage });
  const { manager, engine } = page.create({ position: 0, duration: 0 });
  assert.equal(manager.scheduleResume(12, 1, 250), true);
  assert.deepEqual({ ...manager.pendingResume() }, { cdId: 12, trackId: 1, position: 250 });
  assert.equal(manager.applyPendingResume(), false, "duration unknown");
  engine.state.duration = 600;
  engine.emit("duration", 600);
  assert.deepEqual(engine.calls, [250], "duration event restores the position");
  assert.equal(manager.pendingResume(), null);
  assert.equal(manager.applyPendingResume(), false, "already applied");

  assert.equal(manager.scheduleResume(12, 2, 10), true);
  engine.state.track = audiobook.tracks[1];
  engine.emit("playstate", true);
  assert.deepEqual(engine.calls, [250, 10], "playstate can apply it too");
});

test("applyPendingResume ignores a different album or track", () => {
  const page = createPage();
  const { manager, engine } = page.create({ track: audiobook.tracks[1], position: 0 });
  manager.scheduleResume(12, 1, 250);
  assert.equal(manager.applyPendingResume(), false, "track differs");
  assert.notEqual(manager.pendingResume(), null, "pending is kept for the right track");
  engine.state.track = audiobook.tracks[0];
  engine.state.album = { ...audiobook, id: 99 };
  assert.equal(manager.applyPendingResume(), false, "album differs");
  engine.state.album = audiobook;
  assert.equal(manager.applyPendingResume(), true);
  assert.deepEqual(engine.calls, [250]);
});

test("scheduleResume rejects invalid input and clearPendingResume drops it", () => {
  const page = createPage();
  const { manager } = page.create();
  assert.equal(manager.scheduleResume(12, 1, 5), true);
  assert.equal(manager.scheduleResume(12, 1, Number.NaN), false);
  assert.equal(manager.pendingResume(), null);
  assert.equal(manager.scheduleResume(null, 1, 5), false);
  assert.equal(manager.scheduleResume(12, 1, 5), true);
  assert.equal(manager.clearPendingResume(), true);
  assert.equal(manager.clearPendingResume(), false);
  assert.equal(manager.pendingResume(), null);
});

test("playstate true applies the resume, false saves (deferred)", async () => {
  const storage = createStorage();
  const page = createPage({ storage });
  const { manager, engine } = page.create({ position: 0, duration: 900 });
  manager.scheduleResume(12, 1, 100);
  engine.emit("playstate", true);
  assert.deepEqual(engine.calls, [100]);
  await flushMicrotasks();
  engine.state.position = 150;
  engine.emit("playstate", false);
  assert.deepEqual(storage.writes, [AUDIOBOOK_KEY], "paused handling does not write synchronously");
  await flushMicrotasks();
  assert.equal(storage.parse(AUDIOBOOK_KEY)["12"].position, 150);
});

test("pagehide and a hidden visibilitychange flush immediately; visible does not", async () => {
  const storage = createStorage();
  const page = createPage({ storage });
  const { engine } = page.create();
  assert.equal(page.windowListeners.get("pagehide").length, 1);
  assert.equal(page.documentListeners.get("visibilitychange").length, 1);

  engine.state.position = 300;
  page.show();
  await flushMicrotasks();
  assert.deepEqual(storage.writes, [], "becoming visible does not write");

  page.hide();
  await flushMicrotasks();
  assert.equal(storage.parse(AUDIOBOOK_KEY)["12"].position, 300);

  page.nowValue.current += 2000;
  engine.state.position = 400;
  page.pagehide();
  await flushMicrotasks();
  assert.equal(storage.parse(AUDIOBOOK_KEY)["12"].position, 400);
});

test("the saved position is clamped to the track duration", async () => {
  const storage = createStorage();
  const page = createPage({ storage });
  const { engine } = page.create({ position: 9999, duration: 600 });
  engine.emit("time", 9999);
  await flushMicrotasks();
  assert.equal(storage.parse(AUDIOBOOK_KEY)["12"].position, 600);
});

test("dispose unsubscribes, removes page listeners and keeps the last position", async () => {
  const storage = createStorage();
  const page = createPage({ storage });
  const { manager, engine } = page.create();
  for (const event of MANAGED_EVENTS) {
    assert.equal(engine.listenerCount(event), 1, `${event} is subscribed`);
  }
  engine.state.position = 55;
  manager.dispose();
  assert.deepEqual(storage.writes, [AUDIOBOOK_KEY], "dispose flushes the final position");
  assert.equal(storage.parse(AUDIOBOOK_KEY)["12"].position, 55);
  for (const event of MANAGED_EVENTS) {
    assert.equal(engine.listenerCount(event), 0, `${event} is unsubscribed`);
  }
  assert.equal(page.windowListeners.get("pagehide").length, 0);
  assert.equal(page.documentListeners.get("visibilitychange").length, 0);
  assert.equal(manager.save(true), false, "disposed managers ignore save");
  page.hide();
  manager.dispose();
  await flushMicrotasks();
  assert.equal(storage.writes.length, 1, "dispose is idempotent");
});

test("a scheduled flush suspended by dispose writes nothing afterwards", async () => {
  const storage = createStorage();
  const page = createPage({ storage });
  const { manager, engine } = page.create();
  engine.state.position = 5;
  engine.emit("time", 5);
  assert.deepEqual(storage.writes, [], "the time flush is still deferred");
  manager.dispose();
  await flushMicrotasks();
  assert.equal(storage.writes.length, 1, "only the synchronous dispose flush ran");
});

test("works without window/document/localStorage (worker-like host)", async () => {
  const page = createPage({ withDom: false, withStorage: false });
  assert.equal(page.call("AudiobookProgressManager.defaultStorage()"), null);
  const { manager, engine } = page.create();
  engine.state.position = 12;
  assert.equal(manager.save(true), true, "memory-only save succeeds");
  await flushMicrotasks();
  manager.scheduleResume(12, 1, 3);
  assert.equal(manager.applyPendingResume(), true);
  assert.equal(manager.getProgress(audiobook).position, 3);
  manager.dispose();
});
