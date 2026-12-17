const AUDIO_PREBUFFER_SECONDS = 3;
const AUDIO_PREBUFFER_TIMEOUT_MS = 15_000;
// 次曲開始直後に再生位置が実際に進んだかを検証する窓。
// ロック画面では一時停止イベントが届いてもタイマーが遅延し得るため、
// タイマーだけでなく timeupdate / pause / waiting などのメディアイベントからも検証する。
const AUDIO_START_VERIFY_MS = 1_500;
const AUDIO_START_FAILURE_WINDOW_MS = 4_000;
const AUDIO_PROGRESS_STALE_MS = 1_000;
const AUDIO_RECOVERY_MAX_ATTEMPTS = 3;
const AUDIO_RECOVERY_BACKOFF_MS = [200, 600, 1_200];
const AUDIO_PROGRESS_EPSILON_SECONDS = 0.05;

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
        this._playbackGuard = null;
        this._recoveryPending = null;
        this._recoveryAttempts = 0;
        this._externalInterruption = false;
        this._recoveryReload = null;
        // 曲を変更したら _loadToken が変わるため、別の曲には復帰予約を引き継がない。
        this._heldSourceLoad = null;
        this._retrySourceLoad = null;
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
            timeupdate: () => {
                this._observePlaybackProgress();
                this._emit("time", this.getPosition());
            },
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
            volumechange: () => this._onAudioVolumeChange(),
            seeking: () => this._diagMedia("seeking", "media_event"),
            seeked: () => this._diagMedia("seeked", "media_event"),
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

    // 再生制御の診断用スナップショット。実ブラウザの MediaSession.playbackState は
    // 読み出すと内部状態に触れる実装があるため、取得失敗は null に倒す。
    _mediaSnapshot(audio = this.audio) {
        const target = audio || {};
        let buffered = [];
        try {
            const ranges = target.buffered;
            const length = ranges && Number.isFinite(Number(ranges.length)) ? Math.min(Number(ranges.length), 8) : 0;
            for (let i = 0; i < length; i += 1) {
                const start = Number(ranges.start(i));
                const end = Number(ranges.end(i));
                // PlaybackDiagnostics の detail は深さ制限があるため、区間はプリミティブな
                // 文字列で保持して実環境のログでも欠落させない。
                if (Number.isFinite(start) && Number.isFinite(end)) buffered.push(`${start}-${end}`);
            }
        } catch {
            buffered = [];
        }
        let mediaSessionPlaybackState = null;
        try {
            if (typeof navigator !== "undefined" && navigator && navigator.mediaSession) {
                const value = navigator.mediaSession.playbackState;
                if (typeof value === "string") mediaSessionPlaybackState = value;
            }
        } catch {}
        let visibilityState = null;
        try {
            if (typeof document !== "undefined" && document) {
                visibilityState = typeof document.visibilityState === "string"
                    ? document.visibilityState
                    : (typeof document.hidden === "boolean" ? (document.hidden ? "hidden" : "visible") : null);
            }
        } catch {}
        const source = String(target.currentSrc || target.src || "");
        const sourceKind = this._cacheObjectUrl && source === this._cacheObjectUrl
            ? "blob"
            : (source.startsWith("blob:") ? "blob" : (source ? "network" : "none"));
        let muted = null;
        let volume = null;
        let playbackRate = null;
        try {
            if (typeof target.muted === "boolean") muted = target.muted;
        } catch {}
        try {
            const value = Number(target.volume);
            if (Number.isFinite(value)) volume = value;
        } catch {}
        try {
            const value = Number(target.playbackRate);
            if (Number.isFinite(value)) playbackRate = value;
        } catch {}
        return {
            currentTime: Number.isFinite(Number(target.currentTime)) ? Number(target.currentTime) : null,
            paused: typeof target.paused === "boolean" ? target.paused : null,
            ended: typeof target.ended === "boolean" ? target.ended : null,
            readyState: Number.isFinite(Number(target.readyState)) ? Number(target.readyState) : null,
            networkState: Number.isFinite(Number(target.networkState)) ? Number(target.networkState) : null,
            buffered,
            muted,
            volume,
            playbackRate,
            sourceKind,
            mediaSessionPlaybackState,
            visibilityState,
        };
    }

    _diagMedia(event, reason, extra = {}) {
        const fields = {
            state: this.state,
            playRequested: this._playRequested,
            ...this._trackLogFields(this.current()),
            detail: {
                reason,
                userPaused: this._userPaused,
                externalInterruption: this._externalInterruption,
                media: this._mediaSnapshot(),
                ...extra,
            },
        };
        this._diag(event, fields);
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
        this._diagMedia("queue_load_request", "loadQueue", { startIndex });
        this._cancelBufferWait();
        this._restorePlaybackWarmup(this._playRequestId, true);
        this._playActivationPending = false;
        this._resetPlaybackRecovery({ resetBudget: true, clearExternal: true });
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
            queueIndex: this.index,
        };
    }

    // 同期クリティカルパス専用の解決。HTTP / IndexedDB / timer を一切待たない。
    _resolveEntrySync(entry, reason = "sync", options = {}) {
        const track = entry && entry.track;
        if (!track) {
            return {
                urls: [], sizes: [], cachedUrl: null, cachedFormat: null,
                fromPrefetch: false, audioBodyReady: false, fromPlayabilityCache: false,
            };
        }
        const manager = this.prefetchManager;
        const consumePrefetch = options.consumePrefetch !== false;
        if (consumePrefetch && manager && typeof manager.takeResolved === "function") {
            try {
                const resolved = manager.takeResolved(entry);
                if (resolved && Array.isArray(resolved.urls)) {
                    // 再生可否メタデータだけが先読み済みでも prefetch_hit にすると、
                    // 音声本体のバッファ確保完了と区別できない。
                    const audioBodyReady = Boolean(resolved.cachedUrl);
                    this._diag(audioBodyReady ? "prefetch_hit" : "prefetch_metadata_hit", {
                        reason,
                        urlCount: resolved.urls.length,
                        cached: audioBodyReady,
                        audioBodyReady,
                        ...this._trackLogFields(track),
                    });
                    return {
                        urls: [...resolved.urls],
                        sizes: Array.isArray(resolved.sizes) ? [...resolved.sizes] : [],
                        cachedUrl: resolved.cachedUrl || null,
                        cachedFormat: resolved.cachedFormat || null,
                        fromPrefetch: Boolean(resolved.fromPrefetch || audioBodyReady),
                        audioBodyReady,
                        fromPlayabilityCache: Boolean(resolved.fromPlayabilityCache),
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
            audioBodyReady: false,
            fromPlayabilityCache: Boolean(selection.fromPlayabilityCache),
        };
    }

    async _resolveEntryAsync(entry, reason = "load") {
        const track = entry && entry.track;
        if (!track) {
            return {
                urls: [], sizes: [], cachedUrl: null, cachedFormat: null,
                fromPrefetch: false, audioBodyReady: false, fromPlayabilityCache: false,
            };
        }
        this._diag("resolve_start", { reason, hidden: this._documentHidden(), ...this._trackLogFields(track) });

        const manager = this.prefetchManager;
        if (manager && typeof manager.takeResolved === "function") {
            try {
                const resolved = manager.takeResolved(entry);
                if (resolved && Array.isArray(resolved.urls) && resolved.urls.length > 0) {
                    const audioBodyReady = Boolean(resolved.cachedUrl);
                    this._diag(audioBodyReady ? "prefetch_hit" : "prefetch_metadata_hit", {
                        reason,
                        urlCount: resolved.urls.length,
                        cached: audioBodyReady,
                        audioBodyReady,
                        ...this._trackLogFields(track),
                    });
                    this._diag("resolve_success", { reason, sync: true, prefetch: true, ...this._trackLogFields(track) });
                    return {
                        urls: [...resolved.urls],
                        sizes: Array.isArray(resolved.sizes) ? [...resolved.sizes] : [],
                        cachedUrl: resolved.cachedUrl || null,
                        cachedFormat: resolved.cachedFormat || null,
                        fromPrefetch: true,
                        audioBodyReady,
                        fromPlayabilityCache: Boolean(resolved.fromPlayabilityCache),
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
        this._releaseObjectUrl(this._cacheObjectUrl);
        this._cacheObjectUrl = null;
        this._cacheFormat = null;
    }

    _releaseObjectUrl(url) {
        if (!url) return;
        const release = playerEngineGlobal("releaseCachedAudioSource");
        if (!release) return;
        try {
            release(url);
        } catch (error) {
            this._diag("blob_release_error", { error });
        }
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

    // ---------- 次曲の先読みデータ ----------

    // 次曲は同じ HTMLAudioElement のまま src/load/play で切り替える。モバイル PWA では
    // ロック画面中に別の Audio 要素へ交代すると、currentTime と play() は成功しても
    // OS の音声出力セッションを引き継げず無音になる。音声本体の Blob 先読みは
    // prefetchManager 側で行い、再生要素はユーザー操作で開始した単一要素を維持する。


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

    _armPlaybackGuard(loadToken, playRequestId) {
        this._disarmPlaybackGuard();
        const audio = this.audio;
        const guard = {
            loadToken,
            playRequestId,
            audio,
            anchor: Number(audio.currentTime) || 0,
            startedAt: Date.now(),
            timer: null,
            progressed: false,
            lastPosition: Number(audio.currentTime) || 0,
            lastProgressAt: 0,
        };
        this._playbackGuard = guard;
        if (!this._documentHidden()) return;
        const arm = () => {
            if (this._playbackGuard === guard) this._ensurePlaybackGuardTimer(guard);
        };
        if (typeof queueMicrotask === "function") queueMicrotask(arm);
        else arm();
    }

    _disarmPlaybackGuard() {
        const guard = this._playbackGuard;
        if (!guard) return;
        this._playbackGuard = null;
        if (guard.timer !== null) {
            try {
                if (typeof clearTimeout === "function") clearTimeout(guard.timer);
            } catch {}
            guard.timer = null;
        }
    }

    _ensurePlaybackGuardTimer(guard = this._playbackGuard) {
        if (!guard || this._playbackGuard !== guard || guard.timer !== null) return;
        if (!this._documentHidden() || typeof setTimeout !== "function") return;
        try {
            guard.timer = setTimeout(() => {
                guard.timer = null;
                if (this._playbackGuard === guard) this._checkPlaybackGuard("watchdog");
            }, AUDIO_START_VERIFY_MS);
        } catch {
            guard.timer = null;
        }
    }

    _playbackGuardIsCurrent(guard) {
        return Boolean(
            guard
            && this._playbackGuard === guard
            && guard.loadToken === this._loadToken
            && guard.audio === this.audio
            && this._playRequested
            && !this._userPaused
            && !this._externalInterruption
            && !this._disposed
            && !["idle", "ended", "error", "resolving", "loading", "transitioning"].includes(this.state)
        );
    }

    _playbackContextRunning() {
        const graph = this._volumeGraph;
        if (!graph || !graph.ctx) return true;
        if (this.effectiveOutputMode !== "webaudio") return true;
        const state = graph.ctx.state;
        return typeof state !== "string" || state === "running";
    }

    _observePlaybackProgress() {
        const guard = this._playbackGuard;
        if (!guard) return;
        if (!this._playbackGuardIsCurrent(guard)) {
            if (this._playbackGuard === guard) this._disarmPlaybackGuard();
            return;
        }
        const audio = guard.audio;
        if (audio.paused || audio.ended) return;
        const position = Number(audio.currentTime) || 0;
        if (position - guard.lastPosition <= AUDIO_PROGRESS_EPSILON_SECONDS) return;
        guard.lastPosition = position;
        guard.lastProgressAt = Date.now();
        guard.progressed = true;
        const elapsed = Date.now() - guard.startedAt;
        if (!this._documentHidden() || (elapsed >= AUDIO_START_VERIFY_MS && this._playbackContextRunning())) {
            this._diag("playback_progress_observed", {
                ...this._trackLogFields(this.current()),
                detail: { elapsedMs: elapsed, trigger: "progress", audibleOutputConfirmed: false, media: this._mediaSnapshot(audio) },
            });
            this._disarmPlaybackGuard();
        }
    }

    _checkPlaybackGuard(trigger = "watchdog") {
        const guard = this._playbackGuard;
        if (!guard) return;
        if (!this._playbackGuardIsCurrent(guard)) {
            if (this._playbackGuard === guard) this._disarmPlaybackGuard();
            return;
        }
        const audio = guard.audio;
        const position = Number(audio.currentTime) || 0;
        const now = Date.now();
        const advanced = position - guard.lastPosition > AUDIO_PROGRESS_EPSILON_SECONDS;
        if (!audio.paused && !audio.ended && advanced) {
            guard.lastPosition = position;
            guard.lastProgressAt = now;
            guard.progressed = true;
        }
        const elapsed = now - guard.startedAt;
        const progressRecent = guard.progressed && (now - guard.lastProgressAt) <= AUDIO_PROGRESS_STALE_MS;
        if (trigger === "progress") {
            if (progressRecent && !this._documentHidden()) this._disarmPlaybackGuard();
            return;
        }
        if (progressRecent && !audio.paused && !audio.ended && this._playbackContextRunning()) {
            this._diag("playback_progress_observed", {
                ...this._trackLogFields(this.current()),
                detail: { elapsedMs: elapsed, trigger, audibleOutputConfirmed: false, media: this._mediaSnapshot(audio) },
            });
            this._disarmPlaybackGuard();
            return;
        }
        let reason = "no_progress";
        if (audio.paused) reason = "paused_before_progress";
        else if (!this._playbackContextRunning()) reason = "audio_context";
        this._diag("playback_verify_failed", {
            ...this._trackLogFields(this.current()),
            detail: {
                trigger,
                reason,
                elapsedMs: elapsed,
                anchor: guard.anchor,
                progressed: guard.progressed,
                media: this._mediaSnapshot(audio),
            },
        });
        this._schedulePlaybackRecovery(reason, { immediate: true });
    }

    _cancelPendingPlaybackRecovery() {
        const pending = this._recoveryPending;
        if (!pending) return;
        this._recoveryPending = null;
        pending.cancelled = true;
        if (pending.timer !== null) {
            try {
                if (typeof clearTimeout === "function") clearTimeout(pending.timer);
            } catch {}
            pending.timer = null;
        }
    }

    _resetPlaybackRecovery(options = {}) {
        this._cancelPendingPlaybackRecovery();
        this._disarmPlaybackGuard();
        this._recoveryReload = null;
        if (options.resetBudget === true) {
            this._recoveryAttempts = 0;
            this._recoveryExhaustedNotified = false;
        }
        if (options.clearExternal === true) this._externalInterruption = false;
    }

    _recoveryEligibleState() {
        return ["playing", "buffering", "interrupted"].includes(this.state);
    }

    _schedulePlaybackRecovery(reason, options = {}) {
        if (
            this._disposed
            || !this._playRequested
            || this._userPaused
            || this._externalInterruption
            || !this._documentHidden()
            || !this._recoveryEligibleState()
            || !this.audio.src
            || this.audio.ended
        ) {
            return false;
        }
        if (this._recoveryPending) return false;
        if (this._recoveryAttempts >= AUDIO_RECOVERY_MAX_ATTEMPTS) {
            if (!this._recoveryExhaustedNotified) {
                this._recoveryExhaustedNotified = true;
                this._diagMedia("playback_recovery_exhausted", reason, {
                    attempts: this._recoveryAttempts,
                    maxAttempts: AUDIO_RECOVERY_MAX_ATTEMPTS,
                });
            }
            this._disarmPlaybackGuard();
            this._recoveryReload = null;
            if (this.state === "playing" || this.state === "buffering") this._setState("interrupted");
            this._emit("playstate", false);
            return false;
        }
        const attempts = this._recoveryAttempts;
        let delay;
        if (Number.isFinite(Number(options.delayMs))) delay = Math.max(0, Number(options.delayMs));
        else if (options.immediate === true && attempts === 0) delay = 0;
        else delay = AUDIO_RECOVERY_BACKOFF_MS[Math.min(Math.max(attempts - 1, 0), AUDIO_RECOVERY_BACKOFF_MS.length - 1)];
        const pending = {
            loadToken: this._loadToken,
            reason,
            timer: null,
            cancelled: false,
        };
        this._recoveryPending = pending;
        const run = () => {
            if (pending.cancelled || this._recoveryPending !== pending) return;
            this._recoveryPending = null;
            pending.timer = null;
            this._attemptPlaybackRecovery(reason, pending.loadToken);
        };
        if (delay === 0 && typeof queueMicrotask === "function") {
            queueMicrotask(run);
        } else if (typeof setTimeout === "function") {
            pending.timer = setTimeout(run, delay);
        } else {
            run();
        }
        this._diagMedia("playback_recovery_scheduled", reason, {
            attempt: attempts + 1,
            maxAttempts: AUDIO_RECOVERY_MAX_ATTEMPTS,
            delayMs: delay,
        });
        return true;
    }

    _reloadMediaForRecovery(reason) {
        const audio = this.audio;
        const position = Math.max(0, Number(audio.currentTime) || 0);
        this._recoveryReload = { audio, loadToken: this._loadToken };
        this._diagMedia("playback_recovery_reload", reason, { resumeAt: position });
        try {
            audio.preload = "auto";
            audio.load();
        } catch (error) {
            this._diag("media_load_error", { reason, error, ...this._trackLogFields(this.current()) });
        }
        if (position > 0.05) {
            if (Number(audio.readyState) >= 1) {
                try {
                    audio.currentTime = position;
                } catch {}
            } else if (typeof audio.addEventListener === "function") {
                const restore = () => {
                    try {
                        audio.currentTime = position;
                    } catch {}
                    try {
                        audio.removeEventListener("loadedmetadata", restore);
                    } catch {}
                };
                try {
                    audio.addEventListener("loadedmetadata", restore);
                } catch {}
            }
        }
    }

    _attemptPlaybackRecovery(reason, expectedLoadToken) {
        if (
            this._disposed
            || expectedLoadToken !== this._loadToken
            || !this._playRequested
            || this._userPaused
            || this._externalInterruption
            || !this._documentHidden()
            || !this._recoveryEligibleState()
            || !this.audio.src
            || this.audio.ended
        ) {
            return false;
        }
        const audio = this.audio;
        if (
            (reason === "waiting" || reason === "stalled")
            && this.state === "playing"
            && !audio.paused
            && !audio.ended
            && this._playbackContextRunning()
        ) {
            this._diagMedia("playback_recovery_skipped", reason, { skip: "already_playing" });
            return false;
        }
        if (this._recoveryAttempts >= AUDIO_RECOVERY_MAX_ATTEMPTS) {
            this._schedulePlaybackRecovery(reason, { immediate: true });
            return false;
        }
        this._recoveryAttempts += 1;
        const attempt = this._recoveryAttempts;
        const previousReason = reason;
        this._diagMedia("playback_recovery_attempt", reason, {
            attempt,
            maxAttempts: AUDIO_RECOVERY_MAX_ATTEMPTS,
            readyState: audio.readyState,
            bufferedAhead: this._bufferedAhead(),
            hasPlaybackBuffer: this._hasPlaybackBuffer(),
            audioContextState: this._volumeGraph?.ctx?.state ?? null,
        });
        this._disarmPlaybackGuard();
        this._resumeVolumeGraph();
        if (previousReason === "no_progress" && !audio.paused && !this.audio.ended) {
            this._reloadMediaForRecovery(previousReason);
        }
        this._setState("buffering");
        const playRequestId = ++this._playRequestId;
        this._requestAudioPlay(`recovery_${reason}`, this._loadToken, playRequestId);
        return true;
    }

    _handleAudioContextStateChange(context, state) {
        if (this._disposed || !this._volumeGraph || this._volumeGraph.ctx !== context) return;
        this._diag("audiocontext_state", { state, outputMode: this.effectiveOutputMode });
        if (state === "running") {
            const pending = this._recoveryPending;
            if (pending && String(pending.reason || "").startsWith("audio_context") && !this.audio.paused) {
                this._cancelPendingPlaybackRecovery();
            }
            if (this._playbackGuard && this._playbackGuard.audio === this.audio) {
                this._observePlaybackProgress();
            }
            return;
        }
        if (state !== "suspended" && state !== "interrupted") return;
        if (!this._playRequested || this._userPaused || this._externalInterruption || !this._documentHidden()) return;
        if (!this._recoveryEligibleState()) return;
        this._schedulePlaybackRecovery(`audio_context_${state}`, {
            immediate: state === "suspended",
            delayMs: state === "interrupted" ? 150 : undefined,
        });
    }

    _requestAudioPlay(reason, loadToken, playRequestId, onReject = null) {
        if (this._disposed) return null;
        if (reason !== "activation_warmup") this._armPlaybackGuard(loadToken, playRequestId);
        this._resumeVolumeGraph();
        const requestTrackId = this.current()?.id ?? null;
        this._diagMedia("audio_play_request", reason, {
            loadToken,
            playRequestId,
            audioBodyReady: this._isCachedSource(),
        });
        let playPromise;
        try {
            playPromise = this.audio.play();
        } catch (error) {
            playPromise = Promise.reject(error);
        }
        if (playPromise && typeof playPromise.then === "function") {
            playPromise.then(
                () => {
                    this._diagMedia("audio_play_resolved", reason, { loadToken, playRequestId, requestTrackId });
                    if (
                        loadToken === this._loadToken
                        && playRequestId === this._playRequestId
                        && this._playRequested
                        && !this._disposed
                        && !this.audio.paused
                        && !this.audio.ended
                        && this.state === "buffering"
                        && this._playbackContextRunning()
                    ) {
                        // 既に再生中の要素へ play() を再要求した場合は playing イベントが
                        // 再発火しない。成功解決後も buffering のまま固着させない。
                        this._setState("playing");
                    }
                },
                (error) => {
                    this._diagMedia("audio_play_reject", reason, {
                        requestTrackId,
                        loadToken,
                        playRequestId,
                        errorName: error && error.name ? String(error.name) : null,
                        errorMessage: error && error.message ? String(error.message) : String(error),
                    });
                    if (
                        loadToken === this._loadToken
                        && playRequestId === this._playRequestId
                        && this._playRequested
                        && !this._disposed
                        && !["idle", "ended", "error"].includes(this.state)
                    ) {
                        this._recoveryReload = null;
                        this._setState("interrupted");
                        this._emit("playstate", false);
                        this._schedulePlaybackRecovery("play_reject", { immediate: true });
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

    async _loadCurrent(autoplay, retrySource = false) {
        if (autoplay) this._applyVolume();
        this._cancelBufferWait();
        this._restorePlaybackWarmup(this._playRequestId, true);
        this._resetPlaybackRecovery({ resetBudget: true, clearExternal: true });
        const token = ++this._loadToken;
        this._retrySourceLoad = retrySource ? token : null;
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
        // 現在曲の解決を待つ間も次曲の本体取得を開始し、ロック画面へ入る前に
        // 次曲 Blob の先読みを進めておく。
        this._schedulePrefetch("load_start");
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
        this._diagMedia("play_command", "play");
        this._resetPlaybackRecovery({ resetBudget: true, clearExternal: true });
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
        // 再生不能な src が残っていても、明示的な再生は同じ曲の再解決から始める。
        if (this.current() && (this.state === "error" || this.audio.error || this._heldSourceLoad === this._loadToken)) {
            this._diagMedia("source_retry", "explicit_play");
            this._loadCurrent(true, true);
            return;
        }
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
        this._resetPlaybackRecovery({ resetBudget: true, clearExternal: true });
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
        this._diagMedia("toggle_command", "toggle");
        if (this.audio.paused || this.audio.error || this.state === "error" || this._heldSourceLoad === this._loadToken) this.play();
        else this.pause();
    }

    get isPlaying() {
        return this.state !== "error" && !this.audio.error && this._heldSourceLoad !== this._loadToken
            && !this.audio.paused && !this.audio.ended;
    }

    // ---------- ended / 自動進行 ----------

    _onAudioEnded() {
        const entry = this.currentEntry();
        const token = ++this._endedEventToken;
        this._resetPlaybackRecovery();
        this._diag("ended", {
            autoAdvance: this.autoAdvance,
            repeatMode: this.repeatMode,
            hidden: this._documentHidden(),
            ...(entry ? this._trackLogFields(entry.track) : { index: this.index }),
        });
        this._diagMedia("ended_snapshot", "natural_end", { autoAdvance: this.autoAdvance, repeatMode: this.repeatMode });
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
            this._resetPlaybackRecovery({ resetBudget: true, clearExternal: true });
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

    // ended の同期クリティカルパス。await・timer を挟まず単一の Audio 要素のまま次曲へ切り替える。
    // モバイル PWA のロック画面では、Audio 要素を交代すると play() と currentTime は進んでも
    // OS の音声出力セッションを失って無音になる。Blob 先読みした音源も、ユーザー操作で
    // 再生を開始したこの要素へ読み込み直して継続する。
    _transitionToIndexSync(step, reason) {
        if (!step || this._disposed) return false;
        const previousIndex = this.index;
        const previousTrack = this.current();
        if (step.order) this.playOrder = step.order;
        this.index = step.index;
        const entry = this.currentEntry();
        const beforeSwitch = this._mediaSnapshot(this.audio);
        this._diagMedia("transition_begin", reason, {
            fromIndex: previousIndex,
            toIndex: this.index,
            nextTrackId: entry?.track?.id ?? null,
        });
        this._setState("transitioning");
        this._cancelBufferWait();
        this._restorePlaybackWarmup(this._playRequestId, true);
        this._resetPlaybackRecovery({ resetBudget: true, clearExternal: true });
        const token = ++this._loadToken;
        const playRequestId = ++this._playRequestId;
        if (!entry) return false;
        this._loading = false;
        this._playRequested = true;
        this._userPaused = false;

        const manager = this.prefetchManager;
        let consumePrefetch = true;
        if (manager && typeof manager.peek === "function") {
            let peek = null;
            try {
                peek = manager.peek(entry);
            } catch {}
            consumePrefetch = Boolean(peek && peek.state === "ready" && peek.url);
        }
        const resolved = this._resolveEntrySync(entry, reason, { consumePrefetch });
        const resolvedInfo = {
            fromPrefetch: Boolean(resolved.fromPrefetch),
            audioBodyReady: Boolean(resolved.audioBodyReady),
            metadataPrefetched: Boolean(resolved.fromPlayabilityCache),
        };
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
        // ロック画面では src 差し替え後の読み込み再開が遅延することがあるため、
        // 曲終了イベントの同期スタック内で load() を明示してから play() する。
        try {
            this.audio.load();
        } catch (error) {
            this._diag("media_load_error", { error, ...this._trackLogFields(entry.track) });
        }
        const afterSwitch = this._mediaSnapshot(this.audio);
        this._diag("audio_source_reload", {
            reason,
            audioBodyReady: resolvedInfo.audioBodyReady,
            fromPrefetch: resolvedInfo.fromPrefetch,
            metadataPrefetched: resolvedInfo.metadataPrefetched,
            sourceKind: resolvedInfo.audioBodyReady ? "blob" : "network",
            ...this._trackLogFields(entry.track),
            detail: { before: beforeSwitch, after: afterSwitch },
        });
        this._setState("buffering");
        this._requestAudioPlay(reason, token, playRequestId);
        this._emit("trackchange", entry.track);
        this._diag("auto_advance", {
            reason,
            fromIndex: previousIndex,
            toIndex: this.index,
            hidden: this._documentHidden(),
            prefetched: Boolean(resolvedInfo.fromPrefetch),
            audioBodyReady: Boolean(resolvedInfo.audioBodyReady),
            metadataPrefetched: Boolean(resolvedInfo.metadataPrefetched),
            elementReused: true,
            sourceKind: resolvedInfo.audioBodyReady ? "blob" : "network",
            ...this._trackLogFields(entry.track),
            detail: {
                before: beforeSwitch,
                after: this._mediaSnapshot(this.audio),
                visibilityState: this._mediaSnapshot(this.audio).visibilityState,
            },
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
        this._resetPlaybackRecovery();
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
        this._diagMedia("play", "media_play_event");
        if (this._recoveryPending && !this.audio.paused && this._playbackContextRunning()) {
            this._cancelPendingPlaybackRecovery();
        }
        this._emit("playstate", true);
        this._resumeVolumeGraph();
        if (this._playbackGuard && this._playbackGuard.audio === this.audio) {
            this._ensurePlaybackGuardTimer(this._playbackGuard);
        }
        if (!["ended", "error", "idle"].includes(this.state)) this._setState("playing");
    }

    _onAudioPlaying() {
        this._diagMedia("playing", "media_playing_event");
        if (this._recoveryReload && this._recoveryReload.audio === this.audio) this._recoveryReload = null;
        if (this.audio.error || this.state === "error" || this._errorAdvanceScheduledKey === this._errorKey()) return;
        // waiting/stalled の直後に playing が届いた場合、予約済みの復旧は不要。
        // ここで解除しないと正常再生中にもう一度 play() を呼び、内部状態も
        // buffering のまま残ってしまう。Web Audio は Context が running の場合だけ成功とみなす。
        if (this._recoveryPending && this._playbackContextRunning()) {
            const pendingReason = this._recoveryPending.reason;
            this._cancelPendingPlaybackRecovery();
            this._diagMedia("playback_recovery_cancelled", "media_playing_event", { pendingReason });
        }
        this._heldSourceLoad = null;
        this._retrySourceLoad = null;
        this._consecutiveErrors = 0;
        this._errorCountedKey = null;
        this._errorAdvanceScheduledKey = null;
        this._setState("playing");
        if (this._playbackGuard && this._playbackGuard.audio === this.audio) {
            this._ensurePlaybackGuardTimer(this._playbackGuard);
        }
    }

    _onAudioPause() {
        if (this._recoveryReload && this._recoveryReload.audio === this.audio && this._recoveryReload.loadToken === this._loadToken) {
            this._diagMedia("pause_ignored_for_recovery_reload", "recovery_reload");
            return;
        }
        this._diagMedia("pause", "media_pause_event");
        // 自然終了・トラック切替中・読み込み中の pause はユーザーによる一時停止ではない。
        // playstate(false) を先に通知すると Media Session が曲間で paused になり、
        // バックグラウンド再生の継続判断を誤らせるため、判定を通知より先に行う。
        if (this.audio.ended || ["ended", "error", "idle", "transitioning", "resolving", "loading", "buffering"].includes(this.state)) {
            this._diagMedia("pause_ignored", "non_playing_state");
            return;
        }
        this._emit("playstate", false);
        if (this._playRequested && !this._userPaused) {
            this._setState("interrupted");
            const guard = this._playbackGuard;
            const inStartupWindow = Boolean(
                guard
                && guard.audio === this.audio
                && this._playbackGuardIsCurrent(guard)
                && Date.now() - guard.startedAt <= AUDIO_START_FAILURE_WINDOW_MS
            );
            // 次曲開始直後の一時停止だけを回復対象にする。十分に再生が安定した後の
            // pause は着信・他アプリの音声フォーカス喪失として自動再開しない。
            const alreadyRecovering = Boolean(this._recoveryPending);
            const scheduled = inStartupWindow && this._schedulePlaybackRecovery("paused_before_progress", { immediate: true });
            if (!inStartupWindow || (!alreadyRecovering && !scheduled)) {
                this._externalInterruption = true;
                this._resetPlaybackRecovery();
                this._diagMedia("audio_focus_interruption", "external_pause", { inStartupWindow });
            }
        } else if (!this._playRequested || this._userPaused) {
            this._setState("paused");
        }
    }

    _onAudioError() {
        this._diagMedia("media_error", "source", {
            sourceIndex: this._sourceIndex,
            sourceCount: this._sourceCandidates.length,
            sourceFormat: this._sourceFormat(),
            code: this.audio.error?.code ?? null,
            online: typeof navigator !== "undefined" ? navigator.onLine : null,
        });
        this._handleSourceError();
    }

    _onAudioBufferingEvent(event) {
        this._diagMedia(event, "buffering_event");
        if ((event === "waiting" || event === "stalled") && this._playRequested && !this._userPaused) {
            if (this.state === "playing") this._setState("interrupted");
            if (this._documentHidden() && !this._externalInterruption) {
                this._schedulePlaybackRecovery(event, { immediate: false });
            }
        }
    }

    _onAudioVolumeChange() {
        this._diagMedia("volumechange", "media_volume_event");
    }

    // ---------- ソースエラーと自律スキップ ----------

    _handleSourceError() {
        if (this._disposed || this._sourceCandidates.length === 0 || this.state === "idle"
            || this.state === "error" || this._heldSourceLoad === this._loadToken) return;
        this._cancelPendingPlaybackRecovery();
        this._disarmPlaybackGuard();
        this._recoveryReload = null;
        this._recoveryAttempts = 0;
        this._recoveryExhaustedNotified = false;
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
        // 非表示中に最後のネットワーク候補もメタデータ取得前に失敗した。
        // 別の曲へ即時に進んでも、通信障害ならキューを連続して消費してしまう。
        const source = this._sourceCandidates[this._sourceIndex] || "";
        if (this._retrySourceLoad !== this._loadToken && this._documentHidden()
            && this._playRequested && !this._userPaused && !this._externalInterruption
            && this.audio.readyState === 0 && this.audio.networkState === 3
            && /^(?:https?:|\/)/i.test(source)) {
            this._cancelBufferWait();
            this._heldSourceLoad = this._loadToken;
            this._playRequestId += 1; // 最後の play() の遅延 reject で回復処理を重ねない。
            this._setState("interrupted");
            this._emit("playstate", false);
            this._diagMedia("source_held", "hidden_no_source");
            return;
        }
        this._handleTrackFailure("media_error");
    }

    _errorKey() {
        return `${this._loadToken}:${this.index}`;
    }

    _handleTrackFailure(reason) {
        const key = this._errorKey();
        if (this._errorCountedKey !== key) {
            this._consecutiveErrors += 1;
            this._errorCountedKey = key;
        }
        const maxConsecutive = Math.min(Math.max(this.queue.length, 0), 5);
        const autonomous = this.autoAdvance && this._playRequested && this.queue.length > 0;
        this._diagMedia("track_failed", reason, {
            consecutiveErrors: this._consecutiveErrors,
            maxConsecutive,
            autonomous,
        });
        if (this._retrySourceLoad === this._loadToken || !autonomous || this._consecutiveErrors >= maxConsecutive) {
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
        this._resetPlaybackRecovery();
        this._playRequested = false;
        this._setState("error");
        this._emit("playstate", false);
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
        this._diagMedia("previous_command", "prev");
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
        this._diagMedia("track_select", "playQueueIndex", { toIndex: numericIndex });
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
        this._resetPlaybackRecovery({ resetBudget: true, clearExternal: true });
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
        const target = Math.min(Math.max(fraction, 0), 1) * dur;
        this._diagMedia("seek_request", "seek", { target });
        this.audio.currentTime = target;
    }

    setPosition(seconds, origin = "setPosition") {
        const position = Number(seconds);
        if (!Number.isFinite(position) || position < 0) return false;
        const duration = this.getDuration();
        const target = duration > 0 ? Math.min(position, duration) : position;
        const reason = ["media_controls", "audiobook_resume"].includes(origin) ? origin : "setPosition";
        this._diagMedia("seek_request", reason, { target });
        this.audio.currentTime = target;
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
        if (this._volumeGraph && this._volumeGraph.ctx && this._volumeGraph.ctx.state !== "closed") {
            this._connectAudioToVolumeGraph(this._volumeGraph, this.audio);
            return this._volumeGraph;
        }
        if (this._volumeGraph) this._closeVolumeGraph();
        const Ctx = this._audioContextConstructor();
        if (!Ctx) {
            this._volumeGraph = null;
            return null;
        }
        try {
            const ctx = new Ctx();
            const gain = ctx.createGain();
            gain.gain.value = this._muted ? 0 : this._volume;
            gain.connect(ctx.destination);
            const graph = { ctx, gain, sources: new Map(), stateHandler: null, audio: this.audio };
            const stateHandler = () => {
                this._diag("audiocontext_state", { state: ctx.state, outputMode: this.effectiveOutputMode });
                this._handleAudioContextStateChange(ctx, ctx.state);
            };
            graph.stateHandler = stateHandler;
            if (typeof ctx.addEventListener === "function") {
                ctx.addEventListener("statechange", stateHandler);
            } else {
                try {
                    ctx.onstatechange = stateHandler;
                } catch {}
            }
            this._volumeGraph = graph;
            this._connectAudioToVolumeGraph(graph, this.audio);
            this._diag("audiocontext_state", { state: ctx.state, outputMode: "webaudio" });
        } catch (error) {
            this._diag("audiocontext_state", { state: "error", error });
            this._volumeGraph = null;
        }
        return this._volumeGraph;
    }

    _connectAudioToVolumeGraph(graph, audio) {
        if (!graph || !graph.ctx || !graph.gain || !audio) return null;
        if (!graph.sources || typeof graph.sources.get !== "function") graph.sources = new Map();
        const existing = graph.sources.get(audio);
        if (existing) return existing;
        try {
            const source = graph.ctx.createMediaElementSource(audio);
            source.connect(graph.gain);
            graph.sources.set(audio, source);
            return source;
        } catch (error) {
            this._diag("audiocontext_state", { state: "error", error });
            return null;
        }
    }

    _closeVolumeGraph() {
        const graph = this._volumeGraph;
        if (!graph) return;
        this._volumeGraph = null;
        const { ctx, gain, stateHandler } = graph;
        try {
            if (typeof ctx.removeEventListener === "function") ctx.removeEventListener("statechange", stateHandler);
            else if (ctx.onstatechange === stateHandler) ctx.onstatechange = null;
        } catch {}
        try {
            if (graph.sources && typeof graph.sources.forEach === "function") {
                graph.sources.forEach((source) => {
                    try {
                        if (source && typeof source.disconnect === "function") source.disconnect();
                    } catch {}
                });
                graph.sources.clear();
            }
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
        this._resetPlaybackRecovery({ resetBudget: true, clearExternal: true });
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
        this._diagMedia("visibilitychange", hidden ? "hidden" : "visible");
        if (hidden) {
            if (
                this._playRequested
                && !this._userPaused
                && !this._externalInterruption
                && ["playing", "buffering"].includes(this.state)
                && this.audio.src
            ) {
                this._armPlaybackGuard(this._loadToken, this._playRequestId);
                this._ensurePlaybackGuardTimer(this._playbackGuard);
            }
            // バッファ待ち中に画面が消えた場合は、タイマー停止に引っかからず即時 play() する。
            if (this._bufferWait && typeof this._bufferWait.finish === "function") this._bufferWait.finish("hidden");
            return;
        }
        this._cancelPendingPlaybackRecovery();
        this._disarmPlaybackGuard();
        this._recoveryReload = null;
        this._resumeAfterVisibilityIfAllowed("visibilitychange");
    }

    _resumeAfterVisibilityIfAllowed(reason) {
        if (
            this._userPaused
            || !this._playRequested
            || this._externalInterruption
            || this.state === "ended"
            || this.state === "idle"
            || this.state === "error"
            || this._disposed
        ) {
            return;
        }
        if (this._heldSourceLoad === this._loadToken) {
            if (this._documentHidden()) return;
            this._diagMedia("source_retry", reason);
            this._loadCurrent(true, true);
            return;
        }
        this._resumeVolumeGraph();
        if (!this.audio.paused || this._bufferWait) return;
        if (!["interrupted", "paused", "playing", "buffering"].includes(this.state)) return;
        const playRequestId = ++this._playRequestId;
        this._recoveryAttempts = 0;
        this._recoveryExhaustedNotified = false;
        this._setState("buffering");
        this._requestAudioPlay(reason, this._loadToken, playRequestId);
    }

    // ---------- 破棄 ----------

    dispose(origin) {
        if (this._disposed) return;
        this._disposed = true;
        this._diagMedia("dispose", origin === "runtime" ? "runtime" : "direct");
        this._cancelBufferWait();
        this._resetPlaybackRecovery();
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
    }
}
