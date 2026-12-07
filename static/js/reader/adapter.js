// リーダー境界: 共通の起動パラメータ検証・URL 構築と ReaderAdapter 基底クラス。
//
// Bibi (static/vendor/bibi/*) には一切触れない。ここは「Dantalian がリーダーを
// どう起動するか」だけを知る層で、Bibi の内部 API は使わない。
//
// 起動 URL は既存の導線と完全に同じ形を保つ:
//   /reader/?book=<id>[&file=<file_id>][&entry=start|end][&from=<return path>]
//   /reader/?narou=<id>[&entry=start|end][&from=<return path>]
// `from` は ReaderLaunch.sanitizeReturnPath と同じ規則で検証する
// (src/application/reader_navigation.rs の safe_return_path と同等)。

export const READER_LAUNCH_PATH = "/reader/";
export const READER_BIBI_PATH = "/vendor/bibi/dantalian.html";
export const DEFAULT_RETURN_PATH = "/books/";
export const RETURN_PATHS = Object.freeze(["/", "/books/", "/edit/"]);
export const ENTRY_POINTS = Object.freeze(["start", "end"]);
export const BOOK_ID_PATTERN = /^[1-9]\d*$/;
export const NAROU_ID_PATTERN = /^(0|[1-9]\d*)$/;
// 制御文字 (C0 / DEL) とバックスラッシュ。パス区切りとして解釈され得るものは拒否する。
const UNSAFE_RETURN_PATTERN = /[\\\u0000-\u001f\u007f]/;

export class UnsupportedReaderOperationError extends Error {
    constructor(operation, mode = null) {
        const where = mode ? `（${mode} アダプター）` : "";
        super(`リーダーの操作 "${operation}" はこのアダプター${where}ではサポートされていません。`);
        this.name = "UnsupportedReaderOperationError";
        this.code = "READER_OPERATION_UNSUPPORTED";
        this.operation = operation;
        this.mode = mode;
    }
}

function hostOrigin(location = globalThis.location) {
    if (location && typeof location.origin === "string" && location.origin && location.origin !== "null") {
        return location.origin;
    }
    return "http://localhost";
}

function hasUnsafeChars(value) {
    return UNSAFE_RETURN_PATTERN.test(value);
}

function pathOf(value) {
    return value.split(/[?#]/, 1)[0];
}

// 戻り先パスの検証。許可された同一 Origin のパスだけを通し、それ以外は /books/ にする。
// 有効な値は送信したい表現のまま返す (クエリとハッシュを保持し、再エンコードしない)。
export function sanitizeReturnPath(value, origin = hostOrigin()) {
    if (value == null) return DEFAULT_RETURN_PATH;
    if (typeof value !== "string" || hasUnsafeChars(value)) return DEFAULT_RETURN_PATH;
    const path = pathOf(value);
    if (!RETURN_PATHS.includes(path)) return DEFAULT_RETURN_PATH;
    let url;
    try {
        url = new URL(value, origin);
    } catch {
        return DEFAULT_RETURN_PATH;
    }
    if (url.origin !== origin) return DEFAULT_RETURN_PATH;
    return value;
}

export function isSafeReturnPath(value, origin = hostOrigin()) {
    return typeof value === "string" && sanitizeReturnPath(value, origin) === value;
}

export function normalizeEntry(entry) {
    return ENTRY_POINTS.includes(entry) ? entry : null;
}

function invalid(message) {
    const error = new Error(message);
    error.code = "INVALID_READER_REQUEST";
    return error;
}

// リーダー起動要求を正規化する。不正な値は黙って捨てず INVALID_READER_REQUEST で拒否する。
export function normalizeLaunchRequest(request, origin = hostOrigin()) {
    if (request == null || typeof request !== "object" || Array.isArray(request)) {
        throw invalid("読書の起動要求が正しくありません。");
    }
    const kind = request.kind ?? (request.bookId != null ? "book" : request.narouId != null ? "narou" : null);
    if (kind == null || typeof kind !== "string" || !kind.trim()) {
        throw invalid("本または小説の指定がありません。");
    }
    const entry = normalizeEntry(request.entry);
    const returnTo = sanitizeReturnPath(request.returnTo, origin);
    if (kind === "book") {
        const bookId = request.bookId == null ? "" : String(request.bookId);
        if (!BOOK_ID_PATTERN.test(bookId)) throw invalid("読書する本が指定されていません。");
        const fileId = request.fileId == null ? null : String(request.fileId);
        if (fileId !== null && !BOOK_ID_PATTERN.test(fileId)) throw invalid("ファイル指定が正しくありません。");
        return Object.freeze({ kind, bookId, fileId, entry, returnTo });
    }
    if (kind === "narou") {
        const narouId = request.narouId == null ? "" : String(request.narouId);
        if (!NAROU_ID_PATTERN.test(narouId)) throw invalid("小説 ID が正しくありません。");
        return Object.freeze({ kind, narouId, entry, returnTo });
    }
    throw invalid("この読書形式には対応していません。");
}

// /reader/?... を組み立てる。空のクエリ要素は載せない。
export function buildReaderLaunchUrl(request, options = {}) {
    const origin = options.origin ?? hostOrigin();
    const launchPath = options.launchPath ?? READER_LAUNCH_PATH;
    const normalized = normalizeLaunchRequest(request, origin);
    const parameters = new URLSearchParams();
    if (normalized.kind === "book") {
        parameters.set("book", normalized.bookId);
        if (normalized.fileId != null) parameters.set("file", normalized.fileId);
    } else {
        parameters.set("narou", normalized.narouId);
    }
    if (normalized.entry) parameters.set("entry", normalized.entry);
    parameters.set("from", normalized.returnTo);
    const url = new URL(launchPath, origin);
    url.search = parameters.toString();
    url.hash = "";
    return url.pathname + url.search + url.hash;
}

// Bibi ページ (/vendor/bibi/dantalian.html) のクエリ。ランチャー (static/js/reader.js)
// と同じ形の URLSearchParams を返す。Bibi 自体は変更していない。
export function buildBibiParameters(fields) {
    return new URLSearchParams({
        book: fields.book,
        "book-key": fields.bookKey,
        "content-hash": fields.contentHash,
        "storage-namespace": fields.storageNamespace,
        "storage-user": fields.storageUser ?? "local",
        "host-return-to": fields.returnTo,
        ...(fields.edge ? { edge: fields.edge } : {}),
    });
}

export function edgeForEntry(entry) {
    const normalized = normalizeEntry(entry);
    if (normalized === "start") return "head";
    if (normalized === "end") return "foot";
    return null;
}

// アダプター基底。未対応の操作は暗黙に成功させず UnsupportedReaderOperationError で失敗する。
export class ReaderAdapter {
    constructor(options = {}) {
        this.options = { ...options };
    }

    get capabilities() {
        return Object.freeze({
            mode: "abstract",
            embedded: false,
            preservesAudio: false,
            canClose: false,
            canGetPosition: false,
            canRestorePosition: false,
        });
    }

    // open は実装クラスでのみ有効。基底をそのまま使うことはない。
    async open() {
        throw new UnsupportedReaderOperationError("open", this.capabilities.mode);
    }

    async close() {
        throw new UnsupportedReaderOperationError("close", this.capabilities.mode);
    }

    getState() {
        return Object.freeze({ status: "closed", capabilities: this.capabilities });
    }

    getPosition() {
        throw new UnsupportedReaderOperationError("getPosition", this.capabilities.mode);
    }

    restorePosition() {
        throw new UnsupportedReaderOperationError("restorePosition", this.capabilities.mode);
    }

    // 実装ごとの解放処理。基底では何も保持しない。
    dispose() {
        this.disposed = true;
    }
}
