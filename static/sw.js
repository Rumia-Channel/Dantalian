// Dantalian PWA Service Worker。
// App Shell とバージョン付き静的アセット (?v=ASSET_VERSION) を世代管理キャッシュし、
// 異なるバージョンの App Shell と遅延ロードモジュールが混在しないようにする。
// API・認証済みデータ・音声・EPUB・画像・Bibi はネットワーク透過（キャッシュしない）。
// 音声再生中の強制リロードを避けるため、既存クライアント稼働中の更新は
// クライアントからの SKIP_WAITING メッセージ受信時にのみ有効化する。

const SW_VERSION = "ASSET_VERSION";
const CACHE_PREFIX = "dantalian-shell-";
const SHELL_CACHE = `${CACHE_PREFIX}${SW_VERSION}`;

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

function isAssetVersion(response, version) {
    return response.ok && response.type === "basic"
        && response.headers.get("X-Dantalian-Asset-Version") === version;
}

self.addEventListener("install", (event) => {
    event.waitUntil((async () => {
        const shell = await fetch("/", { cache: "reload" });
        if (!isAssetVersion(shell, SW_VERSION)) throw new Error("App Shell version mismatch");
        const html = await shell.clone().text();
        const urls = new Set();
        for (const [, value] of html.matchAll(/"(\/[^"\s]+\?v=[^"\s]+)"/g)) {
            const url = new URL(value, self.location.origin);
            if (url.origin === self.location.origin && isVersionedStaticAsset(url)
                && url.searchParams.get("v") === SW_VERSION) urls.add(url.href);
        }
        const cache = await caches.open(SHELL_CACHE);
        await Promise.all(Array.from(urls, async (url) => {
            const asset = await fetch(url, { cache: "reload" });
            if (!isAssetVersion(asset, SW_VERSION)) throw new Error(`App Shell asset version mismatch: ${url}`);
            await cache.put(url, asset);
        }));
        await cache.put("/", shell);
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

    // Bibi と standalone ページには異なるハッシュもあるため、世代の照合は
    // App Shell のクライアントと、この SW が管理するアセットに限定する。
    if (isVersionedStaticAsset(url)) {
        const requestedVersion = url.searchParams.get("v");
        event.respondWith((async () => {
            const current = requestedVersion === SW_VERSION;
            if (!current) {
                const client = event.clientId && await self.clients.get(event.clientId);
                if (!client || !SPA_NAV_PATHS.has(new URL(client.url).pathname)) return fetch(request);
            }
            const cache = current ? await caches.open(SHELL_CACHE) : null;
            const cached = await cache?.match(request);
            if (cached) return cached;
            const response = await fetch(request, { cache: "no-store" });
            if (!response.ok) return response;
            if (!isAssetVersion(response, requestedVersion)) {
                return new Response("App Shell update required", { status: 503 });
            }
            if (cache) await cache.put(request, response.clone()).catch(() => {});
            return response;
        })());
        return;
    }

    // SPA 画面ナビゲーション: 常にネットワーク優先で最新 App Shell を返し、オフライン時のみ現行キャッシュへフォールバック。
    if (request.mode === "navigate" && SPA_NAV_PATHS.has(url.pathname)) {
        event.respondWith((async () => {
            try {
                return await fetch(request);
            } catch {
                const cache = await caches.open(SHELL_CACHE);
                return (await cache.match("/")) || new Response("Offline", { status: 503 });
            }
        })());
    }
});
