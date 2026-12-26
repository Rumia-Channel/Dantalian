// Media Session (ロック画面 / 通知 / メディアキー) と再生エンジンを結びつける。
// UI には依存しない。表示名やカバー URL は呼び出し側から注入する。
//
//   const session = new MediaSessionController(engine, {
//       getArtistName: (album) => artistText,
//       getCoverUrl: (album) => "/images/cover.jpg",
//   });
//   session.sync();      // 現在の状態を即時反映する (生成直後にも 1 回呼ばれる)
//   session.dispose();   // 購読とアクションハンドラを破棄する
//
// 対応していない環境 (navigator.mediaSession が無い) ではすべての操作が無害な no-op になる。

const MEDIA_SESSION_POSITION_INTERVAL_MS = 1000;
// seekbackward / seekforward の seekOffset は省略され得る。その場合は 10 秒を既定値にする。
const MEDIA_SESSION_DEFAULT_SEEK_OFFSET_SECONDS = 10;

// 拡張子から artwork の MIME タイプを決める。不明な形式はブラウザ側の推測に任せる。
const MEDIA_SESSION_ARTWORK_TYPES = {
    png: "image/png",
    webp: "image/webp",
    svg: "image/svg+xml",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    jfif: "image/jpeg",
    gif: "image/gif",
    avif: "image/avif",
    bmp: "image/bmp",
};

function mediaSessionArtworkType(url) {
    if (!url) return undefined;
    try {
        const path = new URL(url, "https://localhost/").pathname;
        const name = path.slice(path.lastIndexOf("/") + 1);
        if (!name.includes(".")) return undefined;
        const extension = name.split(".").pop().toLowerCase();
        return Object.prototype.hasOwnProperty.call(MEDIA_SESSION_ARTWORK_TYPES, extension)
            ? MEDIA_SESSION_ARTWORK_TYPES[extension]
            : undefined;
    } catch {
        return undefined;
    }
}

function mediaSessionFiniteNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

class MediaSessionController {
    constructor(engine, options = {}) {
        if (!engine) throw new Error("MediaSessionController requires an engine");
        const settings = options && typeof options === "object" ? options : {};
        this.engine = engine;
        this.getArtistName = typeof settings.getArtistName === "function"
            ? settings.getArtistName
            : (album) => (album && (album.artist_name || album.artist || album.title)) || "";
        this.getCoverUrl = typeof settings.getCoverUrl === "function"
            ? settings.getCoverUrl
            : (album) => (album && album.cover_url) || null;
        this.diagnostics = settings.diagnostics || null;
        this._subscriptions = [];
        this._handlers = [];
        this._disposed = false;
        this._lastPositionAt = 0;
        this._metadataKey = null;
        this._lastPlaybackState = null;
        this._registerHandlers();
        this._subscribeEngine();
        this.sync();
    }

    // ---------- 環境 ----------
    _mediaSession() {
        if (typeof navigator === "undefined" || !navigator) return null;
        const session = navigator.mediaSession;
        return session && typeof session === "object" ? session : null;
    }

    _supportsPositionState() {
        const session = this._mediaSession();
        return Boolean(session) && typeof session.setPositionState === "function";
    }

    _currentAlbum() {
        try {
            const entry = typeof this.engine.currentEntry === "function" ? this.engine.currentEntry() : null;
            return (entry && entry.album) || null;
        } catch {
            return null;
        }
    }

    _report(message, error) {
        const diagnostics = this.diagnostics;
        if (!diagnostics) return;
        const text = `[media-session] ${message}`;
        try {
            if (typeof diagnostics === "function") diagnostics(text, error);
            else if (typeof diagnostics.warn === "function") diagnostics.warn(text, error);
            else if (typeof diagnostics.log === "function") diagnostics.log(text, error);
        } catch {
            // 診断自体の失敗で再生制御を止めない。
        }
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
        this._subscribe("trackchange", (track) => this._onTrackChange(track));
        this._subscribe("playstate", (playing) => this._onPlayState(playing));
        this._subscribe("statechange", () => this.sync());
        this._subscribe("duration", () => this._onSeekSignal());
        this._subscribe("time", (position) => this._onTime(position));
        this._subscribe("empty", () => this._onEmpty());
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

    // ---------- アクション ----------
    _actions() {
        const engine = this.engine;
        const call = (name, ...args) => {
            if (typeof engine[name] !== "function") return undefined;
            try {
                return engine[name](...args);
            } catch (error) {
                this._report(`engine.${name} failed`, error);
                return undefined;
            }
        };
        return {
            play: () => { call("play"); },
            pause: () => { call("pause"); },
            stop: () => {
                // 停止は「再生を止めて先頭へ戻す」。stop() が無いエンジンは pause + seek(0) で代替する。
                if (typeof engine.stop === "function") call("stop");
                else {
                    call("pause");
                    this._seekTo(0);
                }
            },
            nexttrack: () => { call("next"); },
            previoustrack: () => { call("prev"); },
            seekto: (details) => {
                if (!details || typeof details !== "object") return;
                const position = mediaSessionFiniteNumber(details.seekTime);
                if (position === null) return;
                this._seekTo(position);
            },
            seekbackward: (details) => this._seekByOffset(details, "seekbackward"),
            seekforward: (details) => this._seekByOffset(details, "seekforward"),
        };
    }

    // 各アクションを個別の try/catch で登録する。未対応アクションの失敗が他を巻き込まないようにする。
    _registerHandlers() {
        const session = this._mediaSession();
        if (!session || typeof session.setActionHandler !== "function") return;
        const actions = this._actions();
        Object.keys(actions).forEach((action) => {
            const effect = actions[action];
            // 1 回の呼び出しで例外が出ても次の呼び出しへ影響させない。
            const handler = (details) => {
                try {
                    effect(details);
                } catch (error) {
                    this._report(`action "${action}" failed`, error);
                }
            };
            try {
                session.setActionHandler(action, handler);
                this._handlers.push({ action, handler });
            } catch (error) {
                // 未対応アクションの失敗はその 1 つだけに留める。handler は登録済みでないため破棄する。
                this._report(`action "${action}" is not supported`, error);
            }
        });
    }

    _clearHandlers() {
        const session = this._mediaSession();
        const clear = session && typeof session.setActionHandler === "function";
        const handlers = this._handlers;
        this._handlers = [];
        if (!clear) return;
        handlers.forEach(({ action }) => {
            try {
                session.setActionHandler(action, null);
            } catch (error) {
                this._report(`could not clear action "${action}"`, error);
            }
        });
    }

    // ---------- 再生位置 ----------
    _seekTo(position) {
        const target = mediaSessionFiniteNumber(position);
        if (target === null) return false;
        const duration = this._duration();
        const clamped = duration > 0 ? Math.min(Math.max(target, 0), duration) : Math.max(target, 0);
        if (typeof this.engine.setPosition === "function") {
            this.engine.setPosition(clamped, "media_controls");
            return true;
        }
        if (duration > 0 && typeof this.engine.seek === "function") {
            this.engine.seek(clamped / duration);
            return true;
        }
        return false;
    }

    _seekByOffset(details, action) {
        const rawOffset = details && typeof details === "object" ? details.seekOffset : undefined;
        const offset = rawOffset === undefined || rawOffset === null
            ? MEDIA_SESSION_DEFAULT_SEEK_OFFSET_SECONDS
            : mediaSessionFiniteNumber(rawOffset);
        if (offset === null || offset < 0) return;
        const delta = action === "seekforward" ? offset : -offset;
        this._seekTo(this._position() + delta);
    }

    _position() {
        try {
            const position = typeof this.engine.getPosition === "function" ? this.engine.getPosition() : 0;
            return mediaSessionFiniteNumber(position) || 0;
        } catch {
            return 0;
        }
    }

    _duration() {
        try {
            const duration = typeof this.engine.getDuration === "function" ? this.engine.getDuration() : 0;
            const number = mediaSessionFiniteNumber(duration);
            return number !== null && number > 0 ? number : 0;
        } catch {
            return 0;
        }
    }

    _positionNow() {
        // performance.now() を優先する。ShadowRealm などで performance が host のオブジェクト
        // として渡っている場合は呼び出しに失敗するので Date.now() へ退避する。
        try {
            if (typeof performance !== "undefined" && performance && typeof performance.now === "function") {
                const now = Number(performance.now());
                if (Number.isFinite(now)) return now;
            }
        } catch {}
        return Date.now();
    }

    // 位置状態を反映する。time イベントは間引く (既定 1000ms) が、最初の time は必ず書く
    // (エンジンの読み込みは非同期なので、生成時の sync ではまだ長さが 0 のことが多い)。
    // force 時 (seek / duration / playstate / trackchange) は常に書き込む。
    // 不正値では書き込まず、必要なら古い値を捨てる。
    _updatePositionState(force = false) {
        if (this._disposed || !this._supportsPositionState()) return false;
        if (!force) {
            const now = this._positionNow();
            if (this._lastPositionAt !== 0 && now - this._lastPositionAt < MEDIA_SESSION_POSITION_INTERVAL_MS) {
                return false;
            }
            this._lastPositionAt = now;
        }
        const duration = this._duration();
        let position = this._position();
        // NaN / Infinity / 長さ不明 / 位置が長さ超過、のいずれかでは setPositionState を呼ばない。
        if (!(duration > 0) || !Number.isFinite(position)) return false;
        position = Math.min(Math.max(position, 0), duration);
        try {
            navigator.mediaSession.setPositionState({
                duration,
                playbackRate: this._playbackRate(),
                position,
            });
            return true;
        } catch (error) {
            this._report("setPositionState failed", error);
            return false;
        }
    }

    _playbackRate() {
        try {
            const rate = this.engine.audio && this.engine.audio.playbackRate;
            const number = mediaSessionFiniteNumber(rate);
            return number !== null && number > 0 && number < Infinity ? number : 1;
        } catch {
            return 1;
        }
    }

    // ---------- メタデータ ----------
    _describeTrack(track) {
        if (!track) return null;
        const album = this._currentAlbum();
        const fallbackAlbum = album && typeof album === "object" ? album : null;
        const title = String(track.title || (fallbackAlbum && fallbackAlbum.title) || "").trim();
        let artist = "";
        try {
            artist = this.getArtistName(fallbackAlbum, track);
        } catch (error) {
            this._report("getArtistName failed", error);
        }
        if (!artist && fallbackAlbum) artist = fallbackAlbum.artist_name || fallbackAlbum.artist || "";
        let coverUrl = null;
        try {
            coverUrl = this.getCoverUrl(fallbackAlbum, track);
        } catch (error) {
            this._report("getCoverUrl failed", error);
        }
        if (!coverUrl && track.cover_url) coverUrl = track.cover_url;
        return {
            title,
            artist: String(artist || "").trim(),
            album: String((fallbackAlbum && fallbackAlbum.title) || "").trim(),
            coverUrl: coverUrl ? String(coverUrl) : null,
        };
    }

    _artwork(coverUrl) {
        if (!coverUrl) return [];
        let absolute;
        try {
            const base = typeof location !== "undefined" && location && location.href
                ? location.href
                : "https://localhost/";
            absolute = new URL(coverUrl, base).href;
        } catch {
            return [];
        }
        const artwork = { src: absolute };
        const type = mediaSessionArtworkType(absolute);
        if (type) artwork.type = type;
        return [artwork];
    }

    // 同じ内容のメタデータは再生成も再代入もしない。状態遷移のたびに新しい MediaMetadata を
    // 代入すると、ロック画面や通知のコントロールがリセットされることがある。
    _updateMetadata() {
        const session = this._mediaSession();
        if (!session) return false;
        const track = typeof this.engine.current === "function" ? this.engine.current() : null;
        const description = this._describeTrack(track);
        if (!description) {
            // 曲が無ければ前の曲のメタデータを残さない。
            if (this._metadataKey !== null) {
                try {
                    session.metadata = null;
                } catch (error) {
                    this._report("could not clear metadata", error);
                }
                this._metadataKey = null;
            }
            return false;
        }
        const artwork = this._artwork(description.coverUrl);
        const key = JSON.stringify([description.title, description.artist, description.album, artwork]);
        if (key === this._metadataKey) return false;
        const MetadataClass = typeof MediaMetadata === "function" ? MediaMetadata : null;
        if (!MetadataClass) return false;
        try {
            session.metadata = new MetadataClass({
                title: description.title,
                artist: description.artist,
                album: description.album,
                artwork: Array.from(artwork, (item) => ({ ...item })),
            });
            this._metadataKey = key;
            return true;
        } catch (error) {
            this._report("could not set metadata", error);
            return false;
        }
    }

    _updatePlaybackState() {
        const session = this._mediaSession();
        if (!session) return false;
        const state = this._computePlaybackState();
        return this._setPlaybackState(state);
    }

    _setPlaybackState(state) {
        const session = this._mediaSession();
        if (!session) return false;
        // 同じ状態を書き直さない。ブラウザの MediaSession.playbackState は読み出すと内部的に
        // 状態を送り出すため、読み出さずに直近に書いた値で比較する。
        if (this._lastPlaybackState === state) return false;
        try {
            session.playbackState = state;
            this._lastPlaybackState = state;
            return true;
        } catch (error) {
            this._report("could not set playbackState", error);
            return false;
        }
    }

    _currentEngineTrack() {
        try {
            return typeof this.engine.current === "function" ? this.engine.current() : null;
        } catch {
            return null;
        }
    }

    _isEnginePlaying() {
        try {
            const playing = this.engine.isPlaying;
            if (typeof playing === "boolean") return playing;
            const audio = this.engine.audio;
            return Boolean(audio) && audio.paused === false && audio.ended !== true;
        } catch {
            return false;
        }
    }

    // 曲の自然終了から次曲の再生開始までの間、エンジンは resolving / loading /
    // transitioning / buffering を通過する。この間に実メディア要素が一時的に
    // paused でも、再生要求が維持されている限り paused を通知してはならない。
    // OS / ブラウザへ「停止した」と伝わり、ロック画面上の次曲再生を中断させる
    // おそれがあるため、継続中の再生セッションとして playing を維持する。
    _isEngineStartingOrBuffering() {
        const engine = this.engine;
        try {
            if (!engine || engine.userPaused === true || engine.playRequested === false) return false;
            const state = typeof engine.state === "string" ? engine.state : "";
            return ["transitioning", "resolving", "loading", "buffering"].includes(state);
        } catch {
            return false;
        }
    }

    _computePlaybackState() {
        if (!this._currentEngineTrack()) return "none";
        if (this._isEngineStartingOrBuffering()) return "playing";
        return this._isEnginePlaying() ? "playing" : "paused";
    }

    // ---------- イベント ----------
    _onTrackChange(track) {
        // duration / time が届く前でも位置状態は長さ 0 として安全に弾かれる。
        this._lastPositionAt = 0;
        this._updateMetadata();
        this._updatePlaybackState();
        this._updatePositionState(true);
    }

    _onPlayState(playing) {
        // 曲間の移行・読み込み中に古い pause 由来の false が届いても、
        // 継続中の再生セッションを paused に落とさない。
        if (!playing && this._isEngineStartingOrBuffering()) return;
        // 曲が無ければ none。生成時の sync より前でも最後に届いた playstate を優先する。
        const state = !this._currentEngineTrack() ? "none" : (playing ? "playing" : "paused");
        this._setPlaybackState(state);
        this._updatePositionState(true);
    }

    _onSeekSignal() {
        this._updatePositionState(true);
    }

    _onTime() {
        this._updatePositionState(false);
    }

    _onEmpty() {
        this._metadataKey = null;
        const session = this._mediaSession();
        if (!session) return;
        try {
            session.metadata = null;
        } catch (error) {
            this._report("could not clear metadata", error);
        }
        this._setPlaybackState("none");
    }

    // ---------- 公開 API ----------
    // 現在のエンジン状態を Media Session へ即時反映する。購読の再設定は行わない。
    sync() {
        if (this._disposed) return;
        this._updateMetadata();
        this._updatePlaybackState();
        this._updatePositionState(true);
    }

    dispose() {
        if (this._disposed) return;
        this._disposed = true;
        this._unsubscribeEngine();
        this._clearHandlers();
        const session = this._mediaSession();
        if (session) {
            try {
                session.metadata = null;
            } catch (error) {
                this._report("could not clear metadata", error);
            }
            this._setPlaybackState("none");
        }
        this._metadataKey = null;
    }
}

(function exposeMediaSessionController(root, controller) {
    if (root && (typeof root === "object" || typeof root === "function")) {
        root.MediaSessionController = controller;
    }
    if (root && typeof root === "object") {
        root.mediaSessionArtworkType = mediaSessionArtworkType;
    }
})(
    typeof globalThis !== "undefined" ? globalThis : (typeof self !== "undefined" ? self : this),
    MediaSessionController,
);

if (typeof module !== "undefined" && module && module.exports) {
    module.exports = { MediaSessionController, mediaSessionArtworkType };
}
