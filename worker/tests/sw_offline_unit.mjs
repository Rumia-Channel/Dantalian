import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const sourceUrl = new URL("../../static/sw.js", import.meta.url);
const source = await readFile(sourceUrl, "utf8");

const ORIGIN = "https://dantalian.test";
const DAY_MS = 24 * 60 * 60 * 1000;
const READER_CACHE = "dantalian-reader-assets";
const API_CACHE = "dantalian-api-cache";
const IMAGES_CACHE = "dantalian-images";
const CACHED_AT_HEADER = "X-Dantalian-Cached-At";
const READER_META_URL = `${ORIGIN}/__version__`;

test("sw.js keeps exactly one build-time version placeholder", () => {
  // ビルド時の "ASSET_VERSION" 置換 (src/main.rs と worker/build_assets.mjs) のため、
  // リテラルはちょうど 1 つでなければならない。
  assert.equal(source.match(/ASSET_VERSION/g).length, 1);
  assert.match(source, /const SW_VERSION = "ASSET_VERSION";/);
});

// sw.js を vm で読み込み、self/caches/fetch/clients をスタブする。
// Cache スタブは put 時に本文を文字列で写し取り、match のたびに新しい Response を
// 作って返す (実際の Cache API と同じく、保存済みの応答を繰り返し読める)。
function loadServiceWorker({ network = () => new Response("ok"), clients = new Map() } = {}) {
  const listeners = new Map([
    ["install", []],
    ["activate", []],
    ["fetch", []],
    ["message", []],
  ]);
  const stores = new Map();
  const fetchCalls = [];

  function keyOf(key) {
    if (key && typeof key === "object" && typeof key.url === "string") return key.url;
    return String(key);
  }

  function createCache() {
    const entries = new Map();
    return {
      async put(request, response) {
        entries.set(keyOf(request), {
          body: await response.text(),
          status: response.status,
          statusText: response.statusText,
          headers: [...response.headers],
        });
      },
      async match(request, options) {
        let key = keyOf(request);
        if (!entries.has(key) && options && options.ignoreSearch) {
          // ignoreSearch: パスのみ一致するエントリを探す (クエリは無視)。
          let pathname = null;
          try {
            pathname = new URL(key).pathname;
          } catch {}
          if (pathname) {
            for (const candidate of entries.keys()) {
              try {
                if (new URL(candidate).pathname === pathname) {
                  key = candidate;
                  break;
                }
              } catch {}
            }
          }
        }
        const entry = entries.get(key);
        if (!entry) return undefined;
        return new Response(entry.body, {
          status: entry.status,
          statusText: entry.statusText,
          headers: new Headers(entry.headers),
        });
      },
      async delete(request) {
        return entries.delete(keyOf(request));
      },
      async keys() {
        return [...entries.keys()];
      },
    };
  }

  const sandbox = {
    URL,
    Headers,
    Response,
    console,
    fetch: async (request) => {
      const url = keyOf(request);
      fetchCalls.push(url);
      return network(url, request);
    },
    caches: {
      open: async (name) => {
        if (!stores.has(name)) stores.set(name, createCache());
        return stores.get(name);
      },
      keys: async () => [...stores.keys()],
      delete: async (name) => stores.delete(name),
    },
    clients: {
      get: async (id) => clients.get(id) || null,
      claim: async () => {},
    },
    location: { origin: ORIGIN },
    skipWaiting: async () => {},
    addEventListener(type, listener) {
      listeners.get(type)?.push(listener);
    },
  };
  sandbox.self = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "sw.js" });
  return { sandbox, listeners, stores, fetchCalls };
}

// fetch イベントを駆動する。respondWith が呼ばれたかどうかと、その Promise を返す。
async function fireFetch(sw, { url, method = "GET", headers = {}, mode, clientId = "" }) {
  const request = { url, method, mode, headers: new Headers(headers) };
  const event = {
    request,
    clientId,
    responded: false,
    responsePromise: null,
    waitUntilPromises: [],
    respondWith(promise) {
      event.responded = true;
      event.responsePromise = promise;
    },
    waitUntil(promise) {
      event.waitUntilPromises.push(promise);
    },
  };
  for (const listener of [...sw.listeners.get("fetch")]) listener(event);
  return event;
}

async function fireActivate(sw) {
  const event = {
    waitUntilPromises: [],
    waitUntil(promise) {
      event.waitUntilPromises.push(promise);
    },
  };
  for (const listener of [...sw.listeners.get("activate")]) listener(event);
  await Promise.all(event.waitUntilPromises);
}

const networkError = () => { throw new TypeError("Failed to fetch"); };

test("reader assets with a content-hash version are cache-first", async () => {
  let hits = 0;
  const sw = loadServiceWorker({
    network: (url) => {
      hits += 1;
      return new Response(`body of ${url}`);
    },
    clients: new Map([["reader-client", { url: `${ORIGIN}/reader/?book=1` }]]),
  });
  const asset = `${ORIGIN}/js/epub-cache.js?v=${"a".repeat(64)}`;
  const first = await fireFetch(sw, { url: asset });
  assert.equal(first.responded, true);
  assert.equal(await (await first.responsePromise).text(), `body of ${asset}`);
  assert.equal(hits, 1);

  // 2 回目はキャッシュから返り、ネットワークへは行かない。
  const second = await fireFetch(sw, { url: asset });
  assert.equal(second.responded, true);
  assert.equal(await (await second.responsePromise).text(), `body of ${asset}`);
  assert.equal(hits, 1);

  // 読書ページクライアントからの要求も同じ扱い。
  const fromReader = await fireFetch(sw, { url: `${ORIGIN}/js/narou-client.js?v=${"b".repeat(64)}`, clientId: "reader-client" });
  assert.equal(fromReader.responded, true);
  assert.equal((await fromReader.responsePromise).status, 200);
  assert.equal(hits, 2);
});

test("bibi distribution assets are cache-first with or without a version", async () => {
  let hits = 0;
  const sw = loadServiceWorker({
    network: (url) => {
      hits += 1;
      return new Response(`bibi ${url}`);
    },
  });
  const versioned = `${ORIGIN}/vendor/bibi/resources/scripts/bibi.js?v=sha`;
  const unversioned = `${ORIGIN}/vendor/bibi/extensions/extractor/at-once.js`;
  for (const url of [versioned, unversioned]) {
    const first = await fireFetch(sw, { url });
    assert.equal(first.responded, true);
    assert.equal(await (await first.responsePromise).text(), `bibi ${url}`);
    const second = await fireFetch(sw, { url });
    assert.equal(await (await second.responsePromise).text(), `bibi ${url}`);
  }
  assert.equal(hits, 2);

  // 取得に失敗したことのある (キャッシュが無い) 資産は 503 を返す。
  const failing = loadServiceWorker({ network: networkError });
  const miss = await fireFetch(failing, { url: unversioned });
  assert.equal(miss.responded, true);
  assert.equal((await miss.responsePromise).status, 503);
});

test("dantalian.html is network-first and falls back to the cache", async () => {
  let offline = false;
  const sw = loadServiceWorker({
    network: (url) => {
      if (offline) throw networkError();
      return new Response(`<!doctype html>host entry ${url}`);
    },
  });
  const url = `${ORIGIN}/vendor/bibi/dantalian.html`;
  const first = await fireFetch(sw, { url, mode: "navigate" });
  assert.equal(first.responded, true);
  assert.equal(await (await first.responsePromise).text(), `<!doctype html>host entry ${url}`);
  const cache = await sw.sandbox.caches.open(READER_CACHE);
  assert.ok(await cache.match(url), "the successful response is cached");

  offline = true;
  const second = await fireFetch(sw, { url, mode: "navigate" });
  assert.equal(second.responded, true);
  assert.equal(await (await second.responsePromise).text(), `<!doctype html>host entry ${url}`);

  // 起動 URL は書籍ごとにクエリが変わるが html は同一なので、
  // キャッシュ済みならクエリが違ってもオフラインで開ける。
  const fresh = await fireFetch(sw, { url: `${url}?book=9`, mode: "navigate" });
  assert.equal((await fresh.responsePromise).status, 200, "cross-query offline fallback");
  assert.equal(await (await fresh.responsePromise).text(), `<!doctype html>host entry ${url}`);
});

test("/reader navigation is network-first with a cache fallback", async () => {
  let offline = false;
  const sw = loadServiceWorker({
    network: (url) => {
      if (offline) throw networkError();
      return new Response(`<html>reader ${url}`);
    },
  });
  const url = `${ORIGIN}/reader/?narou=1`;
  const first = await fireFetch(sw, { url, mode: "navigate" });
  assert.equal(first.responded, true);
  assert.equal(await (await first.responsePromise).text(), `<html>reader ${url}`);
  const cache = await sw.sandbox.caches.open(READER_CACHE);
  assert.ok(await cache.match(url), "the successful navigation is cached");

  offline = true;
  const second = await fireFetch(sw, { url, mode: "navigate" });
  assert.equal(second.responded, true);
  assert.equal(await (await second.responsePromise).text(), `<html>reader ${url}`);

  // クエリが違っても同じパスならオフライン時はキャッシュした html で開ける
  // (html は書籍ごとに同一で、book= はクライアント側で処理される)。
  const otherBook = await fireFetch(sw, { url: `${ORIGIN}/reader/?narou=2`, mode: "navigate" });
  assert.equal((await otherBook.responsePromise).status, 200, "cross-query offline fallback");

  // 末尾スラッシュ無しは別パス。未キャッシュ + オフラインは 503。
  const bare = await fireFetch(sw, { url: `${ORIGIN}/reader`, mode: "navigate" });
  assert.equal((await bare.responsePromise).status, 503);
});

test("allowlisted API GETs are network-first with an offline cache", async () => {
  let offline = false;
  const sw = loadServiceWorker({
    network: () => {
      if (offline) throw networkError();
      return new Response(JSON.stringify({ items: [{ id: 1 }] }), { headers: { "Content-Type": "application/json" } });
    },
  });
  const urls = [`${ORIGIN}/api/books`, `${ORIGIN}/api/books/1`, `${ORIGIN}/api/narou/connection`];
  for (const url of urls) {
    const first = await fireFetch(sw, { url });
    assert.equal(first.responded, true, url);
    assert.equal(await (await first.responsePromise).text(), JSON.stringify({ items: [{ id: 1 }] }));
  }
  offline = true;
  for (const url of urls) {
    const cached = await fireFetch(sw, { url });
    assert.equal(cached.responded, true, url);
    assert.equal(await (await cached.responsePromise).text(), JSON.stringify({ items: [{ id: 1 }] }));
  }
  // キャッシュしていない API はオフラインで JSON の 503。
  const miss = await fireFetch(sw, { url: `${ORIGIN}/api/cds` });
  const missResponse = await miss.responsePromise;
  assert.equal(missResponse.status, 503);
  assert.equal(missResponse.headers.get("Content-Type"), "application/json");
});

test("non-allowlisted or partial requests are never intercepted", async () => {
  const sw = loadServiceWorker({ network: () => new Response("[]") });
  const cases = [
    { url: `${ORIGIN}/api/audio/stream/1`, note: "audio API stays outside the allowlist" },
    { url: `${ORIGIN}/api/uploads/covers/complete`, note: "upload API stays outside the allowlist" },
    { url: `${ORIGIN}/api/health`, note: "health is always bypassed" },
    { url: `${ORIGIN}/api/books-extra`, note: "prefix matching is per segment" },
    { url: `${ORIGIN}/api/books`, headers: { range: "bytes=0-1" }, note: "range requests bypass" },
    { url: `${ORIGIN}/api/books`, method: "POST", note: "non-GET requests bypass" },
    { url: `${ORIGIN}/audio/fixture.wav`, note: "audio stays passthrough" },
    { url: `${ORIGIN}/epubs/book.epub`, note: "EPUB stays passthrough" },
    { url: `${ORIGIN}/vendor/bibi/resources/x.js`, headers: { range: "bytes=0-" }, note: "ranged bibi assets bypass" },
    { url: `https://narou.example.com/api/read/v1/novels`, note: "cross-origin requests bypass" },
  ];
  for (const input of cases) {
    const event = await fireFetch(sw, input);
    assert.equal(event.responded, false, `${input.note} (${input.url})`);
  }
});

test("cover images are stale-while-revalidate", async () => {
  let counter = 0;
  const sw = loadServiceWorker({ network: () => new Response(`image ${counter++}`) });
  const url = `${ORIGIN}/images/cover.webp`;
  const first = await fireFetch(sw, { url });
  assert.equal(await (await first.responsePromise).text(), "image 0");

  // hit はキャッシュを即座に返し、裏で更新する。
  const second = await fireFetch(sw, { url });
  assert.equal(await (await second.responsePromise).text(), "image 0");
  await Promise.all(second.waitUntilPromises);
  const cache = await sw.sandbox.caches.open(IMAGES_CACHE);
  assert.equal(await (await cache.match(url)).text(), "image 1");

  // miss + ネットワーク失敗は 503。
  const failing = loadServiceWorker({ network: networkError });
  const miss = await fireFetch(failing, { url: `${ORIGIN}/images/missing.webp` });
  assert.equal((await miss.responsePromise).status, 503);
});

test("activate prunes expired API and image entries", async () => {
  const sw = loadServiceWorker({ network: () => new Response("[]") });
  const apiCache = await sw.sandbox.caches.open(API_CACHE);
  await apiCache.put(`${ORIGIN}/api/books`, new Response("[]", { headers: { [CACHED_AT_HEADER]: String(Date.now()) } }));
  await apiCache.put(`${ORIGIN}/api/books?stale=1`, new Response("[]", { headers: { [CACHED_AT_HEADER]: String(Date.now() - 31 * DAY_MS) } }));
  await apiCache.put(`${ORIGIN}/api/books?headerless=1`, new Response("[]"));
  const imagesCache = await sw.sandbox.caches.open(IMAGES_CACHE);
  await imagesCache.put(`${ORIGIN}/images/old.webp`, new Response("img", { headers: { [CACHED_AT_HEADER]: String(Date.now() - 40 * DAY_MS) } }));
  await imagesCache.put(`${ORIGIN}/images/new.webp`, new Response("img", { headers: { [CACHED_AT_HEADER]: String(Date.now()) } }));

  await fireActivate(sw);

  assert.deepEqual(await apiCache.keys(), [`${ORIGIN}/api/books`]);
  assert.deepEqual(await imagesCache.keys(), [`${ORIGIN}/images/new.webp`]);
});

test("activate wipes the reader cache when the version differs", async () => {
  const sw = loadServiceWorker({ network: () => new Response("asset") });
  const readerCache = await sw.sandbox.caches.open(READER_CACHE);
  await readerCache.put(READER_META_URL, new Response("previous-version"));
  await readerCache.put(`${ORIGIN}/vendor/bibi/resources/scripts/bibi.js`, new Response("old asset"));

  await fireActivate(sw);

  const fresh = await sw.sandbox.caches.open(READER_CACHE);
  const keys = await fresh.keys();
  // 前世代の資産は消えるが、世代メタの初期化「後」に読書ランチャーの html が
  // 入り直す (install で書くとこの wipe に消されるため activate で書く設計)。
  assert.ok(!keys.includes(`${ORIGIN}/vendor/bibi/resources/scripts/bibi.js`), "stale assets are wiped");
  assert.ok(keys.includes(`${ORIGIN}/reader`), "the reader html is refilled after the wipe");
  assert.ok(keys.includes(`${ORIGIN}/reader/`));
  assert.equal(await (await fresh.match(READER_META_URL)).text(), "ASSET_VERSION");
});

test("activate initializes or keeps the reader cache version meta", async () => {
  // 空のキャッシュにはメタを初期化する。
  const empty = loadServiceWorker({ network: () => new Response("asset") });
  await fireActivate(empty);
  const emptyCache = await empty.sandbox.caches.open(READER_CACHE);
  const emptyKeys = await emptyCache.keys();
  assert.ok(emptyKeys.includes(READER_META_URL));
  assert.ok(emptyKeys.includes(`${ORIGIN}/reader`), "activate fills the reader html");
  assert.equal(await (await emptyCache.match(READER_META_URL)).text(), "ASSET_VERSION");

  // バージョンが一致していれば資産を保持する。
  const kept = loadServiceWorker({ network: () => new Response("asset") });
  const keptCache = await kept.sandbox.caches.open(READER_CACHE);
  await keptCache.put(READER_META_URL, new Response("ASSET_VERSION"));
  await keptCache.put(`${ORIGIN}/vendor/bibi/resources/scripts/bibi.js`, new Response("asset"));
  await fireActivate(kept);
  const keptAfter = await kept.sandbox.caches.open(READER_CACHE);
  // メタ + bibi.js + 読書ランチャー html (2 キー) が残る。
  assert.equal((await keptAfter.keys()).length, 4);
});

test("cached entries are stored with the cached-at header", async () => {
  const before = Date.now();
  const sw = loadServiceWorker({ network: () => new Response("data") });
  const readerUrl = `${ORIGIN}/js/reader-preferences.js?v=${"c".repeat(64)}`;
  // 応答の完了 (保存を含む) を待ってからキャッシュを調べる。
  for (const url of [`${ORIGIN}/api/books`, readerUrl, `${ORIGIN}/images/cover.webp`]) {
    const event = await fireFetch(sw, { url });
    await event.responsePromise;
  }

  const apiCache = await sw.sandbox.caches.open(API_CACHE);
  const apiCachedAt = Number((await apiCache.match(`${ORIGIN}/api/books`)).headers.get(CACHED_AT_HEADER));
  const readerCache = await sw.sandbox.caches.open(READER_CACHE);
  const readerCachedAt = Number((await readerCache.match(readerUrl)).headers.get(CACHED_AT_HEADER));
  const imagesCache = await sw.sandbox.caches.open(IMAGES_CACHE);
  const imagesCachedAt = Number((await imagesCache.match(`${ORIGIN}/images/cover.webp`)).headers.get(CACHED_AT_HEADER));

  for (const [label, cachedAt] of [["api", apiCachedAt], ["reader", readerCachedAt], ["images", imagesCachedAt]]) {
    assert.ok(Number.isFinite(cachedAt) && cachedAt >= before && cachedAt <= Date.now(), `${label} entry carries ${CACHED_AT_HEADER}`);
  }
});

// vm 上の new Response は type が "default" になるため、isAssetVersion が見る
// type: "basic" の応答を偽装するためのスタブ (ブラウザの同一 Origin fetch と同じ)。
function basicResponse(body, headers) {
  return {
    ok: true,
    type: "basic",
    status: 200,
    statusText: "OK",
    headers: new Headers(headers),
    clone() {
      return basicResponse(body, headers);
    },
    text: async () => body,
  };
}

test("install precaches the shell html, its assets and the SPA's lazy assets", async () => {
  const VERSION = "ASSET_VERSION";
  const sw = loadServiceWorker({
    network: (url) => {
      if (url === `${ORIGIN}/js/settings-manage.js?v=${VERSION}`) throw networkError();
      if (url === `${ORIGIN}/js/series.js?v=${VERSION}`) {
        // バージョン不一致の応答は先読みしない。
        return basicResponse("stale", { "X-Dantalian-Asset-Version": "different" });
      }
      // vm ハーネスの network は引数を解決せず渡すため、相対と絶対の両方を受ける。
      if (url === "/" || url === `${ORIGIN}/`) {
        return basicResponse(
          `<!doctype html><script src="/js/theme.js?v=${VERSION}"></script>`,
          { "X-Dantalian-Asset-Version": VERSION },
        );
      }
      if (url === "/reader" || url === `${ORIGIN}/reader`) {
        return basicResponse(
          `<!doctype html><script src="/js/auth.js?v=${VERSION}"></script>`
            + `<script src="/js/reader-launch.js?v=${VERSION}"></script>`
            + `<script src="/js/reader.js?v=${VERSION}"></script>`,
          { "X-Dantalian-Asset-Version": VERSION },
        );
      }
      return basicResponse(`asset ${url}`, { "X-Dantalian-Asset-Version": VERSION });
    },
  });
  const event = {
    waitUntilPromises: [],
    waitUntil(promise) {
      this.waitUntilPromises.push(promise);
    },
  };
  for (const listener of [...sw.listeners.get("install")]) listener(event);
  await Promise.all(event.waitUntilPromises);

  const cache = sw.stores.get(`dantalian-shell-${VERSION}`);
  assert.ok(cache, "the shell cache must be created");
  const keys = await cache.keys();
  // install は "/" をキーに保存し、ナビゲーションも同じキーで引く。
  assert.ok(keys.includes("/"), "the shell html is cached");
  // "/" の HTML に載っている資産と遅延資産の成功分が先読みされる。
  assert.ok(keys.includes(`${ORIGIN}/js/theme.js?v=${VERSION}`));
  assert.ok(keys.includes(`${ORIGIN}/js/pages/catalogue.js?v=${VERSION}`));
  assert.ok(keys.includes(`${ORIGIN}/js/reader/adapter.js?v=${VERSION}`));
  assert.ok(keys.includes(`${ORIGIN}/js/narou-catalogue.js?v=${VERSION}`));
  // 失敗・バージョン不一致の遅延資産はキャッシュに入れず、インストールも壊さない。
  assert.ok(!keys.includes(`${ORIGIN}/js/settings-manage.js?v=${VERSION}`));
  assert.ok(!keys.includes(`${ORIGIN}/js/series.js?v=${VERSION}`));
  // "/reader" の html にだけ現れる読書ランチャー系も install 時に先読みされる。
  assert.ok(keys.includes(`${ORIGIN}/js/auth.js?v=${VERSION}`), "auth.js must be precached");
  assert.ok(keys.includes(`${ORIGIN}/js/reader-launch.js?v=${VERSION}`));
  assert.ok(keys.includes(`${ORIGIN}/js/reader.js?v=${VERSION}`));

  // html 本体は install ではなく activate (世代メタ初期化の後) でリーダーキャッシュへ入る。
  const readerCache = sw.stores.get(READER_CACHE);
  assert.ok(!readerCache || !(await readerCache.keys()).includes(`${ORIGIN}/reader`),
    "install must not write the reader html (activate would wipe it)");
  await fireActivate(sw);
  const filled = sw.stores.get(READER_CACHE);
  assert.ok(filled, "the reader cache must exist after activate");
  const readerKeys = await filled.keys();
  assert.ok(readerKeys.includes(`${ORIGIN}/reader`), "activate precaches the reader html");
  assert.ok(readerKeys.includes(`${ORIGIN}/reader/`), "the trailing-slash variant is cached too");
});
