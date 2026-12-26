// Managed Embedded Bibi リーダー: 同一 Origin の SPA 内 iframe として Bibi を起動し、
// ホストの document・AudioRuntime・再生キューを破棄しないアダプター。
//
// プロトコル (hello/init/ready・セッション固定・メッセージ形状の検証・8 秒の受理
// 期限) は Bibi 配布物のホストクライアント (/vendor/bibi/and/managed-host.mjs) が
// 担う。ここでは iframe のライフサイクルと、書籍解決 (resolveBook)・シリーズ間
// ナビゲーション受入 (acceptNavigation) のホスト側接続だけを扱う。
//
// クライアントの実 API (Bibi 2.4.0):
//   new ManagedBibiHost(frameElement, { navigationPaths, onNavigate })
//   await host.open(url, { bookKey, contentHash })  // operable になると解決
//   host.prepareClose() / host.getState() / host.getPosition() / host.restorePosition(p)
//   host.dispose()                                 // frame 要素の除去はホスト側の責務
// open() は 1 クライアント 1 回だけ (再利用は READER_DISPOSED で拒否される)。

import { ReaderAdapter, normalizeLaunchRequest } from "./adapter.js";

const CLIENT_MODULE_PATH = "/vendor/bibi/and/managed-host.mjs";

// シリーズ間ナビゲーションを許可するアプリ内パス。クライアントは destination と
// returnTo の pathname がこの一覧に含まれることを検証する (managed-host 仕様 §7)。
// scripts/bibi/dantalian.js の use-host-navigation-paths と一致させること。
export const MANAGED_NAVIGATION_PATHS = Object.freeze(["/", "/books/", "/edit/", "/authors/", "/reader/"]);

const MANAGED_CAPABILITIES = Object.freeze({
    mode: "managed-embedded",
    embedded: true,
    preservesAudio: true,
    canClose: true,
    canGetPosition: true,
    canRestorePosition: true,
});

// prepareClose の応答を待つ上限。超えたら最終位置を諦めて畳む
// (位置は iframe 内の Automark が継続保存しているため、数秒分のズレに留まる)。
const PREPARE_CLOSE_DEADLINE_MS = 1800;

function disposedError() {
    return Object.assign(new Error("この読書セッションはすでに閉じられています。"), { code: "READER_DISPOSED" });
}

function readerErrorFromState(client) {
    if (!client || typeof client.getState !== "function") return null;
    let state = null;
    try { state = client.getState(); } catch { return null; }
    const detail = state && state.status === "error" ? state.error : null;
    if (!detail || typeof detail !== "object") return null;
    const code = typeof detail.code === "string" && detail.code.trim() ? detail.code.trim() : null;
    const message = typeof detail.message === "string" && detail.message.trim() ? detail.message.trim() : null;
    if (!code && !message) return null;
    return { code, message };
}

function enrichOpenError(error, client) {
    const detail = readerErrorFromState(client);
    if (!detail) return error;
    const target = error && typeof error === "object" ? error : new Error(String(error || ""));
    try {
        target.readerError = detail;
        if (!target.code && detail.code) target.code = detail.code;
        const current = typeof target.message === "string" ? target.message.trim() : "";
        const generic = !current
            || /^The book could not be (?:opened|loaded)\.?$/i.test(current)
            || current === detail.message
            || current === detail.code;
        const reason = detail.message || detail.code;
        if (reason) {
            target.message = generic ? reason : `${current} (${reason})`;
        }
    } catch {}
    return target;
}

// 配布物のクライアントを遅延 import する。バージョンクエリは App Shell と同じ
// 世代を指す (?v= は Service Worker の Bibi 資産キャッシュで無視されるが、
// デプロイ間でモジュール URL を分けて古い世代の混在を防ぐ)。
async function importHostClient() {
    const version = typeof window !== "undefined" && window.DANTALIAN_ASSET_CACHE_KEY
        ? String(window.DANTALIAN_ASSET_CACHE_KEY)
        : "";
    const url = version ? `${CLIENT_MODULE_PATH}?v=${version}` : CLIENT_MODULE_PATH;
    return import(/* webpackIgnore: true */ url);
}

export class ManagedEmbeddedBibiAdapter extends ReaderAdapter {
    // options:
    //   mount:            iframe をぶら下げるコンテナ要素 (必須)
    //   resolveBook:      async (normalizedRequest) => { url, identity: { bookKey, contentHash }, openTimeoutMs? }
    //                     Bibi 配布ページの起動 URL と、照合に使う書籍の同一性を返す。
    //                     openTimeoutMs はブラウザ EPUB 変換など起動に時間がかかる
    //                     書籍だけで、ホストが操作可能になるまで待つ上限を延ばす。
    //   acceptNavigation: async (message, transaction) => boolean
    //                     シリーズ間移動のホスト検証。受理したときだけ true
    //   importClient:     テスト差し替え用。省略時は配布物を動的 import する
    constructor(options = {}) {
        super(options);
        if (!options.mount || typeof options.mount !== "object") {
            throw new TypeError("Managed Embedded リーダーのマウント先要素がありません。");
        }
        if (typeof options.resolveBook !== "function") {
            throw new TypeError("Managed Embedded リーダーの書籍解決関数がありません。");
        }
        this.mount = options.mount;
        this.resolveBook = options.resolveBook;
        this.acceptNavigation = typeof options.acceptNavigation === "function" ? options.acceptNavigation : null;
        this.importClient = typeof options.importClient === "function" ? options.importClient : importHostClient;
        this.closeDeadlineMs = Number.isFinite(options.closeDeadlineMs) ? options.closeDeadlineMs : PREPARE_CLOSE_DEADLINE_MS;
        this.client = null;
        this.frame = null;
        this.status = "idle";
        this.launchUrl = null;
        this.request = null;
        this.generation = 0;
    }

    get capabilities() {
        return MANAGED_CAPABILITIES;
    }

    async open(request) {
        if (this.client || this.frame) throw disposedError();
        const generation = ++this.generation;
        const normalized = normalizeLaunchRequest(request, this.options.origin);
        this.status = "resolving";
        this.request = normalized;

        // 起動 URL と照合用の同一性はホスト側で解決する。bookKey / contentHash は
        // hello/init 時点で必要 (Bibi 自身はクエリから読まず、API での後送りもない)。
        const resolved = await this.resolveBook(normalized);
        if (generation !== this.generation) throw disposedError();
        if (!resolved || typeof resolved.url !== "string"
            || !resolved.identity || typeof resolved.identity.bookKey !== "string" || !resolved.identity.bookKey
            || typeof resolved.identity.contentHash !== "string" || !resolved.identity.contentHash) {
            throw new Error("書籍の起動情報を解決できませんでした。");
        }
        this.launchUrl = resolved.url;

        const { ManagedBibiHost } = await this.importClient();
        if (generation !== this.generation) throw disposedError();
        if (typeof ManagedBibiHost !== "function") {
            throw new Error("Managed Embedded のホストクライアントを読み込めませんでした。");
        }

        const frame = this.mount.ownerDocument.createElement("iframe");
        frame.className = "reader-embed-frame";
        frame.setAttribute("title", "読書");
        const hostOptions = {
            navigationPaths: [...MANAGED_NAVIGATION_PATHS],
            onNavigate: this.acceptNavigation
                ? (message, transaction) => this.acceptNavigation(message, transaction)
                : undefined,
        };
        if (Number.isFinite(resolved.openTimeoutMs) && resolved.openTimeoutMs > 0) {
            hostOptions.openTimeout = resolved.openTimeoutMs;
        }
        const client = new ManagedBibiHost(frame, hostOptions);
        this.frame = frame;
        this.client = client;
        this.mount.appendChild(frame);
        this.status = "opening";

        try {
            await client.open(resolved.url, {
                bookKey: resolved.identity.bookKey,
                contentHash: resolved.identity.contentHash,
            });
        } catch (error) {
            const detailedError = enrichOpenError(error, client);
            if (generation === this.generation) {
                this.status = "error";
                this.dropClient();
            }
            throw detailedError;
        }
        if (generation !== this.generation) throw disposedError();
        this.status = "open";
        return this.getState();
    }

    dropClient() {
        const client = this.client;
        const frame = this.frame;
        this.client = null;
        this.frame = null;
        if (client) {
            try { client.dispose(); } catch {}
        }
        if (frame) frame.remove();
    }

    getState() {
        const clientState = this.client && typeof this.client.getState === "function"
            ? this.client.getState()
            : null;
        return Object.freeze({
            mode: "managed-embedded",
            status: this.status,
            launchUrl: this.launchUrl,
            request: this.request,
            reader: clientState,
            capabilities: this.capabilities,
        });
    }

    // 位置は prepareClose で保存を促してから畳む。iframe は ManagedEmbedded の
    // 仕様上「閉じるたびに破棄して作り直す」(セッション再利用は不正) ので、
    // close 後のクライアントは必ず dispose する。
    async close() {
        const client = this.client;
        if (!client) return false;
        this.status = "closing";
        if (typeof client.prepareClose === "function") {
            let timer = null;
            try {
                await Promise.race([
                    client.prepareClose(),
                    new Promise((resolve) => {
                        // Do not unref: this timer is awaited as the deadline for
                        // prepareClose. An unref'd timer lets the Node.js event
                        // loop drain while the close() promise is still pending,
                        // which cancels the test (and any waiting caller) before
                        // the deadline can resolve.
                        timer = setTimeout(resolve, this.closeDeadlineMs);
                    }),
                ]);
            } catch {
                // 保存の催促に失敗しても畳むこと自体は止めない。
            } finally {
                clearTimeout(timer);
            }
        }
        this.dropClient();
        this.status = "closed";
        return true;
    }

    getPosition() {
        if (!this.client || typeof this.client.getPosition !== "function") {
            return Promise.reject(disposedError());
        }
        return this.client.getPosition();
    }

    restorePosition(position) {
        if (!this.client || typeof this.client.restorePosition !== "function") {
            return Promise.reject(disposedError());
        }
        return this.client.restorePosition(position);
    }

    // dispose は遷移 (router) から同期的に呼ばれる。iframe は即座に除去する
    // (残している間も iframe 内の読書が続くと音声・メモリの両方で重い)。
    // prepareClose は await しない: Automark が継続保存しているため、
    // 失っても数秒分の位置ズレに留まる (managed-host 仕様 §10)。
    dispose() {
        this.generation += 1;
        this.dropClient();
        this.status = "disposed";
        super.dispose();
    }
}
