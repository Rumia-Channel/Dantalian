// 読書画面 (`/reader/`): SPA 内 Managed Embedded リーダー。
//
// Bibi を同一 Origin iframe として SPA の中に起動する。ホストの document は
// 遷移で破棄されないため、AudioRuntime / Player UI / 再生キューは読書中も
// そのまま動き続ける (preservesAudio)。スタンドアロン遷移時代の
// 「キューを localStorage に退避して別の音声要素で再構成する」ミニプレイヤーは
// この画面では使わない。
//
// 起動クエリは旧ランチャーと同じ形を保つ:
//   /reader/?book=<id>[&file=<file_id>][&entry=start|end][&from=<return path>]
//   /reader/?narou=<id>[&entry=start|end][&from=<return path>]
// 判定・解決・URL 組み立ては /js/reader-launch.js (ReaderLaunch) を再利用する。
//
// シリーズ間ナビゲーション (bibi:managed-host:navigate) は router の通常遷移に
// 乗せる。クエリが変われば router はページを再マウントするため、次巻の解決・
// 旧 iframe 破棄・新 iframe 生成はすべて通常の遷移ライフサイクルで処理される。

import { RouteScope } from "../core/lifecycle.js";
import { loadStyles, loadClassicScript } from "../core/assets.js";
import { ManagedEmbeddedBibiAdapter } from "../reader/managed-embedded-adapter.js";

const HOST_NAVIGATION_PATHS = Object.freeze(["/", "/books/", "/edit/", "/authors/", "/reader/"]);
const PLAYER_INSET_POLL_MS = 400;

function isAllowedHostPath(pathname) {
    return HOST_NAVIGATION_PATHS.some((path) => (path === "/" ? pathname === "/" : pathname.startsWith(path)));
}

// シリーズ間移動の要求を検証する。受理した場合だけ true を返す。
// 検証は managed-host 仕様 §7 に従う: 同一 Origin・許可パス・遷移先書籍の
// 利用可否をホスト側でも独立に確かめる。
async function acceptReaderNavigation(message, transaction, { launch, router }) {
    const href = message?.destination?.href;
    if (typeof href !== "string" || !href) return false;
    let url;
    try {
        url = new URL(href, window.location.origin);
    } catch {
        return false;
    }
    if (url.origin !== window.location.origin) return false;
    if (!isAllowedHostPath(url.pathname)) return false;

    const signal = transaction && transaction.signal ? transaction.signal : undefined;
    const stillCurrent = () => !transaction || typeof transaction.isCurrent !== "function" || transaction.isCurrent();

    // /reader/ 宛 (next / previous) は遷移先の書籍または小説が実際に開けることを
    // 確かめる。開けないものへ進んでエラー画面を出すより、現在の本のまま
    // Bibi 側にエラーを表示する方が読書を中断しない。
    if (url.pathname === "/reader/" || url.pathname === "/reader") {
        const bookId = url.searchParams.get("book");
        const narouId = url.searchParams.get("narou");
        try {
            if (bookId) {
                if (!launch.validateBookId(bookId)) return false;
                const response = await fetch(launch.bookFetchPath(bookId), { cache: "no-store", signal });
                if (!response.ok) return false;
                const book = await response.json();
                if (!Array.isArray(book?.files) || !book.files.length) return false;
            } else if (narouId) {
                if (!launch.validateNarouId(narouId)) return false;
                const client = window.narouClient;
                if (!client) return false;
                await client.loadNovel(Number(narouId));
            } else {
                return false;
            }
        } catch {
            return false;
        }
        if (!stillCurrent()) return false;
    }

    if (!stillCurrent()) return false;
    // 受理。履歴更新・次の書籍解決・旧 iframe 破棄・新 iframe 生成は
    // router の遷移がまとめて処理する (クエリが変わるため必ず再マウントになる)。
    void router.navigate(url.pathname + url.search);
    return true;
}

function renderStatus(container, { message, returnPath, returnLabel, loginUrl }) {
    const doc = container.ownerDocument;
    const status = doc.createElement("div");
    status.className = "reader-embed-status";
    if (loginUrl) status.setAttribute("role", "alert");
    const text = doc.createElement("p");
    text.className = "reader-embed-status-message";
    text.textContent = message;
    status.appendChild(text);
    if (loginUrl) {
        const login = doc.createElement("a");
        login.className = "btn btn-sm btn-outline-accent";
        login.href = loginUrl;
        login.target = "_blank";
        login.rel = "noopener noreferrer";
        login.textContent = "narou.rs でログイン";
        status.appendChild(login);
    }
    if (returnPath) {
        const back = doc.createElement("a");
        back.className = "btn btn-sm btn-ghost";
        back.href = returnPath;
        back.textContent = returnLabel || "戻る";
        status.appendChild(back);
    }
    const existing = container.querySelector(".reader-embed-status");
    if (existing) existing.remove();
    container.appendChild(status);
    return status;
}

export async function mount(root, context) {
    const scope = new RouteScope({ signal: context.signal });
    const services = context.services || {};
    const router = services.router || context.router;

    await Promise.all([
        loadStyles(["/css/reader-embed.css"]),
        loadClassicScript("/js/reader-launch.js"),
        loadClassicScript("/js/narou-client.js"),
    ]);
    if (!scope.isActive()) {
        scope.dispose();
        return { dispose() {} };
    }

    const launch = window.ReaderLaunch;
    if (!launch) {
        throw new Error("読書ランチャーのヘルパーを読み込めませんでした。");
    }

    const parameters = new URLSearchParams(context.search || window.location.search);
    const requestedReturn = launch.normalizeRequestedReturn(parameters.get("from"));
    const returnPath = launch.sanitizeReturnPath(requestedReturn, window.location.origin);
    const returnLabel = launch.returnLabelForPath(new URL(returnPath, window.location.origin).pathname);

    // 全画面コンテナ。SPA のヘッダー・ボトムナビは覆い、プレイヤー (z-index 999+)
    // だけが上に重なる。読書に必要なのは音声操作とシリーズ案内で、それ以外の
    // シェル UI は読書中は不要。
    const container = root.ownerDocument.createElement("div");
    container.className = "reader-embed";
    const frameMount = root.ownerDocument.createElement("div");
    frameMount.className = "reader-embed-mount";
    root.replaceChildren(container);
    container.appendChild(frameMount);
    renderStatus(container, { message: "読書画面を開いています…" });

    // プレイヤーのミニバーが表示されている間は、その上端までしか iframe を
    // 広げない (Bibi のスライダー・メニューがバーの裏に隠れないように)。
    // 高さは表示状態で変わるため、定期的に実測して反映する。
    const syncPlayerInset = () => {
        let inset = 0;
        const bar = root.ownerDocument.querySelector(".player-mini");
        if (bar) {
            const rect = bar.getBoundingClientRect();
            const style = window.getComputedStyle(bar);
            if (rect.height > 0 && style.display !== "none" && style.visibility !== "hidden") {
                inset = Math.max(0, Math.round(window.innerHeight - rect.top));
            }
        }
        container.style.bottom = `${inset}px`;
    };
    syncPlayerInset();
    scope.interval(syncPlayerInset, PLAYER_INSET_POLL_MS);
    scope.on(window, "resize", syncPlayerInset);

    const bookId = parameters.get("book");
    const narouId = parameters.get("narou");
    const fileId = parameters.get("file");
    const entry = parameters.get("entry");

    const request = bookId != null && bookId !== ""
        ? { kind: "book", bookId, fileId, entry, returnTo: returnPath }
        : { kind: "narou", narouId: narouId ?? "", entry, returnTo: returnPath };

    async function resolveBook() {
        if (request.kind === "narou") {
            const resolved = await launch.resolveNarouReaderLaunch({
                narouId: request.narouId,
                from: returnPath,
                entry,
                origin: window.location.origin,
                narouClient: window.narouClient,
            });
            const client = window.narouClient;
            return {
                url: resolved.href,
                identity: {
                    bookKey: client.bookKey(Number(request.narouId), resolved.connection),
                    contentHash: client.contentHash(resolved.novel),
                },
            };
        }
        const resolved = await launch.resolveBookReaderLaunch({
            bookId: request.bookId,
            fileId: request.fileId,
            from: returnPath,
            entry,
            origin: window.location.origin,
            fetcher: fetch,
        });
        return {
            url: resolved.href,
            identity: {
                bookKey: `book:${resolved.book.id}`,
                contentHash: resolved.file.file_hash,
            },
        };
    }

    const adapter = new ManagedEmbeddedBibiAdapter({
        mount: frameMount,
        resolveBook,
        acceptNavigation: (message, transaction) => acceptReaderNavigation(message, transaction, { launch, router }),
    });

    // open はバックグラウンドで進める。iframe の読み込みと handshake を待っていると
    // 画面遷移そのものが止まるため、ステータス表示を先に返して非同期で開く。
    void adapter.open(request).then(() => {
        if (!scope.isActive()) return;
        const status = container.querySelector(".reader-embed-status");
        if (status) status.remove();
    }).catch((error) => {
        if (!scope.isActive()) return;
        const loginUrl = launch.narouLoginUrl(window.narouClient, error);
        renderStatus(container, {
            message: `本を開けませんでした。${error && error.message ? error.message : error}`,
            returnPath,
            returnLabel,
            loginUrl: loginUrl || null,
        });
    });

    return {
        dispose() {
            adapter.dispose();
            scope.dispose();
            container.remove();
        },
    };
}
