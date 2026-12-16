const AUDIO_PREBUFFER_SECONDS = 3;
const AUDIO_PREBUFFER_TIMEOUT_MS = 15_000;

// 音声再生エンジン。
// キュー要素は { track, album } として保持し、複数CDの曲を混在させる。
// classic script として読み込めるように、ES module 構文は使わない。

function playerEngineGlobal(name) {
    const root = typeof globalThis !== "undefined" ? globalThis : null;
    if (root && typeof root[name] === "function") return root[name];
    if (typeof window !== "undefined" && window && typeof window[name] === "function") return window[name];
    return null;
}

function playerEngineAudioConstructor() {
    if (typeof Audio === "function") return Audio;
    if (typeof window !== "undefined" && window && typeof window.Audio === "function") return window.Audio;
    return null;
}

class PlayerEngine {
    constructor(opts = {}) {
        const options = opts && typeof opts === "object" ? opts : {};
        this.autoAdvance = options.autoAdvance !== false;
        this.diagnostics = options.diagnostics || null;
        this.prefetchManager = options.prefetchManager || null;
        this._outputMode = options.outputMode === "webaudio" ? "webaudio" : "native";

        this.state = "idle";
        this.queue = [];
        this.index = -1;
        this.shuffle = false;
        this.repeatMode = "off"; // off | queue | track
        this.playOrder = [];
        this._nextCycleOrder = [];
        this.listeners = {};
        this._sourceCandidates = [];
        this._sourceIndex = 0;
        this._sourceSizes = [];
        this._playRequested = false;
        this._userPaused = false;
        this._playRequestId = 0;
        this._cacheObjectUrl = null;
        this._cacheFormat = null;
        this._loadToken = 0;
        this._loading = false;
        this._playActivationPending = false;
        this._playbackWarmup = null;
        this._bufferWait = null;
        this._consecutiveErrors = 0;
        this._errorCountedKey = null;
        this._errorAdvanceScheduledKey = null;
        this._endedEventToken = 0;
        this._endedAutoHandledToken = 0;
        this._emittingEndedToken = 0;
        this._disposed = false;

        // 音量状態。native では audio.volume/audio.muted、webaudio では GainNode を使う。
        this._volume = 1;
        this._muted = false;
        this._volumeGraph = undefined;
        this._elementVolumeSupported = undefined;

        this._audioEventHandlers = {
            timeupdate: () => this._emit("time", this.getPosition()),
            loadedmetadata: () => {
                this._emit("duration", this.getDuration());
                this._emit("sourcechange", {
                    track: this.current(),
                    format: this._sourceFormat(),
                    sizeBytes: this._sourceSize(),
                    url: this.audio.currentSrc || this._sourceCandidates[this._sourceIndex] || "",
                });
            },
            ended: () => this._onAudioEnded(),
            play: () => this._onAudioPlay(),
            playing: () => this._onAudioPlaying(),
            pause: () => this._onAudioPause(),
            error: () => this._onAudioError(),
            waiting: () => this._onAudioBufferingEvent("waiting"),
            stalled: () => this._onAudioBufferingEvent("stalled"),
            suspend: () => this._onAudioBufferingEvent("suspend"),
        };
        this._audioEventNames = Object.keys(this._audioEventHandlers);
        this._lifecycleListeners = [];

        this.audio = this._createAudioElement();
        this._attachAudioElement(this.audio);
        this._bindPageLifecycle();
        this._applyVolume();
    }

    // ---------- イベント購読 ----------

    on(event, fn) {
        if (typeof fn !== "function") return () => {};
        (this.listeners[event] = this.listeners[event] || []).push(fn);
        return () => this.off(event, fn);
    }

    off(event, fn) {
        const list = this.listeners[event];
        if (!list) return;
        if (fn === undefined) {
            delete this.listeners[event];
            return;
        }
        const index = list.indexOf(fn);
        if (index >= 0) list.splice(index, 1);
        if (list.length === 0) delete this.listeners[event];
    }

    _emit(event, payload) {
        const listeners = (this.listeners[event] || []).slice();
        for (const fn of listeners) {
            try {
                fn(payload);
            } catch (error) {
                this._diag("listener_error", { event, error });
            }
        }
    }

    _diag(event, fields = {}) {
        const diagnostics = this.diagnostics;
        if (!diagnostics) return;
        try {
            if (typeof diagnostics.record === "function") diagnostics.record(event, fields);
            else if (typeof diagnostics === "function") diagnostics(event, fields);
        } catch {
            // 診断ログの失敗で再生制御を止めない。
        }
    }

    _setState(state) {
        if (this.state === state) return;
        const previousState = this.state;
        this.state = state;
        this._emit("statechange", {
            state,
            previousState,
            playRequested: this._playRequested,
            track: this.current(),
            index: this.index,
        });
    }

    // ---------- キューと再生順 ----------

    _normalizeEntry(entry) {
        if (!entry) return null;
        const track = entry.track || entry;
        if (!track || !track.file_hash) return null;
        return { track, album: entry.track ? (entry.album || null) : null };
    }

    _shuffleIndexes(indexes, anchorIndex) {
        const result = [...indexes];
        for (let i = result.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [result[i], result[j]] = [result[j], result[i]];
        }
        const anchor = result.indexOf(anchorIndex);
        if (anchor >= 0) result.splice(anchor, 1);
        if (anchorIndex >= 0) result.unshift(anchorIndex);
        return result;
    }

    _updateNextCycleOrder() {
        const indexes = this.queue.map((_, i) => i);
        if (indexes.length === 0) {
            this._nextCycleOrder = [];
            return;
        }
        this._nextCycleOrder = this.shuffle ? this._shuffleIndexes(indexes, this.index) : indexes;
    }

    _rebuildPlayOrder(anchorIndex = this.index) {
        const indexes = this.queue.map((_, i) => i);
        this.playOrder = this.shuffle ? this._shuffleIndexes(indexes, anchorIndex) : indexes;
        this._updateNextCycleOrder();
    }

    // 自動進行が選ぶ次のキュー位置を状態変更なしで予測する。
    // shuffle + queue repeat の巻き戻し先は _nextCycleOrder に事前計算してある。
    _peekNextIndex() {
        if (this.queue.length === 0 || this.index < 0) return null;
        if (this.repeatMode === "track") return this.index;
        const position = this.playOrder.indexOf(this.index);
        if (position < 0) return null;
        const nextPosition = position + 1;
        if (nextPosition < this.playOrder.length) return this.playOrder[nextPosition];
        if (this.repeatMode !== "queue") return null;
        if (!this.shuffle) return this.playOrder[0];
        const order = this._validNextCycleOrder();
        if (order.length === 0) return null;
        if (order.length === 1) return order[0];
        return order[0] === this.index ? order[1] : order[0];
    }

    _validNextCycleOrder() {
        const valid = Array.isArray(this._nextCycleOrder)
            && this._nextCycleOrder.length === this.queue.length
            && this._nextCycleOrder.every((index) => Number.isInteger(index) && index >= 0 && index < this.queue.length);
        if (valid) return this._nextCycleOrder;
        const indexes = this.queue.map((_, i) => i);
        return this.shuffle ? this._shuffleIndexes(indexes, this.index) : indexes;
    }

    // 先読み向けにこれから再生されるキュー位置を返す。
    // queue repeat では一周目の残りに次周 (shuffle なら事前計算済みの _nextCycleOrder) を続ける。
    _peekUpcomingIndexes(limit = 12) {
        const count = Math.max(0, Math.floor(Number(limit) || 0));
        if (count === 0 || this.queue.length === 0 || this.index < 0) return [];
        if (this.repeatMode === "track") return [this.index];

        const result = [];
        const push = (index) => {
            if (result.length < count && Number.isInteger(index) && index >= 0 && index < this.queue.length) {
                result.push(index);
            }
        };
        const position = this.playOrder.indexOf(this.index);
        if (position < 0) return [];
        for (let i = position + 1; i < this.playOrder.length && result.length < count; i += 1) {
            push(this.playOrder[i]);
        }
        if (this.repeatMode !== "queue" || result.length >= count) return result;

        if (!this.shuffle) {
            let cursor = 0;
            while (result.length < count && this.queue.length > 0) {
                push(this.playOrder[cursor % this.playOrder.length]);
                cursor += 1;
            }
            return result;
        }

        const cycle = this._validNextCycleOrder();
        let cursor = cycle.length > 1 && cycle[0] === this.index ? 1 : 0;
        while (result.length < count && cycle.length > 0) {
            push(cycle[cursor % cycle.length]);
            cursor += 1;
        }
        return result;
    }

    _computeNextStep(fromEnd) {
        if (this.queue.length === 0 || this.index < 0) return null;
        let position = this.playOrder.indexOf(this.index);
        if (position < 0) position = 0;
        const nextPosition = position + 1;
        if (nextPosition < this.playOrder.length) {
            return { index: this.playOrder[nextPosition], order: null };
        }
        if (fromEnd && this.repeatMode !== "queue") return null;
        if (!fromEnd || this.repeatMode === "queue") {
            if (this.shuffle && this.playOrder.length > 1) {
                const order = [...this._validNextCycleOrder()];
                const first = order.length > 1 && order[0] === this.index ? 1 : 0;
                return { index: order[first], order };
            }
            return { index: this.playOrder[0], order: null };
        }
        return null;
    }

    _syncPlayOrderAfterAppend(previousLength) {
        if (!this.shuffle) {
            this._rebuildPlayOrder(this.index);
            return;
        }
        const added = this.queue.map((_, i) => i).filter((i) => i >= previousLength);
        this.playOrder.push(...this._shuffleIndexes(added, -1));
        this._updateNextCycleOrder();
    }

    loadQueue(entries, startIndex = 0) {
        this._cancelBufferWait();
        this._restorePlaybackWarmup(this._playRequestId, true);
        this._playActivationPending = false;
        this.audio.pause();
        this.queue = (entries || []).map((entry) => this._normalizeEntry(entry)).filter(Boolean);
        this.index = this.queue.length > 0
            ? Math.min(Math.max(Number(startIndex) || 0, 0), this.queue.length - 1)
            : -1;
        this._rebuildPlayOrder(this.index);
        this._emit("queuechange", this.queue);
        if (this.index >= 0) {
            this._loadCurrent(false);
        } else {
            this._loadToken += 1;
            this._loading = false;
            this._playRequested = false;
            this._releaseCachedObjectUrl();
            this._sourceCandidates = [];
            this._sourceSizes = [];
            this.audio.removeAttribute("src");
            this._emit("empty", true);
            this._setState("idle");
        }
    }

    // 既存呼び出しとの互換用。CD情報を渡せばキュー要素へ変換する。
    loadTracks(tracks, startTrackId, album = null) {
        const sorted = [...(tracks || [])].sort(
            (a, b) => (a.disc_number - b.disc_number) || (a.track_number - b.track_number)
        );
        const entries = sorted.filter((track) => track.file_hash).map((track) => ({ track, album }));
        const startIndex = entries.findIndex((entry) => entry.track.id === startTrackId);
        this.loadQueue(entries, startIndex >= 0 ? startIndex : 0);
    }

    appendQueue(entries) {
        const additions = (entries || []).map((entry) => this._normalizeEntry(entry)).filter(Boolean);
        if (additions.length === 0) return 0;
        const previousLength = this.queue.length;
        if (previousLength === 0) {
            this.loadQueue(additions, 0);
            return additions.length;
        }
        this.queue.push(...additions);
        this._syncPlayOrderAfterAppend(previousLength);
        this._emit("queuechange", this.queue);
        this._schedulePrefetch("queue_append");
        return additions.length;
    }

    currentEntry() {
        return this.index >= 0 ? this.queue[this.index] || null : null;
    }

    current() {
        const entry = this.currentEntry();
        return entry ? entry.track : null;
    }

    // ---------- ソース解決 ----------

    _url(track) {
        const selection = playerEngineGlobal("audioSourceSelection");
        if (selection) return selection(track);
        const candidates = playerEngineGlobal("audioSourceCandidates");
        if (candidates) return { urls: candidates(track), sizes: [] };
        return { urls: [`/audio/${encodeURIComponent(track.file_hash)}`], sizes: [] };
    }

    _trackLogFields(track) {
        return {
            trackId: track && track.id !== undefined ? track.id : null,
            fileHash: track && track.file_hash ? String(track.file_hash) : null,
            index: this.index,
        };
    }

    // 同期クリティカルパス専用の解決。HTTP / IndexedDB / timer を一切待たない。
    _resolveEntrySync(entry, reason = "sync") {
        const track = entry && entry.track;
        if (!track) return { urls: [], sizes: [], cachedUrl: null, cachedFormat: null, fromPrefetch: false };
        const manager = this.prefetchManager;
        if (manager && typeof manager.takeResolved === "function") {
            try {
                const resolved = manager.takeResolved(entry);
                if (resolved && Array.isArray(resolved.urls)) {
                    this._diag("prefetch_hit", {
                        reason,
                        urlCount: resolved.urls.length,
                        cached: Boolean(resolved.cachedUrl),
                        ...this._trackLogFields(track),
                    });
                    return {
                        urls: [...resolved.urls],
                        sizes: Array.isArray(resolved.sizes) ? [...resolved.sizes] : [],
                        cachedUrl: resolved.cachedUrl || null,
                        cachedFormat: resolved.cachedFormat || null,
                        fromPrefetch: true,
                    };
                }
                this._diag("prefetch_miss", { reason, ...this._trackLogFields(track) });
            } catch (error) {
                this._diag("prefetch_error", { reason, error, ...this._trackLogFields(track) });
            }
        }

        let selection = null;
        if (manager && typeof manager.resolveSyncFallback === "function") {
            try {
                selection = manager.resolveSyncFallback(entry);
            } catch (error) {
                this._diag("fallback_sync_error", { reason, error, ...this._trackLogFields(track) });
            }
        }
        if (!selection) {
            const syncSelection = playerEngineGlobal("audioSourceSelectionSync");
            if (syncSelection) {
                try {
                    selection = syncSelection(track);
                } catch (error) {
                    this._diag("fallback_sync_error", { reason, error, ...this._trackLogFields(track) });
                }
            }
        }
        if (!selection) {
            const candidates = playerEngineGlobal("audioSourceCandidates");
            if (candidates) {
                try {
                    selection = { urls: candidates(track), sizes: [] };
                } catch (error) {
                    this._diag("fallback_sync_error", { reason, error, ...this._trackLogFields(track) });
                }
            }
        }
        if (!selection) {
            selection = { urls: [`/audio/${encodeURIComponent(track.file_hash)}`], sizes: [] };
        }
        this._diag("fallback_sync", {
            reason,
            urlCount: Array.isArray(selection.urls) ? selection.urls.length : 0,
            ...this._trackLogFields(track),
        });
        return {
            urls: Array.isArray(selection.urls) ? [...selection.urls] : [],
            sizes: Array.isArray(selection.sizes) ? [...selection.sizes] : [],
            cachedUrl: null,
            cachedFormat: null,
            fromPrefetch: Boolean(selection.fromPlayabilityCache),
        };
    }

    async _resolveEntryAsync(entry, reason = "load") {
        const track = entry && entry.track;
        if (!track) return { urls: [], sizes: [], cachedUrl: null, cachedFormat: null, fromPrefetch: false };
        this._diag("resolve_start", { reason, hidden: this._documentHidden(), ...this._trackLogFields(track) });

        const manager = this.prefetchManager;
        if (manager && typeof manager.takeResolved === "function") {
            try {
                const resolved = manager.takeResolved(entry);
                if (resolved && Array.isArray(resolved.urls) && resolved.urls.length > 0) {
                    this._diag("prefetch_hit", {
                        reason,
                        urlCount: resolved.urls.length,
                        cached: Boolean(resolved.cachedUrl),
                        ...this._trackLogFields(track),
                    });
                    this._diag("resolve_success", { reason, sync: true, prefetch: true, ...this._trackLogFields(track) });
                    return {
                        urls: [...resolved.urls],
                        sizes: Array.isArray(resolved.sizes) ? [...resolved.sizes] : [],
                        cachedUrl: resolved.cachedUrl || null,
                        cachedFormat: resolved.cachedFormat || null,
                        fromPrefetch: true,
                    };
                }
                this._diag("prefetch_miss", { reason, ...this._trackLogFields(track) });
            } catch (error) {
                this._diag("prefetch_error", { reason, error, ...this._trackLogFields(track) });
            }
        }

        // 画面非表示ではネットワーク API や IndexedDB の完了を待てない。
        // ロック画面中でも再生継続を優先し、同期フォールバック候補へ切り替える。
        if (this._documentHidden()) {
            const resolved = this._resolveEntrySync(entry, `${reason}_hidden`);
            this._diag("resolve_success", { reason, sync: true, hidden: true, ...this._trackLogFields(track) });
            return resolved;
        }

        const selection = await Promise.resolve(this._url(track));
        const urls = Array.isArray(selection) ? selection : (selection?.urls || []);
        const sizes = Array.isArray(selection) ? [] : (selection?.sizes || []);
        const getCached = playerEngineGlobal("getCachedAudioSource");
        const cached = getCached ? await getCached(track) : null;
        this._diag("resolve_success", {
            reason,
            sync: false,
            urlCount: urls.length,
            cached: Boolean(cached),
            ...this._trackLogFields(track),
        });
        return {
            urls: cached ? [cached.url, ...urls] : [...urls],
            sizes: cached ? [cached.size || null, ...sizes] : [...sizes],
            cachedUrl: cached?.url || null,
            cachedFormat: cached?.format || null,
            fromPrefetch: false,
        };
    }

    _sourceSize() {
        const size = this._sourceSizes[this._sourceIndex];
        return Number.isFinite(Number(size)) && Number(size) > 0 ? Number(size) : null;
    }

    _sourceFormat() {
        const source = this.audio.currentSrc || this._sourceCandidates[this._sourceIndex] || "";
        if (this._cacheObjectUrl && source === this._cacheObjectUrl) {
            return this._cacheFormat || "original";
        }
        try {
            const base = typeof window !== "undefined" && window.location ? window.location.href : "https://localhost/";
            const parsed = new URL(source, base);
            const path = parsed.pathname;
            if (path.includes("/audio/encoded/opus/")) return "opus";
            if (path.includes("/audio/encoded/aac/")) return "aac";
            if (path.includes("/api/audio/stream/") && ["opus", "aac"].includes(parsed.searchParams.get("format"))) {
                return parsed.searchParams.get("format");
            }
        } catch {}
        return "original";
    }

    _releaseCachedObjectUrl(exceptUrl = null) {
        if (!this._cacheObjectUrl) return;
        if (this._cacheObjectUrl === exceptUrl) return;
        const release = playerEngineGlobal("releaseCachedAudioSource");
        if (release) {
            try {
                release(this._cacheObjectUrl);
            } catch (error) {
                this._diag("blob_release_error", { error });
            }
        }
        this._cacheObjectUrl = null;
        this._cacheFormat = null;
    }

    // ---------- 先読み ----------

    _schedulePrefetch(reason = "schedule") {
        const manager = this.prefetchManager;
        if (!manager || typeof manager.schedule !== "function" || this._disposed) return;
        try {
            const indexes = this._peekUpcomingIndexes(12);
            const entries = indexes.map((index) => this.queue[index]).filter(Boolean);
            manager.schedule(entries);
            this._diag("prefetch_schedule", { reason, count: entries.length, indexes });
        } catch (error) {
            this._diag("prefetch_error", { reason, error });
        }
    }

    // ---------- バッファ待ち (イベント駆動) ----------

    _preparePlaybackBuffer() {
        if (this.audio.preload === "auto") return;
        this.audio.preload = "auto";
        if (this.audio.src) {
            try {
                this.audio.load();
            } catch (error) {
                this._diag("media_load_error", { error });
            }
        }
    }

    _bufferedAhead() {
        const position = Number(this.audio.currentTime) || 0;
        const ranges = this.audio.buffered;
        if (!ranges || typeof ranges.length !== "number") return 0;
        try {
            for (let index = 0; index < ranges.length; index += 1) {
                const start = ranges.start(index);
                const end = ranges.end(index);
                if (position + 0.25 >= start && position <= end + 0.25) {
                    return Math.max(0, end - position);
                }
            }
        } catch {}
        return 0;
    }

    _hasPlaybackBuffer() {
        if (this.audio.readyState < 3) return false;
        const duration = Number(this.audio.duration);
        if (!Number.isFinite(duration) || duration <= 0) {
            return this.audio.readyState >= 4 || this._bufferedAhead() >= AUDIO_PREBUFFER_SECONDS;
        }
        const remaining = Math.max(0, duration - (Number(this.audio.currentTime) || 0));
        const target = Math.min(AUDIO_PREBUFFER_SECONDS, remaining);
        return target <= 0.25 || this._bufferedAhead() >= target;
    }

    _isCachedSource() {
        return Boolean(this._cacheObjectUrl && this._sourceIndex === 0);
    }

    _hasUserActivation() {
        return typeof navigator !== "undefined"
            && navigator.userActivation
            && navigator.userActivation.isActive === true;
    }

    _restorePlaybackWarmup(playRequestId, force = false) {
        if (!this._playbackWarmup) return;
        if (!force && this._playbackWarmup.playRequestId !== playRequestId) return;
        const warmup = this._playbackWarmup;
        this._playbackWarmup = null;
        const target = warmup.audio || this.audio;
        try {
            target.muted = warmup.muted;
        } catch {}
    }

    _cancelBufferWait() {
        const wait = this._bufferWait;
        if (!wait) return;
        this._bufferWait = null;
        wait.cancelled = true;
        wait.cleanup();
        this._restorePlaybackWarmup(wait.playRequestId, true);
    }

    _playImmediately(loadToken, playRequestId, reason = "buffered") {
        if (
            loadToken !== this._loadToken
            || playRequestId !== this._playRequestId
            || !this._playRequested
            || !this.audio.src
            || this._disposed
        ) {
            return;
        }
        this._requestAudioPlay(reason, loadToken, playRequestId);
    }

    // 200ms ポーリングは使わない。media events / visibilitychange / 1 本の deadline timer で完了する。
    _playWhenBuffered(loadToken, playRequestId, allowActivationWarmup = false) {
        this._cancelBufferWait();
        this._preparePlaybackBuffer();
        if (
            loadToken !== this._loadToken
            || playRequestId !== this._playRequestId
            || !this._playRequested
            || !this.audio.src
            || this._disposed
        ) {
            return;
        }

        if (this._documentHidden() || this._isCachedSource() || this._hasPlaybackBuffer()) {
            this._playImmediately(loadToken, playRequestId, this._documentHidden() ? "hidden" : "buffered");
            return;
        }

        this._setState("buffering");
        const audio = this.audio;
        const wait = {
            loadToken,
            playRequestId,
            audio,
            warmup: false,
            playRejected: false,
            finished: false,
            cancelled: false,
            cleanup: () => {},
            finish: null,
        };

        const finish = (reason) => {
            if (wait.finished || wait.cancelled) return;
            wait.finished = true;
            wait.cleanup();
            if (this._bufferWait === wait) this._bufferWait = null;
            this._restorePlaybackWarmup(playRequestId, true);
            const valid = loadToken === this._loadToken
                && playRequestId === this._playRequestId
                && this._playRequested
                && Boolean(this.audio.src)
                && !this._disposed;
            if (!valid) return;
            if (wait.playRejected || reason === "error" || reason === "abort") return;
            // activation warmup が既に再生中なら、mute を戻すだけで audible playback へ移行できる。
            if (!wait.warmup || audio.paused) {
                this._playImmediately(loadToken, playRequestId, reason);
            }
        };
        wait.finish = finish;

        const listeners = [];
        const add = (target, event, handler) => {
            if (!target || typeof target.addEventListener !== "function") return;
            target.addEventListener(event, handler);
            listeners.push({ target, event, handler });
        };
        const check = () => {
            if (wait.finished || wait.cancelled) return;
            if (this._documentHidden() || this._hasPlaybackBuffer()) finish(this._documentHidden() ? "hidden" : "ready");
        };
        const fail = (event) => finish(event === "abort" ? "abort" : "error");
        for (const event of ["canplay", "canplaythrough", "loadeddata", "progress"]) add(audio, event, check);
        for (const event of ["error", "abort"]) add(audio, event, () => fail(event));
        const doc = typeof document !== "undefined" ? document : null;
        const visibilityHandler = () => {
            if (this._documentHidden()) finish("hidden");
            else check();
        };
        add(doc, "visibilitychange", visibilityHandler);

        let timer = null;
        if (typeof setTimeout === "function") {
            timer = setTimeout(() => finish("deadline"), AUDIO_PREBUFFER_TIMEOUT_MS);
        }
        wait.cleanup = () => {
            for (const entry of listeners.splice(0)) {
                try {
                    entry.target.removeEventListener(entry.event, entry.handler);
                } catch {}
            }
            if (timer !== null && typeof clearTimeout === "function") clearTimeout(timer);
        };
        this._bufferWait = wait;

        if (allowActivationWarmup) {
            wait.warmup = true;
            this._playbackWarmup = {
                muted: audio.muted,
                playRequestId,
                audio,
            };
            try {
                audio.muted = true;
            } catch {}
            this._requestAudioPlay("activation_warmup", loadToken, playRequestId, () => {
                wait.playRejected = true;
                finish("rejected");
            });
        }

        check();
    }

    // ---------- 再生要求 ----------

    _requestAudioPlay(reason, loadToken, playRequestId, onReject = null) {
        if (this._disposed) return null;
        this._resumeVolumeGraph();
        this._diag("audio_play_request", { reason, ...this._trackLogFields(this.current()) });
        let playPromise;
        try {
            playPromise = this.audio.play();
        } catch (error) {
            playPromise = Promise.reject(error);
        }
        if (playPromise && typeof playPromise.then === "function") {
            playPromise.then(
                () => {
                    this._diag("audio_play_resolved", { reason, ...this._trackLogFields(this.current()) });
                },
                (error) => {
                    this._diag("audio_play_reject", { reason, error, ...this._trackLogFields(this.current()) });
                    if (
                        loadToken === this._loadToken
                        && playRequestId === this._playRequestId
                        && this._playRequested
                        && !this._disposed
                        && !["idle", "ended", "error"].includes(this.state)
                    ) {
                        this._setState("interrupted");
                        this._emit("playstate", false);
                    }
                    if (onReject) onReject(error);
                },
            );
            if (typeof playPromise.catch === "function") {
                // then(..., rejection) で処理済みだが、一部の Promise 実装では unhandled 判定を避けるため catch も張る。
                playPromise.catch(() => {});
            }
        }
        return playPromise;
    }

    async _loadCurrent(autoplay) {
        if (autoplay) this._applyVolume();
        this._cancelBufferWait();
        this._restorePlaybackWarmup(this._playRequestId, true);
        const token = ++this._loadToken;
        this._playRequestId += 1;
        const entry = this.currentEntry();
        this._loading = true;
        this._playRequested = Boolean(autoplay);
        try {
            this.audio.pause();
        } catch {}
        this._releaseCachedObjectUrl();
        this._sourceCandidates = [];
        this._sourceIndex = 0;
        this._sourceSizes = [];
        if (!entry) {
            this.audio.removeAttribute("src");
            this._loading = false;
            this._emit("empty", true);
            this._setState("idle");
            return;
        }

        this._setState("resolving");
        let resolved = null;
        try {
            resolved = await this._resolveEntryAsync(entry, "load");
        } catch (error) {
            this._diag("resolve_error", { error, ...this._trackLogFields(entry.track) });
            resolved = { urls: [], sizes: [], cachedUrl: null, cachedFormat: null, fromPrefetch: false };
        }
        if (token !== this._loadToken || this.currentEntry() !== entry || this._disposed) {
            if (resolved.cachedUrl) {
                const release = playerEngineGlobal("releaseCachedAudioSource");
                if (release) release(resolved.cachedUrl);
            }
            return;
        }

        this._releaseCachedObjectUrl(resolved.cachedUrl);
        this._cacheObjectUrl = resolved.cachedUrl;
        this._cacheFormat = resolved.cachedFormat;
        this._sourceCandidates = resolved.urls;
        this._sourceSizes = resolved.sizes;
        this._sourceIndex = 0;
        const shouldPlay = this._playRequested;
        const playRequestId = this._playRequestId;
        const allowActivationWarmup = this._playActivationPending;
        this._playActivationPending = false;
        this.audio.preload = shouldPlay ? "auto" : "metadata";
        this._setState("loading");
        if (this._sourceCandidates.length > 0) {
            this.audio.src = this._sourceCandidates[0] || "";
            try {
                this.audio.load();
            } catch (error) {
                this._diag("media_load_error", { error, ...this._trackLogFields(entry.track) });
            }
        } else {
            this.audio.removeAttribute("src");
        }
        this._loading = false;
        this._emit("trackchange", entry.track);
        if (this._sourceCandidates.length === 0) {
            this._handleTrackFailure("resolve_empty");
        } else if (shouldPlay) {
            this._playWhenBuffered(token, playRequestId, allowActivationWarmup);
        } else {
            this._setState("paused");
        }
        this._schedulePrefetch("load");
    }

    play() {
        if (this._disposed) return;
        this._applyVolume();
        const allowActivationWarmup = this._hasUserActivation();
        if (allowActivationWarmup) this._playActivationPending = true;
        this._userPaused = false;
        this._playRequested = true;
        const playRequestId = ++this._playRequestId;
        if (this.index < 0 && this.queue.length > 0) {
            this.index = 0;
            this._rebuildPlayOrder(this.index);
        }
        if (this.audio.ended) {
            try {
                this.audio.currentTime = 0;
            } catch {}
        }
        if (this._loading) return;
        if (this.current() && !this.audio.src) {
            this._loadCurrent(true);
            return;
        }
        this._playActivationPending = false;
        if (this.state === "ended" && this.repeatMode === "off" && this._peekNextIndex() === null) {
            this._setState("buffering");
        }
        this._playWhenBuffered(this._loadToken, playRequestId, allowActivationWarmup);
    }

    pause() {
        this._cancelBufferWait();
        this._restorePlaybackWarmup(this._playRequestId, true);
        this._userPaused = true;
        this._playRequested = false;
        this._playActivationPending = false;
        this._playRequestId += 1;
        try {
            this.audio.pause();
        } catch {}
        if (this.state !== "idle" && this.state !== "ended") this._setState("paused");
    }

    toggle() {
        if (this.audio.paused) this.play();
        else this.pause();
    }

    get isPlaying() {
        return !this.audio.paused && !this.audio.ended;
    }

    // ---------- ended / 自動進行 ----------

    _onAudioEnded() {
        const entry = this.currentEntry();
        const token = ++this._endedEventToken;
        this._diag("ended", {
            autoAdvance: this.autoAdvance,
            repeatMode: this.repeatMode,
            hidden: this._documentHidden(),
            ...(entry ? this._trackLogFields(entry.track) : { index: this.index }),
        });
        let handled = false;
        if (entry && this.autoAdvance && this._playRequested && !this._userPaused && !this._disposed) {
            handled = this._advanceAfterEndedInternal();
        } else {
            this._cancelBufferWait();
            this._setState("ended");
        }
        if (handled) this._endedAutoHandledToken = token;
        this._emittingEndedToken = token;
        try {
            this._emit("ended", entry ? entry.track : null);
        } finally {
            this._emittingEndedToken = 0;
        }
    }

    _advanceAfterEndedInternal() {
        if (this.repeatMode === "track") {
            const playRequestId = ++this._playRequestId;
            this._setState("transitioning");
            try {
                this.audio.currentTime = 0;
            } catch {}
            this._diag("auto_advance", { reason: "repeat_track", index: this.index });
            this._setState("buffering");
            this._requestAudioPlay("repeat_track", this._loadToken, playRequestId);
            this._schedulePrefetch("repeat_track");
            return true;
        }
        const step = this._computeNextStep(true);
        if (!step) {
            this._finishQueue();
            return true;
        }
        return this._transitionToIndexSync(step, "ended");
    }

    // 後方互換用。エンジンが ended を既に自律処理済みの場合は二重進行しない。
    advanceAfterEnded() {
        if (this._emittingEndedToken && this._endedAutoHandledToken === this._emittingEndedToken) return true;
        if (this.repeatMode === "track") {
            this.audio.currentTime = 0;
            this.play();
            return true;
        }
        return this.next(true);
    }

    // ended の同期クリティカルパス。audio.pause()・await・timer を挟まず src を差し替えて play() する。
    _transitionToIndexSync(step, reason) {
        if (!step || this._disposed) return false;
        const previousIndex = this.index;
        const previousTrack = this.current();
        if (step.order) this.playOrder = step.order;
        this.index = step.index;
        this._setState("transitioning");
        this._cancelBufferWait();
        this._restorePlaybackWarmup(this._playRequestId, true);
        const token = ++this._loadToken;
        const playRequestId = ++this._playRequestId;
        const entry = this.currentEntry();
        if (!entry) return false;
        this._loading = false;
        this._playRequested = true;

        const resolved = this._resolveEntrySync(entry, reason);
        this._releaseCachedObjectUrl(resolved.cachedUrl);
        this._cacheObjectUrl = resolved.cachedUrl;
        this._cacheFormat = resolved.cachedFormat;
        this._sourceCandidates = resolved.urls;
        this._sourceSizes = resolved.sizes;
        this._sourceIndex = 0;
        if (this._sourceCandidates.length === 0) {
            this._emit("trackchange", entry.track);
            this._handleTrackFailure("resolve_empty");
            return true;
        }

        this.audio.preload = "auto";
        this.audio.src = this._sourceCandidates[0] || "";
        // スマートフォンのロック画面では ended 後に src を差し替えただけでは
        // メディア要素の読み込み再開が次タスクへ回され、画面解除まで再生が
        // 始まらないことがある。同期スタック内で load() を明示的に呼び出す。
        try {
            this.audio.load();
        } catch (error) {
            this._diag("media_load_error", { error, ...this._trackLogFields(entry.track) });
        }
        this._setState("buffering");
        this._requestAudioPlay(reason, token, playRequestId);
        this._emit("trackchange", entry.track);
        this._diag("auto_advance", {
            reason,
            fromIndex: previousIndex,
            toIndex: this.index,
            hidden: this._documentHidden(),
            prefetched: Boolean(resolved.fromPrefetch),
            ...this._trackLogFields(entry.track),
        });
        this._schedulePrefetch(reason);
        if (previousTrack && previousTrack !== entry.track) {
            // 診断上の追跡用。再生制御には使わない。
            this._diag("source_switch", { reason, fromTrackId: previousTrack.id ?? null, toTrackId: entry.track.id ?? null });
        }
        return true;
    }

    _finishQueue() {
        this._cancelBufferWait();
        if (!this.audio.ended) {
            try {
                this.audio.pause();
            } catch {}
        }
        this._setState("ended");
        this._emit("queueend", this.currentEntry());
    }

    next(fromEnd = false) {
        if (this.queue.length === 0) return false;
        const step = this._computeNextStep(fromEnd);
        if (!step) {
            if (fromEnd) this._finishQueue();
            return false;
        }
        if (step.order) this.playOrder = step.order;
        this.index = step.index;
        this._updateNextCycleOrder();
        this._userPaused = false;
        if (this._hasUserActivation()) this._playActivationPending = true;
        if (this._documentHidden()) {
            // ロック画面からの操作でも開始できるよう、非表示時は同期遷移を使う。
            this._playActivationPending = false;
            return this._transitionToIndexSync({ index: this.index, order: null }, "next");
        }
        this._loadCurrent(true);
        return true;
    }

    // ---------- メディアイベント ----------

    _onAudioPlay() {
        this._diag("play", { state: this.state, ...this._trackLogFields(this.current()) });
        this._emit("playstate", true);
        this._resumeVolumeGraph();
        if (!["ended", "error", "idle"].includes(this.state)) this._setState("playing");
    }

    _onAudioPlaying() {
        this._diag("playing", { ...this._trackLogFields(this.current()) });
        if (this.audio.error || this.state === "error" || this._errorAdvanceScheduledKey === this._errorKey()) return;
        this._consecutiveErrors = 0;
        this._errorCountedKey = null;
        this._errorAdvanceScheduledKey = null;
        this._setState("playing");
    }

    _onAudioPause() {
        this._diag("pause", {
            playRequested: this._playRequested,
            userPaused: this._userPaused,
            ...this._trackLogFields(this.current()),
        });
        this._emit("playstate", false);
        if (this.audio.ended || ["ended", "error", "idle", "transitioning", "resolving", "loading", "buffering"].includes(this.state)) return;
        if (this._playRequested && !this._userPaused) this._setState("interrupted");
        else if (!this._playRequested || this._userPaused) this._setState("paused");
    }

    _onAudioError() {
        const source = this._sourceCandidates[this._sourceIndex] || "";
        this._diag("media_error", {
            sourceIndex: this._sourceIndex,
            sourceCount: this._sourceCandidates.length,
            code: this.audio.error && this.audio.error.code !== undefined ? this.audio.error.code : null,
            url: source,
            ...this._trackLogFields(this.current()),
        });
        this._handleSourceError();
    }

    _onAudioBufferingEvent(event) {
        this._diag(event, {
            readyState: this.audio.readyState,
            ...this._trackLogFields(this.current()),
        });
        if ((event === "waiting" || event === "stalled") && this._playRequested && this.state === "playing") {
            this._setState("interrupted");
        }
    }

    // ---------- ソースエラーと自律スキップ ----------

    _handleSourceError() {
        if (this._disposed || this._sourceCandidates.length === 0 || this.state === "idle") return;
        if (this._sourceIndex + 1 < this._sourceCandidates.length) {
            this._cancelBufferWait();
            if (this._sourceIndex === 0 && this._cacheObjectUrl) this._releaseCachedObjectUrl();
            this._sourceIndex += 1;
            const nextSource = this._sourceCandidates[this._sourceIndex];
            this._diag("source_switch", {
                reason: "media_error",
                sourceIndex: this._sourceIndex,
                ...this._trackLogFields(this.current()),
            });
            this.audio.src = nextSource;
            try {
                this.audio.load();
            } catch (error) {
                this._diag("media_load_error", { error, ...this._trackLogFields(this.current()) });
            }
            const playRequestId = ++this._playRequestId;
            if (this._playRequested) {
                this._setState("buffering");
                this._playWhenBuffered(this._loadToken, playRequestId);
            } else {
                this._setState("paused");
            }
            return;
        }
        this._handleTrackFailure("media_error");
    }

    _errorKey() {
        return `${this._loadToken}:${this.index}`;
    }

    _handleTrackFailure(reason) {
        const entry = this.currentEntry();
        const key = this._errorKey();
        if (this._errorCountedKey !== key) {
            this._consecutiveErrors += 1;
            this._errorCountedKey = key;
        }
        const maxConsecutive = Math.min(Math.max(this.queue.length, 0), 5);
        const autonomous = this.autoAdvance && this._playRequested && this.queue.length > 0;
        this._diag("media_error", {
            reason,
            consecutiveErrors: this._consecutiveErrors,
            maxConsecutive,
            autonomous,
            ...(entry ? this._trackLogFields(entry.track) : { index: this.index }),
        });
        if (!autonomous || this._consecutiveErrors >= maxConsecutive) {
            this._failQueue(reason);
            return;
        }
        if (this._errorAdvanceScheduledKey === key) return;
        this._errorAdvanceScheduledKey = key;
        const token = this._loadToken;
        const advance = () => {
            if (this._errorAdvanceScheduledKey !== key) return;
            this._errorAdvanceScheduledKey = null;
            if (
                this._disposed
                || token !== this._loadToken
                || !this._playRequested
                || !this.autoAdvance
            ) return;
            this._advanceAfterError();
        };
        // 300ms 待ちは廃止する。hidden では同じ同期スタック、visible では microtask。
        if (this._documentHidden()) advance();
        else if (typeof queueMicrotask === "function") queueMicrotask(advance);
        else advance();
    }

    _advanceAfterError() {
        let step;
        if (this.repeatMode === "track") step = { index: this.index, order: null };
        else step = this._computeNextStep(true);
        if (!step) {
            this._failQueue("no_next_after_error");
            return false;
        }
        return this._transitionToIndexSync(step, "error");
    }

    _failQueue(reason) {
        const entry = this.currentEntry();
        this._cancelBufferWait();
        this._playRequested = false;
        this._setState("error");
        const payload = {
            track: entry ? entry.track : null,
            index: this.index,
            reason,
            consecutiveErrors: this._consecutiveErrors,
        };
        this._emit("queueerror", payload);
        if (!(this.autoAdvance && entry)) this._emit("error", entry ? entry.track : null);
    }

    // ---------- キュー操作 ----------

    setShuffle(enabled) {
        this.shuffle = Boolean(enabled);
        this._rebuildPlayOrder(this.index);
        this._emit("shuffle", this.shuffle);
        this._emit("queuechange", this.queue);
        this._schedulePrefetch("shuffle");
    }

    toggleShuffle() {
        this.setShuffle(!this.shuffle);
        return this.shuffle;
    }

    setRepeatMode(mode) {
        if (!["queue", "track", "off"].includes(mode)) return this.repeatMode;
        this.repeatMode = mode;
        this._emit("repeat", this.repeatMode);
        this._schedulePrefetch("repeat");
        return this.repeatMode;
    }

    toggleRepeatMode() {
        const next = { off: "queue", queue: "track", track: "off" }[this.repeatMode];
        return this.setRepeatMode(next);
    }

    prev() {
        if (this.queue.length === 0) return false;
        if (this.audio.currentTime > 3) {
            this.audio.currentTime = 0;
            return true;
        }
        const position = this.playOrder.indexOf(this.index);
        let previousPosition = position - 1;
        if (previousPosition < 0) {
            if (this.repeatMode === "queue") previousPosition = this.playOrder.length - 1;
            else previousPosition = 0;
        }
        this.index = this.playOrder[previousPosition];
        this._updateNextCycleOrder();
        this._userPaused = false;
        if (this._hasUserActivation()) this._playActivationPending = true;
        if (this._documentHidden()) {
            this._playActivationPending = false;
            return this._transitionToIndexSync({ index: this.index, order: null }, "prev");
        }
        this._loadCurrent(true);
        return true;
    }

    playQueueIndex(index) {
        const numericIndex = Number(index);
        if (!Number.isInteger(numericIndex) || numericIndex < 0 || numericIndex >= this.queue.length) return false;
        this.index = numericIndex;
        this._rebuildPlayOrder(this.index);
        this._userPaused = false;
        if (this._hasUserActivation()) this._playActivationPending = true;
        if (this._documentHidden()) {
            this._playActivationPending = false;
            return this._transitionToIndexSync({ index: this.index, order: null }, "play_index");
        }
        this._loadCurrent(true);
        return true;
    }

    playTrackById(trackId) {
        const i = this.queue.findIndex((entry) => entry.track.id === trackId);
        return i >= 0 ? this.playQueueIndex(i) : false;
    }

    removeQueueIndex(index) {
        const numericIndex = Number(index);
        if (!Number.isInteger(numericIndex) || numericIndex < 0 || numericIndex >= this.queue.length) return false;
        const wasCurrent = numericIndex === this.index;
        const shouldPlay = this._playRequested || this.isPlaying;
        this.queue.splice(numericIndex, 1);
        if (this.queue.length === 0) {
            this.clearQueue();
            return true;
        }
        if (numericIndex < this.index) this.index -= 1;
        if (wasCurrent) {
            this.index = Math.min(numericIndex, this.queue.length - 1);
            this._rebuildPlayOrder(this.index);
            this._loadCurrent(shouldPlay);
        } else {
            this._rebuildPlayOrder(this.index);
            this._schedulePrefetch("queue_remove");
        }
        this._emit("queuechange", this.queue);
        return true;
    }

    clearQueue() {
        this._loadToken += 1;
        this._cancelBufferWait();
        this._restorePlaybackWarmup(this._playRequestId, true);
        this._playActivationPending = false;
        this._loading = false;
        this._playRequested = false;
        this._userPaused = false;
        try {
            this.audio.pause();
        } catch {}
        this._releaseCachedObjectUrl();
        this.queue = [];
        this.index = -1;
        this.playOrder = [];
        this._nextCycleOrder = [];
        this.audio.removeAttribute("src");
        this._emit("queuechange", this.queue);
        this._emit("empty", true);
        this._setState("idle");
    }

    seek(fraction) {
        const dur = this.getDuration();
        if (!isFinite(dur) || dur <= 0) return;
        this.audio.currentTime = Math.min(Math.max(fraction, 0), 1) * dur;
    }

    setPosition(seconds) {
        const position = Number(seconds);
        if (!Number.isFinite(position) || position < 0) return false;
        const duration = this.getDuration();
        this.audio.currentTime = duration > 0 ? Math.min(position, duration) : position;
        this._emit("time", this.getPosition());
        return true;
    }

    getPosition() {
        return this.audio.currentTime || 0;
    }

    getDuration() {
        return this.audio.duration || 0;
    }

    // ---------- Audio output mode / volume ----------

    // iOS / iPadOS では要素 volume が実効しない。デスクトップでは native volume を常に優先する。
    _supportsElementVolume() {
        if (this._elementVolumeSupported === undefined) {
            const nav = typeof navigator === "undefined" ? {} : navigator;
            if (/iPad|iPhone|iPod/.test(nav.userAgent || "")
                || (nav.platform === "MacIntel" && nav.maxTouchPoints > 1)) {
                this._elementVolumeSupported = false;
                return false;
            }
            try {
                const before = this.audio.volume;
                this.audio.volume = 0.5;
                this._elementVolumeSupported = this.audio.volume === 0.5;
                this.audio.volume = before;
            } catch {
                this._elementVolumeSupported = false;
            }
        }
        return this._elementVolumeSupported;
    }

    get supportsElementVolume() {
        return this._supportsElementVolume();
    }

    get outputMode() {
        return this._outputMode;
    }

    get effectiveOutputMode() {
        if (this._outputMode !== "webaudio") return "native";
        if (this._supportsElementVolume()) return "native";
        return this._audioContextConstructor() ? "webaudio" : "native";
    }

    get playRequested() {
        return this._playRequested;
    }

    get userPaused() {
        return this._userPaused;
    }

    _audioContextConstructor() {
        if (typeof window !== "undefined" && window) {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            if (Ctx) return Ctx;
        }
        const root = typeof globalThis !== "undefined" ? globalThis : null;
        return root ? (root.AudioContext || root.webkitAudioContext || null) : null;
    }

    _ensureVolumeGraph() {
        if (this.effectiveOutputMode !== "webaudio") return null;
        if (this._volumeGraph && this._volumeGraph.audio === this.audio) return this._volumeGraph;
        if (this._volumeGraph) this._closeVolumeGraph();
        const Ctx = this._audioContextConstructor();
        if (!Ctx) {
            this._volumeGraph = null;
            return null;
        }
        try {
            const ctx = new Ctx();
            const source = ctx.createMediaElementSource(this.audio);
            const gain = ctx.createGain();
            gain.gain.value = this._muted ? 0 : this._volume;
            source.connect(gain);
            gain.connect(ctx.destination);
            const stateHandler = () => {
                this._diag("audiocontext_state", { state: ctx.state, outputMode: this.effectiveOutputMode });
            };
            if (typeof ctx.addEventListener === "function") {
                ctx.addEventListener("statechange", stateHandler);
            } else {
                try {
                    ctx.onstatechange = stateHandler;
                } catch {}
            }
            this._volumeGraph = { ctx, source, gain, stateHandler, audio: this.audio };
            this._diag("audiocontext_state", { state: ctx.state, outputMode: "webaudio" });
        } catch (error) {
            this._diag("audiocontext_state", { state: "error", error });
            this._volumeGraph = null;
        }
        return this._volumeGraph;
    }

    _closeVolumeGraph() {
        const graph = this._volumeGraph;
        if (!graph) return;
        this._volumeGraph = null;
        const { ctx, source, gain, stateHandler } = graph;
        try {
            if (typeof ctx.removeEventListener === "function") ctx.removeEventListener("statechange", stateHandler);
            else if (ctx.onstatechange === stateHandler) ctx.onstatechange = null;
        } catch {}
        try {
            if (source && typeof source.disconnect === "function") source.disconnect();
        } catch {}
        try {
            if (gain && typeof gain.disconnect === "function") gain.disconnect();
        } catch {}
        try {
            if (ctx && typeof ctx.close === "function" && ctx.state !== "closed") {
                const closed = ctx.close();
                if (closed && typeof closed.catch === "function") closed.catch(() => {});
            }
        } catch {}
    }

    _resumeVolumeGraph() {
        const graph = this._volumeGraph;
        if (!graph || !graph.ctx) return;
        if (graph.ctx.state === "suspended" || graph.ctx.state === "interrupted") {
            try {
                const resumed = graph.ctx.resume();
                if (resumed && typeof resumed.catch === "function") resumed.catch(() => {});
            } catch {}
        }
    }

    _applyVolume() {
        const level = this._muted ? 0 : this._volume;
        const graph = this._ensureVolumeGraph();
        try {
            this.audio.muted = this._muted;
        } catch {}
        if (graph) {
            // graph 経路では要素側を最大に保ち、volume を gain で反映する。
            try {
                this.audio.volume = 1;
            } catch {}
            graph.gain.gain.value = level;
            this._resumeVolumeGraph();
        } else {
            try {
                this.audio.volume = level;
            } catch {}
        }
    }

    _detachAudioElement(audio) {
        if (!audio || typeof audio.removeEventListener !== "function") return;
        for (const event of this._audioEventNames) {
            try {
                audio.removeEventListener(event, this._audioEventHandlers[event]);
            } catch {}
        }
    }

    _attachAudioElement(audio) {
        if (!audio || typeof audio.addEventListener !== "function") return;
        for (const event of this._audioEventNames) {
            audio.addEventListener(event, this._audioEventHandlers[event]);
        }
    }

    _createAudioElement() {
        const AudioCtor = playerEngineAudioConstructor();
        if (!AudioCtor) throw new Error("PlayerEngine requires Audio");
        const audio = new AudioCtor();
        // Worker の署名付き URL へのリダイレクトも Web Audio で扱えるよう、
        // src を設定する前に CORS モードにする。同一 origin の認証 Cookie は維持する。
        audio.crossOrigin = "anonymous";
        audio.preload = "metadata";
        return audio;
    }

    // createMediaElementSource 済みの要素は direct output へ戻せないブラウザがあるため、
    // native 復帰時は新しい HTMLAudioElement へ状態ごと引っ越す。
    _swapToNativeAudioElement() {
        const oldAudio = this.audio;
        const snapshot = {
            src: oldAudio.currentSrc || oldAudio.src || this._sourceCandidates[this._sourceIndex] || "",
            currentTime: Number(oldAudio.currentTime) || 0,
            muted: Boolean(oldAudio.muted),
            playbackRate: Number(oldAudio.playbackRate) || 1,
            wasPlaying: !oldAudio.paused && !oldAudio.ended,
        };
        this._cancelBufferWait();
        this._closeVolumeGraph();
        this._detachAudioElement(oldAudio);
        try {
            oldAudio.pause();
        } catch {}

        const fresh = this._createAudioElement();
        this.audio = fresh;
        this._attachAudioElement(fresh);
        try {
            fresh.playbackRate = snapshot.playbackRate;
        } catch {}
        if (snapshot.src) {
            fresh.preload = "auto";
            fresh.src = snapshot.src;
            try {
                fresh.currentTime = snapshot.currentTime;
            } catch {
                const restoreTime = () => {
                    try {
                        fresh.currentTime = snapshot.currentTime;
                    } catch {}
                    try {
                        fresh.removeEventListener("loadedmetadata", restoreTime);
                    } catch {}
                };
                if (typeof fresh.addEventListener === "function") fresh.addEventListener("loadedmetadata", restoreTime);
            }
        }
        fresh.muted = snapshot.muted;
        this._applyVolume();
        if (snapshot.wasPlaying || (this._playRequested && !this._userPaused)) {
            const playRequestId = ++this._playRequestId;
            this._requestAudioPlay("output_mode_change", this._loadToken, playRequestId);
        }
    }

    setOutputMode(mode) {
        if (!["native", "webaudio"].includes(mode)) return this.effectiveOutputMode;
        const previousOutputMode = this._outputMode;
        const previousEffectiveOutputMode = this.effectiveOutputMode;
        if (previousOutputMode === mode) return this.effectiveOutputMode;
        this._outputMode = mode;
        const effective = this.effectiveOutputMode;
        if (effective === "webaudio") {
            this._ensureVolumeGraph();
            this._applyVolume();
        } else if (this._volumeGraph) {
            this._swapToNativeAudioElement();
        } else {
            this._applyVolume();
        }
        const payload = {
            outputMode: this._outputMode,
            effectiveOutputMode: this.effectiveOutputMode,
            previousOutputMode,
            previousEffectiveOutputMode,
        };
        this._diag("output_mode_change", payload);
        this._emit("outputmodechange", payload);
        return this.effectiveOutputMode;
    }

    setVolume(v) {
        this._volume = Math.min(Math.max(Number(v) || 0, 0), 1);
        this._applyVolume();
    }

    get volume() {
        return this._volume;
    }

    get muted() {
        return this._muted;
    }

    toggleMute() {
        this._muted = !this._muted;
        this._applyVolume();
        return this._muted;
    }

    // ---------- ページライフサイクル ----------

    _documentHidden() {
        try {
            if (typeof document === "undefined" || !document) return false;
            if (typeof document.hidden === "boolean") return document.hidden;
            if (typeof document.visibilityState === "string") return document.visibilityState !== "visible";
        } catch {}
        return false;
    }

    _addLifecycleListener(target, event, handler) {
        if (!target || typeof target.addEventListener !== "function") return;
        try {
            target.addEventListener(event, handler);
            this._lifecycleListeners.push({ target, event, handler });
        } catch {}
    }

    _bindPageLifecycle() {
        const doc = typeof document !== "undefined" ? document : null;
        const win = typeof window !== "undefined" ? window : null;
        this._addLifecycleListener(doc, "visibilitychange", () => this._onVisibilityChange());
        this._addLifecycleListener(win, "pagehide", () => this._diag("pagehide", { state: this.state, index: this.index }));
        this._addLifecycleListener(win, "pageshow", () => {
            this._diag("pageshow", { state: this.state, index: this.index });
            this._resumeAfterVisibilityIfAllowed("pageshow");
        });
    }

    _onVisibilityChange() {
        const hidden = this._documentHidden();
        this._diag("visibilitychange", { hidden, state: this.state, playRequested: this._playRequested });
        if (hidden) {
            // バッファ待ち中に画面が消えた場合は、タイマー停止に引っかからず即時 play() する。
            if (this._bufferWait && typeof this._bufferWait.finish === "function") this._bufferWait.finish("hidden");
            return;
        }
        this._resumeAfterVisibilityIfAllowed("visibilitychange");
    }

    _resumeAfterVisibilityIfAllowed(reason) {
        if (
            this._userPaused
            || !this._playRequested
            || this.state === "ended"
            || this.state === "idle"
            || this.state === "error"
            || this._disposed
        ) {
            return;
        }
        this._resumeVolumeGraph();
        if (!this.audio.paused || this._bufferWait) return;
        if (!["interrupted", "paused", "playing", "buffering"].includes(this.state)) return;
        const playRequestId = ++this._playRequestId;
        this._requestAudioPlay(reason, this._loadToken, playRequestId);
    }

    // ---------- 破棄 ----------

    dispose() {
        if (this._disposed) return;
        this._disposed = true;
        this._cancelBufferWait();
        for (const entry of this._lifecycleListeners.splice(0)) {
            try {
                entry.target.removeEventListener(entry.event, entry.handler);
            } catch {}
        }
        this._detachAudioElement(this.audio);
        try {
            this.audio.pause();
        } catch {}
        try {
            this.audio.removeAttribute("src");
        } catch {}
        this._releaseCachedObjectUrl();
        this._closeVolumeGraph();
        if (this.prefetchManager && typeof this.prefetchManager.dispose === "function") {
            try {
                this.prefetchManager.dispose();
            } catch {}
        }
        this.listeners = {};
        this._diag("dispose", {});
    }
}
