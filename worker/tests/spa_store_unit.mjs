import assert from "node:assert/strict";
import test from "node:test";

// store.js はモジュール読み込み時に window / document / localStorage を参照しない契約なので、
// ブラウザなしで直接 import できる。ここでは最小限の DOM / localStorage スタブを入れる。
const stored = new Map();

globalThis.localStorage = {
  getItem: (key) => (stored.has(key) ? stored.get(key) : null),
  setItem: (key, value) => { stored.set(key, String(value)); },
  removeItem: (key) => { stored.delete(key); },
};
globalThis.document = {
  documentElement: {
    dataset: {},
    style: { values: new Map(), setProperty(name, value) { this.values.set(name, value); } },
  },
};

const store = await import("../../static/js/core/store.js");
const {
  LibraryStore, SettingsStore, UploadService, NotificationService,
  DATA_REVISION_KEY, DATA_MUTATED_EVENT, AUTH_CLEARED_EVENT, LIBRARY_KEYS,
} = store;

// 複数のタブで共有される localStorage と、タブごとの window (EventTarget) を模す。
function createTabs() {
  const tabs = [];
  const shared = new Map();
  const localStorage = {
    getItem: (key) => (shared.has(key) ? shared.get(key) : null),
    setItem(key, value) {
      shared.set(key, String(value));
      for (const tab of tabs) queueMicrotask(() => tab.dispatchEvent(Object.assign(new Event("storage"), { key, newValue: String(value) })));
    },
    removeItem(key) { shared.delete(key); },
  };
  function tab() {
    const events = new EventTarget();
    const win = {
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events),
      localStorage,
      CustomEvent,
    };
    tabs.push(events);
    return { win, events, storage: localStorage };
  }
  return { tab, shared };
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

// 呼び出された URL を全件記録するだけの fetch フェイク（応答は同期に返す）。
function fakeFetch(handler) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(String(url), calls.length);
  };
  fetch.calls = calls;
  return fetch;
}

// 次の呼び出しだけゲートで止めて、進行中のリクエストを作りたいときに使う。
function gatedFetch() {
  const calls = [];
  let gate = null;
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (!gate) return jsonResponse({ items: [], next_cursor: null });
    const current = gate;
    gate = null;
    await current.wait;
    return current.response;
  };
  fetch.calls = calls;
  fetch.hold = (response = jsonResponse({ items: [], next_cursor: null })) => {
    let release;
    const wait = new Promise((resolve) => { release = resolve; });
    gate = { wait, response };
    return { release };
  };
  return fetch;
}

function clock(start = 1000) {
  let value = start;
  return { now: () => value, advance: (ms) => { value += ms; } };
}

function page(ids, nextCursor) {
  return jsonResponse({ items: ids.map((id) => ({ id })), next_cursor: nextCursor });
}

test("books load follows the utils.js limit=100 cursor loop and syncs allBooks", async () => {
  const fetch = fakeFetch((url) => {
    if (url === "/api/books?limit=100") return page([1, 2], "c1");
    if (url === "/api/books?limit=100&cursor=c1") return page([3], null);
    throw new Error(`unexpected ${url}`);
  });
  const library = new LibraryStore({ fetcher: fetch });
  const result = await library.get("books");
  assert.deepEqual(result.items, [{ id: 1 }, { id: 2 }, { id: 3 }]);
  assert.deepEqual(fetch.calls.map((call) => call.url), ["/api/books?limit=100", "/api/books?limit=100&cursor=c1"]);
  assert.equal(fetch.calls[0].init.credentials, "same-origin");
  assert.deepEqual(globalThis.allBooks, [{ id: 1 }, { id: 2 }, { id: 3 }]);
});

test("paging stops only on an empty next_cursor, exactly like utils.js loadBooks", async () => {
  // 件数ではなく next_cursor の有無で終端を判断する。
  const fetch = fakeFetch((url) => (url.endsWith("cursor=c9") ? page([1], "") : page([1, 2], "c9")));
  const library = new LibraryStore({ fetcher: fetch });
  assert.deepEqual((await library.get("books")).items, [{ id: 1 }, { id: 2 }, { id: 1 }]);
  assert.equal(fetch.calls.length, 2);
});

test("a repeated page cursor aborts the loop instead of loading forever", async () => {
  const fetch = fakeFetch(() => page([1], "same"));
  const library = new LibraryStore({ fetcher: fetch });
  await assert.rejects(() => library.get("books"), /Repeated books cursor/);
  assert.equal(fetch.calls.length, 2);
});

test("a non-terminating cursor sequence fails instead of returning a partial catalogue", async () => {
  const fetch = fakeFetch((url, count) => page([count], `c${count}`));
  const library = new LibraryStore({ fetcher: fetch });
  await assert.rejects(() => library.get("books"), /maximum page count/);
  assert.equal(fetch.calls.length, 100);
  assert.deepEqual(library.snapshot().books, []);
});

test("every other resource reads its endpoint and syncs its legacy global", async () => {
  const targets = [
    ["cds", "/api/cds", "allCds"], ["series", "/api/series", "allSeries"],
    ["grandSeries", "/api/grand-series", "allGrandSeries"],
    ["storageLocations", "/api/storage-locations", "allStorageLocations"],
    ["labels", "/api/labels", "allLabels"], ["borrowers", "/api/borrowers", null],
    ["authors", "/api/authors", null], ["playlists", "/api/playlists", null],
  ];
  const fetch = fakeFetch((url) => jsonResponse([{ url }]));
  const library = new LibraryStore({ fetcher: fetch });
  for (const [key, url, global] of targets) {
    assert.deepEqual((await library.get(key)).items, [{ url }], key);
    if (global) assert.deepEqual(globalThis[global], [{ url }], global);
  }
  assert.deepEqual(fetch.calls.map((call) => call.url), targets.map(([, url]) => url));
});

test("concurrent gets share one in-flight request; a settled load is served from cache", async () => {
  const fetch = gatedFetch();
  const library = new LibraryStore({ fetcher: fetch });
  const held = fetch.hold(jsonResponse({ items: [{ id: 1 }], next_cursor: null }));
  const first = library.get("books");
  const second = library.get("books");
  const forced = library.get("books", { force: true });
  assert.equal(fetch.calls.length, 1, "force joins the same-generation request instead of duplicating it");
  held.release();
  const [a, b, c] = await Promise.all([first, second, forced]);
  assert.equal(a.items, b.items);
  assert.equal(a.items, c.items);
  const third = await library.get("books");
  assert.equal(fetch.calls.length, 1);
  assert.equal(third.fromCache, true);
});

test("a failed load does not deduplicate a later retry and keeps no poisoned cache", async () => {
  let attempts = 0;
  const fetch = fakeFetch(() => {
    attempts += 1;
    return attempts === 1 ? jsonResponse(null, 500) : jsonResponse({ items: [], next_cursor: null });
  });
  const library = new LibraryStore({ fetcher: fetch });
  await assert.rejects(() => library.get("books"), /HTTP 500/);
  assert.deepEqual((await library.get("books")).items, []);
  assert.equal(attempts, 2);
});

test("a failed refresh serves the previous data as stale instead of throwing", async () => {
  const fetch = fakeFetch((url, count) => (count === 1
    ? jsonResponse([{ id: 7 }])
    : jsonResponse(null, 503)));
  const library = new LibraryStore({ fetcher: fetch });
  await library.get("cds");
  const result = await library.get("cds", { force: true });
  assert.equal(result.stale, true);
  assert.equal(result.fromCache, true);
  assert.deepEqual(result.items, [{ id: 7 }]);
  assert.match(library.latestError.message, /HTTP 503/);
});

test("entries expire after the default 60s TTL and support a per-call maxAgeMs", async () => {
  const time = clock();
  const fetch = fakeFetch(() => jsonResponse([]));
  const library = new LibraryStore({ fetcher: fetch, now: time.now });
  assert.equal(library.ttlMs, 60_000);
  await library.get("cds");
  assert.equal(fetch.calls.length, 1);
  time.advance(59_999);
  assert.equal((await library.get("cds")).fromCache, true);
  assert.equal(fetch.calls.length, 1);
  time.advance(1);
  assert.equal((await library.get("cds")).fromCache, true, "exactly at the TTL the entry is still fresh");
  assert.equal(fetch.calls.length, 1);
  time.advance(1);
  assert.equal((await library.get("cds")).fromCache, false, "just past the TTL the entry is reloaded");
  assert.equal(fetch.calls.length, 2);
  // maxAgeMs は呼び出しごとの鮮度。直前の取得は age 0 なので既定 TTL では新しいが、
  // maxAgeMs: 0 では期限切れ扱いになり取り直し、その結果をキャッシュへ反映する。
  await library.get("cds", { maxAgeMs: 0 });
  assert.equal(fetch.calls.length, 3, "maxAgeMs narrows freshness per call");
  assert.equal((await library.get("cds")).fromCache, true, "the narrowed reload is cached again");
  assert.equal(fetch.calls.length, 3);
});

test("invalidate re-fetches only the named keys; prefetch never fetches unknown resources", async () => {
  const fetch = fakeFetch(() => jsonResponse([]));
  const library = new LibraryStore({ fetcher: fetch });
  await library.get("cds");
  await library.get("labels");
  assert.equal(fetch.calls.length, 2);
  const changes = [];
  const unsubscribe = library.subscribe((change) => changes.push(`${change.type}:${(change.keys || []).join("+")}`));
  library.invalidate(["cds", "nope"]);
  assert.equal((await library.get("labels")).fromCache, true);
  assert.equal((await library.get("cds")).fromCache, false);
  assert.equal(fetch.calls.length, 3);
  await library.prefetch(["authors"]);
  assert.equal(fetch.calls.length, 3, "prefetch skips resources that were never loaded");
  // 取得済みのリソースは prefetch で「取り直す」のではなく、キャッシュ判定に任せる。
  await library.prefetch(["labels"]);
  assert.equal(fetch.calls.length, 3);
  library.clearAll();
  assert.deepEqual(library.snapshot().cds, []);
  assert.deepEqual(library.snapshot().labels, []);
  unsubscribe();
  library.invalidate();
  assert.deepEqual(changes, ["invalidate:cds", "loaded:", "cleared:labels+cds"]);
});

test("invalidate discards a stale in-flight response instead of caching it", async () => {
  const fetch = gatedFetch();
  const library = new LibraryStore({ fetcher: fetch });
  const staleHold = fetch.hold(page([1], null));
  const stale = library.get("books");
  library.invalidate("books");
  staleHold.release();
  await assert.rejects(() => stale, /changed while loading/);
  assert.deepEqual(library.snapshot().books, []);

  const freshHold = fetch.hold(page([2], null));
  const fresh = library.get("books");
  freshHold.release();
  assert.deepEqual((await fresh).items, [{ id: 2 }]);
  assert.equal(fetch.calls.length, 2);
});

test("subscribe returns an unsubscribe that stops delivery", async () => {
  const library = new LibraryStore({ fetcher: fakeFetch(() => jsonResponse([])) });
  const seen = [];
  const unsubscribe = library.subscribe((change) => seen.push(change.key));
  await library.get("series");
  unsubscribe();
  library.invalidate("series");
  assert.deepEqual(seen, ["series"]);
});

test("storage events from another tab invalidate cached data before it is read", async () => {
  const tabs = createTabs();
  const a = tabs.tab();
  const b = tabs.tab();
  let version = 0;
  const fetch = fakeFetch(() => {
    version += 1;
    return jsonResponse({ items: [{ id: version }], next_cursor: null });
  });
  const library = new LibraryStore({ fetcher: fetch, host: a.win, storage: a.storage }).attach();
  await library.get("books");
  assert.deepEqual(library.snapshot().books, [{ id: 1 }]);
  b.storage.setItem(DATA_REVISION_KEY, "rev-1");
  await new Promise((resolve) => setImmediate(resolve));
  await library.get("books");
  assert.deepEqual(library.snapshot().books, [{ id: 2 }]);
  assert.equal(fetch.calls.length, 2);
});

test("a new revision is also noticed on read even before its storage event arrives", async () => {
  const tabs = createTabs();
  const a = tabs.tab();
  const fetch = fakeFetch(() => {
    tabs.shared.set("seen", String(fetch.calls.length));
    return jsonResponse([]);
  });
  const library = new LibraryStore({ fetcher: fetch, host: a.win, storage: a.storage }).attach();
  await library.get("labels");
  // 他タブが書き込むが、このタブの storage イベントはまだ配送されていない状態を直接作る。
  tabs.shared.set(DATA_REVISION_KEY, "rev-2");
  assert.equal((await library.get("labels")).fromCache, false);
  assert.equal(fetch.calls.length, 2);
});

test("data-mutated narrows the cache and auth-cleared purges all user data", async () => {
  const tabs = createTabs();
  const a = tabs.tab();
  const fetch = fakeFetch((url) => jsonResponse(url === "/api/cds" ? [{ id: 1 }] : [{ id: 2 }]));
  const library = new LibraryStore({ fetcher: fetch, host: a.win, storage: a.storage }).attach();
  await library.get("cds");
  await library.get("labels");
  assert.deepEqual(a.win.allCds, [{ id: 1 }]);
  assert.deepEqual(a.win.allLabels, [{ id: 2 }]);
  const changes = [];
  library.subscribe((change) => changes.push(`${change.type}:${(change.keys || []).join("+")}`));
  a.win.dispatchEvent(new CustomEvent(DATA_MUTATED_EVENT, { detail: { keys: ["cds"] } }));
  assert.deepEqual(library.snapshot().cds, []);
  assert.deepEqual(library.snapshot().labels, [{ id: 2 }], "unrelated resources stay cached");
  await library.get("cds");
  assert.deepEqual(a.win.allCds, [{ id: 1 }]);
  a.win.dispatchEvent(new CustomEvent(AUTH_CLEARED_EVENT));
  assert.deepEqual(library.snapshot().cds, []);
  assert.deepEqual(library.snapshot().labels, []);
  assert.deepEqual(a.win.allCds, [], "logout purges the synced legacy global");
  assert.deepEqual(a.win.allLabels, [], "logout purges every synced legacy global");
  assert.deepEqual(changes, ["invalidate:cds", "mutated:cds", "loaded:", "cleared:labels+cds", "auth-cleared:"]);
  // ログアウト後の purge はネットワークを叩かない。
  assert.equal(fetch.calls.length, 3);
});

test("auth-cleared discards an in-flight load instead of repopulating purged user data", async () => {
  const tabs = createTabs();
  const a = tabs.tab();
  const fetch = gatedFetch();
  const library = new LibraryStore({ fetcher: fetch, host: a.win, storage: a.storage }).attach();
  const firstHold = fetch.hold(page([1], null));
  const first = library.get("books");
  firstHold.release();
  await first;
  assert.deepEqual(a.win.allBooks, [{ id: 1 }]);

  const staleHold = fetch.hold(page([2], null));
  const stale = library.get("books", { force: true });
  a.win.dispatchEvent(new CustomEvent(AUTH_CLEARED_EVENT));
  assert.deepEqual(a.win.allBooks, []);
  staleHold.release();
  await assert.rejects(() => stale, /changed while loading/);
  assert.deepEqual(library.snapshot().books, []);
  assert.deepEqual(a.win.allBooks, [], "the late pre-logout response must not restore user data");

  const reloadHold = fetch.hold(page([3], null));
  const reload = library.get("books");
  reloadHold.release();
  assert.deepEqual((await reload).items, [{ id: 3 }], "a post-logout load is a separate generation");
  assert.equal(fetch.calls.length, 3);
});

test("dispose stops event-driven invalidation", () => {
  const tabs = createTabs();
  const a = tabs.tab();
  const library = new LibraryStore({ fetcher: fakeFetch(() => jsonResponse([])), host: a.win, storage: a.storage }).attach();
  library.dispose();
  const changes = [];
  library.subscribe((change) => changes.push(change.type));
  a.win.dispatchEvent(new CustomEvent(AUTH_CLEARED_EVENT));
  a.win.dispatchEvent(new CustomEvent(DATA_MUTATED_EVENT));
  assert.deepEqual(changes, []);
});

test("unknown resources are rejected and the namespace is complete", async () => {
  const library = new LibraryStore({ fetcher: fakeFetch(() => jsonResponse([])) });
  await assert.rejects(() => library.get("nope"), /Unknown library resource: nope/);
  assert.deepEqual([...LIBRARY_KEYS], ["books", "cds", "series", "grandSeries", "storageLocations", "labels", "borrowers", "authors", "playlists"]);
  assert.equal(globalThis.__dantalianStore.LibraryStore, LibraryStore);
});

test("SettingsStore reads defaults, validates values, persists and reflects theme/contentWidth/cardSize", () => {
  const tabs = createTabs();
  const a = tabs.tab();
  const settings = new SettingsStore({ host: a.win, storage: a.storage }).attach();
  assert.deepEqual(settings.getAll(), { theme: "system", contentWidth: 70, cardSize: "md", audioOutputMode: "system" });
  const changes = [];
  settings.subscribe((change) => changes.push(change.name));
  assert.equal(settings.set("theme", "dark"), "dark");
  assert.equal(a.storage.getItem("dantalian_theme"), "dark");
  assert.equal(document.documentElement.dataset.theme, "dark");
  assert.equal(settings.set("theme", "purple"), "system", "an invalid value falls back to the default");
  assert.equal(document.documentElement.dataset.theme, "light", "system reflects the resolved theme for CSS");
  assert.equal(document.documentElement.style.colorScheme, "light");
  a.win.matchMedia = () => ({ matches: true });
  settings.set("theme", "system");
  assert.equal(document.documentElement.dataset.theme, "dark", "system follows the host color scheme");
  assert.equal(settings.set("contentWidth", "50"), 50);
  assert.equal(a.storage.getItem("dantalian_content_width"), "50");
  assert.equal(document.documentElement.style.values.get("--content-width"), "50%");
  assert.equal(settings.contentWidth, 50);
  settings.cardSize = "sm";
  assert.equal(document.documentElement.dataset.cardSize, "sm");
  settings.audioOutputMode = "external";
  assert.equal(a.storage.getItem("dantalian_audio_output_mode"), "external");
  assert.deepEqual(changes, ["theme", "theme", "contentWidth", "cardSize", "audioOutputMode"]);
  assert.throws(() => settings.get("nope"), /Unknown setting: nope/);
});

test("SettingsStore follows settings written by another tab", async () => {
  const tabs = createTabs();
  const a = tabs.tab();
  const b = tabs.tab();
  const settings = new SettingsStore({ host: a.win, storage: a.storage }).attach();
  assert.equal(settings.theme, "system");
  const changes = [];
  settings.subscribe((change) => changes.push(change.value));
  b.storage.setItem("dantalian_theme", "dark");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settings.theme, "dark");
  assert.equal(document.documentElement.dataset.theme, "dark", "cross-tab writes update the reflected DOM");
  assert.deepEqual(changes, ["dark"]);
});

test("UploadService tracks background jobs independently of listeners and routes", () => {
  const time = clock();
  const uploads = new UploadService({ now: time.now });
  const events = [];
  const unsubscribe = uploads.subscribe((change) => events.push(change.type));
  const started = uploads.startJob({ label: "CD 1", total: 4 });
  assert.equal(started.status, "queued");
  assert.equal(uploads.hasActiveUploads(), true);
  time.advance(10);
  uploads.updateJob(started.id, { status: "running", loaded: 1 });
  assert.equal(uploads.getJob(started.id).progress, 0.25);
  uploads.updateJob(started.id, { progress: 0.5, label: "CD 1 (2/4)" });
  assert.equal(uploads.getJob(started.id).label, "CD 1 (2/4)");
  uploads.finishJob(started.id);
  const done = uploads.getJob(started.id);
  assert.equal(done.status, "success");
  assert.equal(done.progress, 1);
  assert.ok(done.finishedAt >= done.startedAt);
  assert.equal(uploads.hasActiveUploads(), false);
  const other = uploads.startJob({ label: "EPUB" });
  uploads.failJob(other.id, new Error("413 too large"));
  assert.equal(uploads.getJob(other.id).status, "failed");
  assert.equal(uploads.getJob(other.id).error, "413 too large");
  assert.equal(uploads.getJobs({ status: "failed" }).length, 1);
  // 購読解除後も追跡は続く（画面遷移やビューに依存しない）。
  unsubscribe();
  const third = uploads.startJob({ label: "Audio" });
  uploads.updateJob(third.id, { status: "running" });
  assert.equal(uploads.hasActiveUploads(), true);
  uploads.cancelJob(third.id);
  assert.equal(uploads.getJob(third.id).status, "cancelled");
  assert.deepEqual(uploads.getJobs().map((job) => job.status), ["success", "failed", "cancelled"]);
  assert.deepEqual(events, ["started", "updated", "updated", "finished", "started", "failed"]);
  assert.equal(uploads.clearFinished(), 3);
  assert.equal(uploads.hasActiveUploads(), false);
  assert.throws(() => uploads.updateJob("missing", {}), /Unknown upload job: missing/);
  uploads.startJob({ id: "dup" });
  assert.throws(() => uploads.startJob({ id: "dup" }), /already exists/);
});

test("UploadService progress is clamped and terminal jobs ignore further updates", () => {
  const uploads = new UploadService();
  const job = uploads.startJob({ total: 3 });
  uploads.updateJob(job.id, { progress: 9 });
  assert.equal(uploads.getJob(job.id).progress, 1);
  uploads.updateJob(job.id, { progress: -2 });
  assert.equal(uploads.getJob(job.id).progress, 0);
  uploads.updateJob(job.id, { loaded: 2 });
  assert.ok(Math.abs(uploads.getJob(job.id).progress - 2 / 3) < 1e-9);
  // total が分からないジョブは loaded だけ更新され、進捗は直前の値を保つ。
  const unknown = uploads.startJob({});
  uploads.updateJob(unknown.id, { progress: 0.4 });
  uploads.updateJob(unknown.id, { loaded: 5 });
  assert.equal(uploads.getJob(unknown.id).progress, 0.4);
  uploads.finishJob(job.id);
  uploads.updateJob(job.id, { status: "running", progress: 0.1 });
  assert.equal(uploads.getJob(job.id).status, "success");
  assert.equal(uploads.getJob(job.id).progress, 1);
  const finished = uploads.getJob(job.id);
  uploads.failJob(job.id, new Error("late failure"), { label: "mutated" });
  assert.deepEqual(uploads.getJob(job.id), finished, "a terminal upload is immutable");
  uploads.finishJob(job.id, { label: "mutated" });
  assert.deepEqual(uploads.getJob(job.id), finished, "finishing a terminal upload again is a no-op");
});

test("NotificationService shows, auto-dismisses and prunes banners that do not block input", () => {
  const timers = [];
  const service = new NotificationService({
    setTimer: (fn, ms) => { timers.push({ fn, ms, live: true }); return timers.length - 1; },
    clearTimer: (handle) => { timers[handle].live = false; },
    maxVisible: 2,
  });
  const seen = [];
  const unsubscribe = service.subscribe((change) => seen.push(change.type));
  const sticky = service.show({ message: "保存しました", type: "success", timeoutMs: 0 });
  assert.equal(sticky.sticky, true);
  const toast = service.show("読み込み中");
  assert.equal(toast.type, "info", "an unknown type falls back to info");
  assert.equal(timers[0].ms, 6000, "the default auto-dismiss delay applies");
  assert.equal(service.getAll().length, 2);
  // 3 件目で上限を超えると、まず自動消去中の通知が間引かれる。
  service.show("後から出た通知");
  assert.deepEqual(service.getAll().map((n) => n.message), ["保存しました", "後から出た通知"]);
  assert.equal(timers[0].live, false, "pruning cancels the pruned banner's timer");
  assert.equal(service.dismiss(toast.id), false, "an already pruned banner cannot be dismissed twice");
  // 自動消去タイマーが発火すると通知は消える。
  timers.find((timer) => timer.live && timer.ms === 6000).fn();
  assert.deepEqual(service.getAll().map((n) => n.message), ["保存しました"]);
  // sticky だけで上限に達している場合、後続の自動消去通知は間引かれる。
  service.show({ message: "2 件保存", timeoutMs: 0 });
  const toast2 = service.show("これも消える");
  assert.deepEqual(service.getAll().map((n) => n.message), ["保存しました", "2 件保存"]);
  assert.equal(service.dismiss(toast2.id), false);
  // 解除は購読と独立して動く（画面遷移しても通知は残る）。
  unsubscribe();
  assert.equal(service.dismiss(sticky.id), true);
  assert.equal(service.dismiss(sticky.id), false);
  assert.equal(service.dismissAll("error"), 0, "only the given type is dismissed");
  assert.equal(service.dismissAll(), 1);
  assert.deepEqual(service.getAll(), []);
  assert.throws(() => service.show({ message: "" }), /requires a message/);
  assert.deepEqual(seen.slice(0, 4), ["show", "show", "show", "dismiss"]);
  // 同じ id で出し直した通知には、古い自動消去タイマーを引き継がない。
  const firstReplacementTimer = timers.length;
  service.show({ id: "replace", message: "古い通知", timeoutMs: 100 });
  service.show({ id: "replace", message: "新しい通知", timeoutMs: 100 });
  assert.equal(timers[firstReplacementTimer].live, false);
  assert.equal(timers[firstReplacementTimer + 1].live, true);
  assert.deepEqual(service.getAll().map((n) => n.message), ["新しい通知"]);
  service.show({ message: "残り", timeoutMs: 100 });
  service.dispose();
  assert.equal(service.getAll().length, 0, "dispose clears every banner");
  assert.equal(timers.every((timer) => timer.live === false), true, "dispose cancels every live timer");
});
