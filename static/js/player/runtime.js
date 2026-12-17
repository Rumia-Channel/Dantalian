// 音楽ページの SPA 遷移をまたいで音声再生状態を保持するランタイム。
// クラシックスクリプトとして読み込み、再生エンジンと再生に付随する管理オブジェクトを
// 1 つだけ生成する。UI はこのランタイムを通じてエンジンを共有する。
(function audioRuntimeBootstrap() {
    "use strict";

    const PLAYER_AUDIO_SETTINGS_KEY = "dantalian_player_audio_settings_v1";
    const AUDIO_RUNTIME_INSTANCE_KEY = "__dantalianAudioRuntime";
    const AUDIO_RUNTIME_DEFAULT_SETTINGS = { volume: 1, muted: false, outputMode: "native" };
    // 読書ページへのキュー復元用 snapshot。queuechange / trackchange を 2 秒の trailing throttle で保存し、
    // pagehide と visibilitychange(hidden) では即時 flush する。
    const PLAYER_QUEUE_SNAPSHOT_THROTTLE_MS = 2000;

    function audioRuntimeRoot() {
        if (typeof globalThis !== "undefined" && globalThis) return globalThis;
        if (typeof self !== "undefined" && self) return self;
        if (typeof window !== "undefined" && window) return window;
        return null;
    }

    function audioRuntimeWindow() {
        return typeof window !== "undefined" && window ? window : null;
    }

    // クラシックスクリプトの class 宣言は globalThis のプロパティに載らない。
    // まずルートのプロパティを見て、無ければ global スコープ評価で宣言的バインディングを探す。
    function audioRuntimeGlobal(name) {
        const roots = [];
        const root = audioRuntimeRoot();
        const win = audioRuntimeWindow();
        if (root) roots.push(root);
        if (win && !roots.includes(win)) roots.push(win);
        for (const candidate of roots) {
            if ((typeof candidate === "object" || typeof candidate === "function")
                && candidate[name] !== undefined) {
                return candidate[name];
            }
        }
        try {
            return new Function(`return typeof ${name} === "undefined" ? undefined : ${name}`)();
        } catch {
            return undefined;
        }
    }

    function audioRuntimeFiniteNumber(value) {
        const number = Number(value);
        return Number.isFinite(number) ? number : null;
    }

    function audioRuntimeVolume(value, fallback) {
        const number = audioRuntimeFiniteNumber(value);
        if (number === null) return fallback;
        return Math.min(Math.max(number, 0), 1);
    }

    function audioRuntimeOutputMode(value, fallback = AUDIO_RUNTIME_DEFAULT_SETTINGS.outputMode) {
        if (typeof value !== "string") return fallback;
        const mode = value.trim().toLowerCase();
        return mode || fallback;
    }

    function audioRuntimeErrorMessage(error) {
        if (!error) return "";
        if (typeof error.message === "string" && error.message) return error.message;
        return String(error);
    }

    function audioRuntimeEmptySummary() {
        return {
            capacity: 0,
            count: 0,
            dropped: 0,
            firstSeq: null,
            lastSeq: null,
            firstTs: null,
            lastTs: null,
            events: {},
            lastEvent: null,
            lastEntry: null,
        };
    }

    class AudioRuntime {
        constructor(options = {}) {
            const settings = options && typeof options === "object" ? options : {};
            this.storage = settings.storage !== undefined
                ? settings.storage
                : AudioRuntime.defaultStorage();
            this.__dantalianAudioRuntime = true;
            this._disposed = false;
            this._engine = null;
            this._diagnostics = null;
            this._prefetchManager = null;
            this._progressManager = null;
            this._mediaSession = null;
            this._componentErrors = [];
            this._lastRoute = null;
            this._queueSnapshot = null;
            this._queueSnapshotTimer = null;
            this._queueSnapshotLifecycle = [];
            this._diagnosticsEnvironment = this._createDiagnosticsEnvironment();
            this.settings = this._loadAudioSettings();
        }

        static defaultStorage() {
            try {
                if (typeof localStorage === "undefined" || !localStorage) return null;
                return localStorage;
            } catch {
                return null;
            }
        }

        get disposed() {
            return this._disposed;
        }

        get volume() {
            return this.settings.volume;
        }

        get muted() {
            return this.settings.muted;
        }

        get outputMode() {
            return this.settings.outputMode;
        }

        get lastRoute() {
            return this._lastRoute ? { ...this._lastRoute } : null;
        }

        get diagnostics() {
            this._ensureDiagnostics();
            return this._diagnostics;
        }

        get prefetchManager() {
            this._ensurePrefetchManager();
            return this._prefetchManager;
        }

        get engine() {
            this._ensureComponents();
            return this._engine;
        }

        get progressManager() {
            this._ensureComponents();
            return this._progressManager;
        }

        // 既存の呼び出し側が長いクラス名に合わせて参照できるようにする別名。
        get audiobookProgress() {
            return this.progressManager;
        }

        // UI 側の短い参照名とも互換にする。
        get progress() {
            return this.progressManager;
        }

        get mediaSession() {
            this._ensureComponents();
            return this._mediaSession;
        }

        _loadAudioSettings() {
            const defaults = { ...AUDIO_RUNTIME_DEFAULT_SETTINGS };
            try {
                if (!this.storage || typeof this.storage.getItem !== "function") return defaults;
                const raw = this.storage.getItem(PLAYER_AUDIO_SETTINGS_KEY);
                if (!raw) return defaults;
                const value = JSON.parse(raw);
                if (!value || typeof value !== "object" || Array.isArray(value)) return defaults;
                return {
                    volume: audioRuntimeVolume(value.volume, defaults.volume),
                    muted: Boolean(value.muted),
                    outputMode: audioRuntimeOutputMode(value.outputMode, defaults.outputMode),
                };
            } catch {
                return defaults;
            }
        }

        saveAudioSettings() {
            if (!this.storage || typeof this.storage.setItem !== "function") return false;
            const payload = {
                volume: audioRuntimeVolume(this.settings.volume, AUDIO_RUNTIME_DEFAULT_SETTINGS.volume),
                muted: Boolean(this.settings.muted),
                outputMode: audioRuntimeOutputMode(this.settings.outputMode),
            };
            this.settings = { ...payload };
            try {
                this.storage.setItem(PLAYER_AUDIO_SETTINGS_KEY, JSON.stringify(payload));
                return true;
            } catch (error) {
                this._record("audiosettingssaveerror", {
                    detail: { message: audioRuntimeErrorMessage(error) },
                });
                return false;
            }
        }

        _createDiagnosticsEnvironment() {
            const runtime = this;
            return {
                get document() {
                    return typeof document !== "undefined" && document ? document : null;
                },
                get readyState() {
                    try {
                        const audio = runtime._engine && runtime._engine.audio;
                        return audio && Number.isFinite(Number(audio.readyState)) ? Number(audio.readyState) : null;
                    } catch {
                        return null;
                    }
                },
                get networkState() {
                    try {
                        const audio = runtime._engine && runtime._engine.audio;
                        return audio && Number.isFinite(Number(audio.networkState)) ? Number(audio.networkState) : null;
                    } catch {
                        return null;
                    }
                },
                get audioContextState() {
                    try {
                        const engine = runtime._engine;
                        const context = engine && (engine.audioContext || (engine._volumeGraph && engine._volumeGraph.ctx));
                        return context && typeof context.state === "string" ? context.state : null;
                    } catch {
                        return null;
                    }
                },
                get outputMode() {
                    const engine = runtime._engine;
                    if (engine && typeof engine.effectiveOutputMode === "string") return engine.effectiveOutputMode;
                    if (engine && typeof engine.outputMode === "string") return engine.outputMode;
                    return runtime.settings ? runtime.settings.outputMode : AUDIO_RUNTIME_DEFAULT_SETTINGS.outputMode;
                },
            };
        }

        _componentError(component, error) {
            const message = audioRuntimeErrorMessage(error);
            this._componentErrors.push({ component, message, at: Date.now() });
            if (this._componentErrors.length > 20) this._componentErrors.splice(0, this._componentErrors.length - 20);
            if (component !== "PlaybackDiagnostics") {
                this._record("componenterror", {
                    detail: { component, message },
                });
            }
            return null;
        }

        _ensureDiagnostics() {
            if (this._disposed || this._diagnostics) return this._diagnostics;
            const DiagnosticsClass = audioRuntimeGlobal("PlaybackDiagnostics");
            if (typeof DiagnosticsClass !== "function") return null;
            try {
                this._diagnostics = new DiagnosticsClass({
                    environment: this._diagnosticsEnvironment,
                });
            } catch (error) {
                this._componentError("PlaybackDiagnostics", error);
            }
            return this._diagnostics;
        }

        _ensurePrefetchManager() {
            if (this._disposed || this._prefetchManager) return this._prefetchManager;
            const PrefetchClass = audioRuntimeGlobal("AudioPrefetchManager");
            if (typeof PrefetchClass !== "function") return null;
            try {
                this._prefetchManager = new PrefetchClass();
            } catch (error) {
                this._componentError("AudioPrefetchManager", error);
            }
            return this._prefetchManager;
        }

        _ensureEngine() {
            if (this._disposed || this._engine) return this._engine;
            const EngineClass = audioRuntimeGlobal("PlayerEngine");
            if (typeof EngineClass !== "function") return null;
            const diagnostics = this._ensureDiagnostics();
            const prefetchManager = this._ensurePrefetchManager();
            try {
                this._engine = new EngineClass({
                    autoAdvance: true,
                    outputMode: this.settings.outputMode,
                    diagnostics,
                    prefetchManager,
                });
                this._applySettingsToEngine(this._engine);
                this._attachQueueSnapshot(this._engine);
            } catch (error) {
                this._engine = null;
                this._componentError("PlayerEngine", error);
            }
            return this._engine;
        }

        _ensureProgressManager() {
            if (this._disposed || this._progressManager) return this._progressManager;
            const engine = this._engine;
            const ProgressClass = audioRuntimeGlobal("AudiobookProgressManager");
            if (!engine || typeof ProgressClass !== "function") return null;
            try {
                this._progressManager = new ProgressClass(engine, {
                    diagnostics: this._ensureDiagnostics(),
                });
            } catch (error) {
                this._componentError("AudiobookProgressManager", error);
            }
            return this._progressManager;
        }

        _resolveArtistName(album, track) {
            const getArtist = audioRuntimeGlobal("getCdArtistName");
            if (typeof getArtist === "function") {
                try {
                    const value = getArtist(album, track);
                    if (value) return String(value);
                } catch {
                    // フォールバックで表示する。
                }
            }
            return String((album && (album.artist_name || album.artist || album.title)) || "");
        }

        _resolveCoverUrl(album) {
            if (!album || !album.cover_url) return null;
            const value = String(album.cover_url);
            if (!value) return null;
            if (value.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(value)) return value;
            return `/images/${value}`;
        }

        _ensureMediaSession() {
            if (this._disposed || this._mediaSession) return this._mediaSession;
            const engine = this._engine;
            const SessionClass = audioRuntimeGlobal("MediaSessionController");
            if (!engine || typeof SessionClass !== "function") return null;
            try {
                this._mediaSession = new SessionClass(engine, {
                    getArtistName: (album, track) => this._resolveArtistName(album, track),
                    getCoverUrl: (album) => this._resolveCoverUrl(album),
                    diagnostics: this._ensureDiagnostics(),
                });
            } catch (error) {
                this._componentError("MediaSessionController", error);
            }
            return this._mediaSession;
        }

        _ensureComponents() {
            if (this._disposed) return;
            this._ensureDiagnostics();
            this._ensurePrefetchManager();
            if (!this._ensureEngine()) return;
            this._ensureProgressManager();
            this._ensureMediaSession();
        }

        // ---------- 最終キュー snapshot (読書ページでの復元用) ----------

        // engine 生成直後に呼ぶ。PlayerQueueSnapshot グローバルが無い環境では何もしない。
        _attachQueueSnapshot(engine) {
            if (this._disposed || this._queueSnapshot) return Boolean(this._queueSnapshot);
            const snapshot = audioRuntimeGlobal("PlayerQueueSnapshot");
            if (!snapshot || typeof snapshot.capture !== "function"
                || !engine || typeof engine.on !== "function") {
                return false;
            }
            this._queueSnapshot = snapshot;
            const schedule = () => this._scheduleQueueSnapshot(engine);
            try {
                engine.on("queuechange", schedule);
                engine.on("trackchange", schedule);
            } catch (error) {
                this._queueSnapshot = null;
                this._componentError("PlayerQueueSnapshot.subscribe", error);
                return false;
            }
            this._subscribeQueueSnapshotLifecycle(engine);
            return true;
        }

        // throttle 2 秒の trailing。最初のイベントから 2 秒後に、その時点の最新キューを 1 回だけ書く。
        _scheduleQueueSnapshot(engine) {
            if (this._disposed) return false;
            const queue = engine && engine.queue;
            // キューが空のときは capture しない (最後に再生していたキューだけを残す)。
            if (!Array.isArray(queue) || queue.length === 0) return false;
            if (this._queueSnapshotTimer !== null) return true;
            if (typeof setTimeout !== "function") {
                this._flushQueueSnapshot(engine);
                return true;
            }
            this._queueSnapshotTimer = setTimeout(() => {
                this._queueSnapshotTimer = null;
                this._flushQueueSnapshot(engine);
            }, PLAYER_QUEUE_SNAPSHOT_THROTTLE_MS);
            return true;
        }

        // 待機中の throttle を打ち切って即時保存する。pagehide / 非表示切替で呼ぶ。
        _flushQueueSnapshot(engine) {
            if (this._queueSnapshotTimer !== null) {
                if (typeof clearTimeout === "function") clearTimeout(this._queueSnapshotTimer);
                this._queueSnapshotTimer = null;
            }
            if (this._disposed) return false;
            const snapshot = this._queueSnapshot;
            if (!snapshot || typeof snapshot.capture !== "function") return false;
            const queue = engine && engine.queue;
            if (!Array.isArray(queue) || queue.length === 0) return false;
            try {
                return snapshot.capture(queue, engine.index) !== false;
            } catch (error) {
                this._componentError("PlayerQueueSnapshot.capture", error);
                return false;
            }
        }

        _subscribeQueueSnapshotLifecycle(engine) {
            const flush = () => this._flushQueueSnapshot(engine);
            const win = audioRuntimeWindow();
            if (win && typeof win.addEventListener === "function") {
                try {
                    win.addEventListener("pagehide", flush);
                    this._queueSnapshotLifecycle.push({ target: win, event: "pagehide", handler: flush });
                } catch (error) {
                    this._componentError("PlayerQueueSnapshot.pagehide", error);
                }
            }
            const doc = typeof document !== "undefined" && document ? document : null;
            if (doc && typeof doc.addEventListener === "function") {
                const handler = () => {
                    // visibilityState を読めない環境では、イベントが来た時点で非表示とみなす。
                    let hidden = true;
                    try {
                        const state = doc.visibilityState;
                        if (typeof state === "string") hidden = state !== "visible";
                    } catch {}
                    if (hidden) this._flushQueueSnapshot(engine);
                };
                try {
                    doc.addEventListener("visibilitychange", handler);
                    this._queueSnapshotLifecycle.push({ target: doc, event: "visibilitychange", handler });
                } catch (error) {
                    this._componentError("PlayerQueueSnapshot.visibilitychange", error);
                }
            }
        }

        _detachQueueSnapshot() {
            if (this._queueSnapshotTimer !== null) {
                if (typeof clearTimeout === "function") clearTimeout(this._queueSnapshotTimer);
                this._queueSnapshotTimer = null;
            }
            this._queueSnapshotLifecycle.forEach(({ target, event, handler }) => {
                if (!target || typeof target.removeEventListener !== "function") return;
                try {
                    target.removeEventListener(event, handler);
                } catch {
                    // 破棄時の解除失敗は無害。
                }
            });
            this._queueSnapshotLifecycle = [];
            this._queueSnapshot = null;
        }

        // 依存クラスより先に getAudioRuntime() だけが評価された場合でも、
        // このメソッドを呼んだ時点で利用可能なクラスを組み立て直す。
        ensure() {
            this._ensureComponents();
            return this;
        }

        _engineMuted(engine) {
            if (!engine) return false;
            if (typeof engine.muted === "boolean") return engine.muted;
            if (engine.audio && typeof engine.audio.muted === "boolean") return engine.audio.muted;
            return false;
        }

        _applySettingsToEngine(engine) {
            if (!engine) return;
            if (typeof engine.setVolume === "function") {
                try {
                    engine.setVolume(this.settings.volume);
                } catch (error) {
                    this._componentError("PlayerEngine.setVolume", error);
                }
            }
            const muted = this.settings.muted;
            try {
                if (typeof engine.setMuted === "function") {
                    engine.setMuted(muted);
                } else if (typeof engine.toggleMute === "function" && this._engineMuted(engine) !== muted) {
                    engine.toggleMute();
                }
            } catch (error) {
                this._componentError("PlayerEngine.setMuted", error);
            }
            if (typeof engine.setOutputMode === "function") {
                try {
                    if (typeof engine.outputMode !== "string" || engine.outputMode !== this.settings.outputMode) {
                        engine.setOutputMode(this.settings.outputMode);
                    }
                } catch (error) {
                    this._componentError("PlayerEngine.setOutputMode", error);
                }
            }
        }

        setVolume(value) {
            const volume = audioRuntimeVolume(value, this.settings.volume);
            this.settings.volume = volume;
            const engine = this.engine;
            if (engine && typeof engine.setVolume === "function") {
                try {
                    engine.setVolume(volume);
                } catch (error) {
                    this._componentError("PlayerEngine.setVolume", error);
                }
            }
            this.saveAudioSettings();
            return volume;
        }

        toggleMute() {
            const muted = !this.settings.muted;
            this.settings.muted = muted;
            const engine = this.engine;
            if (engine) {
                try {
                    if (typeof engine.setMuted === "function") {
                        engine.setMuted(muted);
                    } else if (typeof engine.toggleMute === "function" && this._engineMuted(engine) !== muted) {
                        engine.toggleMute();
                    }
                } catch (error) {
                    this._componentError("PlayerEngine.setMuted", error);
                }
            }
            this.saveAudioSettings();
            return muted;
        }

        setOutputMode(mode) {
            const outputMode = audioRuntimeOutputMode(mode, this.settings.outputMode);
            const changed = outputMode !== this.settings.outputMode;
            this.settings.outputMode = outputMode;
            const engine = this.engine;
            if (engine && typeof engine.setOutputMode === "function") {
                try {
                    engine.setOutputMode(outputMode);
                } catch (error) {
                    this._componentError("PlayerEngine.setOutputMode", error);
                }
            }
            this.saveAudioSettings();
            if (changed) {
                this._record("outputmodechange", {
                    outputMode,
                    detail: { outputMode },
                });
            }
            return outputMode;
        }

        // 省データ設定を再読込する。キャッシュ破棄は loadAudioDataSaverPolicy 側が行う。
        // 解決は呼び出し時に行い、ランタイム生成後に読み込まれた実装も拾う。
        refreshDataSaverPolicy() {
            if (this._disposed) return Promise.resolve(false);
            const loadPolicy = audioRuntimeGlobal("loadAudioDataSaverPolicy");
            if (typeof loadPolicy !== "function") return Promise.resolve(false);
            try {
                return Promise.resolve(loadPolicy()).then(() => true);
            } catch (error) {
                this._componentError("loadAudioDataSaverPolicy", error);
                return Promise.resolve(false);
            }
        }

        invalidateAudioCache(fileHash) {
            const hash = String(fileHash || "");
            if (!hash) return false;
            const prefetch = this._ensurePrefetchManager();
            if (!prefetch || typeof prefetch.invalidateFileHash !== "function") return false;
            try {
                prefetch.invalidateFileHash(hash);
                return true;
            } catch (error) {
                this._componentError("AudioPrefetchManager.invalidateFileHash", error);
                return false;
            }
        }

        recordRouteChange(from, to) {
            const route = {
                from: from === undefined || from === null ? null : String(from),
                to: to === undefined || to === null ? null : String(to),
                at: Date.now(),
            };
            this._lastRoute = { ...route };
            this._record("routechange", {
                detail: { from: route.from, to: route.to },
            });
            return true;
        }

        _record(event, fields = {}) {
            if (this._disposed) return null;
            const diagnostics = this._ensureDiagnostics();
            if (!diagnostics || typeof diagnostics.record !== "function") return null;
            try {
                return diagnostics.record(event, fields);
            } catch {
                return null;
            }
        }

        getDiagnosticsSummary() {
            const diagnostics = this._ensureDiagnostics();
            if (diagnostics && typeof diagnostics.getSummary === "function") {
                try {
                    return diagnostics.getSummary();
                } catch {
                    // 下の空サマリへフォールバックする。
                }
            }
            return audioRuntimeEmptySummary();
        }

        exportDiagnosticsJson() {
            const diagnostics = this._ensureDiagnostics();
            if (diagnostics && typeof diagnostics.exportJson === "function") {
                try {
                    return diagnostics.exportJson();
                } catch {
                    // 下の空レポートへフォールバックする。
                }
            }
            return JSON.stringify({
                generatedAt: Date.now(),
                ...audioRuntimeEmptySummary(),
                entries: [],
            }, null, 2);
        }

        clearDiagnostics() {
            const diagnostics = this._ensureDiagnostics();
            if (!diagnostics || typeof diagnostics.clear !== "function") return true;
            try {
                diagnostics.clear();
                return true;
            } catch {
                return false;
            }
        }

        _disposePart(part) {
            if (!part || typeof part.dispose !== "function") return;
            try {
                part.dispose();
            } catch (error) {
                this._componentError("dispose", error);
            }
        }

        dispose() {
            if (this._disposed) return false;
            this.saveAudioSettings();
            this._detachQueueSnapshot();
            this._disposed = true;
            this._disposePart(this._mediaSession);
            this._disposePart(this._progressManager);
            this._disposePart(this._prefetchManager);
            const engine = this._engine;
            if (engine) {
                try {
                    if (typeof engine.dispose === "function") engine.dispose("runtime");
                    else if (typeof engine.destroy === "function") engine.destroy();
                    else if (typeof engine.pause === "function") engine.pause();
                } catch (error) {
                    this._componentError("PlayerEngine.dispose", error);
                }
            }
            this._mediaSession = null;
            this._progressManager = null;
            this._prefetchManager = null;
            this._engine = null;
            const root = audioRuntimeRoot();
            const win = audioRuntimeWindow();
            if (root && root[AUDIO_RUNTIME_INSTANCE_KEY] === this) {
                try {
                    delete root[AUDIO_RUNTIME_INSTANCE_KEY];
                } catch {
                    root[AUDIO_RUNTIME_INSTANCE_KEY] = undefined;
                }
            }
            if (win && win[AUDIO_RUNTIME_INSTANCE_KEY] === this) {
                try {
                    delete win[AUDIO_RUNTIME_INSTANCE_KEY];
                } catch {
                    win[AUDIO_RUNTIME_INSTANCE_KEY] = undefined;
                }
            }
            return true;
        }
    }

    function audioRuntimeIsUsable(value) {
        return Boolean(value) && typeof value === "object"
            && value.__dantalianAudioRuntime === true
            && value.disposed !== true;
    }

    function getAudioRuntime(options = {}) {
        const root = audioRuntimeRoot();
        const win = audioRuntimeWindow();
        const existing = (root && root[AUDIO_RUNTIME_INSTANCE_KEY])
            || (win && win[AUDIO_RUNTIME_INSTANCE_KEY]);
        if (audioRuntimeIsUsable(existing)) return existing;
        const runtime = new AudioRuntime(options);
        if (root && (typeof root === "object" || typeof root === "function")) {
            root[AUDIO_RUNTIME_INSTANCE_KEY] = runtime;
        }
        if (win && (typeof win === "object" || typeof win === "function")) {
            win[AUDIO_RUNTIME_INSTANCE_KEY] = runtime;
        }
        return runtime;
    }

    function exposeAudioRuntime(root) {
        if (!root || (typeof root !== "object" && typeof root !== "function")) return;
        root.AudioRuntime = AudioRuntime;
        root.getAudioRuntime = getAudioRuntime;
    }

    exposeAudioRuntime(audioRuntimeRoot());
    exposeAudioRuntime(audioRuntimeWindow());

    if (typeof module !== "undefined" && module && module.exports) {
        module.exports = { AudioRuntime, getAudioRuntime };
    }
})();
