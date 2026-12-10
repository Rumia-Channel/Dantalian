// Dantalian PWA Service Worker。
// App Shell とバージョン付き静的アセット (?v=) を世代管理キャッシュし、
// 異なるバージョンの App Shell と遅延ロードモジュールが混在しないようにする。
//
// 完全オフラインでもトップ情報とキャッシュ済みの読書資産・音声を利用できる
// ように、App Shell 世代キャッシュに加えて 3 つのキャッシュ層を持つ:
//   - dantalian-reader-assets: 読書ページ (/reader/) の HTML と Bibi 配布物、
//     内容ハッシュ付き /js/ /css/ アセット。URL が内容を指すためキャッシュ優先。
//   - dantalian-api-cache: トップ情報 API (allowlist) の network-first 写し。
//     ネットワーク失敗時にだけキャッシュへフォールバックする。
//   - dantalian-images: カバー画像の stale-while-revalidate 写し。
// 音声と EPUB は既存の別経路 (IndexedDB キャッシュ / epubCache フック) が面倒を
// 見るため、ここではネットワーク透過のままにする。
// 音声再生中の強制リロードを避けるため、既存クライアント稼働中の更新は
// クライアントからの SKIP_WAITING メッセージ受信時にのみ有効化する。

const SW_VERSION = "ASSET_VERSION";
const CACHE_PREFIX = "dantalian-shell-";
const SHELL_CACHE = `${CACHE_PREFIX}${SW_VERSION}`;
const READER_CACHE = "dantalian-reader-assets";
const API_CACHE = "dantalian-api-cache";
const IMAGES_CACHE = "dantalian-images";
// 読書資産キャッシュの世代メタ (Cache API のキーに使う URL 文字列)。
const READER_META_KEY = "__version__";
// 保存時刻ヘッダー: activate で API・画像キャッシュの期限切れ掃除に使う。
const CACHED_AT_HEADER = "X-Dantalian-Cached-At";
const CACHE_ENTRY_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// 音声と EPUB はキャッシュしない (IndexedDB / epubCache が面倒を見る)。
const BYPASS_PREFIXES = [
    "/audio/",
    "/epubs/",
];

const BYPASS_EXACT = new Set(["/sw.js", "/LICENSE", "/NOTICE"]);

// オフライン写しを許す API GET。セグメント単位の前方一致で判定する。
// /api/health は認証要件の確認に使うため常に素通し。/api/audio/* や
// /api/uploads/* など、ここに挙げていない API も素通しのまま。
const API_CACHE_PREFIXES = [
    "/api/books",
    "/api/authors",
    "/api/series",
    "/api/grand-series",
    "/api/labels",
    "/api/cds",
    "/api/playlists",
    "/api/borrowers",
    "/api/storage-locations",
    "/api/settings",
    "/api/narou/connection",
    "/api/reader-navigation",
];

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

// 読書ページ本体へのナビゲーション (ランチャー URL)。
const READER_NAV_PATHS = new Set(["/reader", "/reader/"]);
// Bibi スタンドアロンページ (ホストエントリ)。
const BIBI_HOST_PAGE = "/vendor/bibi/dantalian.html";

// SPA が遅延ロードする画面モジュール・従属スクリプト・リーダー境界モジュール。
// "/" の HTML には現れないため、インストール時に先読みしておかないと
// App Shell 更新の直後 (世代キャッシュが空の直後) の完全オフラインで
// トップ画面などが開けなくなる。失敗した資産はインストールを壊さず、
// 初回アクセス時にランタイム経路で取得される。
const SHELL_LAZY_ASSETS = [
    "/js/pages/catalogue.js", "/js/pages/music.js", "/js/pages/authors.js",
    "/js/pages/register.js", "/js/pages/edit.js", "/js/pages/manage.js",
    "/js/pages/licenses.js",
    "/js/reader/adapter.js", "/js/reader/controller.js", "/js/reader/standalone-adapter.js",
    "/js/audio-preprocessor.js", "/js/book-grid.js", "/js/book-links.js", "/js/borrowers.js",
    "/js/detail.js", "/js/edit/book-files.js", "/js/edit/copies.js", "/js/edit/main.js",
    "/js/edit/track-duration.js", "/js/edit/tracks.js", "/js/epub-cache.js",
    "/js/epub-cache-manage.js", "/js/labels.js", "/js/music/playlist-editor.js",
    "/js/music/playlists.js", "/js/narou-catalogue.js", "/js/narou-client.js",
    "/js/narou-manage.js", "/js/reader-preferences.js", "/js/register/audiobook.js",
    "/js/register/cd-candidates.js", "/js/register/cd.js", "/js/register/dlsite.js",
    "/js/register/isbn.js", "/js/register/isdn.js", "/js/register/manual.js",
    "/js/register/tabs.js", "/js/searchable-select.js", "/js/series.js",
    "/js/settings-manage.js", "/js/storage-locations.js", "/js/upload-target.js",
    "/js/upload.js",
];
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

function isBibiAsset(url) {
    return url.pathname.startsWith("/vendor/bibi/");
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

// セグメント単位の前方一致 (/api/books/1 は含むが /api/books-extra は含まない)。
function pathStartsWith(pathname, prefix) {
    if (!pathname.startsWith(prefix)) return false;
    return pathname.length === prefix.length || pathname.charAt(prefix.length) === "/";
}

function matchesApiCachePath(pathname) {
    return API_CACHE_PREFIXES.some((prefix) => pathStartsWith(pathname, prefix));
}

// 保存用の写しに保存時刻ヘッダーを付ける。Cache API のキーは Request の URL。
// Content-Encoding は fetch の時点で復号済みのため、付け直すと二重に解釈される。
async function putWithCachedAt(cache, request, response) {
    try {
        const copy = response.clone();
        const headers = new Headers(response.headers);
        headers.delete("Content-Encoding");
        headers.set(CACHED_AT_HEADER, String(Date.now()));
        await cache.put(request, new Response(copy.body, {
            status: copy.status,
            statusText: copy.statusText,
            headers,
        }));
    } catch {}
}

function offlineResponse() {
    return new Response("Offline", { status: 503 });
}

function offlineJsonResponse() {
    return new Response(
        JSON.stringify({ error: "オフラインのため、キャッシュされていない情報は取得できません。" }),
        { status: 503, headers: { "Content-Type": "application/json" } },
    );
}

// キャッシュ優先。URL が内容 (ハッシュ) を指すためキャッシュは immutable。
// ミスしたときはネットワークから取り、失敗したらオフライン応答を返す。
async function cacheFirst(request, cacheName) {
    const cache = await caches.open(cacheName);
    const cached = await cache.match(request);
    if (cached) return cached;
    try {
        const response = await fetch(request);
        if (response.ok) await putWithCachedAt(cache, request, response);
        return response;
    } catch {
        return offlineResponse();
    }
}

// network-first: 成功したらキャッシュを更新し、失敗したらキャッシュから返す。
// matchOptions (例: { ignoreSearch: true }) はオフライン時のフォールバック検索にだけ
// 使う。まず完全一致を試し、見つからなければ検索条件つきで探す。
async function networkFirst(request, cacheName, matchOptions) {
    const cache = await caches.open(cacheName);
    try {
        const response = await fetch(request);
        if (response.ok) await putWithCachedAt(cache, request, response);
        return response;
    } catch {
        const exact = await cache.match(request);
        if (exact) return exact;
        const relaxed = matchOptions ? await cache.match(request, matchOptions) : null;
        return relaxed || offlineResponse();
    }
}

// API GET の allowlist: network-first + ネットワーク失敗時のみキャッシュへ。
// HTTP エラー (401/403/503 等) はそのまま呼び出し元へ返す。
async function apiFirst(request) {
    const cache = await caches.open(API_CACHE);
    try {
        const response = await fetch(request);
        if (response.ok) await putWithCachedAt(cache, request, response);
        return response;
    } catch {
        return (await cache.match(request)) || offlineJsonResponse();
    }
}

// カバー画像: stale-while-revalidate (キャッシュ hit は即返し裏で更新、miss は取得)。
async function staleWhileRevalidate(event, request) {
    const cache = await caches.open(IMAGES_CACHE);
    const cached = await cache.match(request);
    const update = fetch(request).then(async (response) => {
        if (response.ok) await putWithCachedAt(cache, request, response);
        return response;
    });
    if (cached) {
        // 応答を待たせずにキャッシュを返し、更新は裏で完了させる。
        event.waitUntil(update.catch(() => {}));
        return cached;
    }
    try {
        return await update;
    } catch {
        return offlineResponse();
    }
}

// バージョン付き静的アセット。現行世代 (v === SW_VERSION) は App Shell の
// 世代キャッシュへ検証付きで保存する。それ以外の ?v= は読書ページの内容
// ハッシュ付き資産なのでキャッシュ優先。ただし SPA クライアントからの旧
// バージョン要求は従来どおり検証のみ行い、世代の混入を防ぐ。
async function handleVersionedAsset(event, request, requestedVersion) {
    if (requestedVersion === SW_VERSION) {
        const cache = await caches.open(SHELL_CACHE);
        const cached = await cache.match(request);
        if (cached) return cached;
        const response = await fetch(request, { cache: "no-store" });
        if (!response.ok) return response;
        if (!isAssetVersion(response, requestedVersion)) {
            return new Response("App Shell update required", { status: 503 });
        }
        await cache.put(request, response.clone()).catch(() => {});
        return response;
    }
    const client = event.clientId ? await self.clients.get(event.clientId) : null;
    const clientPath = client ? new URL(client.url).pathname : "";
    if (clientPath && SPA_NAV_PATHS.has(clientPath)) {
        // 既存 SPA クライアントの旧バージョン資産: 検証のみ (キャッシュしない)。
        const response = await fetch(request, { cache: "no-store" });
        if (!response.ok) return response;
        if (!isAssetVersion(response, requestedVersion)) {
            return new Response("App Shell update required", { status: 503 });
        }
        return response;
    }
    // 読書ページの内容ハッシュ付き資産: キャッシュ優先 (検証パスは適用しない)。
    // SPA クライアントは上の分岐で処理されるため、ここには読書ページ向けだけが来る。
    return cacheFirst(request, READER_CACHE);
}

// html 本文から "?v=" つき同一 Origin のバージョン資産を集める。
// "/" (SPA) と "/reader" (読書ランチャー) の両方に使う。
function collectShellAssetUrls(html, urls) {
    for (const [, value] of html.matchAll(/"(\/[^"\s]+\?v=[^"\s]+)"/g)) {
        const url = new URL(value, self.location.origin);
        if (url.origin === self.location.origin && isVersionedStaticAsset(url)
            && url.searchParams.get("v") === SW_VERSION) urls.add(url.href);
    }
}

self.addEventListener("install", (event) => {
    event.waitUntil((async () => {
        const shell = await fetch("/", { cache: "reload" });
        if (!isAssetVersion(shell, SW_VERSION)) throw new Error("App Shell version mismatch");
        const html = await shell.clone().text();
        const urls = new Set();
        collectShellAssetUrls(html, urls);
        // 読書ランチャーの html からも資産を集める。auth.js / reader-launch.js / reader.js
        // は "/" には現れないため、ここを外すと App Shell 更新直後の完全オフラインで
        // 読書ページが開けなくなる。html 本体の保存は activate で行う (install で
        // 書いても activate の世代メタ初期化で消されてしまう)。取得失敗では
        // インストールを壊さず、資産抽出だけ諦める。
        let readerHtml = null;
        try {
            const fetched = await fetch("/reader", { cache: "reload" });
            if (fetched.ok) readerHtml = await fetched.text();
        } catch {
            readerHtml = null;
        }
        if (readerHtml) collectShellAssetUrls(readerHtml, urls);
        const cache = await caches.open(SHELL_CACHE);
        await Promise.all(Array.from(urls, async (url) => {
            const asset = await fetch(url, { cache: "reload" });
            if (!isAssetVersion(asset, SW_VERSION)) throw new Error(`App Shell asset version mismatch: ${url}`);
            await cache.put(url, asset);
        }));
        // 遅延資産の先読みはベストエフォート: 失敗してもインストールを止めない。
        // 成功分だけキャッシュへ載り、残りは初回アクセス時にランタイム経路で取得される。
        await Promise.all(SHELL_LAZY_ASSETS.map(async (path) => {
            // キーはランタイムの fetch と同じ絶対 URL で保存する。
            const url = new URL(`${path}?v=${SW_VERSION}`, self.location.origin).href;
            if (urls.has(url)) return;
            try {
                const asset = await fetch(url, { cache: "reload" });
                if (!isAssetVersion(asset, SW_VERSION)) return;
                await cache.put(url, asset);
            } catch {
                // 先読みの失敗は無視する。
            }
        }));
        await cache.put("/", shell);
    })());
});

// 読書資産キャッシュの世代メタを確認する: バージョンが現行と異なれば全削除
// してメタを書き直す (Bibi 配布物や dantalian.html は次のオンライン利用で再
// 取得される)。キャッシュが空なら activate 時にメタを初期化する。
async function syncReaderCacheGeneration() {
    let readerCache = await caches.open(READER_CACHE);
    const metaUrl = new URL(READER_META_KEY, self.location.origin).href;
    const entries = await readerCache.keys();
    if (entries.length) {
        let storedVersion = null;
        try {
            const meta = await readerCache.match(metaUrl);
            if (meta) storedVersion = await meta.text();
        } catch {}
        if (storedVersion === SW_VERSION) return;
        await caches.delete(READER_CACHE);
        readerCache = await caches.open(READER_CACHE);
    }
    await readerCache.put(metaUrl, new Response(SW_VERSION)).catch(() => {});
}

self.addEventListener("activate", (event) => {
    event.waitUntil((async () => {
        const keys = await caches.keys();
        await Promise.all(
            keys
                .filter((key) => key.startsWith(CACHE_PREFIX) && key !== SHELL_CACHE)
                .map((key) => caches.delete(key)),
        );
        // API・画像キャッシュから保存後 30 日を過ぎたエントリを削除する。
        // 保存時刻ヘッダーが読めないエントリも掃除対象とする。
        for (const cacheName of [API_CACHE, IMAGES_CACHE]) {
            const cache = await caches.open(cacheName);
            const requests = await cache.keys();
            await Promise.all(requests.map(async (request) => {
                let cachedAt = Number.NaN;
                try {
                    const cached = await cache.match(request);
                    cachedAt = Number(cached && cached.headers.get(CACHED_AT_HEADER));
                } catch {}
                if (!Number.isFinite(cachedAt) || Date.now() - cachedAt > CACHE_ENTRY_TTL_MS) {
                    await cache.delete(request).catch(() => {});
                }
            }));
        }
        await syncReaderCacheGeneration();
        // 読書ランチャーの html をリーダーキャッシュへ。世代メタの初期化でキャッシュが
        // 作り直されるため install ではなくここで書く (/reader と /reader/ はパスが
        // 別扱いなので両方のキーに置く)。失敗しても activate は壊さない。
        try {
            const readerDoc = await fetch("/reader", { cache: "reload" });
            if (readerDoc.ok) {
                const readerCache = await caches.open(READER_CACHE);
                const readerUrl = new URL("/reader", self.location.origin).href;
                // put は body を消費するため、2 キー分は事前に clone しておく。
                const readerDocForSlash = readerDoc.clone();
                await readerCache.put(readerUrl, readerDoc);
                await readerCache.put(`${readerUrl}/`, readerDocForSlash);
            }
        } catch {
            // オフライン等では諦め、次のオンラインアクセス時のキャッシュに委ねる。
        }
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

    // Bibi スタンドアロンページ: network-first (成功でキャッシュ更新、失敗でキャッシュ)。
    if (url.pathname === BIBI_HOST_PAGE) {
        // 起動 URL は書籍ごとにクエリが異なるため、オフライン時はクエリを無視して探す。
        event.respondWith(networkFirst(request, READER_CACHE, { ignoreSearch: true }));
        return;
    }

    // 読書ページ本体へのナビゲーション: network-first (SPA ナビゲーションと同じ構造)。
    // こちらも book= などのクエリを無視してフォールバックする。
    if (request.mode === "navigate" && READER_NAV_PATHS.has(url.pathname)) {
        event.respondWith(networkFirst(request, READER_CACHE, { ignoreSearch: true }));
        return;
    }

    // Bibi 配布物 (?v= の有無にかかわらず): キャッシュ優先。
    if (isBibiAsset(url)) {
        event.respondWith(cacheFirst(request, READER_CACHE));
        return;
    }

    if (isVersionedStaticAsset(url)) {
        event.respondWith(handleVersionedAsset(event, request, url.searchParams.get("v")));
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
        return;
    }

    // トップ情報 API の allowlist: network-first + 失敗時キャッシュフォールバック。
    if (matchesApiCachePath(url.pathname)) {
        event.respondWith(apiFirst(request));
        return;
    }

    // カバー画像: stale-while-revalidate。
    if (url.pathname.startsWith("/images/")) {
        event.respondWith(staleWhileRevalidate(event, request));
    }
});
