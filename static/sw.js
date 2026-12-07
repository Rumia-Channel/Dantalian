// Dantalian PWA Service Worker。
// App Shell とバージョン付き静的アセット (?v=ASSET_VERSION) を世代管理キャッシュし、
// 異なるバージョンの App Shell と遅延ロードモジュールが混在しないようにする。
// API・認証済みデータ・音声・EPUB・画像・Bibi はネットワーク透過（キャッシュしない）。
// 音声再生中の強制リロードを避けるため、既存クライアント稼働中の更新は
// クライアントからの SKIP_WAITING メッセージ受信時にのみ有効化する。

const SW_VERSION = "ASSET_VERSION";
const CACHE_PREFIX = "dantalian-shell-";
const SHELL_CACHE = `${CACHE_PREFIX}${SW_VERSION}`;

const APP_SHELL_URLS = [
    "/",
    `/favicon.svg?v=${SW_VERSION}`,
    `/css/base.css?v=${SW_VERSION}`,
    `/css/auth.css?v=${SW_VERSION}`,
    `/css/settings.css?v=${SW_VERSION}`,
    `/css/player.css?v=${SW_VERSION}`,
    `/css/player-queue.css?v=${SW_VERSION}`,
    `/css/app-shell.css?v=${SW_VERSION}`,
    `/css/responsive.css?v=${SW_VERSION}`,
];

const BYPASS_PREFIXES = [
    "/api/",
    "/audio/",
    "/epubs/",
    "/images/",
    "/vendor/",
    "/reader",
];

const BYPASS_EXACT = new Set(["/sw.js", "/LICENSE", "/NOTICE"]);

const SPA_NAV_PATHS = new Set([
    "/",
    "/books",
    "/books/",
    "/music",
    "/music/",
    "/authors",
    "/authors/",
    "/register",
    "/register/",
    "/edit",
    "/edit/",
    "/manage",
    "/manage/",
]);

function isVersionedStaticAsset(url) {
    if (!url.searchParams.has("v")) return false;
    return (
        url.pathname.startsWith("/js/")
        || url.pathname.startsWith("/css/")
        || url.pathname.startsWith("/wasm/")
        || url.pathname.startsWith("/fonts/")
        || url.pathname.startsWith("/icons/")
        || url.pathname === "/favicon.svg"
    );
}

function shouldBypass(request, url) {
    if (request.method !== "GET") return true;
    if (url.origin !== self.location.origin) return true;
    if (BYPASS_EXACT.has(url.pathname)) return true;
    if (BYPASS_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) return true;
    if (request.headers.has("range")) return true;
    return false;
}

self.addEventListener("install", (event) => {
    event.waitUntil((async () => {
        try {
            const cache = await caches.open(SHELL_CACHE);
            await Promise.allSettled(
                APP_SHELL_URLS.map((url) => cache.add(new Request(url, { cache: "reload" }))),
            );
        } catch {}
        // 初回インストール（既存クライアント未制御）のときだけ即座に有効化する。
        // 既存タブが再生中の場合は待機し、ユーザー承認の SKIP_WAITING を待つ。
        const existingClients = await self.clients.matchAll({ type: "window" });
        if (existingClients.length === 0) {
            await self.skipWaiting();
        }
    })());
});

self.addEventListener("activate", (event) => {
    event.waitUntil((async () => {
        const keys = await caches.keys();
        await Promise.all(
            keys
                .filter((key) => key.startsWith(CACHE_PREFIX) && key !== SHELL_CACHE)
                .map((key) => caches.delete(key)),
        );
        await self.clients.claim();
    })());
});

self.addEventListener("message", (event) => {
    if (event.data && event.data.type === "SKIP_WAITING") {
        self.skipWaiting();
    }
});

self.addEventListener("fetch", (event) => {
    const request = event.request;
    let url;
    try {
        url = new URL(request.url);
    } catch {
        return;
    }
    if (shouldBypass(request, url)) return;

    // バージョン固定された静的アセット: 現行 SW バージョンに一致するものだけ cache-first で応答。
    if (isVersionedStaticAsset(url)) {
        const requestedVersion = url.searchParams.get("v");
        if (requestedVersion !== SW_VERSION) return;
        event.respondWith((async () => {
            const cache = await caches.open(SHELL_CACHE);
            const cached = await cache.match(request);
            if (cached) return cached;
            const response = await fetch(request);
            if (response && response.ok && response.type === "basic") {
                cache.put(request, response.clone()).catch(() => {});
            }
            return response;
        })());
        return;
    }

    // SPA 画面ナビゲーション: 常にネットワーク優先で最新 App Shell を返し、オフライン時のみ現行キャッシュへフォールバック。
    if (request.mode === "navigate" && SPA_NAV_PATHS.has(url.pathname)) {
        event.respondWith((async () => {
            try {
                const response = await fetch(request);
                if (response && response.ok && response.type === "basic") {
                    const cache = await caches.open(SHELL_CACHE);
                    cache.put("/", response.clone()).catch(() => {});
                }
                return response;
            } catch {
                const cache = await caches.open(SHELL_CACHE);
                return (await cache.match("/")) || new Response("Offline", { status: 503 });
            }
        })());
    }
});
