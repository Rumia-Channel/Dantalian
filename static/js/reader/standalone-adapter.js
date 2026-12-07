// スタンドアロン Bibi リーダー: トップレベル遷移で /reader/ を開くだけのアダプター。
//
// Bibi は iframe に埋め込まず、`/reader/` ランチャーが `/vendor/bibi/dantalian.html`
// へトップレベル遷移する既存フローをそのまま使う。そのため遷移後の画面はこの
// JS コンテキストに存在せず、閉じる・位置取得・位置復元は本質的に不可能である。
// ここでは「できません」を黙って成功として返さず、UnsupportedReaderOperationError で
// 明示的に失敗させる。

import {
    ReaderAdapter,
    UnsupportedReaderOperationError,
    buildReaderLaunchUrl,
    normalizeLaunchRequest,
} from "./adapter.js";

const STANDALONE_CAPABILITIES = Object.freeze({
    mode: "standalone",
    embedded: false,
    preservesAudio: false,
    canClose: false,
    canGetPosition: false,
    canRestorePosition: false,
});

function defaultNavigate(url) {
    const assign = globalThis.location && globalThis.location.assign;
    if (typeof assign !== "function") {
        throw new Error("ページ遷移を実行できません。");
    }
    return assign.call(globalThis.location, url);
}

function unsupported(operation) {
    return new UnsupportedReaderOperationError(operation, "standalone");
}

export class StandaloneBibiAdapter extends ReaderAdapter {
    constructor(options = {}) {
        super(options);
        this.navigate = options.navigate ?? defaultNavigate;
        this.status = "idle";
        this.launchUrl = null;
        this.request = null;
    }

    get capabilities() {
        return STANDALONE_CAPABILITIES;
    }

    // request: { bookId, fileId?, narouId?, entry?, returnTo? }
    async open(request) {
        const normalized = normalizeLaunchRequest(request, this.options.origin);
        const launchUrl = buildReaderLaunchUrl(normalized, {
            origin: this.options.origin,
            launchPath: this.options.launchPath,
        });
        this.status = "launching";
        this.launchUrl = launchUrl;
        this.request = normalized;
        // navigate の引数は検証済みの相対 URL。呼び出し側 (window.location.assign) が
        // 例外を投げた場合は状態を戻してそのまま伝播させる。
        try {
            const result = this.navigate(launchUrl);
            if (result && typeof result.then === "function") await result;
        } catch (error) {
            this.status = "error";
            throw error;
        }
        this.status = "navigated";
        return this.getState();
    }

    getState() {
        return Object.freeze({
            mode: "standalone",
            status: this.status,
            launchUrl: this.launchUrl,
            request: this.request,
            capabilities: this.capabilities,
        });
    }

    async close() {
        throw unsupported("close");
    }

    getPosition() {
        throw unsupported("getPosition");
    }

    restorePosition() {
        throw unsupported("restorePosition");
    }

    dispose() {
        this.status = "disposed";
        this.launchUrl = null;
        this.request = null;
        super.dispose();
    }
}
