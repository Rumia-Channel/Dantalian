// アセットのバージョン付与と動的ロード。
// build.rs が ASSET_VERSION をセットし、HTML 側で
// window.DANTALIAN_ASSET_VERSION (または DANTALIAN_ASSET_CACHE_KEY) に載る。
// 動的ロード (CSS/クラシックスクリプト/ES モジュール) は必ず versionedUrl() を経由させ、
// 同一 URL の重複ロードは進行中の promise を共有して 1 回に抑える。

const ASSETS_GLOBALS = typeof globalThis !== "undefined"
    ? globalThis
    : (typeof self !== "undefined" ? self : this);

// path -> Promise<void>。成功も失敗も残し、同一 URL を二度読みしない。
const styleLoads = new Map();
const scriptLoads = new Map();
const moduleLoads = new Map();

const VERSION_PARAM = "v";

function assetStringVersion(value) {
    if (typeof value === "string") {
        const text = value.trim();
        return text && text !== "ASSET_VERSION" ? text : "";
    }
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    return "";
}

// アセットのキャッシュバスタ値。未ビルドの開発時は空文字。
export function getAssetVersion() {
    const globals = ASSETS_GLOBALS;
    return assetStringVersion(globals.DANTALIAN_ASSET_VERSION)
        || assetStringVersion(globals.DANTALIAN_ASSET_CACHE_KEY)
        || "";
}

// 既存の ?v= は置き換え、それ以外のクエリ・ハッシュは温存する。
export function versionedUrl(path) {
    const raw = path === null || path === undefined ? "" : String(path);
    const version = getAssetVersion();
    if (!version || !raw) return raw;

    const hashIndex = raw.indexOf("#");
    const beforeHash = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw;
    const hash = hashIndex >= 0 ? raw.slice(hashIndex) : "";

    const [base, withQuery] = splitQuery(beforeHash);
    const kept = [];
    let replaced = false;
    for (const pair of withQuery) {
        const key = pair.split("=")[0];
        if (key === VERSION_PARAM) {
            if (replaced) continue;
            replaced = true;
            kept.push(`${VERSION_PARAM}=${encodeURIComponent(version)}`);
            continue;
        }
        kept.push(pair);
    }
    if (!replaced) kept.push(`${VERSION_PARAM}=${encodeURIComponent(version)}`);
    return `${base}?${kept.join("&")}${hash}`;
}

function splitQuery(url) {
    const queryIndex = url.indexOf("?");
    if (queryIndex < 0) return [url, []];
    const query = url.slice(queryIndex + 1);
    const pairs = query ? query.split("&").filter(Boolean) : [];
    return [url.slice(0, queryIndex), pairs];
}

// 既に同じ CSS が <link> にあるか。href は解決後の絶対 URL で比べる。
function findExistingStyleLink(href) {
    const document = ASSETS_GLOBALS.document;
    if (!document || typeof document.querySelectorAll !== "function") return null;
    const absolute = absoluteUrl(href);
    for (const link of document.querySelectorAll('link[rel~="stylesheet"]')) {
        if (absoluteUrl(link.getAttribute("href") || link.href) === absolute) return link;
    }
    return null;
}

function findExistingScript(src) {
    const document = ASSETS_GLOBALS.document;
    if (!document || typeof document.querySelectorAll !== "function") return null;
    const absolute = absoluteUrl(src);
    for (const script of document.querySelectorAll("script[src]")) {
        if (absoluteUrl(script.getAttribute("src") || script.src) === absolute) return script;
    }
    return null;
}

function absoluteUrl(url) {
    try {
        const base = ASSETS_GLOBALS.location && ASSETS_GLOBALS.location.href;
        return new URL(url, base || "http://localhost/").href;
    } catch (error) {
        void error;
        return String(url);
    }
}

function ensureDocument() {
    const document = ASSETS_GLOBALS.document;
    if (!document || typeof document.createElement !== "function") {
        throw new Error("assets: document is unavailable");
    }
    return document;
}

// CSS を 1 回だけ読み込む。既存 <link> があればそれを待つ。
export function loadStyle(path) {
    const href = versionedUrl(path);
    if (!href) return Promise.reject(new TypeError("loadStyle: path is required"));
    const cached = styleLoads.get(href);
    if (cached) return cached;

    const existing = findExistingStyleLink(href);
    if (existing) {
        const promise = existing.dataset && existing.dataset.loaded === "true"
            ? Promise.resolve()
            : waitForStyleLink(existing, href);
        styleLoads.set(href, promise);
        return promise;
    }

    const document = ensureDocument();
    let link;
    const promise = new Promise((resolve, reject) => {
        link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = href;
        if (link.dataset) link.dataset.dantalianAsset = href;
        link.onload = () => {
            if (link.dataset) link.dataset.loaded = "true";
            resolve();
        };
        link.onerror = () => {
            styleLoads.delete(href);
            if (link.parentNode) link.parentNode.removeChild(link);
            reject(new Error(`loadStyle: failed to load ${href}`));
        };
        // Keep responsive overrides after every lazily loaded route stylesheet.
        const responsive = findExistingStyleLink(versionedUrl("/css/responsive.css"));
        if (responsive) responsive.before(link);
        else appendToHead(link, document);
    });
    styleLoads.set(href, promise);
    return promise;
}

function waitForStyleLink(link, href) {
    return new Promise((resolve, reject) => {
        const onLoad = () => {
            cleanup();
            if (link.dataset) link.dataset.loaded = "true";
            resolve();
        };
        const onError = () => {
            cleanup();
            styleLoads.delete(href);
            reject(new Error(`loadStyle: failed to load ${href}`));
        };
        const cleanup = () => {
            link.removeEventListener("load", onLoad);
            link.removeEventListener("error", onError);
        };
        link.addEventListener("load", onLoad, { once: true });
        link.addEventListener("error", onError, { once: true });
    });
}

// 複数 CSS を並列に読み込む。順序に依存しない CSS 向け。
export function loadStyles(paths) {
    const list = Array.isArray(paths) ? paths : [];
    return Promise.all(list.map((path) => loadStyle(path))).then(() => undefined);
}

// クラシック <script> を 1 回だけ読み込む。既に読み込まれた <script> は再利用する。
export function loadClassicScript(path) {
    const src = versionedUrl(path);
    if (!src) return Promise.reject(new TypeError("loadClassicScript: path is required"));
    const cached = scriptLoads.get(src);
    if (cached) return cached;

    const existing = findExistingScript(src);
    if (existing) {
        const promise = existing.dataset && existing.dataset.loaded === "true"
            ? Promise.resolve()
            : waitForScript(existing, src);
        scriptLoads.set(src, promise);
        return promise;
    }

    const document = ensureDocument();
    let script;
    const promise = new Promise((resolve, reject) => {
        script = document.createElement("script");
        script.src = src;
        script.async = false;
        if (script.dataset) script.dataset.dantalianAsset = src;
        script.onload = () => {
            if (script.dataset) script.dataset.loaded = "true";
            resolve();
        };
        script.onerror = () => {
            scriptLoads.delete(src);
            if (script.parentNode) script.parentNode.removeChild(script);
            reject(new Error(`loadClassicScript: failed to load ${src}`));
        };
        appendToHead(script, document);
    });
    scriptLoads.set(src, promise);
    return promise;
}

function waitForScript(script, src) {
    return new Promise((resolve, reject) => {
        const onLoad = () => {
            cleanup();
            if (script.dataset) script.dataset.loaded = "true";
            resolve();
        };
        const onError = () => {
            cleanup();
            scriptLoads.delete(src);
            reject(new Error(`loadClassicScript: failed to load ${src}`));
        };
        const cleanup = () => {
            script.removeEventListener("load", onLoad);
            script.removeEventListener("error", onError);
        };
        script.addEventListener("load", onLoad, { once: true });
        script.addEventListener("error", onError, { once: true });
    });
}

function appendToHead(node, document) {
    const target = document.head || (document.body || null);
    if (!target || typeof target.appendChild !== "function") {
        throw new Error("assets: document.head is unavailable");
    }
    target.appendChild(node);
}

// ES モジュールを versionedUrl 経由で import する。同一 URL は 1 回だけ評価する。
export function importModule(path) {
    const url = versionedUrl(path);
    if (!url) return Promise.reject(new TypeError("importModule: path is required"));
    const cached = moduleLoads.get(url);
    if (cached) return cached;
    // 動的 import の失敗 (構文エラー等) は同期 throw もあり得るので Promise で包む。
    const promise = new Promise((resolve) => resolve(import(url)));
    const settled = promise.catch((error) => {
        // 失敗したモジュールをキャッシュに残すと再試行できなくなるので捨てる。
        moduleLoads.delete(url);
        throw error;
    });
    moduleLoads.set(url, settled);
    return settled;
}

// テスト用: ロード状態のキャッシュを捨てる。
export function __resetAssetCache() {
    styleLoads.clear();
    scriptLoads.clear();
    moduleLoads.clear();
}

export default {
    getAssetVersion,
    versionedUrl,
    loadStyle,
    loadStyles,
    loadClassicScript,
    importModule,
};
