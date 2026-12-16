import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const sourceUrl = new URL("../../static/js/narou-client.js", import.meta.url);
const source = await readFile(sourceUrl, "utf8");

test("narou-client.js is a classic script", () => {
  assert.doesNotMatch(source, /^\s*(import|export)\b/m, "no top-level import/export");
  assert.doesNotMatch(source, /\bexport\s+(default|const|function|class|\{)/, "no inline export");
});

// Loads the client with a stubbed fetch. `handler` receives (url, init) and
// returns { status, body } or throws. Records every requested URL. `storage`
// is an optional localStorage stub for the offline snapshots.
function loadClient(handler, storage, options = {}) {
  const requests = [];
  const AbortControllerImpl = options.AbortController
    ?? (typeof globalThis.AbortController === "function" ? globalThis.AbortController : undefined);
  const sandbox = {
    console,
    URL,
    URLSearchParams,
    setTimeout: options.setTimeout ?? setTimeout,
    clearTimeout: options.clearTimeout ?? clearTimeout,
    ...(AbortControllerImpl ? { AbortController: AbortControllerImpl } : {}),
    fetch: async (url, init) => {
      requests.push({ url: String(url), init });
      const result = await handler(String(url), init);
      return {
        ok: result.status >= 200 && result.status < 300,
        status: result.status,
        json: async () => result.body,
      };
    },
    window: {},
  };
  if (storage) sandbox.localStorage = storage;
  if (options.navigator) sandbox.navigator = options.navigator;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "narou-client.js" });
  return { client: sandbox.narouClient, requests };
}

function novelRow(id, tags) {
  return {
    id,
    title: `Novel ${id}`,
    tags,
    author: "Author",
    sitename: "Site",
    toc_url: "https://example.com/toc",
    last_update: "2026-01-01 00:00:00",
    general_lastup: "2026-01-01 00:00:00",
    length: 100,
    general_all_no: 10,
  };
}

const CONNECTION = {
  configured: true,
  source: "https://narou.example.com",
  api_base: "https://narou.example.com/api/read/v1",
  tags: ["sf"],
  use_favorites: false,
};

function connectionHandler(novelsHandler, connection = CONNECTION) {
  return (url) => {
    if (url === "/api/narou/connection") return { status: 200, body: connection };
    return novelsHandler(url);
  };
}

function novelsResponse(rows, filtered) {
  return {
    status: 200,
    body: {
      records_total: filtered,
      records_filtered: filtered,
      offset: 0,
      limit: rows.length,
      data: rows,
    },
  };
}

test("every catalogue page is bounded and filtered by tags in the API request", async () => {
  const rows = Array.from({ length: 100 }, (_, index) => novelRow(index + 1, ["fantasy", "恋愛"]));
  const { client, requests } = loadClient(
    connectionHandler((url) => {
      const { pathname, searchParams } = new URL(url);
      assert.equal(pathname, "/api/read/v1/novels");
      assert.deepEqual(searchParams.getAll("limit"), ["50"]);
      assert.deepEqual(searchParams.getAll("tag"), ["sf|fantasy", "恋愛"]);
      assert.deepEqual(searchParams.getAll("not_tag"), ["r15|global"]);
      const offset = Number(searchParams.get("offset"));
      return novelsResponse(rows.slice(offset, offset + 50), rows.length);
    }, { ...CONNECTION, tags: ["sf|fantasy 恋愛 -r15", "-global"] }),
  );

  const result = await client.loadCatalogue();
  assert.equal(result.state, "ready");
  assert.deepEqual(Array.from(result.items, (item) => item.narou_id), rows.map(({ id }) => id));

  const novelRequests = requests.filter(({ url }) => url.includes("/novels"));
  const offsets = novelRequests.map(({ url }) => new URL(url).searchParams.get("offset"));
  assert.deepEqual(offsets, ["0", "50"]);
});

test("favourite tags are sent to the list endpoint rather than filtering an unfiltered list", async () => {
  const { client, requests } = loadClient(
    connectionHandler((url) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === "/api/read/v1/favorite-tags") {
        return { status: 200, body: { success: true, tags: ["お気に入り"] } };
      }
      assert.equal(pathname, "/api/read/v1/novels");
      assert.deepEqual(searchParams.getAll("tag"), ["お気に入り"]);
      assert.equal(searchParams.get("not_tag"), "global");
      return novelsResponse([novelRow(1, ["お気に入り"])], 1);
    }, { ...CONNECTION, tags: ["-global"], use_favorites: true }),
  );
  const result = await client.loadCatalogue();
  assert.equal(result.items[0].narou_id, 1);
  assert.equal(requests.filter(({ url }) => url.includes("/novels")).length, 1);
});

test("exclusions alone do not trigger an unfiltered list request", async () => {
  const { client } = loadClient(
    connectionHandler((url) => assert.fail(`Unexpected request: ${url}`), {
      ...CONNECTION,
      tags: ["-global"],
    }),
  );
  assert.equal((await client.loadCatalogue()).items.length, 0);
});

test("catalogue fetch stops after a short page even without a trustworthy count", async () => {
  const rows = Array.from({ length: 12 }, (_, index) => novelRow(index + 1, ["sf"]));
  const { client, requests } = loadClient(
    connectionHandler(() => {
      // records_filtered is absent: termination must rely on the short page.
      return { status: 200, body: { data: rows } };
    }),
  );
  const result = await client.loadCatalogue();
  assert.equal(result.items.length, 12);
  assert.equal(requests.filter(({ url }) => url.includes("/novels")).length, 1);
});

test("rows failing exact revalidation are dropped across all pages", async () => {
  const firstPage = Array.from({ length: 50 }, (_, index) => novelRow(index + 1, ["sf"]));
  firstPage[0] = novelRow(1, ["other"]); // server-side mismatch must be revalidated away
  const secondPage = [novelRow(51, ["sf"])];
  const { client } = loadClient(
    connectionHandler((url) => {
      const offset = Number(new URL(url).searchParams.get("offset") || 0);
      if (offset === 0) return novelsResponse(firstPage, 51);
      assert.equal(offset, 50, "offset advances by the number of rows returned by the server");
      return novelsResponse(secondPage, 51);
    }),
  );
  const result = await client.loadCatalogue();
  assert.equal(result.items.length, 50);
  assert.equal(result.items[0].narou_id, 2);
  assert.equal(result.items.at(-1).narou_id, 51);
});

test("malformed list responses reject the catalogue load", async () => {
  const { client } = loadClient(connectionHandler(() => ({ status: 200, body: { data: null } })));
  await assert.rejects(() => client.loadCatalogue(), /応答が不正/);
});

test("upstream errors propagate with their status", async () => {
  const { client } = loadClient(
    connectionHandler(() => ({ status: 503, body: { error: { message: "upstream overloaded" } } })),
  );
  await assert.rejects(
    () => client.loadCatalogue(),
    (error) => {
      assert.equal(error.status, 503);
      assert.match(error.message, /overloaded/);
      return true;
    },
  );
});

// --- オフラインフォールバック (localStorage スナップショット) ---

// localStorage 相当のスタブ。dump は JSON にパースした値を返す。
function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
    dump: (key) => JSON.parse(map.get(key) ?? "null"),
  };
}

// 常に失敗する localStorage。
function failingStorage() {
  const boom = () => { throw new Error("storage unavailable"); };
  return { getItem: boom, setItem: boom, removeItem: boom };
}

function networkErrorHandler() {
  return () => { throw new TypeError("Failed to fetch"); };
}

test("a successful catalogue load stores an offline snapshot", async () => {
  const storage = memoryStorage();
  const rows = [novelRow(1, ["sf"]), novelRow(2, ["sf"])];
  const { client } = loadClient(connectionHandler(() => novelsResponse(rows, rows.length)), storage);
  const result = await client.loadCatalogue();
  assert.equal(result.state, "ready");
  const snapshot = storage.dump("dantalian_narou_catalogue_v1");
  assert.deepEqual(snapshot.items.map(({ narou_id }) => narou_id), [1, 2]);
  assert.deepEqual(snapshot.tags, ["sf"]);
  assert.equal(snapshot.connection.source, CONNECTION.source);
  assert.equal(typeof snapshot.savedAt, "number");
});

test("the catalogue falls back to the snapshot on a network error", async () => {
  const storage = memoryStorage();
  const seeded = loadClient(connectionHandler(() => novelsResponse([novelRow(1, ["sf"])], 1)), storage);
  await seeded.client.loadCatalogue();
  const offline = loadClient(networkErrorHandler(), storage);
  const result = await offline.client.loadCatalogue();
  assert.equal(result.state, "offline");
  assert.deepEqual(Array.from(result.items, ({ narou_id }) => narou_id), [1]);
  assert.deepEqual(Array.from(result.tags), ["sf"]);
  assert.equal(result.connection.source, CONNECTION.source);
  assert.ok(result.savedAt > 0);
  assert.equal(offline.client.state, "offline");
  assert.equal(offline.client.items.length, 1);
});

test("auth and HTTP errors never serve the offline snapshot", async () => {
  const storage = memoryStorage();
  const seeded = loadClient(connectionHandler(() => novelsResponse([novelRow(1, ["sf"])], 1)), storage);
  await seeded.client.loadCatalogue();
  for (const status of [401, 403, 503]) {
    const { client } = loadClient(
      connectionHandler(() => ({ status, body: { error: { message: `boom ${status}` } } })),
      storage,
    );
    await assert.rejects(
      () => client.loadCatalogue(),
      (error) => {
        assert.equal(error.status, status, `status for ${status}`);
        if (status === 401 || status === 403) assert.equal(error.authRequired, true);
        return true;
      },
    );
  }
});

test("the novel snapshot keeps at most the 50 most recent entries", async () => {
  const storage = memoryStorage();
  const { client } = loadClient(
    connectionHandler((url) => {
      const id = Number(/\/novels\/(\d+)$/.exec(new URL(url).pathname)[1]);
      return { status: 200, body: novelRow(id, ["sf"]) };
    }),
    storage,
  );
  for (let id = 1; id <= 60; id += 1) {
    const result = await client.loadNovel(id);
    assert.equal(result.novel.id, id);
  }
  const map = storage.dump("dantalian_narou_novels_v1");
  assert.equal(Object.keys(map).length, 50);
  for (let id = 1; id <= 10; id += 1) assert.equal(map[String(id)], undefined, `novel ${id} must be evicted`);
  for (let id = 11; id <= 60; id += 1) assert.equal(map[String(id)].novel.id, id);
});

test("loadNovel returns the cached novel with offline: true only for network errors", async () => {
  const storage = memoryStorage();
  storage.setItem("dantalian_narou_connection_v1", JSON.stringify({ connection: CONNECTION, savedAt: Date.now() }));
  storage.setItem("dantalian_narou_novels_v1", JSON.stringify({
    7: { novel: novelRow(7, ["sf"]), savedAt: Date.now() },
  }));
  const offline = loadClient(networkErrorHandler(), storage);
  const result = await offline.client.loadNovel(7);
  assert.equal(result.offline, true);
  assert.equal(result.novel.id, 7);
  assert.equal(result.connection.source, CONNECTION.source);

  const denied = loadClient(connectionHandler(() => ({ status: 403, body: { error: { message: "denied" } } })), storage);
  await assert.rejects(
    () => denied.client.loadNovel(7),
    (error) => {
      assert.equal(error.status, 403);
      assert.equal(error.authRequired, true);
      return true;
    },
  );
});

test("fetchConnection falls back to the stored connection only on a network error", async () => {
  const storage = memoryStorage();
  const fresh = loadClient(connectionHandler(() => novelsResponse([], 0)), storage);
  assert.equal((await fresh.client.fetchConnection()).source, CONNECTION.source);
  const snapshot = storage.dump("dantalian_narou_connection_v1");
  assert.equal(snapshot.connection.api_base, CONNECTION.api_base);
  assert.ok(snapshot.savedAt > 0);

  const offline = loadClient(networkErrorHandler(), storage);
  assert.equal((await offline.client.fetchConnection()).source, CONNECTION.source);

  for (const status of [401, 500]) {
    const failing = loadClient(() => ({ status, body: { error: "unavailable" } }), storage);
    await assert.rejects(
      () => failing.client.fetchConnection(),
      (error) => error.status === status,
    );
  }
});

test("localStorage failures never break the online paths or the error paths", async () => {
  const broken = loadClient(
    connectionHandler((url) => {
      // loadCatalogue は一覧、loadNovel は書誌 1 件を受け取る。
      const single = /\/novels\/(\d+)$/.exec(new URL(url).pathname);
      if (single) return { status: 200, body: novelRow(Number(single[1]), ["sf"]) };
      return novelsResponse([novelRow(1, ["sf"])], 1);
    }),
    failingStorage(),
  );
  assert.equal((await broken.client.loadCatalogue()).state, "ready");
  assert.equal((await broken.client.loadNovel(1)).novel.id, 1);

  const offlineBroken = loadClient(networkErrorHandler(), failingStorage());
  await assert.rejects(() => offlineBroken.client.loadCatalogue(), TypeError);
  await assert.rejects(() => offlineBroken.client.loadNovel(1), TypeError);
});

test("malformed responses never serve the offline snapshot", async () => {
  const storage = memoryStorage();
  const seeded = loadClient(connectionHandler(() => novelsResponse([novelRow(1, ["sf"])], 1)), storage);
  await seeded.client.loadCatalogue();
  const malformed = loadClient(connectionHandler(() => ({ status: 200, body: { data: null } })), storage);
  await assert.rejects(() => malformed.client.loadCatalogue(), /応答が不正/);
  const failed = loadClient(connectionHandler((url) => (
    url.includes("/favorite-tags")
      ? { status: 200, body: { success: false, message: "favorite tags unavailable" } }
      : novelsResponse([novelRow(1, ["sf"])], 1)
  ), { ...CONNECTION, use_favorites: true }), storage);
  await assert.rejects(() => failed.client.loadCatalogue(), /favorite tags unavailable/);
});

test("a reachable narou.rs cross-origin failure is not misreported as offline", async () => {
  const storage = memoryStorage();
  const seeded = loadClient(connectionHandler(() => novelsResponse([novelRow(1, ["sf"])], 1)), storage);
  await seeded.client.loadCatalogue();
  const requests = [];
  const { client } = loadClient((url, init) => {
    requests.push({ url, init });
    if (url === "/api/narou/connection") return { status: 200, body: CONNECTION };
    if (init && init.mode === "no-cors") return { status: 200, body: {} };
    throw new TypeError("Load failed");
  }, storage);
  await assert.rejects(
    () => client.loadCatalogue(),
    (error) => {
      assert.equal(error.network, true);
      assert.equal(error.authRequired, true);
      assert.match(error.message, /ログイン状態または CORS 設定/);
      assert.equal(error.connection, CONNECTION);
      return true;
    },
  );
  assert.ok(requests.some(({ init }) => init && init.mode === "no-cors"), "reachability is checked with no-cors");
  assert.equal(client.state, "idle", "offline snapshot is not applied");
});

test("a cross-origin network failure still uses the offline snapshot while offline", async () => {
  const storage = memoryStorage();
  const seeded = loadClient(connectionHandler(() => novelsResponse([novelRow(1, ["sf"])], 1)), storage);
  await seeded.client.loadCatalogue();
  const offline = loadClient((url) => {
    if (url === "/api/narou/connection") return { status: 200, body: CONNECTION };
    throw new TypeError("Load failed");
  }, storage, { navigator: { onLine: false } });
  const result = await offline.client.loadCatalogue();
  assert.equal(result.state, "offline");
  assert.equal(result.items.length, 1);
});

test("a suspended narou.rs request times out instead of blocking catalogue refresh forever", async () => {
  const storage = memoryStorage();
  const seeded = loadClient(connectionHandler(() => novelsResponse([novelRow(1, ["sf"])], 1)), storage);
  await seeded.client.loadCatalogue();
  const timers = [];
  let aborted = false;
  const { client, requests } = loadClient((url, init) => {
    if (url === "/api/narou/connection") return { status: 200, body: CONNECTION };
    return new Promise((resolve, reject) => {
      const fail = () => {
        aborted = true;
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      };
      if (init?.signal?.aborted) fail();
      else init?.signal?.addEventListener("abort", fail);
    });
  }, storage, {
    navigator: { onLine: false },
    setTimeout: (fn, ms) => {
      const handle = { fn, ms, cleared: false };
      timers.push(handle);
      return handle;
    },
    clearTimeout: (handle) => {
      if (handle && typeof handle === "object") handle.cleared = true;
    },
  });
  const pending = client.loadCatalogueOnce();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const active = timers.find((timer) => !timer.cleared);
  assert.ok(active, "the cross-origin request has a timeout");
  active.fn();
  const result = await pending;
  assert.equal(aborted, true);
  assert.equal(result.state, "offline");
  const before = requests.length;
  const next = client.loadCatalogueOnce();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const nextTimer = timers.find((timer) => !timer.cleared);
  assert.ok(requests.length > before, "the next refresh starts a fresh request");
  assert.ok(nextTimer, "the fresh request has its own timeout");
  nextTimer.fn();
  assert.equal((await next).state, "offline");
});
