// Phase 7 リーダー境界の単体テスト。
//
// 対象は static/js/reader/ の 3 モジュールのみ。Bibi (static/vendor/bibi/*) と
// static/js/core/* には触れない。DEFAULT_INCLUDE によりワーカーリポジトリ全体から
// 相対パスで直接 import する。
//
//   node --test worker/tests/reader_controller_unit.mjs

import test from "node:test";
import assert from "node:assert/strict";

import {
  ReaderAdapter,
  UnsupportedReaderOperationError,
  DEFAULT_RETURN_PATH,
  buildBibiParameters,
  buildReaderLaunchUrl,
  edgeForEntry,
  isSafeReturnPath,
  normalizeEntry,
  normalizeLaunchRequest,
  sanitizeReturnPath,
} from "../../static/js/reader/adapter.js";
import { StandaloneBibiAdapter } from "../../static/js/reader/standalone-adapter.js";
import { ReaderController, DEFAULT_ADAPTER } from "../../static/js/reader/controller.js";

const ORIGIN = "https://library.test";

function assertUnsupported(value, operation) {
  assert.throws(value, (error) => {
    assert.ok(error instanceof UnsupportedReaderOperationError, `expected UnsupportedReaderOperationError, got ${error}`);
    assert.equal(error.name, "UnsupportedReaderOperationError");
    assert.equal(error.code, "READER_OPERATION_UNSUPPORTED");
    if (operation) assert.equal(error.operation, operation);
    return true;
  });
}

async function assertRejectsUnsupported(promise, operation) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof UnsupportedReaderOperationError, `expected UnsupportedReaderOperationError, got ${error}`);
    if (operation) assert.equal(error.operation, operation);
    return true;
  });
}

// 何もしない navigate フック (トップレベル遷移を記録するだけ)。
function recorder() {
  const calls = [];
  return { calls, navigate: (url) => { calls.push(url); } };
}

// ---------------------------------------------------------------------------
// 戻り先パスの検証
// ---------------------------------------------------------------------------

test("sanitizeReturnPath accepts only app-local paths and keeps search/fragment", () => {
  assert.equal(sanitizeReturnPath("/", ORIGIN), "/");
  assert.equal(sanitizeReturnPath("/books/", ORIGIN), "/books/");
  assert.equal(sanitizeReturnPath("/edit/", ORIGIN), "/edit/");
  assert.equal(
    sanitizeReturnPath("/books/?search=作品&view=grid#selected", ORIGIN),
    "/books/?search=作品&view=grid#selected",
  );
  assert.equal(sanitizeReturnPath("/edit/?mode=book&book=12", ORIGIN), "/edit/?mode=book&book=12");
  assert.equal(sanitizeReturnPath(undefined, ORIGIN), DEFAULT_RETURN_PATH);
  assert.equal(sanitizeReturnPath(null, ORIGIN), DEFAULT_RETURN_PATH);
});

test("sanitizeReturnPath blocks javascript:, external origins and control characters", () => {
  const unsafe = [
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "javascript://books/%0aalert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "//evil.example/books/",
    "https://evil.example/books/",
    "http://rare-legacy.test/books/",
    "https://library.test/books/",
    "//library.test/books/",
    "/\\evil.example/",
    "/\\library.test/books/",
    "/books/../admin/",
    "/admin/",
    "/reader/",
    "/books",
    "/books/\n",
    "/books/\r",
    "/books/\t",
    "/books/\u0000",
    "/books/\u007f",
    "/books/?q=\u001b",
    "/books\x5c",
    "/books/#frame\n",
    "books/",
    "",
    "   ",
    "/books/ /",
  ];
  for (const value of unsafe) {
    assert.equal(sanitizeReturnPath(value, ORIGIN), DEFAULT_RETURN_PATH, `should reject ${JSON.stringify(value)}`);
    assert.equal(isSafeReturnPath(value, ORIGIN), false, `isSafeReturnPath ${JSON.stringify(value)}`);
  }
  for (const value of [42, {}, [], true, Symbol("x")]) {
    assert.equal(sanitizeReturnPath(value, ORIGIN), DEFAULT_RETURN_PATH);
  }
});

test("return path validation does not re-encode accepted values", () => {
  const path = "/books/?search=作品%20one&view=grid#selected";
  assert.equal(sanitizeReturnPath(path, ORIGIN), path);
});

// ---------------------------------------------------------------------------
// 起動要求の検証と URL 構築
// ---------------------------------------------------------------------------

test("normalizeLaunchRequest and entry normalization", () => {
  assert.deepEqual(
    { ...normalizeLaunchRequest({ kind: "book", bookId: 12, fileId: 3, entry: "end" }, ORIGIN) },
    { kind: "book", bookId: "12", fileId: "3", entry: "end", returnTo: DEFAULT_RETURN_PATH },
  );
  assert.equal(normalizeEntry("start"), "start");
  assert.equal(normalizeEntry("end"), "end");
  for (const bad of ["middle", "", null, undefined, "START"]) assert.equal(normalizeEntry(bad), null);

  const invalid = [
    null,
    undefined,
    "book",
    { kind: "book" },
    { kind: "book", bookId: "0" },
    { kind: "book", bookId: "01" },
    { kind: "book", bookId: "-1" },
    { kind: "book", bookId: "1.5" },
    { kind: "book", bookId: "abc" },
    { kind: "book", bookId: " 1" },
    { kind: "book", bookId: 1, fileId: "0" },
    { kind: "book", bookId: 1, fileId: "x" },
    { kind: "narou" },
    { kind: "narou", narouId: "-3" },
    { kind: "narou", narouId: "1.0" },
    { kind: "narou", narouId: " 1" },
    { kind: "nonsense", bookId: 1 },
  ];
  for (const request of invalid) {
    assert.throws(() => normalizeLaunchRequest(request, ORIGIN), (error) => error.code === "INVALID_READER_REQUEST",
      `should reject ${JSON.stringify(request)}`);
  }
});

test("book launch URLs match the existing /reader/?book... contract", () => {
  assert.equal(
    buildReaderLaunchUrl({ kind: "book", bookId: 7 }, { origin: ORIGIN }),
    "/reader/?book=7&from=%2Fbooks%2F",
  );
  assert.equal(
    buildReaderLaunchUrl({ kind: "book", bookId: 7, fileId: 22 }, { origin: ORIGIN }),
    "/reader/?book=7&file=22&from=%2Fbooks%2F",
  );
  assert.equal(
    buildReaderLaunchUrl(
      { kind: "book", bookId: 7, entry: "end", returnTo: "/books/?search=作品&view=grid#selected" },
      { origin: ORIGIN },
    ),
    "/reader/?book=7&entry=end&from=%2Fbooks%2F%3Fsearch%3D%E4%BD%9C%E5%93%81%26view%3Dgrid%23selected",
  );
  assert.equal(
    buildReaderLaunchUrl({ bookId: 1, entry: "start", returnTo: "/" }, { origin: ORIGIN }),
    "/reader/?book=1&entry=start&from=%2F",
  );
  assert.equal(
    buildReaderLaunchUrl({ kind: "book", bookId: 1, entry: "middle", returnTo: "/edit/?mode=book&book=1" }, { origin: ORIGIN }),
    "/reader/?book=1&from=%2Fedit%2F%3Fmode%3Dbook%26book%3D1",
  );
});

test("book launch URLs never carry an unsafe return path", () => {
  for (const returnTo of ["javascript:alert(1)", "https://evil.example/books/", "/books/\n", "//evil.example/"]) {
    const url = buildReaderLaunchUrl({ kind: "book", bookId: 7, returnTo }, { origin: ORIGIN });
    assert.equal(url, "/reader/?book=7&from=%2Fbooks%2F", `returnTo ${JSON.stringify(returnTo)}`);
    assert.ok(!url.includes("evil"));
    assert.ok(!url.includes("javascript"));
    assert.ok(!/[\u0000-\u001f]/.test(url));
  }
});

test("narou launch URLs match the existing /reader/?narou... contract", () => {
  assert.equal(
    buildReaderLaunchUrl({ kind: "narou", narouId: 42 }, { origin: ORIGIN }),
    "/reader/?narou=42&from=%2Fbooks%2F",
  );
  assert.equal(
    buildReaderLaunchUrl({ narouId: "0", entry: "start", returnTo: "/books/" }, { origin: ORIGIN }),
    "/reader/?narou=0&entry=start&from=%2Fbooks%2F",
  );
  assert.throws(
    () => buildReaderLaunchUrl({ kind: "narou", narouId: "x" }, { origin: ORIGIN }),
    (error) => error.code === "INVALID_READER_REQUEST",
  );
});

test("Bibi query parameters keep the launcher shape and never embed Bibi", () => {
  const parameters = buildBibiParameters({
    book: "/epubs/abc",
    bookKey: "book:1",
    contentHash: "abc",
    storageNamespace: "dantalian",
    returnTo: "/books/",
    edge: edgeForEntry("end"),
  });
  assert.deepEqual(Object.fromEntries(parameters), {
    book: "/epubs/abc",
    "book-key": "book:1",
    "content-hash": "abc",
    "storage-namespace": "dantalian",
    "storage-user": "local",
    "host-return-to": "/books/",
    edge: "foot",
  });
  assert.equal(edgeForEntry("start"), "head");
  assert.equal(edgeForEntry(undefined), null);
  const withoutEdge = buildBibiParameters({
    book: "/epubs/abc", bookKey: "book:1", contentHash: "abc", storageNamespace: "dantalian", returnTo: "/books/",
  });
  assert.equal(withoutEdge.has("edge"), false);
});

// ---------------------------------------------------------------------------
// StandaloneBibiAdapter
// ---------------------------------------------------------------------------

test("StandaloneBibiAdapter exposes standalone-only capabilities", () => {
  const adapter = new StandaloneBibiAdapter({ navigate: () => {} });
  assert.ok(adapter instanceof ReaderAdapter);
  assert.deepEqual({ ...adapter.capabilities }, {
    mode: "standalone",
    embedded: false,
    preservesAudio: false,
    canClose: false,
    canGetPosition: false,
    canRestorePosition: false,
  });
});

test("StandaloneBibiAdapter.open navigates to a validated /reader/ URL", async () => {
  const hook = recorder();
  const adapter = new StandaloneBibiAdapter({ navigate: hook.navigate, origin: ORIGIN });
  const state = await adapter.open({ kind: "book", bookId: 3, fileId: 9, entry: "start", returnTo: "/books/?search=x#y" });
  assert.deepEqual(hook.calls, ["/reader/?book=3&file=9&entry=start&from=%2Fbooks%2F%3Fsearch%3Dx%23y"]);
  assert.equal(state.status, "navigated");
  assert.equal(state.mode, "standalone");
  assert.equal(adapter.getState().launchUrl, hook.calls[0]);

  await adapter.open({ kind: "narou", narouId: 11, returnTo: "javascript:alert(1)" });
  assert.equal(hook.calls[1], "/reader/?narou=11&from=%2Fbooks%2F");
});

test("StandaloneBibiAdapter.open rejects invalid requests without navigating", async () => {
  const hook = recorder();
  const adapter = new StandaloneBibiAdapter({ navigate: hook.navigate, origin: ORIGIN });
  await assert.rejects(adapter.open({ kind: "book", bookId: "0" }), (error) => error.code === "INVALID_READER_REQUEST");
  await assert.rejects(adapter.open({ kind: "book", bookId: 1, fileId: "abc" }), (error) => error.code === "INVALID_READER_REQUEST");
  assert.deepEqual(hook.calls, []);
  assert.equal(adapter.getState().status, "idle");
});

test("StandaloneBibiAdapter never pretends embedded control is available", async () => {
  const hook = recorder();
  const adapter = new StandaloneBibiAdapter({ navigate: hook.navigate, origin: ORIGIN });
  await adapter.open({ kind: "book", bookId: 1 });
  await assertRejectsUnsupported(adapter.close(), "close");
  assertUnsupported(() => adapter.getPosition(), "getPosition");
  assertUnsupported(() => adapter.restorePosition({ p: 1, cfi: "/6/2" }), "restorePosition");
  // 状態は遷移済みのまま。閉じたと錯覚させない。
  assert.equal(adapter.getState().status, "navigated");
});

// ---------------------------------------------------------------------------
// ReaderController
// ---------------------------------------------------------------------------

test("ReaderController defaults to the standalone adapter", () => {
  const controller = new ReaderController({ adapter: new StandaloneBibiAdapter({ navigate: () => {}, origin: ORIGIN }) });
  assert.equal(DEFAULT_ADAPTER, "standalone");
  assert.deepEqual(controller.listAdapters(), ["standalone"]);
  assert.ok(controller.getActiveAdapter() instanceof StandaloneBibiAdapter);
  assert.equal(controller.getCapabilities().mode, "standalone");
  assert.equal(controller.getCapabilities().embedded, false);
  assert.equal(controller.getSession(), null);
});

test("ReaderController builds launch URLs and records a session descriptor", async () => {
  const hook = recorder();
  const controller = new ReaderController({ adapter: new StandaloneBibiAdapter({ navigate: hook.navigate, origin: ORIGIN }) });

  assert.equal(
    controller.buildLaunchUrl({ kind: "book", bookId: 5, fileId: 2, returnTo: "/books/" }),
    "/reader/?book=5&file=2&from=%2Fbooks%2F",
  );

  const before = Date.now();
  const session = await controller.openBook(5, { fileId: 2, entry: "end", returnTo: "/books/?search=x#y" });
  assert.equal(session.kind, "book");
  assert.equal(session.targetId, "5");
  assert.equal(session.fileId, "2");
  assert.equal(session.returnTo, "/books/?search=x#y");
  assert.equal(session.launchUrl, "/reader/?book=5&file=2&entry=end&from=%2Fbooks%2F%3Fsearch%3Dx%23y");
  assert.equal(session.adapterMode, "standalone");
  assert.equal(session.status, "navigated");
  assert.equal(typeof session.sessionId, "string");
  assert.ok(session.sessionId.length > 0);
  assert.ok(session.openedAt >= before && session.openedAt <= Date.now());
  assert.deepEqual(hook.calls, [session.launchUrl]);
  // 取得したセッションはコピーで、内部状態を直接書き換えられない。
  session.status = "tampered";
  assert.equal(controller.getSession().status, "navigated");
  assert.notEqual(controller.getSession().sessionId, undefined);
});

test("ReaderController opens narou sessions and sessions get distinct ids", async () => {
  const hook = recorder();
  const controller = new ReaderController({ adapter: new StandaloneBibiAdapter({ navigate: hook.navigate, origin: ORIGIN }) });
  const first = await controller.openNarou(9, { entry: "start" });
  const second = await controller.open({ kind: "narou", narouId: 0 });
  assert.equal(first.kind, "narou");
  assert.equal(first.targetId, "9");
  assert.equal(first.fileId, null);
  assert.equal(first.launchUrl, "/reader/?narou=9&entry=start&from=%2Fbooks%2F");
  assert.equal(second.targetId, "0");
  assert.notEqual(first.sessionId, second.sessionId);
});

test("ReaderController.open reports validation failures and marks nothing as open", async () => {
  const hook = recorder();
  const controller = new ReaderController({ adapter: new StandaloneBibiAdapter({ navigate: hook.navigate, origin: ORIGIN }) });
  await assert.rejects(controller.openBook("0"), (error) => error.code === "INVALID_READER_REQUEST");
  await assert.rejects(controller.openBook(1, { fileId: "x" }), (error) => error.code === "INVALID_READER_REQUEST");
  assert.equal(controller.getSession(), null);
  assert.deepEqual(hook.calls, []);
});

test("ReaderController.close on standalone marks the session closed without claiming control", async () => {
  const hook = recorder();
  const controller = new ReaderController({ adapter: new StandaloneBibiAdapter({ navigate: hook.navigate, origin: ORIGIN }) });
  await controller.openBook(1);
  assert.equal(await controller.close(), false);
  const session = controller.getSession();
  assert.equal(session.status, "closed");
  assert.equal(session.unsupportedClose, true);
  assert.equal(await controller.close(), false);
});

test("custom managed embedded adapter can be swapped in without touching the controller", async () => {
  const events = [];
  class ManagedEmbeddedAdapter extends ReaderAdapter {
    constructor() {
      super();
      this.state = "idle";
      this.position = null;
    }
    get capabilities() {
      return Object.freeze({
        mode: "managed-embedded",
        embedded: true,
        preservesAudio: true,
        canClose: true,
        canGetPosition: true,
        canRestorePosition: true,
      });
    }
    async open(request) {
      events.push(["open", request]);
      this.state = "open";
      return { status: "open", mode: "managed-embedded", contentUrl: `/epubs/${request.bookId}` };
    }
    async close() {
      events.push(["close"]);
      this.state = "closed";
    }
    getPosition() {
      return this.position;
    }
    restorePosition(position) {
      events.push(["restore", position]);
      this.position = position;
      return true;
    }
    dispose() {
      events.push(["dispose"]);
      super.dispose();
    }
  }

  const embedded = new ManagedEmbeddedAdapter();
  const controller = new ReaderController({ adapter: new StandaloneBibiAdapter({ navigate: () => {}, origin: ORIGIN }) });
  controller.registerAdapter("managed", embedded);
  assert.ok(controller.hasAdapter("managed"));
  controller.setActiveAdapter("managed");
  assert.equal(controller.getActiveAdapter(), embedded);
  assert.equal(controller.getCapabilities().mode, "managed-embedded");
  assert.equal(controller.getCapabilities().embedded, true);

  const session = await controller.openBook(4, { returnTo: "/books/" });
  assert.equal(session.adapterMode, "managed-embedded");
  assert.equal(session.launchUrl, "/reader/?book=4&from=%2Fbooks%2F");
  assert.equal(embedded.getPosition(), null);
  embedded.restorePosition({ p: 5, cfi: "/6/10" });
  assert.deepEqual(embedded.getPosition(), { p: 5, cfi: "/6/10" });
  assert.equal(await controller.close(), true);
  assert.equal(controller.getSession().status, "closed");

  controller.dispose();
  assert.equal(controller.getSession(), null);
  assert.deepEqual(controller.listAdapters(), []);
  assert.deepEqual(events, [
    ["open", { kind: "book", bookId: "4", fileId: null, entry: null, returnTo: "/books/" }],
    ["restore", { p: 5, cfi: "/6/10" }],
    ["close"],
    ["dispose"],
  ]);
});

test("switching adapters clears the previous session and rejects unknown names", async () => {
  const controller = new ReaderController({ adapter: new StandaloneBibiAdapter({ navigate: () => {}, origin: ORIGIN }) });
  await controller.openBook(1);
  assert.notEqual(controller.getSession(), null);
  assert.throws(() => controller.setActiveAdapter("missing"), RangeError);
  await assert.rejects(controller.open({ kind: "book", bookId: 1, adapter: "missing" }), RangeError);
  controller.registerAdapter("second", new StandaloneBibiAdapter({ navigate: () => {}, origin: ORIGIN }));
  controller.setActiveAdapter("second");
  assert.equal(controller.getSession(), null);
});

test("registerAdapter validates adapter shape", () => {
  const controller = new ReaderController({ adapter: new StandaloneBibiAdapter({ navigate: () => {}, origin: ORIGIN }) });
  assert.throws(() => controller.registerAdapter("", {}), TypeError);
  assert.throws(() => controller.registerAdapter("broken", null), TypeError);
  assert.throws(() => controller.registerAdapter("broken", {}), TypeError);
  assert.throws(() => controller.registerAdapter("broken", {
    open() {}, close() {}, getState() {}, dispose() {}, capabilities: {},
  }), TypeError);
  assert.equal(controller.hasAdapter("broken"), false);
});

test("ReaderAdapter base class fails closed for every unsupported operation", async () => {
  const base = new ReaderAdapter();
  assert.equal(base.capabilities.mode, "abstract");
  assertUnsupported(() => base.getPosition(), "getPosition");
  assertUnsupported(() => base.restorePosition({ p: 1 }), "restorePosition");
  await assertRejectsUnsupported(base.open({ kind: "book", bookId: 1 }), "open");
  await assertRejectsUnsupported(base.close(), "close");
  base.dispose();
  assert.equal(base.disposed, true);
});
