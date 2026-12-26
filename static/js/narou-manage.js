(() => {
    let loading = false;
    window.renderNarouSettings = async function () {
        const container = document.getElementById("narou-settings");
        if (loading || container.querySelector("form")) return;
        loading = true;
        container.textContent = "設定を読み込み中…";
        try {
            const settings = await request("/api/settings");
            const tags = JSON.parse(settings["narou.tags"] || "[]");
            const source = (settings["narou.url"] || "").trim();
            container.innerHTML = `
                <form class="settings-form-section">
                    <div class="settings-form-row">
                        <label class="settings-form-label-inline" for="narou-url">narou.rs URL</label>
                        <input id="narou-url" class="form-input" type="url" placeholder="http://localhost:8000" value="${escapeAttr(source)}">
                    </div>
                    <div class="settings-form-row">
                        <a id="narou-open" class="btn btn-ghost" href="${escapeAttr(source)}" target="_blank" rel="noopener noreferrer">narou.rs を開く（ログイン）</a>
                    </div>
                    <p class="settings-note">ブラウザが narou.rs へ直接アクセスします。narou.rs には利用者自身のログイン（Cloudflare Access セッションなど）が使われ、アクセス権のトークンをブラウザへ配る必要はありません。</p>
                    <div class="settings-form-row">
                        <label class="settings-form-label"><input id="narou-favorites" type="checkbox" ${settings["narou.use_favorites"] !== "false" ? "checked" : ""}> narou.rs のお気に入りタグを対象にする</label>
                    </div>
                    <div class="settings-form-row">
                        <label class="settings-form-label"><input id="narou-browser-epub" type="checkbox" ${settings["narou.browser_epub"] === "true" ? "checked" : ""}> ブラウザで EPUB を組み立てて閲覧する（ブラウザ変換）</label>
                    </div>
                    <details class="settings-help"><summary>ブラウザ変換の詳細</summary><div class="settings-note">ブラウザ変換は既定でオフです。有効にすると、作品を開くときに narou.rs の plan API と GPL 版 epub_wasm（AozoraEpub3_Lite + 本文コンバーター）を使って、利用者のブラウザ内で EPUB を作成します。narou.rs 側の Web UI「設定 → Global」の <code>convert.browser-epub</code> が有効で、GPL 版 Worker と CORS（Dantalian のオリジンと S3）が設定済みのときだけ動作し、未対応の作品・環境では従来の narou.rs EPUB に自動でフォールバックします。この設定は Dantalian のサーバーに保存され、すべてのブラウザ・端末で共有されます（チェックを切り替えるとすぐにサーバーへ保存されます）。ブラウザ変換には GPL-3.0-only の epub_wasm を使用します（<a href="/licenses/narou-epub-wasm-LICENSE.md" target="_blank" rel="noopener noreferrer">ライセンス</a> / <a href="/licenses/narou-epub-wasm-SOURCE.txt" target="_blank" rel="noopener noreferrer">ソース情報</a>）。</div></details>
                    <div class="settings-form-row">
                        <label class="settings-form-label-inline" for="narou-tags">対象タグの条件<br>（1 行に 1 条件）</label>
                        <textarea id="narou-tags" class="form-input" rows="5" placeholder="sf ファンタジー&#10;恋愛|ラブコメ -r15&#10;-凍結">${escapeHtml(tags.join("\n"))}</textarea>
                    </div>
                    <details class="settings-help"><summary>タグ条件の書き方</summary><p class="settings-note">行どうしは OR、行の中の空白区切りは AND、<code>|</code> は OR、先頭の <code>-</code> は除外です。例: <code>sf ファンタジー</code> は両方のタグを持つ作品、<code>恋愛|ラブコメ -r15</code> は恋愛かラブコメで r15 を持たない作品。<code>-凍結</code> のように除外だけの行は全体から除きます。空白を含むタグは <code>"..."</code> で囲んでください（<code>|</code> を含むタグは使えません）。お気に入りタグは 1 タグ 1 条件として OR に追加されます。タグは narou.rs 側の完全一致で絞り込まれ、全件取得は行いません。画面にはブラウザが取得した書誌情報だけを表示し、カバーは表示されません。接続先・対象タグ以外は保存しません。</p></details>
                    <div class="settings-form-group">
                        <button class="btn btn-primary" type="submit">設定を保存</button>
                        <button class="btn btn-ghost" id="narou-check" type="button">接続を確認</button>
                        <a class="btn btn-ghost" href="/books/">本棚を開く</a>
                    </div>
                </form>
                <div id="narou-result" class="settings-msg" role="status" aria-live="polite"></div>`;
            const form = container.querySelector("form");
            const result = document.getElementById("narou-result");
            const urlInput = document.getElementById("narou-url");
            const openLink = document.getElementById("narou-open");
            const browserEpubInput = document.getElementById("narou-browser-epub");
            const controls = Array.from(form.elements);
            let formSaving = false;
            let browserEpubSave = null;
            const syncDisabled = () => {
                controls.forEach(control => {
                    control.disabled = formSaving || (control === browserEpubInput && browserEpubSave !== null);
                });
            };

            // 「narou.rs を開く」リンクは入力中の接続先へ追従させる。
            const syncOpenLink = () => {
                const value = urlInput.value.trim();
                openLink.href = value;
                openLink.hidden = !value;
            };
            syncOpenLink();
            urlInput.addEventListener("input", syncOpenLink);

            // 接続確認は narou.rs へブラウザが直接取りに行く（Dantalian を経由しない）。
            async function checkConnection() {
                const client = window.narouClient;
                if (!client) {
                    result.textContent = "narou クライアントを読み込めませんでした。";
                    return;
                }
                result.textContent = "接続を確認中…（narou.rs から直接取得します）";
                try {
                    const catalogue = await client.loadCatalogue({ verifyConnection: true });
                    if (catalogue.state === "disabled") {
                        result.textContent = "narou.rs の接続先が未設定です。URL を保存してください。";
                        return;
                    }
                    if (catalogue.state === "offline") {
                        const savedAt = Number(catalogue.savedAt) > 0
                            ? new Date(catalogue.savedAt).toLocaleString()
                            : null;
                        result.textContent = `narou.rs から最新情報を取得できませんでした。オフライン用キャッシュ${savedAt ? `（${savedAt} 取得）` : ""}を表示しています。`;
                        const source = client.openUrl(catalogue.connection);
                        if (source) {
                            const anchor = document.createElement("a");
                            anchor.href = source;
                            anchor.target = "_blank";
                            anchor.rel = "noopener noreferrer";
                            anchor.textContent = "narou.rs でログイン";
                            result.append(" ", anchor);
                        }
                        return;
                    }
                    const tags = catalogue.tags.join("、") || "なし";
                    if (!catalogue.items.length) {
                        result.textContent = `接続できました（対象タグ: ${tags}）。該当する Web 小説はありません。`;
                        return;
                    }
                    result.textContent = `接続できました。Web 小説 ${catalogue.items.length} 件（対象タグ: ${tags}）を narou.rs から直接取得します。`;
                } catch (error) {
                    result.textContent = `接続を確認できませんでした: ${error.message}`;
                    const source = client.openUrl(error.connection);
                    if (source) {
                        const anchor = document.createElement("a");
                        anchor.href = source;
                        anchor.target = "_blank";
                        anchor.rel = "noopener noreferrer";
                        anchor.textContent = "narou.rs でログイン";
                        result.append(" ", anchor);
                    }
                }
            }

            // ブラウザ変換の有効/無効はサーバー設定。チェックの切り替えだけで
            // 他のブラウザ・端末にも即時反映されるよう単独で保存する。
            function saveBrowserEpubSetting() {
                if (formSaving || browserEpubSave) return Promise.resolve();
                const requested = browserEpubInput.checked;
                const previous = !requested;
                const operation = (async () => {
                    result.textContent = "ブラウザ変換の設定をサーバーへ保存中…";
                    try {
                        const saved = await request("/api/settings", "PUT", { "narou.browser_epub": String(requested) });
                        const stored = saved && typeof saved["narou.browser_epub"] === "string"
                            ? saved["narou.browser_epub"]
                            : String(requested);
                        browserEpubInput.checked = stored === "true";
                        result.textContent = browserEpubInput.checked
                            ? "ブラウザ変換をサーバーに保存しました（すべてのブラウザ・端末で有効になります）。"
                            : "ブラウザ変換をサーバーに保存しました（無効にしました。すべてのブラウザ・端末で反映されます）。";
                    } catch (error) {
                        browserEpubInput.checked = previous;
                        result.textContent = `ブラウザ変換の設定を保存できませんでした: ${error.message}`;
                    }
                })();
                browserEpubSave = operation;
                syncDisabled();
                return operation.finally(() => {
                    if (browserEpubSave === operation) browserEpubSave = null;
                    syncDisabled();
                });
            }

            async function saveSettings() {
                if (formSaving) return;
                if (!form.reportValidity()) return;
                formSaving = true;
                syncDisabled();
                try {
                    if (browserEpubSave) await browserEpubSave;
                    const values = {
                        "narou.url": urlInput.value.trim(),
                        "narou.tags": JSON.stringify([...new Set(document.getElementById("narou-tags").value.split(/\r?\n/).map(tag => tag.trim()).filter(Boolean))]),
                        "narou.use_favorites": String(document.getElementById("narou-favorites").checked),
                        "narou.browser_epub": String(browserEpubInput.checked),
                    };
                    result.textContent = "保存中…";
                    await request("/api/settings", "PUT", values);
                    syncOpenLink();
                    await checkConnection();
                } catch (error) {
                    result.textContent = error.message;
                } finally {
                    formSaving = false;
                    syncDisabled();
                }
            }

            form.addEventListener("submit", event => { event.preventDefault(); void saveSettings(); });
            document.getElementById("narou-check").addEventListener("click", () => { void checkConnection(); });
            browserEpubInput.addEventListener("change", () => { void saveBrowserEpubSetting(); });
        } catch (error) {
            container.textContent = error.message;
            const retry = document.createElement("button");
            retry.className = "btn btn-ghost";
            retry.textContent = "再読み込み";
            retry.addEventListener("click", window.renderNarouSettings);
            container.append(retry);
        } finally {
            loading = false;
        }
    };

    async function request(url, method = "GET", body) {
        const response = await fetch(url, {
            method,
            cache: "no-store",
            ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
        });
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
        return payload;
    }
})();
