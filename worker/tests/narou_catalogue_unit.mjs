import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = await readFile(new URL("../../static/js/narou-catalogue.js", import.meta.url), "utf8");

function createEventTarget(extra = {}) {
  const listeners = new Map();
  return Object.assign(extra, {
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
    },
    removeEventListener(type, listener) {
      const list = listeners.get(type) || [];
      const index = list.indexOf(listener);
      if (index >= 0) list.splice(index, 1);
    },
    dispatchEvent(event) {
      for (const listener of [...(listeners.get(event.type) || [])]) listener(event);
      return true;
    },
  });
}

function createHarness(loadCatalogueOnce) {
  const status = { textContent: "", hidden: true, appended: [], append(...args) { this.appended.push(...args); } };
  const documentTarget = createEventTarget({
    visibilityState: "visible",
    getElementById: (id) => (id === "narou-catalogue-status" ? status : null),
  });
  const windowTarget = createEventTarget();
  let intervalCallback = null;
  class StubCustomEvent {
    constructor(type, init) { this.type = type; this.detail = init?.detail; }
  }
  const client = {
    items: [],
    state: "idle",
    loadCalls: 0,
    loadCatalogueOnce() {
      this.loadCalls += 1;
      return loadCatalogueOnce(this.loadCalls);
    },
    openUrl() { return ""; },
  };
  windowTarget.DANTALIAN_SPA = false;
  windowTarget.narouClient = client;
  const sandbox = {
    window: windowTarget,
    document: documentTarget,
    CustomEvent: StubCustomEvent,
    setInterval: (fn) => { intervalCallback = fn; return 1; },
    clearInterval: () => {},
  };
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(source, context, { filename: "static/js/narou-catalogue.js" });
  return {
    context,
    status,
    client,
    documentTarget,
    windowTarget,
    intervalCallback: () => intervalCallback,
    refresh: () => vm.runInContext("refreshNarouCatalogue()", context),
  };
}

const flush = async (rounds = 4) => { for (let i = 0; i < rounds; i += 1) await new Promise(setImmediate); };
const offlineResult = { state: "offline", items: [], tags: [], savedAt: 1 };
const readyResult = { state: "ready", items: [{ id: "narou:1" }], tags: ["tag"] };

test("narou catalogue refreshes immediately when the browser comes back online", async () => {
  let online = false;
  const page = createHarness(async () => (online ? readyResult : offlineResult));
  await page.refresh();
  assert.equal(page.status.textContent.includes("オフラインのため"), true);
  assert.equal(page.client.loadCalls, 1);

  online = true;
  page.windowTarget.dispatchEvent({ type: "online" });
  await flush();
  assert.equal(page.client.loadCalls, 2, "online event triggers a fresh catalogue request");
  assert.equal(page.status.textContent.includes("オフラインのため"), false, "offline warning is cleared after recovery");
  assert.equal(page.status.textContent.includes("Web 小説 1 件"), true);
});

test("narou catalogue retries after an in-flight offline request when online fires", async () => {
  let resolveFirst;
  const first = new Promise((resolve) => { resolveFirst = resolve; });
  const page = createHarness((call) => {
    if (call === 1) return first;
    return Promise.resolve(readyResult);
  });
  const refresh = page.refresh();
  await flush(1);
  page.windowTarget.dispatchEvent({ type: "online" });
  resolveFirst(offlineResult);
  await refresh;
  await flush();
  assert.equal(page.client.loadCalls, 2, "online request during an offline fetch queues a retry");
  assert.equal(page.status.textContent.includes("オフラインのため"), false);
});

test("narou catalogue retries on tab return even before the normal refresh interval", async () => {
  let online = false;
  const page = createHarness(async () => (online ? readyResult : offlineResult));
  await page.refresh();
  assert.equal(page.client.loadCalls, 1);
  online = true;
  page.documentTarget.visibilityState = "visible";
  page.documentTarget.dispatchEvent({ type: "visibilitychange" });
  await flush();
  assert.equal(page.client.loadCalls, 2, "offline state bypasses the visibility refresh throttle");
  assert.equal(page.status.textContent.includes("オフラインのため"), false);
});
