// LibraryStore writes these same bindings through window for classic-script views.
var allBooks = [];
var allCds = [];
var allSeries = [];
var allGrandSeries = [];
var allStorageLocations = [];
var allLabels = [];
let previewAudio = null;
let previewAudioButton = null;
let previewObjectUrl = null;
let previewRequestId = 0;
const dataLoadErrors = {};

// CD/オーディオブックを一覧・音楽ページ・プレイヤーで同じアーティスト名に揃える。
// authors は編集画面の「アーティスト」欄(cd_authors)を指し、最優先で使う。
// 次に音声タグの album_artist、CD/AB基本情報の旧来の artist 文字列、
// 最後にアップロード音声の artist タグを使う。
function getCdArtistIdentity(cd) {
    if (!cd || typeof cd !== "object") return null;

    const nonEmpty = (value) => {
        const text = String(value == null ? "" : value).trim();
        return text || null;
    };

    const authors = Array.isArray(cd.authors) ? cd.authors : [];
    const primaryAuthor = authors
        .filter((author) => author && nonEmpty(author.name))
        .slice()
        .sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0))[0];
    if (primaryAuthor) {
        return {
            source: "author",
            id: primaryAuthor.id,
            name: nonEmpty(primaryAuthor.name),
        };
    }

    const albumArtist = nonEmpty(cd.album_artist);
    if (albumArtist) return { source: "album_artist", name: albumArtist };

    const artist = nonEmpty(cd.artist);
    if (artist) return { source: "artist", name: artist };

    const trackArtist = nonEmpty(cd.track_artist);
    return trackArtist ? { source: "track_artist", name: trackArtist } : null;
}

function getCdArtistName(cd) {
    return getCdArtistIdentity(cd)?.name || "";
}

function recordDataLoadError(key, error) {
    dataLoadErrors[key] = error instanceof Error ? error.message : String(error || "読み込みに失敗しました");
    console.error(`${key} load failed:`, error);
}

function clearDataLoadError(key) {
    delete dataLoadErrors[key];
}

function getDataLoadErrors() {
    return { ...dataLoadErrors };
}

// Refresh restored catalogues and other tabs only after a successful mutation.
// No polling or D1 revision table; hidden tabs defer work until they are visible.
function observeDataChanges(refresh) {
    const revision = () => {
        try { return localStorage.getItem("dantalian_data_revision") || ""; }
        catch { return null; }
    };
    let seen = revision();
    let running = null;
    let requested = false;
    let epoch = 0;
    let loadingEpoch = -1;
    let loadingRevision;
    function reload() {
        requested = true;
        if (running || document.visibilityState === "hidden") return running;
        running = (async () => {
            while (requested && document.visibilityState !== "hidden") {
                requested = false;
                const started = revision();
                loadingEpoch = epoch;
                loadingRevision = started;
                if (await refresh() !== false) seen = started;
                if (revision() !== started) requested = true;
            }
        })().catch(error => console.error("Catalogue refresh failed:", error))
            .finally(() => { running = null; });
        return running;
    }
    const changed = () => {
        const current = revision();
        if (running && loadingEpoch === epoch && loadingRevision === current) return running;
        if (seen !== current || current === null) return reload();
    };
    window.addEventListener("storage", event => {
        if (event.key === "dantalian_data_revision") changed();
    });
    window.addEventListener("pagehide", event => {
        if (event.persisted) {
            epoch += 1;
            requested = true;
        }
    });
    window.addEventListener("pageshow", event => {
        if (event.persisted && (!running || loadingEpoch !== epoch)) reload();
    });
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState !== "hidden") {
            if (requested) reload();
            else changed();
        }
    });
    return reload;
}

function escapeHtml(text) {
    if (text == null) return "";
    const div = document.createElement("div");
    div.textContent = text;
    return div.innerHTML;
}

function escapeAttr(text) {
    if (text == null) return "";
    // HTML 属性コンテキスト用。& " ' を実体参照化（バックスラッシュは使わない）。
    // 二重引用符で囲んだ属性 (value="...") でも、onclick="fn('...')" のような
    // JS 文字列コンテキストでも正しく復号される (&#39; / &quot; は HTML パーサが ' " に戻す)。
    return String(text)
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

// インラインイベントハンドラ内の JS 文字列リテラル用 (onclick="fn('${escapeJs(x)}')")。
// \ と引用符・改行をバックスラッシュエスケープする。value="..." のような通常属性には
// 使わないこと (\\ がリテラルとして残る)。通常属性には escapeAttr を使う。
function escapeJs(text) {
    if (text == null) return "";
    return String(text)
        .replace(/\\/g, "\\\\")
        .replace(/'/g, "\\'")
        .replace(/"/g, '\\"')
        .replace(/\r/g, "\\r")
        .replace(/\n/g, "\\n")
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029");
}

// 二重引用符で囲んだインラインイベントハンドラ属性に、JS の文字列リテラルとして
// 値を埋め込む用 (onclick="fn(${jsStringAttr(x)})")。
// JSON.stringify で JS 側のエスケープを確保したうえで escapeAttr で HTML 属性を
// 保護する。escapeJs を属性へ直接埋めると、バックスラッシュは HTML パーサに
// 意味を持たないため `"` で属性を脱出できてしまう。
function jsStringAttr(text) {
    const json = JSON.stringify(String(text == null ? "" : text));
    return escapeAttr(json)
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029");
}

// 検索・グループキー用の正規化: 小文字化 + NFKC + 半角カタカナ→全角 + 空白除去。
function normalizeSearchText(value) {
    return String(value || "")
        .toLowerCase()
        .normalize("NFKC")
        .replace(/[ぁ-ゖ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0x60))
        .replace(/\s+/g, "");
}

function startRegisterProgress(element, operation) {
    const startedAt = Date.now();
    const formatElapsed = () => {
        const elapsedSeconds = Math.floor((Date.now() - startedAt) / 1000);
        const minutes = Math.floor(elapsedSeconds / 60);
        const seconds = String(elapsedSeconds % 60).padStart(2, "0");
        return `${minutes}:${seconds}`;
    };
    const render = () => {
        element.textContent = `処理中: ${operation}（経過 ${formatElapsed()}）`;
    };
    element.className = "pending";
    element.setAttribute("aria-live", "polite");
    element.setAttribute("aria-atomic", "true");
    element.setAttribute("aria-busy", "true");
    render();
    const timer = window.setInterval(render, 1000);

    return () => {
        window.clearInterval(timer);
        element.removeAttribute("aria-busy");
    };
}


function normalizePublishDateInput(value) {
    const raw = String(value ?? "").trim();
    if (!raw) return "";

    const ascii = raw
        .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
        .replace(/[－／．]/g, (ch) => ({ "－": "-", "／": "/", "．": "." })[ch]);
    let parts;
    if (/^[0-9]+$/.test(ascii)) {
        if (ascii.length === 4) parts = [ascii.slice(0, 4)];
        else if (ascii.length === 6) parts = [ascii.slice(0, 4), ascii.slice(4, 6)];
        else if (ascii.length === 8) parts = [ascii.slice(0, 4), ascii.slice(4, 6), ascii.slice(6, 8)];
        else return "";
    } else {
        parts = ascii
            .replace(/年/g, "-")
            .replace(/月/g, "-")
            .replace(/日/g, "")
            .split(/[-/.]/)
            .filter(Boolean);
    }

    const year = Number(parts[0]);
    if (parts.length < 1 || !/^\d{4}$/.test(parts[0]) || year < 1900 || year > 2999) return "";
    if (parts.length === 1) return `${String(year).padStart(4, "0")}-NN-NN`;

    const monthText = String(parts[1]).toUpperCase();
    if (parts.length === 2) {
        if (monthText === "NN") return `${String(year).padStart(4, "0")}-NN-NN`;
        const month = Number(monthText);
        return month >= 1 && month <= 12
            ? `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-NN`
            : "";
    }
    if (parts.length !== 3) return "";

    const dayText = String(parts[2]).toUpperCase();
    if (monthText === "NN" && dayText === "NN") return `${String(year).padStart(4, "0")}-NN-NN`;
    const month = Number(monthText);
    if (month < 1 || month > 12) return "";
    if (dayText === "NN") return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-NN`;

    const day = Number(dayText);
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return day >= 1 && day <= daysInMonth
        ? `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
        : "";
}

function bindPublishDateInputs(root = document) {
    root.querySelectorAll("input[data-publish-date]").forEach((input) => {
        const normalize = () => {
            const raw = input.value.trim();
            if (!raw) {
                input.setCustomValidity("");
                return;
            }
            const normalized = normalizePublishDateInput(raw);
            if (normalized) {
                input.value = normalized;
                input.setCustomValidity("");
            } else {
                input.setCustomValidity("YYYY-MM-DD または YYYY-MM-NN 形式で入力してください");
            }
        };
        normalize();
        input.addEventListener("input", () => input.setCustomValidity(""));
        input.addEventListener("blur", normalize);
    });
}

async function loadSeries() {
    try {
        const res = await fetch("/api/series");
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        allSeries = await res.json();
        clearDataLoadError("series");
        return true;
    } catch (error) {
        recordDataLoadError("series", error);
        allSeries = [];
        return false;
    }
}

async function loadGrandSeries() {
    try {
        const res = await fetch("/api/grand-series");
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        allGrandSeries = await res.json();
        clearDataLoadError("grand-series");
        return true;
    } catch (error) {
        recordDataLoadError("grand-series", error);
        allGrandSeries = [];
        return false;
    }
}

async function loadBooks() {
    try {
        const books = [];
        let cursor = null;
        do {
            const query = new URLSearchParams({ limit: "100" });
            if (cursor) query.set("cursor", cursor);
            const res = await fetch(`/api/books?${query.toString()}`);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const page = await res.json();
            if (!page || !Array.isArray(page.items)) {
                throw new Error("Invalid books page response");
            }
            books.push(...page.items);
            cursor = page.next_cursor || null;
        } while (cursor);
        allBooks = books;
        clearDataLoadError("books");
        return true;
    } catch (err) {
        recordDataLoadError("books", err);
        allBooks = [];
        return false;
    }
}

async function loadCds() {
    try {
        const res = await fetch("/api/cds");
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        allCds = await res.json();
        clearDataLoadError("cds");
        return true;
    } catch (err) {
        recordDataLoadError("cds", err);
        allCds = [];
        return false;
    }
}

async function loadCd(id) {
    try {
        const res = await fetch(`/api/cds/${id}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const cd = await res.json();
        const index = allCds.findIndex(item => item.id === id);
        if (index < 0) allCds.push(cd);
        else allCds[index] = cd;
        clearDataLoadError("cds");
        return true;
    } catch (error) {
        allCds = allCds.filter(item => item.id !== id);
        recordDataLoadError("cds", error);
        return false;
    }
}

async function loadStorageLocations() {
    try {
        const res = await fetch("/api/storage-locations");
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        allStorageLocations = await res.json();
        clearDataLoadError("storage-locations");
        return true;
    } catch (error) {
        recordDataLoadError("storage-locations", error);
        allStorageLocations = [];
        return false;
    }
}

async function loadLabels() {
    try {
        const res = await fetch("/api/labels");
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        allLabels = await res.json();
        clearDataLoadError("labels");
        return true;
    } catch (error) {
        recordDataLoadError("labels", error);
        allLabels = [];
        return false;
    }
}

function getStorageLocationPath(locationId) {
    if (locationId == null) return "";
    const parts = [];
    let current = allStorageLocations.find((l) => l.id === locationId);
    while (current) {
        parts.unshift(current.name);
        current = current.parent_id != null
            ? allStorageLocations.find((l) => l.id === current.parent_id)
            : null;
    }
    return parts.join(" > ");
}

function findBookGrandSeries(bookId) {
    for (const gs of allGrandSeries) {
        if (gs.items.some((it) => it.item_type === "book" && it.item_id === bookId)) return gs;
    }
    return null;
}

function findSeriesGrandSeries(seriesId) {
    for (const gs of allGrandSeries) {
        if (gs.items.some((it) => it.item_type === "series" && it.item_id === seriesId)) return gs;
    }
    return null;
}

function findCdGrandSeries(cdId) {
    for (const gs of allGrandSeries) {
        if (gs.items.some((it) => it.item_type === "cd" && it.item_id === cdId)) return gs;
    }
    return null;
}

function getBookIndirectGrandSeriesIds(bookId) {
    const book = allBooks.find((b) => b.id === bookId);
    if (!book || book.series_id == null) return new Set();
    const ids = new Set();
    for (const gs of allGrandSeries) {
        if (gs.items.some((it) => it.item_type === "series" && it.item_id === book.series_id)) {
            ids.add(gs.id);
        }
    }
    return ids;
}

function isBookInGrandSeriesViaSeries(bookId) {
    const book = allBooks.find((b) => b.id === bookId);
    if (!book || book.series_id == null) return false;
    return findSeriesGrandSeries(book.series_id) != null;
}

function showConfirm(opts) {
    // オーバーレイは1つだけなので、表示中に別の確認を始めると文言と
    // イベントが混ざる。別トラックの並行アップロードで上書き確認が
    // 同時に来るため、呼び出し順に直列化して1件ずつ表示する。
    const result = showConfirmQueue.then(() => showConfirmDialog(opts));
    showConfirmQueue = result.then(() => {}, () => {});
    return result;
}

let showConfirmQueue = Promise.resolve();

function showConfirmDialog(opts) {
    if (typeof opts === "string") opts = { message: opts };

    const message = opts.message || "";
    const okLabel = opts.okLabel || "OK";
    const cancelLabel = opts.cancelLabel || "キャンセル";
    const okClass = opts.okClass || "btn btn-sm btn-outline-danger";
    const previouslyFocused = document.activeElement;

    let overlay = document.getElementById("confirm-overlay");
    if (!overlay) {
        overlay = document.createElement("div");
        overlay.id = "confirm-overlay";
        overlay.className = "confirm-overlay hidden";
        overlay.innerHTML = `
            <div class="confirm-box" role="alertdialog" aria-modal="true" aria-labelledby="confirm-message">
                <div class="confirm-message" id="confirm-message"></div>
                <div class="confirm-actions">
                    <button class="btn btn-sm btn-ghost" id="confirm-cancel"></button>
                    <button class="btn btn-sm btn-outline-danger" id="confirm-ok"></button>
                </div>
            </div>`;
        document.body.appendChild(overlay);
    }

    const msgEl = document.getElementById("confirm-message");
    const okBtn = document.getElementById("confirm-ok");
    const cancelBtn = document.getElementById("confirm-cancel");

    msgEl.textContent = message;
    okBtn.textContent = okLabel;
    cancelBtn.textContent = cancelLabel;
    okBtn.className = okClass;
    overlay.classList.remove("hidden");

    return new Promise((resolve) => {
        function cleanup() {
            overlay.classList.add("hidden");
            okBtn.removeEventListener("click", onOk);
            cancelBtn.removeEventListener("click", onCancel);
            overlay.removeEventListener("click", onBg);
            document.removeEventListener("keydown", onKey);
            if (previouslyFocused && typeof previouslyFocused.focus === "function") {
                previouslyFocused.focus();
            }
        }

        function onOk() { cleanup(); resolve(true); }
        function onCancel() { cleanup(); resolve(false); }
        function onBg(e) { if (e.target === overlay) { cleanup(); resolve(false); } }
        function onKey(e) {
            if (e.key === "Escape") {
                cleanup();
                resolve(false);
                return;
            }
            if (e.key !== "Tab") return;
            const focusable = [cancelBtn, okBtn].filter((element) => !element.disabled);
            if (focusable.length === 0) return;
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (e.shiftKey && document.activeElement === first) {
                e.preventDefault();
                last.focus();
            } else if (!e.shiftKey && document.activeElement === last) {
                e.preventDefault();
                first.focus();
            }
        }

        okBtn.addEventListener("click", onOk);
        cancelBtn.addEventListener("click", onCancel);
        overlay.addEventListener("click", onBg);
        document.addEventListener("keydown", onKey);
        okBtn.focus();
    });
}

function setPreviewButtonState(button, playing) {
    if (!button) return;
    const icon = button.querySelector(".material-icons");
    if (icon) icon.textContent = playing ? "pause" : "play_arrow";
    button.setAttribute("aria-label", playing ? "一時停止" : "再生");
    button.title = playing ? "一時停止" : "再生";
}

function stopPreviewAudio() {
    const player = previewAudio;
    const button = previewAudioButton;
    previewAudio = null;
    previewAudioButton = null;
    previewRequestId += 1;
    if (previewObjectUrl) {
        try { URL.revokeObjectURL(previewObjectUrl); } catch {}
        previewObjectUrl = null;
    }
    if (player) {
        player.pause();
        player.removeAttribute("src");
        player.load();
        player.remove();
    }
    setPreviewButtonState(button, false);
}

function previewAudioHashFromUrl(url) {
    try {
        const parsed = new URL(url, location.href);
        if (parsed.origin !== location.origin || !parsed.pathname.startsWith("/audio/")) return "";
        const encoded = parsed.pathname.slice("/audio/".length);
        if (!encoded || encoded.includes("/")) return "";
        return decodeURIComponent(encoded);
    } catch {
        return "";
    }
}

function startPreviewAudioElement(sourceUrl, title, button, options = {}) {
    const persistentPlayer = document.getElementById("dantalian-audio-player");
    if (persistentPlayer) {
        persistentPlayer.pause();
        persistentPlayer.remove();
    }

    const player = document.createElement("audio");
    player.preload = "auto";
    player.hidden = true;
    player.setAttribute("aria-hidden", "true");
    player.setAttribute("data-title", title || "");
    player.dataset.previewUrl = options.previewUrl || sourceUrl;
    if (options.previewKey) player.dataset.previewKey = options.previewKey;
    if (options.cached) previewObjectUrl = sourceUrl;
    player.src = sourceUrl;
    player.addEventListener("play", () => {
        if (previewAudio === player) setPreviewButtonState(button, true);
    });
    player.addEventListener("pause", () => {
        if (previewAudio === player) setPreviewButtonState(button, false);
    });
    player.addEventListener("ended", () => {
        if (previewAudio === player) stopPreviewAudio();
    }, { once: true });
    player.addEventListener("error", () => {
        if (previewAudio === player) stopPreviewAudio();
    }, { once: true });
    document.body.appendChild(player);
    previewAudio = player;
    previewAudioButton = button;

    const playPromise = player.play();
    if (playPromise && typeof playPromise.catch === "function") {
        playPromise.catch(() => {
            if (previewAudio === player) stopPreviewAudio();
        });
    }
}

function playPreviewAudio(url, title, button = null, track = null) {
    const offlineApi = window.OfflineAvailability;
    if (offlineApi && typeof offlineApi.isOffline === "function" && offlineApi.isOffline()) {
        const hash = previewAudioHashFromUrl(url);
        if (!hash) return;
        const previewKey = `cached:${hash}`;
        if (previewAudio && previewAudio.dataset.previewKey === previewKey) {
            if (previewAudio.paused) {
                const playPromise = previewAudio.play();
                if (playPromise && typeof playPromise.catch === "function") playPromise.catch(() => {});
            } else {
                previewAudio.pause();
            }
            return;
        }
        const requestId = previewRequestId + 1;
        stopPreviewAudio();
        const cacheTrack = track && typeof track === "object"
            ? { ...track, file_hash: hash }
            : { file_hash: hash };
        const lookup = typeof getCachedAudioSource === "function"
            ? getCachedAudioSource(cacheTrack).catch(() => null)
            : Promise.resolve(null);
        void Promise.resolve(lookup).then((source) => {
            if (requestId !== previewRequestId) {
                if (source && source.url && typeof releaseCachedAudioSource === "function") {
                    releaseCachedAudioSource(source.url);
                }
                return;
            }
            if (!source || !source.url) return;
            startPreviewAudioElement(source.url, title, button, { previewKey, cached: true });
        });
        return;
    }
    if (previewAudio && previewAudio.dataset.previewUrl === url) {
        if (previewAudio.paused) {
            const playPromise = previewAudio.play();
            if (playPromise && typeof playPromise.catch === "function") {
                playPromise.catch(() => {});
            }
        } else {
            previewAudio.pause();
        }
        return;
    }

    stopPreviewAudio();
    startPreviewAudioElement(url, title, button, { previewUrl: url, previewKey: url, cached: false });
}

function playAudio(url, title) {
    stopPreviewAudio();
    let player = document.getElementById("dantalian-audio-player");
    if (!player) {
        player = document.createElement("audio");
        player.id = "dantalian-audio-player";
        player.controls = true;
        player.style.cssText = "position:fixed;bottom:0;left:0;right:0;z-index:9999;width:100%;background:var(--color-bg-surface);border-top:1px solid var(--color-border-light);";
        document.body.appendChild(player);
    }
    player.src = url;
    player.setAttribute("data-title", title);
    player.play();
}

// 失敗した API 応答を、原因を特定できる形で取り出す。
// Worker が返す JSON だけでなく、Cloudflare のエラーページ (503/502) のような
// HTML 応答も本文ごと保持する。本文は一度しか読めないため、呼び出し側は
// この戻り値だけを使って表示する。
const API_DIAGNOSTIC_HEADERS = [
    "content-type",
    "cf-ray",
    "cf-mitigated",
    "cf-cache-status",
    "server",
    "retry-after",
    "x-dantalian-error",
];

async function readApiDiagnostic(response) {
    let body = "";
    try {
        body = await response.text();
    } catch {}
    const headers = {};
    for (const name of API_DIAGNOSTIC_HEADERS) {
        const value = response.headers.get(name);
        if (value) headers[name] = value;
    }
    let json = null;
    if (body) {
        try {
            json = JSON.parse(body);
        } catch {}
    }
    const cloudflareCode = body.match(/Error\s*(\d{4})/)?.[1] || "";
    const rayId = body.match(/Ray ID:\s*([0-9a-f]+)/i)?.[1] || headers["cf-ray"] || "";
    return {
        url: response.url,
        status: response.status,
        statusText: response.statusText,
        headers,
        body: body.slice(0, 2000),
        json,
        cloudflareCode,
        rayId,
        serverMessage: (json && typeof json.error === "string" && json.error) || "",
    };
}

function describeApiDiagnostic(diagnostic) {
    const parts = [`status=${diagnostic.status}${diagnostic.statusText ? ` ${diagnostic.statusText}` : ""}`];
    if (diagnostic.cloudflareCode) parts.push(`cloudflare_error=${diagnostic.cloudflareCode}`);
    if (diagnostic.rayId) parts.push(`ray=${diagnostic.rayId}`);
    if (diagnostic.serverMessage) parts.push(`server="${diagnostic.serverMessage}"`);
    const headerText = Object.entries(diagnostic.headers)
        .map(([name, value]) => `${name}: ${value}`)
        .join(", ");
    if (headerText) parts.push(`headers={${headerText}}`);
    if (!diagnostic.json && diagnostic.body) {
        parts.push(`body="${diagnostic.body.replace(/\s+/g, " ").trim().slice(0, 300)}"`);
    }
    return parts.join(" ");
}
