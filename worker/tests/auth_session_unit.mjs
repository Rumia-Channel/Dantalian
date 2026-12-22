import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

import { LibraryStore, AUTH_CLEARED_EVENT } from "../../static/js/core/store.js";

const authSource = await readFile(new URL("../../static/js/auth.js", import.meta.url), "utf8");
const AUTH_TOKEN_KEY = "dantalian_api_token";
const AUTH_REQUIRED_CACHE_KEY = "dantalian_auth_required";
const CATALOGUE_KEYS = ["series", "grandSeries", "storageLocations", "labels", "cds", "books"];

const flush = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) await new Promise(setImmediate);
};

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function readHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  return new Headers(headers).get(name);
}

class FakeClassList {
  constructor() { this.values = new Set(); }
  add(value) { this.values.add(value); }
  remove(value) { this.values.delete(value); }
  toggle(value, force) {
    if (force === undefined ? !this.values.has(value) : force) this.values.add(value);
    else this.values.delete(value);
  }
  contains(value) { return this.values.has(value); }
}

function createDocument() {
  const byId = new Map();
  class Element {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.id = "";
      this.className = "";
      this.children = [];
      this.listeners = new Map();
      this.classList = new FakeClassList();
      this.textContent = "";
      this.value = "";
      this.validityMessage = "";
      this.focused = false;
      this.selectors = null;
    }
    appendChild(child) {
      this.children.push(child);
      child.parentNode = this;
      if (child.id) byId.set(child.id, child);
      return child;
    }
    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(listener);
    }
    dispatch(type, event = {}) {
      for (const listener of [...(this.listeners.get(type) || [])]) listener(event);
    }
    querySelector(selector) {
      return this.selectors ? (this.selectors[selector] || null) : null;
    }
    focus() { this.focused = true; }
    setCustomValidity(message) { this.validityMessage = String(message); }
    reportValidity() { return !this.validityMessage; }
  }

  const authButton = new Element("button");
  authButton.id = "auth-open";
  byId.set(authButton.id, authButton);
  const authSettings = new Element("div");
  authSettings.id = "auth-settings";
  byId.set(authSettings.id, authSettings);
  const tokenInput = new Element("input");
  tokenInput.id = "auth-dialog-token";
  byId.set(tokenInput.id, tokenInput);
  const message = new Element("p");
  message.id = "auth-dialog-message";
  byId.set(message.id, message);
  let dialog = null;
  let form = null;

  const body = new Element("body");
  const document = {
    body,
    cookie: "",
    getElementById(id) { return byId.get(id) || null; },
    createElement(tag) {
      const element = new Element(tag);
      if (String(tag).toLowerCase() === "div") {
        form = new Element("form");
        element.selectors = { form, "#auth-dialog-clear": new Element("button") };
        dialog = element;
      }
      return element;
    },
  };

  let cookieJar = new Map();
  Object.defineProperty(document, "cookie", {
    get() { return [...cookieJar.entries()].map(([name, value]) => `${name}=${value}`).join("; "); },
    set(raw) {
      const parts = String(raw).split(";").map((part) => part.trim());
      const pair = parts.shift() || "";
      const index = pair.indexOf("=");
      if (index < 0) return;
      const name = pair.slice(0, index);
      const value = pair.slice(index + 1);
      if (parts.some((part) => part.toLowerCase() === "max-age=0")) cookieJar.delete(name);
      else cookieJar.set(name, value);
    },
  });

  return {
    document,
    authButton,
    authSettings,
    tokenInput,
    message,
    dialog: () => dialog,
    dialogVisible: () => Boolean(dialog && !dialog.classList.contains("hidden")),
    submitToken(token) {
      tokenInput.value = token;
      form.dispatch("submit", { preventDefault() {} });
    },
  };
}

// auth.js は window.fetch をラップし、LibraryStore はそのラップ済み fetch で一覧を取得する。
// SPA 起動直後（初回表示・リロード）の実際の順序を再現する。
function createAuthTab(options = {}) {
  const authenticationRequired = options.authenticationRequired === true;
  const session = new Map();
  if (options.token) session.set(AUTH_TOKEN_KEY, options.token);
  if (options.cachedRequirement !== undefined) {
    session.set(AUTH_REQUIRED_CACHE_KEY, JSON.stringify({
      required: options.cachedRequirement,
      at: Date.now(),
    }));
  }
  const local = new Map();
  const sessionStorage = {
    getItem(key) { return session.has(key) ? session.get(key) : null; },
    setItem(key, value) { session.set(key, String(value)); },
    removeItem(key) { session.delete(key); },
  };
  const localStorage = {
    getItem(key) { return local.has(key) ? local.get(key) : null; },
    setItem(key, value) { local.set(key, String(value)); },
    removeItem(key) { local.delete(key); },
  };
  const dom = createDocument();
  const events = new EventTarget();
  const calls = [];
  const books = options.books || [{ id: 1, title: "登録済み" }];

  async function originalFetch(input, init = {}) {
    const raw = typeof input === "string" ? input : input.url || input.href;
    const url = new URL(raw, "http://localhost/");
    const method = String(init.method || (input && input.method) || "GET").toUpperCase();
    const headers = new Headers(init.headers || undefined);
    calls.push({
      pathname: url.pathname,
      method,
      authorization: readHeader(headers, "authorization"),
      cache: init.cache,
    });
    if (url.pathname === "/api/health") {
      return jsonResponse({ authentication_required: authenticationRequired });
    }
    if (typeof options.apiHandler === "function") {
      const handled = await options.apiHandler({ url, method, headers });
      if (handled) return handled;
    }
    if (url.pathname === "/api/books") {
      return jsonResponse({ items: books.map((book) => ({ ...book })), next_cursor: null });
    }
    if (url.pathname.startsWith("/api/")) return jsonResponse([]);
    return jsonResponse(null, 404);
  }

  const context = vm.createContext({
    console,
    URL,
    URLSearchParams,
    Headers,
    Request,
    CustomEvent,
    document: dom.document,
    location: new URL("http://localhost/"),
    fetch: originalFetch,
    sessionStorage,
    localStorage,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
    setTimeout: (fn) => { fn(); return 0; },
    clearTimeout() {},
  });
  context.window = context;
  vm.runInContext(authSource, context, { filename: "static/js/auth.js" });

  const authCleared = [];
  events.addEventListener(AUTH_CLEARED_EVENT, () => authCleared.push(true));
  const library = new LibraryStore({ fetcher: context.fetch, host: context, storage: localStorage }).attach();
  return { context, library, dom, calls, authCleared, session, local };
}

test("first catalogue load with authentication disabled keeps every in-flight request", async () => {
  const tab = createAuthTab({ authenticationRequired: false });
  const results = await Promise.allSettled(CATALOGUE_KEYS.map((key) => tab.library.get(key)));
  assert.deepEqual(tab.authCleared, [], "reading the auth requirement must not emit auth-cleared");
  assert.deepEqual(results.map((result) => result.status), CATALOGUE_KEYS.map(() => "fulfilled"));
  assert.deepEqual(tab.library.snapshot().books, [{ id: 1, title: "登録済み" }]);
  assert.equal(tab.calls.some((call) => call.pathname === "/api/health"), true);
  assert.deepEqual(
    tab.calls.filter((call) => call.pathname !== "/api/health").map((call) => call.pathname).sort(),
    ["/api/books", "/api/cds", "/api/grand-series", "/api/labels", "/api/series", "/api/storage-locations"],
  );
  assert.equal(tab.calls.every((call) => call.cache === "no-store" || call.pathname === "/api/health"), true);
});

test("reload with a cached auth requirement and token does not invalidate the first load", async () => {
  const tab = createAuthTab({
    authenticationRequired: true,
    token: "valid-token",
    cachedRequirement: true,
  });
  const results = await Promise.allSettled(CATALOGUE_KEYS.map((key) => tab.library.get(key)));
  assert.deepEqual(tab.authCleared, []);
  assert.deepEqual(results.map((result) => result.status), CATALOGUE_KEYS.map(() => "fulfilled"));
  assert.deepEqual(tab.library.snapshot().books, [{ id: 1, title: "登録済み" }]);
  assert.equal(tab.calls.some((call) => call.pathname === "/api/health"), false, "cached requirement avoids /api/health");
  assert.equal(tab.calls.every((call) => call.authorization === "Bearer valid-token"), true);
});

test("signing in for the first time resumes the waiting catalogue load without purging it", async () => {
  const tab = createAuthTab({ authenticationRequired: true });
  const pending = Promise.allSettled(CATALOGUE_KEYS.map((key) => tab.library.get(key)));
  await flush();
  assert.equal(tab.dom.dialogVisible(), true, "the login dialog is shown when a token is required");
  assert.deepEqual(tab.calls.map((call) => call.pathname), ["/api/health"]);
  assert.deepEqual(tab.authCleared, []);

  tab.dom.submitToken("entered-token");
  const results = await pending;
  assert.deepEqual(tab.authCleared, [], "acquiring the first token must not clear user data");
  assert.deepEqual(results.map((result) => result.status), CATALOGUE_KEYS.map(() => "fulfilled"));
  assert.deepEqual(tab.library.snapshot().books, [{ id: 1, title: "登録済み" }]);
  assert.equal(tab.dom.dialogVisible(), false);
  const dataCalls = tab.calls.filter((call) => call.pathname !== "/api/health");
  assert.equal(dataCalls.length, CATALOGUE_KEYS.length);
  assert.equal(dataCalls.every((call) => call.authorization === "Bearer entered-token"), true);

  // 別のトークンへ切り替えたときは、以前の資格情報で取得したデータを破棄する。
  tab.dom.authButton.dispatch("click");
  assert.equal(tab.dom.dialogVisible(), true);
  tab.dom.submitToken("replacement-token");
  assert.equal(tab.authCleared.length, 1);
  assert.deepEqual(tab.library.snapshot().books, []);
  await tab.library.get("books");
  const lastBooksCall = tab.calls.filter((call) => call.pathname === "/api/books").at(-1);
  assert.equal(lastBooksCall.authorization, "Bearer replacement-token");
});

test("an expired token purges once, prompts again, and the next login loads with the new token", async () => {
  const tab = createAuthTab({
    authenticationRequired: true,
    token: "expired-token",
    cachedRequirement: true,
    apiHandler({ url, headers }) {
      if (url.pathname !== "/api/books") return null;
      if (headers.get("authorization") === "Bearer fresh-token") {
        return jsonResponse({ items: [{ id: 2, title: "再取得" }], next_cursor: null });
      }
      return jsonResponse({ error: "unauthorized" }, 401);
    },
  });
  await assert.rejects(() => tab.library.get("books"), /HTTP 401/);
  assert.equal(tab.authCleared.length, 1, "clearing an expired credential purges exactly once");
  assert.equal(tab.session.has(AUTH_TOKEN_KEY), false);
  assert.equal(tab.session.has(AUTH_REQUIRED_CACHE_KEY), false);
  assert.deepEqual(tab.library.snapshot().books, []);
  assert.equal(tab.dom.dialogVisible(), true);
  assert.match(tab.dom.message.textContent, /APIトークンが無効/);

  const retry = tab.library.get("books");
  await flush();
  assert.equal(tab.calls.filter((call) => call.pathname === "/api/books").length, 1, "no request is sent before re-authentication");
  assert.equal(tab.authCleared.length, 1);
  tab.dom.submitToken("fresh-token");
  const result = await retry;
  assert.deepEqual(result.items, [{ id: 2, title: "再取得" }]);
  assert.equal(tab.authCleared.length, 1, "re-authenticating does not purge again");
  const lastBooksCall = tab.calls.filter((call) => call.pathname === "/api/books").at(-1);
  assert.equal(lastBooksCall.authorization, "Bearer fresh-token");
});
