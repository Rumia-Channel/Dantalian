// オーディオブック再生位置の保存と「続きから再生」。
// クラシックスクリプトとして読み込む (ES module ではない)。UI には依存しない。
//
//   const progress = new AudiobookProgressManager(engine);
//   progress.isResumable(album);          // オーディオブック / オーディオブックのプレイリストか
//   progress.getProgress(album);          // { track, position, sourceCd? } | null
//   progress.scheduleResume(cdId, trackId, position); // 読み込み完了後に位置を復元する予約
//   progress.save(true);                  // 確定保存 (paused / pagehide / 明示操作)
//   progress.dispose();                   // 購読を解除し、最後の位置を保存する
//
// 保存形式は従来の ui.js と同一 (後方互換のためキー名と値の形を変えない)。
//   dantalian_audiobook_progress_v1          { [cdId]: { trackId, position, updatedAt } }
//   dantalian_playlist_audiobook_progress_v1 { [playlistId]: { sourceCdId, trackId, position, updatedAt } }
//
// 再生の自動進行 (ended -> advanceAfterEnded) を絶対にブロックしないため、
// ended / trackchange / error / paused で確定した位置はメモリへ即時反映し、localStorage への
// 書き込みは queueMicrotask で現在の同期処理が終わってから行う。time イベント中も同様で、
// 書き込みは 1000ms 以上の間隔に間引く。dispose と pagehide だけは同期で書き込む。
//
// 判定関数はホスト (ブラウザ) から渡されたプレーンなオブジェクトを扱うため、
// instanceof に頼らず Array.isArray と参照の存在だけで形を判断する。

const AUDIOBOOK_PROGRESS_KEY = "dantalian_audiobook_progress_v1";
const PLAYLIST_AUDIOBOOK_PROGRESS_KEY = "dantalian_playlist_audiobook_progress_v1";
const AUDIOBOOK_PROGRESS_WRITE_INTERVAL_MS = 1000;

function audiobookFiniteNumber(value) {
    if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function audiobookIsAudiobook(cd) {
    return Boolean(cd) && typeof cd === "object" && cd.media_type === "audiobook";
}

// プレイリストは全要素がオーディオブックの CD を指している場合だけ「続きから再生」の対象になる。
function audiobookIsAudiobookPlaylist(cd) {
    if (!cd || typeof cd !== "object") return false;
    const playlistId = audiobookFiniteNumber(cd.playlist_id);
    const entries = cd.playlistTrackEntries;
    if (!Number.isInteger(playlistId) || playlistId <= 0 || !Array.isArray(entries) || entries.length === 0) {
        return false;
    }
    return entries.every((entry) => Boolean(entry) && Boolean(entry.track) && Boolean(entry.cd)
        && audiobookIsAudiobook(entry.cd));
}

function audiobookIsResumable(cd) {
    return audiobookIsAudiobook(cd) || audiobookIsAudiobookPlaylist(cd);
}

function audiobookPlayableTracks(cd) {
    const tracks = cd ? cd.tracks : null;
    if (!Array.isArray(tracks)) return [];
    return tracks.filter((track) => Boolean(track) && Boolean(track.file_hash));
}

// 保存値を読み出す。壊れた JSON / 配列 / プリミティブは空のマップとして扱う。
function audiobookReadProgressMap(storage, key) {
    try {
        if (!storage) return {};
        const value = JSON.parse(storage.getItem(key) || "{}");
        return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
        return {};
    }
}

class AudiobookProgressManager {
    constructor(engine, options = {}) {
        if (!engine) throw new Error("AudiobookProgressManager requires an engine");
        const settings = options && typeof options === "object" ? options : {};
        this.engine = engine;
        // localStorage・クロック・書き込み間隔は差し替え可能にする (テストとプライベートモード対策)。
        this.storage = settings.storage !== undefined ? settings.storage : AudiobookProgressManager.defaultStorage();
        this.diagnostics = settings.diagnostics || null;
        this.intervalMs = audiobookFiniteNumber(settings.intervalMs) !== null
            ? Math.max(0, Number(settings.intervalMs))
            : AUDIOBOOK_PROGRESS_WRITE_INTERVAL_MS;
        this.progress = audiobookReadProgressMap(this.storage, AUDIOBOOK_PROGRESS_KEY);
        this.playlistProgress = audiobookReadProgressMap(this.storage, PLAYLIST_AUDIOBOOK_PROGRESS_KEY);
        this._pendingResume = null;
        this._subscriptions = [];
        this._windowListeners = [];
        this._documentListeners = [];
        this._flushScheduled = false;
        this._dirtyAudiobook = false;
        this._dirtyPlaylist = false;
        this._disposed = false;
        this._lastWriteAt = 0;
        this._now = typeof settings.now === "function" ? settings.now : () => Date.now();
        this._subscribeEngine();
        this._subscribePageLifecycle();
    }

    static defaultStorage() {
        try {
            if (typeof localStorage === "undefined" || !localStorage) return null;
            return localStorage;
        } catch {
            return null;
        }
    }

    // ---------- 環境 ----------
    _report(message, error) {
        const diagnostics = this.diagnostics;
        if (!diagnostics) return;
        const text = `[audiobook-progress] ${message}`;
        try {
            if (typeof diagnostics === "function") diagnostics(text, error);
            else if (typeof diagnostics.warn === "function") diagnostics.warn(text, error);
            else if (typeof diagnostics.log === "function") diagnostics.log(text, error);
        } catch {
            // 診断自体の失敗で保存処理を止めない。
        }
    }

    _defer(fn) {
        if (typeof queueMicrotask === "function") {
            queueMicrotask(fn);
            return;
        }
        Promise.resolve().then(fn);
    }

    // ---------- 購読 ----------
    _subscribe(event, handler) {
        if (this._disposed || !this.engine || typeof this.engine.on !== "function") return;
        try {
            this.engine.on(event, handler);
            this._subscriptions.push({ event, handler });
        } catch (error) {
            this._report(`could not subscribe to "${event}"`, error);
        }
    }

    _subscribeEngine() {
        this._subscribe("time", () => this._onTime());
        this._subscribe("duration", () => this.applyPendingResume());
        this._subscribe("playstate", (playing) => this._onPlayState(playing));
        this._subscribe("trackchange", () => this.save(true));
        this._subscribe("ended", () => this.save(true));
        this._subscribe("error", () => this.save(true));
    }

    _subscribePageLifecycle() {
        const target = typeof window !== "undefined" && window ? window : null;
        if (target && typeof target.addEventListener === "function") {
            const handler = () => this.flushNow();
            try {
                target.addEventListener("pagehide", handler);
                this._windowListeners.push({ event: "pagehide", handler });
            } catch (error) {
                this._report("could not subscribe to pagehide", error);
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
                if (hidden) this.flushNow();
            };
            try {
                doc.addEventListener("visibilitychange", handler);
                this._documentListeners.push({ event: "visibilitychange", handler });
            } catch (error) {
                this._report("could not subscribe to visibilitychange", error);
            }
        }
    }

    _unsubscribeEngine() {
        const engine = this.engine;
        const off = engine && typeof engine.off === "function" ? engine.off.bind(engine) : null;
        const subscriptions = this._subscriptions;
        this._subscriptions = [];
        if (!off) return;
        subscriptions.forEach(({ event, handler }) => {
            try {
                off(event, handler);
            } catch (error) {
                this._report(`could not unsubscribe from "${event}"`, error);
            }
        });
    }

    _unsubscribePageLifecycle() {
        const target = typeof window !== "undefined" && window ? window : null;
        if (target && typeof target.removeEventListener === "function") {
            this._windowListeners.forEach(({ event, handler }) => {
                try {
                    target.removeEventListener(event, handler);
                } catch (error) {
                    this._report(`could not unsubscribe from ${event}`, error);
                }
            });
        }
        this._windowListeners = [];
        const doc = typeof document !== "undefined" && document ? document : null;
        if (doc && typeof doc.removeEventListener === "function") {
            this._documentListeners.forEach(({ event, handler }) => {
                try {
                    doc.removeEventListener(event, handler);
                } catch (error) {
                    this._report(`could not unsubscribe from ${event}`, error);
                }
            });
        }
        this._documentListeners = [];
    }

    // ---------- 判定 ----------
    isAudiobook(cd) {
        return audiobookIsAudiobook(cd);
    }

    isAudiobookPlaylist(cd) {
        return audiobookIsAudiobookPlaylist(cd);
    }

    isResumable(cd) {
        return audiobookIsResumable(cd);
    }

    // 保存済みの位置。再生可能な曲と一致しない (削除・差し替え) 場合は null。
    getProgress(cd) {
        if (audiobookIsAudiobook(cd)) {
            const saved = this.progress[String(cd.id)];
            if (!saved || typeof saved !== "object") return null;
            const trackId = audiobookFiniteNumber(saved.trackId);
            const track = audiobookPlayableTracks(cd).find((item) => item.id === trackId);
            const position = audiobookFiniteNumber(saved.position);
            if (!track || position === null || position < 0) return null;
            return { track, position };
        }
        if (!audiobookIsAudiobookPlaylist(cd)) return null;
        const saved = this.playlistProgress[String(cd.playlist_id)];
        if (!saved || typeof saved !== "object") return null;
        const trackId = audiobookFiniteNumber(saved.trackId);
        const track = audiobookPlayableTracks(cd).find((item) => item.id === trackId);
        const entries = cd.playlistTrackEntries;
        const entry = track ? entries.find((item) => item.track && item.track.id === track.id) : null;
        const sourceCd = entry && entry.cd;
        const position = audiobookFiniteNumber(saved.position);
        if (!track || !sourceCd || sourceCd.id !== Number(saved.sourceCdId)
            || position === null || position < 0) return null;
        return { track, position, sourceCd };
    }

    pendingResume() {
        return this._pendingResume ? { ...this._pendingResume } : null;
    }

    // ---------- 保存 ----------
    _currentEntry() {
        try {
            return typeof this.engine.currentEntry === "function" ? this.engine.currentEntry() : null;
        } catch (error) {
            this._report("currentEntry failed", error);
            return null;
        }
    }

    _position() {
        try {
            const position = typeof this.engine.getPosition === "function" ? this.engine.getPosition() : 0;
            return audiobookFiniteNumber(position);
        } catch (error) {
            this._report("getPosition failed", error);
            return null;
        }
    }

    _duration() {
        try {
            const duration = typeof this.engine.getDuration === "function" ? this.engine.getDuration() : 0;
            return audiobookFiniteNumber(duration) || 0;
        } catch {
            return 0;
        }
    }

    _playing() {
        try {
            const playing = this.engine.isPlaying;
            return typeof playing === "boolean" ? playing : false;
        } catch {
            return false;
        }
    }

    // 現在の曲の位置をメモリへ反映する (localStorage へは書かない)。
    // 対象外の曲・位置不明のときは false を返す。
    _updateMemory() {
        const entry = this._currentEntry();
        const cd = entry && entry.album;
        const track = entry && entry.track;
        if (!cd || !track) return false;
        const audiobook = audiobookIsAudiobook(cd) && cd.id !== undefined && cd.id !== null;
        const audiobookPlaylist = audiobookIsAudiobookPlaylist(cd);
        if (!audiobook && !audiobookPlaylist) return false;
        let position = this._position();
        if (position === null) return false;
        // 古い duration に引っかかった位置など、曲の長さを超える値は保存しない。
        const duration = this._duration();
        if (duration > 0) position = Math.min(position, duration);
        position = Math.max(0, position);
        const now = this._now();
        if (audiobook) {
            this.progress[String(cd.id)] = {
                trackId: track.id,
                position,
                updatedAt: now,
            };
            this._dirtyAudiobook = true;
        } else {
            const entries = cd.playlistTrackEntries;
            const playlistEntry = entries.find((item) => item.track && item.track.id === track.id);
            const sourceCd = playlistEntry && playlistEntry.cd;
            if (!sourceCd) return false;
            this.playlistProgress[String(cd.playlist_id)] = {
                sourceCdId: sourceCd.id,
                trackId: track.id,
                position,
                updatedAt: now,
            };
            this._dirtyPlaylist = true;
        }
        return true;
    }

    _writeStorage(which) {
        const storage = this.storage;
        if (!storage) return false;
        const targets = [];
        if (which === "audiobook" || (which === undefined && this._dirtyAudiobook)) {
            targets.push([AUDIOBOOK_PROGRESS_KEY, this.progress, "audiobook"]);
        }
        if (which === "playlist" || (which === undefined && this._dirtyPlaylist)) {
            targets.push([PLAYLIST_AUDIOBOOK_PROGRESS_KEY, this.playlistProgress, "playlist"]);
        }
        if (targets.length === 0) return false;
        let written = false;
        targets.forEach(([key, value, kind]) => {
            try {
                storage.setItem(key, JSON.stringify(value));
                if (kind === "audiobook") this._dirtyAudiobook = false;
                if (kind === "playlist") this._dirtyPlaylist = false;
                written = true;
            } catch (error) {
                // 容量超過・プライベートモードではメモリ上の進捗だけを保持する。
                this._report(`could not write "${key}"`, error);
            }
        });
        return written;
    }

    // pagehide / visibilitychange(hidden) / dispose 向けの即時同期フラッシュ。
    flushNow() {
        if (this._disposed) return false;
        const updated = this._updateMemory();
        if (!updated && !this._dirtyAudiobook && !this._dirtyPlaylist) return false;
        this._flushScheduled = false;
        this._lastWriteAt = this._now();
        this._writeStorage(undefined);
        return true;
    }

    // 遅延書き込みを予約する。既に予約済みなら何もしない (同期スタックを伸ばさない)。
    _scheduleFlush() {
        if (this._disposed || this._flushScheduled) return false;
        this._flushScheduled = true;
        this._lastWriteAt = this._now();
        this._defer(() => {
            if (!this._flushScheduled) return;
            this._flushScheduled = false;
            if (this._disposed) return;
            this._lastWriteAt = this._now();
            this._writeStorage(undefined);
        });
        return true;
    }

    // 現在の曲の位置を保存する。
    //   save()        time 更新向け。位置は即時反映し、書き込みは intervalMs (1000ms) 以上に間引く。
    //   save(true)    trackchange / ended / error / paused 向け。位置を確定し、書き込みを microtask へ回す。
    // どちらも localStorage には同期的に書かないため、自動進行をブロックしない。
    save(force = false) {
        if (this._disposed) return false;
        if (!this._updateMemory()) return false;
        if (!force && this._now() - this._lastWriteAt < this.intervalMs) return true;
        this._scheduleFlush();
        return true;
    }

    // ---------- 続きから再生 ----------
    scheduleResume(cdId, trackId, position) {
        if (this._disposed) return false;
        const cdNumber = audiobookFiniteNumber(cdId);
        const positionNumber = audiobookFiniteNumber(position);
        if (cdNumber === null || trackId === null || trackId === undefined || positionNumber === null) {
            this._pendingResume = null;
            return false;
        }
        this._pendingResume = {
            cdId: cdNumber,
            trackId,
            position: Math.max(0, positionNumber),
        };
        return true;
    }

    clearPendingResume() {
        const had = this._pendingResume !== null;
        this._pendingResume = null;
        return had;
    }

    // 長さが確定したあとに位置を復元する。対象の曲が変わっていたら待ち続ける。
    // duration / playstate(true) イベントから呼ばれる。
    applyPendingResume() {
        if (this._disposed) return false;
        const pending = this._pendingResume;
        const entry = this._currentEntry();
        if (!pending || !entry || !entry.album || !entry.track) return false;
        if (entry.album.id !== pending.cdId || entry.track.id !== pending.trackId) return false;
        if (this._duration() <= 0) return false;
        this._pendingResume = null;
        try {
            if (typeof this.engine.setPosition === "function") this.engine.setPosition(pending.position, "audiobook_resume");
        } catch (error) {
            this._report("setPosition failed", error);
            return false;
        }
        if (!this._orchestrated()) this.save(true);
        return true;
    }

    // UI 側が playstate / trackchange で並行して保存している構成向けの切替。
    // 既定ではこのモジュール自身が保存を担う。
    setResumeSaveOwner(enabled) {
        this.resumeSaveOwner = enabled !== false;
    }

    _orchestrated() {
        return this.resumeSaveOwner === false;
    }

    // ---------- イベント ----------
    _onTime() {
        this.save(false);
    }

    _onPlayState(playing) {
        if (playing) {
            this.applyPendingResume();
            return;
        }
        this.save(true);
    }

    // ---------- 破棄 ----------
    // 破棄前に最新の位置を同期で保存する (再生停止時など、書き込み完了が保証できない場面向け)。
    // 応答性を優先する呼び出し側は事前に save(true) を呼んでから dispose してもよい。
    dispose() {
        if (this._disposed) return;
        if (this._updateMemory()) {
            this._lastWriteAt = this._now();
            this._writeStorage(undefined);
        }
        this._disposed = true;
        this._flushScheduled = false;
        this._pendingResume = null;
        this._unsubscribeEngine();
        this._unsubscribePageLifecycle();
    }
}

(function exposeAudiobookProgress(root, manager) {
    if (root && (typeof root === "object" || typeof root === "function")) {
        root.AudiobookProgressManager = manager;
    }
})(
    typeof globalThis !== "undefined" ? globalThis : (typeof self !== "undefined" ? self : this),
    AudiobookProgressManager,
);

if (typeof module !== "undefined" && module && module.exports) {
    module.exports = {
        AudiobookProgressManager,
        AUDIOBOOK_PROGRESS_KEY,
        PLAYLIST_AUDIOBOOK_PROGRESS_KEY,
        AUDIOBOOK_PROGRESS_WRITE_INTERVAL_MS,
    };
}
