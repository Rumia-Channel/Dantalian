import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

import { RouteScope } from "../../static/js/core/lifecycle.js";

const catalogueSource = await readFile(new URL("../../static/js/pages/catalogue.js", import.meta.url), "utf8");
const flush = async (rounds = 6) => {
  for (let i = 0; i < rounds; i += 1) await new Promise(setImmediate);
};

async function createHarness(t) {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const bookGrid = {
    innerHTML: "",
    className: "",
    id: "book-grid",
    querySelector() { return null; },
  };
  const bookCount = { textContent: "" };
  let renderCount = 0;
  const windowTarget = Object.assign(new EventTarget(), {
    DANTALIAN_SPA: true,
    location: { search: "", pathname: "/", href: "http://localhost/" },
    OfflineAvailability: null,
    renderItems() {
      renderCount += 1;
      bookGrid.innerHTML = "<div class=\"rendered-catalogue\">一覧</div>";
    },
    refreshNarouCatalogue() { return Promise.resolve(); },
    getDataLoadErrors() { return { books: "HTTP 503" }; },
    escapeHtml(text) { return String(text); },
  });
  const documentTarget = Object.assign(new EventTarget(), {
    body: { dataset: {} },
    visibilityState: "visible",
    getElementById(id) {
      if (id === "book-grid") return bookGrid;
      if (id === "book-count") return bookCount;
      return null;
    },
  });
  const sandbox = {
    window: windowTarget,
    document: documentTarget,
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  const context = vm.createContext(sandbox);
  const lifecycleModule = new vm.SyntheticModule(["RouteScope"], function exportLifecycle() {
    this.setExport("RouteScope", RouteScope);
  }, { context, identifier: "core/lifecycle.js" });
  const assetsModule = new vm.SyntheticModule(["loadStyles", "loadClassicScript"], function exportAssets() {
    this.setExport("loadStyles", async () => {});
    this.setExport("loadClassicScript", async () => {});
  }, { context, identifier: "core/assets.js" });
  const pageModule = new vm.SourceTextModule(catalogueSource, { context, identifier: "pages/catalogue.js" });
  await pageModule.link(async (specifier) => {
    if (specifier === "../core/lifecycle.js") return lifecycleModule;
    if (specifier === "../core/assets.js") return assetsModule;
    throw new Error(`unexpected import: ${specifier}`);
  });
  await pageModule.evaluate();

  const subscribers = new Set();
  const pending = [];
  let forceFlags = [];
  const library = {
    get(key, options = {}) {
      forceFlags.push({ key, force: options.force === true });
      return new Promise((resolve, reject) => { pending.push({ key, resolve, reject }); });
    },
    subscribe(listener) {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    emit(event) {
      for (const listener of [...subscribers]) listener(event);
    },
  };
  const root = { innerHTML: "" };
  const services = {
    library,
    getControlsSlot: () => null,
    settings: null,
  };
  const handle = pageModule.namespace.mount(root, {
    signal: controller.signal,
    route: { mode: "all" },
    search: "",
    services,
  });
  return {
    handle,
    library,
    pending,
    forceFlags,
    bookGrid,
    bookCount,
    renderCount: () => renderCount,
  };
}

async function waitForPending(harness, count) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (harness.pending.length >= count) return;
    await flush(1);
  }
  assert.fail(`expected ${count} pending library.get calls, got ${harness.pending.length}`);
}

test("a superseded catalogue load cannot replace the newer successful render with an error", async (t) => {
  const page = await createHarness(t);
  await waitForPending(page, 6);
  // 初回取得の途中で data-mutated / invalidate が発生し、購読者による再取得が始まった状況。
  page.library.emit({ type: "invalidate", keys: ["books"] });
  await waitForPending(page, 12);
  const newer = page.pending.slice(6, 12);
  const older = page.pending.slice(0, 6);
  for (const request of newer) request.resolve({ items: [], fromCache: false });
  await flush();
  assert.equal(page.renderCount(), 1);
  assert.match(page.bookGrid.innerHTML, /rendered-catalogue/);
  for (const request of older) request.reject(new Error("Library data changed while loading"));
  await flush();
  const mounted = await page.handle;
  assert.equal(page.renderCount(), 1);
  assert.match(page.bookGrid.innerHTML, /rendered-catalogue/);
  assert.doesNotMatch(page.bookGrid.innerHTML, /一覧データを読み込めませんでした/);
  mounted.dispose();
});

test("the latest catalogue load still shows the load error when it genuinely fails", async (t) => {
  const page = await createHarness(t);
  await waitForPending(page, 6);
  for (const request of page.pending.slice(0, 6)) request.reject(new Error("HTTP 503"));
  const mounted = await page.handle;
  await flush();
  assert.equal(page.renderCount(), 0);
  assert.match(page.bookGrid.innerHTML, /一覧データを読み込めませんでした。登録内容は削除されていません。/);
  assert.match(page.bookGrid.innerHTML, /books: HTTP 503/);
  mounted.dispose();
});
