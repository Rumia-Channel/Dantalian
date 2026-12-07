// 画面単位ライフサイクル管理。
// SPA のビュー遷移で作りっぱなしになるイベントリスナー・タイマー・
// IntersectionObserver・Object URL・進行中 fetch を 1 つの RouteScope に集約し、
// dispose() の一度の呼び出しでまとめて解放する。
// ネイティブ AbortController/AbortSignal に乗せることで、
// addEventListener の自動解除・fetch の中断はブラウザ標準機構に任せる。

const LIFECYCLE_GLOBALS = typeof globalThis !== "undefined"
    ? globalThis
    : (typeof self !== "undefined" ? self : this);

function lifecycleSetTimeout(handler, delay, ...args) {
    if (typeof LIFECYCLE_GLOBALS.setTimeout !== "function") return null;
    return LIFECYCLE_GLOBALS.setTimeout(handler, delay, ...args);
}

function lifecycleSetInterval(handler, delay, ...args) {
    if (typeof LIFECYCLE_GLOBALS.setInterval !== "function") return null;
    return LIFECYCLE_GLOBALS.setInterval(handler, delay, ...args);
}

function lifecycleClearTimer(id, kind) {
    if (id === null || id === undefined) return;
    const clear = kind === "interval"
        ? LIFECYCLE_GLOBALS.clearInterval
        : LIFECYCLE_GLOBALS.clearTimeout;
    if (typeof clear !== "function") return;
    clear(id);
}

function lifecycleIsAbortSignal(value) {
    return Boolean(value) && typeof value === "object" && typeof value.aborted === "boolean";
}

export class RouteScope {
    constructor(options = {}) {
        this.name = options && options.name ? String(options.name) : "route";
        this._controller = new AbortController();
        this._disposed = false;
        this._timeouts = new Set();
        this._intervals = new Set();
        this._observers = new Set();
        this._cleanups = [];
        this._objectUrls = new Set();
        this._unlinkSignals = [];
        // 親 scope の signal を渡すと、親の破棄に連動して自分も破棄される。
        const parentSignal = options && options.signal ? options.signal : null;
        if (parentSignal && typeof parentSignal.addEventListener === "function") {
            if (parentSignal.aborted) {
                this.dispose();
            } else {
                const onParentAbort = () => this.dispose();
                parentSignal.addEventListener("abort", onParentAbort, { once: true });
                this._unlinkSignals.push(() => {
                    if (typeof parentSignal.removeEventListener === "function") {
                        parentSignal.removeEventListener("abort", onParentAbort);
                    }
                });
            }
        }
    }

    get signal() {
        return this._controller.signal;
    }

    isActive() {
        return !this._disposed && !this._controller.signal.aborted;
    }

    // イベントリスナー。scope の中断で自動解除される。
    // removeEventListener 用に解除関数を返すので、部分的な解除もできる。
    on(target, type, listener, options = undefined) {
        if (typeof target === "undefined" && typeof LIFECYCLE_GLOBALS.addEventListener === "function") {
            target = LIFECYCLE_GLOBALS;
        }
        if (!target || typeof target.addEventListener !== "function") {
            throw new TypeError("RouteScope.on: target must support addEventListener");
        }
        if (typeof type !== "string" || !type) {
            throw new TypeError("RouteScope.on: type must be a non-empty string");
        }
        if (typeof listener !== "function" && (listener === null || typeof listener !== "object")) {
            throw new TypeError("RouteScope.on: listener must be a function or EventListener object");
        }
        if (!this.isActive()) return () => {};

        // scope signal を渡すので、OS レベルの自動解除がブラウザ側でも効く。
        const listenerOptions = options === undefined || options === null
            ? { signal: this.signal }
            : (typeof options === "boolean" ? { capture: options, signal: this.signal } : { ...options, signal: this.signal });
        target.addEventListener(type, listener, listenerOptions);
        return () => {
            try {
                target.removeEventListener(type, listener, typeof options === "boolean" ? { capture: options } : options);
            } catch (error) {
                void error;
            }
        };
    }

    // scope 破棄時に自動で clearTimeout される setTimeout。
    // 発火済みのハンドルを追跡し続けないよう、発火時に登録を外す。
    timeout(callback, delay = 0, ...args) {
        if (!this.isActive()) return null;
        const id = lifecycleSetTimeout(() => {
            this._timeouts.delete(id);
            if (!this.isActive()) return;
            callback(...args);
        }, delay);
        if (id !== null && id !== undefined) this._timeouts.add(id);
        return id;
    }

    // scope 破棄時に自動で clearInterval される setInterval。
    interval(callback, delay = 0, ...args) {
        if (!this.isActive()) return null;
        const id = lifecycleSetInterval(callback, delay, ...args);
        if (id !== null && id !== undefined) this._intervals.add(id);
        return id;
    }

    clearTimeout(id) {
        this._timeouts.delete(id);
        lifecycleClearTimer(id, "timeout");
    }

    clearInterval(id) {
        this._intervals.delete(id);
        lifecycleClearTimer(id, "interval");
    }

    // IntersectionObserver/MutationObserver/ResizeObserver などを破棄時に disconnect する。
    // 戻り値は登録解除関数。
    observe(observer) {
        if (!observer || typeof observer.disconnect !== "function") {
            throw new TypeError("RouteScope.observe: observer must support disconnect()");
        }
        if (!this.isActive()) {
            observer.disconnect();
            return () => {};
        }
        this._observers.add(observer);
        return () => {
            if (!this._observers.delete(observer)) return;
            observer.disconnect();
        };
    }

    // 任意の後片付け関数。LIFO で実行する。戻り値は登録解除関数。
    track(cleanup) {
        if (typeof cleanup !== "function") {
            throw new TypeError("RouteScope.track: cleanup must be a function");
        }
        if (!this.isActive()) {
            // 破棄済み scope に登録されたものは即時に解放する。
            this._runCleanup(cleanup);
            return () => {};
        }
        const entry = { fn: cleanup, cancelled: false };
        this._cleanups.push(entry);
        return () => {
            if (entry.cancelled) return;
            entry.cancelled = true;
            const index = this._cleanups.indexOf(entry);
            if (index >= 0) this._cleanups.splice(index, 1);
            this._runCleanup(cleanup);
        };
    }

    // Blob/File から Object URL を作り、scope 破棄時に自動 revoke する。
    createObjectUrl(blob) {
        if (!blob) throw new TypeError("RouteScope.createObjectUrl: blob is required");
        if (!this.isActive()) {
            throw new Error("RouteScope.createObjectUrl: scope already disposed");
        }
        const create = LIFECYCLE_GLOBALS.URL && LIFECYCLE_GLOBALS.URL.createObjectURL;
        if (typeof create !== "function") {
            throw new Error("RouteScope.createObjectUrl: URL.createObjectURL is unavailable");
        }
        const url = create.call(LIFECYCLE_GLOBALS.URL, blob);
        this._objectUrls.add(url);
        return url;
    }

    revokeObjectUrl(url) {
        if (!url) return false;
        if (!this._objectUrls.delete(url)) return false;
        this._revokeUrl(url);
        return true;
    }

    _revokeUrl(url) {
        const revoke = LIFECYCLE_GLOBALS.URL && LIFECYCLE_GLOBALS.URL.revokeObjectURL;
        if (typeof revoke !== "function") return;
        try {
            revoke.call(LIFECYCLE_GLOBALS.URL, url);
        } catch (error) {
            // 既に revoke 済みの URL などは無視する。
            void error;
        }
    }

    // fetch。opts.persist が真のときだけ signal を付けずに素通しする。
    // 戻り値の promise は scope 破棄で reject されるので、呼び出し側は必ず待ち合わせること。
    fetch(input, init = undefined) {
        if (!this.isActive()) {
            return Promise.reject(lifecycleAbortError());
        }
        const fetchImpl = LIFECYCLE_GLOBALS.fetch;
        if (typeof fetchImpl !== "function") {
            return Promise.reject(new Error("RouteScope.fetch: fetch is unavailable"));
        }
        const options = init === undefined || init === null ? {} : { ...init };
        const persist = options.persist === true;
        delete options.persist;
        if (!persist) {
            // 呼び出し側の signal があっても、scope の中断で必ず止まるよう合成する。
            const incoming = options.signal;
            options.signal = lifecycleIsAbortSignal(incoming) && incoming !== this.signal
                ? lifecycleCombineSignal(incoming, this.signal)
                : this.signal;
        }
        return fetchImpl.call(LIFECYCLE_GLOBALS, input, options);
    }

    // コールバックを scope 生存中だけ実行するラッパー。
    guard(fn) {
        if (typeof fn !== "function") {
            throw new TypeError("RouteScope.guard: fn must be a function");
        }
        const scope = this;
        return function guarded(...args) {
            if (!scope.isActive()) return undefined;
            return fn.apply(this, args);
        };
    }

    // 何度呼んでも安全。章の途中で再入しても二重実行しない。
    dispose() {
        if (this._disposed) return false;
        this._disposed = true;
        const errors = [];

        const cleanups = this._cleanups.slice().reverse();
        this._cleanups.length = 0;
        for (const entry of cleanups) {
            if (entry.cancelled) continue;
            entry.cancelled = true;
            try {
                this._runCleanup(entry.fn);
            } catch (error) {
                errors.push(error);
            }
        }

        for (const observer of Array.from(this._observers)) {
            this._observers.delete(observer);
            try {
                observer.disconnect();
            } catch (error) {
                errors.push(error);
            }
        }

        for (const id of Array.from(this._timeouts)) {
            this._timeouts.delete(id);
            lifecycleClearTimer(id, "timeout");
        }
        for (const id of Array.from(this._intervals)) {
            this._intervals.delete(id);
            lifecycleClearTimer(id, "interval");
        }

        for (const url of Array.from(this._objectUrls)) {
            this._objectUrls.delete(url);
            this._revokeUrl(url);
        }

        for (const unlink of this._unlinkSignals.slice()) {
            try {
                unlink();
            } catch (error) {
                errors.push(error);
            }
        }
        this._unlinkSignals.length = 0;

        // 最後に中断する。イベントリスナー・fetch がここで止まる。
        try {
            this._controller.abort();
        } catch (error) {
            errors.push(error);
        }

        if (errors.length) {
            // dispose 自体は完了させる。個々の後片付け失敗は開発者向けに残す。
            console.warn(`RouteScope(${this.name}) dispose errors:`, errors);
        }
        return true;
    }

    _runCleanup(fn) {
        try {
            fn();
        } catch (error) {
            console.warn("RouteScope cleanup failed:", error);
        }
    }
}

function lifecycleAbortError(message = "RouteScope disposed") {
    if (typeof LIFECYCLE_GLOBALS.DOMException === "function") {
        return new LIFECYCLE_GLOBALS.DOMException(message, "AbortError");
    }
    const error = new Error(message);
    error.name = "AbortError";
    return error;
}

// 2 つの signal を 1 つにまとめる。AbortSignal.any があればそれを使う。
function lifecycleCombineSignal(first, second) {
    if (typeof LIFECYCLE_GLOBALS.AbortSignal?.any === "function") {
        return LIFECYCLE_GLOBALS.AbortSignal.any([first, second]);
    }
    const controller = new AbortController();
    const abort = (source) => controller.abort(source && source.reason);
    if (first.aborted) abort(first);
    else first.addEventListener("abort", () => abort(first), { once: true });
    if (second.aborted) abort(second);
    else second.addEventListener("abort", () => abort(second), { once: true });
    return controller.signal;
}

export { lifecycleAbortError };
export default RouteScope;
