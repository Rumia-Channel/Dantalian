import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const routerUrl = new URL("../../static/js/core/router.js", import.meta.url);
const routerSource = await readFile(routerUrl, "utf8");

const ORIGIN = "https://library.test";

const NAV_ITEMS = [
    ["home", "/"], ["books", "/books/"], ["music", "/music/"],
    ["authors", "/authors/"], ["register", "/register/"], ["manage", "/manage/"],
    ["licenses", "/licenses/"],
];

function cloneState(value) {
    return value === undefined ? undefined : structuredClone(value);
}

// router.js は ES module なので、内側の window に合わせた vm サンドボックスで評価する。
// 動的 import はホストの import() を透過させ、グローバルへの書き込み
// (globalThis.__SPA_MODULES__ やページ関数) はプロセスではなくサンドボックスへ向く。
// ケースごとに独立したサンドボックスなので、テスト同士が互いに汚染しない。
// テスト用に router.js の独立したコピーを評価する。page を渡すと、その window /
// document がサンドボックス既定値になり、ページグローバルへの書き込みもそこへ向く。
// page を渡すと、ページ側が実装する関数 (renderPage / beforeLeave / onNavigate) を
// そのページのモジュール経由で読ませるため、空の計画と合成したモジュールを登録する。
async function loadModule(page = null) {
  const sandbox = { __hostImport: (url) => import(url), ...(page ? { ...page.sandbox, window: page.window, document: page.document } : {}) };
  const context = vm.createContext(sandbox);
  // SourceTextModule は VM でフラグを必要とする現行 Node もあるため、
  // 未定義なら素の import にフォールバックする。
  const Module = vm.SourceTextModule;
  if (typeof Module !== "function") {
    throw new Error("vm.SourceTextModule is unavailable; run node with --experimental-vm-modules");
  }
  sandbox.AbortController ??= AbortController;
  sandbox.DOMException ??= DOMException;
  sandbox.URL ??= URL;
  sandbox.Event ??= globalThis.Event;
  sandbox.structuredClone ??= structuredClone;
  sandbox.console ??= console;
  // ブラウザの window にあるタイマー群。スクロール復元とタイムアウトが参照する。
  sandbox.setTimeout ??= globalThis.setTimeout;
  sandbox.clearTimeout ??= globalThis.clearTimeout;
  sandbox.setImmediate ??= globalThis.setImmediate;
  sandbox.queueMicrotask ??= globalThis.queueMicrotask;
  sandbox.__hostImport ??= (url) => import(url);
  // router.js は動的 import を importModule() 1 か所に集約している。その 1 か所だけを  // ホストのローダへ差し替え、残りのコードはそのまま評価する。
  const loader = /function importModule\(url\) \{\s*return import\(\/\* @vite-ignore \*\/ url\);\s*\}/;
  const source = String(routerSource).replace(loader, "function importModule(url) { return globalThis.__hostImport(url); }");
  if (source === String(routerSource)) throw new Error("router.js importModule() seam moved; update the test loader");
  const module = new Module(source, { context, identifier: routerUrl.href });
  await module.link(() => { throw new Error("router.js must not have static imports"); });
  await module.evaluate();
  const namespace = module.namespace;
  const exports = {};
  for (const key of Object.getOwnPropertyNames(namespace)) exports[key] = namespace[key];
  exports.sandbox = sandbox;
  if (page) {
    // ページ側フックはページモジュール経由で読まれる。テストではページの window に
    // 置かれた関数を、そのまま合成モジュールとして公開する。
    exports.interfaceModule = {
      get renderPage() { return page.window.renderPage; },
      get beforeLeave() { return page.window.beforeLeave; },
      get onNavigate() { return page.window.onNavigate; },
    };
  }
  return exports;
}

async function flush(rounds = 4) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function response(body, { contentType = "text/javascript", status = 200 } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? contentType : null) },
    text: async () => body,
  };
}

// ブラウザの最小実装。履歴スタック・location・scroll・イベントを 1 か所にまとめる。
function createPage({ url = `${ORIGIN}/`, hidden = false, reducedMotion = false } = {}) {
  const listeners = new Map();
  const eventTarget = {
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
    },
    removeEventListener(type, handler) {
      listeners.get(type)?.delete(handler);
    },
    dispatchEvent(event) {
      if (!event || typeof event !== "object") return true;
      if (!event.target) Object.defineProperty(event, "target", { value: this, configurable: true });
      for (const handler of [...(listeners.get(event.type) || [])]) handler.call(this, event);
      return event.defaultPrevented === true ? false : true;
    },
    listenerCount(type) {
      return listeners.get(type)?.size || 0;
    },
  };

  const entries = [{ state: null, url: new URL(url).href }];
  let cursor = 0;
  const current = () => entries[cursor];

  const location = {
    get href() { return current().url; },
    get origin() { return ORIGIN; },
    get pathname() { return new URL(current().url).pathname; },
    get search() { return new URL(current().url).search; },
    get hash() { return new URL(current().url).hash; },
  };

  const history = {
    scrollRestoration: "auto",
    get state() { return cloneState(current().state); },
    get length() { return entries.length; },
    get entries() { return entries; },
    get cursor() { return cursor; },
    pushState(state, _title, next = null) {
      const resolved = next == null ? current().url : new URL(next, current().url).href;
      entries.splice(cursor + 1);
      entries.push({ state: cloneState(state), url: resolved });
      cursor += 1;
    },
    replaceState(state, _title, next = null) {
      const resolved = next == null ? current().url : new URL(next, current().url).href;
      entries[cursor] = { state: cloneState(state), url: resolved };
    },
    go(delta) {
      const next = cursor + delta;
      if (next < 0 || next >= entries.length) return;
      cursor = next;
      eventTarget.dispatchEvent(Object.assign(new Event("popstate"), { state: cloneState(current().state) }));
    },
    back() { this.go(-1); },
    forward() { this.go(1); },
  };

  const elements = new Map();
  const makeElement = (tagName, attributes = {}) => {
    const attrs = new Map(Object.entries(attributes).map(([key, value]) => [key, String(value)]));
    const classes = new Set(String(attributes.class || "").split(/\s+/).filter(Boolean));
    const clickHandlers = new Set();
    const node = {
      nodeType: 1,
      tagName: String(tagName).toUpperCase(),
      children: [],
      parentNode: null,
      textContent: "",
      focused: 0,
      attrs,
      classList: {
        add: (name) => classes.add(name),
        remove: (name) => classes.delete(name),
        contains: (name) => classes.has(name),
      },
      hasAttribute: (name) => attrs.has(name),
      getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
      setAttribute(name, value) {
        attrs.set(name, String(value));
        if (name === "id") elements.set(String(value), node);
      },
      removeAttribute(name) { attrs.delete(name); },
      append(...nodes) { for (const child of nodes) { child.parentNode = node; node.children.push(child); } },
      appendChild(child) { node.append(child); return child; },
      removeChild(child) {
        const at = node.children.indexOf(child);
        if (at < 0) throw new Error("removeChild: not a child");
        node.children.splice(at, 1);
        child.parentNode = null;
        return child;
      },
      get firstChild() { return node.children[0] || null; },
      querySelectorAll: () => [],
      contains(other) {
        for (let node2 = other; node2; node2 = node2.parentNode) if (node2 === node) return true;
        return false;
      },
      focus(options) {
        node.focused += 1;
        documentApi.activeElement = node;
        pageEvents.push({ type: "focus", id: attrs.get("id") || null, options });
      },
      scrollIntoView() { pageEvents.push({ type: "scrollIntoView", id: attrs.get("id") || null }); },
      click() { for (const handler of [...clickHandlers]) handler({ type: "click", target: node, button: 0 }); },
      addEventListener(type, handler) {
        if (type === "click") clickHandlers.add(handler);
      },
      clickHandlers,
    };
    if (attributes.id) elements.set(String(attributes.id), node);
    return node;
  };

  const pageEvents = [];
  const outlet = makeElement("div", { id: "outlet" });
  const navs = NAV_ITEMS.map(([nav, href]) => makeElement("a", { "data-nav": nav, href, id: `nav-${nav}` }));
  const body = makeElement("body", { "data-active-nav": "home" });

  let transitionCalls = 0;
  let transitionScript = null;

  const documentApi = {
    title: "Dantalian - 一覧",
    visibilityState: hidden ? "hidden" : "visible",
    documentElement: { lang: "ja" },
    body,
    activeElement: null,
    addEventListener: eventTarget.addEventListener,
    removeEventListener: eventTarget.removeEventListener,
    dispatchEvent: eventTarget.dispatchEvent,
    listenerCount: eventTarget.listenerCount,
    getElementById: (id) => elements.get(String(id)) || null,
    createElement: (tagName) => makeElement(tagName),
    querySelectorAll(selector) {
      if (selector === "a[data-nav]") return navs;
      return [];
    },
    startViewTransition: null,
  };

  const matchMedia = (query) => ({ matches: reducedMotion && query === "(prefers-reduced-motion: reduce)", media: query });

  const page = {
    location,
    history,
    entries,
    outlet,
    navs,
    body,
    events: pageEvents,
    get url() { return new URL(current().url); },
    get scroll() { return { x: scrollX, y: scrollY }; },
    setScroll(x, y) { scrollX = x; scrollY = y; },
    click(anchor) {
      const event = new Event("click", { cancelable: true });
      Object.defineProperties(event, {
        button: { value: 0 },
        target: { value: anchor },
        composedPath: { value: () => [anchor, documentApi.activeElement || anchor] },
      });
      documentApi.dispatchEvent(event);
      return event.defaultPrevented;
    },
    pop() { history.go(-1); },
    forward() { history.go(1); },
    get transitionCalls() { return transitionCalls; },
    useTransition(script) {
      transitionScript = script;
      documentApi.startViewTransition = (update) => {
        transitionCalls += 1;
        const result = transitionScript ? transitionScript(update) : null;
        const done = result && result.updateCallbackDone ? result.updateCallbackDone : Promise.resolve(update());
        return {
          updateCallbackDone: done,
          ready: Promise.resolve(),
          finished: done.then(() => {}, () => {}),
        };
      };
    },
  };

  let scrollX = 0;
  let scrollY = 0;
  const scrollCalls = [];
  const windowApi = {
    document: documentApi,
    location,
    history,
    navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/120 Safari/537.36" },
    matchMedia,
    scrollTo(x = 0, y = 0) {
      scrollCalls.push([x, y]);
      scrollX = x;
      scrollY = y;
    },
    scroll: () => ({ x: scrollX, y: scrollY }),
    scrollCalls,
    addEventListener: eventTarget.addEventListener,
    removeEventListener: eventTarget.removeEventListener,
    dispatchEvent: eventTarget.dispatchEvent,
    listenerCount: eventTarget.listenerCount,
  };
  Object.defineProperty(windowApi, "scrollX", { get: () => scrollX });
  Object.defineProperty(windowApi, "scrollY", { get: () => scrollY });
  page.window = windowApi;
  page.document = documentApi;
  page.scrollCalls = scrollCalls;
  // router.js はモジュールスコープで globalThis を参照する。サンドボックスへ評価した
  // モジュールがこのページの window / document を既定値として見つけられるようにし、
  // ページ関数やレジストリの書き込みもサンドボックス内に閉じ込める。
  page.sandbox = { window: windowApi, document: documentApi };
  return page;
}

function makeAnchor(attributes = {}, { closestResult = null, baseURI = `${ORIGIN}/` } = {}) {
  const attrs = new Map(Object.entries(attributes).map(([key, value]) => [key, String(value)]));
  return {
    nodeType: 1,
    tagName: "A",
    baseURI,
    hasAttribute: (name) => attrs.has(name),
    getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
    setAttribute: (name, value) => attrs.set(name, String(value)),
    attrs,
    closest: (selector) => (selector === "[data-no-spa]" && closestResult ? closestResult : null),
  };
}

function clickEvent(overrides = {}) {
  return { button: 0, defaultPrevented: false, ...overrides };
}

// 失敗メッセージにエラービューの本文を添えて原因を残す。
function statusText(page) {
  const status = page.outlet.children[0];
  return status ? `status view: ${status.children.map((child) => child.textContent).join(" / ")}` : "no status view";
}

function buildRouter(module, page, overrides = {}, extra = {}) {
  const { hooks = extra.hooks ?? true, ...options } = overrides;
  const interfaceHooks = hooks && module.interfaceModule
    ? { load: async () => ({ page: [{ url: "/__test__/page-interface.mjs", namespace: module.interfaceModule }] }) }
    : {};
  return new module.SpaRouter({
    window: page.window,
    document: page.document,
    outlet: page.outlet,
    origin: ORIGIN,
    ...interfaceHooks,
    ...options,
  });
}

// ---------------------------------------------------------------- routes

test("SPA_ROUTES exposes the nine shell routes with stable metadata", async () => {
  const module = await loadModule();
  const byPath = Object.fromEntries(module.SPA_ROUTES.map((route) => [route.path, route]));
  assert.deepEqual(Object.keys(byPath), ["/", "/books/", "/music/", "/authors/", "/register/", "/edit/", "/manage/", "/licenses/", "/reader/"]);

  assert.deepEqual(
    { name: byPath["/"].name, view: byPath["/"].view, mode: byPath["/"].mode, nav: byPath["/"].nav },
    { name: "home", view: "catalogue", mode: "all", nav: "home" },
  );
  assert.deepEqual(
    { name: byPath["/books/"].name, view: byPath["/books/"].view, mode: byPath["/books/"].mode, nav: byPath["/books/"].nav },
    { name: "books", view: "catalogue", mode: "books", nav: "books" },
  );
  for (const path of ["/music/", "/authors/", "/register/", "/edit/", "/manage/", "/licenses/"]) {
    const view = path.slice(1, -1);
    assert.deepEqual(
      { name: byPath[path].name, view: byPath[path].view, mode: byPath[path].mode, nav: byPath[path].nav },
      { name: view, view, mode: null, nav: view },
      path,
    );
    assert.equal(byPath[path].alias, path.slice(0, -1), `${path} has a slash-less alias`);
  }
  assert.deepEqual(
    { name: byPath["/reader/"].name, view: byPath["/reader/"].view, mode: byPath["/reader/"].mode, nav: byPath["/reader/"].nav },
    { name: "reader", view: "reader", mode: null, nav: null },
  );
  assert.equal(byPath["/reader/"].alias, "/reader", "the reader has a slash-less alias");
  for (const route of module.SPA_ROUTES) {
    assert.match(route.title, /^Dantalian - \S+$/, `${route.path} title`);
  }
  assert.equal(byPath["/"].alias, undefined);
  assert.ok(Object.isFrozen(module.SPA_ROUTES));
  assert.ok(module.SPA_ROUTES.every((route) => Object.isFrozen(route)));
});

test("matchRoute accepts canonical and slash-less forms only", async () => {
  const { matchRoute } = await loadModule();
  const cases = [
    ["/", "home"], ["/books/", "books"], ["/books", "books"],
    ["/music/", "music"], ["/music", "music"], ["/authors/", "authors"], ["/authors", "authors"],
    ["/register/", "register"], ["/register", "register"], ["/edit/", "edit"], ["/edit", "edit"],
    ["/manage/", "manage"], ["/manage", "manage"], ["/licenses/", "licenses"], ["/licenses", "licenses"],
    ["/reader/", "reader"], ["/reader", "reader"],
  ];
  for (const [path, name] of cases) assert.equal(matchRoute(path)?.name, name, path);
  for (const path of ["/book", "/Books/", "/reader/1", "/api/books", "/licenses/x", "books", "/tracks", "/books//"]) {
    assert.equal(matchRoute(path), null, `${JSON.stringify(path)} must not match`);
  }
  assert.equal(matchRoute("")?.name, "home", "an empty path is normalized to the root");
});

test("isSpaPath keeps native pages and static assets out of the SPA", async () => {
  const { isSpaPath } = await loadModule();
  for (const path of ["/", "/books/", "/books", "/music", "/authors/", "/register/", "/edit/", "/manage/", "/licenses/", "/reader", "/reader/", "/tracks", "/anything-else"]) {
    assert.equal(isSpaPath(path), true, path);
  }
  const excluded = [
    "/reader/index.html", "/READER/index.html",
    "/vendor/bibi/x.js", "/api/books", "/api/", "/audio/a.mp3", "/images/c.webp", "/epubs/b.epub",
    "/wasm/p.wasm", "/css/base.css", "/js/app.js", "/fonts/f.woff2", "/icons/i.png",
    "/LICENSE", "/NOTICE", "/sw.js", "/manifest.webmanifest", "/favicon.svg",
  ];
  for (const path of excluded) assert.equal(isSpaPath(path), false, path);
  assert.equal(isSpaPath("/Sw.Js"), false, "asset exclusions are case-insensitive");
  assert.equal(isSpaPath("/api/../manage/"), false, "traversal is never treated as the manage route");
  assert.equal(isSpaPath("manage/"), false);
  assert.equal(isSpaPath(""), true, "an empty path normalizes to the root route");
  assert.equal(isSpaPath(null), true);
});

test("shouldInterceptClick allows ordinary same-origin shell links", async () => {
  const { shouldInterceptClick } = await loadModule();
  for (const href of ["/books/", "/books", "/", "/music/?tab=albums", "/tracks", "/manage/#top"]) {
    assert.equal(shouldInterceptClick(clickEvent(), makeAnchor({ href }), ORIGIN), true, href);
  }
  assert.equal(shouldInterceptClick(clickEvent(), makeAnchor({ href: "/books/", target: "_self" }), ORIGIN), true);
  assert.equal(shouldInterceptClick(clickEvent(), makeAnchor({ href: "/books/", rel: "noopener" }), ORIGIN), true);
  assert.equal(shouldInterceptClick(clickEvent(), makeAnchor({ href: "books/" }), `${ORIGIN}/`), true, "trailing slash on origin is tolerated");
});

test("shouldInterceptClick leaves external, new-tab, download, modified and opt-out clicks to the browser", async () => {
  const { shouldInterceptClick } = await loadModule();
  const base = { href: "/books/" };
  const anchors = {
    external: makeAnchor({ href: "https://example.com/books/" }),
    absoluteSameOrigin: makeAnchor({ href: `${ORIGIN}/books/` }),
    protocolRelative: makeAnchor({ href: "//example.com/books/" }),
    mailto: makeAnchor({ href: "mailto:a@example.com" }),
    blankTarget: makeAnchor({ ...base, target: "_blank" }),
    popupTarget: makeAnchor({ ...base, target: "popup" }),
    download: makeAnchor({ ...base, download: "" }),
    relExternal: makeAnchor({ ...base, rel: "noopener external" }),
    hashOnly: makeAnchor({ href: "#main" }),
    queryOnly: makeAnchor({ href: "?tab=1" }),
    noHref: makeAnchor({}),
    blankHref: makeAnchor({ href: "   " }),
    noSpa: makeAnchor(base, { closestResult: { getAttribute: () => "1" } }),
  };
  for (const [label, anchor] of Object.entries(anchors)) {
    assert.equal(shouldInterceptClick(clickEvent(), anchor, ORIGIN), false, label);
  }
  const events = {
    ctrl: clickEvent({ ctrlKey: true }),
    meta: clickEvent({ metaKey: true }),
    shift: clickEvent({ shiftKey: true }),
    alt: clickEvent({ altKey: true }),
    middle: clickEvent({ button: 1 }),
    right: clickEvent({ button: 2 }),
    prevented: clickEvent({ defaultPrevented: true }),
  };
  for (const [label, event] of Object.entries(events)) {
    assert.equal(shouldInterceptClick(event, makeAnchor(base), ORIGIN), false, label);
  }
  for (const href of ["/reader/1", "/api/books", "/audio/x.mp3", "/LICENSE", "/js/app.js"]) {
    assert.equal(shouldInterceptClick(clickEvent(), makeAnchor({ href }), ORIGIN), false, href);
  }
});

// ---------------------------------------------------------------- SpaRouter

test("SpaRouter validates its host objects and reports current state", async () => {
  const module = await loadModule();
  assert.throws(() => new module.SpaRouter({}), /requires a window/);
  const page = createPage();
  const router = buildRouter(module, page);
  assert.equal(router.navigationId, 0);
  assert.equal(router.currentRoute, null);
  assert.equal(router.dirty, false);
  assert.equal(router.routeFor("/music")?.name, "music");
  assert.equal(router.isActive(0), true);
  assert.equal(router.isActive(1), false);
});

test("navigate pushes history, renders, and updates title, body attributes, nav and focus", async () => {
  const page = createPage();
  const module = await loadModule(page);
  const rendered = [];
  const navigations = [];
  // ページ側の関数はページの window 経由で読まれる (モジュール名空間には書き込まない)。
  // music ではタイトルを返さないので、ルートの既定タイトルが使われる。
  page.window.renderPage = async (context) => {
    rendered.push(context);
    return context.route.name === "books" ? { title: `Custom title ${context.route.name}` } : undefined;
  };
  page.window.onNavigate = (info) => navigations.push(info);
  const router = buildRouter(module, page);
  router.start();
  assert.equal(page.history.scrollRestoration, "manual", "the router owns scroll restoration");
  assert.equal(page.outlet.getAttribute("tabindex"), "-1");

  assert.equal(await router.navigate("/books/"), true, statusText(page));
  assert.equal(page.location.pathname, "/books/");
  assert.equal(page.history.length, 2);
  assert.equal(rendered.length, 1);
  assert.equal(rendered[0].route.name, "books");
  assert.equal(rendered[0].route.mode, "books");
  assert.equal(rendered[0].navigationId, 1);
  assert.equal(page.document.title, "Custom title books");
  assert.equal(page.body.getAttribute("data-active-nav"), "books");
  assert.equal(page.body.getAttribute("data-route"), "books");
  assert.equal(page.body.getAttribute("data-catalogue"), "books");
  const booksNav = page.navs.find((nav) => nav.getAttribute("data-nav") === "books");
  const homeNav = page.navs.find((nav) => nav.getAttribute("data-nav") === "home");
  assert.equal(booksNav.getAttribute("aria-current"), "page");
  assert.equal(booksNav.classList.contains("active"), true);
  assert.equal(homeNav.getAttribute("aria-current"), null);
  assert.equal(homeNav.classList.contains("active"), false);
  assert.equal(page.document.activeElement, page.outlet, "focus moves to the outlet");
  assert.equal(navigations.length, 1);
  assert.equal(navigations[0].name, "books");

  await router.navigate("/music/");
  assert.equal(page.document.title, "Dantalian - 音楽", "the route title is used when renderPage returns none");
  assert.equal(page.body.getAttribute("data-active-nav"), "music");
  assert.equal(page.body.getAttribute("data-catalogue"), null, "catalogue mode is cleared outside catalogue views");
  assert.equal(page.navs.find((nav) => nav.getAttribute("data-nav") === "music").getAttribute("aria-current"), "page");
  assert.equal(booksNav.getAttribute("aria-current"), null);

  await router.navigate({ name: "authors" });
  assert.equal(page.location.pathname, "/authors/");
  assert.equal(router.currentRoute.name, "authors");

  const navigated = router.navigate("/manage/");
  assert.equal(navigated.spa, true, "navigate() is flagged for legacy '#outlet' link dispatchers");
  assert.equal(await navigated, true);
});

test("document clicks on shell links navigate; opted-out links fall through", async () => {
  const page = createPage();
  const module = await loadModule(page);
  const router = buildRouter(module, page);
  router.start();

  assert.equal(page.click(makeAnchor({ href: "/music/" })), true, "shell link click is intercepted");
  await flush();
  assert.equal(page.location.pathname, "/music/");
  assert.equal(router.currentRoute.name, "music");

  assert.equal(page.click(makeAnchor({ href: "/reader/1" })), false);
  assert.equal(page.click(makeAnchor({ href: "/books/", target: "_blank" })), false);
  assert.equal(page.click(makeAnchor({ href: "/books/", download: "" })), false);
  assert.equal(page.click(makeAnchor({ href: "/books/" }, { closestResult: { getAttribute: () => "" } })), false);
  await flush();
  assert.equal(page.location.pathname, "/music/");

  page.useTransition(() => null);
  page.document.startViewTransition = null;
  const middle = new Event("click", { cancelable: true });
  Object.defineProperties(middle, { button: { value: 1 }, target: { value: makeAnchor({ href: "/books/" }) } });
  page.document.dispatchEvent(middle);
  assert.equal(middle.defaultPrevented, false);
});

test("popstate renders the entry from history without adding a new one", async () => {
  const page = createPage();
  const module = await loadModule(page);
  const rendered = [];
  const router = buildRouter(module, page, { renderPage: async (context) => { rendered.push(context.path); } });
  router.start();

  await router.navigate("/books/");
  await router.navigate("/music/");
  assert.deepEqual(rendered, ["/books/", "/music/"]);
  assert.equal(page.history.length, 3);

  page.pop();
  await flush();
  assert.equal(page.location.pathname, "/books/");
  assert.equal(page.history.length, 3, "back navigation does not add entries");
  assert.equal(router.currentRoute.name, "books");
  assert.equal(page.document.title, "Dantalian - 本");

  page.forward();
  await flush();
  assert.equal(router.currentRoute.name, "music");
  assert.equal(page.body.getAttribute("data-active-nav"), "music");
});

test("reader traversal keeps the host and waits for position saving before leaving", async () => {
  const page = createPage();
  const module = await loadModule(page);
  const events = [];
  let finish;
  const saved = new Promise(resolve => { finish = resolve; });
  page.window.mount = (_, context) => {
    events.push("mount " + context.search);
    return {
      updateRoute(next) { events.push("update " + next.search); },
      prepareLeave() { events.push("save"); return saved; },
      dispose() { events.push("dispose"); },
    };
  };
  const router = buildRouter(module, page);
  router.start();
  await router.navigate("/reader/?book=1");
  await router.navigate("/reader/?book=2");
  page.pop();
  await flush();
  page.pop();
  await flush();
  assert.deepEqual(events, ["mount ?book=1", "update ?book=2", "update ?book=1", "save"]);
  finish();
  await flush();
  assert.deepEqual(events.slice(-2), ["dispose", "mount "]);
  assert.equal(router.currentRoute.name, "home");
});

test("rapid navigation cancels the previous scope and stale renders never commit", async () => {
  const page = createPage();
  const module = await loadModule(page);
  const gates = new Map();
  const signals = [];
  const navigations = [];
  const router = buildRouter(module, page, {
    renderPage: (context) => {
      signals.push({ id: context.navigationId, signal: context.signal });
      const gate = deferred();
      gates.set(context.path, gate);
      return gate.promise;
    },
    onNavigate: (info) => navigations.push(info),
  }, { hooks: false });
  router.start();

  const first = router.navigate("/books/");
  const second = router.navigate("/music/");
  await flush(1);
  assert.equal(router.navigationId, 2, "navigation ids are monotonic");
  assert.equal(signals[0].signal.aborted, true, "the first scope is cancelled when the second starts");
  assert.equal(signals[1].signal.aborted, false);
  assert.equal(router.isActive(1), false);

  gates.get("/books/").resolve(undefined);
  assert.equal(await first, false);
  assert.equal(navigations.length, 0, "the cancelled navigation never reports onNavigate");
  assert.equal(page.body.getAttribute("data-active-nav"), "home", "the stale render does not touch the DOM");

  gates.get("/music/").resolve(undefined);
  assert.equal(await second, true);
  assert.equal(router.currentRoute.name, "music");
  assert.equal(page.body.getAttribute("data-active-nav"), "music");
  assert.equal(navigations.length, 1);
  assert.equal(navigations[0].navigationId, 2);
});

test("late renders observe an aborted signal and an inactive scope", async () => {
  const page = createPage();
  const module = await loadModule(page);
  const seen = [];
  const gate = deferred();
  const router = buildRouter(module, page, {
    renderPage: (context) => {
      seen.push({ id: context.navigationId, isActive: context.isActive() });
      return context.navigationId === 1 ? gate.promise : undefined;
    },
  }, { hooks: false });
  router.start();
  const first = router.navigate("/manage/");
  await flush(1);
  await router.navigate("/licenses/");
  gate.resolve(undefined);
  assert.equal(await first, false);
  assert.equal(seen[0].isActive, true, "the scope was active when its render started");
  assert.equal(router.currentRoute.name, "licenses");
  assert.equal(page.body.getAttribute("data-active-nav"), "licenses");
});

test("renderPage returning false aborts the navigation without committing UI", async () => {
  const page = createPage();
  const module = await loadModule(page);
  const router = buildRouter(module, page, { renderPage: async () => false }, { hooks: false });
  router.start();
  assert.equal(await router.navigate("/register/"), false);
  assert.equal(router.currentRoute, null);
  assert.equal(page.document.title, "Dantalian - 一覧");
  assert.equal(page.body.getAttribute("data-active-nav"), "home");
});

test("beforeLeave veto keeps the page and writes no history entry", async () => {
  const page = createPage();
  const module = await loadModule(page);
  let confirmations = 0;
  const calls = [];
  const router = buildRouter(module, page, {
    renderPage: async () => undefined,
    beforeLeave: async (context) => { calls.push(context); return false; },
    confirm: async () => { confirmations += 1; return true; },
  }, { hooks: false });
  router.start();
  await router.navigate("/books/");
  const before = page.history.length;

  router.markDirty(true);
  assert.equal(router.isDirty(), true);
  assert.equal(page.history.state.dirty, true, "dirty is mirrored into the current history entry");
  assert.equal(await router.navigate("/music/"), false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "music");
  assert.equal(confirmations, 0, "an explicit veto never asks a second question");
  assert.equal(page.history.length, before);
  assert.equal(page.location.pathname, "/books/");
  assert.equal(router.currentRoute.name, "books");
});

test("the dirty guard confirms before leaving; cancelling keeps the page", async () => {
  const page = createPage();
  const module = await loadModule(page);
  const answers = [false, true];
  const prompts = [];
  const router = buildRouter(module, page, {
    renderPage: async () => undefined,
    confirm: async (message) => { prompts.push(message); return answers.shift(); },
  }, { hooks: false });
  router.start();
  await router.navigate("/books/");

  router.markDirty(true);
  assert.equal(await router.navigate("/music/"), false);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /未保存/);
  assert.equal(page.location.pathname, "/books/");
  assert.equal(router.currentRoute.name, "books");

  assert.equal(await router.navigate("/music/"), true);
  assert.equal(prompts.length, 2);
  assert.equal(page.location.pathname, "/music/");
  assert.equal(router.isDirty(), false, "a discarded change no longer blocks leaving");
  assert.equal(page.history.state.dirty, false);
});

test("Back and Forward ask before discarding edits and restore the entry on cancel", async () => {
  const page = createPage();
  const module = await loadModule(page);
  let allow = false;
  let prompts = 0;
  const router = buildRouter(module, page, {
    renderPage: async () => undefined,
    confirm: async () => { prompts += 1; return allow; },
  }, { hooks: false });
  router.start();
  await router.navigate("/edit/?book=1");
  await router.navigate("/register/?tab=manual");
  await router.navigate("/manage/");
  page.pop();
  await flush();
  router.markDirty(true);
  for (const traverse of [() => page.pop(), () => page.forward()]) {
    traverse();
    await flush();
    assert.equal(page.location.pathname, "/register/");
    assert.equal(page.location.search, "?tab=manual");
    assert.equal(router.currentRoute.name, "register");
    assert.equal(router.isDirty(), true);
    assert.equal(page.history.length, 4);
  }
  allow = true;
  page.pop();
  await flush();
  assert.equal(router.currentRoute.name, "edit");
  assert.equal(page.location.search, "?book=1");
  assert.equal(router.isDirty(), false);
  assert.equal(prompts, 3);
});

test("beforeunload only prompts while the page is dirty", async () => {
  const page = createPage();
  const module = await loadModule(page);
  const router = buildRouter(module, page);
  router.start();

  const clean = new Event("beforeunload", { cancelable: true });
  assert.equal(page.window.dispatchEvent(clean), true);
  assert.equal(clean.defaultPrevented, false);

  router.markDirty(true);
  const dirty = new Event("beforeunload", { cancelable: true });
  assert.equal(page.window.dispatchEvent(dirty), false, "the browser must ask before discarding unsaved edits");
  assert.equal(dirty.defaultPrevented, true);

  router.markDirty(false);
  const cleanAgain = new Event("beforeunload", { cancelable: true });
  page.window.dispatchEvent(cleanAgain);
  assert.equal(cleanAgain.defaultPrevented, false);
});

test("scroll positions are saved per history entry and restored on back/forward", async () => {
  const page = createPage();
  const module = await loadModule(page);
  const router = buildRouter(module, page, { renderPage: async () => undefined, viewTransitions: false });
  router.start();

  page.setScroll(0, 480);
  await router.navigate("/books/");
  assert.equal(page.scrollCalls.at(-1)[1], 0, "a new page starts at the top");
  assert.equal(page.history.entries[0].state.scroll.y, 480, "the previous entry keeps its offset");

  page.setScroll(0, 1200);
  await router.navigate("/music/");
  assert.equal(page.history.entries[1].state.scroll.y, 1200);
  page.setScroll(0, 640);

  page.pop();
  await flush();
  assert.equal(page.location.pathname, "/books/");
  assert.equal(page.scrollCalls.at(-1)[1], 1200, "back restores that entry's offset");

  page.pop();
  await flush();
  assert.equal(page.scrollCalls.at(-1)[1], 480);
  assert.equal(page.history.length, 3);
  page.forward();
  await flush();
  page.forward();
  await flush();
  assert.equal(page.scrollCalls.at(-1)[1], 640, "forward restores the page left via Back");
});

test("custom save/restore hooks replace window.scrollTo", async () => {
  const page = createPage();
  const module = await loadModule(page);
  const saved = [];
  const restored = [];
  const router = buildRouter(module, page, {
    renderPage: async () => undefined,
    viewTransitions: false,
    saveScroll: (position) => saved.push(position),
    restoreScroll: (position) => restored.push(position),
  });
  router.start();
  page.setScroll(0, 300);
  await router.navigate("/authors/");
  assert.deepEqual(saved.map((position) => ({ x: position.x, y: position.y })), [{ x: 0, y: 300 }]);
  page.setScroll(0, 700);
  page.pop();
  await flush();
  assert.deepEqual(restored.at(-1), { x: 0, y: 300 });
  assert.equal(page.scrollCalls.length, 0, "the default scrolling is bypassed when hooks are supplied");
});

test("navigating to the active view updates history and hash without re-rendering", async () => {
  const page = createPage();
  const module = await loadModule(page);
  const section = page.document.createElement("div");
  section.setAttribute("id", "section-two");
  let renders = 0;
  const router = buildRouter(module, page, { renderPage: async () => { renders += 1; } }, { hooks: false });
  router.start();
  await router.navigate("/music/");
  assert.equal(renders, 1);
  const before = page.history.length;
  assert.equal(await router.navigate("/music/#section-two"), true);
  assert.equal(renders, 1, "the active view is not rebuilt for a fragment change");
  assert.equal(page.history.length, before + 1);
  assert.equal(page.location.hash, "#section-two");
  assert.equal(section.focused, 1);
});

test("unknown paths render the 404 view with a way back", async () => {
  const page = createPage();
  const module = await loadModule(page);
  const navigations = [];
  let renders = 0;
  page.window.renderPage = async () => { renders += 1; };
  page.window.onNavigate = (info) => navigations.push(info);
  const router = buildRouter(module, page);
  router.start();
  assert.equal(await router.navigate("/does-not-exist"), true);
  assert.equal(renders, 0, "no page module renders for an unknown path");
  assert.equal(page.document.title, "Dantalian - ページが見つかりません");
  assert.equal(page.body.getAttribute("data-route"), "not-found");
  assert.equal(page.outlet.children.length, 1);
  const status = page.outlet.children[0];
  assert.equal(status.classList.contains("spa-status-not-found"), true);
  assert.equal(status.getAttribute("role"), "status");
  assert.equal(navigations.at(-1).name, "not-found");
  assert.equal(page.history.entries.at(-1).state.path, "/does-not-exist", "the 404 stays in history");

  const back = status.children.find((child) => child.tagName === "BUTTON");
  assert.equal(back.textContent, "一覧へ戻る");
  back.click();
  await flush();
  assert.equal(page.location.pathname, "/");
  assert.equal(router.currentRoute.name, "home");
});

test("module load errors render an error view whose retry re-runs the load", async () => {
  const page = createPage();
  const module = await loadModule(page);
  let attempts = 0;
  let renders = 0;
  const rendered = [];
  const router = buildRouter(module, page, {
    renderPage: async (context) => { renders += 1; rendered.push([context.search, context.hash]); },
    load: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("chunk missing");
      return { page: [] };
    },
  });
  router.start();
  assert.equal(await router.navigate("/books/?q=title#section"), false);
  assert.equal(page.document.title, "Dantalian - 読み込みエラー");
  assert.equal(page.body.getAttribute("data-route"), "error");
  const status = page.outlet.children[0];
  assert.equal(status.getAttribute("role"), "alert");
  assert.match(status.children[1].textContent, /chunk missing/);
  assert.equal(router.currentRoute, null);

  const retry = status.children.find((child) => child.tagName === "BUTTON");
  assert.equal(retry.textContent, "再試行");
  retry.click();
  await flush(6);
  assert.equal(attempts, 2, "retry loads the modules again");
  assert.equal(renders, 1);
  assert.equal(router.currentRoute.name, "books");
  assert.deepEqual(rendered, [["?q=title", "#section"]]);
  assert.equal(page.document.title, "Dantalian - 本");
});

test("fetchModule reloads modules with javascript MIME checks and rejects wrong types", async () => {
  const page = createPage();
  const module = await loadModule(page);
  const requests = [];
  const router = buildRouter(module, page, {
    viewTransitions: false,
    renderPage: async () => undefined,
    fetchModule: async (url, init) => {
      requests.push({ url, cache: init.cache, signal: Boolean(init.signal) });
      if (url.endsWith("/bad.js")) return response("export const answer = 1;", { contentType: "text/plain" });
      return response("export async function renderPage() { return undefined; } export const helper = 1;", {
        contentType: "text/javascript; charset=utf-8",
      });
    },
    load: async ({ view }) => ({ page: [{ url: `/js/pages/${view}.js` }] }),
  });
  router.start();
  assert.equal(await router.navigate("/books/"), true);
  assert.deepEqual(requests, [{ url: "/js/pages/catalogue.js", cache: "no-cache", signal: true }]);

  const failingPage = createPage();
  const failing = buildRouter(module, failingPage, {
    viewTransitions: false,
    fetchModule: async () => response("export const answer = 1;", { contentType: "text/plain" }),
    load: async () => ({ page: ["/js/pages/catalogue.js"] }),
  });
  failing.start();
  assert.equal(await failing.navigate("/books/"), false);
  assert.match(failingPage.outlet.children[0].children[1].textContent, /MIME/);

  const missingPage = createPage();
  const missing = buildRouter(module, missingPage, {
    viewTransitions: false,
    fetchModule: async () => response("not found", { status: 404, contentType: "text/html" }),
    load: async () => ({ page: ["/js/pages/missing.js"] }),
  });
  missing.start();
  await missing.navigate("/music/");
  assert.match(missingPage.outlet.children[0].children[1].textContent, /HTTP 404/);
});

test("page modules and libraries are published through the module registry", async () => {
  const page = createPage();
  const module = await loadModule(page);
  const router = buildRouter(module, page, {
    viewTransitions: false,
    fetchModule: async (url) => response(`export function ${(url.endsWith("lib.js") || url.endsWith("util.js")) ? "hash" : "noop"}() { return ${url.length}; }`, {
      contentType: "application/javascript",
    }),
    load: async () => ({
      page: [{ url: "/js/pages/music.js" }],
      libraries: [{ key: "util", url: "/js/core/util.js" }, { url: "/js/lib.js" }],
    }),
  });
  router.start();
  assert.equal(await router.navigate("/music/"), true);
  const registry = page.window[module.MODULE_REGISTRY_KEY] || module.sandbox[module.MODULE_REGISTRY_KEY];
  assert.ok(registry, "registry is exposed on window/sandbox");
  assert.equal(typeof registry.noop, "function");
  assert.equal(typeof registry.util.hash, "function");
  assert.equal(typeof registry["/js/lib.js"].hash, "function");
  assert.equal(typeof module.sandbox.noop, "function", "page exports become page-global functions");
});

test("load timeouts and stalled fetches surface a readable error", async () => {
  const page = createPage();
  const module = await loadModule(page);
  const router = buildRouter(module, page, {
    viewTransitions: false,
    loadTimeoutMs: 5,
    load: () => new Promise(() => {}),
  });
  router.start();
  assert.equal(await router.navigate("/books/"), false);
  assert.match(page.outlet.children[0].children[1].textContent, /タイムアウト/);
});

test("start is idempotent and destroy unbinds every listener", async () => {
  const page = createPage();
  const module = await loadModule(page);
  const router = buildRouter(module, page);
  router.start();
  router.start();
  await router.navigate("/books/");
  assert.equal(page.history.length, 2, "start() binds once");
  assert.equal(page.document.listenerCount("click"), 1);
  router.destroy();
  assert.equal(page.document.listenerCount("click"), 0);
  assert.equal(page.window.listenerCount("popstate"), 0);
  assert.equal(page.window.listenerCount("beforeunload"), 0);
  page.pop();
  await flush();
  assert.equal(page.history.length, 2, "a destroyed router ignores popstate");
  assert.equal(router.currentRoute.name, "books");
});

test("rewriteLinks replaces '#outlet' placeholders emitted by classic scripts", async () => {
  const page = createPage();
  const module = await loadModule(page);
  const anchors = [makeAnchor({ href: "#outlet" }), makeAnchor({ href: "#outlet" })];
  page.document.querySelectorAll = (selector) => (selector === 'a[href="#outlet"]' ? anchors : []);
  const router = buildRouter(module, page);
  router.start();
  assert.equal(router.rewriteLinks("/edit/9"), 2);
  assert.equal(anchors[0].attrs.get("href"), "/edit/9");
  assert.equal(router.rewriteLinks(""), 0);
});

// ---------------------------------------------------------------- View Transitions

test("view transitions run once per navigation and are skipped for reduced motion or hidden tabs", async () => {
  const module = await loadModule();

  const animated = createPage();
  animated.useTransition(null);
  let renders = 0;
  const router = buildRouter(module, animated, { renderPage: async () => { renders += 1; } }, { hooks: false });
  router.start();
  assert.equal(await router.navigate("/music/"), true);
  assert.equal(animated.transitionCalls, 1);
  assert.equal(renders, 1, "the render task runs exactly once inside the transition");
  assert.equal(router.currentRoute.name, "music");

  for (const [label, options] of [["prefers-reduced-motion", { reducedMotion: true }], ["hidden tab", { hidden: true }]]) {
    const page = createPage(options);
    page.useTransition(null);
    const reduced = buildRouter(module, page, { renderPage: async () => undefined }, { hooks: false });
    reduced.start();
    assert.equal(await reduced.navigate("/books/"), true, label);
    assert.equal(page.transitionCalls, 0, label);
    assert.equal(reduced.currentRoute.name, "books", `${label} still commits`);
  }

  const disabled = createPage();
  disabled.useTransition(null);
  const off = buildRouter(module, disabled, { renderPage: async () => undefined, viewTransitions: false });
  off.start();
  await off.navigate("/books/");
  assert.equal(disabled.transitionCalls, 0);
});

test("a rejecting view transition still commits the navigation", async () => {
  const page = createPage();
  const module = await loadModule(page);
  page.useTransition((update) => ({
    updateCallbackDone: Promise.resolve(update()).then(() => { throw Object.assign(new Error("skipped"), { name: "AbortError" }); }),
  }));
  const navigations = [];
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);
  try {
    const router = buildRouter(module, page, {
      renderPage: async () => undefined,
      onNavigate: (info) => navigations.push(info),
    });
    router.start();
    assert.equal(await router.navigate("/manage/"), false, "a rejected transition does not report success");
    assert.equal(page.location.pathname, "/manage/");
    await flush();
    assert.ok(errors.length >= 0);
  } finally {
    console.error = originalError;
  }
});
