// narou.rs browser EPUB conversion Worker (module worker).
// Receives {type:'convert', plan, wasmBytes, loaderUrl} and replies with
// {type:'progress'|'done'|'fallback', ...}. URLs are never logged.
(function initializeNarouEpubConversionWorker() {
    function post(message) {
        try { self.postMessage(message); } catch {}
    }

    function postFallback(reason, retryable) {
        var message = { type: 'fallback', reason: reason || 'conversion-failed' };
        if (retryable === true) message.retryable = true;
        post(message);
    }

    function isHex64(value) {
        return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
    }

    async function sha256Hex(bytes) {
        var buffer = bytes instanceof ArrayBuffer ? bytes : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        var digest = await crypto.subtle.digest('SHA-256', buffer);
        var view = new Uint8Array(digest);
        var hex = '';
        for (var i = 0; i < view.length; i += 1) hex += view[i].toString(16).padStart(2, '0');
        return hex;
    }

    function retryableInputError() {
        var error = new Error('input unavailable');
        error.retryableInput403 = true;
        return error;
    }

    async function handleConvert(data) {
        var plan = data && data.plan;
        var wasmBytes = data && data.wasmBytes;
        var loaderUrl = data && data.loaderUrl;
        try {
            if (!plan || typeof plan !== 'object' || !plan.engine || typeof loaderUrl !== 'string' || !loaderUrl || wasmBytes == null) {
                postFallback('engine-mismatch');
                return;
            }
            var engine = plan.engine;
            if (!isHex64(engine.build_id) || !isHex64(engine.loader_sha256) || !isHex64(engine.wasm_sha256)) {
                postFallback('engine-mismatch');
                return;
            }
            var loaderResponse;
            try {
                loaderResponse = await fetch(loaderUrl, { credentials: 'same-origin', cache: 'no-store', referrerPolicy: 'no-referrer' });
            } catch {
                postFallback('loader-unavailable');
                return;
            }
            if (!loaderResponse.ok) { postFallback('loader-unavailable'); return; }
            var loaderBytes;
            try {
                loaderBytes = new Uint8Array(await loaderResponse.arrayBuffer());
            } catch {
                postFallback('loader-unavailable');
                return;
            }
            if (await sha256Hex(loaderBytes) !== engine.loader_sha256) {
                postFallback('loader-hash-mismatch');
                return;
            }
            var glue;
            try {
                glue = await import(loaderUrl);
            } catch {
                postFallback('loader-import-failed');
                return;
            }
            var init = glue && (glue.default || glue.__wbg_init);
            if (!glue || typeof init !== 'function' || typeof glue.codec_info !== 'function' || typeof glue.convert_epub !== 'function') {
                postFallback('loader-import-failed');
                return;
            }
            try {
                await init({ module_or_path: wasmBytes });
            } catch {
                postFallback('engine-init-failed');
                return;
            }
            var info;
            try {
                info = JSON.parse(glue.codec_info());
            } catch {
                postFallback('engine-mismatch');
                return;
            }
            if (!info || info.build_id !== engine.build_id || info.abi_version !== engine.abi_version || info.schema_version !== engine.schema_version) {
                postFallback('engine-mismatch');
                return;
            }
            if (!Array.isArray(plan.inputs)) { postFallback('plan-invalid'); return; }
            var inputsByKey = new Map();
            for (var i = 0; i < plan.inputs.length; i += 1) {
                var input = plan.inputs[i];
                if (input && typeof input.key === 'string') inputsByKey.set(input.key, input);
            }
            var inputCache = new Map();
            async function loadInput(input) {
                if (inputCache.has(input.key)) return inputCache.get(input.key);
                var promise = (async function () {
                    if (typeof input.url !== 'string' || !input.url || typeof input.stored_size !== 'number') {
                        throw new Error('input invalid');
                    }
                    var response;
                    try {
                        response = await fetch(input.url, { credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' });
                    } catch {
                        throw new Error('input unavailable');
                    }
                    if (response.status === 403) throw retryableInputError();
                    if (!response.ok) throw new Error('input unavailable');
                    var bytes;
                    try {
                        bytes = new Uint8Array(await response.arrayBuffer());
                    } catch {
                        throw new Error('input unavailable');
                    }
                    if (bytes.byteLength !== input.stored_size) throw new Error('input size mismatch');
                    return bytes;
                })();
                inputCache.set(input.key, promise);
                return promise;
            }
            async function readInput(key, offset, length) {
                var found = inputsByKey.get(key);
                if (!found) throw new Error('input missing');
                var bytes = await loadInput(found);
                if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length < 0 || offset + length > bytes.byteLength) {
                    throw new Error('input range invalid');
                }
                return bytes.slice(offset, offset + length);
            }
            var staged = new Map();
            async function stagedRead(key, offset, length) {
                var parts = staged.get(key);
                if (!parts) throw new Error('staged missing');
                var out = new Uint8Array(length);
                var written = 0;
                var skip = offset;
                for (var p = 0; p < parts.length && written < length; p += 1) {
                    var part = parts[p];
                    if (skip >= part.byteLength) { skip -= part.byteLength; continue; }
                    var take = Math.min(length - written, part.byteLength - skip);
                    out.set(part.subarray(skip, skip + take), written);
                    written += take;
                    skip = 0;
                }
                return written === length ? out : out.slice(0, written);
            }
            async function stagedWrite(key, chunk) {
                var parts = staged.get(key);
                if (!parts) { parts = []; staged.set(key, parts); }
                parts.push(new Uint8Array(chunk));
            }
            async function stagedDelete(key) {
                staged.delete(key);
            }
            var outputs = [];
            async function writeOutput(chunk) {
                outputs.push(new Uint8Array(chunk));
            }
            function progress(phase, done, total) {
                post({ type: 'progress', phase: String(phase || ''), done: done, total: total });
            }
            var summaryText;
            try {
                summaryText = await glue.convert_epub(JSON.stringify(plan), readInput, stagedRead, stagedWrite, stagedDelete, writeOutput, progress);
            } catch (error) {
                if (error && error.retryableInput403 === true) throw error;
                postFallback('conversion-failed');
                return;
            }
            var summary;
            try { summary = JSON.parse(summaryText); } catch { postFallback('conversion-failed'); return; }
            var blob = new Blob(outputs, { type: 'application/epub+zip' });
            if (!summary || summary.bytes_written !== blob.size) { postFallback('conversion-failed'); return; }
            post({ type: 'done', blob: blob });
        } catch (error) {
            if (error && error.retryableInput403 === true) postFallback('input-http-403', true);
            else postFallback('conversion-failed');
        }
    }

    self.addEventListener('message', function (event) {
        var data = event && event.data;
        if (!data || data.type !== 'convert') return;
        handleConvert(data);
    });
})();
