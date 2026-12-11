// 読書ページ (/vendor/bibi/dantalian.html) 用の音声ミニプレイヤー。
// SPA とは別のトップレベルページで、localStorage に保存された「最後のキュー」の snapshot を復元し、
// 読書中の音声再生と Media Session (ロック画面 / バックグラウンド) 再生を可能にする。
// クラシックスクリプトとして読み込む (ES module ではない)。UI はこのファイル内で完結する。
(function readerPlayerBootstrap() {
    "use strict";

    function readerPlayerRoot() {
        if (typeof globalThis !== "undefined" && globalThis) return globalThis;
        if (typeof window !== "undefined" && window) return window;
        return null;
    }

    function readerPlayerWindow() {
        return typeof window !== "undefined" && window ? window : null;
    }

    function readerPlayerDocument() {
        return typeof document !== "undefined" && document ? document : null;
    }

    function readerPlayerFiniteNumber(value) {
        if (value === null || value === undefined || typeof value === "boolean") return null;
        const number = Number(value);
        return Number.isFinite(number) ? number : null;
    }

    function readerPlayerTrackTitle(track) {
        if (!track || typeof track !== "object") return "";
        return String(track.title || track.file_name || "").trim();
    }

    // 再生位置の表示整形 (m:ss / h:mm:ss)。
    function readerPlayerFormatTime(seconds) {
        const total = Math.max(0, Math.floor(readerPlayerFiniteNumber(seconds) || 0));
        const hours = Math.floor(total / 3600);
        const minutes = Math.floor((total % 3600) / 60);
        const rest = total % 60;
        const minuteText = hours > 0 ? String(minutes).padStart(2, "0") : String(minutes);
        return (hours > 0 ? `${hours}:${minuteText}` : minuteText) + ":" + String(rest).padStart(2, "0");
    }

    // snapshot の指定位置のアルバム。復元するキューは通常 1 枚のアルバム (またはそのプレイリスト)。
    function readerPlayerAlbumAt(entries, index) {
        const entry = entries && Number.isInteger(index) && index >= 0 ? entries[index] : null;
        return entry && entry.album && typeof entry.album === "object" ? entry.album : null;
    }

    // オーディオブックの保存済み位置を progressManager から取り出す。
    // getProgress は { id, media_type, tracks } の形で照合するため、snapshot から擬似 CD を組み立てる。
    function readerPlayerSavedPosition(progressManager, album, entries) {
        if (!progressManager || typeof progressManager.getProgress !== "function") return null;
        if (!album || album.media_type !== "audiobook" || album.id === undefined || album.id === null) return null;
        const tracks = [];
        for (const entry of entries) {
            if (entry && entry.track && entry.track.file_hash) tracks.push(entry.track);
        }
        try {
            return progressManager.getProgress({ id: album.id, media_type: album.media_type, tracks });
        } catch {
            return null;
        }
    }

    function start() {
        const root = readerPlayerRoot();
        if (!root || typeof root.getAudioRuntime !== "function" || !root.PlayerQueueSnapshot) return;
        const snapshotApi = root.PlayerQueueSnapshot;
        if (typeof snapshotApi.restore !== "function") return;

        let snapshot = null;
        try {
            snapshot = snapshotApi.restore();
        } catch {
            snapshot = null;
        }
        // 保存されたキューが無ければ何も表示しない。
        if (!snapshot || !Array.isArray(snapshot.entries) || snapshot.entries.length === 0) return;

        // runtime.ensure() が engine / progressManager / mediaSession を遅延生成してくれる。
        let runtime;
        try {
            runtime = root.getAudioRuntime().ensure();
        } catch {
            return;
        }
        const engine = runtime && runtime.engine;
        if (!engine || typeof engine.loadQueue !== "function") return;

        // キューを復元する (自動再生はしない。再生はユーザー操作から始める)。
        const savedIndex = readerPlayerFiniteNumber(snapshot.index);
        let startIndex = savedIndex === null ? 0 : Math.max(0, Math.trunc(savedIndex));
        startIndex = Math.min(startIndex, snapshot.entries.length - 1);
        const album = readerPlayerAlbumAt(snapshot.entries, startIndex);
        const saved = readerPlayerSavedPosition(runtime.progressManager, album, snapshot.entries);
        if (saved && saved.track) {
            const resumeIndex = snapshot.entries.findIndex(
                (entry) => entry && entry.track && entry.track.id === saved.track.id,
            );
            if (resumeIndex >= 0) startIndex = resumeIndex;
        }
        try {
            engine.loadQueue(snapshot.entries, startIndex);
        } catch {
            return;
        }
        // オーディオブックの「続きから再生」: 長さ確定後に保存済み位置へ移動する予約。
        const progressManager = runtime.progressManager;
        if (saved && saved.track && album && progressManager
            && typeof progressManager.scheduleResume === "function") {
            try {
                progressManager.scheduleResume(album.id, saved.track.id, saved.position);
            } catch {
                // 位置復元の予約に失敗しても再生自体は続けられる。
            }
        }

        buildPlayer(runtime, engine);
    }

    function buildPlayer(runtime, engine) {
        const doc = readerPlayerDocument();
        const win = readerPlayerWindow();
        if (!doc || !doc.body || !win) return;

        const player = doc.createElement("div");
        player.id = "dantalian-reader-player";
        player.className = "reader-player";
        player.setAttribute("data-expanded", "false");

        // 展開時の操作行 (シークバー・前後・閉じる)。初期状態では非表示。
        const controls = doc.createElement("div");
        controls.className = "reader-player-controls";
        controls.hidden = true;

        const prevButton = doc.createElement("button");
        prevButton.type = "button";
        prevButton.className = "reader-player-button reader-player-prev";
        prevButton.setAttribute("aria-label", "前の曲");
        prevButton.textContent = "⏮";

        const seek = doc.createElement("input");
        seek.type = "range";
        seek.className = "reader-player-seek";
        seek.min = "0";
        seek.max = "1000";
        seek.step = "any";
        seek.value = "0";
        seek.setAttribute("aria-label", "再生位置");

        const timeLabel = doc.createElement("span");
        timeLabel.className = "reader-player-time";
        timeLabel.textContent = "0:00";

        const nextButton = doc.createElement("button");
        nextButton.type = "button";
        nextButton.className = "reader-player-button reader-player-next";
        nextButton.setAttribute("aria-label", "次の曲");
        nextButton.textContent = "⏭";

        const closeButton = doc.createElement("button");
        closeButton.type = "button";
        closeButton.className = "reader-player-button reader-player-close";
        closeButton.setAttribute("aria-label", "プレイヤーを閉じる");
        closeButton.textContent = "✕";

        controls.append(prevButton, seek, timeLabel, nextButton, closeButton);

        // 常時表示の行 (再生/一時停止 + 曲名)。曲名部分のタップで展開する。
        const main = doc.createElement("div");
        main.className = "reader-player-main";

        const playButton = doc.createElement("button");
        playButton.type = "button";
        playButton.className = "reader-player-button reader-player-play";
        playButton.setAttribute("aria-label", "再生");
        playButton.textContent = "▶";

        const titleButton = doc.createElement("button");
        titleButton.type = "button";
        titleButton.className = "reader-player-title";
        titleButton.setAttribute("aria-expanded", "false");
        titleButton.textContent = readerPlayerTrackTitle(engine.current());

        main.append(playButton, titleButton);
        player.append(controls, main);

        let seeking = false;
        const detach = [];

        function subscribe(event, handler) {
            try {
                const off = engine.on(event, handler);
                if (typeof off === "function") detach.push(off);
            } catch {
                // 購読に失敗しても再生自体は続ける。
            }
        }

        // ロック画面 / 通知のコントロールとメタデータを最新化する。
        function syncMediaSession() {
            const session = runtime.mediaSession;
            if (session && typeof session.sync === "function") {
                try {
                    session.sync();
                } catch {
                    // Media Session の失敗は再生に影響させない。
                }
            }
        }

        function enginePlaying() {
            try {
                return engine.isPlaying === true;
            } catch {
                return false;
            }
        }

        function currentDuration() {
            let duration = 0;
            try {
                duration = typeof engine.getDuration === "function" ? engine.getDuration() : 0;
            } catch {
                duration = 0;
            }
            const number = readerPlayerFiniteNumber(duration);
            return number !== null && number > 0 ? number : 0;
        }

        function currentPosition() {
            let position = 0;
            try {
                position = typeof engine.getPosition === "function" ? engine.getPosition() : 0;
            } catch {
                position = 0;
            }
            const number = readerPlayerFiniteNumber(position);
            return number !== null && number >= 0 ? number : 0;
        }

        function renderTime() {
            const duration = currentDuration();
            const raw = currentPosition();
            const position = duration > 0 ? Math.min(raw, duration) : raw;
            timeLabel.textContent = duration > 0
                ? `${readerPlayerFormatTime(position)} / ${readerPlayerFormatTime(duration)}`
                : readerPlayerFormatTime(position);
            if (!seeking) seek.value = String(duration > 0 ? Math.round((position / duration) * 1000) : 0);
        }

        function renderPlayState() {
            const playing = enginePlaying();
            playButton.textContent = playing ? "⏸" : "▶";
            playButton.setAttribute("aria-label", playing ? "一時停止" : "再生");
            player.setAttribute("data-playing", playing ? "true" : "false");
        }

        function renderTrack() {
            titleButton.textContent = readerPlayerTrackTitle(engine.current());
            renderTime();
        }

        function setExpanded(expanded) {
            controls.hidden = !expanded;
            player.setAttribute("data-expanded", expanded ? "true" : "false");
            titleButton.setAttribute("aria-expanded", expanded ? "true" : "false");
        }

        playButton.addEventListener("click", () => {
            try {
                if (enginePlaying()) engine.pause();
                else engine.play();
            } catch {
                // 再生操作の失敗は表示に影響させない。
            }
        });

        titleButton.addEventListener("click", () => {
            setExpanded(player.getAttribute("data-expanded") !== "true");
        });

        prevButton.addEventListener("click", () => {
            try {
                engine.prev();
            } catch {
                // 失敗は無視する。
            }
        });

        nextButton.addEventListener("click", () => {
            try {
                engine.next();
            } catch {
                // 失敗は無視する。
            }
        });

        // シークは currentTime への代入で行う (0..1000 の割合から長さへ換算)。
        seek.addEventListener("input", () => {
            seeking = true;
            const duration = currentDuration();
            if (duration <= 0) return;
            const fraction = Math.min(Math.max(Number(seek.value) / 1000, 0), 1);
            try {
                if (engine.audio) engine.audio.currentTime = fraction * duration;
            } catch {
                // 代入失敗は表示に影響させない。
            }
        });

        seek.addEventListener("change", () => {
            seeking = false;
            renderTime();
        });

        // 閉じたらそのページセッションでは非表示。購読も解除して更新を止める。
        closeButton.addEventListener("click", () => {
            detach.forEach((off) => {
                try {
                    off();
                } catch {
                    // 解除失敗は無害。
                }
            });
            player.remove();
        });

        subscribe("trackchange", () => {
            renderTrack();
            syncMediaSession();
        });
        subscribe("playstate", () => {
            renderPlayState();
            syncMediaSession();
        });
        subscribe("time", () => {
            if (!seeking) renderTime();
        });
        subscribe("duration", () => {
            renderTime();
        });

        renderTrack();
        renderPlayState();
        syncMediaSession();
        doc.body.appendChild(player);
    }

    function boot() {
        // SPA の Managed Embedded (iframe) 内では起動しない。iframe 内でミニプレイヤーを
        // 立てると、ホスト SPA のプレイヤーと別の音声要素・Media Session が競合する。
        // 埋め込み時の音声はホスト側の永続プレイヤーが担う (preservesAudio)。
        const win = readerPlayerWindow();
        if (win && win.self !== win.top) return;
        const doc = readerPlayerDocument();
        if (doc && doc.readyState === "loading") {
            doc.addEventListener("DOMContentLoaded", () => start(), { once: true });
        } else {
            start();
        }
    }

    function exposeReaderPlayer(root) {
        if (!root || (typeof root !== "object" && typeof root !== "function")) return;
        root.dantalianReaderPlayer = { start };
    }

    exposeReaderPlayer(readerPlayerRoot());
    exposeReaderPlayer(readerPlayerWindow());
    boot();
})();
