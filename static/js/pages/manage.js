// 管理・設定画面 (`/manage/`)。
// 既存のシリーズ・大シリーズ・保管場所・レーベル・借り手・設定・EPUBキャッシュ・narou.rs UI に加え、
// 音声出力モード（Native Media Mode / Web Audio Mode）の選択と再生診断ログビューアを提供する。

import { RouteScope } from "../core/lifecycle.js";
import { loadStyles, loadClassicScript } from "../core/assets.js";

function renderManageTemplate(root) {
    root.innerHTML = `
        <section class="series-manage">
            <div class="series-tabs" role="tablist" aria-label="管理項目">
                <button type="button" class="series-tab active" role="tab" aria-selected="true" aria-controls="panel-series" onclick="switchSeriesTab('series')" id="tab-series"><span class="material-icons" aria-hidden="true">collections_bookmark</span>シリーズ</button>
                <button type="button" class="series-tab" role="tab" aria-selected="false" aria-controls="panel-grand-series" onclick="switchSeriesTab('grand-series')" id="tab-grand-series"><span class="material-icons" aria-hidden="true">account_tree</span>大シリーズ</button>
                <button type="button" class="series-tab" role="tab" aria-selected="false" aria-controls="panel-storage-locations" onclick="switchSeriesTab('storage-locations')" id="tab-storage-locations"><span class="material-icons" aria-hidden="true">inventory_2</span>保管場所</button>
                <button type="button" class="series-tab" role="tab" aria-selected="false" aria-controls="panel-labels" onclick="switchSeriesTab('labels')" id="tab-labels"><span class="material-icons" aria-hidden="true">label</span>レーベル</button>
                <button type="button" class="series-tab" role="tab" aria-selected="false" aria-controls="panel-borrowers" onclick="switchSeriesTab('borrowers')" id="tab-borrowers"><span class="material-icons" aria-hidden="true">person</span>借り手</button>
                <button type="button" class="series-tab" role="tab" aria-selected="false" aria-controls="panel-settings" onclick="switchSeriesTab('settings')" id="tab-settings"><span class="material-icons" aria-hidden="true">settings</span>設定</button>
            </div>
            <div id="panel-series" class="series-tab-panel" role="tabpanel" aria-labelledby="tab-series" aria-hidden="false">
                <h3 class="manage-panel-title">シリーズ</h3>
                <div class="series-create">
                    <input type="text" id="new-series-name" placeholder="新しいシリーズ名">
                    <button type="button" onclick="createSeries()" class="btn btn-primary">作成</button>
                </div>
                <div id="series-list"></div>
            </div>
            <div id="panel-grand-series" class="series-tab-panel hidden" role="tabpanel" aria-labelledby="tab-grand-series" aria-hidden="true">
                <h3 class="manage-panel-title">大シリーズ</h3>
                <div class="series-create">
                    <input type="text" id="new-grand-series-name" placeholder="新しい大シリーズ名">
                    <button type="button" onclick="createGrandSeries()" class="btn btn-primary">作成</button>
                </div>
                <div id="grand-series-list"></div>
            </div>
            <div id="panel-storage-locations" class="series-tab-panel hidden" role="tabpanel" aria-labelledby="tab-storage-locations" aria-hidden="true">
                <h3 class="manage-panel-title">保管場所</h3>
                <div class="series-create">
                    <input type="text" id="new-location-name" placeholder="新しい保管場所名">
                    <select id="new-location-parent" class="form-input">
                        <option value="">親なし (トップレベル)</option>
                    </select>
                    <button type="button" onclick="createStorageLocation()" class="btn btn-primary">作成</button>
                </div>
                <div id="storage-location-list"></div>
            </div>
            <div id="panel-labels" class="series-tab-panel hidden" role="tabpanel" aria-labelledby="tab-labels" aria-hidden="true">
                <h3 class="manage-panel-title">レーベル</h3>
                <div class="series-create">
                    <input type="text" id="new-label-name" placeholder="新しいレーベル名">
                    <button type="button" onclick="createLabel()" class="btn btn-primary">作成</button>
                </div>
                <div id="label-list"></div>
            </div>
            <div id="panel-borrowers" class="series-tab-panel hidden" role="tabpanel" aria-labelledby="tab-borrowers" aria-hidden="true">
                <h3 class="manage-panel-title">借り手</h3>
                <div class="series-create">
                    <input type="text" id="new-borrower-name" placeholder="新しい借り手の名前">
                    <button type="button" onclick="createBorrower()" class="btn btn-primary">作成</button>
                </div>
                <div id="borrower-list"></div>
            </div>
            <div id="panel-settings" class="series-tab-panel hidden" role="tabpanel" aria-labelledby="tab-settings" aria-hidden="true">
                <h3 class="manage-panel-title">設定</h3>
                <section aria-labelledby="appearance-settings-title">
                    <h3 id="appearance-settings-title" class="manage-panel-title">表示設定（このブラウザ）</h3>
                    <div class="settings-form-section">
                        <div class="settings-form-row">
                            <span class="settings-form-label-inline">テーマ</span>
                            <div class="settings-buttons" role="group" aria-label="テーマ">
                                <button type="button" class="width-btn theme-btn" data-theme-mode="system">自動</button>
                                <button type="button" class="width-btn theme-btn" data-theme-mode="light">ライト</button>
                                <button type="button" class="width-btn theme-btn" data-theme-mode="dark">ダーク</button>
                            </div>
                        </div>
                        <p class="settings-note">「自動」は OS の外観設定に合わせます。選択はこのブラウザにだけ保存されます。</p>
                    </div>
                </section>

                <section aria-labelledby="layout-settings-title">
                    <h3 id="layout-settings-title" class="manage-panel-title">レイアウト判定（このブラウザ）</h3>
                    <div class="settings-form-section">
                        <div class="settings-form-row">
                            <span class="settings-form-label-inline">端末レイアウト</span>
                            <div class="settings-buttons" role="group" aria-label="端末レイアウト">
                                <button type="button" class="width-btn device-override-btn" data-device-override="auto">自動</button>
                                <button type="button" class="width-btn device-override-btn" data-device-override="smartphone">スマートフォン</button>
                                <button type="button" class="width-btn device-override-btn" data-device-override="tablet">タブレット</button>
                                <button type="button" class="width-btn device-override-btn" data-device-override="desktop">PC</button>
                            </div>
                        </div>
                        <p class="settings-note">通常は「自動」を使用してください。ブラウザのデスクトップサイト表示や将来の端末で自動判定が合わない場合だけ、このブラウザに保存される手動指定で補正します。</p>
                    </div>
                </section>

                <section aria-labelledby="audio-output-settings-title">
                    <h3 id="audio-output-settings-title" class="manage-panel-title">音声再生設定（このブラウザ）</h3>
                    <div class="settings-form-section">
                        <div class="settings-form-row">
                            <span class="settings-form-label-inline">音声出力モード</span>
                            <div id="audio-output-mode-controls" class="settings-buttons" role="group" aria-label="音声出力モード">
                                <button type="button" class="width-btn" data-audio-output-mode="native" aria-pressed="true">Native Media（安定・推奨）</button>
                                <button type="button" class="width-btn" data-audio-output-mode="webaudio" aria-pressed="false">Web Audio（アプリ内音量）</button>
                            </div>
                        </div>
                        <p class="settings-note">iOS / iPadOS では AudioContext を介さない Native Media モードを既定とし、画面ロック・バックグラウンド連続再生の安定性を優先します（音量は端末の物理ボタンで調整）。デスクトップブラウザでは常に直接音量制御を使用します。</p>
                        <p id="audio-output-mode-status" class="settings-msg" role="status" aria-live="polite"></p>
                    </div>
                </section>

                <section aria-labelledby="reader-settings-title">
                    <h3 id="reader-settings-title" class="manage-panel-title">読書設定（このブラウザ）</h3>
                    <div class="settings-form-section">
                        <div class="settings-form-row">
                            <span class="settings-form-label-inline">PDF・画像ZIPの読み方向</span>
                            <div id="reader-direction-controls" class="settings-buttons" role="group" aria-label="デフォルトの読み方向">
                                <button type="button" class="width-btn" data-reader-direction="rtl" aria-pressed="true">右読み（右 → 左）</button>
                                <button type="button" class="width-btn" data-reader-direction="ltr" aria-pressed="false">左読み（左 → 右）</button>
                            </div>
                        </div>
                        <p class="settings-note">初期値は右読みです。選択はこのブラウザに保存され、次に開くPDF・画像ZIPに適用されます。作品ごとに変更・保存した読み方向を優先し、EPUBの読み方向は変更しません。</p>
                        <p id="reader-direction-status" class="settings-msg" role="status" aria-live="polite"></p>
                    </div>
                </section>

                <section aria-labelledby="narou-settings-title">
                    <h3 id="narou-settings-title" class="manage-panel-title">Web 小説（narou.rs）</h3>
                    <details class="settings-help"><summary>narou.rs 連携の仕組み</summary><p class="settings-note">ブラウザが narou.rs へ直接アクセスして書誌情報を取得し、通常の一覧に混ぜて表示します。Dantalian のサーバー（DB・ファイル・S3）には書誌情報・EPUB を保存しません。接続先・対象タグ・お気に入り設定・ブラウザ変換の有効/無効は Dantalian のサーバーに保存され、すべてのブラウザ・端末で共有されます。EPUB だけは下の設定に従ってこのブラウザ内へキャッシュします（既定 512 MiB、容量 0 で無効）。</p></details>
                    <div id="narou-settings"></div>
                </section>
                <div id="settings-form"></div>
                <section aria-labelledby="epub-cache-settings-title">
                    <h3 id="epub-cache-settings-title" class="manage-panel-title">ローカル EPUB キャッシュ（このブラウザのみ）</h3>
                    <div id="epub-cache-settings"></div>
                </section>

                <section aria-labelledby="device-diagnostics-title">
                    <h3 id="device-diagnostics-title" class="manage-panel-title">端末・レイアウト診断（このブラウザ）</h3>
                    <div class="settings-form-section">
                        <p class="settings-note">OS、画面、入力、PWA起動状態、判定根拠、ナビゲーションの実測スタイルを表示します。情報はこの端末内だけで処理され、外部へ送信されません。</p>
                        <div id="device-diagnostics-summary" class="diagnostics-summary"></div>
                        <div class="diagnostics-actions">
                            <button type="button" class="btn btn-xs btn-ghost" id="device-diag-refresh-btn">更新</button>
                            <button type="button" class="btn btn-xs btn-outline-accent" id="device-diag-copy-btn">JSONをコピー</button>
                        </div>
                        <p id="device-diag-status" class="settings-msg" role="status" aria-live="polite"></p>
                        <pre id="device-diagnostics-log" class="diagnostics-log">収集していません</pre>
                    </div>
                </section>

                <section aria-labelledby="playback-diagnostics-title">
                    <h3 id="playback-diagnostics-title" class="manage-panel-title">再生診断ログ（この端末のメモリのみ）</h3>
                    <div class="settings-form-section">
                        <p class="settings-note">画面ロックやバックグラウンド連続再生で停止した際の原因調査用ログです。署名付きURL・認証トークン・Cookie などの機密情報は記録しません。</p>
                        <div id="playback-diagnostics-summary" class="diagnostics-summary"></div>
                        <div class="diagnostics-actions">
                            <button type="button" class="btn btn-xs btn-ghost" id="diag-refresh-btn">更新</button>
                            <button type="button" class="btn btn-xs btn-outline-accent" id="diag-copy-btn">JSONをコピー</button>
                            <button type="button" class="btn btn-xs btn-ghost" id="diag-download-btn">JSONをダウンロード</button>
                            <button type="button" class="btn btn-xs btn-outline-danger" id="diag-clear-btn">クリア</button>
                        </div>
                        <p id="diag-status" class="settings-msg" role="status" aria-live="polite"></p>
                        <pre id="playback-diagnostics-log" class="diagnostics-log">記録はありません</pre>
                    </div>
                </section>
            </div>
        </section>
    `;
}

function bindDeviceDiagnosticsPanel(root, scope) {
    const summaryEl = root.querySelector("#device-diagnostics-summary");
    const logEl = root.querySelector("#device-diagnostics-log");
    const statusEl = root.querySelector("#device-diag-status");
    const refreshBtn = root.querySelector("#device-diag-refresh-btn");
    const copyBtn = root.querySelector("#device-diag-copy-btn");
    const device = window.DantalianDevice;
    if (!summaryEl || !logEl) return;
    if (!device) {
        logEl.textContent = "端末判定モジュールが読み込まれていません";
        return;
    }

    let latestPayload = "{}";
    let renderGeneration = 0;
    const render = async () => {
        const generation = ++renderGeneration;
        copyBtn.disabled = true;
        const state = device.refresh("diagnostics");
        if (state) {
            summaryEl.innerHTML = [
                `<span>端末: <strong>${window.escapeHtml(state.device)}</strong></span>`,
                `<span>OS: <strong>${window.escapeHtml(state.os)}</strong></span>`,
                `<span>入力: <strong>${window.escapeHtml(state.input)}</strong></span>`,
                `<span>レイアウト: <strong>${window.escapeHtml(state.layout)}</strong></span>`,
                `<span>確度: <strong>${window.escapeHtml(state.confidence)}</strong></span>`,
            ].join("");
        }
        try {
            const diagnostics = await device.collectDiagnostics();
            if (!scope.isActive() || generation !== renderGeneration) return;
            latestPayload = JSON.stringify(diagnostics, null, 2);
            logEl.textContent = latestPayload;
            copyBtn.disabled = false;
            if (statusEl) {
                statusEl.className = "settings-msg settings-msg--dim";
                statusEl.textContent = "";
            }
        } catch (error) {
            if (!scope.isActive() || generation !== renderGeneration) return;
            logEl.textContent = `診断情報を収集できませんでした: ${error && error.message ? error.message : error}`;
        }
    };

    scope.on(root, "click", (event) => {
        const button = event.target.closest(".device-override-btn");
        if (!button) return;
        device.setOverride(button.dataset.deviceOverride);
        void render();
    });
    void render();
    if (refreshBtn) scope.on(refreshBtn, "click", () => void render());
    if (copyBtn) {
        scope.on(copyBtn, "click", async () => {
            try {
                if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
                    await navigator.clipboard.writeText(latestPayload);
                    if (statusEl) {
                        statusEl.className = "settings-msg settings-msg--ok";
                        statusEl.textContent = "端末診断 JSON をクリップボードへコピーしました。";
                    }
                    return;
                }
            } catch {}
            if (statusEl) {
                statusEl.className = "settings-msg settings-msg--dim";
                statusEl.textContent = "クリップボードへコピーできませんでした。";
            }
        });
    }
}

function bindAudioOutputControls(root, scope, audioRuntime) {
    const container = root.querySelector("#audio-output-mode-controls");
    const status = root.querySelector("#audio-output-mode-status");
    if (!container) return;

    const currentMode = () => audioRuntime?.outputMode || "native";
    const sync = () => {
        const mode = currentMode();
        container.querySelectorAll("[data-audio-output-mode]").forEach((btn) => {
            const active = btn.dataset.audioOutputMode === mode;
            btn.classList.toggle("active", active);
            btn.setAttribute("aria-pressed", String(active));
        });
    };
    sync();

    scope.on(container, "click", (e) => {
        const btn = e.target.closest("[data-audio-output-mode]");
        if (!btn) return;
        const mode = btn.dataset.audioOutputMode;
        if (audioRuntime && typeof audioRuntime.setOutputMode === "function") {
            audioRuntime.setOutputMode(mode);
        }
        sync();
        if (status) {
            status.className = "settings-msg settings-msg--ok";
            status.textContent = mode === "native"
                ? "Native Media モードへ切り替えました（バックグラウンド安定性優先）。"
                : "Web Audio モードへ切り替えました（アプリ内音量スライダーを有効化）。";
        }
    });
}

function bindDiagnosticsPanel(root, scope, audioRuntime) {
    const summaryEl = root.querySelector("#playback-diagnostics-summary");
    const logEl = root.querySelector("#playback-diagnostics-log");
    const statusEl = root.querySelector("#diag-status");
    const refreshBtn = root.querySelector("#diag-refresh-btn");
    const copyBtn = root.querySelector("#diag-copy-btn");
    const downloadBtn = root.querySelector("#diag-download-btn");
    const clearBtn = root.querySelector("#diag-clear-btn");
    if (!summaryEl || !logEl) return;

    const diagnostics = audioRuntime?.diagnostics || null;
    const render = () => {
        if (!scope.isActive()) return;
        const engine = audioRuntime?.engine || null;
        const summary = diagnostics ? diagnostics.getSummary() : { count: 0, dropped: 0, lastEvent: null };
        const entries = diagnostics ? diagnostics.getEntries() : [];
        const ctxState = engine?.audioContext?.state || engine?._volumeGraph?.ctx?.state || "none";
        summaryEl.innerHTML = [
            `<span>状態: <strong>${window.escapeHtml(engine?.state || "idle")}</strong></span>`,
            `<span>出力: <strong>${window.escapeHtml(engine?.effectiveOutputMode || audioRuntime?.outputMode || "native")}</strong></span>`,
            `<span>AudioContext: <strong>${window.escapeHtml(ctxState)}</strong></span>`,
            `<span>記録件数: <strong>${summary.count}</strong> (破棄: ${summary.dropped})</span>`,
        ].join("");

        if (entries.length === 0) {
            logEl.textContent = "記録はありません";
            return;
        }
        const recent = entries.slice(-40).reverse();
        logEl.textContent = recent.map((entry) => {
            const time = new Date(entry.ts).toISOString().slice(11, 23);
            const parts = [
                time,
                entry.event,
                entry.state ? `state=${entry.state}` : "",
                entry.trackId != null ? `track=${entry.trackId}` : "",
                entry.queueIndex != null ? `idx=${entry.queueIndex}` : "",
                entry.visibilityState ? `vis=${entry.visibilityState}` : "",
                entry.audioContextState ? `ctx=${entry.audioContextState}` : "",
                entry.detail ? `detail=${JSON.stringify(entry.detail)}` : "",
            ].filter(Boolean);
            return parts.join(" ");
        }).join("\n");
    };

    render();
    if (diagnostics && typeof diagnostics.subscribe === "function") {
        scope.track(diagnostics.subscribe(() => render()));
    }
    if (refreshBtn) scope.on(refreshBtn, "click", render);
    if (copyBtn) {
        scope.on(copyBtn, "click", async () => {
            const payload = diagnostics ? diagnostics.exportJson() : "{}";
            try {
                if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
                    await navigator.clipboard.writeText(payload);
                    if (statusEl) {
                        statusEl.className = "settings-msg settings-msg--ok";
                        statusEl.textContent = "診断ログ JSON をクリップボードへコピーしました。";
                    }
                    return;
                }
            } catch {}
            if (statusEl) {
                statusEl.className = "settings-msg settings-msg--dim";
                statusEl.textContent = "クリップボードへコピーできなかったため「JSONをダウンロード」をご利用ください。";
            }
        });
    }
    if (downloadBtn) {
        scope.on(downloadBtn, "click", () => {
            const payload = diagnostics ? diagnostics.exportJson() : "{}";
            const blob = new Blob([payload], { type: "application/json" });
            const url = scope.createObjectUrl(blob);
            const link = document.createElement("a");
            link.href = url;
            link.download = `dantalian-playback-diagnostics-${Date.now()}.json`;
            link.click();
            scope.timeout(() => scope.revokeObjectUrl(url), 1000);
        });
    }
    if (clearBtn) {
        scope.on(clearBtn, "click", () => {
            if (diagnostics) diagnostics.clear();
            render();
            if (statusEl) {
                statusEl.className = "settings-msg settings-msg--ok";
                statusEl.textContent = "診断ログをクリアしました。";
            }
        });
    }
}

export async function mount(root, context) {
    const scope = new RouteScope({ signal: context.signal });
    const services = context.services;

    await Promise.all([
        loadStyles(["/css/series.css"]),
        loadClassicScript("/js/searchable-select.js"),
        loadClassicScript("/js/reader-preferences.js"),
        loadClassicScript("/js/series.js"),
        loadClassicScript("/js/storage-locations.js"),
        loadClassicScript("/js/labels.js"),
        loadClassicScript("/js/borrowers.js"),
        loadClassicScript("/js/settings-manage.js"),
        loadClassicScript("/js/epub-cache.js"),
        loadClassicScript("/js/epub-cache-manage.js"),
        loadClassicScript("/js/narou-client.js"),
        loadClassicScript("/js/narou-manage.js"),
    ]);
    if (!scope.isActive()) {
        scope.dispose();
        return { dispose() {} };
    }

    renderManageTemplate(root);

    // テーマ設定ボタンの状態同期（クリック処理は theme.js のドキュメント委譲を利用）
    if (window.dantalianTheme && typeof window.dantalianTheme.apply === "function") {
        window.dantalianTheme.apply(window.dantalianTheme.mode);
    }

    // レイアウト手動指定・端末診断・音声出力モード & 再生診断ログ
    window.DantalianDevice?.syncControls?.();
    bindDeviceDiagnosticsPanel(root, scope);
    bindAudioOutputControls(root, scope, services.audioRuntime);
    bindDiagnosticsPanel(root, scope, services.audioRuntime);

    // 読書設定（PDF・画像ZIP 読み方向）
    window.dantalianReaderPreferences.initControls(root, scope.signal);

    // Enter キーによる即時作成（従来 DOMContentLoaded 依存だったバインドを RouteScope 管理へ）
    const enterActions = [
        ["#new-label-name", () => window.createLabel?.()],
        ["#new-borrower-name", () => window.createBorrower?.()],
        ["#new-location-name", () => window.createStorageLocation?.()],
    ];
    for (const [selector, handler] of enterActions) {
        const input = root.querySelector(selector);
        if (input) {
            scope.on(input, "keydown", (e) => {
                if (e.key === "Enter") {
                    e.preventDefault();
                    handler();
                }
            });
        }
    }

    // ローカル EPUB キャッシュ設定 UI と MutationObserver
    if (window.epubCacheManage) {
        window.epubCacheManage.observePanel?.(scope.signal);
        void window.epubCacheManage.render?.();
    }

    // 管理データを並列ロードして描画
    await Promise.allSettled([
        services.library.get("series", { signal: scope.signal }),
        services.library.get("grandSeries", { signal: scope.signal }),
        services.library.get("storageLocations", { signal: scope.signal }),
        services.library.get("labels", { signal: scope.signal }),
        services.library.get("books", { signal: scope.signal }),
        services.library.get("cds", { signal: scope.signal }),
        typeof window.loadBorrowers === "function" ? window.loadBorrowers() : services.library.get("borrowers", { signal: scope.signal }),
    ]);
    if (!scope.isActive()) {
        scope.dispose();
        return { dispose() {} };
    }

    window.renderSeriesManager?.();
    window.renderStorageLocations?.();
    window.renderLabels?.();

    const tabParam = new URLSearchParams(context.search || window.location.search).get("tab");
    if (tabParam && ["series", "grand-series", "storage-locations", "labels", "borrowers", "settings"].includes(tabParam)) {
        window.switchSeriesTab?.(tabParam);
    }

    return {
        dispose() {
            scope.dispose();
        },
    };
}
