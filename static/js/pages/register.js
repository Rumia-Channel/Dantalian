// 登録画面 (`/register/`)。
// 6 つの登録タブ（ISBN / ISDN / CD / オーディオブック / DLsite / 手動）を SPA ライフサイクルで管理し、
// 未保存入力の離脱確認と Blob URL / リスナーのクリーンアップを行う。

import { RouteScope } from "../core/lifecycle.js";
import { loadStyles, loadClassicScript } from "../core/assets.js";

function renderRegisterTemplate(root) {
    root.innerHTML = `
        <div class="register-tabs" role="tablist" aria-label="登録方法">
            <button type="button" class="register-tab active" id="isbn-tab" role="tab" aria-selected="true" aria-controls="isbn-panel" data-tab="isbn">ISBN</button>
            <button type="button" class="register-tab" id="isdn-tab" role="tab" aria-selected="false" aria-controls="isdn-panel" data-tab="isdn">ISDN</button>
            <button type="button" class="register-tab" id="cd-tab" role="tab" aria-selected="false" aria-controls="cd-panel" data-tab="cd">CD</button>
            <button type="button" class="register-tab" id="audiobook-tab" role="tab" aria-selected="false" aria-controls="audiobook-panel" data-tab="audiobook">オーディオブック</button>
            <button type="button" class="register-tab" id="dlsite-tab" role="tab" aria-selected="false" aria-controls="dlsite-panel" data-tab="dlsite">DLsite</button>
            <button type="button" class="register-tab" id="manual-tab" role="tab" aria-selected="false" aria-controls="manual-panel" data-tab="manual">手動</button>
        </div>

        <section class="register" id="isbn-panel" role="tabpanel" aria-labelledby="isbn-tab">
            <h2>ISBNで登録</h2>
            <form id="register-form">
                <input type="text" id="isbn-input" aria-label="ISBN" placeholder="ISBN (10桁または13桁)" pattern="[0-9\\-]+" required>
                <button type="submit" id="register-btn" class="btn btn-primary">登録</button>
            </form>
            <p id="register-status"></p>

            <div class="register-bulk-toggle">
                <button type="button" class="btn btn-ghost btn-sm" id="bulk-toggle-btn">一括登録を開く</button>
            </div>

            <section class="register-bulk-section" id="bulk-section" hidden>
                <p class="bulk-hint">バーコードリーダーでISBNを読み取ると自動的にキューに追加されます。</p>
                <form id="bulk-form" class="bulk-form">
                    <input type="text" id="bulk-isbn-input" aria-label="一括登録するISBN" placeholder="ISBNを読み取る..." autocomplete="off">
                    <button type="button" id="bulk-clear-btn" class="btn btn-ghost btn-xs">クリア</button>
                </form>
                <div class="bulk-controls">
                    <button type="button" id="bulk-start-btn" class="btn btn-primary btn-sm" disabled>開始</button>
                    <button type="button" id="bulk-stop-btn" class="btn btn-ghost btn-sm" hidden>停止</button>
                    <span class="bulk-progress" id="bulk-progress"></span>
                </div>
                <ul class="bulk-queue" id="bulk-queue"></ul>
                <div class="bulk-empty" id="bulk-empty">キューは空です</div>
            </section>
        </section>

        <section class="register" id="isdn-panel" role="tabpanel" aria-labelledby="isdn-tab" hidden>
            <h2>ISDNで登録</h2>
            <form id="isdn-form">
                <input type="text" id="isdn-input" aria-label="ISDN" placeholder="ISDN (13桁)" pattern="[0-9\\-]+" required>
                <button type="submit" id="isdn-btn" class="btn btn-primary">登録</button>
            </form>
            <p id="isdn-status"></p>

            <div class="register-bulk-toggle">
                <button type="button" class="btn btn-ghost btn-sm" id="isdn-bulk-toggle-btn">一括登録を開く</button>
            </div>

            <section class="register-bulk-section" id="isdn-bulk-section" hidden>
                <p class="bulk-hint">バーコードリーダーでISDNを読み取ると自動的にキューに追加されます。</p>
                <form id="isdn-bulk-form" class="bulk-form">
                    <input type="text" id="isdn-bulk-input" aria-label="一括登録するISDN" placeholder="ISDNを読み取る..." autocomplete="off">
                    <button type="button" id="isdn-bulk-clear-btn" class="btn btn-ghost btn-xs">クリア</button>
                </form>
                <div class="bulk-controls">
                    <button type="button" id="isdn-bulk-start-btn" class="btn btn-primary btn-sm" disabled>開始</button>
                    <button type="button" id="isdn-bulk-stop-btn" class="btn btn-ghost btn-sm" hidden>停止</button>
                    <span class="bulk-progress" id="isdn-bulk-progress"></span>
                </div>
                <ul class="bulk-queue" id="isdn-bulk-queue"></ul>
                <div class="bulk-empty" id="isdn-bulk-empty">キューは空です</div>
            </section>
        </section>

        <section class="register" id="dlsite-panel" role="tabpanel" aria-labelledby="dlsite-tab" hidden>
            <h2>DLsite IDで登録</h2>
            <form id="dlsite-form">
                <select id="dlsite-media-type" aria-label="DLsite の登録種別" required>
                    <option value="">種別を選択</option>
                    <option value="book">書籍</option>
                    <option value="cd">CD</option>
                    <option value="audiobook">オーディオブック・ASMR</option>
                </select>
                <input type="text" id="dlsite-input" aria-label="DLsite ID または作品URL" placeholder="RJ01676238 などの作品ID / DLsite作品URL" required>
                <button type="submit" id="dlsite-btn" class="btn btn-primary" disabled>登録</button>
            </form>
            <p id="dlsite-status" role="status" aria-live="polite"></p>
        </section>

        <section class="register" id="manual-panel" role="tabpanel" aria-labelledby="manual-tab" hidden>
            <h2>手動で登録</h2>
            <div id="manual-form-container"></div>
        </section>

        <section class="register" id="cd-panel" role="tabpanel" aria-labelledby="cd-tab" hidden>
            <h2>CD (JANで登録)</h2>
            <form id="cd-form">
                <input type="text" id="cd-input" aria-label="JANコード" placeholder="JANコード (13桁)" pattern="[0-9\\-]+" required>
                <div class="register-parent-row">
                    <label for="cd-parent-book-id">親書籍ID (付属CDの場合):</label>
                    <input type="number" id="cd-parent-book-id" placeholder="書籍ID" min="1" step="1">
                </div>
                <button type="submit" id="cd-btn" class="btn btn-primary">登録</button>
            </form>
            <p id="cd-status"></p>

            <div class="register-bulk-toggle">
                <button type="button" class="btn btn-ghost btn-sm" id="cd-bulk-toggle-btn">一括登録を開く</button>
            </div>

            <section class="register-bulk-section" id="cd-bulk-section" hidden>
                <p class="bulk-hint">バーコードリーダーでJANを読み取ると自動的にキューに追加されます。</p>
                <form id="cd-bulk-form" class="bulk-form">
                    <input type="text" id="cd-bulk-input" aria-label="一括登録するJANコード" placeholder="JANを読み取る..." autocomplete="off">
                    <button type="button" id="cd-bulk-clear-btn" class="btn btn-ghost btn-xs">クリア</button>
                </form>
                <div class="bulk-controls">
                    <button type="button" id="cd-bulk-start-btn" class="btn btn-primary btn-sm" disabled>開始</button>
                    <button type="button" id="cd-bulk-stop-btn" class="btn btn-ghost btn-sm" hidden>停止</button>
                    <span class="bulk-progress" id="cd-bulk-progress"></span>
                </div>
                <ul class="bulk-queue" id="cd-bulk-queue"></ul>
                <div class="bulk-empty" id="cd-bulk-empty">キューは空です</div>
            </section>
        </section>

        <section class="register" id="audiobook-panel" role="tabpanel" aria-labelledby="audiobook-tab" hidden>
            <h2>オーディオブック (ISBN / JANで登録)</h2>
            <form id="audiobook-form">
                <input type="text" id="audiobook-input" aria-label="オーディオブックのISBN" placeholder="ISBN (10桁または13桁)" pattern="[0-9\\-]+">
                <input type="text" id="audiobook-jan-input" aria-label="オーディオブックのJANコード" placeholder="JANコード" pattern="[0-9\\-]+">
                <div class="register-parent-row">
                    <label for="audiobook-parent-book-id">親書籍ID (原作):</label>
                    <input type="number" id="audiobook-parent-book-id" placeholder="書籍ID" min="1" step="1">
                </div>
                <button type="submit" id="audiobook-btn" class="btn btn-primary">登録</button>
            </form>
            <p id="audiobook-status"></p>
        </section>
    `;
}

export async function mount(root, context) {
    const scope = new RouteScope({ signal: context.signal });
    const router = context.router || context.services?.router;

    await Promise.all([
        loadStyles(["/css/form.css", "/css/detail.css"]),
        loadClassicScript("/js/searchable-select.js"),
        loadClassicScript("/js/upload-target.js"),
        loadClassicScript("/js/upload.js"),
        loadClassicScript("/js/register/tabs.js"),
        loadClassicScript("/js/register/isbn.js"),
        loadClassicScript("/js/register/isdn.js"),
        loadClassicScript("/js/register/dlsite.js"),
        loadClassicScript("/js/register/cd-candidates.js"),
        loadClassicScript("/js/register/cd.js"),
        loadClassicScript("/js/register/audiobook.js"),
        loadClassicScript("/js/register/manual.js"),
    ]);
    if (!scope.isActive()) {
        scope.dispose();
        return { dispose() {} };
    }

    renderRegisterTemplate(root);
    window.resetRegisterManual?.();
    window.initRegisterTabs?.(scope.signal);
    window.initRegisterIsbn?.(scope.signal);
    window.initRegisterIsdn?.(scope.signal);
    window.initRegisterDlsite?.(scope.signal);
    window.initRegisterCd?.(scope.signal);
    window.initRegisterAudiobook?.(scope.signal);

    // 未保存入力の検知（登録成功時は自動的に dirty を解除）
    scope.on(root, "input", (e) => {
        if (e.target.closest("form")) router?.markDirty?.(true);
    });
    scope.on(root, "submit", () => {
        router?.markDirty?.(false);
    });

    const tabParam = new URLSearchParams(context.search || window.location.search).get("tab");
    if (tabParam) {
        const tabBtn = root.querySelector(`.register-tab[data-tab="${CSS.escape(tabParam)}"]`);
        if (tabBtn) tabBtn.click();
    }

    return {
        dispose() {
            router?.markDirty?.(false);
            window.resetRegisterManual?.();
            scope.dispose();
        },
    };
}
