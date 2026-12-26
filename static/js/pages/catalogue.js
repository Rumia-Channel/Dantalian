// 統合カタログ画面（`/` 全メディア一覧・`/books/` 書籍一覧の共通モジュール）。
// 画面遷移で AudioRuntime / Player UI を破棄せず、画面固有リソースのみを RouteScope で解放する。

import { RouteScope } from "../core/lifecycle.js";
import { loadStyles, loadClassicScript } from "../core/assets.js";

const CARD_SIZE_KEY = "dantalian_card_size";
const CARD_SIZES = ["lg", "md", "sm"];

function renderCatalogueControls(slot, booksOnly, scope, settings) {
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
        '<div class="settings-buttons" id="sort-buttons">' +
        '<button type="button" class="width-btn" data-sort="id">登録順</button>' +
        '<button type="button" class="width-btn" data-sort="title">タイトル順</button>' +
        '<button type="button" class="width-btn" data-sort="publish_date">発売日順</button>' +
        '</div>';
    slot.appendChild(sortGroup);

    if (!booksOnly) {
        const typeGroup = document.createElement("div");
        typeGroup.className = "settings-group";
        typeGroup.innerHTML =
            '<span class="settings-label">表示</span>' +
            '<div class="settings-buttons" id="type-filter-buttons">' +
            '<button type="button" class="width-btn active" data-type="all">全</button>' +
            '<button type="button" class="width-btn" data-type="book">書籍</button>' +
            '<button type="button" class="width-btn" data-type="cd">CD</button>' +
            '<button type="button" class="width-btn" data-type="audiobook">AB</button>' +
            '</div>';
        slot.appendChild(typeGroup);
    }
}

function renderTemplate(root, booksOnly) {
    const heading = booksOnly ? "本" : "登録済み一覧";
    const tabListLabel = booksOnly ? "本の表示" : "一覧表示";
    const authorTabLabel = booksOnly ? "著者別" : "アーティスト別";
    const searchAria = booksOnly ? ' aria-label="本を検索"' : "";

    root.innerHTML = `
        <section class="booklist">
            <div class="booklist-header">
                <h2>${heading} <span id="book-count"></span></h2>
                <div class="view-tabs" role="tablist" aria-label="${tabListLabel}">
                    <button type="button" class="view-tab active" role="tab" aria-selected="true" data-view="author">${authorTabLabel}</button>
                    <button type="button" class="view-tab" role="tab" aria-selected="false" data-view="grid">一覧</button>
                </div>
            </div>
            <p id="narou-catalogue-status" role="status" aria-live="polite" hidden></p>
            <div class="book-search">
                <input type="search" id="book-search-input" placeholder="検索" autocomplete="off"${searchAria}>
                <button type="button" id="book-search-clear" class="book-search-clear" aria-label="検索をクリア">
                    <span class="material-icons" aria-hidden="true">close</span>
                </button>
            </div>
            <div id="book-grid"><p class="spa-loading">読み込み中…</p></div>
        </section>

        <div id="detail-overlay" class="detail-overlay hidden" onclick="closeDetail(event)">
            <div class="detail-modal" role="dialog" aria-modal="true" aria-label="詳細" onclick="event.stopPropagation()">
                <button type="button" class="detail-close" onclick="closeDetail()" aria-label="閉じる">
                    <span class="material-icons" aria-hidden="true">close</span>
                </button>
                <div id="detail-content"></div>
            </div>
        </div>
    `;
}

export async function mount(root, context) {
    const scope = new RouteScope({ signal: context.signal });
    const services = context.services;
    const booksOnly = context.route?.mode === "books";
    const controlsSlot = services.getControlsSlot ? services.getControlsSlot() : document.getElementById("route-controls-slot");

    document.body.dataset.catalogue = booksOnly ? "books" : "all";

    await Promise.all([
        loadStyles([
            "/css/book-card.css",
            "/css/series.css",
            "/css/detail.css",
        ]),
        loadClassicScript("/js/book-links.js"),
        loadClassicScript("/js/searchable-select.js"),
        loadClassicScript("/js/narou-client.js"),
        loadClassicScript("/js/narou-catalogue.js"),
        loadClassicScript("/js/book-grid.js"),
        loadClassicScript("/js/detail.js"),
    ]);
    if (!scope.isActive()) {
        scope.dispose();
        return { dispose() {} };
    }

    if (window.OfflineAvailability && typeof window.OfflineAvailability.refresh === "function") {
        void window.OfflineAvailability.refresh();
    }

    renderTemplate(root, booksOnly);
    renderCatalogueControls(controlsSlot, booksOnly, scope, services.settings);

    const searchParams = new URLSearchParams(context.search || window.location.search);
    const gridHandle = typeof window.mountBookGrid === "function"
        ? window.mountBookGrid({
            booksOnly,
            signal: scope.signal,
            query: {
                q: searchParams.get("q"),
                view: searchParams.get("view"),
                sort: searchParams.get("sort"),
                type: searchParams.get("type"),
            },
        })
        : null;
    if (gridHandle && typeof gridHandle.dispose === "function") {
        scope.track(() => gridHandle.dispose());
    }
    if (typeof window.bindDetailEscape === "function") {
        window.bindDetailEscape(scope.signal);
    }

    let catalogueReady = false;
    let loadGeneration = 0;
    const renderLoadError = () => {
        const bookGrid = document.getElementById("book-grid");
        const bookCount = document.getElementById("book-count");
        if (!bookGrid) return;
        const errors = typeof window.getDataLoadErrors === "function" ? window.getDataLoadErrors() : {};
        const details = Object.entries(errors)
            .map(([key, message]) => `${key}: ${message}`)
            .join(" / ");
        if (bookCount) bookCount.textContent = "";
        bookGrid.innerHTML = `
            <div class="load-error" role="alert">
                <span class="material-icons" aria-hidden="true">cloud_off</span>
                <p>一覧データを読み込めませんでした。登録内容は削除されていません。</p>
                <small>${window.escapeHtml ? window.escapeHtml(details) : details}</small>
                <button type="button" class="btn btn-ghost" data-retry-catalogue>再読み込み</button>
            </div>`;
        const retryBtn = bookGrid.querySelector("[data-retry-catalogue]");
        if (retryBtn) {
            scope.on(retryBtn, "click", () => { void loadCatalogue({ force: true }); });
        }
    };

    const keys = booksOnly
        ? ["series", "grandSeries", "storageLocations", "books"]
        : ["series", "grandSeries", "storageLocations", "labels", "cds", "books"];
    const loadCatalogue = async ({ force = false } = {}) => {
        if (!scope.isActive()) return false;
        const generation = ++loadGeneration;
        const results = await Promise.allSettled(
            keys.map((key) => services.library.get(key, { force, signal: scope.signal })),
        );
        if (!scope.isActive()) return false;
        // 無効化・再読み込みで後から始まった取得がある場合、古い取得の成否で
        // 最新の表示を上書きしない（新しい取得が描画した後に古い失敗で
        // 一覧をエラー表示へ戻すのを防ぐ）。
        if (generation !== loadGeneration) return false;

        const allOk = results.every((res) => res.status === "fulfilled");
        catalogueReady = allOk;
        if (allOk) {
            if (typeof window.renderItems === "function") window.renderItems();
        } else {
            renderLoadError();
        }
        if (typeof window.refreshNarouCatalogue === "function") {
            void window.refreshNarouCatalogue();
        }
        return allOk;
    };

    window.refreshHome = () => loadCatalogue({ force: true });
    scope.track(() => {
        if (window.refreshHome) delete window.refreshHome;
    });

    let narouNeedsRecovery = false;
    scope.on(document, "dantalian:narou-catalogue", (event) => {
        const detail = event && event.detail;
        narouNeedsRecovery = !detail || detail.state === "offline";
        if (scope.isActive() && catalogueReady && typeof window.renderItems === "function") {
            window.renderItems();
        }
    });

    // Web 小説 (narou.rs) の 5 分更新タイマーとタブ復帰再取得を画面スコープで管理。
    scope.interval(() => {
        if (document.visibilityState === "visible" && typeof window.refreshNarouCatalogue === "function") {
            void window.refreshNarouCatalogue();
        }
    }, 5 * 60 * 1000);

    let lastNarouRefreshAt = Date.now();
    const refreshNarouAfterResume = () => {
        if (document.visibilityState !== "visible") return;
        if (Date.now() - lastNarouRefreshAt < 1000) return;
        if (!narouNeedsRecovery && catalogueReady
            && Date.now() - lastNarouRefreshAt < 60 * 1000) return;
        lastNarouRefreshAt = Date.now();
        if (!catalogueReady) {
            void loadCatalogue({ force: true });
            return;
        }
        if (typeof window.refreshNarouCatalogue === "function") {
            void window.refreshNarouCatalogue();
        }
    };
    scope.on(document, "visibilitychange", refreshNarouAfterResume);
    scope.on(window, "pageshow", refreshNarouAfterResume);
    scope.on(window, "focus", refreshNarouAfterResume);

    // オフラインからオンラインへ戻ったら、キャッシュ表示のまま待たずに
    // ローカル一覧と Web 小説一覧の両方を再取得する。
    scope.on(window, "online", () => {
        if (!scope.isActive()) return;
        lastNarouRefreshAt = Date.now();
        void loadCatalogue({ force: true });
    });

    const unsubStore = services.library.subscribe((event) => {
        if (!scope.isActive()) return;
        if (event.type === "cleared" || (event.type === "invalidate" && event.keys.some((key) => keys.includes(key)))) {
            void loadCatalogue({ force: false });
        }
    });
    scope.track(unsubStore);

    await loadCatalogue();

    return {
        dispose() {
            if (typeof window.closeDetail === "function") {
                try { window.closeDetail(); } catch {}
            }
            if (controlsSlot) controlsSlot.innerHTML = "";
            if (document.body.dataset.catalogue) delete document.body.dataset.catalogue;
            scope.dispose();
        },
    };
}
