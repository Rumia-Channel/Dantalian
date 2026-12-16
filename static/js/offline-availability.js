// オフライン時のキャッシュ有無判定と、オンライン/オフライン状態の通知。
// 端末内 IndexedDB の EPUB キャッシュと音声キャッシュのメタ情報を読み取り、
// 一覧・詳細・プレイヤーが「キャッシュされていない本や曲」を同期的に判定できるようにする。
(function initOfflineAvailability() {
    "use strict";

    const EPUB_SCRIPT_PATH = "/js/epub-cache.js";
    const state = {
        offline: false,
        bookKeys: new Set(),
        audioSnapshot: {},
    };
    let epubCachePromise = null;
    let refreshPromise = null;
    let refreshQueued = false;

    function browserOffline() {
        try {
            return typeof navigator !== "undefined" && navigator && navigator.onLine === false;
        } catch {
            return false;
        }
    }

    function emit(type, detail) {
        try {
            if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
            const event = typeof CustomEvent === "function"
                ? new CustomEvent(type, { detail })
                : new Event(type);
            window.dispatchEvent(event);
        } catch {
            // 通知できない環境でも状態判定自体は継続する。
        }
    }

    function applyDocumentState() {
        try {
            if (typeof document !== "undefined" && document.documentElement) {
                document.documentElement.dataset.offline = state.offline ? "true" : "false";
            }
        } catch {}
    }

    function ensureEpubCache() {
        if (typeof window !== "undefined" && window.epubCache) return Promise.resolve(window.epubCache);
        if (epubCachePromise) return epubCachePromise;
        if (typeof document === "undefined" || typeof window === "undefined") return Promise.resolve(null);
        const version = window.DANTALIAN_ASSET_CACHE_KEY || window.DANTALIAN_ASSET_VERSION || "";
        const src = version
            ? `${EPUB_SCRIPT_PATH}?v=${encodeURIComponent(version)}`
            : EPUB_SCRIPT_PATH;
        epubCachePromise = new Promise((resolve) => {
            let existing = null;
            try {
                existing = Array.from(document.querySelectorAll("script[src]")).find((script) => {
                    try {
                        const url = new URL(script.getAttribute("src") || script.src, window.location.href);
                        return url.pathname === EPUB_SCRIPT_PATH;
                    } catch {
                        return false;
                    }
                }) || null;
            } catch {}
            if (existing && window.epubCache) {
                resolve(window.epubCache);
                return;
            }
            const script = existing || document.createElement("script");
            const finish = () => resolve(window.epubCache || null);
            script.addEventListener("load", () => {
                if (script.dataset) script.dataset.loaded = "true";
                finish();
            }, { once: true });
            script.addEventListener("error", () => {
                epubCachePromise = null;
                resolve(null);
            }, { once: true });
            if (!existing) {
                script.src = src;
                script.async = false;
                if (script.dataset) script.dataset.dantalianAsset = src;
                const target = document.head || document.body || document.documentElement;
                if (target && typeof target.appendChild === "function") target.appendChild(script);
                else { epubCachePromise = null; resolve(null); }
            }
        });
        return epubCachePromise;
    }

    async function loadBookCache() {
        const api = await ensureEpubCache();
        if (!api || typeof api.list !== "function") {
            state.bookKeys = new Set();
            return;
        }
        try {
            const entries = await api.list();
            const keys = new Set();
            for (const entry of entries || []) {
                if (entry && typeof entry.key === "string" && entry.key) keys.add(entry.key);
            }
            state.bookKeys = keys;
        } catch {
            state.bookKeys = new Set();
        }
    }

    async function loadAudioCache() {
        try {
            if (typeof window !== "undefined" && typeof window.getAudioCacheSnapshot === "function") {
                const snapshot = await window.getAudioCacheSnapshot();
                state.audioSnapshot = snapshot && typeof snapshot === "object" ? snapshot : {};
                return;
            }
        } catch {}
        state.audioSnapshot = {};
    }

    function refresh() {
        if (refreshPromise) {
            refreshQueued = true;
            return refreshPromise;
        }
        refreshPromise = Promise.all([loadBookCache(), loadAudioCache()])
            .catch(() => {})
            .then(() => {
                refreshPromise = null;
                emit("dantalian:offline-availability", { offline: state.offline });
                if (refreshQueued) {
                    refreshQueued = false;
                    void refresh();
                }
            });
        return refreshPromise;
    }

    function syncOfflineState(reason) {
        const next = browserOffline();
        const changed = next !== state.offline;
        state.offline = next;
        applyDocumentState();
        if (changed) emit("dantalian:offline-change", { offline: state.offline, reason });
    }

    function isOffline() {
        return state.offline;
    }

    function isBookFileAvailableOffline(file) {
        if (!state.offline) return true;
        if (!file || typeof file.file_hash !== "string" || !file.file_hash) return false;
        return state.bookKeys.has(`epub:${file.file_hash}`);
    }

    function isBookAvailableOffline(item) {
        if (!state.offline) return true;
        if (!item || typeof item !== "object") return false;
        if (item.sourceType === "narou") {
            const id = item.narou_id != null ? item.narou_id : item.originalId;
            if (id == null) return false;
            const source = typeof item.source === "string" ? item.source : "";
            const client = typeof window !== "undefined" ? window.narouClient : null;
            let key = "";
            try {
                if (client && typeof client.bookKey === "function") {
                    key = String(client.bookKey(id, { source }) || "");
                }
            } catch {}
            if (key && state.bookKeys.has(key)) return true;
            if (!source) {
                const prefix = `narou:${id}@`;
                for (const cachedKey of state.bookKeys) {
                    if (cachedKey.startsWith(prefix)) return true;
                }
            }
            return false;
        }
        const files = Array.isArray(item.files) ? item.files : [];
        return files.some((file) => isBookFileAvailableOffline(file));
    }

    function isTrackAvailableOffline(track) {
        if (!state.offline) return true;
        if (!track || typeof track.file_hash !== "string" || !track.file_hash) return false;
        if (typeof window !== "undefined" && typeof window.audioCacheHasTrack === "function") {
            try {
                return Boolean(window.audioCacheHasTrack(state.audioSnapshot, track));
            } catch {
                return false;
            }
        }
        return false;
    }

    function isAlbumAvailableOffline(cd) {
        if (!state.offline) return true;
        if (!cd || !Array.isArray(cd.tracks)) return false;
        return cd.tracks.some((track) => track && track.file_hash && isTrackAvailableOffline(track));
    }

    function isPlaylistAvailableOffline(playlist) {
        if (!state.offline) return true;
        if (!playlist || !Array.isArray(playlist.tracks)) return false;
        return playlist.tracks.some((entry) =>
            entry && entry.track && entry.track.file_hash && isTrackAvailableOffline(entry.track));
    }

    function isItemAvailableOffline(item) {
        if (!state.offline) return true;
        if (!item || typeof item !== "object") return false;
        if (item.sourceType === "cd") return isAlbumAvailableOffline(item);
        return isBookAvailableOffline(item);
    }

    state.offline = browserOffline();
    applyDocumentState();

    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("offline", () => {
            syncOfflineState("offline");
            void refresh();
        });
        window.addEventListener("online", () => {
            syncOfflineState("online");
            void refresh();
        });
        window.addEventListener("pageshow", () => {
            syncOfflineState("pageshow");
            void refresh();
        });
        window.addEventListener("dantalian:epub-cache-changed", () => { void refresh(); });
        window.addEventListener("dantalian:audio-cache-changed", () => { void refresh(); });
    }
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        document.addEventListener("visibilitychange", () => {
            if (document.visibilityState !== "visible") return;
            syncOfflineState("visibilitychange");
            void refresh();
        });
    }
    void refresh();

    const api = Object.freeze({
        isOffline,
        refresh,
        isBookAvailableOffline,
        isBookFileAvailableOffline,
        isTrackAvailableOffline,
        isAlbumAvailableOffline,
        isPlaylistAvailableOffline,
        isItemAvailableOffline,
    });
    if (typeof window !== "undefined") window.OfflineAvailability = api;
    if (typeof module !== "undefined" && module && module.exports) module.exports = api;
})();