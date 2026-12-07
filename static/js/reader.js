(async function openStandaloneReader() {
    const parameters = new URLSearchParams(location.search);
    const bookId = parameters.get("book");
    const narouId = parameters.get("narou");
    const status = document.getElementById("reader-status");
    const message = document.getElementById("reader-status-message");
    const back = document.getElementById("reader-back");
    const edit = document.getElementById("reader-edit");
    const download = document.getElementById("reader-download");

    // 判定・解決・URL 組み立ては /js/reader-launch.js（ReaderLaunch）に集約する。
    // このファイルは DOM への反映と遷移だけを担当する。
    const launch = window.ReaderLaunch;
    if (!launch) throw new Error("読書ランチャーのヘルパーを読み込めませんでした。");

    const requestedReturn = launch.normalizeRequestedReturn(parameters.get("from"));
    const returnPath = launch.sanitizeReturnPath(requestedReturn, location.origin);
    if (returnPath !== launch.DEFAULT_RETURN_PATH || requestedReturn === launch.DEFAULT_RETURN_PATH) {
        back.href = returnPath;
        back.textContent = launch.returnLabelForPath(new URL(returnPath, location.origin).pathname);
    }

    // Web 小説 (narou.rs) は書誌情報をブラウザが直接取得し、EPUB も
    // narou.rs から直接読む（Dantalian は 302 を発行するだけ）。
    async function openNarouReader(id, from) {
        const resolved = await launch.resolveNarouReaderLaunch({
            narouId: id,
            from,
            entry: parameters.get("entry"),
            origin: location.origin,
            narouClient: window.narouClient,
        });
        document.getElementById("reader-title").textContent = resolved.title;
        // Replace the launcher so browser Back returns directly to the catalogue.
        location.replace(resolved.href);
    }

    // 元のランチャーは書籍 ID の検証を通過した直後に「書籍情報」リンクを出し、
    // その後 fetch やファイル検証が失敗してもそれを残していた。解決処理の
    // 同じ位置（onBookIdValid）で表示し、取得できた書籍の書名も反映する。
    let revealedBook = null;
    function revealBookId(editHref) {
        edit.href = editHref;
        edit.classList.remove("hidden");
    }
    function revealBookTitle(book) {
        if (revealedBook) return;
        revealedBook = book;
        document.getElementById("reader-title").textContent = book.title;
    }

    try {
        if (narouId) {
            await openNarouReader(narouId, returnPath);
            return;
        }
        let resolved;
        try {
            resolved = await launch.resolveBookReaderLaunch({
                bookId,
                fileId: parameters.get("file"),
                from: returnPath,
                entry: parameters.get("entry"),
                origin: location.origin,
                fetcher: fetch,
                onBookIdValid: revealBookId,
            });
        } catch (error) {
            if (!error.book) throw error;
            revealBookTitle(error.book);
            throw error;
        }
        revealBookTitle(resolved.book);
        download.href = resolved.bookUrl;
        download.download = resolved.downloadName;
        download.classList.remove("hidden");
        // Replace the launcher so browser Back returns directly to the catalogue.
        location.replace(resolved.href);
    } catch (error) {
        status.setAttribute("role", "alert");
        message.textContent = `本を開けませんでした。${error.message}`;
        // 認証が必要なときは、narou.rs でのログインを案内する。
        const source = launch.narouLoginUrl(window.narouClient, error);
        if (source) {
            const anchor = document.createElement("a");
            anchor.href = source;
            anchor.target = "_blank";
            anchor.rel = "noopener noreferrer";
            anchor.textContent = "narou.rs でログイン";
            message.append(" ", anchor);
        }
    }
})();
