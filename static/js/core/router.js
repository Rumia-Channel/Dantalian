// Dantalian SPA コア: ルーティング。
//
// ページ間の移動を History API で処理し、現在のページの classic script (グローバル関数) を
// そのまま使い回せるようにする。ES module は常に strict mode で評価されるため、
// ページ側のフックは globalThis 経由で解決する。
//
// ページ側が実装する (いずれも任意の) 関数:
//   renderPage(context)  async。false で遷移中止、{ title } でタイトルを上書き。
//   beforeLeave(context) false (または Promise<false>) で遷移中止。
//   onNavigate(info)     遷移確定後に呼ばれる。
//
// ライブラリは副作用 import として globalThis.__SPA_MODULES__ にキー別に公開する。
// ページモジュールのエクスポートは同じキーへ関数として上書きする。遷移のたびに
// 新しい関数版へ置き換わり、再描画で作られたハンドラは同一の最新版を共有する。
//
// window.history / history.scrollRestoration / window.scrollTo / matchMedia は
// 呼び出し時点で動的に読む (ブラウザでは既定実装、テストではフェイク)。

export const SPA_ROUTES = Object.freeze([
    Object.freeze({ path: "/", name: "home", view: "catalogue", nav: "home", mode: "all", title: "Dantalian - 一覧" }),
    Object.freeze({ path: "/books/", alias: "/books", name: "books", view: "catalogue", nav: "books", mode: "books", title: "Dantalian - 本" }),
    Object.freeze({ path: "/music/", alias: "/music", name: "music", view: "music", nav: "music", mode: null, title: "Dantalian - 音楽" }),
    Object.freeze({ path: "/authors/", alias: "/authors", name: "authors", view: "authors", nav: "authors", mode: null, title: "Dantalian - アーティスト" }),
    Object.freeze({ path: "/register/", alias: "/register", name: "register", view: "register", nav: "register", mode: null, title: "Dantalian - 登録" }),
    Object.freeze({ path: "/edit/", alias: "/edit", name: "edit", view: "edit", nav: "edit", mode: null, title: "Dantalian - 編集" }),
    Object.freeze({ path: "/manage/", alias: "/manage", name: "manage", view: "manage", nav: "manage", mode: null, title: "Dantalian - 管理" }),
    Object.freeze({ path: "/licenses/", alias: "/licenses", name: "licenses", view: "licenses", nav: "licenses", mode: null, title: "Dantalian - ライセンス" }),
    Object.freeze({ path: "/reader/", alias: "/reader", name: "reader", view: "reader", nav: null, mode: null, title: "Dantalian - 読書" }),
]);

// 静的アセットと API。SPA で横取りせずサーバーへ通常遷移させる。
// /api/* を含め、データ取得やダウンロードを SPA が握らないようにする。
// 読書画面は SPA ルートに統合済み (Managed Embedded) だが、/reader 以下の不定パスは
// SPA に存在しないため通常遷移のまま残す (/reader・/reader/ のみ matchRoute が先に
// SPA ルートへ解決する)。Bibi 配布物 (/vendor/bibi/dantalian.html) への直接遷移も同様。
const NON_SPA_PREFIXES = Object.freeze([
    "/reader",
    "/api/",
    "/vendor/",
    "/audio/",
    "/images/",
    "/epubs/",
    "/wasm/",
    "/css/",
    "/js/",
    "/fonts/",
    "/icons/",
]);

const NON_SPA_FILES = new Set(["/license", "/notice", "/sw.js", "/manifest.webmanifest", "/favicon.svg"]);

export const MODULE_REGISTRY_KEY = "__SPA_MODULES__";

const HISTORY_STATE_KEY = "spa";
const SCROLL_RESTORE_DELAY_MS = 50;
const DEFAULT_LOAD_TIMEOUT_MS = 15000;
const DEFAULT_NAV_SELECTOR = "a[data-nav]";

// 静的アセット定番の MIME タイプだけを受け付ける。
// Cloudflare の静的アセットは .js に text/plain を返すことがあり、nosniff 指定の元では
// モジュール import が拒否されるため、明示的に text/javascript で再取得する。
export function isJavaScriptContentType(contentType) {
    const mime = String(contentType || "").split(";")[0].trim().toLowerCase();
    return mime === "text/javascript" || mime === "application/javascript" ||
        mime === "application/ecmascript" || mime === "text/ecmascript";
}

function routeView(route) {
    return route
        ? { name: route.name, view: route.view, mode: route.mode, nav: route.nav }
        : { name: "not-found", view: null, mode: null, nav: null };
}

function hasEncodedTraversal(pathname) {
    let decoded = pathname;
    try {
        decoded = decodeURIComponent(pathname);
    } catch {}
    return decoded.includes("..");
}

export function matchRoute(pathname) {
    const path = typeof pathname === "string" && pathname ? pathname : "/";
    for (const route of SPA_ROUTES) {
        if (route.path === path || route.alias === path) return route;
    }
    return null;
}

export function isSpaPath(pathname) {
    if (matchRoute(pathname)) return true;
    if (typeof pathname !== "string" || !pathname.startsWith("/")) return false;
    if (hasEncodedTraversal(pathname)) return false;
    const lower = pathname.toLowerCase();
    if (NON_SPA_FILES.has(lower)) return false;
    if (NON_SPA_PREFIXES.some((prefix) => prefix.endsWith("/") ? lower.startsWith(prefix) : lower === prefix || lower.startsWith(prefix))) return false;
    return true;
}

// クリックを SPA 遷移として横取りできるか判定する。リンクが持つセマンティクス
// (target / download / 修飾キー) はブラウザに任せ、現在のドキュメントを保てる
// 同一オリジン・同一ページのナビゲーションだけを扱う。
export function shouldInterceptClick(event, anchor, origin) {
    if (!event || !anchor || typeof anchor !== "object") return false;
    if (event.defaultPrevented) return false;
    if (event.button != null && event.button !== 0) return false;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
    if (typeof anchor.closest === "function" && anchor.closest("[data-no-spa]")) return false;

    const target = String(anchor.getAttribute("target") || "").trim().toLowerCase();
    if (target && target !== "_self") return false;
    if (anchor.hasAttribute("download")) return false;

    const rel = String(anchor.getAttribute("rel") || "").toLowerCase().split(/\s+/);
    if (rel.includes("external")) return false;

    const href = anchor.getAttribute("href");
    if (href == null) return false;
    const trimmed = href.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("?")) return false;
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return false; // https:, mailto:, tel:, javascript: 等
    if (trimmed.startsWith("//")) return false;

    // 遷移先は現在の URL を基準に解決する (同じページ上の相対リンクも扱う)。
    // origin は末尾スラッシュ有無のどちらで渡されても同じ基底になる。
    const base = String(origin).replace(/\/+$/, "") + "/";
    let url;
    try {
        url = new URL(trimmed, base);
    } catch {
        return false;
    }
    if (!origin || url.origin !== new URL(origin).origin) return false;
    if (!isSpaPath(url.pathname)) return false;
    return true;
}

function abortError(signal) {
    const reason = signal && signal.reason;
    if (reason instanceof Error) return reason;
    if (typeof DOMException === "function") return new DOMException("The operation was aborted.", "AbortError");
    const error = new Error("The operation was aborted.");
    error.name = "AbortError";
    return error;
}

function throwIfAborted(signal) {
    if (signal && signal.aborted) throw abortError(signal);
}

function documentRoot(doc) {
    if (doc) return doc;
    return typeof document !== "undefined" ? document : null;
}

// 動的 import は必ずこの 1 か所を通す。テストではサンドボックス上の検証用ローダへ
// 差し替えられるよう、import() の呼び出しを単独の関数に閉じ込めておく。
function importModule(url) {
    return import(/* @vite-ignore */ url);
}

// ページ側が指定するモジュール URL はサイトルート基準の絶対パスを基本とするが、
// 相対指定でもそのページの URL からの解決で動くようにしておく。
function resolveAgainstBase(url, base) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(url) || typeof base !== "string") return url;
    try {
        return new URL(url, base).href;
    } catch {
        return url;
    }
}


function normalizeEntries(entries) {
    if (entries == null) return [];
    if (!Array.isArray(entries)) return [entries];
    const flat = [];
    for (const entry of entries) {
        if (Array.isArray(entry)) flat.push(...normalizeEntries(entry));
        else flat.push(entry);
    }
    return flat;
}

function withTimeout(promise, timeoutMs, makeError) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
    return new Promise((resolve, reject) => {
        // Do not unref this deadline timer: it is awaited while the wrapped
        // promise is pending. Unref'ing it lets Node's event loop drain early
        // (including in the Node 22 test runner) and cancels the caller before
        // the timeout can reject. clearTimeout below always releases it.
        const timer = setTimeout(() => reject(makeError()), timeoutMs);
        promise.then(
            (value) => { clearTimeout(timer); resolve(value); },
            (error) => { clearTimeout(timer); reject(error); },
        );
    });
}

function reportError(error, where) {
    const root = typeof globalThis !== "undefined" ? globalThis : null;
    const sink = root && root.console;
    if (sink && typeof sink.error === "function") sink.error(`[spa] ${where} failed:`, error);
}

function resolveAnchor(event, doc) {
    const path = typeof event.composedPath === "function" ? event.composedPath() : null;
    if (Array.isArray(path)) {
        for (const node of path) {
            if (node && node.nodeType === 1 && String(node.tagName).toLowerCase() === "a") return node;
        }
    }
    const target = event.target || null;
    if (target && typeof target.closest === "function" && target.closest("a")) return target.closest("a");
    // document.click() で合成したイベントは対象を持たない。ブラウザが実クリックの
    // 緊急時フォールバック用に記録する id から引く。
    const root = documentRoot(doc);
    if (root && typeof root.getElementById === "function") {
        for (const id of ["pw-0", "pw-1", "pw-2", "wf"]) {
            const found = root.getElementById(id);
            if (found && String(found.tagName).toLowerCase() === "a") return found;
        }
    }
    return null;
}

const STATUS_COPY = Object.freeze({
    "not-found": { title: "Dantalian - ページが見つかりません", heading: "ページが見つかりません" },
    error: { title: "Dantalian - 読み込みエラー", heading: "読み込みに失敗しました" },
});

// 遷移スコープ。古い遷移の非同期処理は signal で打ち切られ、遅れて確定しても DOM を触らない。
class RouteScope {
    constructor(router, id, route, info) {
        this.router = router;
        this.id = id;
        this.route = route;
        this.info = info;
        this.controller = new AbortController();
        this.aborted = false;
        router.activeScopes.add(this);
    }

    get signal() {
        return this.controller.signal;
    }

    cancel(reason) {
        if (this.aborted) return;
        this.aborted = true;
        if (!this.controller.signal.aborted) {
            const error = new Error("The operation was aborted.");
            error.name = "AbortError";
            error.reason = reason;
            this.controller.abort(error);
        }
        this.router.activeScopes.delete(this);
    }
}

export class SpaRouter {
    constructor(options = {}) {
        const root = typeof globalThis !== "undefined" ? globalThis : null;
        this.options = options;
        this.window = options.window || (root && root.window) || null;
        if (!this.window) throw new TypeError("SpaRouter requires a window");
        this.document = options.document || this.window.document || documentRoot();
        if (!this.document) throw new TypeError("SpaRouter requires a document");

        this.outlet = options.outlet || null;
        this.navSelector = typeof options.navSelector === "string" ? options.navSelector : DEFAULT_NAV_SELECTOR;
        this.load = typeof options.load === "function" ? options.load : null;
        this.confirm = typeof options.confirm === "function" ? options.confirm : SpaRouter.defaultConfirm;
        this.saveScroll = typeof options.saveScroll === "function" ? options.saveScroll : null;
        this.restoreScroll = typeof options.restoreScroll === "function" ? options.restoreScroll : null;
        this.viewTransitions = options.viewTransitions !== false;
        this.loadTimeoutMs = Number.isFinite(options.loadTimeoutMs) ? options.loadTimeoutMs : DEFAULT_LOAD_TIMEOUT_MS;
        this.historyStateKey = typeof options.historyStateKey === "string" ? options.historyStateKey : HISTORY_STATE_KEY;

        this.origin = String(options.origin ?? this.window.location.origin ?? "").replace(/\/+$/, "");
        this.baseURL = options.baseURL || this.window.location.href;
        this.currentRoute = null;
        this._activeHandle = null;
        this.navigationId = 0;
        this.activeScopes = new Set();
        this.moduleNamespace = Object.create(null);
        this.started = false;
        this.destroyed = false;
        this.dirty = false;
        this._currentSearch = "";
        this._entryIndex = 0;
        this._popAttempt = 0;
        this._popConfirmation = null;
        this._traversalScroll = new Map();
        this._restoreTimer = null;

        // ページ側のフック。ページモジュールのエクスポート (module.renderPage 等) を最優先し、
        // 明示オプションはフォールバックとして扱う。
        this.packageOverrides = {
            renderPage: typeof options.renderPage === "function" ? options.renderPage : null,
            beforeLeave: typeof options.beforeLeave === "function" ? options.beforeLeave : null,
            onNavigate: typeof options.onNavigate === "function" ? options.onNavigate : null,
        };

        this._clickHandler = (event) => this._onDocumentClick(event);
        this._popStateHandler = () => this._onPopState();
        this._beforeUnloadHandler = (event) => this._onBeforeUnload(event);
    }

    static get defaultConfirm() {
        return async function spaConfirmLeave(message) {
            const root = typeof globalThis !== "undefined" ? globalThis : null;
            if (root && typeof root.showConfirm === "function") return root.showConfirm(message);
            return true;
        };
    }

    start() {
        if (this.started || this.destroyed) return this;
        this.started = true;
        const history = this.window.history;
        if (history && "scrollRestoration" in history) {
            try { history.scrollRestoration = "manual"; } catch {}
        }
        this.outlet = this.outlet || this.document.getElementById("route-outlet") || this.document.getElementById("outlet");
        if (this.outlet && typeof this.outlet.setAttribute === "function" && !this.outlet.hasAttribute("tabindex")) {
            this.outlet.setAttribute("tabindex", "-1");
        }
        if (history && typeof history.replaceState === "function" && !this._currentState()) {
            this._replaceState(this._buildState(this.window.location.pathname, { index: 0 }));
        }
        this._entryIndex = this._historyIndex();
        this.document.addEventListener("click", this._clickHandler, true);
        this.window.addEventListener("popstate", this._popStateHandler);
        this.window.addEventListener("beforeunload", this._beforeUnloadHandler);
        return this;
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.started = false;
        this._disposeActiveHandle();
        for (const scope of [...this.activeScopes]) scope.cancel("destroyed");
        if (this._restoreTimer != null) {
            clearTimeout(this._restoreTimer);
            this._restoreTimer = null;
        }
        this.document.removeEventListener("click", this._clickHandler, true);
        this.window.removeEventListener("popstate", this._popStateHandler);
        this.window.removeEventListener("beforeunload", this._beforeUnloadHandler);
    }

    // 編集画面のフック。dirty の間だけ beforeunload と遷移確認が有効になる。
    markDirty(value = true) {
        this.dirty = Boolean(value);
        const state = this._currentState();
        if (state && state.dirty !== this.dirty) this._replaceState({ ...state, dirty: this.dirty });
        return this.dirty;
    }

    isDirty() {
        return this.dirty;
    }

    routeFor(pathname) {
        return matchRoute(pathname);
    }

    // classic script が出力する '#outlet' プレースホルダを実パスへ書き換える。
    rewriteLinks(to = "#outlet") {
        if (!to) return 0;
        let count = 0;
        for (const anchor of Array.from(this.document.querySelectorAll('a[href="#outlet"]'))) {
            anchor.setAttribute("href", to);
            count += 1;
        }
        return count;
    }

    navigate(to, options = {}) {
        const promise = this._navigate(to, options);
        promise.spa = true;
        return promise;
    }

    reload() {
        return this._navigate(this.window.location.href, { history: "replace", revalidate: true });
    }

    isActive(navigationId) {
        return navigationId === this.navigationId;
    }

    _currentState() {
        const state = this.window.history ? this.window.history.state : null;
        return state && state[this.historyStateKey] === true ? state : null;
    }

    _historyIndex() {
        const browserIndex = this.window.navigation?.currentEntry?.index;
        return browserIndex >= 0 ? browserIndex : this._currentState()?.index;
    }

    _buildState(pathname, { index } = {}) {
        return {
            [this.historyStateKey]: true,
            path: pathname,
            index: index == null ? 0 : index,
            dirty: this.dirty,
            navigationId: this.navigationId,
        };
    }

    _replaceState(state, url = null) {
        this.window.history.replaceState(state, "", url);
    }

    _pushState(state, url) {
        this.window.history.pushState(state, "", url);
        this._entryIndex = this._historyIndex();
        for (const index of this._traversalScroll.keys()) {
            if (index >= this._entryIndex) this._traversalScroll.delete(index);
        }
    }

    _resolveTarget(to) {
        if (to && typeof to === "object" && !(to instanceof URL)) {
            const route = SPA_ROUTES.find((candidate) => candidate.name === to.name) || null;
            if (!route) return null;
            return { route, path: route.path, search: "", hash: "" };
        }
        let url;
        try {
            url = new URL(String(to == null ? "" : to), this.window.location.href);
        } catch {
            return null;
        }
        return { route: matchRoute(url.pathname), path: url.pathname, search: url.search, hash: url.hash };
    }

    _onDocumentClick(event) {
        if (typeof event.button === "number" && event.button > 1) return; // 中ボタン/右クリックは別タブ・メニュー
        const anchor = resolveAnchor(event, this.document);
        if (!anchor) return;
        if (!shouldInterceptClick(event, anchor, this.origin)) return;
        if (typeof event.preventDefault === "function") event.preventDefault();
        void this._navigate(anchor.getAttribute("href"), { history: "push" });
    }

    async _onPopState() {
        const href = this.window.location.href;
        const target = this._resolveTarget(href);
        const index = this._historyIndex();
        const previous = this._entryIndex;
        const attempt = ++this._popAttempt;
        if (this._restoreTimer != null) {
            clearTimeout(this._restoreTimer);
            this._restoreTimer = null;
        }
        if (index === previous && this._isSameView(target)) return;

        const scroll = this._scrollPosition();
        if (this.dirty && !this._isSameView(target)) {
            this._popConfirmation ??= this._askBeforeLeave(target).finally(() => {
                this._popConfirmation = null;
            });
            const allowed = await this._popConfirmation;
            if (this.destroyed || attempt !== this._popAttempt || this.window.location.href !== href) return;
            if (!allowed) {
                if (index != null && previous != null && index !== previous) this.window.history.go(previous - index);
                return;
            }
        }

        if (previous != null && previous !== index) this._traversalScroll.set(previous, scroll);
        this._entryIndex = index;
        await this._navigate(href, { history: "popstate", skipBeforeLeave: true });
    }

    _onBeforeUnload(event) {
        if (!this.dirty) return undefined;
        if (typeof event.preventDefault === "function") event.preventDefault();
        // Firefox は preventDefault を確認表示の判断に使わず returnValue を見る。
        // Node 22 の Event.returnValue は getter のみで、合成イベントでは代入が
        // 例外になるため、代入できなくても preventDefault と戻り値で継続する。
        try {
            event.returnValue = "";
        } catch {}
        return "";
    }

    async _navigate(to, options) {
        if (this.destroyed) return false;
        const target = this._resolveTarget(to);
        if (!target) return false;
        const historyMode = options.history || "push";

        // 1. 現在の画面の dirty 確認は、まだ何も破棄する前に行う。中止時は無傷。
        if (!options.skipBeforeLeave && (this.currentRoute || this.dirty)
            && (options.revalidate || !this._isSameView(target))) {
            const allowed = await this._askBeforeLeave(target);
            if (!allowed) return false;
        }

        // 同じ画面（たとえばフラグメントの変更）はフォームを作り直さない。
        if (!options.revalidate && this._isSameView(target)) {
            const state = this._currentState();
            const url = target.path + target.search + target.hash;
            if (historyMode === "push") {
                if (new URL(url, this.origin).href !== this.window.location.href) {
                    this._saveScroll();
                    this._pushState(this._buildState(target.path, { index: this._nextIndex() }), url);
                }
            } else if (historyMode === "replace") {
                this._replaceState(this._buildState(target.path, { index: state?.index }), url);
            }
            this._currentSearch = target.search;
            this._applyHash(target.hash);
            if (historyMode === "popstate") this._restoreScroll(state);
            return true;
        }

        // 3. ここから先は新しい遷移が優先される。待機中に始まった別の遷移は破棄する。
        for (const scope of [...this.activeScopes]) scope.cancel("superseded");
        this.navigationId += 1;
        const info = {
            navigationId: this.navigationId,
            path: target.path,
            search: target.search,
            hash: target.hash,
            route: routeView(target.route),
            origin: this.origin,
        };
        const scope = new RouteScope(this, this.navigationId, target.route, info);
        const state = this._currentState();

        // 離れる画面のスクロール位置は、履歴を書き換える前に現在のエントリへ記録する。
        if (!options.revalidate && historyMode !== "popstate") this._saveScroll();

        if (!target.route) {
            if (historyMode === "push") this._pushState(this._buildState(target.path, { index: this._nextIndex() }), target.path + target.search + target.hash);
            return this._showNotFound(scope);
        }

        if (historyMode === "push") {
            this._pushState(this._buildState(target.path, { index: this._nextIndex() }), target.path + target.search + target.hash);
        } else if (historyMode === "replace") {
            this._replaceState(this._buildState(target.path, { index: state?.index }), target.path + target.search + target.hash);
        }

        const handle = this._activeHandle;
        const update = !options.revalidate && target.route === this.currentRoute && handle?.updateRoute;
        let committed;
        if (update) {
            // The handle owns its lifetime; only the previous request was cancelled.
            handle.updateRoute({ ...info, signal: scope.signal });
            this._commit(target, null, handle);
            committed = true;
        } else {
            if (handle?.prepareLeave) {
                // A traversal back to this URL while closing must reopen the view.
                this._currentSearch = null;
                await handle.prepareLeave();
                if (scope.aborted) return false;
            }
            const task = () => this._enter(scope, target);
            const transition = this._startTransitionIfAllowed(task);
            committed = transition
                ? await transition.updateCallbackDone.then(() => true, () => false)
                : await task();
        }
        if (!committed) return false;
        this.dirty = false;
        const nextState = this._currentState();
        if (nextState && nextState.dirty === true) this._replaceState({ ...nextState, dirty: false });
        this._applyHash(target.hash);
        if (historyMode === "popstate") this._restoreScroll(state);
        else this._scrollToTop();
        return true;
    }

    async _enter(scope, target) {
        try {
            let plan = null;
            if (this.load) {
                plan = await withTimeout(
                    Promise.resolve(this.load({ view: target.route.view, ...scope.info })),
                    this.loadTimeoutMs,
                    () => Object.assign(new Error(`モジュールの読み込みがタイムアウトしました (${target.route.view})`), { code: "timeout" }),
                );
                throwIfAborted(scope.signal);
                await this._loadModules(scope, plan);
            }
            throwIfAborted(scope.signal);
            let output;
            const mountPage = this._pageHook("mount");
            const renderPage = this._pageHook("renderPage");
            if (mountPage) {
                this._disposeActiveHandle();
                const outlet = this.outlet || this.document.getElementById("route-outlet") || this.document.getElementById("outlet");
                const handle = await mountPage(outlet, { ...scope.info, signal: scope.signal, isActive: () => !scope.aborted, router: this });
                if (scope.aborted) {
                    if (handle && typeof handle.dispose === "function") {
                        try { handle.dispose(); } catch (disposeError) { reportError(disposeError, "dispose"); }
                    }
                    return false;
                }
                if (handle === false || (handle && handle.cancelled === true)) {
                    scope.cancel("cancelled");
                    return false;
                }
                this._activeHandle = handle && typeof handle === "object" ? handle : null;
                output = handle;
            } else if (renderPage) {
                this._disposeActiveHandle();
                output = await renderPage({ ...scope.info, signal: scope.signal, isActive: () => !scope.aborted });
                if (output === false || (output && output.cancelled === true)) {
                    scope.cancel("cancelled");
                    return false;
                }
            } else {
                this._disposeActiveHandle();
            }
            throwIfAborted(scope.signal);
            this._commit(target, plan, output);
            return true;
        } catch (error) {
            if (scope.aborted || (error && error.name === "AbortError")) return false;
            scope.cancel("error");
            this._showLoadError(scope.info, error);
            return false;
        }
    }

    _nextIndex() {
        const state = this._currentState();
        return (state && state.index != null ? state.index : 0) + 1;
    }

    _isSameView(target) {
        return Boolean(target.route && target.route === this.currentRoute && target.search === this._currentSearch);
    }

    // ページ側フックの解決は今回読み込んだモジュール版を最優先し、
    // なければ設定されている明示オプションを使う。テストではページの実装を差し替えできる。
    _pageHook(name) {
        const modules = this.moduleNamespace || null;
        if (modules && typeof modules[name] === "function") return modules[name];
        if (typeof this.packageOverrides[name] === "function") return this.packageOverrides[name];
        if (this.window && typeof this.window[name] === "function") return this.window[name];
        return null;
    }

    _disposeActiveHandle() {
        const handle = this._activeHandle;
        this._activeHandle = null;
        if (handle && typeof handle.dispose === "function") {
            try { handle.dispose(); } catch (error) { reportError(error, "dispose"); }
        }
    }

    async _askBeforeLeave(target) {
        if (this._activeHandle && typeof this._activeHandle.beforeLeave === "function") {
            const handleResult = await this._activeHandle.beforeLeave({ ...routeView(target.route), path: target.path });
            if (handleResult === false) return false;
        }
        const hook = this._pageHook("beforeLeave");
        if (hook) {
            const result = await hook({ ...routeView(target.route), path: target.path });
            if (result === false) return false;
        }
        if (!this.dirty) return true;
        const confirmed = await this.confirm("未保存の変更があります。移動してよろしいですか？");
        return confirmed !== false;
    }

    async _loadModules(scope, plan) {
        if (!plan || typeof plan !== "object") return;
        const registry = (this.window[MODULE_REGISTRY_KEY] ||= Object.create(null));
        const pageEntries = normalizeEntries(plan.page ?? plan.modules);
        const libEntries = normalizeEntries(plan.libraries ?? plan.lib);
        const pageModules = [];
        for (const entry of pageEntries) {
            pageModules.push(await this._importEntry(scope, entry));
            throwIfAborted(scope.signal);
        }
        if (pageModules.length > 0) {
            // ページモジュールの関数エクスポートがこの画面の実装。古いページ関数は残すが、
            // 次の描画で作られるハンドラはすべて新しい版を参照する。
            const namespace = Object.create(null);
            for (const loaded of pageModules) {
                for (const key of Object.getOwnPropertyNames(loaded.namespace)) {
                    if (typeof loaded.namespace[key] === "function") namespace[key] = loaded.namespace[key];
                }
            }
            this._applyPageModule(registry, { urls: pageModules.map((loaded) => loaded.url), namespace });
            // フック解決は必ず今回読み込んだ版を指す。
            this.moduleNamespace = namespace;
        }
        for (const entry of libEntries) {
            const loaded = await this._importEntry(scope, entry);
            throwIfAborted(scope.signal);
            const keys = typeof entry === "string" ? [loaded.url] : [entry.key || loaded.url].concat(entry.keys || []);
            for (const key of keys) registry[key] = loaded.namespace;
        }
        if (typeof plan.rewriteLinks === "string") this.rewriteLinks(plan.rewriteLinks);
    }

    async _importEntry(scope, entry) {
        const url = typeof entry === "string" ? entry : entry && entry.url;
        if (!url) throw new Error("モジュール URL が未指定です");
        // テスト用の差し替えなど、あらかじめ用意した名前空間。
        if (typeof entry === "object" && entry.namespace) return { url, namespace: entry.namespace };
        const fetchModule = this.options.fetchModule;
        if (typeof fetchModule !== "function") return { url, namespace: await importModule(resolveAgainstBase(url, this.baseURL)) };

        const response = await withTimeout(
            Promise.resolve(fetchModule(url, { signal: scope.signal, cache: "no-cache" })),
            this.loadTimeoutMs,
            () => Object.assign(new Error(`モジュールの取得がタイムアウトしました: ${url}`), { code: "timeout" }),
        );
        throwIfAborted(scope.signal);
        if (!response || typeof response.text !== "function") throw new Error(`モジュールを取得できません: ${url}`);
        if (typeof response.ok === "boolean" && !response.ok) {
            throw Object.assign(new Error(`モジュールの取得に失敗しました (HTTP ${response.status}): ${url}`), { code: "http", status: response.status });
        }
        const contentType = response.headers && typeof response.headers.get === "function"
            ? response.headers.get("content-type")
            : null;
        if (!isJavaScriptContentType(contentType)) {
            throw Object.assign(new Error(`モジュールの MIME タイプが不正です (${contentType || "未指定"}): ${url}`), { code: "mime", contentType });
        }
        const source = await response.text();
        throwIfAborted(scope.signal);
        try {
            return { url, namespace: await importScriptModule(source, url) };
        } catch (error) {
            // 評価時の構文エラーなど、原因を消さずに表示できるようにする。
            const cause = error && error.message ? error.message : String(error);
            throw Object.assign(new Error(`モジュールを評価できません (${cause}): ${url}`), { code: "evaluate", cause: error });
        }
    }

    // ページモジュールのエクスポートを共有名として公開する。関数以外が既に
    // その名前を占有している場合 (window.name など) は上書きしない。
    _applyPageModule(registry, { urls, namespace }) {
        const root = typeof globalThis !== "undefined" ? globalThis : null;
        for (const key of Object.getOwnPropertyNames(namespace)) {
            const value = namespace[key];
            if (typeof value !== "function") continue;
            if (root && key in root && typeof root[key] !== "function") continue;
            if (root) root[key] = value;
            registry[key] = value;
        }
        if (root) root[MODULE_REGISTRY_KEY] = registry;
        this.pageModules = { urls, namespace };
        return registry;
    }

    _commit(target, plan, output) {
        const route = target.route;
        const doc = this.document;
        const title = (output && typeof output.title === "string" && output.title)
            || (plan && typeof plan.title === "string" && plan.title)
            || route.title;
        if (doc.title !== title) doc.title = title;
        const body = doc.body;
        if (body) {
            body.setAttribute("data-active-nav", route.nav);
            body.setAttribute("data-route", route.name);
            if (route.mode) body.setAttribute("data-catalogue", route.mode);
            else if (body.getAttribute("data-catalogue") != null) body.removeAttribute("data-catalogue");
        }
        try {
            for (const nav of doc.querySelectorAll(this.navSelector)) {
                const active = String(nav.getAttribute("data-nav") || "") === route.nav;
                if (active) {
                    nav.setAttribute("aria-current", "page");
                    if (nav.classList) nav.classList.add("active");
                } else {
                    nav.removeAttribute("aria-current");
                    if (nav.classList) nav.classList.remove("active");
                }
            }
        } catch (error) {
            reportError(error, "nav update");
        }
        this.currentRoute = route;
        this._currentSearch = target.search;
        this._focusOutlet();
        const hook = this._pageHook("onNavigate");
        if (typeof hook === "function") {
            try {
                const result = hook({ ...routeView(route), path: target.path, navigationId: this.navigationId });
                if (result && typeof result.catch === "function") result.catch((error) => reportError(error, "onNavigate"));
            } catch (error) {
                reportError(error, "onNavigate");
            }
        }
    }

    _focusOutlet() {
        const outlet = this.outlet || this.document.getElementById("route-outlet") || this.document.getElementById("outlet");
        if (!outlet || typeof outlet.focus !== "function") return;
        try {
            outlet.focus({ preventScroll: true });
        } catch {
            outlet.focus();
        }
    }

    // View Transitions はレンダリングタスクだけを包む。ページ内の音声要素やプレイヤーは
    // タスクの外で生き続けるため、遷移中の待機で再生が止まることはない。
    _startTransitionIfAllowed(task) {
        if (!this.viewTransitions) return null;
        const doc = this.document;
        if (!doc || typeof doc.startViewTransition !== "function") return null;
        const win = this.window;
        if (win && typeof win.matchMedia === "function") {
            try {
                const query = win.matchMedia("(prefers-reduced-motion: reduce)");
                if (query && query.matches) return null;
            } catch {}
        }
        // タブが裏にある間のアニメーションは即時確定させ、再生やタイマーを止めない。
        if (typeof doc.visibilityState === "string" && doc.visibilityState === "hidden") return null;
        try {
            const transition = doc.startViewTransition(() => task());
            if (!transition) return null;
            if (transition.ready && typeof transition.ready.catch === "function") {
                transition.ready.catch((error) => reportError(error, "view transition"));
            }
            if (transition.finished && typeof transition.finished.catch === "function") {
                transition.finished.catch((error) => reportError(error, "view transition"));
            }
            return transition;
        } catch {
            return null;
        }
    }

    _scrollPosition() {
        return {
            x: this.window.scrollX || this.window.pageXOffset || 0,
            y: this.window.scrollY || this.window.pageYOffset || 0,
        };
    }

    _saveScroll() {
        const state = this._currentState();
        if (!state) return;
        const scroll = this._scrollPosition();
        this._traversalScroll.delete(this._entryIndex);
        this.window.history.replaceState({ ...state, scroll }, "", null);
        if (this.saveScroll) {
            try { this.saveScroll(scroll); } catch (error) { reportError(error, "saveScroll"); }
        }
    }

    _restoreScroll(state) {
        const scroll = this._traversalScroll.get(this._entryIndex) || state?.scroll;
        if (!scroll) return;
        const apply = () => {
            if (this.destroyed) return;
            if (this.restoreScroll) {
                try { this.restoreScroll(scroll); } catch (error) { reportError(error, "restoreScroll"); }
                return;
            }
            if (typeof this.window.scrollTo === "function") this.window.scrollTo(scroll.x || 0, scroll.y || 0);
        };
        if (this._restoreTimer != null) clearTimeout(this._restoreTimer);
        this._restoreTimer = setTimeout(() => {
            this._restoreTimer = null;
            apply();
        }, SCROLL_RESTORE_DELAY_MS);
        apply();
    }

    _scrollToTop() {
        if (this.restoreScroll) return;
        if (typeof this.window.scrollTo === "function") this.window.scrollTo(0, 0);
    }

    _applyHash(hash) {
        if (!hash) return;
        let id = hash.slice(1);
        try {
            id = decodeURIComponent(id);
        } catch {}
        if (!id) return;
        const target = this.document.getElementById(id);
        if (!target) return;
        if (typeof target.focus === "function") {
            try { target.focus({ preventScroll: true }); } catch { target.focus(); }
        }
        if (typeof target.scrollIntoView === "function") target.scrollIntoView();
    }

    _renderStatus(mode, message, actions = []) {
        const doc = this.document;
        const copy = STATUS_COPY[mode];
        const outlet = this.outlet || doc.getElementById("route-outlet") || doc.getElementById("outlet") || doc.body;
        this._disposeActiveHandle();
        doc.title = copy.title;
        if (doc.body) doc.body.setAttribute("data-route", mode);
        for (const nav of doc.querySelectorAll(this.navSelector)) {
            nav.removeAttribute("aria-current");
            if (nav.classList) nav.classList.remove("active");
        }
        if (!outlet) return;
        while (outlet.firstChild) outlet.removeChild(outlet.firstChild);
        const section = doc.createElement("section");
        section.className = `spa-status spa-status-${mode}`;
        if (section.classList && typeof section.classList.add === "function") {
            section.classList.add("spa-status");
            section.classList.add(`spa-status-${mode}`);
        }
        section.setAttribute("role", mode === "not-found" ? "status" : "alert");
        const heading = doc.createElement("h2");
        heading.textContent = copy.heading;
        const paragraph = doc.createElement("p");
        paragraph.textContent = message;
        section.append(heading, paragraph);
        for (const action of actions) {
            const button = doc.createElement("button");
            button.setAttribute("type", "button");
            button.className = action.className;
            button.textContent = action.label;
            button.addEventListener("click", action.onClick);
            section.append(button);
        }
        outlet.append(section);
        this._focusOutlet();
    }

    _showNotFound(scope) {
        const path = scope.info.path;
        this.currentRoute = null;
        this.dirty = false;
        this._renderStatus("not-found", `「${path}」は存在しません。`, [
            { label: "一覧へ戻る", className: "btn btn-outline-primary", onClick: () => { void this._navigate("/", { history: "replace" }); } },
        ]);
        this._notifyNavigate(scope.id, { ...routeView(null), path });
        return true;
    }

    _showLoadError(info, error) {
        const detail = error && error.message ? error.message : String(error || "不明なエラー");
        this._renderStatus("error", `「${info.route.view}」を読み込めませんでした: ${detail}`, [
            { label: "再試行", className: "btn btn-primary", onClick: () => { void this.reload(); } },
        ]);
        this._notifyNavigate(info.navigationId, { ...info.route, path: info.path }, error);
        this.currentRoute = null;
    }

    _notifyNavigate(navigationId, view, error = null) {
        const hook = this._pageHook("onNavigate");
        if (typeof hook !== "function") return;
        try {
            const result = hook({ ...view, navigationId, error });
            if (result && typeof result.catch === "function") result.catch((hookError) => reportError(hookError, "onNavigate"));
        } catch (hookError) {
            reportError(hookError, "onNavigate");
        }
    }
}

// URL から取得済みのソースをモジュールとして評価する。MIME 修正の再取得と、
// テストでのインメモリ評価で使う。特殊スキームはそのまま import する。
export async function importScriptModule(source, url) {
    const href = String(url);
    const scheme = /^([a-z][a-z0-9+.-]*:)/i.exec(href)?.[1]?.toLowerCase();
    if (scheme === "cloudflare:" || scheme === "node:" || scheme === "data:" || scheme === "blob:") {
        return importModule(href);
    }
    const text = String(source == null ? "" : source).replace(/^#!.*/, "");
    let moduleUrl;
    if (typeof Buffer !== "undefined") {
        moduleUrl = `data:text/javascript;charset=utf-8;base64,${Buffer.from(text, "utf8").toString("base64")}`;
    } else {
        moduleUrl = `data:text/javascript;charset=utf-8,${encodeURIComponent(text)}`;
    }
    return importModule(moduleUrl);
}
