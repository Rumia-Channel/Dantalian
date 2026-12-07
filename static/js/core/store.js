// SPA 共通ストア。
// - LibraryStore: 一覧データの TTL キャッシュ + 同一リクエストの重複排除
// - SettingsStore: 表示関連のユーザー設定の薄いラッパー
// - UploadService: 画面遷移に依存しないバックグラウンドアップロードの追跡
// - NotificationService: 非ブロッキングなバナー / トースト通知
// 既存の utils.js とストレージキー・イベント名を共有する。

export const DATA_REVISION_KEY = "dantalian_data_revision";
export const DATA_MUTATED_EVENT = "dantalian:data-mutated";
export const AUTH_CLEARED_EVENT = "dantalian:auth-cleared";

// utils.js の loadBooks() と同じ 100 件カーソルループ。
const BOOKS_PAGE_SIZE = 100;
// 壊れた next_cursor 応答から無限にページを読み続けないための上限（100 ページ = 1 万冊）。
const BOOKS_MAX_PAGES = 100;

// 破損ページを弾く。ページャーは「最後に next_cursor が空になったページ」で止まるため、
// 1 ページ目が短くても next_cursor がある限り読み続ける（utils.js の loadBooks() と同じ）。
function createBooksProject() {
    return (pages) => {
        const last = pages[pages.length - 1];
        if (!last || !Array.isArray(last.items)) throw new Error("Invalid books page response");
        const items = pages.flatMap((page) => (page && Array.isArray(page.items) ? page.items : []));
        return { items, nextCursor: last.next_cursor || null };
    };
}

function createListProject() {
    return (items) => ({ items: Array.isArray(items) ? items : [] });
}

// 一覧 API の定義。books だけがページング形式で、他は JSON 配列を返す。
export const LIBRARY_RESOURCES = Object.freeze({
    books: {
        // utils.js の loadBooks() と同じ形。cursor は 2 ページ目以降だけ付与する。
        url: (cursor) => {
            const query = new URLSearchParams({ limit: String(BOOKS_PAGE_SIZE) });
            if (cursor) query.set("cursor", cursor);
            return `/api/books?${query.toString()}`;
        },
        paginated: true,
        project: createBooksProject,
        globals: ["allBooks"],
    },
    cds: { url: () => "/api/cds", project: createListProject, globals: ["allCds"] },
    series: { url: () => "/api/series", project: createListProject, globals: ["allSeries"] },
    grandSeries: { url: () => "/api/grand-series", project: createListProject, globals: ["allGrandSeries"] },
    storageLocations: {
        url: () => "/api/storage-locations",
        project: createListProject,
        globals: ["allStorageLocations"],
    },
    labels: { url: () => "/api/labels", project: createListProject, globals: ["allLabels"] },
    borrowers: { url: () => "/api/borrowers", project: createListProject, globals: [] },
    authors: { url: () => "/api/authors", project: createListProject, globals: [] },
    playlists: { url: () => "/api/playlists", project: createListProject, globals: [] },
});

export const LIBRARY_KEYS = Object.freeze(Object.keys(LIBRARY_RESOURCES));

// window / document はモジュール読み込み時ではなく呼び出し時に解決する。
// ブラウザ以外のコンテキストでも純粋ロジックとしてテストできる。
function resolveWindow() {
    if (typeof window !== "undefined" && window) return window;
    return typeof globalThis !== "undefined" && globalThis ? globalThis : null;
}

function resolveDocument() {
    return typeof document !== "undefined" && document ? document : null;
}

function resolveFetch() {
    if (typeof globalThis !== "undefined" && typeof globalThis.fetch === "function") return globalThis.fetch.bind(globalThis);
    return null;
}

function resolveStorage() {
    const host = resolveWindow();
    try {
        return host && host.localStorage ? host.localStorage : null;
    } catch {
        return null;
    }
}

function cloneValue(value) {
    if (value == null || typeof value !== "object") return value;
    if (typeof structuredClone === "function") {
        try {
            return structuredClone(value);
        } catch {
            // structuredClone は関数や Proxy を含む値を拒否するので JSON にフォールバックする。
        }
    }
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return value;
    }
}

function normalizeKeys(keys) {
    const list = Array.isArray(keys) ? keys : [keys];
    const normalized = [];
    for (const key of list) {
        if (typeof key !== "string" || !Object.prototype.hasOwnProperty.call(LIBRARY_RESOURCES, key)) continue;
        if (!normalized.includes(key)) normalized.push(key);
    }
    return normalized;
}

// 非同期処理からの例外が constructor 由来の即時呼び出しを壊さないように包む。
function reportError(error) {
    try {
        console.error("LibraryStore:", error);
    } catch {
        // コンソールが使えない環境では黙って諦める。
    }
}

export class LibraryStore {
    /**
     * @param {{ fetcher?: Function, ttlMs?: number, now?: () => number, host?: object, storage?: object }} [options]
     */
    constructor(options = {}) {
        this._fetcher = typeof options.fetcher === "function" ? options.fetcher : null;
        this._ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs >= 0 ? options.ttlMs : 60_000;
        this._now = typeof options.now === "function" ? options.now : () => Date.now();
        this._host = options.host || null;
        this._storage = options.storage || null;
        this._entries = new Map();
        this._inflight = new Map();
        this._listeners = new Set();
        this._seenRevision = this._revision();
        this._latestError = null;
        this._versions = new Map();
        this._disposed = false;
        this._onStorage = this._handleStorageEvent.bind(this);
        this._onMutated = this._handleMutatedEvent.bind(this);
        this._onAuthCleared = this._handleAuthClearedEvent.bind(this);
        this._listening = false;
    }

    attach() {
        if (this._listening) return this;
        const host = this._host || resolveWindow();
        if (host && typeof host.addEventListener === "function") {
            host.addEventListener("storage", this._onStorage);
            host.addEventListener(DATA_MUTATED_EVENT, this._onMutated);
            host.addEventListener(AUTH_CLEARED_EVENT, this._onAuthCleared);
            this._listening = true;
        }
        return this;
    }

    dispose() {
        const host = this._host || resolveWindow();
        if (this._listening && host && typeof host.removeEventListener === "function") {
            host.removeEventListener("storage", this._onStorage);
            host.removeEventListener(DATA_MUTATED_EVENT, this._onMutated);
            host.removeEventListener(AUTH_CLEARED_EVENT, this._onAuthCleared);
        }
        this._listening = false;
        this._disposed = true;
        this._listeners.clear();
        return this;
    }

    get ttlMs() {
        return this._ttlMs;
    }

    /**
     * 一覧を取得する。freshness は「経過時間が maxAgeMs 未満」ならキャッシュを返す。
     * 省略時はこのストアの TTL。maxAgeMs: 0 は常に取り直す（強制更新の代わりにも使える）。
     * force: true もキャッシュを無視するが、同じ世代で進行中のリクエストには合流する。
     * @returns {Promise<{ items: Array, fromCache: boolean, stale: boolean, fetchedAt: number }>}
     */
    async get(key, options = {}) {
        if (!Object.prototype.hasOwnProperty.call(LIBRARY_RESOURCES, key)) {
            throw new Error(`Unknown library resource: ${key}`);
        }
        // force / maxAgeMs はローカル変数へ読み、await 越しに options を参照しない。
        const force = options.force === true;
        const maxAge = Number.isFinite(options.maxAgeMs) ? Math.max(0, options.maxAgeMs) : this._ttlMs;
        // 他タブの書き込みは storage イベントが来る前に見えていてもよいので、取得時に確認する。
        this._revisionChanged();
        const now = this._now();
        const entry = this._entries.get(key);
        // 既定 TTL は境界を含み（経過 60 秒ちょうどまで新鮮）、明示指定は「それ未満」で新しい。
        const fresh = entry && (Number.isFinite(options.maxAgeMs)
            ? now - entry.fetchedAt < maxAge
            : now - entry.fetchedAt <= maxAge);
        if (!force && fresh) {
            return { items: entry.items, fromCache: true, stale: false, fetchedAt: entry.fetchedAt };
        }
        const version = this._resourceVersion(key);
        const pending = this._inflight.get(key);
        // 無効化・ログアウトで世代が進んだ古いリクエストには合流しない。
        // force はキャッシュを bypass するだけで、同じ世代の取得を複製しない。
        if (pending && pending.version === version) return pending.promise;
        const record = { version, promise: null };
        const request = this._load(key, version).then(
            (result) => result,
            (error) => {
                if (version !== this._resourceVersion(key)) throw error;
                if (entry) {
                    // 取得失敗時は古いデータを stale として返し、失敗自体は latestError に残す。
                    reportError(error);
                    this._latestError = error;
                    return { items: entry.items, fromCache: true, stale: true, fetchedAt: entry.fetchedAt, error };
                }
                throw error;
            },
        ).finally(() => {
            if (this._inflight.get(key) === record) this._inflight.delete(key);
        });
        record.promise = request;
        this._inflight.set(key, record);
        return request;
    }

    /** キャッシュの有無に関わらず再取得する（進行中のリクエストも合流する）。 */
    refresh(key) {
        return this.get(key, { force: true });
    }

    invalidate(keys) {
        const targets = keys === undefined ? LIBRARY_KEYS : normalizeKeys(keys);
        this._bumpVersions(targets);
        for (const key of targets) this._entries.delete(key);
        if (targets.length) this._emit({ type: "invalidate", keys: targets });
        return this;
    }

    clearAll() {
        const keys = [...this._entries.keys()];
        // 進行中のリクエストはキャンセルできないため、世代を進めて結果を捨てる。
        this._bumpVersions(LIBRARY_KEYS);
        this._entries.clear();
        this._clearGlobals();
        this._latestError = null;
        this._emit({ type: "cleared", keys });
        return this;
    }

    /** key 省略時は全リソース。未取得（キャッシュも進行中も無い）場合はネットワークを使わない。 */
    prefetch(keys) {
        const targets = keys === undefined ? LIBRARY_KEYS : normalizeKeys(keys);
        return Promise.allSettled(targets.map((key) => {
            if (!this._entries.has(key) && !this._inflight.has(key)) return undefined;
            return this.get(key);
        }));
    }

    subscribe(fn) {
        if (typeof fn !== "function") throw new TypeError("LibraryStore.subscribe requires a function");
        this._listeners.add(fn);
        return () => {
            this._listeners.delete(fn);
        };
    }

    snapshot() {
        const result = {};
        for (const key of LIBRARY_KEYS) result[key] = this._entries.get(key)?.items || [];
        return result;
    }

    get cached() {
        return this.snapshot();
    }

    get latestError() {
        return this._latestError || null;
    }

    handleMutation(detail) {
        const keys = detail && Array.isArray(detail.keys) && detail.keys.length ? detail.keys : LIBRARY_KEYS;
        this.invalidate(keys);
        this._emit({ type: "mutated", keys: normalizeKeys(keys) });
    }

    async _load(key, version = this._resourceVersion(key)) {
        const resource = LIBRARY_RESOURCES[key];
        const fetcher = this._fetcher || resolveFetch();
        if (!fetcher) throw new Error("fetch is not available");
        const project = resource.project();
        // project は遅延生成されるため、ページ配列は load() のローカルに保持する。
        const pages = [];
        const request = (input, init) => fetcher(input, { credentials: "same-origin", ...init });
        const assertCurrent = () => {
            if (version !== this._resourceVersion(key)) throw new Error("Library data changed while loading");
        };
        const readJson = async (url) => {
            assertCurrent();
            const response = await request(url);
            if (!response || !response.ok) throw new Error(`HTTP ${response ? response.status : 0}`);
            return response.json();
        };
        const items = resource.paginated
            ? await this._loadPages(resource, pages, readJson)
            : await this._loadList(resource.url(), readJson);
        // 無効化・ログアウトと競合した応答はキャッシュにもグローバルにも書かない。
        assertCurrent();
        // ページループの外側で最後のページの next_cursor を検証する（books のみ）。
        const projected = resource.paginated ? project(pages) : { items };
        const fetchedAt = this._now();
        this._entries.set(key, { items: projected.items, fetchedAt });
        this._latestError = null;
        this._syncGlobals(key, projected.items);
        this._emit({ type: "loaded", key, items: projected.items });
        return { items: projected.items, fromCache: false, stale: false, fetchedAt };
    }

    async _loadList(url, readJson) {
        const data = await readJson(url);
        if (!Array.isArray(data)) throw new Error("Invalid list response");
        return data;
    }

    // utils.js の loadBooks() と同じカーソルループ（next_cursor がある限り読み続ける）。
    // 同じカーソルが再び返る応答と、想定外に長いページ列は打ち切って失敗させる。
    async _loadPages(resource, pages, readJson) {
        const seen = new Set();
        let cursor = null;
        do {
            const url = typeof resource.url === "function" ? resource.url(cursor) : resource.url;
            const page = await readJson(url);
            if (!page || !Array.isArray(page.items)) throw new Error("Invalid books page response");
            pages.push(page);
            cursor = page.next_cursor || null;
            if (cursor) {
                if (seen.has(cursor)) throw new Error("Repeated books cursor");
                seen.add(cursor);
            }
        } while (cursor && pages.length < BOOKS_MAX_PAGES);
        if (cursor) throw new Error("Books pagination exceeded the maximum page count");
        return pages.flatMap((page) => page.items);
    }

    _resourceVersion(key) {
        return this._versions.get(key) || 0;
    }

    _bumpVersions(keys) {
        for (const key of keys) this._versions.set(key, this._resourceVersion(key) + 1);
    }

    _syncGlobals(key, items) {
        const host = this._host || resolveWindow();
        if (!host) return;
        for (const name of LIBRARY_RESOURCES[key].globals || []) {
            try {
                host[name] = items;
            } catch {
                // 読み取り専用のプロパティは既存グローバルを上書きしない。
            }
        }
    }

    _clearGlobals() {
        const host = this._host || resolveWindow();
        if (!host) return;
        const names = new Set();
        for (const resource of Object.values(LIBRARY_RESOURCES)) {
            for (const name of resource.globals || []) names.add(name);
        }
        for (const name of names) {
            try {
                host[name] = [];
            } catch {
                // 読み取り専用のプロパティは既存グローバルを上書きしない。
            }
        }
    }

    _revision() {
        const storage = this._storage || resolveStorage();
        try {
            return storage ? storage.getItem(DATA_REVISION_KEY) || "" : "";
        } catch {
            return "";
        }
    }

    _revisionChanged() {
        const current = this._revision();
        if (current === this._seenRevision) return false;
        this._seenRevision = current;
        this.invalidate();
        return true;
    }

    _handleStorageEvent(event) {
        if (this._disposed) return;
        if (!event || event.key !== DATA_REVISION_KEY) return;
        this._seenRevision = event.newValue ?? this._revision();
        this.invalidate();
    }

    _handleMutatedEvent(event) {
        if (this._disposed) return;
        this.handleMutation(event && event.detail);
    }

    _handleAuthClearedEvent() {
        if (this._disposed) return;
        this.clearAll();
        this._seenRevision = this._revision();
        this._emit({ type: "auth-cleared" });
    }

    _emit(change) {
        for (const fn of [...this._listeners]) {
            try {
                fn(change);
            } catch (error) {
                reportError(error);
            }
        }
    }
}

export const SETTING_KEYS = Object.freeze({
    theme: { storageKey: "dantalian_theme", defaultValue: "system", values: ["system", "light", "dark"] },
    contentWidth: { storageKey: "dantalian_content_width", defaultValue: 70, values: [50, 70, 85, 100], min: 1, max: 100 },
    cardSize: { storageKey: "dantalian_card_size", defaultValue: "md", values: ["lg", "md", "sm"] },
    audioOutputMode: { storageKey: "dantalian_audio_output_mode", defaultValue: "system", values: ["system", "external"] },
});

export const SETTINGS_CHANGED_EVENT = "dantalian:settings-changed";

// 公開設定名・localStorage キー・<data-*> 属性名の対応。
const SETTING_ATTRIBUTES = { theme: "theme", contentWidth: "contentWidth", cardSize: "cardSize" };

function coerceSetting(name, value, spec) {
    if (value == null || value === "") return spec.defaultValue;
    if (name === "contentWidth") {
        const parsed = Number.parseInt(String(value), 10);
        if (!Number.isFinite(parsed)) return spec.defaultValue;
        return Math.min(spec.max, Math.max(spec.min, parsed));
    }
    const text = String(value);
    return spec.values.includes(text) ? text : spec.defaultValue;
}

// 既存の theme.js / settings.js / catalogue-controls.js と同じ DOM 反映に揃える。
// theme の保存値は system/light/dark の preference だが、CSS が見る data-theme は
// 解決後の light/dark である。
function resolvedTheme(value, host = null) {
    if (value === "light" || value === "dark") return value;
    const target = host || resolveWindow();
    try {
        return target && typeof target.matchMedia === "function"
            && target.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    } catch {
        return "light";
    }
}

function reflectSetting(name, value, host = null) {
    const doc = resolveDocument();
    const root = doc && doc.documentElement;
    if (!root) return;
    try {
        if (name === "contentWidth") {
            root.style?.setProperty?.("--content-width", `${value}%`);
        } else if (name === "theme" && root.dataset) {
            const theme = resolvedTheme(value, host);
            root.dataset.theme = theme;
            if (root.style) root.style.colorScheme = theme;
        } else if (SETTING_ATTRIBUTES[name] && root.dataset) {
            root.dataset[SETTING_ATTRIBUTES[name]] = value;
        }
    } catch {
        // DOM が無い・編集できない環境では属性反映だけをスキップする。
    }
}

export class SettingsStore {
    constructor(options = {}) {
        this._host = options.host || null;
        this._storage = options.storage || null;
        this._listeners = new Set();
        // 直近に読んだ・書いた値。storage イベントで変化を判定するためだけに使う。
        this._cache = new Map();
        this._onStorage = this._handleStorageEvent.bind(this);
        this._listening = false;
    }

    attach() {
        if (this._listening) return this;
        const host = this._host || resolveWindow();
        if (host && typeof host.addEventListener === "function") {
            host.addEventListener("storage", this._onStorage);
            this._listening = true;
        }
        return this;
    }

    dispose() {
        const host = this._host || resolveWindow();
        if (this._listening && host && typeof host.removeEventListener === "function") {
            host.removeEventListener("storage", this._onStorage);
        }
        this._listening = false;
        this._listeners.clear();
        return this;
    }

    get theme() {
        return this.get("theme");
    }

    set theme(value) {
        this.set("theme", value);
    }

    get contentWidth() {
        return this.get("contentWidth");
    }

    set contentWidth(value) {
        this.set("contentWidth", value);
    }

    get cardSize() {
        return this.get("cardSize");
    }

    set cardSize(value) {
        this.set("cardSize", value);
    }

    get audioOutputMode() {
        return this.get("audioOutputMode");
    }

    set audioOutputMode(value) {
        this.set("audioOutputMode", value);
    }

    get(name) {
        const spec = this._spec(name);
        const storage = this._storage || resolveStorage();
        let raw = null;
        try {
            raw = storage ? storage.getItem(spec.storageKey) : null;
        } catch {
            raw = null;
        }
        const value = coerceSetting(name, raw, spec);
        this._cache.set(name, value);
        return value;
    }

    set(name, value) {
        const spec = this._spec(name);
        const next = coerceSetting(name, value, spec);
        const previous = this._cache.has(name) ? this._cache.get(name) : this.get(name);
        const storage = this._storage || resolveStorage();
        try {
            storage?.setItem(spec.storageKey, String(next));
        } catch {
            // プライベートモード等で書き込めなくてもメモリ上の値は更新する。
        }
        this._cache.set(name, next);
        reflectSetting(name, next, this._host);
        if (previous !== next) this._emit({ name, value: next, previous });
        return next;
    }

    getAll() {
        const result = {};
        for (const name of Object.keys(SETTING_KEYS)) result[name] = this.get(name);
        return result;
    }

    subscribe(fn) {
        if (typeof fn !== "function") throw new TypeError("SettingsStore.subscribe requires a function");
        this._listeners.add(fn);
        return () => {
            this._listeners.delete(fn);
        };
    }

    _spec(name) {
        if (!Object.prototype.hasOwnProperty.call(SETTING_KEYS, name)) {
            throw new Error(`Unknown setting: ${name}`);
        }
        return SETTING_KEYS[name];
    }

    _handleStorageEvent(event) {
        if (!event || typeof event.key !== "string") return;
        const name = Object.keys(SETTING_KEYS).find((key) => SETTING_KEYS[key].storageKey === event.key);
        if (!name) return;
        const previous = this._cache.get(name);
        const next = this.get(name);
        reflectSetting(name, next, this._host);
        if (previous !== next) this._emit({ name, value: next, previous });
    }

    _emit(change) {
        for (const fn of [...this._listeners]) {
            try {
                fn(change);
            } catch (error) {
                reportError(error);
            }
        }
    }
}

export const UPLOAD_STATES = Object.freeze(["queued", "running", "success", "failed", "cancelled"]);
const TERMINAL_UPLOAD_STATES = new Set(["success", "failed", "cancelled"]);

export class UploadService {
    /**
     * @param {{ now?: () => number, host?: object }} [options]
     * host は CustomEvent の生成元（既定はグローバル）。
     */
    constructor(options = {}) {
        this._now = typeof options.now === "function" ? options.now : () => Date.now();
        this._host = options.host || null;
        this._jobs = new Map();
        this._listeners = new Set();
        this._sequence = 0;
    }

    startJob(init = {}) {
        const id = init.id || `upload-${(this._sequence += 1)}`;
        if (this._jobs.has(id)) throw new Error(`Upload job already exists: ${id}`);
        const job = {
            id,
            label: init.label == null ? "" : String(init.label),
            kind: init.kind == null ? "upload" : String(init.kind),
            status: "queued",
            progress: 0,
            total: Number.isFinite(init.total) ? init.total : null,
            loaded: 0,
            message: "",
            error: null,
            detail: init.detail === undefined ? null : cloneValue(init.detail),
            startedAt: this._now(),
            updatedAt: this._now(),
            finishedAt: null,
        };
        this._jobs.set(id, job);
        this._emit({ type: "started", job: this._snapshot(job) });
        return this._snapshot(job);
    }

    updateJob(id, patch = {}) {
        const job = this._require(id);
        if (TERMINAL_UPLOAD_STATES.has(job.status)) return this._snapshot(job);
        if (patch.label != null) job.label = String(patch.label);
        if (patch.message != null) job.message = String(patch.message);
        if (Number.isFinite(patch.total)) job.total = patch.total;
        if (Number.isFinite(patch.loaded)) job.loaded = patch.loaded;
        // 明示的な progress があればそれを優先する。無ければ total が分かる場合だけ
        // loaded / total から算出し、分からない場合は直前の値を保つ。
        if (patch.progress != null || (Number.isFinite(patch.loaded) && Number.isFinite(job.total))) {
            const progress = this._progress(patch.progress, patch.loaded, job.total);
            if (progress != null) job.progress = progress;
        }
        if (patch.detail !== undefined) job.detail = cloneValue(patch.detail);
        if (patch.status && UPLOAD_STATES.includes(patch.status) && !TERMINAL_UPLOAD_STATES.has(patch.status) && patch.status !== job.status) {
            job.status = patch.status;
        }
        job.updatedAt = this._now();
        this._emit({ type: "updated", job: this._snapshot(job) });
        return this._snapshot(job);
    }

    finishJob(id, patch = {}) {
        const job = this._require(id);
        if (TERMINAL_UPLOAD_STATES.has(job.status)) return this._snapshot(job);
        if (patch.label != null) job.label = String(patch.label);
        if (patch.detail !== undefined) job.detail = cloneValue(patch.detail);
        job.status = "success";
        job.progress = 1;
        job.loaded = Number.isFinite(patch.loaded) ? patch.loaded : (Number.isFinite(job.total) ? job.total : job.loaded);
        job.message = patch.message == null ? job.message : String(patch.message);
        job.error = null;
        job.updatedAt = this._now();
        job.finishedAt = job.updatedAt;
        this._emit({ type: "finished", job: this._snapshot(job) });
        return this._snapshot(job);
    }

    failJob(id, error, patch = {}) {
        const job = this._require(id);
        if (TERMINAL_UPLOAD_STATES.has(job.status)) return this._snapshot(job);
        if (patch.label != null) job.label = String(patch.label);
        if (patch.detail !== undefined) job.detail = cloneValue(patch.detail);
        job.status = "failed";
        job.error = error instanceof Error ? error.message : String(error == null ? "Upload failed" : error);
        job.message = patch.message == null ? job.error : String(patch.message);
        job.updatedAt = this._now();
        job.finishedAt = job.updatedAt;
        this._emit({ type: "failed", job: this._snapshot(job) });
        return this._snapshot(job);
    }

    cancelJob(id) {
        const job = this._jobs.get(id);
        if (!job || TERMINAL_UPLOAD_STATES.has(job.status)) return job ? this._snapshot(job) : null;
        job.status = "cancelled";
        job.message = job.message || "Cancelled";
        job.updatedAt = this._now();
        job.finishedAt = job.updatedAt;
        this._emit({ type: "cancelled", job: this._snapshot(job) });
        return this._snapshot(job);
    }

    dismissJob(id) {
        if (!this._jobs.delete(id)) return false;
        this._emit({ type: "dismissed", id });
        return true;
    }

    getJob(id) {
        const job = this._jobs.get(id);
        return job ? this._snapshot(job) : null;
    }

    getJobs(filter = {}) {
        return [...this._jobs.values()]
            .filter((job) => filter.status == null || job.status === filter.status)
            .filter((job) => filter.active !== true || !TERMINAL_UPLOAD_STATES.has(job.status))
            .map((job) => this._snapshot(job));
    }

    hasActiveUploads() {
        for (const job of this._jobs.values()) {
            if (!TERMINAL_UPLOAD_STATES.has(job.status)) return true;
        }
        return false;
    }

    clearFinished() {
        let removed = 0;
        for (const [id, job] of [...this._jobs]) {
            if (TERMINAL_UPLOAD_STATES.has(job.status) && this._jobs.delete(id)) removed += 1;
        }
        if (removed) this._emit({ type: "pruned", removed });
        return removed;
    }

    subscribe(fn) {
        if (typeof fn !== "function") throw new TypeError("UploadService.subscribe requires a function");
        this._listeners.add(fn);
        return () => {
            this._listeners.delete(fn);
        };
    }

    _require(id) {
        const job = this._jobs.get(id);
        if (!job) throw new Error(`Unknown upload job: ${id}`);
        return job;
    }

    _progress(explicit, loaded, total) {
        if (explicit != null) {
            const value = Number(explicit);
            return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
        }
        // total が不明なジョブは 0 に戻さず、直前の進捗を保つ。
        if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(loaded)) return null;
        return Math.min(1, Math.max(0, loaded / total));
    }

    _snapshot(job) {
        return { ...job, detail: cloneValue(job.detail) };
    }

    _emit(change) {
        const host = this._host || resolveWindow();
        const EventCtor = (host && host.CustomEvent) || (typeof CustomEvent === "function" ? CustomEvent : null);
        if (host && typeof host.dispatchEvent === "function" && EventCtor) {
            try {
                host.dispatchEvent(new EventCtor("dantalian:upload-changed", { detail: change }));
            } catch {
                // 合成イベントを生成できない環境では購読者への通知だけ行う。
            }
        }
        for (const fn of [...this._listeners]) {
            try {
                fn(change);
            } catch (error) {
                reportError(error);
            }
        }
    }
}

export const NOTIFICATION_TYPES = Object.freeze(["info", "success", "warning", "error"]);
const DEFAULT_DISMISS_DELAY_MS = 6000;
const DEFAULT_MAX_NOTIFICATIONS = 4;

// プレースホルダー方式のタイマー（{ value }）と、素のハンドルの両方を片付ける。
// 素の 0 も有効なハンドルとして扱い、タイマーが未登録なら何もしない。
function clearEntry(timers, id, clearTimer) {
    if (!timers.has(id)) return;
    const handle = timers.get(id);
    timers.delete(id);
    const target = handle && typeof handle === "object" && "value" in handle ? handle.value : handle;
    if (target != null) clearTimer(target);
}

export class NotificationService {
    /**
     * @param {{ now?: () => number, setTimer?: Function, clearTimer?: Function,
     *           defaultTimeoutMs?: number, maxVisible?: number, onChange?: Function }} [options]
     * defaultTimeoutMs が 0 以下なら自動消去しない。
     */
    constructor(options = {}) {
        this._now = typeof options.now === "function" ? options.now : () => Date.now();
        this._setTimer = typeof options.setTimer === "function"
            ? options.setTimer
            : (fn, ms) => (typeof setTimeout === "function" ? setTimeout(fn, ms) : null);
        this._clearTimer = typeof options.clearTimer === "function"
            ? options.clearTimer
            : (handle) => (typeof clearTimeout === "function" ? clearTimeout(handle) : undefined);
        this._defaultTimeoutMs = Number.isFinite(options.defaultTimeoutMs) ? options.defaultTimeoutMs : DEFAULT_DISMISS_DELAY_MS;
        this._maxVisible = Number.isFinite(options.maxVisible) && options.maxVisible > 0 ? options.maxVisible : DEFAULT_MAX_NOTIFICATIONS;
        this._onChange = typeof options.onChange === "function" ? options.onChange : null;
        this._notifications = new Map();
        this._timers = new Map();
        this._listeners = new Set();
        this._sequence = 0;
    }

    /**
     * @param {{ message: string, type?: string, title?: string, timeoutMs?: number, dismissible?: boolean, action?: object }} input
     */
    show(input) {
        const options = typeof input === "string" ? { message: input } : (input || {});
        const message = options.message == null ? "" : String(options.message);
        if (!message) throw new Error("NotificationService.show requires a message");
        const type = NOTIFICATION_TYPES.includes(options.type) ? options.type : "info";
        const id = options.id || `notification-${(this._sequence += 1)}`;
        const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : this._defaultTimeoutMs;
        const notification = {
            id,
            type,
            message,
            title: options.title == null ? "" : String(options.title),
            dismissible: options.dismissible !== false,
            action: options.action ? cloneValue(options.action) : null,
            sticky: timeoutMs <= 0,
            createdAt: this._now(),
        };
        // 同じ id で出し直す場合は、置き換え前の自動消去タイマーを残さない。
        clearEntry(this._timers, id, this._clearTimer);
        this._notifications.set(id, notification);
        if (!notification.sticky) {
            // コールバック登録より先にタイマーが発火する実装（偽タイマー）でも
            // clearTimer できるよう、プレースホルダーを先に置く。
            const handle = {};
            this._timers.set(id, handle);
            handle.value = this._setTimer(() => this.dismiss(id), timeoutMs);
        }
        this._emit({ type: "show", notification: { ...notification } });
        this._prune();
        return { ...notification };
    }

    dismiss(id) {
        const notification = this._notifications.get(id);
        // タイマーが発火済みでも片付けは冪等に行う。
        clearEntry(this._timers, id, this._clearTimer);
        if (!notification) return false;
        this._notifications.delete(id);
        this._emit({ type: "dismiss", notification: { ...notification } });
        return true;
    }

    dismissAll(type) {
        const ids = [...this._notifications.values()]
            .filter((notification) => type == null || notification.type === type)
            .map((notification) => notification.id);
        for (const id of ids) this.dismiss(id);
        return ids.length;
    }

    getAll(filter = {}) {
        return [...this._notifications.values()]
            .filter((notification) => filter.type == null || notification.type === filter.type)
            .map((notification) => ({ ...notification }));
    }

    subscribe(fn) {
        if (typeof fn !== "function") throw new TypeError("NotificationService.subscribe requires a function");
        this._listeners.add(fn);
        return () => {
            this._listeners.delete(fn);
        };
    }

    dispose() {
        for (const id of [...this._timers.keys()]) clearEntry(this._timers, id, this._clearTimer);
        this._notifications.clear();
        this._listeners.clear();
    }

    _prune() {
        const overflow = this._notifications.size - this._maxVisible;
        if (overflow <= 0) return;
        const pinned = [...this._notifications.values()].filter((notification) => notification.sticky);
        const dismissible = [...this._notifications.values()].filter((notification) => !notification.sticky);
        // 自動消去中の通知を古い順に間引き、足りなければ sticky も古い順に間引く。
        const victims = dismissible.slice(0, Math.min(overflow, dismissible.length));
        const remainder = overflow - victims.length;
        if (remainder > 0) victims.push(...pinned.slice(0, remainder));
        for (const notification of victims) this.dismiss(notification.id);
    }

    _emit(change) {
        if (this._onChange) {
            try {
                this._onChange(change, this.getAll());
            } catch (error) {
                reportError(error);
            }
        }
        for (const fn of [...this._listeners]) {
            try {
                fn(change, this.getAll());
            } catch (error) {
                reportError(error);
            }
        }
    }
}

// 画面遷移を跨いで共有する意志を持つアプリ全体のインスタンス。
// 純粋なインスタンスが必要なテストは各クラスを直接 new する。
export function createStores(options = {}) {
    const library = new LibraryStore(options.library || {}).attach();
    const settings = new SettingsStore(options.settings || {}).attach();
    const uploads = new UploadService(options.uploads || {});
    const notifications = new NotificationService(options.notifications || {});
    return Object.freeze({ library, settings, uploads, notifications });
}

export const libraryStore = new LibraryStore().attach();
export const settingsStore = new SettingsStore().attach();
export const uploadService = new UploadService();
export const notificationService = new NotificationService();

// modules/lifecycle.js などのアプリシェルから、起動時の一括初期化に使える形で公開する。
// 既存の Classic Script とは衝突しないよう専用の名前空間に置く。
const host = resolveWindow();
if (host) {
    host.__dantalianStore = Object.assign(host.__dantalianStore || {}, {
        LibraryStore,
        SettingsStore,
        UploadService,
        NotificationService,
        createStores,
        libraryStore,
        settingsStore,
        uploadService,
        notificationService,
        LIBRARY_KEYS,
        LIBRARY_RESOURCES,
        DATA_REVISION_KEY,
        DATA_MUTATED_EVENT,
        AUTH_CLEARED_EVENT,
        SETTINGS_CHANGED_EVENT,
        UPLOAD_STATES,
        NOTIFICATION_TYPES,
    });
}
