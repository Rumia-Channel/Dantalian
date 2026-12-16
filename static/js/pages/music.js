// 音楽・オーディオブック画面 (`/music/`)。
// 永続 AudioRuntime とグローバル Player UI を再利用し、画面遷移で再生を中断しない。

import { RouteScope } from "../core/lifecycle.js";
import { loadStyles, loadClassicScript } from "../core/assets.js";

const MUSIC_VIEWS = ["artist", "grid"];
const MUSIC_SORTS = ["id", "title", "publish_date"];
const CARD_SIZE_KEY = "dantalian_card_size";
const CARD_SIZES = ["lg", "md", "sm"];

function loadCollapsedArtistGroups() {
    try {
        const saved = JSON.parse(localStorage.getItem("dantalian_music_collapsed_artist_groups") || "[]");
        return new Set(Array.isArray(saved) ? saved : []);
    } catch {
        return new Set();
    }
}

function saveCollapsedArtistGroups(set) {
    try {
        localStorage.setItem("dantalian_music_collapsed_artist_groups", JSON.stringify([...set]));
    } catch {}
}

function renderMusicControls(slot, currentSort, onSortChange, scope, settings) {
    if (!slot) return;
    slot.innerHTML = "";

    const sizeGroup = document.createElement("div");
    sizeGroup.className = "settings-group";
    sizeGroup.innerHTML =
        '<span class="settings-label">カード</span>' +
        '<div class="settings-buttons" id="card-size-buttons">' +
        '<button type="button" class="width-btn" data-card-size="sm">小</button>' +
        '<button type="button" class="width-btn" data-card-size="md">中</button>' +
        '<button type="button" class="width-btn" data-card-size="lg">大</button>' +
        '</div>';
    slot.appendChild(sizeGroup);

    const syncCardSize = () => {
        const current = document.documentElement.dataset.cardSize
            || (settings ? settings.get("cardSize") : null)
            || localStorage.getItem(CARD_SIZE_KEY)
            || "md";
        document.documentElement.dataset.cardSize = current;
        sizeGroup.querySelectorAll(".width-btn").forEach((btn) => {
            const active = btn.dataset.cardSize === current;
            btn.classList.toggle("active", active);
            btn.setAttribute("aria-pressed", String(active));
        });
    };
    scope.on(sizeGroup, "click", (e) => {
        const btn = e.target.closest(".width-btn");
        if (!btn || !CARD_SIZES.includes(btn.dataset.cardSize)) return;
        if (settings) settings.set("cardSize", btn.dataset.cardSize);
        else {
            localStorage.setItem(CARD_SIZE_KEY, btn.dataset.cardSize);
            document.documentElement.dataset.cardSize = btn.dataset.cardSize;
        }
        syncCardSize();
    });
    syncCardSize();

    const sortGroup = document.createElement("div");
    sortGroup.className = "settings-group";
    sortGroup.innerHTML =
        '<span class="settings-label">並び順</span>' +
        '<div class="settings-buttons" id="music-sort-buttons">' +
        '<button type="button" class="width-btn" data-sort="id">登録順</button>' +
        '<button type="button" class="width-btn" data-sort="title">タイトル順</button>' +
        '<button type="button" class="width-btn" data-sort="publish_date">発売日順</button>' +
        '</div>';
    slot.appendChild(sortGroup);

    const syncSort = (sort) => {
        sortGroup.querySelectorAll(".width-btn").forEach((btn) => {
            btn.classList.toggle("active", btn.dataset.sort === sort);
        });
    };
    syncSort(currentSort);
    scope.on(sortGroup, "click", (e) => {
        const btn = e.target.closest(".width-btn");
        if (!btn || !MUSIC_SORTS.includes(btn.dataset.sort)) return;
        syncSort(btn.dataset.sort);
        onSortChange(btn.dataset.sort);
    });
}

export async function mount(root, context) {
    const scope = new RouteScope({ signal: context.signal });
    const services = context.services;
    const player = services.playerUI || window.musicPlayer;
    const controlsSlot = services.getControlsSlot ? services.getControlsSlot() : document.getElementById("route-controls-slot");

    await Promise.all([
        loadStyles([
            "/css/music.css",
            "/css/playlist.css",
            "/css/book-card.css",
        ]),
        loadClassicScript("/js/music/playlists.js"),
        loadClassicScript("/js/music/playlist-editor.js"),
    ]);
    if (!scope.isActive()) {
        scope.dispose();
        return { dispose() {} };
    }

    root.innerHTML = `
        <section class="music-page" id="music-list-view">
            <div class="music-header">
                <h2 class="music-title">音楽 <span class="music-count" id="music-count"></span></h2>
                <div class="view-tabs" role="tablist" aria-label="一覧表示">
                    <button type="button" class="view-tab active" role="tab" aria-selected="true" data-view="artist">アーティスト別</button>
                    <button type="button" class="view-tab" role="tab" aria-selected="false" data-view="grid">一覧</button>
                </div>
            </div>
            <div class="music-filters">
                <button type="button" class="music-filter active" data-filter="all">すべて</button>
                <button type="button" class="music-filter" data-filter="cd">CD</button>
                <button type="button" class="music-filter" data-filter="audiobook">オーディオブック</button>
            </div>
            <div class="music-grid" id="music-grid"><p class="spa-loading">読み込み中…</p></div>
        </section>
    `;

    const musicGrid = root.querySelector("#music-grid");
    const musicCount = root.querySelector("#music-count");
    const collapsedArtistGroups = loadCollapsedArtistGroups();

    const searchParams = new URLSearchParams(context.search || window.location.search);
    const storedView = localStorage.getItem("dantalian_music_view");
    const storedSort = localStorage.getItem("dantalian_music_sort");
    let currentView = MUSIC_VIEWS.includes(searchParams.get("view"))
        ? searchParams.get("view")
        : (MUSIC_VIEWS.includes(storedView) ? storedView : "artist");
    let currentSort = MUSIC_SORTS.includes(searchParams.get("sort"))
        ? searchParams.get("sort")
        : (MUSIC_SORTS.includes(storedSort) ? storedSort : "id");
    let currentFilter = ["all", "cd", "audiobook"].includes(searchParams.get("filter"))
        ? searchParams.get("filter")
        : "all";
    let allAlbums = [];

    const albumMediaType = (cd) => (cd.media_type === "audiobook" ? "audiobook" : "cd");
    const offlineApi = () => window.OfflineAvailability || null;
    const playableAlbums = () => allAlbums.filter((cd) => (cd.tracks || []).some((t) => t.file_hash));
    const filteredMedia = () => {
        const list = playableAlbums();
        const playlists = typeof window.getPlaylists === "function" ? window.getPlaylists() : [];
        if (currentFilter === "all") return { albums: list, playlists };
        return { albums: list.filter((cd) => albumMediaType(cd) === currentFilter), playlists: [] };
    };
    const sortAlbums = (list) => [...list].sort((a, b) => {
        let cmp = 0;
        if (currentSort === "title") cmp = a.title.localeCompare(b.title, "ja");
        else if (currentSort === "publish_date") cmp = (b.publish_date || "").localeCompare(a.publish_date || "");
        return cmp !== 0 ? cmp : b.id - a.id;
    });
    const getAlbumArtistGroup = (cd) => {
        const artist = typeof window.getCdArtistIdentity === "function" ? window.getCdArtistIdentity(cd) : null;
        if (!artist) return null;
        const key = artist.source === "author" && artist.id != null
            ? `author:${artist.id}`
            : `artist:${window.normalizeSearchText(artist.name)}`;
        return { key, name: artist.name };
    };
    const renderAlbumCard = (cd) => {
        const type = albumMediaType(cd);
        const badge = type === "audiobook"
            ? '<span class="music-album-badge music-album-badge--audiobook">AB</span>'
            : '<span class="music-album-badge">CD</span>';
        const cover = cd.cover_url
            ? `<img class="music-album-cover" src="/images/${window.escapeAttr(cd.cover_url)}" alt="${window.escapeAttr(cd.title)}" loading="lazy">`
            : '<div class="music-album-coverfallback"><span class="material-icons">album</span></div>';
        const trackTracks = (cd.tracks || []).filter((t) => t.file_hash);
        const trackCount = trackTracks.length;
        const api = offlineApi();
        const offline = Boolean(api && typeof api.isOffline === "function" && api.isOffline());
        const unavailable = Boolean(api && typeof api.isAlbumAvailableOffline === "function"
            && !api.isAlbumAvailableOffline(cd));
        const cachedCount = offline && api && typeof api.isTrackAvailableOffline === "function"
            ? trackTracks.filter((track) => api.isTrackAvailableOffline(track)).length
            : trackCount;
        const artistName = typeof window.getCdArtistName === "function" ? window.getCdArtistName(cd) : "";
        const artist = artistName ? window.escapeHtml(artistName) : "&nbsp;";
        const meta = offline && !unavailable && cachedCount < trackCount
            ? `${cachedCount}/${trackCount} 曲キャッシュ`
            : `${trackCount} 曲`;
        return `
        <div class="music-album${unavailable ? " is-offline-unavailable" : ""}" data-cd-id="${cd.id}" tabindex="${unavailable ? "-1" : "0"}" role="button" aria-label="${window.escapeAttr(cd.title)} を表示"${unavailable ? ' aria-disabled="true" title="オフラインのため再生できません（キャッシュ未保存）"' : ""}>
            <div class="music-album-coverwrap">
                ${cover}
                ${badge}
                <div class="music-album-play">
                    <button type="button" class="music-album-play-btn" data-album-action="play"${unavailable ? ' disabled title="オフラインのため再生できません（キャッシュ未保存）"' : ''} aria-label="${window.escapeAttr(cd.title)}を再生">
                        <span class="material-icons">play_arrow</span>
                    </button>
                </div>
            </div>
            <div class="music-album-name">${window.escapeHtml(cd.title)}</div>
            <div class="music-album-artist">${artist}</div>
            <div class="music-album-meta">${meta}</div>
        </div>`;
    };
    const renderArtistGroup = (key, label, count, cardsHtml, isNone) => {
        const isCollapsed = collapsedArtistGroups.has(key);
        const headerClass = isNone ? "author-group-header author-group-header--none" : "author-group-header";
        return `<div class="author-group${isCollapsed ? " author-group--collapsed" : ""}" data-author-group="${window.escapeAttr(key)}">`
            + `<button type="button" class="${headerClass}" aria-expanded="${!isCollapsed}">`
            + `<span class="author-group-name">${window.escapeHtml(label)}</span>`
            + `<span class="author-group-count">${count}件</span>`
            + `</button><div class="author-group-grid">${cardsHtml}</div></div>`;
    };
    const renderAlbumsByArtist = (media) => {
        let html = "";
        if (media.playlists.length > 0 && typeof window.renderPlaylistCard === "function") {
            html += renderArtistGroup(
                "__playlists__",
                "プレイリスト",
                media.playlists.length,
                media.playlists.map(window.renderPlaylistCard).join(""),
                false,
            );
        }
        const groupMap = new Map();
        for (const cd of media.albums) {
            const artist = getAlbumArtistGroup(cd);
            const key = artist ? artist.key : "__none__";
            if (!groupMap.has(key)) groupMap.set(key, { artist, albums: [] });
            groupMap.get(key).albums.push(cd);
        }
        const entries = [...groupMap.entries()].sort((a, b) => {
            if (a[0] === "__none__") return 1;
            if (b[0] === "__none__") return -1;
            return a[1].artist.name.localeCompare(b[1].artist.name, "ja");
        });
        for (const [key, { artist, albums }] of entries) {
            const sorted = sortAlbums(albums);
            html += renderArtistGroup(
                key,
                artist ? artist.name : "アーティスト未設定",
                albums.length,
                sorted.map(renderAlbumCard).join(""),
                !artist,
            );
        }
        return html;
    };

    const renderGrid = () => {
        if (!scope.isActive()) return;
        const media = filteredMedia();
        const count = media.albums.length + media.playlists.length;
        musicCount.textContent = `(${count}件)`;

        if (count === 0) {
            musicGrid.innerHTML = `
                <div class="music-empty">
                    <span class="material-icons">library_music</span>
                    再生できるアルバムがありません。<br>
                    音声ファイル付きのCDまたはオーディオブックを登録してください。
                </div>`;
            return;
        }
        if (currentView === "artist") {
            musicGrid.innerHTML = renderAlbumsByArtist(media);
        } else {
            const albumHtml = sortAlbums(media.albums).map(renderAlbumCard).join("");
            const plHtml = typeof window.renderPlaylistCard === "function"
                ? media.playlists.map(window.renderPlaylistCard).join("")
                : "";
            musicGrid.innerHTML = albumHtml + plHtml;
        }
    };

    window.renderGrid = renderGrid;
    scope.track(() => {
        if (window.renderGrid === renderGrid) delete window.renderGrid;
    });
    scope.on(window, "dantalian:offline-change", () => renderGrid());
    scope.on(window, "dantalian:offline-availability", () => renderGrid());

    const openAlbum = (cdId, autoplay) => {
        if (!player) return;
        player.setAlbums(playableAlbums());
        player.openAlbum(cdId, !!autoplay);
    };

    renderMusicControls(
        controlsSlot,
        currentSort,
        (nextSort) => {
            currentSort = nextSort;
            try { localStorage.setItem("dantalian_music_sort", currentSort); } catch {}
            renderGrid();
        },
        scope,
        services.settings,
    );

    const syncTabsAndFilters = () => {
        root.querySelectorAll(".view-tab").forEach((tab) => {
            const active = tab.dataset.view === currentView;
            tab.classList.toggle("active", active);
            tab.setAttribute("aria-selected", String(active));
        });
        root.querySelectorAll(".music-filter").forEach((btn) => {
            btn.classList.toggle("active", btn.dataset.filter === currentFilter);
        });
    };
    syncTabsAndFilters();

    root.querySelectorAll(".view-tab").forEach((tab) => {
        scope.on(tab, "click", () => {
            currentView = tab.dataset.view;
            try { localStorage.setItem("dantalian_music_view", currentView); } catch {}
            syncTabsAndFilters();
            renderGrid();
        });
    });

    const filtersEl = root.querySelector(".music-filters");
    if (filtersEl) {
        scope.on(filtersEl, "click", (e) => {
            const btn = e.target.closest(".music-filter");
            if (!btn) return;
            currentFilter = btn.dataset.filter;
            syncTabsAndFilters();
            renderGrid();
        });
    }

    scope.on(musicGrid, "click", (e) => {
        const groupHeader = e.target.closest(".author-group-header");
        if (groupHeader && musicGrid.contains(groupHeader)) {
            const group = groupHeader.closest(".author-group");
            const groupKey = group?.dataset.authorGroup;
            if (!group || !groupKey) return;
            e.preventDefault();
            e.stopPropagation();
            const isCollapsed = group.classList.toggle("author-group--collapsed");
            groupHeader.setAttribute("aria-expanded", String(!isCollapsed));
            if (isCollapsed) collapsedArtistGroups.add(groupKey);
            else collapsedArtistGroups.delete(groupKey);
            saveCollapsedArtistGroups(collapsedArtistGroups);
            return;
        }

        const card = e.target.closest(".music-album");
        if (!card) return;
        if (card.classList.contains("is-offline-unavailable")) return;
        const playlistId = card.dataset.playlistId;
        if (playlistId) {
            if (e.target.closest('[data-playlist-action="edit"]')) {
                e.stopPropagation();
                if (typeof window.openPlaylistEditor === "function") window.openPlaylistEditor(playlistId);
                return;
            }
            if (e.target.closest('[data-playlist-action="delete"]')) {
                e.stopPropagation();
                if (typeof window.confirmDeletePlaylist === "function") {
                    window.confirmDeletePlaylist(playlistId).catch((err) => {
                        services.notifications?.show({ type: "error", message: err?.message || "プレイリストの削除に失敗しました" });
                    });
                }
                return;
            }
            if (typeof window.openPlaylist === "function") {
                window.openPlaylist(playlistId, Boolean(e.target.closest(".music-album-play-btn")));
            }
            return;
        }
        const play = Boolean(e.target.closest(".music-album-play-btn"));
        openAlbum(parseInt(card.dataset.cdId, 10), play);
    });

    scope.on(musicGrid, "keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        if (e.target.closest("button, a, input, select, textarea")) return;
        if (e.target.closest(".author-group-header")) return;
        const card = e.target.closest(".music-album");
        if (!card) return;
        if (card.classList.contains("is-offline-unavailable")) return;
        e.preventDefault();
        if (card.dataset.playlistId && typeof window.openPlaylist === "function") {
            window.openPlaylist(card.dataset.playlistId);
        } else {
            openAlbum(parseInt(card.dataset.cdId, 10), false);
        }
    });

    const renderLoadError = (messages) => {
        musicCount.textContent = "";
        musicGrid.innerHTML = `
            <div class="load-error" role="alert">
                <span class="material-icons" aria-hidden="true">cloud_off</span>
                <p>音楽ライブラリを読み込めませんでした。登録内容は削除されていません。</p>
                <small>${window.escapeHtml(messages.join(" / "))}</small>
                <button type="button" class="btn btn-ghost" data-retry-music>再読み込み</button>
            </div>`;
        const retryBtn = musicGrid.querySelector("[data-retry-music]");
        if (retryBtn) scope.on(retryBtn, "click", () => { void loadMusic({ force: true }); });
    };

    let handledDeepLink = false;
    const loadMusic = async ({ force = false } = {}) => {
        if (!scope.isActive()) return false;
        const [cdsResult, playlistsResult] = await Promise.allSettled([
            services.library.get("cds", { force, signal: scope.signal }),
            typeof window.loadPlaylists === "function" ? window.loadPlaylists() : Promise.resolve(true),
            services.audioRuntime?.refreshDataSaverPolicy?.(),
        ]);
        if (!scope.isActive()) return false;

        const cdsOk = cdsResult.status === "fulfilled";
        const playlistsOk = playlistsResult.status === "fulfilled" && playlistsResult.value !== false;
        if (!cdsOk || !playlistsOk) {
            const messages = [];
            if (!cdsOk) messages.push("CD/オーディオブック一覧の取得に失敗");
            if (!playlistsOk) messages.push("プレイリストの取得に失敗");
            renderLoadError(messages);
            return false;
        }

        allAlbums = cdsResult.value.items;
        window.musicAlbums = allAlbums;
        if (player) player.setAlbums(playableAlbums());
        renderGrid();

        if (!handledDeepLink) {
            handledDeepLink = true;
            const playId = parseInt(searchParams.get("play"), 10);
            if (!Number.isNaN(playId) && playableAlbums().some((c) => c.id === playId)) {
                openAlbum(playId, true);
            }
            const playlistId = parseInt(searchParams.get("playlist"), 10);
            if (!Number.isNaN(playlistId) && typeof window.openPlaylist === "function") {
                window.openPlaylist(playlistId);
            }
            const editPlaylistId = parseInt(searchParams.get("edit_playlist"), 10);
            if (!Number.isNaN(editPlaylistId) && typeof window.openPlaylistEditor === "function") {
                window.openPlaylistEditor(editPlaylistId);
            }
        }
        return true;
    };

    const unsubStore = services.library.subscribe((event) => {
        if (!scope.isActive()) return;
        if (event.type === "cleared" || (event.type === "invalidate" && event.keys.includes("cds"))) {
            void loadMusic({ force: false });
        }
    });
    scope.track(unsubStore);

    await loadMusic();
    if (window.OfflineAvailability && typeof window.OfflineAvailability.refresh === "function") {
        void window.OfflineAvailability.refresh();
    }

    return {
        dispose() {
            if (controlsSlot) controlsSlot.innerHTML = "";
            scope.dispose();
        },
    };
}
