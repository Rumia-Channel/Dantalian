import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import vm from "node:vm";

const lifecycleSource = await readFile(new URL("../../static/js/core/lifecycle.js", import.meta.url), "utf8");
const assetsSource = await readFile(new URL("../../static/js/core/assets.js", import.meta.url), "utf8");

// lifecycle.js / assets.js はブラウザの globalThis (document, URL, fetch, timer) に依存する。
// テストでは fake ブラウザ環境を組み立て、モジュールをその globalThis で評価する。
// 構文チェックは必ず vm 側で行うため、ブラウザ専用の API を誤ってトップレベルで
// 呼んでもここで即座に分かる。
async function loadModule(t, source, { name, setup = {} } = {}) {
  const sandbox = buildSandbox(setup);
  const context = vm.createContext(sandbox);
  const module = new vm.SourceTextModule(source, { context, identifier: name });
  await module.link(() => {});
  await module.evaluate();
  t.after(() => sandbox.__timers.clear());
  return { exports: module.namespace, sandbox };
}

// assets.js の importModule() は Node の ESM ローダーを通す必要があるため、
// vm ではなく実モジュールとして、fake ブラウザ globalThis を一時的に差し替えて読み込む。
const IMPORT_MODULE_BASELINE = {
  document: globalThis.document,
  location: globalThis.location,
  DANTALIAN_ASSET_VERSION: globalThis.DANTALIAN_ASSET_VERSION,
  DANTALIAN_ASSET_CACHE_KEY: globalThis.DANTALIAN_ASSET_CACHE_KEY,
};

async function loadRealAssetsModule(t, setup = {}) {
  // getAssetVersion() は呼び出し時点の globalThis を読む。
  // アサーション中もバージョンが有効なよう、復元はテスト終了時に行う。
  const previous = { ...IMPORT_MODULE_BASELINE };
  t.after(() => {
    globalThis.document = previous.document;
    globalThis.location = previous.location;
    globalThis.DANTALIAN_ASSET_VERSION = previous.DANTALIAN_ASSET_VERSION;
    globalThis.DANTALIAN_ASSET_CACHE_KEY = previous.DANTALIAN_ASSET_CACHE_KEY;
  });
  globalThis.document = setup.document;
  globalThis.location = setup.location;
  globalThis.DANTALIAN_ASSET_VERSION = setup.DANTALIAN_ASSET_VERSION;
  globalThis.DANTALIAN_ASSET_CACHE_KEY = setup.DANTALIAN_ASSET_CACHE_KEY;
  // キャッシュバスタが URL ごとに変わるので、毎回クエリを変えて評価し直す。
  const url = new URL("../../static/js/core/assets.js", import.meta.url);
  url.search = `?test=${encodeURIComponent(`${Date.now()}-${Math.random()}`)}`;
  const exports = await import(url.href);
  t.after(() => exports.__resetAssetCache());
  return exports;
}

function buildSandbox(windowGlobals = {}) {
  const timers = new Map();
  const revoked = [];
  const created = [];
  let nextTimerId = 1;

  // Node の setTimeout(handler, delay, ...args) と同じく引数を handler へ渡す。
  // 実際のタイマー同様、一度発火したタイマーは Map から消えない (clear で消す)。
  const record = (kind) => (handler, delay, ...args) => {
    const id = nextTimerId++;
    timers.set(id, { kind, handler, delay, args, fired: 0 });
    return id;
  };

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    AbortController,
    AbortSignal,
    DOMException,
    URL: {
      createObjectURL(blob) {
        const url = `blob:fake/${created.length + 1}-${String(blob && blob.name ? blob.name : "blob")}`;
        created.push(url);
        return url;
      },
      revokeObjectURL(url) {
        revoked.push(url);
      },
    },
    setTimeout: record("timeout"),
    setInterval: record("interval"),
    clearTimeout(id) {
      timers.delete(id);
    },
    clearInterval(id) {
      timers.delete(id);
    },
    fetch: async (...args) => ({ ok: true, args }),
    Event: globalThis.Event,
    Promise,
    Map,
    Set,
    WeakMap,
    JSON,
    Math,
    Object,
    Array,
    Error,
    TypeError,
    Number,
    String,
    Boolean,
    Symbol,
    Reflect,
    ...windowGlobals,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.__timers = timers;
  sandbox.__revoked = revoked;
  sandbox.__created = created;
  return sandbox;
}

function collectEvents(target) {
  const events = { abort: 0, click: 0 };
  target.addEventListener("abort", () => { events.abort += 1; });
  return events;
}

// ---------------------------------------------------------------------------
// RouteScope: signal / isActive
// ---------------------------------------------------------------------------

test("RouteScope exposes an AbortSignal and isActive until disposed", async (t) => {
  const { exports } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  const scope = new exports.RouteScope({ name: "home" });
  assert.equal(scope.name, "home");
  assert.ok(scope.signal instanceof AbortSignal);
  assert.equal(scope.signal.aborted, false);
  assert.equal(scope.isActive(), true);

  assert.equal(scope.dispose(), true);
  assert.equal(scope.signal.aborted, true);
  assert.equal(scope.isActive(), false);
});

test("RouteScope.dispose is idempotent and only aborts once", async (t) => {
  const { exports } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  const scope = new exports.RouteScope();
  const events = collectEvents(scope.signal);
  assert.equal(scope.dispose(), true);
  assert.equal(events.abort, 1);
  assert.equal(scope.dispose(), false);
  assert.equal(scope.dispose(), false);
  assert.equal(events.abort, 1);
});

test("RouteScope linked to a parent signal disposes when the parent aborts", async (t) => {
  const { exports } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  const parent = new AbortController();
  const child = new exports.RouteScope({ signal: parent.signal });
  const disposed = [];
  child.track(() => disposed.push("child"));
  parent.abort();
  assert.equal(child.isActive(), false);
  assert.equal(child.signal.aborted, true);
  assert.deepEqual(disposed, ["child"]);
});

test("RouteScope created from an already-aborted parent is disposed immediately", async (t) => {
  const { exports } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  const parent = new AbortController();
  parent.abort();
  const child = new exports.RouteScope({ signal: parent.signal });
  assert.equal(child.isActive(), false);
  assert.equal(child.signal.aborted, true);
});

// ---------------------------------------------------------------------------
// RouteScope: event listeners
// ---------------------------------------------------------------------------

test("RouteScope.on removes listeners on dispose and can be undone individually", async (t) => {
  const { exports } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  const scope = new exports.RouteScope();
  const target = new EventTarget();
  let onClicks = 0;
  let keptClicks = 0;
  const off = scope.on(target, "click", () => { onClicks += 1; });
  scope.on(target, "click", () => { keptClicks += 1; });

  target.dispatchEvent(new Event("click"));
  assert.equal(onClicks, 1);
  assert.equal(keptClicks, 1);

  off();
  target.dispatchEvent(new Event("click"));
  assert.equal(onClicks, 1, "manually removed listener must not fire");
  assert.equal(keptClicks, 2);

  scope.dispose();
  target.dispatchEvent(new Event("click"));
  assert.equal(onClicks, 1);
  assert.equal(keptClicks, 2, "listener must be removed by dispose");
  assert.equal(off(), undefined, "second off() is a no-op");
});

test("RouteScope.on validates its arguments", async (t) => {
  const { exports } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  const scope = new exports.RouteScope();
  assert.throws(() => scope.on({}, "click", () => {}), TypeError);
  assert.throws(() => scope.on(new EventTarget(), "", () => {}), TypeError);
  assert.throws(() => scope.on(new EventTarget(), "click", null), TypeError);
});

test("RouteScope.on after dispose returns a no-op", async (t) => {
  const { exports } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  const scope = new exports.RouteScope();
  scope.dispose();
  const target = new EventTarget();
  let clicks = 0;
  const off = scope.on(target, "click", () => { clicks += 1; });
  target.dispatchEvent(new Event("click"));
  assert.equal(clicks, 0);
  assert.equal(off(), undefined);
});

// ---------------------------------------------------------------------------
// RouteScope: timers
// ---------------------------------------------------------------------------

test("RouteScope.timeout and interval are cleared on dispose", async (t) => {
  const { exports, sandbox } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  const scope = new exports.RouteScope();
  const timeout = scope.timeout(() => {}, 10);
  const interval = scope.interval(() => {}, 10);
  assert.equal(sandbox.__timers.size, 2);
  scope.dispose();
  assert.equal(sandbox.__timers.size, 0);
  assert.equal(timeout !== null && timeout !== undefined, true);
  assert.equal(interval !== null && interval !== undefined, true);
});

test("RouteScope.timeout forwards args, fires once and drops itself from the tracked set", async (t) => {
  const { exports, sandbox } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  const scope = new exports.RouteScope();
  const calls = [];
  const id = scope.timeout((a, b) => calls.push([a, b]), 5, "x", "y");
  assert.equal(sandbox.__timers.size, 1);
  const entry = sandbox.__timers.get(id);
  assert.equal(entry.delay, 5);
  entry.fired += 1;
  entry.handler();
  assert.deepEqual(calls, [["x", "y"]]);
  assert.equal(scope._timeouts.size, 0, "fired timeout is no longer tracked by the scope");
  scope.dispose();
  assert.equal(sandbox.__timers.has(id), true, "dispose does not clear an already-fired handle");
});

test("RouteScope.interval keeps firing and is cleared exactly once on dispose", async (t) => {
  const { exports, sandbox } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  const scope = new exports.RouteScope();
  let ticks = 0;
  const id = scope.interval(() => { ticks += 1; }, 10);
  assert.equal(sandbox.__timers.get(id).kind, "interval");
  for (let i = 0; i < 3; i += 1) sandbox.__timers.get(id).handler();
  assert.equal(ticks, 3);
  scope.dispose();
  assert.equal(sandbox.__timers.has(id), false);
  assert.equal(scope._intervals.size, 0);
});

test("RouteScope returns null for timers registered after dispose", async (t) => {
  const { exports } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  const scope = new exports.RouteScope();
  scope.dispose();
  assert.equal(scope.timeout(() => {}, 1), null);
  assert.equal(scope.interval(() => {}, 1), null);
});

// ---------------------------------------------------------------------------
// RouteScope: observers / track
// ---------------------------------------------------------------------------

test("RouteScope.observe disconnects the observer on dispose", async (t) => {
  const { exports } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  const scope = new exports.RouteScope();
  const observer = { disconnected: 0, disconnect() { this.disconnected += 1; } };
  const off = scope.observe(observer);
  scope.dispose();
  assert.equal(observer.disconnected, 1);
  off();
  assert.equal(observer.disconnected, 1, "off() after dispose must not disconnect twice");
  assert.throws(() => scope.observe({}), TypeError);
});

test("RouteScope.observe disconnects immediately when registered on a disposed scope", async (t) => {
  const { exports } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  const scope = new exports.RouteScope();
  scope.dispose();
  const observer = { disconnected: 0, disconnect() { this.disconnected += 1; } };
  scope.observe(observer);
  assert.equal(observer.disconnected, 1);
});

test("RouteScope.track runs cleanups in LIFO order exactly once", async (t) => {
  const { exports } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  const scope = new exports.RouteScope();
  const order = [];
  scope.track(() => order.push("first"));
  const cancel = scope.track(() => order.push("cancelled"));
  scope.track(() => order.push("third"));
  cancel();
  assert.deepEqual(order, ["cancelled"]);
  scope.dispose();
  assert.deepEqual(order, ["cancelled", "third", "first"]);
  scope.dispose();
  assert.deepEqual(order, ["cancelled", "third", "first"]);
});

test("RouteScope.track runs immediately on a disposed scope and survives throwing cleanups", async (t) => {
  const { exports } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  const scope = new exports.RouteScope();
  scope.track(() => { throw new Error("boom"); });
  let ran = 0;
  scope.track(() => { ran += 1; });
  scope.dispose();
  assert.equal(ran, 1);
  assert.equal(scope.dispose(), false);

  let late = 0;
  scope.track(() => { late += 1; });
  assert.equal(late, 1);
  assert.throws(() => scope.track(null), TypeError);
});

// ---------------------------------------------------------------------------
// RouteScope: object URLs
// ---------------------------------------------------------------------------

test("RouteScope.createObjectUrl URLs are revoked on dispose", async (t) => {
  const { exports, sandbox } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  const scope = new exports.RouteScope();
  const a = scope.createObjectUrl({ name: "a.mp3" });
  const b = scope.createObjectUrl({ name: "b.mp3" });
  assert.notEqual(a, b);
  assert.deepEqual(sandbox.__revoked, []);

  assert.equal(scope.revokeObjectUrl(a), true);
  assert.deepEqual(sandbox.__revoked, [a]);
  assert.equal(scope.revokeObjectUrl(a), false, "double revoke is refused");

  scope.dispose();
  assert.deepEqual(sandbox.__revoked, [a, b]);
  assert.throws(() => scope.createObjectUrl({}), /disposed/);
});

// ---------------------------------------------------------------------------
// RouteScope: fetch
// ---------------------------------------------------------------------------

test("RouteScope.fetch passes its own signal and aborts with the scope", async (t) => {
  const { exports, sandbox } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  const calls = [];
  sandbox.fetch = (input, init) => {
    calls.push({ input, init });
    return new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    });
  };
  const scope = new exports.RouteScope();
  const pending = scope.fetch("/api/book", { method: "GET" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.signal, scope.signal);
  assert.equal(calls[0].init.method, "GET");
  assert.equal("persist" in calls[0].init, false, "persist must not leak into fetch init");
  scope.dispose();
  await assert.rejects(pending, (error) => error.name === "AbortError");
});

test("RouteScope.fetch honouring persist does not receive a signal", async (t) => {
  const { exports, sandbox } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  const calls = [];
  sandbox.fetch = async (input, init) => {
    calls.push({ input, init });
    return { ok: true };
  };
  const scope = new exports.RouteScope();
  await scope.fetch("/api/health", { persist: true });
  assert.equal(calls.length, 1);
  assert.equal("signal" in calls[0].init, false);
  scope.dispose();
  assert.equal(scope._objectUrls.size, 0);
});

test("RouteScope.fetch combines caller and scope signals", async (t) => {
  const { exports, sandbox } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  const calls = [];
  sandbox.fetch = async (input, init) => {
    calls.push(init);
    return { ok: true };
  };
  const scope = new exports.RouteScope();
  const external = new AbortController();
  await scope.fetch("/api/x", { signal: external.signal });
  assert.notEqual(calls[0].signal, scope.signal, "caller signal must be merged");
  assert.equal(calls[0].signal.aborted, false);
  scope.dispose();
  assert.equal(calls[0].signal.aborted, true);
});

test("RouteScope.fetch rejects immediately after dispose", async (t) => {
  const { exports } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  const scope = new exports.RouteScope();
  scope.dispose();
  await assert.rejects(scope.fetch("/api/x"), (error) => error.name === "AbortError");
});

// ---------------------------------------------------------------------------
// RouteScope: guard
// ---------------------------------------------------------------------------

test("RouteScope.guard forwards arguments until the scope is disposed", async (t) => {
  const { exports } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  const scope = new exports.RouteScope();
  const receiver = { prefix: "p" };
  const guarded = scope.guard(function guardedFn(a, b) {
    return `${this.prefix}:${a}-${b}`;
  });
  assert.equal(guarded.call(receiver, 1, 2), "p:1-2");
  scope.dispose();
  assert.equal(guarded.call(receiver, 3, 4), undefined);
  assert.throws(() => scope.guard("nope"), TypeError);
});

// ---------------------------------------------------------------------------
// assets.js
// ---------------------------------------------------------------------------

function fakeDocument() {
  const head = {
    children: [],
    appendChild(node) {
      this.children.push(node);
      node.parentNode = this;
      return node;
    },
    removeChild(node) {
      const index = this.children.indexOf(node);
      if (index >= 0) this.children.splice(index, 1);
      node.parentNode = null;
      return node;
    },
  };
  const created = [];
  // 実 DOM の HTMLElement と同じく、onload / onerror はイベントリスナーの別名として扱う。
  function createElementNode(tag) {
    const node = {
      tagName: String(tag).toUpperCase(),
      dataset: {},
      parentNode: null,
      listeners: {},
      addEventListener(type, fn) {
        (this.listeners[type] ||= []).push(fn);
      },
      removeEventListener(type, fn) {
        this.listeners[type] = (this.listeners[type] || []).filter((item) => item !== fn);
      },
      dispatch(type) {
        for (const fn of (this.listeners[type] || []).slice()) fn({ type });
      },
      remove() {
        if (this.parentNode) this.parentNode.removeChild(this);
      },
      getAttribute(name) {
        return this[name] ?? null;
      },
    };
    for (const type of ["load", "error"]) {
      Object.defineProperty(node, `on${type}`, {
        enumerable: true,
        get() {
          return (this.listeners[type] || [])[0] || null;
        },
        set(handler) {
          this.removeEventListener(type, this[`on${type}`]);
          if (typeof handler === "function") this.addEventListener(type, handler);
        },
      });
    }
    return node;
  }
  const document = {
    head,
    createElement(tag) {
      const node = createElementNode(tag);
      created.push(node);
      return node;
    },
    existingLinks: [],
    existingScripts: [],
    querySelectorAll(selector) {
      if (selector.includes("stylesheet")) return this.existingLinks;
      if (selector.includes("script")) return this.existingScripts;
      return [];
    },
  };
  document.created = created;
  return document;
}

test("getAssetVersion prefers DANTALIAN_ASSET_VERSION then DANTALIAN_ASSET_CACHE_KEY", async (t) => {
  const { exports, sandbox } = await loadModule(t, assetsSource, { name: "assets.js" });
  assert.equal(exports.getAssetVersion(), "");
  sandbox.DANTALIAN_ASSET_CACHE_KEY = "cache-1";
  assert.equal(exports.getAssetVersion(), "cache-1");
  sandbox.DANTALIAN_ASSET_VERSION = "version-1";
  assert.equal(exports.getAssetVersion(), "version-1");
  sandbox.DANTALIAN_ASSET_VERSION = "   ";
  assert.equal(exports.getAssetVersion(), "cache-1");
  sandbox.DANTALIAN_ASSET_VERSION = "ASSET_VERSION";
  assert.equal(exports.getAssetVersion(), "cache-1", "unreplaced placeholder is ignored");
});

test("versionedUrl appends, replaces and preserves query/hash", async (t) => {
  const { exports, sandbox } = await loadModule(t, assetsSource, { name: "assets.js" });
  assert.equal(exports.versionedUrl("/js/core/store.js"), "/js/core/store.js");
  assert.equal(exports.versionedUrl(""), "");

  sandbox.DANTALIAN_ASSET_VERSION = "abc123";
  assert.equal(exports.versionedUrl("/js/core/store.js"), "/js/core/store.js?v=abc123");
  assert.equal(exports.versionedUrl("/js/core/store.js?v=old"), "/js/core/store.js?v=abc123");
  assert.equal(exports.versionedUrl("/js/x.js?v=1&v=2"), "/js/x.js?v=abc123");
  assert.equal(exports.versionedUrl("/js/x.js?a=1&b=2"), "/js/x.js?a=1&b=2&v=abc123");
  assert.equal(exports.versionedUrl("/js/x.js?a=1#section"), "/js/x.js?a=1&v=abc123#section");
  assert.equal(exports.versionedUrl("/js/x.js#frag"), "/js/x.js?v=abc123#frag");
  assert.equal(exports.versionedUrl("/js/x.js?v=old#frag"), "/js/x.js?v=abc123#frag");
});

test("loadStyle injects a versioned <link> once and dedupes concurrent calls", async (t) => {
  const document = fakeDocument();
  const { exports, sandbox } = await loadModule(t, assetsSource, {
    name: "assets.js",
    setup: { document, DANTALIAN_ASSET_VERSION: "v9" },
  });
  const first = exports.loadStyle("/css/core.css");
  const second = exports.loadStyle("/css/core.css");
  assert.equal(document.created.length, 1, "only one <link> is created");
  assert.equal(document.created[0].rel, "stylesheet");
  assert.equal(document.created[0].href, "/css/core.css?v=v9");
  assert.equal(sandbox.document.head.children.length, 1);

  document.created[0].dispatch("load");
  await Promise.all([first, second]);
  assert.equal(document.created[0].dataset.loaded, "true");

  await exports.loadStyle("/css/core.css");
  assert.equal(document.created.length, 1, "resolved styles are not re-loaded");
});

test("loadStyle rejects and retries after a failed load", async (t) => {
  const document = fakeDocument();
  const { exports } = await loadModule(t, assetsSource, {
    name: "assets.js",
    setup: { document, DANTALIAN_ASSET_VERSION: "v9" },
  });
  const pending = exports.loadStyle("/css/broken.css");
  document.created[0].dispatch("error");
  await assert.rejects(pending, /failed to load/);
  assert.equal(document.created[0].dataset.dantalianAsset, "/css/broken.css?v=v9");

  const retry = exports.loadStyle("/css/broken.css");
  assert.equal(document.created.length, 2, "failed load is retried");
  document.created[1].dispatch("load");
  await retry;
});

test("loadStyle reuses an existing <link> instead of creating a duplicate", async (t) => {
  const document = fakeDocument();
  const existing = document.createElement("link");
  existing.rel = "stylesheet";
  existing.href = "/css/existing.css?v=v9";
  document.existingLinks.push(existing);
  const { exports } = await loadModule(t, assetsSource, {
    name: "assets.js",
    setup: { document, DANTALIAN_ASSET_VERSION: "v9" },
  });
  const pending = exports.loadStyle("/css/existing.css");
  assert.equal(document.created.length, 1, "no new <link> created");
  existing.dispatch("load");
  await pending;
  assert.equal(existing.dataset.loaded, "true");
});

test("loadStyles injects each unique path once and resolves when all are loaded", async (t) => {
  const document = fakeDocument();
  const { exports } = await loadModule(t, assetsSource, {
    name: "assets.js",
    setup: { document, DANTALIAN_ASSET_VERSION: "v1" },
  });
  const pending = exports.loadStyles(["/css/a.css", "/css/b.css", "/css/a.css"]);
  assert.equal(document.created.length, 2);
  for (const node of document.created) node.dispatch("load");
  await pending;
  await exports.loadStyles([]);
});

test("loadClassicScript injects a versioned <script> once and dedupes", async (t) => {
  const document = fakeDocument();
  const { exports } = await loadModule(t, assetsSource, {
    name: "assets.js",
    setup: { document, DANTALIAN_ASSET_VERSION: "v2" },
  });
  const a = exports.loadClassicScript("/js/legacy.js");
  const b = exports.loadClassicScript("/js/legacy.js");
  assert.equal(document.created.length, 1);
  assert.equal(document.created[0].tagName, "SCRIPT");
  assert.equal(document.created[0].src, "/js/legacy.js?v=v2");
  assert.equal(document.created[0].async, false);
  document.created[0].dispatch("load");
  await Promise.all([a, b]);
  await exports.loadClassicScript("/js/legacy.js");
  assert.equal(document.created.length, 1);
});

test("loadClassicScript reuses already-loaded scripts and rejects on error", async (t) => {
  const document = fakeDocument();
  const loaded = document.createElement("script");
  loaded.src = "/js/already.js?v=v3";
  loaded.dataset.loaded = "true";
  document.existingScripts.push(loaded);
  const { exports } = await loadModule(t, assetsSource, {
    name: "assets.js",
    setup: { document, DANTALIAN_ASSET_VERSION: "v3" },
  });
  await exports.loadClassicScript("/js/already.js");
  assert.equal(document.created.length, 1, "existing script is reused without injection");

  const failing = exports.loadClassicScript("/js/missing.js");
  document.created[1].dispatch("error");
  await assert.rejects(failing, /failed to load/);
});

// importModule は実 ESM ローダーを通すので、一時ディレクトリに実モジュールを置いて検証する。
async function moduleFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "dantalian-spa-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return {
    directory,
    // ESM ローダーに渡せるよう file:// URL で返す (Windows のドライブレター対策)。
    async write(name, source) {
      const path = join(directory, name);
      await writeFile(path, source, "utf8");
      return pathToFileURL(path).href;
    },
  };
}

test("importModule imports the versioned URL and caches successful imports", async (t) => {
  const fixture = await moduleFixture(t);
  const counterModule = await fixture.write(
    "counter.mjs",
    "export const loadedAt = (globalThis.__dantalianImportCount = (globalThis.__dantalianImportCount || 0) + 1);\n",
  );
  const assets = await loadRealAssetsModule(t, { DANTALIAN_ASSET_VERSION: "v4" });
  assert.equal(assets.versionedUrl(counterModule), `${counterModule}?v=v4`);
  await assert.rejects(assets.importModule(""), TypeError);
  await assert.rejects(assets.importModule(null), TypeError);

  globalThis.__dantalianImportCount = 0;
  t.after(() => { delete globalThis.__dantalianImportCount; });
  const [first, second] = await Promise.all([
    assets.importModule(counterModule),
    assets.importModule(counterModule),
  ]);
  const third = await assets.importModule(counterModule);
  assert.equal(first.loadedAt, 1);
  assert.equal(second, first, "concurrent imports share one module instance");
  assert.equal(third, first, "successful imports are cached");
  assert.equal(globalThis.__dantalianImportCount, 1, "module body evaluated exactly once");

  // バージョンが変われば別 URL として再取得される。
  const otherVersion = await loadRealAssetsModule(t, { DANTALIAN_ASSET_VERSION: "v5" });
  const reimported = await otherVersion.importModule(counterModule);
  assert.notEqual(reimported, first);
  assert.equal(globalThis.__dantalianImportCount, 2);
});

test("importModule rejects missing paths and does not cache failures", async (t) => {
  const fixture = await moduleFixture(t);
  const brokenModule = await fixture.write("broken.mjs", "export const = ;\n");
  const assets = await loadRealAssetsModule(t, { DANTALIAN_ASSET_VERSION: "v4" });

  const missing = pathToFileURL(join(fixture.directory, "missing.mjs")).href;
  await assert.rejects(assets.importModule(missing), (error) => error.code === "ERR_MODULE_NOT_FOUND");
  await assert.rejects(assets.importModule(missing), (error) => error.code === "ERR_MODULE_NOT_FOUND");

  await assert.rejects(assets.importModule(brokenModule), SyntaxError);
  await assert.rejects(assets.importModule(brokenModule), SyntaxError, "failed modules are retried, not cached");
});

test("assets module exports are stable and side-effect free at import time", async (t) => {
  const document = fakeDocument();
  const { exports } = await loadModule(t, assetsSource, {
    name: "assets.js",
    setup: { document, DANTALIAN_ASSET_VERSION: "v5" },
  });
  assert.deepEqual(
    Object.keys(exports).sort(),
    ["__resetAssetCache", "default", "getAssetVersion", "importModule", "loadClassicScript", "loadStyle", "loadStyles", "versionedUrl"],
  );
  assert.equal(document.created.length, 0, "importing assets.js must not touch the DOM");
  assert.equal(typeof exports.default.versionedUrl, "function");
  exports.__resetAssetCache();
});

test("lifecycle module exports RouteScope as both named and default", async (t) => {
  const { exports } = await loadModule(t, lifecycleSource, { name: "lifecycle.js" });
  assert.equal(typeof exports.RouteScope, "function");
  assert.equal(exports.default, exports.RouteScope);
  assert.equal(typeof exports.lifecycleAbortError, "function");
  const error = exports.lifecycleAbortError();
  assert.equal(error.name, "AbortError");
});
