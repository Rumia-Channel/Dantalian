// 再生まわりの診断ログ。メモリ上のリングバッファに構造化エントリを保持するだけで、
// localStorage / IndexedDB などの永続ストレージには書き込まない。
//
//   const diagnostics = new PlaybackDiagnostics();
//   diagnostics.record("play", { trackId: 3, playRequested: true });
//   diagnostics.getEntries();   // 古い順
//   diagnostics.getSummary();   // 件数・イベント別・直近イベント
//   diagnostics.exportJson();   // 同じ内容の JSON 文字列
//   const off = diagnostics.subscribe((entry) => ...); off();
//
// URL や詳細文字列は記録前にサニタイズする。クエリの機密パラメータ、Cookie、
// Authorization ヘッダーは決して記録しない。

const PLAYBACK_DIAGNOSTICS_DEFAULT_CAPACITY = 300;

// 記録してよいクエリパラメータ。これ以外はすべて落とす。
const PLAYBACK_DIAGNOSTICS_SAFE_PARAMS = ["format", "ext"];

// 名前の部分一致で危険とみなすパラメータ (小文字で比較する)。
const PLAYBACK_DIAGNOSTICS_SECRET_PARAM_PARTS = [
    "signature",
    "sig",
    "token",
    "auth",
    "key",
    "cookie",
    "credential",
    "secret",
    "session",
    "password",
    "passwd",
    "bearer",
    "policy",
    "expires",
];

const PLAYBACK_DIAGNOSTICS_CACHED_BLOB = "blob:[cached]";

// 文字列内に埋め込まれた URL のうち、明らかに機密を含むものを除去する。
const PLAYBACK_DIAGNOSTICS_SECRET_PATTERNS = [
    // Authorization / Cookie ヘッダー
    /\b(authorization|proxy-authorization|cookie|set-cookie)\s*[:=]\s*[^\r\n,;]*/gi,
    /\bbearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
    // 機密名のクエリパラメータ (x-amz-* を含む)
    /\b(?:[A-Za-z0-9_-]*(?:signature|sig|token|auth|cookie|credential|secret|key|session|password|passwd)[A-Za-z0-9_-]*|x-amz-[A-Za-z0-9-]+)=[^&\s"'<>]*/gi,
];

function playbackDiagnosticsNow() {
    return typeof Date !== "undefined" && typeof Date.now === "function" ? Date.now() : 0;
}

function playbackDiagnosticsNormalizeCapacity(value, fallback) {
    const number = Math.floor(Number(value));
    return Number.isFinite(number) && number > 0 ? number : fallback;
}

function playbackDiagnosticsIsSecretParam(name) {
    const lower = String(name || "").toLowerCase();
    if (!lower) return true;
    if (lower.startsWith("x-amz-")) return true;
    return PLAYBACK_DIAGNOSTICS_SECRET_PARAM_PARTS.some((part) => lower.includes(part));
}

function playbackDiagnosticsSafeParams(search) {
    const kept = [];
    const query = String(search || "").replace(/^\?/, "");
    if (!query) return kept;
    for (const pair of query.split("&")) {
        if (!pair) continue;
        const separator = pair.indexOf("=");
        const rawName = separator >= 0 ? pair.slice(0, separator) : pair;
        const rawValue = separator >= 0 ? pair.slice(separator + 1) : "";
        let name;
        try {
            name = decodeURIComponent(rawName.replace(/\+/g, " "));
        } catch {
            name = rawName;
        }
        if (!PLAYBACK_DIAGNOSTICS_SAFE_PARAMS.includes(name.toLowerCase())) continue;
        if (playbackDiagnosticsIsSecretParam(name)) continue;
        kept.push(`${encodeURIComponent(name)}=${encodeURIComponent(rawValue)}`);
    }
    return kept;
}

// URL からパス名と許可済みのクエリだけを残す。
function playbackDiagnosticsSanitizeUrl(value, baseUrl) {
    if (value === null || value === undefined) return value;
    const text = String(value);
    if (!text) return text;
    const lower = text.toLowerCase();
    if (lower.startsWith("blob:")) return PLAYBACK_DIAGNOSTICS_CACHED_BLOB;
    if (lower.startsWith("data:")) return "data:[inline]";

    let parsed = null;
    try {
        if (typeof URL === "function") {
            // 相対 URL も解析できるようにダミー基準を使う。
            parsed = new URL(text, baseUrl || "https://diagnostics.invalid/");
        }
    } catch {
        parsed = null;
    }
    if (parsed) {
        const params = playbackDiagnosticsSafeParams(parsed.search);
        const path = parsed.pathname || "/";
        return params.length ? `${path}?${params.join("&")}` : path;
    }

    // URL 解析に失敗した場合は、手作業でパス名だけを取り出す。
    const cut = text.search(/[?#]/);
    const path = cut >= 0 ? text.slice(0, cut) : text;
    const hash = cut >= 0 && text[cut] === "#" ? text.slice(cut) : "";
    const query = cut >= 0 && text[cut] === "?" ? text.slice(cut + 1, hash ? text.indexOf("#") : undefined) : "";
    const params = playbackDiagnosticsSafeParams(query);
    return params.length ? `${path}?${params.join("&")}` : path;
}

function playbackDiagnosticsScrubString(text) {
    if (typeof text !== "string") return text;
    let value = text;
    for (const pattern of PLAYBACK_DIAGNOSTICS_SECRET_PATTERNS) {
        value = value.replace(pattern, "[redacted]");
    }
    // 残ったクエリ (安全なパラメータは保持) をパス名基準で整理する。
    value = value.replace(PLAYBACK_DIAGNOSTICS_EMBEDDED_URL, playbackDiagnosticsRewriteEmbeddedUrl);
    return value;
}

function playbackDiagnosticsSanitizeDetail(detail, depth = 0) {
    if (detail === null || detail === undefined) return detail;
    const type = typeof detail;
    if (type === "string") {
        return playbackDiagnosticsScrubString(detail);
    }
    if (type === "number") return Number.isFinite(detail) ? detail : null;
    if (type === "boolean") return detail;
    if (type === "bigint") return String(detail);
    if (type === "function" || type === "symbol") return undefined;
    if (typeof detail === "object") {
        if (depth >= 3) return "[truncated]";
        if (Array.isArray(detail)) {
            return detail
                .slice(0, 50)
                .map((item) => playbackDiagnosticsSanitizeDetail(item, depth + 1))
                .filter((item) => item !== undefined);
        }
        if (typeof detail.message === "string" && (detail.name || detail.stack)) {
            // Error はメッセージだけを残し、スタックは記録しない (パス等を漏らさない)。
            return { name: String(detail.name || "Error"), message: playbackDiagnosticsScrubString(detail.message) };
        }
        const result = {};
        let count = 0;
        for (const key of Object.keys(detail)) {
            if (count >= 40) break;
            if (playbackDiagnosticsIsSecretParam(key)) continue;
            const value = detail[key];
            if (typeof value === "function" || typeof value === "symbol") continue;
            const sanitized = playbackDiagnosticsSanitizeDetail(value, depth + 1);
            if (sanitized === undefined) continue;
            result[key] = sanitized;
            count += 1;
        }
        return result;
    }
    return null;
}

function playbackDiagnosticsCopy(value) {
    if (value === null || value === undefined || typeof value !== "object") return value;
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return String(value);
    }
}

// 任意の詳細値 (Error など) を安全な文字列にする。report コールバックとしても使える。
function playbackDiagnosticsFormatError(error) {
    if (error === null || error === undefined) return "";
    if (typeof error === "string") return playbackDiagnosticsScrubString(error);
    if (typeof error === "object" && typeof error.message === "string") {
        return playbackDiagnosticsScrubString(error.message);
    }
    return playbackDiagnosticsScrubString(String(error));
}

function playbackDiagnosticsReadEnvironment(env) {
    const source = env && typeof env === "object" ? env : {};
    const doc = source.document || null;
    // audioContext / audioContextState のどちらでも指定できる。
    const context = source.audioContext || null;
    const contextState = typeof source.audioContextState === "string"
        ? source.audioContextState
        : context && typeof context.state === "string" ? context.state : null;
    return {
        visibilityState: typeof source.visibilityState === "string"
            ? source.visibilityState
            : doc && typeof doc.visibilityState === "string" ? doc.visibilityState : null,
        audioContextState: contextState,
        readyState: Number.isFinite(Number(source.readyState)) ? Number(source.readyState) : null,
        networkState: Number.isFinite(Number(source.networkState)) ? Number(source.networkState) : null,
        outputMode: typeof source.outputMode === "string" ? source.outputMode : null,
    };
}

// 文字列内の URL (クエリ付きの絶対 / 相対 URL) をパス名 + 安全なパラメータへ置き換える。
const PLAYBACK_DIAGNOSTICS_EMBEDDED_URL = /((?:[a-z][a-z0-9+.-]*:)?\/\/[^\s"'<>?#]*|\/(?!\/)[^\s"'<>?#]*)\?[^\s"'<>#]*/gi;

function playbackDiagnosticsRewriteEmbeddedUrl(match, prefix) {
    return playbackDiagnosticsSanitizeUrl(match);
}

class PlaybackDiagnostics {
    constructor(options = {}) {
        const settings = options && typeof options === "object" ? options : {};
        this.capacity = playbackDiagnosticsNormalizeCapacity(
            settings.capacity,
            PLAYBACK_DIAGNOSTICS_DEFAULT_CAPACITY,
        );
        this._entries = [];
        this._seq = 0;
        this._subscribers = new Set();
        this._now = typeof settings.now === "function" ? settings.now : null;
        // 状態フィールドの自動補完元。呼び出し側が明示した値が常に優先される。
        this._environment = settings.environment && typeof settings.environment === "object"
            ? settings.environment
            : null;
    }

    // 状態の取得元 (document / audioContext / readyState など) を差し替える。
    setEnvironment(environment) {
        this._environment = environment && typeof environment === "object" ? environment : null;
        return this;
    }

    timestamp() {
        const value = this._now ? this._now() : playbackDiagnosticsNow();
        const number = Number(value);
        return Number.isFinite(number) ? number : playbackDiagnosticsNow();
    }

    record(event, fields = {}) {
        const extra = fields && typeof fields === "object" ? fields : {};
        const snapshot = playbackDiagnosticsReadEnvironment(this._environment);
        const detail = extra.detail === undefined
            ? undefined
            : playbackDiagnosticsSanitizeDetail(extra.detail);

        this._seq += 1;
        const entry = {
            seq: this._seq,
            ts: this.timestamp(),
            event: String(event || "").slice(0, 120),
            trackId: extra.trackId === undefined || extra.trackId === null ? null : extra.trackId,
            queueIndex: Number.isFinite(Number(extra.queueIndex)) && extra.queueIndex !== null
                ? Number(extra.queueIndex)
                : null,
            state: typeof extra.state === "string" ? extra.state : null,
            playRequested: typeof extra.playRequested === "boolean" ? extra.playRequested : null,
            visibilityState: extra.visibilityState !== undefined && typeof extra.visibilityState === "string"
                ? extra.visibilityState
                : snapshot.visibilityState,
            readyState: Number.isFinite(Number(extra.readyState)) && extra.readyState !== null
                ? Number(extra.readyState)
                : snapshot.readyState,
            networkState: Number.isFinite(Number(extra.networkState)) && extra.networkState !== null
                ? Number(extra.networkState)
                : snapshot.networkState,
            audioContextState: extra.audioContextState !== undefined && typeof extra.audioContextState === "string"
                ? extra.audioContextState
                : snapshot.audioContextState,
            outputMode: extra.outputMode !== undefined && typeof extra.outputMode === "string"
                ? extra.outputMode
                : snapshot.outputMode,
            detail: detail === undefined ? null : detail,
        };
        // URL 値が文字列フィールドに入ってきても安全な形に正規化する。
        if (entry.detail && typeof entry.detail === "object" && typeof entry.detail.url === "string") {
            entry.detail.url = playbackDiagnosticsSanitizeUrl(entry.detail.url);
        }

        this._entries.push(entry);
        const overflow = this._entries.length - this.capacity;
        if (overflow > 0) this._entries.splice(0, overflow);

        this._notify(entry);
        return playbackDiagnosticsCopy(entry);
    }

    // URL を記録する専用ヘルパー。detail.url はサニタイズ済みの値になる。
    recordUrl(event, url, fields = {}) {
        const extra = fields && typeof fields === "object" ? fields : {};
        const detail = { url: playbackDiagnosticsSanitizeUrl(url) };
        if (extra.detail && typeof extra.detail === "object") {
            Object.assign(detail, playbackDiagnosticsSanitizeDetail(extra.detail));
        }
        return this.record(event, { ...extra, detail });
    }

    getEntries() {
        return this._entries.map((entry) => playbackDiagnosticsCopy(entry));
    }

    size() {
        return this._entries.length;
    }

    getSummary() {
        const counts = {};
        for (const entry of this._entries) {
            const key = entry.event || "(empty)";
            counts[key] = (counts[key] || 0) + 1;
        }
        const last = this._entries.length ? this._entries[this._entries.length - 1] : null;
        return {
            capacity: this.capacity,
            count: this._entries.length,
            dropped: Math.max(0, this._seq - this._entries.length),
            firstSeq: this._entries.length ? this._entries[0].seq : null,
            lastSeq: last ? last.seq : null,
            firstTs: this._entries.length ? this._entries[0].ts : null,
            lastTs: last ? last.ts : null,
            events: counts,
            lastEvent: last ? last.event : null,
            lastEntry: last ? playbackDiagnosticsCopy(last) : null,
        };
    }

    exportJson() {
        return JSON.stringify({
            generatedAt: this.timestamp(),
            ...this.getSummary(),
            entries: this.getEntries(),
        }, null, 2);
    }

    clear() {
        this._entries = [];
    }

    subscribe(fn) {
        if (typeof fn !== "function") return () => {};
        const subscriber = fn;
        this._subscribers.add(subscriber);
        let active = true;
        return () => {
            if (!active) return;
            active = false;
            this._subscribers.delete(subscriber);
        };
    }

    _notify(entry) {
        if (!this._subscribers.size) return;
        for (const subscriber of [...this._subscribers]) {
            try {
                subscriber(playbackDiagnosticsCopy(entry));
            } catch {
                // 購読者の失敗でログ記録や再生を止めない。
            }
        }
    }
}

// 定数は他のモジュールから参照できるように公開する。
const playbackDiagnosticsSanitizeDetailValue = playbackDiagnosticsSanitizeDetail;

(function exposePlaybackDiagnostics(root) {
    if (!root || (typeof root !== "object" && typeof root !== "function")) return;
    root.PlaybackDiagnostics = PlaybackDiagnostics;
    root.playbackDiagnosticsSanitizeUrl = playbackDiagnosticsSanitizeUrl;
    root.playbackDiagnosticsSanitizeDetail = playbackDiagnosticsSanitizeDetailValue;
    root.playbackDiagnosticsFormatError = playbackDiagnosticsFormatError;
    root.PLAYBACK_DIAGNOSTICS_DEFAULT_CAPACITY = PLAYBACK_DIAGNOSTICS_DEFAULT_CAPACITY;
})(
    typeof globalThis !== "undefined" ? globalThis : (typeof self !== "undefined" ? self : this),
);

if (typeof module !== "undefined" && module && module.exports) {
    module.exports = {
        PlaybackDiagnostics,
        playbackDiagnosticsSanitizeUrl,
        playbackDiagnosticsSanitizeDetail: playbackDiagnosticsSanitizeDetailValue,
        playbackDiagnosticsFormatError,
        PLAYBACK_DIAGNOSTICS_DEFAULT_CAPACITY,
    };
}
