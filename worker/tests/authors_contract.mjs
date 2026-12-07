import test from "node:test";
import assert from "node:assert/strict";

const baseUrl = process.env.WORKER_BASE_URL ?? "http://127.0.0.1:8793";
const apiToken = process.env.WORKER_API_TOKEN ?? "dantalian-ci-test-token";
const authHeaders = {
  authorization: `Bearer ${apiToken}`,
  "content-type": "application/json",
};

async function request(method, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: authHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text.length === 0 ? undefined : JSON.parse(text),
  };
}

// 著者統合 API のワイヤー契約。SPA の著者画面は
// `{ survivor_id, duplicate_ids }` を POST する。キー名がずれると serde が
// 400 を返すだけで統合は一切実行されないため、契約を直接固定する。
test("Authors merge accepts survivor_id/duplicate_ids and relinks works to the survivor", async () => {
  const marker = Date.now().toString();
  const survivorName = `merge-survivor-${marker}`;
  const duplicateName = `merge-duplicate-${marker}`;
  let survivorId;
  let duplicateId;
  let bookId;
  try {
    const survivor = await request("POST", "/api/authors", { name: survivorName });
    assert.equal(survivor.status, 201);
    survivorId = survivor.body.id;
    const duplicate = await request("POST", "/api/authors", { name: duplicateName });
    assert.equal(duplicate.status, 201);
    duplicateId = duplicate.body.id;

    const book = await request("POST", "/api/books/manual", {
      isbn: `merge-book-${marker}`,
      title: `Merge book ${marker}`,
    });
    assert.equal(book.status, 201);
    bookId = book.body.book.id;
    const linked = await request("POST", `/api/books/${bookId}/authors/${duplicateId}`);
    assert.ok(linked.status === 200 || linked.status === 204, `link author: ${linked.status}`);

    const merged = await request("POST", "/api/authors/merge", {
      survivor_id: survivorId,
      duplicate_ids: [duplicateId],
    });
    assert.equal(merged.status, 200, `merge must accept the SPA payload: ${JSON.stringify(merged.body)}`);
    assert.equal(merged.body.merged, 1);

    const detail = await request("GET", `/api/books/${bookId}`);
    assert.equal(detail.status, 200);
    assert.ok(
      detail.body.authors.some((entry) => entry.id === survivorId && entry.name === survivorName),
      "book is relinked to the survivor",
    );
    assert.ok(
      !detail.body.authors.some((entry) => entry.id === duplicateId),
      "duplicate author no longer linked",
    );

    const gone = await request("GET", `/api/authors/${duplicateId}`);
    assert.equal(gone.status, 404, "duplicate author is deleted");
  } finally {
    if (bookId) await request("DELETE", `/api/books/${bookId}`);
    if (survivorId) await request("DELETE", `/api/authors/${survivorId}`);
    if (duplicateId) await request("DELETE", `/api/authors/${duplicateId}`);
  }
});
test("Authors merge rejects a payload whose only duplicate is the survivor", async () => {
  const marker = Date.now().toString();
  let survivorId;
  try {
    const survivor = await request("POST", "/api/authors", { name: `merge-self-${marker}` });
    assert.equal(survivor.status, 201);
    survivorId = survivor.body.id;
    const merged = await request("POST", "/api/authors/merge", {
      survivor_id: survivorId,
      duplicate_ids: [survivorId],
    });
    assert.equal(merged.status, 400, "self-only merge is a validation error");
  } finally {
    if (survivorId) await request("DELETE", `/api/authors/${survivorId}`);
  }
});
