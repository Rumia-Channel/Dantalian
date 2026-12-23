// Browser EPUB conversion Worker unit tests (input fetching, dedupe, prefetch).
//
//   node --test worker/tests/narou_epub_conversion_worker_unit.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { handleConvert, INPUT_PREFETCH_CONCURRENCY } = require('../../static/js/narou-epub-conversion-worker.js');

const BUILD_ID = 'a'.repeat(64);
const WASM_BYTES = new Uint8Array([1, 2, 3, 4]);
const LOADER_BYTES = new TextEncoder().encode('fake-loader-bytes-for-worker-tests');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const LOADER_SHA = sha256(LOADER_BYTES);
const LOADER_URL = 'data:text/javascript;base64,' + Buffer.from([
  'export default async function init() {}',
  `export function codec_info() { return ${JSON.stringify(JSON.stringify({ build_id: BUILD_ID, abi_version: 2, schema_version: 3 }))}; }`,
  'export async function convert_epub(planJson, readInput, stagedRead, stagedWrite, stagedDelete, writeOutput, progress) {',
  '  const hooks = globalThis.__narouEpubConversionWorkerTest;',
  '  if (!hooks) throw new Error(\"missing test hooks\");',
  '  return await hooks.run({ plan: JSON.parse(planJson), readInput, stagedRead, stagedWrite, stagedDelete, writeOutput, progress });',
  '}',
].join('\n')).toString('base64');

function makeInput(key, role, url, bytes) {
  return { key, role, url, size: bytes.length, stored_size: bytes.length, encoding: 'none', crc32: 0, sha256: sha256(bytes), expires_at: '2099-01-01T00:00:00Z' };
}
function makePlan(inputs) {
  return {
    schema_version: 3,
    engine: {
      build_id: BUILD_ID, abi_version: 2, schema_version: 3,
      manifest_url: 'https://narou.example.test/assets/epub-wasm/manifest.json',
      loader_url: 'https://narou.example.test/assets/epub-wasm/epub_wasm.js',
      loader_sha256: LOADER_SHA,
      wasm_url: 'https://narou.example.test/assets/epub-wasm/epub_wasm_bg.wasm',
      wasm_sha256: 'b'.repeat(64),
    },
    novel: { id: 1, revision: '2026-01-01T00:00:00Z', title: 'Test', author: 'Author', filename: 'test.epub' },
    options: {},
    inputs,
    max_images: 512,
  };
}
function response(status, bytes) {
  const copy = new Uint8Array(bytes);
  return { ok: status >= 200 && status < 300, status, arrayBuffer: async () => copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength) };
}
function installFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => handler(String(url), init);
  return () => { globalThis.fetch = original; };
}
async function until(predicate) {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(predicate(), 'condition did not become true');
}
async function convertWith(run, inputs, handler) {
  const messages = [];
  const restoreFetch = installFetch(async (url, init) => {
    if (url === LOADER_URL) return response(200, LOADER_BYTES);
    return handler(url, init);
  });
  globalThis.__narouEpubConversionWorkerTest = { run };
  try {
    await handleConvert({ type: 'convert', plan: makePlan(inputs), wasmBytes: WASM_BYTES, loaderUrl: LOADER_URL }, (message) => messages.push(message));
  } finally {
    delete globalThis.__narouEpubConversionWorkerTest;
    restoreFetch();
  }
  return messages;
}

test('duplicate illustrations with the same content hash are fetched once and readable through each key', async () => {
  const sectionBytes = new TextEncoder().encode('section-body');
  const sharedImage = new Uint8Array([10, 20, 30, 40, 50]);
  const uniqueImage = new Uint8Array([60, 70, 80]);
  const inputs = [
    makeInput('book/section.yaml', 'section', '/inputs/section', sectionBytes),
    makeInput('book/a/insert.jpg', 'illustration', '/inputs/shared-a', sharedImage),
    makeInput('book/b/insert.jpg', 'illustration', '/inputs/shared-b', sharedImage),
    makeInput('book/a/other.jpg', 'illustration', '/inputs/unique', uniqueImage),
  ];
  const bytesByUrl = new Map([
    ['/inputs/section', sectionBytes], ['/inputs/shared-a', sharedImage], ['/inputs/shared-b', sharedImage], ['/inputs/unique', uniqueImage],
  ]);
  const counts = new Map();
  const seen = {};
  const messages = await convertWith(async (hooks) => {
    seen.section = Array.from(await hooks.readInput('book/section.yaml', 0, sectionBytes.length));
    seen.first = Array.from(await hooks.readInput('book/a/insert.jpg', 0, sharedImage.length));
    seen.second = Array.from(await hooks.readInput('book/b/insert.jpg', 0, sharedImage.length));
    seen.unique = Array.from(await hooks.readInput('book/a/other.jpg', 0, uniqueImage.length));
    await hooks.writeOutput(new Uint8Array([1, 2, 3, 4]));
    return JSON.stringify({ bytes_written: 4 });
  }, inputs, async (url) => {
    counts.set(url, (counts.get(url) || 0) + 1);
    return response(200, bytesByUrl.get(url));
  });
  const done = messages.find((message) => message.type === 'done');
  assert.ok(done, JSON.stringify(messages));
  assert.equal(done.blob.size, 4);
  assert.deepEqual(seen.section, Array.from(sectionBytes));
  assert.deepEqual(seen.first, [10, 20, 30, 40, 50]);
  assert.deepEqual(seen.second, [10, 20, 30, 40, 50]);
  assert.deepEqual(seen.unique, [60, 70, 80]);
  assert.equal(counts.get('/inputs/section'), 1);
  assert.equal(counts.get('/inputs/shared-a'), 1);
  assert.equal(counts.get('/inputs/shared-b') || 0, 0, 'identical illustration under another key must reuse the first fetch');
  assert.equal(counts.get('/inputs/unique'), 1);
});

test('distinct illustrations prefetch while conversion runs with bounded concurrency', async () => {
  const sectionBytes = new TextEncoder().encode('s');
  const imageCount = INPUT_PREFETCH_CONCURRENCY + 2;
  const images = Array.from({ length: imageCount }, (_, index) => new Uint8Array([index + 1, index + 2]));
  const inputs = [makeInput('book/section.yaml', 'section', '/inputs/section', sectionBytes)];
  for (let index = 0; index < imageCount; index += 1) {
    inputs.push(makeInput(`book/insert-${index}.jpg`, 'illustration', `/inputs/img-${index}`, images[index]));
  }
  const started = [];
  const gates = new Map();
  const released = new Set();
  const release = (url) => {
    if (released.has(url)) return;
    released.add(url);
    gates.get(url)();
  };
  const inputStarts = () => started.filter((url) => url.startsWith('/inputs/')).length;
  const messages = await convertWith(async (hooks) => {
    assert.equal(inputStarts(), 1 + INPUT_PREFETCH_CONCURRENCY, 'section plus the bounded illustration window start before wasm asks for them');
    release('/inputs/img-0');
    await until(() => started.includes(`/inputs/img-${INPUT_PREFETCH_CONCURRENCY}`));
    assert.equal(inputStarts(), 2 + INPUT_PREFETCH_CONCURRENCY, 'a finished slot starts exactly the next queued illustration');
    release('/inputs/img-1');
    await until(() => started.includes(`/inputs/img-${INPUT_PREFETCH_CONCURRENCY + 1}`));
    assert.equal(inputStarts(), 3 + INPUT_PREFETCH_CONCURRENCY);
    for (let index = 0; index < imageCount; index += 1) release(`/inputs/img-${index}`);
    await until(() => inputStarts() === 1 + imageCount);
    for (let index = 0; index < imageCount; index += 1) {
      const bytes = await hooks.readInput(`book/insert-${index}.jpg`, 0, images[index].length);
      assert.deepEqual(Array.from(bytes), Array.from(images[index]));
    }
    await hooks.writeOutput(new Uint8Array([7]));
    return JSON.stringify({ bytes_written: 1 });
  }, inputs, async (url) => {
    started.push(url);
    if (url === '/inputs/section') return response(200, sectionBytes);
    const bytes = images[Number(url.slice('/inputs/img-'.length))];
    return await new Promise((resolve) => { gates.set(url, () => resolve(response(200, bytes))); });
  });
  const done = messages.find((message) => message.type === 'done');
  assert.ok(done, JSON.stringify(messages));
  assert.equal(inputStarts(), 1 + imageCount);
  assert.equal(new Set(started).size, started.length);
});

test('a rejected prefetch for an unused illustration does not fail conversion', async () => {
  const sectionBytes = new TextEncoder().encode('ok');
  const inputs = [
    makeInput('book/section.yaml', 'section', '/inputs/section', sectionBytes),
    makeInput('book/unused.jpg', 'illustration', '/inputs/unused', new Uint8Array([1, 2, 3])),
  ];
  const messages = await convertWith(async (hooks) => {
    assert.deepEqual(Array.from(await hooks.readInput('book/section.yaml', 0, sectionBytes.length)), Array.from(sectionBytes));
    await new Promise((resolve) => setImmediate(resolve));
    await hooks.writeOutput(new Uint8Array([5, 6]));
    return JSON.stringify({ bytes_written: 2 });
  }, inputs, async (url) => {
    if (url === '/inputs/section') return response(200, sectionBytes);
    throw new Error('network down');
  });
  const done = messages.find((message) => message.type === 'done');
  assert.ok(done, JSON.stringify(messages));
  assert.equal(done.blob.size, 2);
});

test('an expired prefetched illustration still reports the retryable input 403 fallback', async () => {
  const sectionBytes = new TextEncoder().encode('body');
  const inputs = [
    makeInput('book/section.yaml', 'section', '/inputs/section', sectionBytes),
    makeInput('book/expired.jpg', 'illustration', '/inputs/expired', new Uint8Array([1, 2, 3])),
  ];
  const messages = await convertWith(async (hooks) => {
    await hooks.readInput('book/section.yaml', 0, sectionBytes.length);
    await hooks.readInput('book/expired.jpg', 0, 3);
    return JSON.stringify({ bytes_written: 0 });
  }, inputs, async (url) => {
    if (url === '/inputs/section') return response(200, sectionBytes);
    return response(403, new Uint8Array([0]));
  });
  assert.deepEqual(messages, [{ type: 'fallback', reason: 'input-http-403', retryable: true }]);
});
