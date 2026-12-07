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

// vm 境界を跨ぐ配列はプロトタイプが違うため JSON 文字列で比較する。
const asJson = (pairs) => pairs.map((pair) => JSON.stringify(pair));

const CONNECTION = {
  configured: true,
  source: "https://narou.example.com",
  api_base: "https://narou.example.com/api/read/v1",
  tags: ["sf"],
  use_favorites: false,
};

function connectionHandler(novelsHandler) {
  return (url) => {
    if (url === "/api/narou/connection") return { status: 200, body: CONNECTION };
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

test("memberParams defaults to limit=all and emits paged parameters on demand", () => {
  const { client } = loadClient(() => ({ status: 200, body: {} }));
  const member = { groups: [["sf", "fantasy"], ["romance"]], notTags: ["r15"] };
  const plain = client.memberParams(member, ["global"]);
  assert.equal(JSON.stringify(plain[0]), JSON.stringify(["limit", "all"]));
  assert.equal(
    JSON.stringify(asJson(plain.filter(([key]) => key === "tag"))),
    JSON.stringify([
      ["tag", "sf|fantasy"],
      ["tag", "romance"],
    ].map((pair) => JSON.stringify(pair))),
  );
  assert.equal(
    JSON.stringify(asJson(plain.filter(([key]) => key === "not_tag"))),
    JSON.stringify([JSON.stringify(["not_tag", "r15|global"])]),
  );

  const paged = client.memberParams(member, [], { limit: 1000, offset: 2000 });
  assert.equal(JSON.stringify(paged[0]), JSON.stringify(["limit", "1000"]));
  assert.equal(JSON.stringify(paged[1]), JSON.stringify(["offset", "2000"]));
  assert.equal(paged.filter(([key]) => key === "limit").length, 1, "exactly one limit parameter");
});

test("catalogue fetch paginates large members instead of using limit=all", async () => {
  const firstPage = Array.from({ length: 1000 }, (_, index) => novelRow(index + 1, ["sf"]));
  const secondPage = Array.from({ length: 300 }, (_, index) => novelRow(index + 1001, ["sf"]));
  const { client, requests } = loadClient(
    connectionHandler((url) => {
      const parsed = new URL(url);
      const offset = Number(parsed.searchParams.get("offset") || 0);
      assert.equal(parsed.searchParams.get("limit"), "1000", "bounded limit on every page");
      return novelsResponse(offset === 0 ? firstPage : secondPage, 1300);
    }),
  );

  const result = await client.loadCatalogue();
  assert.equal(result.state, "ready");
  assert.equal(result.items.length, 1300);

  const novelRequests = requests.filter(({ url }) => url.includes("/novels"));
  assert.equal(novelRequests.length, 2, "two pages for 1300 rows");
  const offsets = novelRequests.map(({ url }) => new URL(url).searchParams.get("offset"));
  assert.deepEqual(offsets, ["0", "1000"]);
  for (const { url } of novelRequests) {
    assert.equal(new URL(url).searchParams.get("limit"), "1000");
    assert.ok(!url.includes("limit=all"), "never requests the unbounded response");
  }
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
  const firstPage = Array.from({ length: 1000 }, (_, index) => novelRow(index + 1, ["sf"]));
  firstPage[0] = novelRow(9999, ["other"]); // server-side mismatch must be revalidated away
  const secondPage = [novelRow(1001, ["sf"])];
  const { client } = loadClient(
    connectionHandler((url) => {
      const offset = Number(new URL(url).searchParams.get("offset") || 0);
      return novelsResponse(offset === 0 ? firstPage : secondPage, 1001);
    }),
  );
  const result = await client.loadCatalogue();
  assert.equal(result.items.length, 1000);
  assert.ok(!result.items.some((item) => item.narou_id === 9999), "mismatched row excluded");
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
