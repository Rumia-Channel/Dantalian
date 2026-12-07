import assert from "node:assert/strict";
import test from "node:test";
import { randomInt } from "node:crypto";

const baseUrl = process.env.WORKER_BASE_URL ?? "http://127.0.0.1:8793";
const token = process.env.WORKER_API_TOKEN ?? "dantalian-ci-test-token";
async function request(method, path, body) {
  const response = await fetch(baseUrl + path, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : undefined; } catch { data = text; }
  return { status: response.status, body: data };
}
async function create(path, body, cleanup) {
  const result = await request("POST", path, body);
  assert.equal(result.status, 201, JSON.stringify(result));
  const item = result.body.book ?? result.body.cd ?? result.body;
  cleanup.unshift(() => request("DELETE", `${path.replace(/\/manual$/, "")}/${item.id}`));
  return item;
}
async function clean(cleanup) { for (const remove of cleanup) await remove(); }

// The same HTTP contract also runs against the Native binary via WORKER_BASE_URL.

test("CD update persists description", async () => {
  const cleanup = [];
  try {
    const cd = await create("/api/cds", { title: "Description album", description: "first" }, cleanup);
    const updated = await request("PUT", `/api/cds/${cd.id}`, { title: "Description album", description: "second" });
    assert.ok(updated.status === 200 || updated.status === 204, JSON.stringify(updated));
    const detail = await request("GET", `/api/cds/${cd.id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.description, "second");
  } finally { await clean(cleanup); }
});

test("CD metadata PUT uses replace semantics so absent keys are cleared", async () => {
  const cleanup = [];
  try {
    const cd = await create("/api/cds", { title: "Replace album" }, cleanup);
    assert.equal((await request("PUT", `/api/cds/${cd.id}/metadata`, { year: 2024, genre: "keep-me-not" })).status, 204);
    const first = await request("GET", `/api/cds/${cd.id}/metadata`);
    assert.equal(first.body.year, 2024);
    assert.equal(first.body.genre, "keep-me-not");
    // genre を送らない更新では genre は消える (モーダルの空欄スキップで消去できること)。
    assert.equal((await request("PUT", `/api/cds/${cd.id}/metadata`, { year: 2025 })).status, 204);
    const second = await request("GET", `/api/cds/${cd.id}/metadata`);
    assert.equal(second.body.year, 2025);
    assert.ok(second.body.genre == null, `genre should be cleared, got ${JSON.stringify(second.body)}`);
  } finally { await clean(cleanup); }
});

test("album-tags aggregates all nine consensus fields", async () => {
  const cleanup = [];
  try {
    const suffix = String(randomInt(1_000_000_000));
    const cd = await create("/api/cds", {
      title: `Tags album ${suffix}`,
      tracks: [{ disc_number: 1, track_number: 1, title: "Tagged" }],
    }, cleanup);
    const trackId = cd.tracks?.[0]?.id ?? (await request("GET", `/api/cds/${cd.id}`)).body.tracks[0].id;
    const saved = await request("PUT", `/api/cds/${cd.id}/tracks/${trackId}/metadata`, {
      album: `T-album ${suffix}`, album_artist: "T-album-artist", artist: "T-artist",
      publisher: "T-publisher", label: "T-label", year: 1999,
      genre: "T-genre", composer: "T-composer", lyrics: "T-lyrics",
    });
    assert.equal(saved.status, 204, JSON.stringify(saved));
    const tags = await request("GET", `/api/cds/${cd.id}/album-tags`);
    assert.equal(tags.status, 200);
    for (const [key, expected] of [
      ["album", `T-album ${suffix}`], ["album_artist", "T-album-artist"], ["artist", "T-artist"],
      ["publisher", "T-publisher"], ["label", "T-label"], ["year", 1999],
      ["genre", "T-genre"], ["composer", "T-composer"], ["lyrics", "T-lyrics"],
    ]) {
      assert.equal(tags.body[key], expected, `${key}: ${JSON.stringify(tags.body)}`);
    }
  } finally { await clean(cleanup); }
});

test("track metadata GET populates album_artists from cd authors", async () => {
  const cleanup = [];
  try {
    const suffix = String(randomInt(1_000_000_000));
    const author = await create("/api/authors", { name: `Album Artist ${suffix}` }, cleanup);
    const cd = await create("/api/cds", {
      title: `Authored album ${suffix}`, author_ids: [author.id],
      tracks: [{ disc_number: 1, track_number: 1, title: "Authored track" }],
    }, cleanup);
    const detail = await request("GET", `/api/cds/${cd.id}`);
    const trackId = detail.body.tracks[0].id;
    const meta = await request("GET", `/api/cds/${cd.id}/tracks/${trackId}/metadata`);
    assert.equal(meta.status, 200);
    assert.ok(Array.isArray(meta.body.album_artists), JSON.stringify(meta.body));
    assert.ok(
      meta.body.album_artists.some((entry) => entry.id === author.id),
      `album_artists should contain ${author.id}: ${JSON.stringify(meta.body.album_artists)}`,
    );
  } finally { await clean(cleanup); }
});

test("track metadata search matches artist and album with limit", async () => {
  const cleanup = [];
  try {
    const suffix = String(randomInt(1_000_000_000));
    const cd = await create("/api/cds", {
      title: `Searchable album ${suffix}`, artist: `Searchable artist ${suffix}`,
      tracks: [{ disc_number: 1, track_number: 1, title: "Searchable track" }],
    }, cleanup);
    const byArtist = await request("GET", `/api/track-metadata/search?artist=${encodeURIComponent(`Searchable artist ${suffix}`)}`);
    assert.equal(byArtist.status, 200);
    assert.ok(Array.isArray(byArtist.body), JSON.stringify(byArtist.body).slice(0, 200));
    assert.ok(
      byArtist.body.some((row) => row.cd_id === cd.id && typeof row.track_id === "number"),
      `expected cd ${cd.id} in ${JSON.stringify(byArtist.body).slice(0, 300)}`,
    );
    const byAlbum = await request("GET", `/api/track-metadata/search?album=${encodeURIComponent(`Searchable album ${suffix}`)}`);
    assert.equal(byAlbum.status, 200);
    assert.ok(byAlbum.body.some((row) => row.cd_id === cd.id));
    const noHit = await request("GET", `/api/track-metadata/search?artist=zzz-no-such-artist-${suffix}`);
    assert.equal(noHit.status, 200);
    assert.ok(!noHit.body.some((row) => row.cd_id === cd.id));
  } finally { await clean(cleanup); }
});
