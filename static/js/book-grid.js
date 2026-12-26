let isBooksCatalogue = document.body.dataset.catalogue === "books";
let catalogueStoragePrefix = isBooksCatalogue ? "dantalian_books" : "dantalian";
let catalogueSearchKey = isBooksCatalogue ? "dantalian_books_search" : "dantalian_book_search";
let currentView = localStorage.getItem(`${catalogueStoragePrefix}_view`) || "grid";
let currentSort = localStorage.getItem(`${catalogueStoragePrefix}_sort`) || "id";
let currentTypeFilter = "all";
let authorBookGrid = null;
let bookSearchInput = null;
let bookSearchClear = null;
let currentSearchQuery = "";
let collapsedAuthorGroups = new Set();

function offlineAvailabilityApi() {
    return window.OfflineAvailability || null;
}

function loadCollapsedAuthorGroups() {
    try {
        const saved = JSON.parse(localStorage.getItem(`${catalogueStoragePrefix}_collapsed_author_groups`) || "[]");
        return Array.isArray(saved) ? saved : [];
    } catch {
        return [];
    }
}

function saveCollapsedAuthorGroups() {
    localStorage.setItem(`${catalogueStoragePrefix}_collapsed_author_groups`, JSON.stringify([...collapsedAuthorGroups]));
}

function normalizeCd(cd) {
    return {
        id: cd.id,
        sourceType: "cd",
        originalId: cd.id,
        title: cd.title,
        cover_url: cd.cover_url,
        artist: cd.artist,
        track_artist: cd.track_artist,
        album_artist: cd.album_artist,
        publisher: cd.publisher,
        publish_date: cd.publish_date,
        authors: cd.authors || [],
        series_id: cd.series_id,
        copies_count: cd.copies_count || 0,
        lent_count: cd.lent_count || 0,
        media_type: cd.media_type || "cd",
        jan_code: cd.jan,
        dlsite_id: cd.dlsite_id,
        disc_count: cd.disc_count,
        parent_book_id: cd.parent_book_id,
        label: cd.label,
        catalog_number: cd.catalog_number,
        tracks: cd.tracks || [],
        isbn: null,
        tanka_isbn: null,
        has_toc: false,
        primary_author: null,
        volume: null,
        series_number: cd.series_number != null ? cd.series_number : null,
        jpno: null,
        ndl_url: null,
        toc_url: null,
        download_url: null,
    };
}

function getAllItems() {
    const books = isBooksCatalogue
        ? allBooks.filter((book) => book.media_type !== "cd" && book.media_type !== "audiobook")
        : allBooks;
    let items = books.map((b) => Object.assign({ sourceType: "book", originalId: b.id }, b));
    if (!isBooksCatalogue && allCds && allCds.length > 0) {
        items = items.concat(allCds.map(normalizeCd));
    }
    // Web 小説 (narou.rs) は一覧に混ぜるだけで、ローカルにはレコードを作らない。
    const narouItems = window.narouClient?.items || [];
    if (narouItems.length > 0) {
        items = items.concat(narouItems);
    }
    return items;
}

function mountBookGrid(options = {}) {
    isBooksCatalogue = typeof options.booksOnly === "boolean"
        ? options.booksOnly
        : document.body.dataset.catalogue === "books";
    catalogueStoragePrefix = isBooksCatalogue ? "dantalian_books" : "dantalian";
    catalogueSearchKey = isBooksCatalogue ? "dantalian_books_search" : "dantalian_book_search";

    const query = options.query || {};
    const storedView = localStorage.getItem(`${catalogueStoragePrefix}_view`) || "grid";
    const storedSort = localStorage.getItem(`${catalogueStoragePrefix}_sort`) || "id";
    const storedTypeFilter = localStorage.getItem("dantalian_type_filter");

    currentView = ["author", "grid"].includes(query.view) ? query.view : storedView;
    currentSort = ["id", "title", "publish_date"].includes(query.sort) ? query.sort : storedSort;
    currentTypeFilter = !isBooksCatalogue
        ? (["all", "book", "cd", "audiobook"].includes(query.type)
            ? query.type
            : (["all", "book", "cd", "audiobook"].includes(storedTypeFilter) ? storedTypeFilter : "all"))
        : "all";
    currentSearchQuery = query.q != null ? String(query.q).trim() : (localStorage.getItem(catalogueSearchKey) || "");
    collapsedAuthorGroups = new Set(loadCollapsedAuthorGroups());

    authorBookGrid = document.getElementById("book-grid");
    bookSearchInput = document.getElementById("book-search-input");
    bookSearchClear = document.getElementById("book-search-clear");

    const controller = new AbortController();
    const signal = controller.signal;
    if (options.signal) {
        if (options.signal.aborted) controller.abort();
        else options.signal.addEventListener("abort", () => controller.abort(), { once: true });
    }
    const listenOpts = { signal };

    document.querySelectorAll(".view-tab").forEach((tab) => {
        tab.classList.toggle("active", tab.dataset.view === currentView);
        tab.setAttribute("aria-selected", String(tab.dataset.view === currentView));
        tab.addEventListener("click", () => {
            document.querySelectorAll(".view-tab").forEach((t) => {
                t.classList.toggle("active", t === tab);
                t.setAttribute("aria-selected", String(t === tab));
            });
            currentView = tab.dataset.view;
            localStorage.setItem(`${catalogueStoragePrefix}_view`, currentView);
            renderItems();
        }, listenOpts);
    });

    const sortButtons = document.getElementById("sort-buttons");
    if (sortButtons) {
        sortButtons.querySelectorAll(".width-btn").forEach((btn) => {
            btn.classList.toggle("active", btn.dataset.sort === currentSort);
        });
        sortButtons.addEventListener("click", (e) => {
            const btn = e.target.closest(".width-btn");
            if (!btn) return;
            currentSort = btn.dataset.sort;
            localStorage.setItem(`${catalogueStoragePrefix}_sort`, currentSort);
            sortButtons.querySelectorAll(".width-btn").forEach((b) => {
                b.classList.toggle("active", b.dataset.sort === currentSort);
            });
            renderItems();
        }, listenOpts);
    }

    const typeButtons = document.getElementById("type-filter-buttons");
    if (typeButtons) {
        typeButtons.querySelectorAll(".width-btn").forEach((btn) => {
            btn.classList.toggle("active", btn.dataset.type === currentTypeFilter);
        });
        typeButtons.addEventListener("click", (e) => {
            const btn = e.target.closest(".width-btn");
            if (!btn) return;
            currentTypeFilter = btn.dataset.type;
            localStorage.setItem("dantalian_type_filter", currentTypeFilter);
            typeButtons.querySelectorAll(".width-btn").forEach((b) => {
                b.classList.toggle("active", b.dataset.type === currentTypeFilter);
            });
            renderItems();
        }, listenOpts);
    }

    if (bookSearchInput) {
        bookSearchInput.value = currentSearchQuery;
        bookSearchInput.addEventListener("input", () => {
            currentSearchQuery = bookSearchInput.value.trim();
            localStorage.setItem(catalogueSearchKey, currentSearchQuery);
            if (bookSearchClear) bookSearchClear.classList.toggle("hidden", currentSearchQuery.length === 0);
            renderItems();
        }, listenOpts);
    }
    if (bookSearchClear) {
        bookSearchClear.classList.toggle("hidden", currentSearchQuery.length === 0);
        bookSearchClear.addEventListener("click", () => {
            if (bookSearchInput) bookSearchInput.value = "";
            currentSearchQuery = "";
            localStorage.removeItem(catalogueSearchKey);
            bookSearchClear.classList.add("hidden");
            renderItems();
            if (bookSearchInput) bookSearchInput.focus();
        }, listenOpts);
    }

    if (authorBookGrid) {
        authorBookGrid.addEventListener("click", (e) => {
            const btn = e.target.closest(".author-group-header");
            if (!btn || !authorBookGrid.contains(btn)) return;

            const group = btn.closest(".author-group");
            const groupKey = group?.dataset.authorGroup;
            if (!group || !groupKey) return;

            e.preventDefault();
            e.stopPropagation();

            const isCollapsed = group.classList.toggle("author-group--collapsed");
            btn.setAttribute("aria-expanded", String(!isCollapsed));

            if (isCollapsed) {
                collapsedAuthorGroups.add(groupKey);
            } else {
                collapsedAuthorGroups.delete(groupKey);
            }
            saveCollapsedAuthorGroups();
        }, listenOpts);
    }

    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        const rerenderOfflineState = () => {
            if (typeof renderItems === "function") renderItems();
        };
        window.addEventListener("dantalian:offline-change", rerenderOfflineState, listenOpts);
        window.addEventListener("dantalian:offline-availability", rerenderOfflineState, listenOpts);
    }

    return {
        dispose() {
            controller.abort();
            authorBookGrid = null;
            bookSearchInput = null;
            bookSearchClear = null;
        },
    };
}
window.mountBookGrid = mountBookGrid;

function getPrimaryAuthor(book) {
    if (book.authors && book.authors.length > 0) {
        return book.authors.reduce((best, author) =>
            (author.sort_order < best.sort_order) ? author : best
        );
    }
    return book.primary_author_name ? { name: book.primary_author_name } : null;
}

function getPrimaryCreator(item) {
    if (item.sourceType === "cd") {
        const artist = getCdArtistIdentity(item);
        if (!artist) return null;
        // CD のアーティストが登録済みアーティストと同名なら同じグループへ
        // まとめる (書籍側とキーを揃え、アーティスト別表示の分裂を防ぐ)。
        const localId = artist.source === "author" ? null : findLocalAuthorId(artist.name);
        const key = artist.source === "author"
            ? `author:${artist.id}`
            : localId != null
                ? `author:${localId}`
                : `author-name:${normalizeSearchText(artist.name)}`;
        return { key, name: artist.name };
    }
    const author = getPrimaryAuthor(item);
    if (!author) return null;
    if (item.sourceType === "narou") {
        // Web 小説は著者名だけでグループにする。同じ著者のローカル書籍が
        // あれば同じグループへまとめる。
        const localId = findLocalAuthorId(author.name);
        return {
            key: localId != null
                ? `author:${localId}`
                : `author-name:${normalizeSearchText(author.name)}`,
            name: author.name,
        };
    }
    return {
        key: author.id != null
            ? `author:${author.id}`
            : `author-name:${normalizeSearchText(author.name)}`,
        name: author.name,
    };
}

// 著者名からローカル書籍の著者 ID を引く（同じ名前の Web 小説を同じグループに）。
let localAuthorIndex = null;
let localAuthorIndexSource = null;

function findLocalAuthorId(name) {
    const target = normalizeSearchText(name);
    if (!target) return null;
    if (localAuthorIndexSource !== allBooks) {
        const index = new Map();
        for (const book of allBooks || []) {
            for (const author of book.authors || []) {
                if (!author || author.id == null) continue;
                const key = normalizeSearchText(author.name);
                if (key && !index.has(key)) index.set(key, author.id);
            }
        }
        localAuthorIndex = index;
        localAuthorIndexSource = allBooks;
    }
    return localAuthorIndex.get(target) ?? null;
}

function getBookAuthorLabel(book) {
    if (book.authors && book.authors.length > 0) {
        return book.authors.map((author) => author.name).join(", ");
    }
    return book.primary_author_name || "";
}

function getItemSearchText(item) {
    const series = item.series_id != null ? allSeries.find((s) => s.id === item.series_id) : null;
    const grandSeriesNames = [];
    for (const gs of allGrandSeries) {
        if (gs.items.some((it) =>
            (it.item_type === "book" && item.sourceType === "book" && it.item_id === item.originalId) ||
            (it.item_type === "cd" && item.sourceType === "cd" && it.item_id === item.originalId) ||
            (it.item_type === "series" && ((item.sourceType === "book" && item.series_id === it.item_id) || (item.sourceType === "cd" && item.series_id === it.item_id)))
        )) {
            grandSeriesNames.push(gs.name);
        }
    }
    const authorNames = item.sourceType === "book"
        ? [getBookAuthorLabel(item)]
        : (item.authors || []).flatMap((author) => [author.name, author.transcription, author.ndl_id]);
    return [
        item.title,
        item.isbn,
        item.isdn,
        item.dlsite_id,
        item.jan_code,
        item.publisher,
        item.artist,
        item.track_artist,
        item.album_artist,
        item.jpno,
        item.ndl_url,
        series?.name,
        ...grandSeriesNames,
        ...authorNames,
    ].map(normalizeSearchText).join(" ");
}

function getFilteredItems() {
    const query = normalizeSearchText(currentSearchQuery);
    const allItems = getAllItems();
    let items = allItems;
    if (query) {
        items = items.filter((item) => getItemSearchText(item).includes(query));
    }
    if (currentTypeFilter !== "all") {
        if (currentTypeFilter === "cd") {
            items = items.filter((item) => item.sourceType === "cd" && item.media_type === "cd");
        } else if (currentTypeFilter === "audiobook") {
            items = items.filter((item) => item.sourceType === "cd" && item.media_type === "audiobook");
        } else {
            // Web 小説も書籍として扱う（ローカルにレコードは無い）。
            items = items.filter((item) =>
                (item.sourceType === "book" && item.media_type !== "cd" && item.media_type !== "audiobook") ||
                item.sourceType === "narou");
        }
    }
    return items;
}

function getGrandSeriesItemIds(gs) {
    const ids = { books: new Set(), cds: new Set() };
    const allItems = getAllItems();
    for (const item of gs.items) {
        if (item.item_type === "book") {
            ids.books.add(item.item_id);
        } else if (item.item_type === "cd") {
            ids.cds.add(item.item_id);
        } else if (item.item_type === "series") {
            for (const it of allItems) {
                if (it.series_id === item.item_id) {
                    if (it.sourceType === "book") ids.books.add(it.originalId);
                    else ids.cds.add(it.originalId);
                }
            }
        }
    }
    return ids;
}

function groupByUserSeries(items) {
    const groups = {};
    const singles = [];

    for (const item of items) {
        if (item.series_id != null) {
            if (!groups[item.series_id]) {
                const s = allSeries.find((x) => x.id === item.series_id);
                groups[item.series_id] = {
                    series_id: item.series_id,
                    series_name: s ? s.name : `シリーズ ${item.series_id}`,
                    books: [],
                };
            }
            groups[item.series_id].books.push(item);
        } else {
            singles.push(item);
        }
    }

    return { groups, singles };
}

function parseVolumeSortKey(vol) {
    if (!vol) return [4, 0];
    const prefixes = [
        ["上", 1],
        ["前", 1],
        ["中", 2],
        ["下", 3],
        ["後", 3],
    ];
    for (const [p, base] of prefixes) {
        if (vol.startsWith(p)) {
            const rest = vol.slice(p.length);
            const num = rest ? parseInt(rest, 10) : 0;
            return [base, isNaN(num) ? 0 : num];
        }
    }
    const num = parseInt(vol, 10);
    return [4, isNaN(num) ? 0 : num];
}

function sortBookList(books) {
    return [...books].sort((a, b) => {
        const snA = a.series_number != null ? a.series_number : Infinity;
        const snB = b.series_number != null ? b.series_number : Infinity;

        if (snA !== Infinity || snB !== Infinity) {
            if (snA !== snB) return snA - snB;
            const va = parseVolumeSortKey(a.volume);
            const vb = parseVolumeSortKey(b.volume);
            if (va[0] !== vb[0] || va[1] !== vb[1]) return va[0] - vb[0] || va[1] - vb[1];
            return getSortId(b) - getSortId(a);
        }

        let cmp = 0;
        if (currentSort === "title") {
            cmp = a.title.localeCompare(b.title, "ja");
        } else if (currentSort === "publish_date") {
            const da = a.publish_date || "";
            const db = b.publish_date || "";
            cmp = db.localeCompare(da);
        } else {
            cmp = getSortId(b) - getSortId(a);
        }
        if (cmp !== 0) return cmp;
        const va = parseVolumeSortKey(a.volume);
        const vb = parseVolumeSortKey(b.volume);
        if (va[0] !== vb[0] || va[1] !== vb[1]) return va[0] - vb[0] || va[1] - vb[1];
        return getSortId(b) - getSortId(a);
    });
}

// 並び順の比較に使う数値 ID。Web 小説は narou_id、ローカル書籍は id。
function getSortId(item) {
    if (item.sourceType === "narou") return Number(item.narou_id) || 0;
    return Number(item.id) || 0;
}

function getMaxId(books) {
    return books.length > 0 ? Math.max(...books.map(getSortId)) : 0;
}

function getLatestDate(books) {
    const dates = books.map((b) => b.publish_date || "").filter((d) => d);
    if (dates.length === 0) return "";
    return [...dates].sort().reverse()[0];
}

function renderBookCard(item) {
    const isNarou = item.sourceType === "narou";
    const copiesBadge = item.copies_count > 0
        ? ` <span class="copy-count-badge${item.lent_count > 0 ? ' copy-lent-badge' : ''}">${item.copies_count}${item.lent_count > 0 ? ' (' + item.lent_count + '貸出)' : ''}</span>`
        : "";
    const mediaType = item.media_type || "book";
    const mediaBadges = { cd: "CD", audiobook: "AB" };
    // Web 小説はカバーが配信されないので、種類だけを示す。
    const mediaBadge = isNarou
        ? '<span class="media-badge media-badge--web">Web</span>'
        : (mediaBadges[mediaType] ? `<span class="media-badge media-badge--${mediaType}">${mediaBadges[mediaType]}</span>` : "");
    const offlineApi = offlineAvailabilityApi();
    const bookUnavailable = Boolean(offlineApi && typeof offlineApi.isBookAvailableOffline === "function"
        && !offlineApi.isBookAvailableOffline(item));
    const readsBook = isBooksCatalogue && isCatalogueBook(item);
    const clickHandler = catalogueItemClickHandler(item);
    let readHref = isNarou ? narouReaderUrl(item.narou_id) : bookReaderUrl(item.id);
    if (!isNarou && offlineApi && typeof offlineApi.isOffline === "function" && offlineApi.isOffline()
        && typeof offlineApi.isBookFileAvailableOffline === "function" && Array.isArray(item.files)) {
        const cachedFile = item.files.find((file) => file && offlineApi.isBookFileAvailableOffline(file));
        if (cachedFile) readHref = bookReaderUrl(item.id, cachedFile.id);
    }
    const cardClass = `book-card${bookUnavailable ? " is-offline-unavailable" : ""}`;
    const cardOpening = readsBook
        ? (bookUnavailable
            ? `<div class="${cardClass}"><a class="book-card-read" href="#" aria-disabled="true" tabindex="-1" onclick="event.preventDefault();return false;" aria-label="${escapeAttr(item.title)}（オフラインのため開けません）" title="オフラインのため開けません（キャッシュ未保存）">`
            : `<div class="${cardClass}"><a class="book-card-read" href="${escapeAttr(readHref)}" aria-label="${escapeAttr(item.title)}を読む">`)
        : `<div class="${cardClass}" role="button" tabindex="${bookUnavailable && isNarou ? "-1" : "0"}" aria-label="${escapeAttr(item.title)}を表示"${bookUnavailable && isNarou ? ' aria-disabled="true" title="オフラインのため開けません（キャッシュ未保存）"' : ""} onclick="${clickHandler}" onkeydown="if(event.target===this&&(event.key==='Enter'||event.key===' ')){event.preventDefault();this.click();}">`;
    const authorLabel = item.sourceType === "book"
        ? getBookAuthorLabel(item)
        : (item.authors || []).map((author) => author.name).join(", ");
    // Web 小説にローカル専用の操作は出さない（詳細・編集・削除は無い）。
    const narouLink = isNarou && item.toc_url
        ? `<div class="book-id" onclick="event.stopPropagation()"><a href="${escapeAttr(item.toc_url)}" target="_blank" rel="noopener noreferrer">元のページを開く</a></div>`
        : "";
    return `
    ${cardOpening}
        ${
            item.cover_url
                ? `<img class="book-cover" src="/images/${escapeAttr(item.cover_url)}" alt="${escapeAttr(item.title)}" loading="lazy">`
                : '<div class="book-cover-placeholder">No Image</div>'
        }
        ${mediaBadge}
        <div class="book-info">
            <div class="book-title">${escapeHtml(item.title)}${copiesBadge}</div>
            ${authorLabel ? `<div class="book-author">${escapeHtml(authorLabel)}</div>` : ""}
            ${item.publisher ? `<div class="book-meta">${escapeHtml(item.publisher)}</div>` : ""}
        </div>
    ${readsBook ? "</a>" : ""}
    ${item.sourceType === "book" ? `<div class="book-id" onclick="event.stopPropagation()">書籍ID: <code>${item.id}</code> <button type="button" class="btn btn-xs btn-ghost" aria-label="書籍ID ${item.id} をコピー" onclick="copyBookId(event, ${item.id}, this)">コピー</button><span class="book-id-status" role="status"></span></div>` : ""}
    ${narouLink}
    ${readsBook && !isNarou ? `<button type="button" class="btn btn-xs btn-ghost book-card-details" onclick="showDetail(${item.id})" aria-label="${escapeAttr(item.title)}の詳細">詳細</button>` : ""}
    </div>`;
}

async function copyBookId(event, bookId, button) {
    event.stopPropagation();
    const status = button.parentElement.querySelector(".book-id-status");
    try {
        await navigator.clipboard.writeText(String(bookId));
        status.textContent = "コピーしました";
    } catch {
        status.textContent = "コピーできません。IDを選択してコピーしてください";
    }
}

function downloadCdOriginals(cdId) {
    const cd = (allCds || []).find((item) => item.id === cdId);
    const tracks = (cd?.tracks || []).filter((track) => track.file_hash);
    if (tracks.length === 0) return;

    const triggerDownload = (track) => {
        const link = document.createElement("a");
        link.href = `/audio/${encodeURIComponent(track.file_hash)}`;
        link.download = track.file_name || `${cd.title}-${String(track.track_number).padStart(2, "0")}`;
        link.hidden = true;
        document.body.appendChild(link);
        link.click();
        window.setTimeout(() => link.remove(), 1000);
    };

    tracks.forEach((track, index) => {
        if (index === 0) {
            triggerDownload(track);
        } else {
            window.setTimeout(() => triggerDownload(track), index * 200);
        }
    });
}

function renderCdCard(item) {
    const mediaType = item.media_type || "cd";
    const mediaBadges = { cd: "CD", audiobook: "AB" };
    const mediaBadge = mediaBadges[mediaType] ? `<span class="media-badge media-badge--${mediaType}">${mediaBadges[mediaType]}</span>` : "";

    const offlineApi = offlineAvailabilityApi();
    const offline = Boolean(offlineApi && typeof offlineApi.isOffline === "function" && offlineApi.isOffline());
    const albumUnavailable = Boolean(offlineApi && typeof offlineApi.isAlbumAvailableOffline === "function"
        && !offlineApi.isAlbumAvailableOffline(item));

    let discCount = item.disc_count || 1;
    let tracks = item.tracks || [];
    if (tracks.length > 0) {
        const maxDisc = Math.max(...tracks.map((t) => t.disc_number || 1), 1);
        discCount = Math.max(discCount, maxDisc);
    }

    let tracksHtml = "";
    if (tracks.length > 0) {
        const MAX_DISPLAY = 6;
        const shown = tracks.slice(0, MAX_DISPLAY);
        const remaining = tracks.length - MAX_DISPLAY;

        const lines = shown.map((t) => {
            const hasAudio = t.file_hash ? ' cd-card-track-has-audio' : '';
            const trackUnavailable = Boolean(offline && t.file_hash && offlineApi
                && typeof offlineApi.isTrackAvailableOffline === "function"
                && !offlineApi.isTrackAvailableOffline(t));
            const trackNumber = String(t.track_number).padStart(2, "0");
            const fallbackFileName = `${item.title}-${trackNumber}`;
            const audioUrl = t.file_hash ? `/audio/${encodeURIComponent(t.file_hash)}` : "";
            const downloadAction = trackUnavailable
                ? `<a class="cd-card-track-action" href="#" aria-disabled="true" tabindex="-1" onclick="event.stopPropagation();event.preventDefault();return false;" aria-label="${escapeAttr(t.title)}をダウンロード" title="オフラインのためダウンロードできません">
                            <span class="material-icons" aria-hidden="true">download</span>
                        </a>`
                : `<a class="cd-card-track-action" href="${audioUrl}" download="${escapeAttr(t.file_name || fallbackFileName)}" onclick="event.stopPropagation()" aria-label="${escapeAttr(t.title)}をダウンロード">
                            <span class="material-icons" aria-hidden="true">download</span>
                        </a>`;
            const previewAction = trackUnavailable
                ? `<button type="button" class="cd-card-track-action" disabled aria-label="${escapeAttr(t.title)}を再生" title="オフラインのため再生できません（キャッシュ未保存）">
                            <span class="material-icons" aria-hidden="true">play_arrow</span>
                        </button>`
                : `<button type="button" class="cd-card-track-action" onclick="event.stopPropagation();playPreviewAudio('${audioUrl}',${jsStringAttr(t.title)},this,${escapeAttr(JSON.stringify({ file_hash: t.file_hash, file_name: t.file_name || "" }))})" aria-label="${escapeAttr(t.title)}を再生">
                            <span class="material-icons" aria-hidden="true">play_arrow</span>
                        </button>`;
            const audioActions = t.file_hash ? `
                    <span class="cd-card-track-actions">
                        ${previewAction}
                        ${downloadAction}
                    </span>` : "";
            return `<span class="cd-card-track${hasAudio}${trackUnavailable ? " is-offline-unavailable" : ""}">
                <span class="cd-card-track-copy">${trackNumber}. ${escapeHtml(t.title)}${t.duration ? ` <span class="cd-card-duration">${escapeHtml(t.duration)}</span>` : ""}</span>
                ${audioActions}
            </span>`;
        }).join("");

        if (lines) {
            tracksHtml = `<div class="cd-card-tracks">${lines}</div>`;
            if (remaining > 0) {
                tracksHtml += `<div class="cd-card-more">他 ${remaining} 曲</div>`;
            }
        }
    } else if (discCount > 1) {
        tracksHtml = `<div class="cd-card-tracks-empty">${discCount}枚組</div>`;
    }

    const subParts = [];
    const artist = getCdArtistName(item);
    if (artist) {
        subParts.push(escapeHtml(artist));
    } else if (item.authors && item.authors.length > 0) {
        subParts.push(item.authors.map((a) => escapeHtml(a.name)).join(", "));
    }
    if (item.label || item.catalog_number) {
        subParts.push(escapeHtml([item.label, item.catalog_number].filter(Boolean).join(" · ")));
    }
    if (item.dlsite_id) {
        subParts.push(escapeHtml(item.dlsite_id));
    }

    const hasAudio = tracks.some((track) => track.file_hash);
    const actionsHtml = hasAudio ? `
            <div class="cd-card-actions">
                <button type="button" class="cd-card-action cd-card-action--play"${albumUnavailable ? ' disabled title="オフラインのため再生できません（キャッシュ未保存）"' : ''} onclick="event.stopPropagation();openCdPlayer(${item.originalId})">
                    <span class="material-icons" aria-hidden="true">play_arrow</span>
                    <span>再生</span>
                </button>
                <button type="button" class="cd-card-action cd-card-action--download"${offline ? ' disabled title="オフラインのためダウンロードできません"' : ' title="CD内の原音トラックをまとめてダウンロード"'} onclick="event.stopPropagation();downloadCdOriginals(${item.originalId})">
                    <span class="material-icons" aria-hidden="true">download</span>
                    <span>CD DL</span>
                </button>
            </div>` : "";

    return `
    <div class="book-card cd-card-v${albumUnavailable ? " is-offline-unavailable" : ""}" role="button" tabindex="0" aria-label="${escapeAttr(item.title)}の詳細を表示" onclick="showCdDetail(${item.originalId})" onkeydown="if(event.target===this&&(event.key==='Enter'||event.key===' ')){event.preventDefault();this.click();}">
        ${
            item.cover_url
                ? `<img class="book-cover" src="/images/${escapeAttr(item.cover_url)}" alt="${escapeAttr(item.title)}" loading="lazy">`
                : '<div class="book-cover-placeholder">No Image</div>'
        }
        ${mediaBadge}
        <div class="book-info">
            <div class="book-title">${escapeHtml(item.title)}</div>
            ${subParts.length > 0 ? `<div class="book-author">${subParts.join(" / ")}</div>` : ""}
            ${tracksHtml}
            ${actionsHtml}
        </div>
    </div>`;
}

function renderSeriesCard(series, books) {
    const coversHtml = books.slice(0, 8).map((b) =>
        b.cover_url
            ? `<img class="book-cover" src="/images/${escapeAttr(b.cover_url)}" alt="" loading="lazy">`
            : '<div class="book-cover-placeholder"></div>'
    ).join("");

    const offlineApi = offlineAvailabilityApi();
    const unavailable = Boolean(offlineApi && typeof offlineApi.isItemAvailableOffline === "function"
        && books.length > 0 && !books.some((book) => offlineApi.isItemAvailableOffline(book)));
    const cols = Math.min(Math.max(books.length, 1), 4);
    return `
    <div class="series-card${unavailable ? " is-offline-unavailable" : ""}" role="button" tabindex="0" aria-label="${escapeAttr(series.series_name)}の巻一覧を表示" onclick="showSeriesModal(${series.series_id})" onkeydown="if(event.target===this&&(event.key==='Enter'||event.key===' ')){event.preventDefault();this.click();}">
        <div class="series-covers series-covers--n${cols}">${coversHtml}</div>
        <div class="series-info">
            <div class="series-label">シリーズ</div>
            <div class="series-title">${escapeHtml(series.series_name)}</div>
            <div class="series-count">${books.length}冊</div>
        </div>
    </div>`;
}

function renderGrandSeriesCard(gs, books) {
    const coversHtml = books.slice(0, 12).map((b) =>
        b.cover_url
            ? `<img class="book-cover" src="/images/${escapeAttr(b.cover_url)}" alt="" loading="lazy">`
            : '<div class="book-cover-placeholder"></div>'
    ).join("");

    const memberships = isBooksCatalogue
        ? gs.items.filter((item) => books.some((book) =>
            (item.item_type === "book" && book.originalId === item.item_id)
            || (item.item_type === "series" && book.series_id === item.item_id)))
        : gs.items;
    const seriesCount = memberships.filter((it) => it.item_type === "series").length;
    const directBookCount = memberships.filter((it) => it.item_type === "book").length;
    const directCdCount = memberships.filter((it) => it.item_type === "cd").length;
    const subInfo = [];
    if (seriesCount > 0) subInfo.push(`${seriesCount}シリーズ`);
    if (directBookCount > 0) subInfo.push(`${directBookCount}冊`);
    if (directCdCount > 0) subInfo.push(`${directCdCount}枚`);
    const subInfoStr = subInfo.join(" + ");

    const offlineApi = offlineAvailabilityApi();
    const unavailable = Boolean(offlineApi && typeof offlineApi.isItemAvailableOffline === "function"
        && books.length > 0 && !books.some((book) => offlineApi.isItemAvailableOffline(book)));
    const cols = Math.min(Math.max(books.length, 1), 6);
    return `
    <div class="grand-series-card${unavailable ? " is-offline-unavailable" : ""}" role="button" tabindex="0" aria-label="${escapeAttr(gs.name)}の内容を表示" onclick="showGrandSeriesModal(${gs.id})" onkeydown="if(event.target===this&&(event.key==='Enter'||event.key===' ')){event.preventDefault();this.click();}">
        <div class="series-covers grand-series-covers series-covers--n${cols}">${coversHtml}</div>
        <div class="series-info">
            <div class="series-label grand-label">大シリーズ</div>
            <div class="series-title">${escapeHtml(gs.name)}</div>
            <div class="series-count">${books.length}件${subInfoStr ? ` (${subInfoStr})` : ""}</div>
        </div>
    </div>`;
}

function buildGridHtml(items) {
    const seriesIdsInGrand = new Set();
    const bookIdsInGrand = new Set();
    const cdIdsInGrand = new Set();
    for (const gs of allGrandSeries) {
        const ids = getGrandSeriesItemIds(gs);
        for (const bid of ids.books) bookIdsInGrand.add(bid);
        for (const cid of ids.cds) cdIdsInGrand.add(cid);
        for (const item of gs.items) {
            if (item.item_type === "series") seriesIdsInGrand.add(item.item_id);
        }
    }

    const gridItems = [];

    for (const gs of allGrandSeries) {
        const ids = getGrandSeriesItemIds(gs);
        const gsItems = items.filter((it) =>
            (it.sourceType === "book" && ids.books.has(it.originalId)) ||
            (it.sourceType === "cd" && ids.cds.has(it.originalId))
        );
        if (gsItems.length === 0) continue;
        gridItems.push({ type: "grand_series", gs, books: gsItems });
    }

    const { groups, singles } = groupByUserSeries(items);

    for (const [sid, series] of Object.entries(groups)) {
        if (seriesIdsInGrand.has(parseInt(sid, 10))) continue;
        gridItems.push({ type: "series", series, books: series.books });
    }

    for (const item of singles) {
        if (
            (item.sourceType === "book" && bookIdsInGrand.has(item.originalId)) ||
            (item.sourceType === "cd" && cdIdsInGrand.has(item.originalId))
        ) continue;
        gridItems.push({ type: "item", item, books: [item] });
    }

    for (const item of gridItems) {
        item._sorted = sortBookList(item.books);
    }

    function getItemVolumeKey(item) {
        if (item._sorted.length > 0) return parseVolumeSortKey(item._sorted[0].volume);
        return [99, 0];
    }

    gridItems.sort((a, b) => {
        if (currentSort === "title") {
            const nameA = a.type === "grand_series" ? a.gs.name : a.type === "series" ? a.series.series_name : a.item.title;
            const nameB = b.type === "grand_series" ? b.gs.name : b.type === "series" ? b.series.series_name : b.item.title;
            const cmp = nameA.localeCompare(nameB, "ja");
            if (cmp !== 0) return cmp;
            const vkA = getItemVolumeKey(a);
            const vkB = getItemVolumeKey(b);
            if (vkA[0] !== vkB[0] || vkA[1] !== vkB[1]) return vkA[0] - vkB[0] || vkA[1] - vkB[1];
        } else if (currentSort === "publish_date") {
            const da = getLatestDate(a.books);
            const db = getLatestDate(b.books);
            if (da !== db) return db.localeCompare(da);
        }
        return getMaxId(b.books) - getMaxId(a.books);
    });

    let html = "";
    for (const item of gridItems) {
        const sortedBooks = item._sorted;
        if (item.type === "grand_series") {
            html += renderGrandSeriesCard(item.gs, sortedBooks);
        } else if (item.type === "series") {
            html += renderSeriesCard(item.series, sortedBooks);
        } else if (item.item.sourceType === "cd") {
            html += renderCdCard(item.item);
        } else {
            html += renderBookCard(item.item);
        }
    }
    return html;
}

function renderItemsByAuthor(items) {
    const authorMap = new Map();

    for (const item of items) {
        const primary = getPrimaryCreator(item);
        if (!primary) {
            if (!authorMap.has("__none__")) authorMap.set("__none__", { author: null, books: [] });
            authorMap.get("__none__").books.push(item);
            continue;
        }
        if (!authorMap.has(primary.key)) {
            authorMap.set(primary.key, { author: primary, books: [] });
        }
        authorMap.get(primary.key).books.push(item);
    }

    const entries = [...authorMap.entries()].sort((a, b) => {
        if (a[0] === "__none__") return 1;
        if (b[0] === "__none__") return -1;
        return a[1].author.name.localeCompare(b[1].author.name, "ja");
    });

    let html = "";

    for (const [key, { author, books }] of entries) {
        const groupKey = String(key);
        const isCollapsed = currentSearchQuery.length === 0 && collapsedAuthorGroups.has(groupKey);
        const headerHtml = author
            ? `<button type="button" class="author-group-header" aria-expanded="${!isCollapsed}">
                    <span class="author-group-name">${escapeHtml(author.name)}</span>
                    <span class="author-group-count">${books.length}件</span>
                </button>`
            : `<button type="button" class="author-group-header author-group-header--none" aria-expanded="${!isCollapsed}">
                    <span class="author-group-name">アーティスト未設定</span>
                    <span class="author-group-count">${books.length}件</span>
                </button>`;

        html += `<div class="author-group${isCollapsed ? " author-group--collapsed" : ""}" data-author-group="${escapeAttr(groupKey)}">${headerHtml}<div class="author-group-grid">`;
        html += buildGridHtml(books);
        html += `</div></div>`;
    }

    return html;
}

function renderItems() {
    const bookGrid = authorBookGrid || document.getElementById("book-grid");
    const bookCount = document.getElementById("book-count");
    if (!bookGrid) return;
    const allItems = getAllItems();
    if (allItems.length === 0) {
        bookGrid.innerHTML = `<p class="empty-state">${isBooksCatalogue
            ? "ISBN/ISDNで本を登録してください"
            : "ISBN/JANで書籍またはCDを登録してください"}</p>`;
        if (bookCount) bookCount.textContent = "(0件)";
        return;
    }

    const items = getFilteredItems();
    const totalCount = getAllItems().length;
    if (bookCount) {
        bookCount.textContent = currentSearchQuery
            ? `(${items.length} / ${totalCount}件)`
            : `(${totalCount}件)`;
    }

    if (items.length === 0) {
        bookGrid.className = "";
        bookGrid.innerHTML = '<p class="empty-state">該当するアイテムがありません</p>';
        return;
    }

    if (currentView === "author") {
        bookGrid.className = "book-grid-author";
        bookGrid.innerHTML = renderItemsByAuthor(items);
    } else {
        bookGrid.className = "";
        bookGrid.id = "book-grid";
        bookGrid.innerHTML = buildGridHtml(items);
    }
}

if (!window.DANTALIAN_SPA && document.getElementById("book-grid")) {
    mountBookGrid();
}
