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
// returns { status, body } or throws. Records every requested URL.
function loadClient(handler) {
  const requests = [];
  const sandbox = {
    console,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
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
