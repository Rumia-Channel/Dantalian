// Managed Embedded リーダーアダプターの単体テスト。
//
// 対象は static/js/reader/managed-embedded-adapter.js。Bibi 配布物のホスト
// クライアント (/vendor/bibi/and/managed-host.mjs) はフェイクに差し替え、
// アダプター側の責務 (iframe ライフサイクル・解決結果の受け渡し・close/dispose
// の世代管理) だけを検証する。
//
//   node --test worker/tests/reader_managed_embedded_unit.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { ManagedEmbeddedBibiAdapter, MANAGED_NAVIGATION_PATHS } from "../../static/js/reader/managed-embedded-adapter.js";
import { describeReaderOpenError } from "../../static/js/pages/reader.js";

const require = createRequire(import.meta.url);
const ReaderLaunch = require("../../static/js/reader-launch.js");

const LAUNCH_URL = "/vendor/bibi/dantalian.html?book=1&book-key=k&content-hash=h";
const IDENTITY = { bookKey: "book:1", contentHash: "hash-1" };

// 最小限の DOM フェイク。iframe は className・属性・remove だけ使う。
function fakeElement(tag) {
  return {
    tagName: tag.toUpperCase(),
    className: "",
    attributes: new Map(),
    children: [],
    removed: false,
    ownerDocument: null,
    setAttribute(name, value) { this.attributes.set(name, String(value)); },
    appendChild(child) { this.children.push(child); child.ownerDocument = this.ownerDocument; return child; },
    remove() { this.removed = true; },
  };
}

function fakeMount() {
  const doc = { defaultView: {} };
  const mount = fakeElement("div");
  mount.ownerDocument = {
    ...doc,
    createElement: (tag) => {
      const el = fakeElement(tag);
      el.ownerDocument = mount.ownerDocument;
      return el;
    },
  };
  return mount;
}

// ManagedBibiHost のフェイク。コンストラクタ引数とメソッド呼び出しを記録する。
function fakeClientModule(behavior = {}) {
  const instances = [];
  class ManagedBibiHost {
    constructor(frame, options) {
      this.frame = frame;
      this.options = options;
      this.opened = null;
      this.prepareCloseCalls = 0;
      this.disposed = false;
      this.state = null;
      instances.push(this);
    }
    open(url, identity) {
      this.opened = { url, identity };
      if (behavior.openError) {
        if (behavior.openErrorState) this.state = behavior.openErrorState;
        return Promise.reject(behavior.openError);
      }
      // 実クライアント同様、dispose で保留中の open は READER_DISPOSED に倒れる。
      return new Promise((resolve, reject) => {
        this._rejectOpen = reject;
        if (!behavior.openNever) resolve({ status: "ready" });
      });
    }
    async prepareClose() {
      this.prepareCloseCalls += 1;
      if (behavior.closeNever) return new Promise(() => {});
      return { closed: true, position: null };
    }
    getState() { return this.state || { status: "ready", operable: true }; }
    dispose() {
      this.disposed = true;
      if (this._rejectOpen) {
        this._rejectOpen(Object.assign(new Error("disposed"), { code: "READER_DISPOSED" }));
        this._rejectOpen = null;
      }
    }
  }
  return { ManagedBibiHost, instances };
}

function makeAdapter({ clientModule, resolveBook, acceptNavigation, closeDeadlineMs } = {}) {
  const mount = fakeMount();
  const adapter = new ManagedEmbeddedBibiAdapter({
    mount,
    resolveBook: resolveBook || (async () => ({ url: LAUNCH_URL, identity: IDENTITY })),
    acceptNavigation,
    closeDeadlineMs,
    importClient: async () => clientModule,
  });
  return { adapter, mount };
}

const VALID_REQUEST = { kind: "book", bookId: "1", returnTo: "/books/" };

test("constructor requires a mount element and a resolveBook function", () => {
  assert.throws(() => new ManagedEmbeddedBibiAdapter({}), TypeError);
  assert.throws(() => new ManagedEmbeddedBibiAdapter({ mount: {} }), TypeError);
  assert.throws(() => new ManagedEmbeddedBibiAdapter({ resolveBook: async () => null }), TypeError);
});

test("capabilities advertise the managed embedded mode with audio preservation", () => {
  const { adapter } = makeAdapter({ clientModule: fakeClientModule() });
  assert.equal(adapter.capabilities.mode, "managed-embedded");
  assert.equal(adapter.capabilities.embedded, true);
  assert.equal(adapter.capabilities.preservesAudio, true);
  assert.equal(adapter.capabilities.canClose, true);
});

test("open resolves the book, mounts the iframe and opens the client with url and identity", async () => {
  const clientModule = fakeClientModule();
  const seen = [];
  const { adapter, mount } = makeAdapter({
    clientModule,
    resolveBook: async (request) => {
      seen.push(request);
      return { url: LAUNCH_URL, identity: IDENTITY };
    },
  });
  const state = await adapter.open(VALID_REQUEST);

  assert.equal(seen.length, 1, "resolveBook is called once");
  assert.equal(seen[0].kind, "book");
  assert.equal(seen[0].returnTo, "/books/");
  assert.equal(mount.children.length, 1, "the iframe is mounted");
  assert.equal(mount.children[0].tagName, "IFRAME");
  assert.equal(clientModule.instances.length, 1);
  const client = clientModule.instances[0];
  assert.deepEqual(client.opened, { url: LAUNCH_URL, identity: IDENTITY });
  assert.deepEqual(client.options.navigationPaths, [...MANAGED_NAVIGATION_PATHS]);
  assert.equal(state.status, "open");
  assert.equal(state.mode, "managed-embedded");
});

test("open wires the host navigation acceptance callback only when provided", async () => {
  const withNav = fakeClientModule();
  const accept = async () => true;
  const a1 = makeAdapter({ clientModule: withNav, acceptNavigation: accept });
  await a1.adapter.open(VALID_REQUEST);
  assert.equal(typeof withNav.instances[0].options.onNavigate, "function", "acceptance is wired");

  const withoutNav = fakeClientModule();
  const a2 = makeAdapter({ clientModule: withoutNav });
  await a2.adapter.open(VALID_REQUEST);
  assert.equal(withoutNav.instances[0].options.onNavigate, undefined, "capability stays off without a callback");
});

test("open drops the iframe and client when the client open fails", async () => {
  const clientModule = fakeClientModule({ openError: new Error("handshake timeout") });
  const { adapter, mount } = makeAdapter({ clientModule });
  await assert.rejects(adapter.open(VALID_REQUEST), /handshake timeout/);
  assert.equal(adapter.status, "error");
  assert.equal(mount.children[0].removed, true, "the iframe is removed");
  assert.equal(clientModule.instances[0].disposed, true, "the client is disposed");
  assert.equal(adapter.client, null);
});

test("open surfaces the Bibi reader error reason instead of the generic message", async () => {
  const clientModule = fakeClientModule({
    openError: Object.assign(new Error("The book could not be opened."), { code: "LOAD_FAILED" }),
    openErrorState: {
      status: "error",
      operable: false,
      error: { code: "LOAD_FAILED", message: "Failed to open the book (Data Invalid)" },
    },
  });
  const { adapter } = makeAdapter({ clientModule });
  await assert.rejects(adapter.open(VALID_REQUEST), (error) => {
    assert.equal(error.message, "Failed to open the book (Data Invalid)");
    assert.equal(error.code, "LOAD_FAILED");
    assert.deepEqual(error.readerError, {
      code: "LOAD_FAILED",
      message: "Failed to open the book (Data Invalid)",
    });
    return true;
  });
  assert.equal(clientModule.instances[0].disposed, true);
});

test("reader open errors are explained in Japanese while preserving the raw detail", () => {
  const dataInvalid = describeReaderOpenError({
    message: "Failed to open the book (Data Invalid)",
    code: "LOAD_FAILED",
    readerError: { code: "LOAD_FAILED", message: "Failed to open the book (Data Invalid)" },
  });
  assert.match(dataInvalid, /形式が不正/);
  assert.match(dataInvalid, /Failed to open the book \(Data Invalid\)/);

  assert.match(describeReaderOpenError({ message: "Failed to open the book (404 Not Found)" }), /見つかりません/);
  assert.match(describeReaderOpenError({ message: "Failed to open the book (Probably CORS Blocked)" }), /CORS/);
  assert.match(
    describeReaderOpenError({ message: "The book could not be opened." }),
    /詳細な原因を取得できませんでした/,
  );
  assert.equal(describeReaderOpenError({ message: "オフラインのため開けませんでした。" }), "オフラインのため開けませんでした。");
});

test("open rejects when the resolution does not carry a valid identity", async () => {
  const clientModule = fakeClientModule();
  const { adapter } = makeAdapter({
    clientModule,
    resolveBook: async () => ({ url: LAUNCH_URL, identity: { bookKey: "", contentHash: "x" } }),
  });
  await assert.rejects(adapter.open(VALID_REQUEST), /起動情報/);
  assert.equal(clientModule.instances.length, 0, "the client is never created");
});

test("dispose during open cancels the generation and the iframe is removed", async () => {
  const clientModule = fakeClientModule({ openNever: true });
  const { adapter, mount } = makeAdapter({ clientModule });
  const opening = adapter.open(VALID_REQUEST);
  // open がクライアント生成まで進むのを待ってから畳む。
  await new Promise((resolve) => setTimeout(resolve, 10));
  adapter.dispose();
  await assert.rejects(opening, (error) => {
    assert.equal(error.code, "READER_DISPOSED");
    return true;
  });
  assert.equal(mount.children[0].removed, true);
  assert.equal(clientModule.instances[0].disposed, true);
});

test("close asks the reader to prepare and then drops the client", async () => {
  const clientModule = fakeClientModule();
  const { adapter, mount } = makeAdapter({ clientModule });
  await adapter.open(VALID_REQUEST);
  const result = await adapter.close();
  assert.equal(result, true);
  assert.equal(clientModule.instances[0].prepareCloseCalls, 1, "prepareClose is requested");
  assert.equal(mount.children[0].removed, true, "the iframe is removed after close");
  assert.equal(adapter.status, "closed");
  assert.equal(adapter.client, null);
});

test("close does not wait for prepareClose beyond the deadline", async () => {
  const clientModule = fakeClientModule({ closeNever: true });
  const { adapter } = makeAdapter({ clientModule, closeDeadlineMs: 25 });
  await adapter.open(VALID_REQUEST);
  const started = Date.now();
  const result = await adapter.close();
  assert.equal(result, true, "close still completes");
  assert.ok(Date.now() - started < 1000, "the deadline bounds the wait");
  assert.equal(adapter.client, null);
});

test("close without an open client is a no-op", async () => {
  const { adapter } = makeAdapter({ clientModule: fakeClientModule() });
  assert.equal(await adapter.close(), false);
});

test("getState exposes the adapter status and capabilities", async () => {
  const clientModule = fakeClientModule();
  const { adapter } = makeAdapter({ clientModule });
  await adapter.open(VALID_REQUEST);
  const state = adapter.getState();
  assert.equal(state.status, "open");
  assert.equal(state.capabilities.mode, "managed-embedded");
  assert.equal(state.launchUrl, LAUNCH_URL);
  assert.deepEqual(state.reader, { status: "ready", operable: true });
});

test("open a second time on the same adapter is rejected", async () => {
  const clientModule = fakeClientModule();
  const { adapter } = makeAdapter({ clientModule });
  await adapter.open(VALID_REQUEST);
  await assert.rejects(adapter.open(VALID_REQUEST), (error) => {
    assert.equal(error.code, "READER_DISPOSED");
    return true;
  });
});

test("open passes a resolved host open deadline and leaves the default untouched", async () => {
  const extended = fakeClientModule();
  const withDeadline = makeAdapter({
    clientModule: extended,
    resolveBook: async () => ({ url: LAUNCH_URL, identity: IDENTITY, openTimeoutMs: 900000 }),
  });
  await withDeadline.adapter.open(VALID_REQUEST);
  assert.equal(extended.instances[0].options.openTimeout, 900000);

  const regular = fakeClientModule();
  const withoutDeadline = makeAdapter({ clientModule: regular });
  await withoutDeadline.adapter.open(VALID_REQUEST);
  assert.equal("openTimeout" in regular.instances[0].options, false, "regular books keep Bibi's default");
});

test("online narou browser EPUB launches extend the host deadline; plain and offline launches do not", async () => {
  const novel = { id: 11900, title: "テスト小説", last_update: "2026-01-01T00:00:00Z" };
  const connection = { source: "https://narou.example.test", api_base: "https://narou.example.test/api/read/v1" };
  function clientFor(result) {
    return {
      loadNovel: async () => result,
      epubUrl: (id) => `/api/narou/novels/${id}/epub`,
      bookKey: (id, value) => `narou:${id}@${value.source}`,
      contentHash: (item) => `hash-${item.id}`,
    };
  }
  async function launch(result) {
    return ReaderLaunch.resolveNarouReaderLaunch({
      narouId: "11900", origin: "https://dantalian.test", narouClient: clientFor(result),
    });
  }
  assert.equal(ReaderLaunch.BROWSER_EPUB_OPEN_TIMEOUT_MS, 15 * 60 * 1000);
  const enabled = await launch({ novel, connection: { ...connection, browser_epub: true } });
  assert.equal(enabled.browserEpub, true);
  assert.equal(enabled.offline, false);
  assert.equal(enabled.openTimeoutMs, ReaderLaunch.BROWSER_EPUB_OPEN_TIMEOUT_MS);

  const disabled = await launch({ novel, connection: { ...connection, browser_epub: false } });
  assert.equal(disabled.browserEpub, false);
  assert.equal(disabled.openTimeoutMs, undefined);

  const offline = await launch({ novel, connection: { ...connection, browser_epub: true }, offline: true });
  assert.equal(offline.offline, true);
  assert.equal(offline.browserEpub, false, "offline cache playback never starts browser conversion");
  assert.equal(offline.openTimeoutMs, undefined);
});
