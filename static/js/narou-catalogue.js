// Web 小説 (narou.rs) のカタログはブラウザが narou.rs から直接取得する。
//
// Dantalian には写しや EPUB を作らない。ローカル書籍の一覧とは独立して読み込む:
// 取得が遅くても失敗しても、ローカル書籍はそのまま表示し、異常は状態行で知らせる。
const NAROU_CATALOGUE_MIN_INTERVAL_MS = 60 * 1000;
let narouCatalogueLoadedAt = 0;
let narouCatalogueNeedsRecovery = false;
let narouCatalogueRefreshing = false;
let narouCatalogueRefreshQueued = false;

// オフライン表示のキャッシュ日時 (ローカル時刻の文字列)。
function formatNarouSavedAt(savedAt) {
    const date = new Date(savedAt || 0);
    return Number.isFinite(date.getTime()) ? date.toLocaleString() : "";
}

async function refreshNarouCatalogue() {
    if (narouCatalogueRefreshing) {
        // 取得中にオンライン復帰などで再要求された場合は、現在の結果を
        // 待たずに終了後に必ず一度取り直す。
        narouCatalogueRefreshQueued = true;
        return;
    }
    narouCatalogueRefreshing = true;
    try {
        await refreshNarouCatalogueOnce();
    } finally {
        narouCatalogueRefreshing = false;
        if (narouCatalogueRefreshQueued) {
            narouCatalogueRefreshQueued = false;
            void refreshNarouCatalogue();
        }
    }
}

async function refreshNarouCatalogueOnce() {
    const status = document.getElementById("narou-catalogue-status");
    const client = window.narouClient;
    if (!client) return;
    setNarouCatalogueStatus(status, "Web 小説を narou.rs から取得中…");
    try {
        const result = await client.loadCatalogueOnce();
        narouCatalogueLoadedAt = Date.now();
        narouCatalogueNeedsRecovery = result.state === "offline";
        if (result.state === "offline") {
            setNarouCatalogueStatus(status,
                `オフラインのためキャッシュした Web 小説一覧を表示しています（${formatNarouSavedAt(result.savedAt)}）。`);
        } else if (result.state === "disabled") {
            setNarouCatalogueStatus(status, "");
        } else if (!result.items.length) {
            setNarouCatalogueStatus(status, "対象の Web 小説はありません。");
        } else {
            const tags = result.tags.join("、");
            setNarouCatalogueStatus(status,
                `Web 小説 ${result.items.length} 件を narou.rs から直接取得しました（対象タグ: ${tags}）。カバーは表示されません。`);
        }
        // 届いたぶんだけ一覧を描き直す（ローカル書籍の読み込みを妨げない）。
        document.dispatchEvent(new CustomEvent("dantalian:narou-catalogue", { detail: result }));
    } catch (error) {
        narouCatalogueNeedsRecovery = true;
        client.items = [];
        client.state = "error";
        document.dispatchEvent(new CustomEvent("dantalian:narou-catalogue"));
        const source = client.openUrl(error.connection);
        setNarouCatalogueStatus(status,
            `Web 小説を取得できませんでした: ${error.message}。ローカル書籍はそのまま表示しています。`,
            source ? { href: source, label: "narou.rs でログイン" } : null);
    }
}

function setNarouCatalogueStatus(status, message, link) {
    if (!status) return;
    status.textContent = message || "";
    if (link && link.href) {
        const anchor = document.createElement("a");
        anchor.href = link.href;
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
        anchor.textContent = link.label || "narou.rs を開く";
        status.append(" ", anchor);
    }
    status.hidden = !message;
}

if (!window.DANTALIAN_SPA) {
    setInterval(() => {
        if (document.visibilityState === "visible") void refreshNarouCatalogue();
    }, 5 * 60 * 1000);

    document.addEventListener("visibilitychange", () => {
        // タブ back 回来た直後は取り直さない（5 分ごとの更新に任せる）。
        if (document.visibilityState !== "visible") return;
        if (!narouCatalogueNeedsRecovery
            && Date.now() - narouCatalogueLoadedAt < NAROU_CATALOGUE_MIN_INTERVAL_MS) return;
        void refreshNarouCatalogue();
    });

    // オフラインから復帰したら次の定期更新を待たずに取り直す。
    window.addEventListener("online", () => {
        narouCatalogueLoadedAt = Date.now();
        void refreshNarouCatalogue();
    });
    window.addEventListener("pageshow", () => {
        void refreshNarouCatalogue();
    });
}
