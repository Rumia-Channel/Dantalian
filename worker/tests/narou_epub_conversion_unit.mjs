import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import vm from 'node:vm';

const conversionSource = await readFile(new URL('../../static/js/narou-epub-conversion.js', import.meta.url), 'utf8');
const readerSource = await readFile(new URL('../../static/js/epub-cache-reader.js', import.meta.url), 'utf8');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const BUILD_ID = 'a'.repeat(64);
const WASM_BYTES = new Uint8Array([1, 2, 3, 4, 5]);
const LOADER_BYTES = new TextEncoder().encode('local-loader-bytes');
const CONNECTION = { api_base: 'https://narou.example.com/api/read/v1', browser_epub: true };

function makePlan(overrides = {}) {
  const engine = Object.assign({
    build_id: BUILD_ID, abi_version: 1, schema_version: 2,
    manifest_url: 'https://narou.example.com/assets/epub-wasm/manifest.json',
    loader_url: 'https://narou.example.com/assets/epub-wasm/epub_wasm.js',
    loader_sha256: sha256(LOADER_BYTES),
    wasm_url: 'https://narou.example.com/engine.wasm', wasm_sha256: sha256(WASM_BYTES),
  }, overrides.engine || {});
  const novel = Object.assign({ id: 1, revision: '2026-01-01T00:00:00Z', title: 'T', author: 'A', filename: 't.epub' }, overrides.novel || {});
  return Object.assign({ schema_version: 2, engine, novel, options: {}, inputs: [], max_images: 512 }, overrides.plan || {});
}
function envelope(plan, extra = {}) { return Object.assign({ schema_version: 2, supported: true, plan }, extra); }

function makeCaches(seed = {}) {
  const store = new Map(Object.entries(seed));
  const cache = {
    match: async (key) => { if (!store.has(key)) return undefined; const b = store.get(key); return { arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) }; },
    put: async (key, response) => { store.set(key, new Uint8Array(await response.arrayBuffer())); },
    delete: async (key) => store.delete(key),
  };
  return { cacheStorage: { open: async () => cache }, store, keyFor: (id) => 'http://dantalian.local/__narou_epub_engine__/' + id };
}

function makeWorkerClass(mode) {
  const instances = [];
  class FakeWorker {
    constructor(url, opts) { this.url = url; this.opts = opts; this.messages = []; this.terminateCalled = false; instances.push(this); }
    postMessage(message) {
      this.messages.push(message);
      const current = typeof mode === 'function' ? mode(this, instances.length) : mode;
      if (current === 'hang') return;
      queueMicrotask(() => {
        if (current === 'error') { if (this.onerror) this.onerror(new Error('worker failed')); return; }
        if (!this.onmessage) return;
        if (current === 'done') this.onmessage({ data: { type: 'done', blob: new Blob(['browser-epub']) } });
        else if (current === 'retryable') this.onmessage({ data: { type: 'fallback', reason: 'input-http-403', retryable: true } });
        else this.onmessage({ data: { type: 'fallback', reason: typeof current === 'string' ? current : 'worker-fallback' } });
      });
    }
    terminate() { this.terminateCalled = true; }
  }
  return { FakeWorker, instances };
}

// handler(url, init) returns a descriptor; planSequence is consumed per plan fetch.
function loadConversion(opts = {}) {
  const requests = [];
  const planSequence = opts.planSequence ? [...opts.planSequence] : null;
  const handler = opts.handler || (async (url) => {
    if (url.includes('/browser-epub/plan')) {
      const step = planSequence && planSequence.length ? planSequence.shift() : { status: 200, body: envelope(makePlan()) };
      if (step.throwError) throw new Error('network down');
      return step;
    }
    if (url.includes('engine.wasm')) return { status: 200, bytes: opts.wasmBytes || WASM_BYTES };
    if (url.includes('/js/vendor/narou-epub-wasm.js')) return { status: 200, bytes: opts.loaderBytes || LOADER_BYTES };
    return { status: 404, body: {} };
  });
  const sandbox = {
    console, URL, URLSearchParams, setTimeout, clearTimeout, queueMicrotask,
    crypto: globalThis.crypto, Blob, Response, Uint8Array, ArrayBuffer,
    location: { href: 'http://dantalian.local/reader/', origin: 'http://dantalian.local' },
    fetch: async (url, init) => {
      requests.push({ url: String(url), init });
      const result = await handler(String(url), init);
      const status = result.status === undefined ? 200 : result.status;
      return {
        ok: status >= 200 && status < 300, status, body: null,
        json: async () => { if (result.jsonThrow) throw new Error('not json'); return result.body; },
        arrayBuffer: async () => { const b = result.bytes || new Uint8Array([]); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); },
      };
    },
  };
  if (opts.WorkerClass) sandbox.Worker = opts.WorkerClass;
  if (opts.caches) sandbox.caches = opts.caches.cacheStorage;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(conversionSource, sandbox, { filename: 'narou-epub-conversion.js' });
  return { conversion: sandbox.narouEpubConversion, requests };
}

function baseOptions(extra = {}) {
  return Object.assign({ novelId: 1, connection: CONNECTION, browserEpub: true, hostVersion: 'v-test' }, extra);
}

test('conversion script is a classic script exposing convert()', () => {
  assert.doesNotMatch(conversionSource, /^\s*(import|export)\b/m);
  assert.match(conversionSource, /window\.narouEpubConversion/);
});

test('disabled conversion performs no requests and starts no worker', async () => {
  const { FakeWorker, instances } = makeWorkerClass('done');
  const { conversion, requests } = loadConversion({ WorkerClass: FakeWorker });
  const result = await conversion.convert({ novelId: 1, connection: { api_base: CONNECTION.api_base }, browserEpub: false });
  assert.equal(result.fallback, true); assert.equal(result.reason, 'disabled');
  assert.equal(requests.length, 0); assert.equal(instances.length, 0);
});

test('supported plan runs the worker with verified loader and wasm', async () => {
  const { FakeWorker, instances } = makeWorkerClass('done');
  const caches = makeCaches();
  const { conversion, requests } = loadConversion({ WorkerClass: FakeWorker, caches });
  const result = await conversion.convert(baseOptions());
  assert.equal(result.usedBrowser, true); assert.equal(await result.blob.text(), 'browser-epub');
  const planRequest = requests.find((r) => r.url.includes('/browser-epub/plan'));
  assert.equal(planRequest.url, 'https://narou.example.com/api/read/v1/novels/1/browser-epub/plan');
  assert.equal(planRequest.init.credentials, 'include'); assert.equal(planRequest.init.cache, 'no-store'); assert.equal(planRequest.init.referrerPolicy, 'no-referrer');
  assert.equal('headers' in planRequest.init, false);
  const wasmRequest = requests.find((r) => r.url.includes('engine.wasm'));
  assert.equal(wasmRequest.init.credentials, 'omit'); assert.equal(wasmRequest.init.cache, 'no-store');
  assert.equal(instances.length, 1);
  assert.equal(instances[0].url, '/js/narou-epub-conversion-worker.js?v=v-test');
  assert.equal(instances[0].opts.type, 'module');
  const message = instances[0].messages[0];
  assert.equal(message.type, 'convert'); assert.equal(message.plan.novel.id, 1);
  assert.deepEqual(new Uint8Array(message.wasmBytes), WASM_BYTES);
  assert.equal(message.loaderUrl, '/js/vendor/narou-epub-wasm.js?v=v-test');
  assert.equal(caches.store.has(caches.keyFor(BUILD_ID)), true, 'wasm cached by build_id');
});

for (const status of [401, 403]) {
  test('plan HTTP ' + status + ' throws authRequired and never falls back', async () => {
    const { FakeWorker, instances } = makeWorkerClass('done');
    const { conversion } = loadConversion({ WorkerClass: FakeWorker, planSequence: [{ status, body: {} }] });
    await assert.rejects(conversion.convert(baseOptions()), (error) => {
      assert.equal(error.authRequired, true); assert.equal(error.status, status); return true;
    });
    assert.equal(instances.length, 0);
  });
}

test('unsupported, HTTP, non-JSON and network plan failures fall back without a worker', async () => {
  const cases = [
    [{ status: 200, body: { schema_version: 2, supported: false, fallback_reason: 'browser_epub_disabled' } }],
    [{ status: 500, body: {} }],
    [{ status: 200, jsonThrow: true }],
    [{ throwError: true }],
    [{ status: 200, body: envelope(makePlan(), { schema_version: 1 }) }],
    [{ status: 200, body: envelope(makePlan({ novel: { id: 2 } })) }],
    [{ status: 200, body: envelope(makePlan({ plan: { schema_version: 1 } })) }],
    [{ status: 200, body: { schema_version: 2, supported: true } }],
  ];
  for (const planSequence of cases) {
    const { FakeWorker, instances } = makeWorkerClass('done');
    const { conversion, requests } = loadConversion({ WorkerClass: FakeWorker, planSequence });
    const result = await conversion.convert(baseOptions());
    assert.equal(result.fallback, true, JSON.stringify(planSequence));
    assert.equal(instances.length, 0);
    assert.equal(requests.filter((r) => r.url.includes('engine.wasm')).length, 0);
  }
});

test('engine identity mismatch falls back before loader or wasm fetch', async () => {
  for (const engine of [{ abi_version: 2 }, { schema_version: 1 }, { build_id: 'xyz' }, { wasm_sha256: 'beef' }, { loader_sha256: '' }]) {
    const { FakeWorker, instances } = makeWorkerClass('done');
    const { conversion, requests } = loadConversion({ WorkerClass: FakeWorker, planSequence: [{ status: 200, body: envelope(makePlan({ engine })) }] });
    const result = await conversion.convert(baseOptions());
    assert.equal(result.fallback, true); assert.equal(result.reason, 'engine-mismatch');
    assert.equal(instances.length, 0);
    assert.equal(requests.length, 1, 'only the plan request');
  }
});

test('loader hash mismatch and wasm hash mismatch fall back without a worker', async () => {
  {
    const badLoader = new TextEncoder().encode('other-loader');
    const { FakeWorker, instances } = makeWorkerClass('done');
    const { conversion, requests } = loadConversion({ WorkerClass: FakeWorker, loaderBytes: badLoader });
    const result = await conversion.convert(baseOptions());
    assert.equal(result.reason, 'loader-hash-mismatch'); assert.equal(instances.length, 0);
    assert.equal(requests.filter((r) => r.url.includes('engine.wasm')).length, 0);
  }
  {
    const { FakeWorker, instances } = makeWorkerClass('done');
    const { conversion } = loadConversion({ WorkerClass: FakeWorker, wasmBytes: new Uint8Array([9, 9, 9]) });
    const result = await conversion.convert(baseOptions());
    assert.equal(result.reason, 'wasm-hash-mismatch'); assert.equal(instances.length, 0);
  }
});

test('wasm cache hit avoids refetch and corrupt cache is deleted and refetched', async () => {
  {
    const caches = makeCaches({ [makeCaches().keyFor(BUILD_ID)]: WASM_BYTES });
    const { FakeWorker } = makeWorkerClass('done');
    const { conversion, requests } = loadConversion({ WorkerClass: FakeWorker, caches });
    const result = await conversion.convert(baseOptions());
    assert.equal(result.usedBrowser, true);
    assert.equal(requests.filter((r) => r.url.includes('engine.wasm')).length, 0);
  }
  {
    const caches = makeCaches();
    caches.store.set(caches.keyFor(BUILD_ID), new Uint8Array([7, 7]));
    const { FakeWorker } = makeWorkerClass('done');
    const { conversion, requests } = loadConversion({ WorkerClass: FakeWorker, caches });
    const result = await conversion.convert(baseOptions());
    assert.equal(result.usedBrowser, true);
    assert.equal(requests.filter((r) => r.url.includes('engine.wasm')).length, 1);
    assert.deepEqual(caches.store.get(caches.keyFor(BUILD_ID)), WASM_BYTES);
  }
});

test('retryable input failure refetches plan once and retries only on same revision', async () => {
  {
    const { FakeWorker, instances } = makeWorkerClass((w, n) => n === 1 ? 'retryable' : 'done');
    const { conversion, requests } = loadConversion({ WorkerClass: FakeWorker });
    const result = await conversion.convert(baseOptions());
    assert.equal(result.usedBrowser, true); assert.equal(instances.length, 2);
    assert.equal(requests.filter((r) => r.url.includes('/browser-epub/plan')).length, 2);
  }
  {
    const { FakeWorker, instances } = makeWorkerClass('retryable');
    const second = envelope(makePlan({ novel: { revision: '2026-02-01T00:00:00Z' } }));
    const { conversion, requests } = loadConversion({ WorkerClass: FakeWorker, planSequence: [{ status: 200, body: envelope(makePlan()) }, { status: 200, body: second }] });
    const result = await conversion.convert(baseOptions());
    assert.equal(result.fallback, true); assert.equal(result.reason, 'revision-changed');
    assert.equal(instances.length, 1);
    assert.equal(requests.filter((r) => r.url.includes('/browser-epub/plan')).length, 2);
  }
  {
    const { FakeWorker, instances } = makeWorkerClass('retryable');
    const { conversion, requests } = loadConversion({ WorkerClass: FakeWorker });
    const result = await conversion.convert(baseOptions());
    assert.equal(result.fallback, true); assert.equal(instances.length, 2, 'no third attempt');
    assert.equal(requests.filter((r) => r.url.includes('/browser-epub/plan')).length, 2);
  }
});

test('worker errors fall back and aborts terminate the worker without fallback', async () => {
  {
    const { FakeWorker, instances } = makeWorkerClass('error');
    const { conversion } = loadConversion({ WorkerClass: FakeWorker });
    const result = await conversion.convert(baseOptions());
    assert.equal(result.fallback, true); assert.equal(instances.length, 1);
  }
  {
    const { FakeWorker, instances } = makeWorkerClass('hang');
    const { conversion } = loadConversion({ WorkerClass: FakeWorker });
    const controller = new AbortController();
    const pending = conversion.convert(baseOptions({ signal: controller.signal }));
    for (let i = 0; i < 50 && instances.length === 0; i += 1) await new Promise((r) => setTimeout(r, 0));
    assert.equal(instances.length, 1);
    controller.abort();
    await assert.rejects(pending, (error) => error.name === 'AbortError');
    assert.equal(instances[0].terminateCalled, true);
  }
  {
    const { FakeWorker, instances } = makeWorkerClass('done');
    const { conversion, requests } = loadConversion({ WorkerClass: FakeWorker });
    const controller = new AbortController(); controller.abort();
    await assert.rejects(conversion.convert(baseOptions({ signal: controller.signal })), (error) => error.name === 'AbortError');
    assert.equal(requests.length, 0); assert.equal(instances.length, 0);
  }
});

test('expected revision mismatch in the plan falls back', async () => {
  const { FakeWorker, instances } = makeWorkerClass('done');
  const { conversion } = loadConversion({ WorkerClass: FakeWorker });
  const result = await conversion.convert(baseOptions({ expectedRevision: '2026-03-01T00:00:00Z' }));
  assert.equal(result.fallback, true); assert.equal(result.reason, 'revision-mismatch'); assert.equal(instances.length, 0);
});
// ---- epub-cache-reader integration (vm harness) ----

function loadReader(opts = {}) {
  const connection = opts.connection || { configured: true, source: 'https://narou.example.com', api_base: 'https://narou.example.com/api/read/v1' };
  const appended = [];
  const fetchRequests = [];
  const putCalls = [];
  const sandbox = { console, URL, URLSearchParams, setTimeout, clearTimeout, queueMicrotask, Blob };
  sandbox.navigator = { locks: null, onLine: true };
  sandbox.history = { replaceState() {} };
  sandbox.fetch = async (url, init) => {
    fetchRequests.push({ url: String(url), init });
    return { status: 200, statusText: 'OK', body: null, blob: async () => new Blob(['ordinary-epub']) };
  };
  sandbox.narouClient = {
    loadNovel: async () => ({ novel: { id: 1, last_update: '2026-01-01T00:00:00Z' }, connection }),
    bookKey: (id) => 'narou:' + id + '@src', contentHash: () => 'hash1', openUrl: () => '',
  };
  sandbox.epubCache = {
    settings: async () => ({ limitBytes: 10000000, generation: 3 }),
    read: async () => null,
    put: async (record) => { putCalls.push(record); return { stored: true }; },
    remove: async () => {},
  };
  function createElement(tag) { return { tagName: tag, dataset: {}, style: {}, setAttribute() {}, append() {} }; }
  sandbox.document = {
    currentScript: { src: 'http://dantalian.local/js/epub-cache-reader.js?v=host-v1', dataset: { bibiSource: 'resources/scripts/bibi.js?v=bibi1' } },
    readyState: 'complete', createElement, addEventListener() {},
    head: { appendChild(el) {
      appended.push(el);
      if (el.src && String(el.src).includes('narou-epub-conversion.js')) {
        if (opts.conversionLoadFails) queueMicrotask(() => { if (el.onerror) el.onerror(new Error('load failed')); });
        else { sandbox.narouEpubConversion = opts.conversion; queueMicrotask(() => { if (el.onload) el.onload(); }); }
      }
    } },
    body: { replaceChildren() {} },
  };
  sandbox.location = new URL('http://dantalian.local/vendor/bibi/dantalian.html?book=/api/narou/novels/1/epub');
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readerSource, sandbox, { filename: 'epub-cache-reader.js' });
  return { state: sandbox.dantalianEpubReader, appended, fetchRequests, putCalls, sandbox };
}

async function waitDescriptor(reader) {
  for (let i = 0; i < 100 && !reader.state.descriptor; i += 1) await new Promise((r) => setTimeout(r, 0));
  assert.ok(reader.state.descriptor, 'descriptor created');
}

test('reader without browser_epub makes no conversion or plan requests', async () => {
  let convertCalls = 0;
  const conversion = { convert: async () => { convertCalls += 1; return { blob: new Blob(['browser']) }; } };
  const reader = loadReader({ conversion });
  await waitDescriptor(reader);
  assert.equal(reader.state.descriptor.browserEpub, false);
  const parsed = [];
  await reader.state.consume(async (blob) => { parsed.push(await blob.text()); return true; });
  assert.equal(convertCalls, 0);
  assert.equal(reader.appended.filter((el) => String(el.src || '').includes('narou-epub-conversion')).length, 0);
  assert.equal(reader.fetchRequests.length, 1); assert.deepEqual(parsed, ['ordinary-epub']);
  assert.equal(reader.putCalls.length, 1);
});

test('reader uses browser conversion blob and skips the ordinary fetch', async () => {
  let seenOptions = null;
  const conversion = { convert: async (options) => { seenOptions = options; return { blob: new Blob(['browser-epub']), usedBrowser: true }; } };
  const reader = loadReader({ conversion, connection: { configured: true, source: 'https://narou.example.com', api_base: 'https://narou.example.com/api/read/v1', browser_epub: true } });
  await waitDescriptor(reader);
  assert.equal(reader.state.descriptor.browserEpub, true);
  const parsed = [];
  await reader.state.consume(async (blob) => { parsed.push(await blob.text()); return true; });
  assert.equal(seenOptions.browserEpub, true); assert.equal(seenOptions.novelId, 1); assert.equal(seenOptions.hostVersion, 'host-v1');
  assert.equal(reader.fetchRequests.length, 0); assert.deepEqual(parsed, ['browser-epub']);
  assert.equal(reader.putCalls.length, 1); assert.equal(await reader.putCalls[0].blob.text(), 'browser-epub');
  const load = reader.appended.find((el) => String(el.src || '').includes('narou-epub-conversion.js'));
  assert.equal(load.src, '/js/narou-epub-conversion.js?v=host-v1');
});

test('reader falls back to the ordinary fetch when conversion falls back or fails to load', async () => {
  for (const setup of [
    { conversion: { convert: async () => ({ fallback: true, reason: 'unsupported' }) } },
    { conversion: { convert: async () => { throw new Error('boom'); } } },
    { conversionLoadFails: true, conversion: null },
  ]) {
    const reader = loadReader(Object.assign({ connection: { configured: true, source: 'https://narou.example.com', api_base: 'https://narou.example.com/api/read/v1', browser_epub: true } }, setup));
    await waitDescriptor(reader);
    await reader.state.consume(async () => true);
    assert.equal(reader.fetchRequests.length, 1, JSON.stringify(Object.keys(setup)));
    assert.equal(reader.putCalls.length, 1);
  }
});

test('reader propagates conversion auth errors without the ordinary fetch', async () => {
  const authError = new Error('auth'); authError.authRequired = true; authError.status = 403;
  const conversion = { convert: async () => { throw authError; } };
  const reader = loadReader({ conversion, connection: { configured: true, source: 'https://narou.example.com', api_base: 'https://narou.example.com/api/read/v1', browser_epub: true } });
  await waitDescriptor(reader);
  await assert.rejects(reader.state.consume(async () => true), (error) => error.authRequired === true && error.status === 403);
  assert.equal(reader.fetchRequests.length, 0); assert.equal(reader.putCalls.length, 0);
});

test('reader falls back once when the browser-produced EPUB fails to parse', async () => {
  const conversion = { convert: async () => ({ blob: new Blob(['broken-epub']), usedBrowser: true }) };
  const reader = loadReader({ conversion, connection: { configured: true, source: 'https://narou.example.com', api_base: 'https://narou.example.com/api/read/v1', browser_epub: true } });
  await waitDescriptor(reader);
  const parsed = [];
  await reader.state.consume(async (blob) => { const text = await blob.text(); parsed.push(text); if (text === 'broken-epub') throw new Error('bad zip'); return true; });
  assert.deepEqual(parsed, ['broken-epub', 'ordinary-epub']);
  assert.equal(reader.fetchRequests.length, 1);
  assert.equal(await reader.putCalls[0].blob.text(), 'ordinary-epub', 'broken bytes are not cached');
});

test('reader cache hit never loads conversion even when browser_epub is on', async () => {
  let convertCalls = 0;
  const conversion = { convert: async () => { convertCalls += 1; return { blob: new Blob(['browser']) }; } };
  const reader = loadReader({ conversion, connection: { configured: true, source: 'https://narou.example.com', api_base: 'https://narou.example.com/api/read/v1', browser_epub: true } });
  await waitDescriptor(reader);
  reader.sandbox.epubCache.read = async () => ({ blob: new Blob(['cached-epub']) });
  await reader.state.consume(async () => true);
  assert.equal(reader.state.cacheStatus, 'hit');
  assert.equal(convertCalls, 0); assert.equal(reader.fetchRequests.length, 0);
});
