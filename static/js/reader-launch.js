// 読書ランチャー（/reader/）の純粋な判定・URL 組み立て。
//
// `/reader/?book=<id>[&file=<file_id>][&from=...][&entry=...]` と
// `/reader/?narou=<id>[&from=...][&entry=...]` のどちらも、Dantalian の
// `/vendor/bibi/dantalian.html` をスタンドアロンページとして開く（外側
// iframe・Jo 埋め込みは使わない）。この起動 URL のクエリは Bibi 側の端末保存
// 識別子（storage-namespace / storage-user / book-key / content-hash）と
// 戻り先にそのまま効くため、1 文字のずれが保存位置の別枠化・別 Origin への
// 遷移につながる。すべて純関数としてここに集約し、Node のユニットテストと
// ブラウザの両方から同じ実装を使う。
//
// 古典的スクリプトとして読み込む（type="module" ではない）。`ReaderLaunch`
// を globalThis に置き、CommonJS (`module.exports`) があればそれにも載せる。
(function initReaderLaunch(root, factory) {
    const api = factory();
    const globalScope = root || (typeof globalThis !== "undefined" ? globalThis : null);
    if (globalScope) globalScope.ReaderLaunch = api;
    if (typeof module !== "undefined" && module && module.exports) {
        module.exports = api;
    }
})(typeof globalThis !== "undefined" ? globalThis : this, function createReaderLaunch() {
    "use strict";

    // 戻り先として許可するランチャー内パス。末尾スラッシュ固定で、`/` は home。
    const DEFAULT_RETURN_PATH = "/books/";
    const ALLOWED_RETURN_PATHS = ["/", "/books/", "/edit/", "/authors/"];
    const RETURN_LABELS = {
        "/": "一覧に戻る",
        "/books/": "本一覧に戻る",
        "/edit/": "編集に戻る",
        "/authors/": "著者一覧に戻る",
    };

    // 制御文字とバックスラッシュは URL の解釈を揺らすため、含む時点で受け付けない。
    const UNSAFE_RETURN_CHARS = /[\\\u0000-\u001f\u007f]/;
    // books / files の ID は 1 以上の整数、narou ID は 0 以上の整数。
    const BOOK_ID_PATTERN = /^[1-9]\d*$/;
    const NAROU_ID_PATTERN = /^(0|[1-9]\d*)$/;

    const BIBI_PAGE = "/vendor/bibi/dantalian.html";
    // ブラウザ EPUB 変換は大きな作品・仮想小説ほど全挿絵の取得と wasm 処理に
    // 数分かかる。SPA ホスト側の既定の起動期限（120 秒）を超えて打ち切られないよう、
    // ブラウザ変換が有効なオンラインの narou.rs 作品だけ待ち時間を延ばす。
    const BROWSER_EPUB_OPEN_TIMEOUT_MS = 15 * 60 * 1000;
    const BOOK_STORAGE_NAMESPACE = "dantalian";
    const NAROU_STORAGE_NAMESPACE = "narou";
    const DEFAULT_STORAGE_USER = "local";
    // entry=start / entry=end は Bibi の edge=head / edge=foot へ写す。
    const ENTRY_EDGES = { start: "head", end: "foot" };

    const MESSAGES = {
        narouId: "小説 ID が正しくありません。",
        narouClient: "narou クライアントを読み込めませんでした。",
        bookId: "読書する本が指定されていません。",
        bookNotFound: "本が見つかりません。",
        bookFetchFailed: (status) => `書籍情報を取得できませんでした（HTTP ${status}）。`,
        fileId: "ファイル指定が正しくありません。",
        noFiles: "この本にはファイルが登録されていません。「書籍情報」からファイルを登録してください。",
        fileNotFound: "指定されたファイルが見つかりません。",
        bookOffline: "オフラインのため書籍情報を取得できませんでした。オンラインで一度この本を開いてください。",
    };

    function resolveOrigin(origin) {
        if (origin instanceof URL) return origin.origin;
        if (typeof origin === "string" && origin) return new URL(origin).origin;
        if (typeof location !== "undefined" && location && location.origin) return location.origin;
        throw new Error("origin is required");
    }

    function canParseReturnPath(raw, origin) {
        try {
            return URL.canParse(raw, origin);
        } catch {
            return false;
        }
    }

    // `from` は同一 Origin の許可パスだけを通す。危険な値は既定に落とし、
    // 失敗（例外）は投げない: URL の場合は例外、パスの場合は既定値で区別できる。
    //
    // `raw` が渡された文字列は元のランチャーと同じ解決をする（空文字は
    // `URL.canParse` が真になり `/` に落ちる）。未指定 (null/undefined) だけを
    // 既定の本一覧として扱う。
    function sanitizeReturnPath(raw, origin, allowedPaths) {
        const allowed = allowedPaths === undefined ? ALLOWED_RETURN_PATHS : allowedPaths;
        const originValue = resolveOrigin(origin);
        const requested = raw == null ? DEFAULT_RETURN_PATH : String(raw);
        if (UNSAFE_RETURN_CHARS.test(requested) || !canParseReturnPath(requested, originValue)) {
            return DEFAULT_RETURN_PATH;
        }
        const url = new URL(requested, originValue);
        if (url.origin !== originValue || !allowed.includes(url.pathname)) {
            return DEFAULT_RETURN_PATH;
        }
        return url.pathname + url.search + url.hash;
    }

    // 戻りリンクの文言。許可パス以外は本一覧の文言にする。
    function returnLabelForPath(pathname) {
        return Object.prototype.hasOwnProperty.call(RETURN_LABELS, pathname)
            ? RETURN_LABELS[pathname]
            : RETURN_LABELS[DEFAULT_RETURN_PATH];
    }

    function validateBookId(id) {
        return typeof id === "string" && BOOK_ID_PATTERN.test(id);
    }

    function validateNarouId(id) {
        return typeof id === "string" && NAROU_ID_PATTERN.test(id);
    }

    function validateFileId(id) {
        return typeof id === "string" && BOOK_ID_PATTERN.test(id);
    }

    // ファイル指定が無ければ最古の添付を選ぶ。指定があれば ID 一致で探す
    // （見つからなければ null）。
    function selectBookFile(book, fileId) {
        const files = Array.isArray(book && book.files) ? book.files : [];
        if (fileId == null) return files[0] || null;
        return files.find((file) => String(file.id) === String(fileId)) || null;
    }

    // `URLSearchParams#get` は未指定も空文字も `""` として返すため、ランチャーは
    // 元の `get("from") || "/books/"` と同じく空文字を既定へ倒す。
    function normalizeRequestedReturn(raw) {
        return raw == null || raw === "" ? DEFAULT_RETURN_PATH : String(raw);
    }

    function edgeForEntry(entry) {
        return Object.prototype.hasOwnProperty.call(ENTRY_EDGES, entry) ? ENTRY_EDGES[entry] : null;
    }

    // ランチャーのクエリ付き URL。既存の呼び出し元が組み立てる
    // `/reader/?book=...` をそのまま返す（指定の無い項目は付けない）。
    // Order matters: book, narou, file, from, entry stay in this order.
    function buildReaderEntryUrl({ bookId, narouId, fileId, from, entry, origin } = {}) {
        const url = new URL("/reader/", resolveOrigin(origin));
        const parameters = new URLSearchParams();
        if (bookId != null) parameters.set("book", String(bookId));
        if (narouId != null) parameters.set("narou", String(narouId));
        if (fileId != null) parameters.set("file", String(fileId));
        if (from != null) parameters.set("from", String(from));
        if (entry != null) parameters.set("entry", String(entry));
        url.search = parameters;
        return url.href;
    }

    // Bibi スタンドアロンページの起動 URL。クエリの順序と名前は固定。
    function buildBibiLaunchUrl({
        bookUrl,
        bookKey,
        contentHash,
        storageNamespace,
        storageUser,
        returnPath,
        entry,
        origin,
    } = {}) {
        const url = new URL(BIBI_PAGE, resolveOrigin(origin));
        const parameters = new URLSearchParams({
            book: bookUrl,
            "book-key": bookKey,
            "content-hash": contentHash,
            "storage-namespace": storageNamespace,
            "storage-user": storageUser == null ? DEFAULT_STORAGE_USER : storageUser,
            "host-return-to": returnPath,
        });
        const edge = edgeForEntry(entry);
        if (edge) parameters.set("edge", edge);
        url.search = parameters;
        return url.href;
    }

    function bookDownloadUrl(file) {
        return `/epubs/${encodeURIComponent(file.file_hash)}`;
    }

    function bookEditUrl(bookId) {
        return `/edit/?mode=book&book=${encodeURIComponent(bookId)}`;
    }

    function bookFetchPath(bookId) {
        return `/api/books/${encodeURIComponent(bookId)}`;
    }

    function httpError(status) {
        return new Error(status === 404 ? MESSAGES.bookNotFound : MESSAGES.bookFetchFailed(status));
    }

    // 途中で失敗しても、取得済みの書籍を呼び出し元が反映できるようにする
    // （元のランチャーは fetch 成功の直後に書名を出し、以降の検証で失敗しても
    // 残していた）。
    function withBook(error, book) {
        if (book) error.book = book;
        return error;
    }

    // 通常書籍の起動内容を解決する。認証・通信の順序は従来どおり
    // 「ID 検証 → 書籍取得 → ファイル ID 検証 → ファイル選択」。
    //
    // オプションの `onBookIdValid` は、ID 検証を通過した直後に同期で呼ぶ。
    // 元のランチャーはそこで「書籍情報」リンクを出していた（fetch が失敗しても
    // 表示され続ける）ため、呼び出し元が同じ位置で DOM を更新できるようにする。
    async function resolveBookReaderLaunch({ bookId, fileId, from, entry, origin, fetcher, onBookIdValid } = {}) {
        if (!validateBookId(bookId)) throw new Error(MESSAGES.bookId);
        if (typeof onBookIdValid === "function") onBookIdValid(bookEditUrl(bookId));
        const fetchImpl = fetcher || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
        if (!fetchImpl) throw new Error(MESSAGES.bookFetchFailed(0));
        let response;
        try {
            response = await fetchImpl(bookFetchPath(bookId), { cache: "no-store" });
        } catch {
            // ネットワークに届かないとき (response が得られないとき) は
            // オフライン用の文言で案内する。HTTP エラーは従来どおり httpError。
            throw new Error(MESSAGES.bookOffline);
        }
        if (!response || !response.ok) {
            throw httpError(response ? response.status : 0);
        }
        const book = await response.json();
        if (fileId != null && !validateFileId(fileId)) throw withBook(new Error(MESSAGES.fileId), book);
        const files = Array.isArray(book && book.files) ? book.files : [];
        if (!files.length) throw withBook(new Error(MESSAGES.noFiles), book);
        const file = selectBookFile(book, fileId);
        if (!file) throw withBook(new Error(MESSAGES.fileNotFound), book);
        const bookUrl = bookDownloadUrl(file);
        const returnPath = sanitizeReturnPath(from, resolveOrigin(origin));
        const href = buildBibiLaunchUrl({
            bookUrl,
            bookKey: `book:${book.id}`,
            contentHash: file.file_hash,
            storageNamespace: BOOK_STORAGE_NAMESPACE,
            storageUser: DEFAULT_STORAGE_USER,
            returnPath,
            entry,
            origin,
        });
        return {
            book,
            file,
            bookUrl,
            editUrl: bookEditUrl(bookId),
            downloadName: file.file_name,
            returnPath,
            href,
        };
    }

    // Web 小説（narou.rs）の起動内容を解決する。書誌情報は narou クライアントが
    // ブラウザから直接取得し、EPUB も narou.rs から直接読む。
    async function resolveNarouReaderLaunch({ narouId, from, entry, origin, narouClient } = {}) {
        if (!validateNarouId(narouId)) throw new Error(MESSAGES.narouId);
        const client = narouClient || (typeof window !== "undefined" ? window.narouClient : null);
        if (!client) throw new Error(MESSAGES.narouClient);
        const novelId = Number(narouId);
        const { novel, connection, offline } = await client.loadNovel(novelId);
        const returnPath = sanitizeReturnPath(from, resolveOrigin(origin));
        const href = buildBibiLaunchUrl({
            bookUrl: client.epubUrl(novelId),
            bookKey: client.bookKey(novelId, connection),
            contentHash: client.contentHash(novel),
            storageNamespace: NAROU_STORAGE_NAMESPACE,
            storageUser: DEFAULT_STORAGE_USER,
            returnPath,
            entry,
            origin,
        });
        const browserEpub = offline !== true && Boolean(connection && connection.browser_epub === true);
        return {
            novel,
            connection,
            offline: offline === true,
            browserEpub,
            openTimeoutMs: browserEpub ? BROWSER_EPUB_OPEN_TIMEOUT_MS : undefined,
            title: novel.title || `小説 ${novelId}`,
            returnPath,
            href,
        };
    }

    // 認証が必要なときに案内する narou.rs のログイン宛先。無ければ空文字。
    function narouLoginUrl(narouClient, error) {
        const client = narouClient || (typeof window !== "undefined" ? window.narouClient : null);
        if (!client || typeof client.openUrl !== "function") return "";
        return client.openUrl(error && error.connection) || "";
    }

    const api = {
        DEFAULT_RETURN_PATH,
        ALLOWED_RETURN_PATHS,
        RETURN_LABELS,
        BIBI_PAGE,
        BROWSER_EPUB_OPEN_TIMEOUT_MS,
        BOOK_STORAGE_NAMESPACE,
        NAROU_STORAGE_NAMESPACE,
        DEFAULT_STORAGE_USER,
        ENTRY_EDGES,
        MESSAGES,
        sanitizeReturnPath,
        normalizeRequestedReturn,
        returnLabelForPath,
        validateBookId,
        validateNarouId,
        validateFileId,
        selectBookFile,
        edgeForEntry,
        buildReaderEntryUrl,
        buildBibiLaunchUrl,
        bookDownloadUrl,
        bookEditUrl,
        bookFetchPath,
        resolveBookReaderLaunch,
        resolveNarouReaderLaunch,
        narouLoginUrl,
    };
    return Object.freeze(api);
});
