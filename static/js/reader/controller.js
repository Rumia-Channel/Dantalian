// リーダー境界のコントローラー: アダプター登録と読書セッションの管理。
//
// 既定のアダプターは standalone (トップレベル遷移する Bibi) のみ。将来の埋め込み
// アダプターなどは registerAdapter() で外から差し込む。コントローラー本体には
// 「どのモードを知っているか」という知識を持たせず、差し替えで挙動を変える。

import {
    UnsupportedReaderOperationError,
    buildReaderLaunchUrl,
    normalizeLaunchRequest,
} from "./adapter.js";
import { StandaloneBibiAdapter } from "./standalone-adapter.js";

export const DEFAULT_ADAPTER = "standalone";
export const READER_SESSION_STATUSES = Object.freeze(["opening", "open", "navigated", "closed", "error"]);
let sessionCounter = 0;

function nextSessionId() {
    sessionCounter += 1;
    return `reader-${Date.now().toString(36)}-${sessionCounter.toString(36)}`;
}

function checkAdapter(name, adapter) {
    if (typeof name !== "string" || !name.trim()) {
        throw new TypeError("アダプター名が必要です。");
    }
    if (adapter == null || typeof adapter !== "object") {
        throw new TypeError(`アダプター "${name}" はオブジェクトである必要があります。`);
    }
    for (const method of ["open", "close", "getState", "dispose"]) {
        if (typeof adapter[method] !== "function") {
            throw new TypeError(`アダプター "${name}" に ${method}() がありません。`);
        }
    }
    const capabilities = adapter.capabilities;
    if (capabilities == null || typeof capabilities !== "object" || typeof capabilities.mode !== "string") {
        throw new TypeError(`アダプター "${name}" の capabilities.mode が不正です。`);
    }
    return adapter;
}

export class ReaderController {
    constructor(options = {}) {
        this.options = { ...options };
        this.adapters = new Map();
        this.session = null;
        this.activeName = null;
        this.registerAdapter(DEFAULT_ADAPTER, options.adapter ?? new StandaloneBibiAdapter(options));
        this.setActiveAdapter(DEFAULT_ADAPTER);
    }

    registerAdapter(name, adapter) {
        checkAdapter(name, adapter);
        this.adapters.set(name, adapter);
        return this;
    }

    hasAdapter(name) {
        return this.adapters.has(name);
    }

    listAdapters() {
        return [...this.adapters.keys()];
    }

    setActiveAdapter(name) {
        if (!this.adapters.has(name)) {
            throw new RangeError(`未登録のリーダーアダプターです: ${name}`);
        }
        if (this.activeName !== name) {
            this.activeName = name;
            this.session = null;
        }
        return this;
    }

    getActiveAdapter() {
        return this.adapters.get(this.activeName) ?? null;
    }

    getCapabilities() {
        const adapter = this.getActiveAdapter();
        return adapter ? adapter.capabilities : null;
    }

    getSession() {
        return this.session ? { ...this.session.descriptor } : null;
    }

    buildLaunchUrl(request) {
        const normalized = normalizeLaunchRequest(request, this.options.origin);
        return buildReaderLaunchUrl(normalized, {
            origin: this.options.origin,
            launchPath: this.options.launchPath,
        });
    }

    openBook(bookId, opts = {}) {
        return this.open({ ...opts, kind: "book", bookId });
    }

    openNarou(narouId, opts = {}) {
        return this.open({ ...opts, kind: "narou", narouId });
    }

    async open(request) {
        const normalized = normalizeLaunchRequest(request, this.options.origin);
        const adapterName = request && typeof request.adapter === "string" ? request.adapter : this.activeName;
        const adapter = this.adapters.get(adapterName);
        if (!adapter) {
            throw new RangeError(`未登録のリーダーアダプターです: ${adapterName}`);
        }
        const launchUrl = buildReaderLaunchUrl(normalized, {
            origin: this.options.origin,
            launchPath: this.options.launchPath,
        });
        // session.adapter はアダプター本体を保持する。getSession() は公開面だけを返す。
        const session = {
            adapter,
            descriptor: {
                sessionId: nextSessionId(),
                kind: normalized.kind,
                targetId: normalized.kind === "book" ? normalized.bookId : normalized.narouId,
                fileId: normalized.kind === "book" ? normalized.fileId : null,
                returnTo: normalized.returnTo,
                entry: normalized.entry,
                launchUrl,
                adapterMode: adapter.capabilities.mode,
                adapterName,
                openedAt: Date.now(),
                status: "opening",
            },
        };
        this.session = session;
        // open したアダプターを使用中にする (getCapabilities() とセッションを一致させる)。
        this.activeName = adapterName;
        try {
            const result = await adapter.open(normalized);
            // await 中に別の open / close / dispose でセッションが入れ替わった場合は、
            // 古い完了で新しいセッションを上書きしない (Bibi managed-host 仕様 §10)。
            if (this.session !== session) {
                throw new Error("読書の起動が別の操作で置き換えられました。");
            }
            session.descriptor.status = result && typeof result.status === "string" ? result.status : "open";
            return this.getSession();
        } catch (error) {
            if (this.session === session) session.descriptor.status = "error";
            throw error;
        }
    }

    // 閉じる操作の可否はアダプターに委ねる。未対応ならセッションだけ畳み、false を返す。
    async close() {
        if (!this.session) return false;
        const { adapter, descriptor } = this.session;
        try {
            await adapter.close();
        } catch (error) {
            if (error instanceof UnsupportedReaderOperationError) {
                // 読書は遷移先のページで続いており、ここで閉じたと偽らない。
                descriptor.status = "closed";
                descriptor.unsupportedClose = true;
                return false;
            }
            throw error;
        }
        descriptor.status = "closed";
        return true;
    }

    dispose() {
        const session = this.session;
        try {
            // 使用中のセッションのアダプターだけを解放する (登録済みの他アダプターは
            // 呼び出し側が所有しているので触らない)。
            if (session && session.adapter && typeof session.adapter.dispose === "function") {
                session.adapter.dispose();
            }
        } finally {
            this.adapters.clear();
            this.session = null;
            this.activeName = null;
        }
    }
}
