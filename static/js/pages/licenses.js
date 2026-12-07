// ライセンス画面 (`/licenses/`)。
// サーバー側で生成された `/licenses/` HTML（cargo-about 出力）から `<main class="licenses-page">` を抽出し、
// SPA 内で音声再生を途切れさせずに描画する。直接アクセス時は従来の生成 HTML がそのまま機能する。

import { RouteScope } from "../core/lifecycle.js";
import { loadStyles } from "../core/assets.js";

function bindLicenseFilter(root, scope) {
    const input = root.querySelector("#license-filter");
    const status = root.querySelector("#license-filter-status");
    const entries = Array.from(root.querySelectorAll(".license-entry"));
    if (!input || !status || entries.length === 0) return;

    const update = () => {
        const query = input.value.trim().toLocaleLowerCase();
        let visible = 0;
        entries.forEach((entry) => {
            const haystack = String(entry.dataset.licenseSearch || "").toLocaleLowerCase();
            const matches = !query || haystack.includes(query);
            entry.classList.toggle("is-filtered", !matches);
            if (matches) visible += 1;
        });
        status.textContent = query
            ? `${visible} / ${entries.length} 件を表示`
            : `${entries.length} 件のライセンスを表示`;
    };

    scope.on(input, "input", update);
    update();
}

export async function mount(root, context) {
    const scope = new RouteScope({ signal: context.signal });
    await loadStyles(["/css/licenses.css"]);
    if (!scope.isActive()) {
        scope.dispose();
        return { dispose() {} };
    }

    root.innerHTML = '<p class="spa-loading">ライセンス情報を読み込み中…</p>';

    try {
        const res = await scope.fetch("/licenses/", { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const html = await res.text();
        if (!scope.isActive()) return { dispose() { scope.dispose(); } };

        const doc = new DOMParser().parseFromString(html, "text/html");
        const main = doc.querySelector("main.licenses-page");
        if (main) {
            root.innerHTML = "";
            root.appendChild(document.importNode(main, true));
            bindLicenseFilter(root, scope);
            return { dispose() { scope.dispose(); } };
        }
        throw new Error("ライセンス本文が見つかりません");
    } catch {
        if (!scope.isActive()) return { dispose() { scope.dispose(); } };
        root.innerHTML = `
            <main class="licenses-page">
                <header class="licenses-intro">
                    <p class="licenses-eyebrow">Dantalian</p>
                    <h2>ライセンス</h2>
                    <p>
                        Dantalian 本体のライセンス全文は
                        <a href="/LICENSE" target="_blank" rel="noreferrer" data-no-spa>LICENSE</a>、
                        サードパーティ告知は
                        <a href="/NOTICE" target="_blank" rel="noreferrer" data-no-spa>NOTICE</a> を参照してください。
                    </p>
                </header>
            </main>
        `;
        return { dispose() { scope.dispose(); } };
    }
}
