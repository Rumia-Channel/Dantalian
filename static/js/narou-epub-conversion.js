// narou.rs browser EPUB conversion (main thread orchestrator).
// Classic script: defines window.narouEpubConversion.convert(options).
// Conversion itself runs in a Dedicated module Worker so the page stays responsive.
// Plan/input URLs are never logged or included in error messages.
(function initializeNarouEpubConversion() {
    var ENGINE_CACHE = 'dantalian-narou-epub-engine-v1';

    function isHex64(value) {
        return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
    }

    function fallback(reason) {
        return { fallback: true, reason: reason || 'conversion-failed' };
    }

    function makeAbortError() {
        var error = new Error('Browser EPUB conversion was cancelled.');
        error.name = 'AbortError';
        return error;
    }

    function makeAuthError(status) {
        var error = new Error('narou.rs authentication is required.');
        error.authRequired = true;
        error.status = status;
        return error;
    }

    function isAbortError(error, signal) {
        return Boolean(signal && signal.aborted) || Boolean(error && error.name === 'AbortError');
    }

    function throwIfAborted(signal) {
        if (signal && signal.aborted) throw makeAbortError();
    }

    async function sha256Hex(bytes) {
        var buffer = bytes instanceof ArrayBuffer ? bytes : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        var digest = await crypto.subtle.digest('SHA-256', buffer);
        var view = new Uint8Array(digest);
        var hex = '';
        for (var i = 0; i < view.length; i += 1) hex += view[i].toString(16).padStart(2, '0');
        return hex;
    }

    function validateEnvelope(envelope, novelId, expectedRevision) {
        if (!envelope || typeof envelope !== 'object') return fallback('plan-invalid');
        if (envelope.schema_version !== 2 || envelope.supported !== true) return fallback('unsupported');
        var plan = envelope.plan;
        if (!plan || typeof plan !== 'object' || plan.schema_version !== 2) return fallback('plan-invalid');
        if (!plan.novel || Number(plan.novel.id) !== novelId) return fallback('novel-mismatch');
        if (expectedRevision != null && plan.novel.revision !== expectedRevision) return fallback('revision-mismatch');
        var engine = plan.engine;
        if (!engine || engine.abi_version !== 1 || engine.schema_version !== 2) return fallback('engine-mismatch');
        if (!isHex64(engine.build_id) || !isHex64(engine.wasm_sha256) || !isHex64(engine.loader_sha256)) return fallback('engine-mismatch');
        if (typeof engine.wasm_url !== 'string' || !engine.wasm_url) return fallback('engine-mismatch');
        if (!Array.isArray(plan.inputs)) return fallback('plan-invalid');
        return { plan: plan };
    }

    async function fetchPlan(connection, novelId, expectedRevision, signal) {
        var base = String(connection && connection.api_base ? connection.api_base : '').replace(/\/+$/, '');
        if (!base) return fallback('plan-unavailable');
        var url = base + '/novels/' + encodeURIComponent(String(novelId)) + '/browser-epub/plan';
        var init = { credentials: 'include', cache: 'no-store', referrerPolicy: 'no-referrer' };
        if (signal) init.signal = signal;
        var response;
        try {
            response = await fetch(url, init);
        } catch (error) {
            if (isAbortError(error, signal)) throw makeAbortError();
            return fallback('plan-unavailable');
        }
        if (response.status === 401 || response.status === 403) {
            try { await response.body?.cancel(); } catch {}
            throw makeAuthError(response.status);
        }
        if (!response.ok) return fallback('plan-http');
        var envelope;
        try {
            envelope = await response.json();
        } catch (error) {
            if (isAbortError(error, signal)) throw makeAbortError();
            return fallback('plan-invalid');
        }
        return validateEnvelope(envelope, novelId, expectedRevision);
    }

    function engineCacheKey(buildId) {
        try {
            var origin = typeof location !== 'undefined' && location && location.href ? new URL(location.href).origin : '';
            if (origin) return origin + '/__narou_epub_engine__/' + buildId;
        } catch {}
        return '/__narou_epub_engine__/' + buildId;
    }

    async function sha256Matches(bytes, expected) {
        try { return await sha256Hex(bytes) === expected; } catch { return false; }
    }

    async function getWasmBytes(plan, signal, memoryCache) {
        var engine = plan.engine;
        var buildId = engine.build_id;
        if (memoryCache && memoryCache.has(buildId)) return memoryCache.get(buildId);
        var cache = null;
        var cacheKey = engineCacheKey(buildId);
        try {
            if (typeof caches !== 'undefined' && caches && typeof caches.open === 'function') {
                cache = await caches.open(ENGINE_CACHE);
            }
        } catch { cache = null; }
        if (cache) {
            try {
                var cached = await cache.match(cacheKey);
                if (cached) {
                    var cachedBytes = new Uint8Array(await cached.arrayBuffer());
                    if (await sha256Matches(cachedBytes, engine.wasm_sha256)) {
                        var cachedBuffer = cachedBytes.buffer.slice(cachedBytes.byteOffset, cachedBytes.byteOffset + cachedBytes.byteLength);
                        if (memoryCache) memoryCache.set(buildId, cachedBuffer);
                        return cachedBuffer;
                    }
                    try { await cache.delete(cacheKey); } catch {}
                }
            } catch { cache = null; }
        }
        var init = { credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' };
        if (signal) init.signal = signal;
        var response;
        try {
            response = await fetch(engine.wasm_url, init);
        } catch (error) {
            if (isAbortError(error, signal)) throw makeAbortError();
            return fallback('wasm-unavailable');
        }
        if (!response.ok) return fallback('wasm-unavailable');
        var bytes;
        try {
            bytes = new Uint8Array(await response.arrayBuffer());
        } catch (error) {
            if (isAbortError(error, signal)) throw makeAbortError();
            return fallback('wasm-unavailable');
        }
        if (!(await sha256Matches(bytes, engine.wasm_sha256))) return fallback('wasm-hash-mismatch');
        var buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        if (memoryCache) memoryCache.set(buildId, buffer);
        if (cache) {
            try {
                await cache.put(cacheKey, new Response(buffer.slice(0), { headers: { 'Content-Type': 'application/wasm' } }));
            } catch {}
        }
        return buffer;
    }

    async function verifyLoader(plan, loaderUrl, signal) {
        var init = { credentials: 'same-origin', cache: 'no-store', referrerPolicy: 'no-referrer' };
        if (signal) init.signal = signal;
        var response;
        try {
            response = await fetch(loaderUrl, init);
        } catch (error) {
            if (isAbortError(error, signal)) throw makeAbortError();
            return fallback('loader-unavailable');
        }
        if (!response.ok) return fallback('loader-unavailable');
        var bytes;
        try {
            bytes = new Uint8Array(await response.arrayBuffer());
        } catch (error) {
            if (isAbortError(error, signal)) throw makeAbortError();
            return fallback('loader-unavailable');
        }
        if (!(await sha256Matches(bytes, plan.engine.loader_sha256))) return fallback('loader-hash-mismatch');
        return { ok: true };
    }

    function runWorker(plan, wasmBytes, loaderUrl, workerUrl, signal, onProgress) {
        return new Promise(function (resolve, reject) {
            var worker;
            try {
                worker = new Worker(workerUrl, { type: 'module' });
            } catch {
                resolve(fallback('worker-unavailable'));
                return;
            }
            var settled = false;
            function cleanup() {
                if (signal && typeof signal.removeEventListener === 'function') {
                    try { signal.removeEventListener('abort', onAbort); } catch {}
                }
            }
            function finish(value) {
                if (settled) return;
                settled = true;
                cleanup();
                try { worker.terminate(); } catch {}
                resolve(value);
            }
            function onAbort() {
                if (settled) return;
                settled = true;
                cleanup();
                try { worker.terminate(); } catch {}
                reject(makeAbortError());
            }
            if (signal) {
                if (signal.aborted) { onAbort(); return; }
                if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
            }
            worker.onmessage = function (event) {
                var data = event && event.data;
                if (!data || typeof data !== 'object') { finish(fallback('worker-error')); return; }
                if (data.type === 'progress') {
                    if (typeof onProgress === 'function') {
                        try { onProgress({ phase: data.phase, done: data.done, total: data.total }); } catch {}
                    }
                    return;
                }
                if (data.type === 'done' && data.blob && typeof data.blob.size === 'number') {
                    finish({ blob: data.blob, usedBrowser: true, revision: plan.novel && plan.novel.revision });
                    return;
                }
                if (data.type === 'fallback') {
                    var result = fallback(typeof data.reason === 'string' && data.reason ? data.reason : 'worker-fallback');
                    if (data.retryable === true) result.retryable = true;
                    finish(result);
                    return;
                }
                finish(fallback('worker-error'));
            };
            worker.onerror = function () { finish(fallback('worker-error')); };
            try {
                worker.postMessage({ type: 'convert', plan: plan, wasmBytes: wasmBytes, loaderUrl: loaderUrl });
            } catch {
                finish(fallback('worker-error'));
            }
        });
    }

    async function runAttempt(plan, options, memoryCache) {
        var signal = options.signal;
        throwIfAborted(signal);
        var version = options.hostVersion || options.assetVersion || '';
        var loaderUrl = typeof options.loaderUrl === 'string' && options.loaderUrl ? options.loaderUrl : '/js/vendor/narou-epub-wasm.js' + (version ? '?v=' + encodeURIComponent(version) : '');
        var loader = await verifyLoader(plan, loaderUrl, signal);
        if (loader.fallback) return loader;
        throwIfAborted(signal);
        var wasm = await getWasmBytes(plan, signal, memoryCache);
        if (wasm && wasm.fallback) return wasm;
        throwIfAborted(signal);
        var workerUrl = typeof options.workerUrl === 'string' && options.workerUrl ? options.workerUrl : '/js/narou-epub-conversion-worker.js' + (version ? '?v=' + encodeURIComponent(version) : '');
        return runWorker(plan, wasm, loaderUrl, workerUrl, signal, options.onProgress);
    }

    async function convert(options) {
        var opts = options || {};
        var novelId = Number(opts.novelId);
        var signal = opts.signal;
        try {
            throwIfAborted(signal);
            var enabled = opts.browserEpub === true || Boolean(opts.connection && opts.connection.browser_epub === true);
            if (!enabled) return fallback('disabled');
            if (!Number.isInteger(novelId)) return fallback('invalid-novel');
            if (!opts.connection || typeof opts.connection.api_base !== 'string' || !opts.connection.api_base) return fallback('plan-unavailable');
            var memoryCache = new Map();
            var first = await fetchPlan(opts.connection, novelId, opts.expectedRevision, signal);
            if (first.fallback) return first;
            var firstPlan = first.plan;
            var attempt = await runAttempt(firstPlan, opts, memoryCache);
            if (!attempt.fallback) return attempt;
            if (attempt.retryable !== true) return attempt;
            throwIfAborted(signal);
            var second = await fetchPlan(opts.connection, novelId, opts.expectedRevision, signal);
            if (second.fallback) return second;
            var secondPlan = second.plan;
            if (!secondPlan.novel || Number(secondPlan.novel.id) !== novelId || secondPlan.novel.revision !== firstPlan.novel.revision) {
                return fallback('revision-changed');
            }
            var retry = await runAttempt(secondPlan, opts, memoryCache);
            if (!retry.fallback) return retry;
            return retry;
        } catch (error) {
            if (isAbortError(error, signal) || (error && error.name === 'AbortError')) throw makeAbortError();
            if (error && error.authRequired === true) throw error;
            return fallback('conversion-failed');
        }
    }

    window.narouEpubConversion = { convert: convert };
})();
