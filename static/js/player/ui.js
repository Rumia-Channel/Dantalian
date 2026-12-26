// 再利用可能なプレイヤー UI コンポーネント。
//
// 状態モデル:
//   viewMode = 'live'   … フル表示中のアルバム = 再生中のアルバム (進行/ハイライトはライブ)
//            'idle'     … 何も再生していない、または別のキューを再生中に閲覧中 (プレビュー)
//   表示     = 'full' / 'mini' / 'closed'
//
// 挙動:
//   ・ライブラリのカードクリックは自動再生しない (閲覧/予約のみ)。
//   ・再生は「再生ボタン」または「トラッククリック」で初めて始まる。
//   ・再生中に別CDを開いても、既存キューは変更せずに閲覧だけ行う。
//   ・一覧に戻ると下部ミニバーで再生継続。ミニバークリックでフル表示へ。

function createPlayerUI(rootEl, options = {}) {
    const previousUi = rootEl.__dantalianPlayerUI;
    if (previousUi && typeof previousUi.dispose === "function") previousUi.dispose();
    rootEl.classList.add("player-root", "closed");
    rootEl.innerHTML = `
    <div class="player-overlay">
        <div class="player-ambient" aria-hidden="true">
            <div class="player-ambient-img" data-ambient="a"></div>
            <div class="player-ambient-img" data-ambient="b"></div>
            <div class="player-ambient-shade"></div>
        </div>
        <div class="player-shell">
            <header class="player-topbar">
                <button class="player-iconbtn player-back" data-act="back" aria-label="一覧に戻る" title="一覧に戻る">
                    <span class="material-icons">arrow_back</span>
                </button>
                <span class="player-eyebrow">
                    <span class="player-eyebrow-dot" data-el="status-dot"></span>
                    <span data-el="status-label">NOW PLAYING</span>
                </span>
                <button class="player-iconbtn player-queue-topbtn" data-act="toggle-queue" aria-label="再生キューを開く" title="再生キュー">
                    <span class="material-icons">queue_music</span>
                </button>
            </header>
            <main class="player-main">
                <section class="player-coverwrap">
                    <div class="player-cover" data-el="cover">
                        <img data-el="cover-img" src="" alt="" draggable="false">
                        <div class="player-cover-fallback" data-el="cover-fallback">
                            <span class="material-icons">album</span>
                        </div>
                    </div>
                </section>
                <section class="player-info">
                    <div class="player-titles">
                        <h2 class="player-track-title" data-el="track-title">—</h2>
                        <div class="player-album" data-el="album-title">—</div>
                        <div class="player-artist" data-el="artist-name">—</div>
                    </div>
                    <div class="player-tech" data-el="tech" aria-label="音声情報">
                        <span class="player-tech-chip"><span class="material-icons">graphic_eq</span><strong data-el="tech-format">AUDIO</strong></span>
                        <span class="player-tech-chip"><span class="material-icons">data_usage</span><strong data-el="tech-size">—</strong></span>
                    </div>
                    <div class="player-album-actions">
                        <button class="player-secondary-btn player-resume-btn" data-act="resume-audiobook" data-el="resume-button" hidden aria-label="オーディオブックを続きから再生" title="オーディオブックを続きから再生">
                            <span class="material-icons">play_circle</span><span data-el="resume-label">続きから再生</span>
                        </button>
                        <button class="player-secondary-btn" data-act="add-album" aria-label="このCDを再生キューに追加" title="このCDを再生キューに追加">
                            <span class="material-icons">playlist_add</span><span>CDをキューに追加</span>
                        </button>
                        <button class="player-secondary-btn" data-act="add-album-playlist" aria-label="このCDをプレイリストに追加" title="このCDをプレイリストに追加">
                            <span class="material-icons">playlist_add_check</span><span>プレイリストに追加</span>
                        </button>
                        <button class="player-secondary-btn player-playlist-edit-btn" data-act="edit-playlist" data-el="edit-playlist-button" hidden aria-label="このプレイリストを編集" title="このプレイリストを編集">
                            <span class="material-icons">edit</span><span>プレイリストを編集</span>
                        </button>
                        <button class="player-secondary-btn player-cache-btn" data-act="cache-album" data-el="cache-album-button" hidden aria-label="このCDをキャッシュに保存" title="このCDをキャッシュに保存">
                            <span class="material-icons" data-el="cache-album-icon">download_for_offline</span><span data-el="cache-album-label">キャッシュに保存</span>
                        </button>
                        <button class="player-secondary-btn player-playlist-delete-btn" data-act="remove-playlist" data-el="remove-playlist-button" hidden aria-label="このプレイリストを削除" title="このプレイリストを削除">
                            <span class="material-icons">delete</span><span>プレイリストを削除</span>
                        </button>
                    </div>
                    <div class="player-progress">
                        <div class="player-progress-bar" data-el="progress-bar" role="slider" aria-label="再生位置" tabindex="0" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-valuetext="0:00">
                            <div class="player-progress-fill" data-el="progress-fill"></div>
                            <div class="player-progress-thumb" data-el="progress-thumb"></div>
                        </div>
                        <div class="player-times">
                            <span data-el="time-current">0:00</span>
                            <span data-el="time-total">0:00</span>
                        </div>
                    </div>
                    <div class="player-controls">
                        <button class="player-iconbtn player-albumnav" data-act="prev-album" aria-label="前のアルバム" title="前のアルバム">
                            <span class="material-icons">album</span>
                            <span class="player-albumnav-chevron material-icons">chevron_left</span>
                        </button>
                        <button class="player-iconbtn player-ctrl" data-act="prev" aria-label="前の曲" title="前の曲">
                            <span class="material-icons">skip_previous</span>
                        </button>
                        <button class="player-playbtn" data-act="play" aria-label="再生/一時停止" title="再生/一時停止">
                            <span class="material-icons" data-el="play-icon">play_arrow</span>
                        </button>
                        <button class="player-iconbtn player-ctrl" data-act="next" aria-label="次の曲" title="次の曲">
                            <span class="material-icons">skip_next</span>
                        </button>
                        <button class="player-iconbtn player-albumnav" data-act="next-album" aria-label="次のアルバム" title="次のアルバム">
                            <span class="material-icons">album</span>
                            <span class="player-albumnav-chevron material-icons">chevron_right</span>
                        </button>
                    </div>
                    <div class="player-secondary-controls">
                        <button class="player-secondary-btn" data-act="shuffle" data-el="shuffle-button" aria-pressed="false" aria-label="シャッフル" title="シャッフル">
                            <span class="material-icons">shuffle</span><span>シャッフル</span>
                        </button>
                        <button class="player-secondary-btn" data-act="repeat" data-el="repeat-button" aria-pressed="false" aria-label="ループオフ" title="ループモード">
                            <span class="material-icons" data-el="repeat-icon">repeat</span><span data-el="repeat-label">オフ</span>
                        </button>
                        <button class="player-secondary-btn" data-act="toggle-queue" aria-label="再生キューを開く" title="再生キュー">
                            <span class="material-icons">queue_music</span><span>再生キュー</span>
                        </button>
                    </div>
                    <div class="player-volume">
                        <button class="player-iconbtn player-volbtn" data-act="mute" aria-label="ミュート" title="ミュート">
                            <span class="material-icons" data-el="vol-icon">volume_up</span>
                        </button>
                        <input type="range" data-el="volume" class="player-volslider" min="0" max="100" value="100" aria-label="音量">
                        <span class="player-volume-native-note" data-el="volume-native-note" hidden>端末の音量ボタンで調整</span>
                    </div>
                    <div class="player-tracklist-wrap">
                        <button class="player-tracklist-toggle" data-act="toggle-tracklist" aria-expanded="true">
                            <span class="player-tracklist-toggle-label">トラックリスト</span>
                            <span class="player-tracklist-count" data-el="tracklist-count"></span>
                            <span class="material-icons player-tracklist-caret">expand_more</span>
                        </button>
                        <ol class="player-tracklist" data-el="tracklist"></ol>
                    </div>
                </section>
            </main>
        </div>
        <div class="player-queue-backdrop" data-act="close-queue" aria-hidden="true"></div>
        <aside class="player-queue" data-el="queue-panel" aria-label="再生キュー" aria-hidden="true">
            <header class="player-queue-header">
                <div>
                    <span class="player-queue-kicker">PLAY QUEUE</span>
                    <h2>再生キュー</h2>
                </div>
                <div class="player-queue-header-actions">
                    <button class="player-queue-clear" data-act="clear-queue" aria-label="キューを空にする">クリア</button>
                    <button class="player-iconbtn" data-act="close-queue" aria-label="再生キューを閉じる" title="閉じる">
                        <span class="material-icons">close</span>
                    </button>
                </div>
            </header>
            <ol class="player-queue-list" data-el="queue-list"></ol>
        </aside>
    </div>
    <div class="player-mini">
        <div class="player-mini-progress"><div class="player-mini-progress-fill" data-el="mini-fill"></div></div>
        <div class="player-mini-body">
            <button class="player-mini-coverbtn" data-act="expand" aria-label="プレイヤーを開く">
                <img class="player-mini-cover" data-el="mini-cover" src="" alt="" draggable="false">
                <span class="player-mini-coverfallback" data-el="mini-cover-fallback"><span class="material-icons">album</span></span>
            </button>
            <div class="player-mini-text" data-act="expand">
                <div class="player-mini-title" data-el="mini-title">—</div>
                <div class="player-mini-artist" data-el="mini-artist">—</div>
            </div>
            <div class="player-mini-controls">
                <button class="player-mini-btn" data-act="prev" aria-label="前の曲" title="前の曲"><span class="material-icons">skip_previous</span></button>
                <button class="player-mini-btn player-mini-play" data-act="play" aria-label="再生/一時停止" title="再生/一時停止"><span class="material-icons" data-el="mini-play-icon">play_arrow</span></button>
                <button class="player-mini-btn" data-act="next" aria-label="次の曲" title="次の曲"><span class="material-icons">skip_next</span></button>
                <button class="player-mini-btn" data-act="toggle-queue" aria-label="再生キューを開く" title="再生キュー"><span class="material-icons">queue_music</span></button>
                <button class="player-mini-btn player-mini-close" data-act="close" aria-label="再生を停止" title="再生を停止"><span class="material-icons">close</span></button>
            </div>
        </div>
    </div>`;

    const $ = (sel) => rootEl.querySelector(sel);
    const el = {};
    rootEl.querySelectorAll("[data-el]").forEach((n) => { el[n.dataset.el] = n; });
    const ambientA = $('[data-ambient="a"]');
    const ambientB = $('[data-ambient="b"]');

    const runtime = options && typeof options === "object" && options.runtime
        ? options.runtime
        : (typeof getAudioRuntime === "function" ? getAudioRuntime() : null);
    const engine = runtime ? runtime.engine : null;
    if (!engine) throw new Error("Player audio runtime is not available");
    const runtimeProgress = runtime.progressManager || runtime.audiobookProgress || runtime.progress || null;
    const offlineApi = () => (typeof window !== "undefined" ? window.OfflineAvailability : null);
    const offlineTrackUnavailable = (track) => {
        const api = offlineApi();
        return Boolean(api && track && track.file_hash
            && typeof api.isTrackAvailableOffline === "function"
            && !api.isTrackAvailableOffline(track));
    };
    let disposed = false;
    const uiListeners = [];
    const engineListeners = [];
    let queueErrorTimer = null;

    function addUiListener(target, type, handler, listenerOptions) {
        if (!target || typeof target.addEventListener !== "function") return;
        target.addEventListener(type, handler, listenerOptions);
        uiListeners.push({ target, type, handler, listenerOptions });
    }

    function subscribeEngine(event, handler) {
        if (!engine || typeof engine.on !== "function") return;
        engine.on(event, handler);
        engineListeners.push({ event, handler });
    }

    let albums = [];
    let currentCd = null;     // 現在再生中の曲が属するアルバム
    let viewCd = null;        // フル表示中のアルバム
    let viewTrackId = null;   // フル表示で選択/再生中のトラック
    let viewMode = "idle";    // 'live' | 'idle'
    let fullVisible = false;
    let ambientFlip = false;
    let queueVisible = false;
    let metadataRequestId = 0;
    const metadataCache = new Map();
    let technicalTrackId = null;
    let currentSourceFormat = null;
    let currentSourceSize = null;

    // ---------- ユーティリティ ----------
    function formatTime(sec) {
        if (!isFinite(sec) || sec < 0) sec = 0;
        const m = Math.floor(sec / 60);
        const s = Math.floor(sec % 60);
        return `${m}:${String(s).padStart(2, "0")}`;
    }
    function coverUrl(cd) { return cd && cd.cover_url ? `/images/${cd.cover_url}` : null; }
    function playableTracks(cd) { return (cd.tracks || []).filter((t) => t.file_hash); }
    function firstPlayable(cd) { return playableTracks(cd)[0] || null; }
    function trackById(cd, id) { return (cd.tracks || []).find((t) => t.id === id) || null; }
    function isAudiobook(cd) { return !!cd && cd.media_type === "audiobook"; }
    function isAudiobookPlaylist(cd) {
        const playlistId = Number(cd && cd.playlist_id);
        const entries = cd && cd.playlistTrackEntries;
        return Number.isInteger(playlistId) && playlistId > 0
            && Array.isArray(entries) && entries.length > 0
            && entries.every((entry) => entry && entry.track && entry.cd
                && entry.cd.media_type === "audiobook");
    }
    function isResumableAudiobook(cd) {
        if (runtimeProgress && typeof runtimeProgress.isResumable === "function") {
            return runtimeProgress.isResumable(cd);
        }
        return isAudiobook(cd) || isAudiobookPlaylist(cd);
    }
    function callRuntimeProgress(method, ...args) {
        if (!runtimeProgress || typeof runtimeProgress[method] !== "function") return undefined;
        try {
            return runtimeProgress[method](...args);
        } catch {
            return undefined;
        }
    }
    function getAudiobookProgress(cd) {
        return callRuntimeProgress("getProgress", cd) || null;
    }
    function saveAudiobookProgress(force = false) {
        return callRuntimeProgress("save", force) === true;
    }
    function scheduleAudiobookResume(cdId, trackId, position) {
        return callRuntimeProgress("scheduleResume", cdId, trackId, position) === true;
    }
    function clearAudiobookResume() {
        callRuntimeProgress("clearPendingResume");
    }
    function applyPendingAudiobookResume() {
        return callRuntimeProgress("applyPendingResume") === true;
    }
    function parseDur(str) {
        if (!str) return 0;
        const p = String(str).split(":").map((x) => parseInt(x, 10));
        if (p.some((x) => isNaN(x))) return 0;
        return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
    }
    function formatBytes(bytes) {
        const value = Number(bytes);
        if (!Number.isFinite(value) || value <= 0) return "—";
        if (value >= 1024 ** 3) return `${(value / (1024 ** 3)).toFixed(1)} GB`;
        if (value >= 1024 ** 2) return `${(value / (1024 ** 2)).toFixed(1)} MB`;
        return `${Math.max(1, Math.round(value / 1024))} KB`;
    }
    function fallbackFileType(track) {
        const name = track && track.file_name ? track.file_name : "";
        const ext = name.includes(".") ? name.split(".").pop() : "audio";
        return ext.toUpperCase();
    }
    function paintTrackTechnicalInfo(track, metadata) {
        const fileType = currentSourceFormat && currentSourceFormat !== "original"
            ? currentSourceFormat.toUpperCase()
            : metadata && metadata.file_type
            ? String(metadata.file_type).toUpperCase()
            : fallbackFileType(track);
        const metadataSize = metadata && metadata.raw_size_bytes;
        const size = Number.isFinite(Number(currentSourceSize)) && Number(currentSourceSize) > 0
            ? currentSourceSize
            : metadataSize;
        el["tech-format"].textContent = fileType;
        el["tech-size"].textContent = formatBytes(size);
    }
    async function loadTrackTechnicalInfo(cd, track) {
        const requestId = ++metadataRequestId;
        if (!track) {
            technicalTrackId = null;
            currentSourceFormat = null;
            currentSourceSize = null;
            el.tech.hidden = true;
            return;
        }
        if (technicalTrackId !== track.id) {
            technicalTrackId = track.id;
            currentSourceFormat = null;
            currentSourceSize = null;
        }
        el.tech.hidden = false;
        paintTrackTechnicalInfo(track, metadataCache.get(track.id));
        const metadataCdId = track.cd_id || cd?.source_cd_id || cd?.id;
        if (metadataCache.has(track.id) || !metadataCdId) return;
        try {
            const res = await fetch(`/api/cds/${metadataCdId}/tracks/${track.id}/metadata`, { cache: "no-store" });
            if (!res.ok) return;
            const metadata = await res.json();
            metadataCache.set(track.id, metadata || {});
            if (requestId === metadataRequestId) paintTrackTechnicalInfo(track, metadata);
        } catch {}
    }
    function computeViewMode() {
        if (!viewCd) return "idle";
        if (currentCd && currentCd.id === viewCd.id) return "live";
        return "idle";
    }

    // ---------- アンビエント / カバー ----------
    function setAmbient(url) {
        const show = ambientFlip ? ambientA : ambientB;
        const hide = ambientFlip ? ambientB : ambientA;
        if (url) {
            show.style.backgroundImage = `url("${url}")`;
            show.classList.add("active");
            hide.classList.remove("active");
            ambientFlip = !ambientFlip;
        } else {
            ambientA.classList.remove("active");
            ambientB.classList.remove("active");
        }
    }
    function paintCover(cd) {
        const url = coverUrl(cd);
        if (url) {
            el["cover-img"].src = url; el["cover-img"].alt = cd.title || "";
            el["cover-img"].style.display = "block"; el["cover-fallback"].style.display = "none";
        } else {
            el["cover-img"].removeAttribute("src"); el["cover-img"].style.display = "none";
            el["cover-fallback"].style.display = "flex";
        }
        setAmbient(url);
    }
    function paintMiniCover(cd) {
        const url = coverUrl(cd);
        if (url) {
            el["mini-cover"].src = url; el["mini-cover"].style.display = "block";
            el["mini-cover-fallback"].style.display = "none";
        } else {
            el["mini-cover"].removeAttribute("src"); el["mini-cover"].style.display = "none";
            el["mini-cover-fallback"].style.display = "flex";
        }
    }

    function renderResumeButton() {
        if (!viewCd) return;
        const resume = getAudiobookProgress(viewCd);
        const showResume = !!resume && viewMode !== "live";
        el["resume-button"].hidden = !showResume;
        if (!showResume) return;
        const source = resume.sourceCd ? `${resume.sourceCd.title} / ` : "";
        el["resume-label"].textContent = `続きから再生 · ${source}${resume.track.title} (${formatTime(resume.position)})`;
    }

    async function updateAudioCacheButton(cd) {
        const button = el["cache-album-button"];
        if (!button) return;
        const requestId = (updateAudioCacheButton.requestId || 0) + 1;
        updateAudioCacheButton.requestId = requestId;
        const playlist = Number.isFinite(Number(cd && cd.playlist_id));
        const tracks = cd ? playableTracks(cd) : [];
        if (tracks.length === 0 || typeof getAudioCacheStatus !== "function" || typeof indexedDB === "undefined") {
            button.hidden = true;
            button.classList.remove("is-cached");
            return;
        }

        button.hidden = false;
        button.disabled = true;
        button.classList.remove("is-cached");
        button.setAttribute("aria-busy", "true");
        el["cache-album-label"].textContent = "キャッシュ状況を確認中…";
        try {
            const status = await getAudioCacheStatus(tracks);
            if (requestId !== updateAudioCacheButton.requestId || viewCd !== cd) return;
            const label = playlist ? "プレイリスト" : (isAudiobook(cd) ? "オーディオブック" : "CD");
            const allCached = status.allCached;
            button.classList.toggle("is-cached", allCached);
            el["cache-album-icon"].textContent = allCached ? "delete_sweep" : "download_for_offline";
            el["cache-album-label"].textContent = allCached
                ? "キャッシュを削除"
                : `キャッシュに保存 (${status.cached}/${status.total})`;
            button.disabled = false;
            button.removeAttribute("aria-busy");
            button.setAttribute("aria-label", allCached
                ? `この${label}のキャッシュを削除`
                : `この${label}をキャッシュに保存`);
            button.title = button.getAttribute("aria-label");
        } catch {
            button.removeAttribute("aria-busy");
            button.hidden = true;
        }
    }

    async function cacheCurrentAlbum() {
        const cd = viewCd;
        const playlist = Number.isFinite(Number(cd && cd.playlist_id));
        const tracks = cd ? playableTracks(cd) : [];
        if (!cd || tracks.length === 0
            || typeof getAudioCacheStatus !== "function" || typeof cacheAudioAlbum !== "function") return;

        const button = el["cache-album-button"];
        if (button.disabled) return;
        button.disabled = true;
        button.setAttribute("aria-busy", "true");
        try {
            const status = await getAudioCacheStatus(tracks);
            if (viewCd !== cd) return;
            const mediaLabel = playlist ? "プレイリスト" : (isAudiobook(cd) ? "オーディオブック" : "CD");
            const isRemoving = status.allCached;
            const pending = Math.max(status.total - status.cached, 0);
            const message = isRemoving
                ? `${mediaLabel}「${cd.title}」の端末キャッシュを削除しますか？`
                : `${mediaLabel}「${cd.title}」の未取得${pending}曲をこの端末に保存しますか？\nブラウザの容量を使用します。`;
            const confirmed = typeof showConfirm === "function"
                ? await showConfirm({ message, okLabel: isRemoving ? "削除" : "保存" })
                : window.confirm(message);
            if (!confirmed || viewCd !== cd) return;

            if (isRemoving) {
                await deleteAudioCacheAlbum(cd);
            } else {
                const result = await cacheAudioAlbum(cd, ({ index, total, phase }) => {
                    if (viewCd === cd) {
                        el["cache-album-label"].textContent = phase === "start"
                            ? `保存中 ${index}/${total}`
                            : `保存済み ${index}/${total}`;
                    }
                });
                if (result.failed.length > 0) {
                    window.alert(`${result.succeeded.length}曲を保存しました。${result.failed.length}曲は保存できませんでした。`);
                }
            }
        } catch (error) {
            window.alert(error?.message || "音声キャッシュの処理に失敗しました");
        } finally {
            button.removeAttribute("aria-busy");
            if (viewCd === cd) await updateAudioCacheButton(cd);
        }
    }

    // ---------- トラックリスト ----------
    function renderTracklist() {
        const cd = viewCd;
        if (!cd) { el.tracklist.innerHTML = ""; return; }
        const tracks = cd.tracks || [];
        const playlistMode = Number.isFinite(Number(cd.playlist_id));
        const playlistEntryByTrackId = new Map(
            (cd.playlistTrackEntries || []).map((entry) => [entry.track.id, entry])
        );
        const multiDisc = !playlistMode && ((cd.disc_count || 1) > 1 || tracks.some((t) => (t.disc_number || 1) > 1));
        let html = "";
        let lastDisc = null;
        let lastPlaylistCdId = null;
        for (const t of tracks) {
            const playlistEntry = playlistEntryByTrackId.get(t.id);
            const sourceCd = playlistEntry && playlistEntry.cd;
            if (playlistMode && sourceCd && sourceCd.id !== lastPlaylistCdId) {
                html += `
                <li class="player-tracklist-playlist-cd">
                    <span class="player-tracklist-playlist-cd-copy">
                        <strong>${escapeHtml(sourceCd.title)}</strong>
                        <small>${escapeHtml(getCdArtistName(sourceCd))}</small>
                    </span>
                    <button class="player-tracklist-playlist-cd-remove" data-act="remove-playlist-cd" data-cd-id="${sourceCd.id}" aria-label="${escapeAttr(sourceCd.title)}をプレイリストから削除" title="このCDをプレイリストから削除">
                        <span class="material-icons">delete_sweep</span><span>CDを削除</span>
                    </button>
                </li>`;
                lastPlaylistCdId = sourceCd.id;
            }
            const disc = t.disc_number || 1;
            if (multiDisc && disc !== lastDisc) { html += `<li class="player-tracklist-disc">DISC ${disc}</li>`; lastDisc = disc; }
            const playable = !!t.file_hash;
            const unavailableOffline = Boolean(playable && offlineTrackUnavailable(t));
            const num = String(t.track_number).padStart(2, "0");
            const playlistAction = playlistMode
                ? `<button class="player-track-playlist-remove" data-act="remove-playlist-track" data-track-id="${t.id}" data-track-title="${escapeAttr(t.title)}" aria-label="${escapeAttr(t.title)}をプレイリストから削除" title="プレイリストから削除"><span class="material-icons">playlist_remove</span></button>`
                : `<button class="player-track-playlist-add" data-act="add-track-playlist" data-track-id="${t.id}" aria-label="${escapeAttr(t.title)}をプレイリストに追加" title="プレイリストに追加"><span class="material-icons">playlist_add_check</span></button>`;
            const rowInteractive = playable && !unavailableOffline;
            html += `
            <li class="player-track${rowInteractive ? "" : " player-track--disabled"}${unavailableOffline ? " is-offline-unavailable" : ""}${t.id === viewTrackId ? " player-track--current" : ""}" data-track-id="${t.id}"${rowInteractive ? ` role="button" tabindex="0" aria-label="${escapeAttr(t.title)}を再生"` : ' aria-disabled="true"'}${unavailableOffline ? ' title="オフラインのため再生できません（キャッシュ未保存）"' : ""}>
                <span class="player-track-num">
                    <span class="player-track-num-text">${num}</span>
                    <span class="player-eq" aria-hidden="true"><i></i><i></i><i></i></span>
                </span>
                <span class="player-track-title-cell">${escapeHtml(t.title)}</span>
                <span class="player-track-dur">${t.duration ? escapeHtml(t.duration) : (playable ? "" : "—")}</span>
                ${playable && !unavailableOffline ? `<button class="player-track-add" data-act="add-track" data-track-id="${t.id}" aria-label="${escapeAttr(t.title)}をキューに追加" title="キューに追加"><span class="material-icons">playlist_add</span></button>` : ""}
                ${playlistMode || playable ? playlistAction : ""}
            </li>`;
        }
        el.tracklist.innerHTML = html || '<li class="player-track-empty">トラックがありません</li>';
        el["tracklist-count"].textContent = `${playableTracks(cd).length} 曲`;
    }

    function renderQueue() {
        const entries = engine.queue || [];
        if (entries.length === 0) {
            el["queue-list"].innerHTML = '<li class="player-queue-empty">再生中のトラックはありません</li>';
            return;
        }

        const orderedIndexes = engine.playOrder.length
            ? engine.playOrder
            : entries.map((_, index) => index);
        const currentPosition = orderedIndexes.indexOf(engine.index);
        let html = "";
        let previousAlbumId = null;
        orderedIndexes.forEach((queueIndex, displayIndex) => {
            const entry = entries[queueIndex];
            const track = entry.track;
            const album = entry.album;
            const albumId = album ? album.id : "unknown";
            if (albumId !== previousAlbumId) {
                const label = displayIndex === currentPosition ? "再生中" : (displayIndex > currentPosition ? "再生待ち" : "再生済み");
                html += `<li class="player-queue-section"><span>${label}</span><strong>${escapeHtml(album ? album.title : "音声ファイル")}</strong></li>`;
                previousAlbumId = albumId;
            }
            const active = queueIndex === engine.index;
            const unavailableOffline = Boolean(track && track.file_hash && offlineTrackUnavailable(track));
            html += `
            <li class="player-queue-track${active ? " is-current" : ""}${unavailableOffline ? " is-offline-unavailable" : ""}" data-queue-index="${queueIndex}"${unavailableOffline ? "" : ` role="button" tabindex="0" aria-label="${escapeAttr(track.title)}を再生"`}${unavailableOffline ? ' title="オフラインのため再生できません（キャッシュ未保存）"' : ""}>
                <span class="player-queue-track-index">${active ? '<span class="material-icons">equalizer</span>' : String(displayIndex + 1).padStart(2, "0")}</span>
                <span class="player-queue-track-copy">
                    <strong>${escapeHtml(track.title)}</strong>
                    <small>${escapeHtml(album ? album.title : (track.file_name || "音声ファイル"))}</small>
                </span>
                <span class="player-queue-track-duration">${track.duration ? escapeHtml(track.duration) : "—"}</span>
                <button class="player-queue-remove" data-act="remove-queue" data-queue-index="${queueIndex}" aria-label="${escapeAttr(track.title)}をキューから削除" title="キューから削除"><span class="material-icons">close</span></button>
            </li>`;
        });
        el["queue-list"].innerHTML = html;
        el["queue-list"].classList.toggle("is-playing", engine.isPlaying);
    }

    // ---------- フル表示描画 ----------
    function renderView() {
        if (!viewCd) return;
        const track = trackById(viewCd, viewTrackId) || firstPlayable(viewCd);
        viewTrackId = track ? track.id : viewTrackId;
        renderResumeButton();
        el["remove-playlist-button"].hidden = !Number.isFinite(Number(viewCd.playlist_id));
        el["edit-playlist-button"].hidden = !Number.isFinite(Number(viewCd.playlist_id));
        updateAudioCacheButton(viewCd);
        paintCover(viewCd);
        el["track-title"].textContent = track ? track.title : viewCd.title;
        el["album-title"].textContent = viewCd.title;
        el["artist-name"].textContent = getCdArtistName(viewCd);
        renderTracklist();
        loadTrackTechnicalInfo(viewCd, track);

        rootEl.classList.remove("view-live", "view-idle");
        rootEl.classList.add(`view-${viewMode}`);

        if (viewMode === "live") {
            const playing = engine.isPlaying;
            el["play-icon"].textContent = playing ? "pause" : "play_arrow";
            el.cover.classList.toggle("is-playing", playing);
            el["status-dot"].classList.toggle("is-playing", playing);
            el["status-label"].textContent = playing ? "NOW PLAYING" : "PAUSED";
            el.tracklist.classList.toggle("is-playing", playing);
            setViewProgress(engine.getPosition());
            const dur = engine.getDuration();
            el["time-total"].textContent = formatTime(dur > 0 ? dur : parseDur(track && track.duration));
        } else {
            // idle: プレビュー状態 (再生はビューのアルバムからは流れていない)
            el["play-icon"].textContent = "play_arrow";
            el.cover.classList.remove("is-playing");
            el.tracklist.classList.remove("is-playing");
            el["status-dot"].classList.remove("is-playing");
            el["status-label"].textContent = "PREVIEW";
            setViewProgress(0);
            el["time-total"].textContent = formatTime(parseDur(track && track.duration));
        }
    }

    function setViewProgress(pos) {
        const dur = engine.getDuration();
        const frac = (viewMode === "live" && dur > 0) ? Math.min(pos / dur, 1) : 0;
        const pct = (frac * 100).toFixed(3) + "%";
        el["progress-fill"].style.width = pct;
        el["progress-thumb"].style.left = pct;
        const posText = viewMode === "live" ? formatTime(pos) : "0:00";
        el["time-current"].textContent = posText;
        el["progress-bar"].setAttribute("aria-valuenow", String(Math.round(frac * 100)));
        el["progress-bar"].setAttribute("aria-valuetext", `${posText} / ${el["time-total"].textContent}`);
    }

    // ---------- ミニ描画 (常に再生中を反映) ----------
    function renderMini() {
        const t = engine.current();
        const entry = engine.currentEntry();
        if (entry && entry.album) currentCd = entry.album;
        el["mini-title"].textContent = t ? t.title : "—";
        el["mini-artist"].textContent = currentCd ? (getCdArtistName(currentCd) || currentCd.title) : "";
        if (currentCd) paintMiniCover(currentCd);
        const playing = engine.isPlaying;
        el["mini-play-icon"].textContent = playing ? "pause" : "play_arrow";
        renderQueue();
    }
    function setMiniProgress(pos) {
        const dur = engine.getDuration();
        const frac = dur > 0 ? Math.min(pos / dur, 1) : 0;
        el["mini-fill"].style.width = (frac * 100).toFixed(3) + "%";
    }


    // ---------- 表示切替 ----------
    function setVisibility(v) {
        rootEl.classList.remove("full", "mini", "closed");
        rootEl.classList.add(v);
        document.body.classList.remove("player-active", "player-mini-active");
        fullVisible = (v === "full");
        if (v === "full") document.body.classList.add("player-active");
        else if (v === "mini") document.body.classList.add("player-mini-active");
    }

    function setQueueVisibility(visible) {
        queueVisible = Boolean(visible);
        rootEl.classList.toggle("queue-open", queueVisible);
        el["queue-panel"].setAttribute("aria-hidden", String(!queueVisible));
        if (queueVisible) renderQueue();
    }

    // ---------- 再生開始 (ビューのアルバムから) ----------
    function startAlbumFromTrack(cd, trackId, options = {}) {
        if (!cd) return;
        const availableTracks = playableTracks(cd).filter((track) => !offlineTrackUnavailable(track));
        if (availableTracks.length === 0) return;
        const saved = isResumableAudiobook(cd) ? getAudiobookProgress(cd) : null;
        const preferSaved = !!options.preferSaved && !!saved;
        const preferred = preferSaved ? saved.track : null;
        let t = preferred && !offlineTrackUnavailable(preferred) ? preferred : null;
        if (!t && trackId != null) {
            const selected = trackById(cd, trackId);
            if (selected && !offlineTrackUnavailable(selected)) t = selected;
        }
        if (!t) t = availableTracks[0];
        if (!t) return;
        const trackMatchesRequested = trackId == null || t.id === trackId;
        const usingSaved = Boolean(preferSaved && preferred && preferred === t);
        const hasExplicitResume = Number.isFinite(options.resumePosition) && trackMatchesRequested;
        const resumePosition = hasExplicitResume
            ? Math.max(0, options.resumePosition)
            : (usingSaved ? saved.position : 0);
        saveAudiobookProgress(true);
        currentCd = cd;
        viewCd = cd;
        viewTrackId = t.id;
        viewMode = "live";
        const shouldResume = isResumableAudiobook(cd) && resumePosition > 0 && (hasExplicitResume || usingSaved);
        if (shouldResume) scheduleAudiobookResume(cd.id, t.id, resumePosition);
        else clearAudiobookResume();
        const entries = availableTracks.map((track) => ({ track, album: cd }));
        const startIndex = entries.findIndex((entry) => entry.track.id === t.id);
        engine.loadQueue(entries, startIndex >= 0 ? startIndex : 0);
        engine.play();
        renderView();
        renderMini();
        renderQueue();
    }

    function startViewFromTrack(trackId, options = {}) {
        if (!viewCd) return;
        startAlbumFromTrack(viewCd, trackId, options);
    }

    function appendAlbumToQueue(cd) {
        if (!cd) return;
        const entries = playableTracks(cd)
            .filter((track) => !offlineTrackUnavailable(track))
            .map((track) => ({ track, album: cd }));
        if (entries.length === 0) return;
        if (engine.queue.length === 0) {
            currentCd = cd;
            viewCd = cd;
            viewTrackId = entries[0].track.id;
            viewMode = "live";
            engine.loadQueue(entries, 0);
        } else {
            engine.appendQueue(entries);
        }
        if (fullVisible) renderView();
        renderQueue();
    }

    function appendTrackToQueue(cd, trackId) {
        const track = trackById(cd, trackId);
        if (!cd || !track || !track.file_hash || offlineTrackUnavailable(track)) return;
        if (engine.queue.length === 0) {
            currentCd = cd;
            viewCd = cd;
            viewTrackId = track.id;
            viewMode = "live";
            engine.loadQueue([{ track, album: cd }], 0);
        } else {
            engine.appendQueue([{ track, album: cd }]);
        }
        if (fullVisible) renderView();
        renderQueue();
    }

    function appendTracksToPlaylist(trackIds) {
        if (!viewCd || typeof openPlaylistPicker !== "function") return;
        const ids = (trackIds || []).filter(Number.isFinite);
        if (ids.length === 0) return;
        openPlaylistPicker({ trackIds: ids, defaultCoverCdId: viewCd.id });
    }

    function currentPlaylistId() {
        const id = Number(viewCd && viewCd.playlist_id);
        return Number.isFinite(id) ? id : null;
    }

    async function removeCurrentPlaylistTracks(trackIds, message) {
        const playlistId = currentPlaylistId();
        const ids = [...new Set((trackIds || []).map(Number).filter(Number.isFinite))];
        if (playlistId == null || ids.length === 0 || typeof removePlaylistTracksById !== "function") return;
        const confirmed = typeof showConfirm === "function"
            ? await showConfirm({ message, okLabel: "削除" })
            : window.confirm(message);
        if (!confirmed) return;

        try {
            await removePlaylistTracksById(playlistId, ids);
        } catch (err) {
            window.alert(err.message || "プレイリストからの削除に失敗しました");
        }
    }

    async function removeCurrentPlaylistCd(cdId) {
        const numericCdId = Number(cdId);
        const entries = (viewCd && viewCd.playlistTrackEntries) || [];
        const sourceCd = entries.find((entry) => entry.cd && entry.cd.id === numericCdId)?.cd;
        const trackIds = entries
            .filter((entry) => entry.cd && entry.cd.id === numericCdId)
            .map((entry) => entry.track.id);
        if (!sourceCd || trackIds.length === 0) return;
        await removeCurrentPlaylistTracks(
            trackIds,
            `CD「${sourceCd.title}」の曲をプレイリストから削除しますか？`
        );
    }

    async function removeCurrentPlaylist() {
        const playlistId = currentPlaylistId();
        if (playlistId == null || typeof deletePlaylistById !== "function") return;
        const confirmed = typeof showConfirm === "function"
            ? await showConfirm({ message: "このプレイリストを削除しますか？", okLabel: "削除" })
            : window.confirm("このプレイリストを削除しますか？");
        if (!confirmed) return;
        try {
            await deletePlaylistById(playlistId);
            removePlaylistInPlayer(playlistId);
        } catch (err) {
            window.alert(err.message || "プレイリストの削除に失敗しました");
        }
    }

    function startExternalQueue(entries, startIndex = 0) {
        const playable = (entries || []).filter((entry) => entry && entry.track && entry.track.file_hash
            && entry.album && !offlineTrackUnavailable(entry.track));
        if (playable.length === 0) return false;
        let index = Math.min(Math.max(Number(startIndex) || 0, 0), playable.length - 1);
        const resume = getAudiobookProgress(playable[0].album);
        if (resume) {
            const resumeIndex = playable.findIndex((entry) => entry.track.id === resume.track.id);
            if (resumeIndex >= 0) index = resumeIndex;
        }
        const first = playable[index];
        saveAudiobookProgress(true);
        const shouldResume = isResumableAudiobook(first.album) && resume && resume.position > 0;
        if (shouldResume) scheduleAudiobookResume(first.album.id, first.track.id, resume.position);
        else clearAudiobookResume();
        currentCd = first.album;
        viewCd = first.album;
        viewTrackId = first.track.id;
        viewMode = "live";
        engine.loadQueue(playable, index);
        engine.play();
        renderView();
        renderMini();
        renderQueue();
        return true;
    }

    function browseExternalQueue(entries, startIndex = 0) {
        const playable = (entries || []).filter((entry) => entry && entry.track && entry.track.file_hash
            && entry.album && !offlineTrackUnavailable(entry.track));
        if (playable.length === 0) return false;
        let index = Math.min(Math.max(Number(startIndex) || 0, 0), playable.length - 1);
        const resume = getAudiobookProgress(playable[0].album);
        if (resume) {
            const resumeIndex = playable.findIndex((entry) => entry.track.id === resume.track.id);
            if (resumeIndex >= 0) index = resumeIndex;
        }
        const first = playable[index];
        viewCd = first.album;
        viewTrackId = first.track.id;
        viewMode = computeViewMode();
        renderView();
        renderQueue();
        return true;
    }

    function viewStepTrack(delta) {
        if (!viewCd) return;
        const list = playableTracks(viewCd).filter((track) => !offlineTrackUnavailable(track));
        if (list.length === 0) return;
        let i = list.findIndex((t) => t.id === viewTrackId);
        i = (i < 0 ? 0 : (i + delta + list.length) % list.length);
        startViewFromTrack(list[i].id);
    }

    // ---------- アルバム閲覧 ----------
    function browseAlbum(cd) {
        if (!cd) return;
        viewCd = cd;
        const resume = getAudiobookProgress(cd);
        const firstAvailable = playableTracks(cd).find((track) => !offlineTrackUnavailable(track)) || firstPlayable(cd);
        const preferred = resume && !offlineTrackUnavailable(resume.track) ? resume.track : firstAvailable;
        viewTrackId = preferred?.id || null;
        viewMode = computeViewMode();
        renderView();
        renderQueue();
    }

    function navAlbum(delta) {
        if (albums.length === 0 || !viewCd) return;
        let idx = albums.findIndex((c) => c.id === viewCd.id);
        if (idx < 0) idx = 0;
        const next = (idx + delta + albums.length) % albums.length;
        browseAlbum(albums[next]);
    }

    // ---------- シーク ----------
    function seekFromEvent(e) {
        if (viewMode !== "live") return;
        const rect = el["progress-bar"].getBoundingClientRect();
        engine.seek((e.clientX - rect.left) / rect.width);
    }
    let dragging = false;
    addUiListener(el["progress-bar"], "pointerdown", (e) => {
        if (viewMode !== "live") return;
        dragging = true;
        el["progress-bar"].setPointerCapture(e.pointerId);
        seekFromEvent(e);
    });
    addUiListener(el["progress-bar"], "pointermove", (e) => { if (dragging) seekFromEvent(e); });
    addUiListener(el["progress-bar"], "pointerup", () => { dragging = false; });
    addUiListener(el["progress-bar"], "keydown", (e) => {
        if (viewMode !== "live") return;
        const dur = engine.getDuration();
        if (!dur) return;
        if (e.key === "ArrowRight") engine.seek((engine.getPosition() + 5) / dur);
        if (e.key === "ArrowLeft") engine.seek((engine.getPosition() - 5) / dur);
    });

    // ---------- 音量 ----------
    function runtimeVolume() {
        const value = runtime && typeof runtime.volume === "number" ? runtime.volume : engine.volume;
        const number = Number(value);
        return Number.isFinite(number) ? Math.min(Math.max(number, 0), 1) : 1;
    }
    function runtimeMuted() {
        if (runtime && typeof runtime.muted === "boolean") return runtime.muted;
        return Boolean(engine.muted);
    }
    function updateVolumeIcon() {
        const volume = runtimeVolume();
        const muted = runtimeMuted() || volume === 0;
        el["vol-icon"].textContent = muted ? "volume_off" : (volume < 0.5 ? "volume_down" : "volume_up");
    }
    el.volume.value = String(Math.round(runtimeVolume() * 100));
    updateVolumeIcon();
    addUiListener(el.volume, "input", () => {
        const volume = Number(el.volume.value) / 100;
        if (runtime && typeof runtime.setVolume === "function") runtime.setVolume(volume);
        else if (typeof engine.setVolume === "function") engine.setVolume(volume);
        updateVolumeIcon();
    });

    // Native Media Mode では要素音量を変更できない端末の音量キーに任せる。
    // スライダーだけを無効化し、ミュートボタンは従来どおり操作できる状態に保つ。
    function updateVolumeOutputMode() {
        const nativeVolume = !engine.supportsElementVolume && engine.effectiveOutputMode === "native";
        el.volume.hidden = nativeVolume;
        el.volume.disabled = nativeVolume;
        el["volume-native-note"].hidden = !nativeVolume;
        const muteButton = rootEl.querySelector('[data-act="mute"]');
        if (muteButton) muteButton.disabled = false;
    }
    updateVolumeOutputMode();

    function statusLabelForCurrentState() {
        if (viewCd && viewMode !== "live") return "PREVIEW";
        return engine.isPlaying ? "NOW PLAYING" : "PAUSED";
    }
    function restoreStatusLabel() {
        el["status-label"].textContent = statusLabelForCurrentState();
    }
    function showQueueErrorStatus(detail) {
        const detailMessage = typeof detail === "string" ? detail : (detail && detail.message);
        el["status-label"].textContent = detailMessage
            ? String(detailMessage)
            : "音声を再生できませんでした";
        clearTimeout(queueErrorTimer);
        queueErrorTimer = setTimeout(() => {
            queueErrorTimer = null;
            if (!disposed) restoreStatusLabel();
        }, 3000);
    }

    function renderShuffleState(enabled) {
        el["shuffle-button"].classList.toggle("is-active", enabled);
        el["shuffle-button"].setAttribute("aria-pressed", String(enabled));
    }
    function renderRepeatState(mode) {
        const labels = { queue: "キュー", track: "1曲", off: "オフ" };
        el["repeat-button"].classList.toggle("is-active", mode !== "off");
        el["repeat-button"].setAttribute("aria-pressed", String(mode !== "off"));
        el["repeat-label"].textContent = labels[mode] || "オフ";
        el["repeat-icon"].textContent = mode === "track" ? "repeat_one" : "repeat";
    }
    function paintPlayState(playing) {
        el["mini-play-icon"].textContent = playing ? "pause" : "play_arrow";
        rootEl.classList.toggle("is-playing", playing);
        el["queue-list"].classList.toggle("is-playing", playing);
        if (fullVisible && viewMode === "live") {
            el["play-icon"].textContent = playing ? "pause" : "play_arrow";
            el.cover.classList.toggle("is-playing", playing);
            el["status-dot"].classList.toggle("is-playing", playing);
            el["status-label"].textContent = playing ? "NOW PLAYING" : "PAUSED";
            el.tracklist.classList.toggle("is-playing", playing);
        }
    }

    // ---------- エンジンイベント ----------
    subscribeEngine("trackchange", (t) => {
        const entry = engine.currentEntry();
        if (entry && entry.album) currentCd = entry.album;
        currentSourceFormat = null;
        currentSourceSize = null;
        renderMini();
        renderQueue();
        if (fullVisible && viewMode === "live") {
            viewCd = currentCd;
            if (t) viewTrackId = t.id;
            renderView();
        } else if (fullVisible) {
            viewMode = computeViewMode();
            if (viewMode === "live" && t) viewTrackId = t.id;
            renderView();
        }
    });
    subscribeEngine("queuechange", () => renderQueue());
    subscribeEngine("empty", () => {
        currentCd = null;
        if (fullVisible && viewCd) {
            viewMode = "idle";
            renderView();
        }
        renderMini();
        renderQueue();
    });
    subscribeEngine("time", (pos) => {
        setMiniProgress(pos);
        renderResumeButton();
        if (fullVisible && viewMode === "live") setViewProgress(pos);
    });
    subscribeEngine("duration", (dur) => {
        if (fullVisible && viewMode === "live") {
            el["time-total"].textContent = formatTime(dur);
        }
    });
    subscribeEngine("sourcechange", (source) => {
        const entry = engine.currentEntry();
        if (!source || !entry || source.track?.id !== entry.track.id) return;
        currentSourceFormat = source.format === "original" ? null : source.format;
        currentSourceSize = source.sizeBytes;
        paintTrackTechnicalInfo(entry.track, metadataCache.get(entry.track.id));
    });
    subscribeEngine("shuffle", (enabled) => renderShuffleState(enabled));
    subscribeEngine("repeat", (mode) => renderRepeatState(mode));
    subscribeEngine("playstate", (playing) => {
        paintPlayState(playing);
    });
    subscribeEngine("queueerror", (detail) => showQueueErrorStatus(detail));
    subscribeEngine("outputmodechange", () => updateVolumeOutputMode());

    if (typeof window !== "undefined") {
        const rerenderOfflineState = () => {
            if (viewCd) renderTracklist();
            renderQueue();
        };
        addUiListener(window, "dantalian:offline-change", rerenderOfflineState);
        addUiListener(window, "dantalian:offline-availability", rerenderOfflineState);
    }

    const activateTrackRow = (li) => {
        if (!li || li.classList.contains("player-track--disabled")) return;
        const id = parseInt(li.dataset.trackId, 10);
        if (viewMode === "live") {
            saveAudiobookProgress(true);
            engine.playTrackById(id);
        }
        else startViewFromTrack(id);
    };

    addUiListener(el.tracklist, "click", (e) => {
        if (e.target.closest("[data-act]")) return;
        activateTrackRow(e.target.closest(".player-track"));
    });

    addUiListener(el.tracklist, "keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        if (e.target.closest("[data-act]")) return;
        const li = e.target.closest(".player-track");
        if (!li || e.target !== li) return;
        e.preventDefault();
        activateTrackRow(li);
    });

    const activateQueueRow = (item) => {
        if (!item) return;
        if (item.classList.contains("is-offline-unavailable")) return;
        const queueIndex = parseInt(item.dataset.queueIndex, 10);
        const entry = engine.queue[queueIndex];
        saveAudiobookProgress(true);
        if (!entry || !engine.playQueueIndex(queueIndex)) return;
        currentCd = entry.album || currentCd;
        if (entry.album) {
            viewCd = entry.album;
            viewTrackId = entry.track.id;
            viewMode = "live";
            renderView();
        }
    };

    addUiListener(el["queue-list"], "click", (e) => {
        if (e.target.closest("[data-act]")) return;
        activateQueueRow(e.target.closest(".player-queue-track"));
    });

    addUiListener(el["queue-list"], "keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        if (e.target.closest("[data-act]")) return;
        const item = e.target.closest(".player-queue-track");
        if (!item || e.target !== item) return;
        e.preventDefault();
        activateQueueRow(item);
    });

    addUiListener(rootEl, "click", (e) => {
        const btn = e.target.closest("[data-act]");
        if (!btn) return;
        const act = btn.dataset.act;
        if (act === "back") api.hide();
        else if (act === "expand") api.expandNowPlaying();
        else if (act === "close") api.close();
        else if (act === "toggle-queue") {
            if (!fullVisible) api.expandNowPlaying();
            setQueueVisibility(!queueVisible);
        }
        else if (act === "close-queue") setQueueVisibility(false);
        else if (act === "shuffle") engine.toggleShuffle();
        else if (act === "repeat") engine.toggleRepeatMode();
        else if (act === "add-album") appendAlbumToQueue(viewCd);
        else if (act === "add-track") appendTrackToQueue(viewCd, parseInt(btn.dataset.trackId, 10));
        else if (act === "cache-album") cacheCurrentAlbum();
        else if (act === "edit-playlist") {
            const playlistId = currentPlaylistId();
            if (playlistId != null && typeof openPlaylistEditor === "function") {
                openPlaylistEditor(playlistId);
            }
        }
        else if (act === "add-album-playlist") appendTracksToPlaylist(playableTracks(viewCd).map((track) => track.id));
        else if (act === "add-track-playlist") appendTracksToPlaylist([parseInt(btn.dataset.trackId, 10)]);
        else if (act === "remove-playlist-track") removeCurrentPlaylistTracks(
            [parseInt(btn.dataset.trackId, 10)],
            `「${btn.dataset.trackTitle || "この曲"}」をプレイリストから削除しますか？`
        );
        else if (act === "remove-playlist-cd") removeCurrentPlaylistCd(btn.dataset.cdId);
        else if (act === "remove-playlist") removeCurrentPlaylist();
        else if (act === "remove-queue") engine.removeQueueIndex(parseInt(btn.dataset.queueIndex, 10));
        else if (act === "clear-queue") {
            engine.clearQueue();
            setQueueVisibility(false);
        }
        else if (act === "resume-audiobook") {
            const resume = getAudiobookProgress(viewCd);
            if (resume) startAlbumFromTrack(viewCd, resume.track.id, { resumePosition: resume.position });
        }
        else if (act === "play") {
            if (viewMode === "live") engine.toggle();
            else startViewFromTrack(viewTrackId, { preferSaved: isResumableAudiobook(viewCd) });
        }
        else if (act === "next") {
            if (viewMode === "live") { saveAudiobookProgress(true); engine.next(); }
            else viewStepTrack(1);
        }
        else if (act === "prev") {
            if (viewMode === "live") { saveAudiobookProgress(true); engine.prev(); }
            else viewStepTrack(-1);
        }
        else if (act === "next-album") navAlbum(1);
        else if (act === "prev-album") navAlbum(-1);
        else if (act === "mute") {
            if (runtime && typeof runtime.toggleMute === "function") runtime.toggleMute();
            else if (typeof engine.toggleMute === "function") engine.toggleMute();
            updateVolumeIcon();
        }
        else if (act === "toggle-tracklist") {
            const wrap = btn.closest(".player-tracklist-wrap");
            const collapsed = wrap.classList.toggle("collapsed");
            btn.setAttribute("aria-expanded", String(!collapsed));
        }
    });


    // ---------- プレイリスト反映 ----------
    function playlistAlbumFrom(playlist) {
        const playlistId = Number(playlist && playlist.id);
        if (!Number.isFinite(playlistId) || playlistId <= 0) return null;
        const entries = (playlist.tracks || [])
            .filter((entry) => entry && entry.track && entry.track.file_hash && entry.cd);
        const firstCd = entries.length > 0 ? entries[0].cd : null;
        return {
            ...(firstCd || {}),
            id: -Math.abs(playlistId),
            title: playlist.name || "プレイリスト",
            artist: "プレイリスト",
            cover_url: playlist.cover_url || (firstCd && firstCd.cover_url) || null,
            media_type: "playlist",
            playlist_id: playlistId,
            playlistTrackEntries: entries,
            tracks: entries.map((entry) => entry.track),
        };
    }

    function isPlaylistAlbum(cd, playlistId) {
        const numericId = Number(playlistId);
        return Number.isFinite(numericId) && Number(cd && cd.playlist_id) === numericId;
    }

    function refreshPlaylistInPlayer(playlist) {
        const updatedAlbum = playlistAlbumFrom(playlist);
        if (!updatedAlbum) return false;
        const playlistId = updatedAlbum.playlist_id;
        const entriesByTrackId = new Map(
            updatedAlbum.playlistTrackEntries.map((entry) => [entry.track.id, entry])
        );
        const removeIndexes = [];
        engine.queue.forEach((entry, index) => {
            if (!entry || !isPlaylistAlbum(entry.album, playlistId)) return;
            const replacement = entriesByTrackId.get(entry.track && entry.track.id);
            if (!replacement) {
                removeIndexes.push(index);
                return;
            }
            entry.track = replacement.track;
            entry.album = updatedAlbum;
            entry.sourceAlbum = replacement.cd;
        });
        removeIndexes
            .sort((a, b) => b - a)
            .forEach((index) => engine.removeQueueIndex(index));

        albums = albums.map((cd) => isPlaylistAlbum(cd, playlistId) ? updatedAlbum : cd);
        const activeEntry = engine.currentEntry();
        if (activeEntry && activeEntry.album) currentCd = activeEntry.album;

        if (isPlaylistAlbum(viewCd, playlistId)) {
            if (updatedAlbum.tracks.length === 0) {
                viewCd = null;
                viewTrackId = null;
                viewMode = "idle";
                setQueueVisibility(false);
                setVisibility(engine.current() ? "mini" : "closed");
            } else {
                const selectedTrackId = viewTrackId;
                viewCd = updatedAlbum;
                viewTrackId = updatedAlbum.tracks.some((track) => track.id === selectedTrackId)
                    ? selectedTrackId
                    : (firstPlayable(updatedAlbum) || {}).id || null;
                viewMode = computeViewMode();
                if (fullVisible) renderView();
            }
        }
        renderMini();
        renderQueue();
        return true;
    }

    function removePlaylistInPlayer(playlistId) {
        const numericId = Number(playlistId);
        if (!Number.isFinite(numericId)) return false;
        const removeIndexes = [];
        engine.queue.forEach((entry, index) => {
            if (entry && isPlaylistAlbum(entry.album, numericId)) removeIndexes.push(index);
        });
        removeIndexes
            .sort((a, b) => b - a)
            .forEach((index) => engine.removeQueueIndex(index));
        albums = albums.filter((cd) => !isPlaylistAlbum(cd, numericId));

        const activeEntry = engine.currentEntry();
        if (activeEntry && activeEntry.album) currentCd = activeEntry.album;
        else if (isPlaylistAlbum(currentCd, numericId)) currentCd = null;

        if (isPlaylistAlbum(viewCd, numericId)) {
            viewCd = null;
            viewTrackId = null;
            viewMode = "idle";
            setQueueVisibility(false);
            setVisibility(engine.current() ? "mini" : "closed");
        }
        renderMini();
        renderQueue();
        return true;
    }

    // ---------- 初期状態の同期 / 破棄 ----------
    function syncInitialState() {
        updateVolumeOutputMode();
        renderShuffleState(Boolean(engine.shuffle));
        renderRepeatState(engine.repeatMode || "off");
        paintPlayState(Boolean(engine.isPlaying));
        const entry = typeof engine.currentEntry === "function" ? engine.currentEntry() : null;
        if (entry && entry.track) {
            if (entry.album) {
                currentCd = entry.album;
                viewCd = entry.album;
                viewTrackId = entry.track.id;
                viewMode = "live";
                renderView();
            }
            renderMini();
            renderQueue();
            const position = typeof engine.getPosition === "function" ? engine.getPosition() : 0;
            setMiniProgress(position);
            if (viewMode === "live") setViewProgress(position);
            if (!fullVisible) setVisibility("mini");
            return;
        }
        renderMini();
        renderQueue();
    }

    function unsubscribeEngine(event, handler) {
        if (engine && typeof engine.off === "function") {
            engine.off(event, handler);
            return;
        }
        const listeners = engine && engine.listeners;
        if (listeners && Array.isArray(listeners[event])) {
            listeners[event] = listeners[event].filter((fn) => fn !== handler);
        }
    }

    function disposePlayerUI() {
        if (disposed) return;
        disposed = true;
        if (queueErrorTimer) {
            clearTimeout(queueErrorTimer);
            queueErrorTimer = null;
        }
        uiListeners.splice(0).forEach(({ target, type, handler, listenerOptions }) => {
            target.removeEventListener(type, handler, listenerOptions);
        });
        engineListeners.splice(0).forEach(({ event, handler }) => unsubscribeEngine(event, handler));
    }

    const api = {
        engine,
        runtime,
        setAlbums(list) { albums = list || []; },
        openQueue(entries, startIndex) {
            if (!startExternalQueue(entries, startIndex)) return;
            api.show();
        },
        openQueuePreview(entries, startIndex) {
            if (!browseExternalQueue(entries, startIndex)) return;
            api.show();
        },
        openCd(cd, autoplay) {
            if (!cd) return false;
            if (autoplay) {
                if (!firstPlayable(cd) || !playableTracks(cd).some((track) => !offlineTrackUnavailable(track))) return false;
                startAlbumFromTrack(cd, null, { preferSaved: isResumableAudiobook(cd) });
            } else {
                browseAlbum(cd);
            }
            api.show();
            return true;
        },
        refreshPlaylist(playlist) {
            return refreshPlaylistInPlayer(playlist);
        },
        removePlaylist(playlistId) {
            return removePlaylistInPlayer(playlistId);
        },
        // autoplay=false: 閲覧のみ (自動再生しない)。true: 即再生。
        openAlbum(cdId, autoplay) {
            const cd = albums.find((c) => c.id === cdId);
            if (!cd) return;
            api.openCd(cd, autoplay);
        },
        show() {
            if (!viewCd) return;
            renderView();
            setQueueVisibility(false);
            setVisibility("full");
        },
        // ミニバー展開: 再生中アルバムをライブ表示にして開く
        expandNowPlaying() {
            if (currentCd) {
                viewCd = currentCd;
                viewTrackId = engine.current() ? engine.current().id : (firstPlayable(currentCd) || {}).id || null;
                viewMode = "live";
            }
            if (!viewCd) return;
            renderView();
            setVisibility("full");
        },
        hide() {
            setQueueVisibility(false);
            if (engine.current()) { setVisibility("mini"); renderMini(); }
            else api.close();
        },
        close() {
            saveAudiobookProgress(true);
            engine.pause();
            setQueueVisibility(false);
            setVisibility("closed");
            renderMini();
        },
        // UI の購読だけを外す。永続 runtime (engine / media session / progress) は破棄しない。
        dispose() {
            disposePlayerUI();
            if (rootEl.__dantalianPlayerUI === api) delete rootEl.__dantalianPlayerUI;
        },
    };

    rootEl.__dantalianPlayerUI = api;

    syncInitialState();
    return api;
}
