// SPA と読書ページ (/vendor/bibi/dantalian.html) の間で「最後に再生していたキュー」を
// 受け渡す localStorage スナップショット。クラシックスクリプトとして読み込む (ES module ではない)。
//
//   PlayerQueueSnapshot.capture(engine.queue, engine.index);  // キューの snapshot を保存
//   PlayerQueueSnapshot.restore();                            // { entries, index, savedAt } | null
//   PlayerQueueSnapshot.clear();                             // snapshot を破棄
//
// 保存するのは復元に必要なフィールドだけ。大きすぎる保存は quota (QuotaExceededError) に
// 当たるためエントリ数は 300 件までとし、書き込み失敗は握りつぶして再生を妨げない。

const PLAYER_QUEUE_SNAPSHOT_KEY = "dantalian_player_queue_v1";
const PLAYER_QUEUE_SNAPSHOT_MAX_ENTRIES = 300;

function playerQueueSnapshotStorage() {
    try {
        if (typeof localStorage === "undefined" || !localStorage) return null;
        return localStorage;
    } catch {
        return null;
    }
}

function playerQueueSnapshotFiniteNumber(value) {
    if (value === null || value === undefined || typeof value === "boolean") return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

// エントリ { track, album } から復元に必要なフィールドだけを直列化する。
// それ以外 (サイズ・歌詞・トラック一覧など) は保存しない。file_hash の無い曲は復元できないので除外する。
function playerQueueSnapshotSerializeEntry(entry) {
    if (!entry || typeof entry !== "object") return null;
    const track = entry.track && typeof entry.track === "object" ? entry.track : null;
    if (!track || !track.file_hash) return null;
    const album = entry.album && typeof entry.album === "object" ? entry.album : null;
    return {
        track: {
            id: track.id,
            file_hash: track.file_hash,
            file_name: track.file_name,
            title: track.title,
            track_number: track.track_number,
            disc_number: track.disc_number,
        },
        album: album ? {
            id: album.id,
            title: album.title,
            media_type: album.media_type,
            artist_name: album.artist_name,
            cover_url: album.cover_url,
        } : null,
    };
}

const PlayerQueueSnapshot = {
    key: PLAYER_QUEUE_SNAPSHOT_KEY,
    maxEntries: PLAYER_QUEUE_SNAPSHOT_MAX_ENTRIES,

    // キューを snapshot として保存する。有効なエントリが 1 つも無いときは書かない。
    // 上限を超えた分は末尾から切り捨て、切り捨てで index が範囲外になったら clamp する。
    capture(engineQueueEntries, index) {
        const storage = playerQueueSnapshotStorage();
        if (!storage || typeof storage.setItem !== "function") return false;
        const source = Array.isArray(engineQueueEntries) ? engineQueueEntries : [];
        const entries = [];
        for (const entry of source) {
            const serialized = playerQueueSnapshotSerializeEntry(entry);
            if (serialized) entries.push(serialized);
            if (entries.length >= PLAYER_QUEUE_SNAPSHOT_MAX_ENTRIES) break;
        }
        if (entries.length === 0) return false;
        let startIndex = playerQueueSnapshotFiniteNumber(index);
        if (startIndex === null) startIndex = 0;
        startIndex = Math.min(Math.max(Math.trunc(startIndex), 0), entries.length - 1);
        try {
            storage.setItem(PLAYER_QUEUE_SNAPSHOT_KEY, JSON.stringify({
                entries,
                index: startIndex,
                savedAt: Date.now(),
            }));
            return true;
        } catch {
            // quota 超過・プライベートモードでは再生を妨げない。
            return false;
        }
    },

    // 保存済みの snapshot を読み出す。未保存・壊れた JSON・形が違う値は null。
    restore() {
        const storage = playerQueueSnapshotStorage();
        if (!storage || typeof storage.getItem !== "function") return null;
        let raw;
        try {
            raw = storage.getItem(PLAYER_QUEUE_SNAPSHOT_KEY);
        } catch {
            return null;
        }
        if (!raw) return null;
        let value;
        try {
            value = JSON.parse(raw);
        } catch {
            return null;
        }
        if (!value || typeof value !== "object" || Array.isArray(value)) return null;
        if (!Array.isArray(value.entries)) return null;
        const index = playerQueueSnapshotFiniteNumber(value.index);
        if (index === null) return null;
        const savedAt = playerQueueSnapshotFiniteNumber(value.savedAt);
        return {
            entries: value.entries,
            index,
            savedAt: savedAt === null ? 0 : savedAt,
        };
    },

    // snapshot を破棄する。読み取りや削除の失敗は握りつぶす。
    clear() {
        const storage = playerQueueSnapshotStorage();
        if (!storage || typeof storage.removeItem !== "function") return false;
        try {
            storage.removeItem(PLAYER_QUEUE_SNAPSHOT_KEY);
            return true;
        } catch {
            return false;
        }
    },
};

(function exposePlayerQueueSnapshot(root) {
    if (root && (typeof root === "object" || typeof root === "function")) {
        root.PlayerQueueSnapshot = PlayerQueueSnapshot;
    }
})(
    typeof globalThis !== "undefined" ? globalThis : (typeof self !== "undefined" ? self : this),
);

if (typeof module !== "undefined" && module && module.exports) {
    module.exports = {
        PlayerQueueSnapshot,
        PLAYER_QUEUE_SNAPSHOT_KEY,
        PLAYER_QUEUE_SNAPSHOT_MAX_ENTRIES,
    };
}
