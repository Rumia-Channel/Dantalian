// PDF・画像ZIPの初期読み方向。作品ごとの変更は Bibi が別途保存する。
(() => {
    const STORAGE_KEY = "dantalian_reader_direction";

    function direction() {
        try {
            return localStorage.getItem(STORAGE_KEY) === "ltr" ? "ltr" : "rtl";
        } catch {
            return "rtl";
        }
    }

    function initControls(root, signal) {
        const controls = root.querySelector("#reader-direction-controls");
        if (!controls) return;
        const status = root.querySelector("#reader-direction-status");
        const syncControls = () => {
            const selected = direction();
            controls.querySelectorAll("[data-reader-direction]").forEach((button) => {
                const active = button.dataset.readerDirection === selected;
                button.classList.toggle("active", active);
                button.setAttribute("aria-pressed", String(active));
            });
        };
        controls.addEventListener("click", (event) => {
            const button = event.target.closest("[data-reader-direction]");
            if (!button) return;
            try {
                localStorage.setItem(STORAGE_KEY, button.dataset.readerDirection);
                syncControls();
                status.className = "settings-msg settings-msg--ok";
                status.textContent = "読み方向のデフォルトを保存しました。次に開くPDF・画像ZIPから適用します。";
            } catch {
                status.className = "settings-msg settings-msg--error";
                status.textContent = "保存できませんでした。ブラウザのストレージ設定を確認してください。";
            }
        }, { signal });
        window.addEventListener("storage", (event) => {
            if (event.key === STORAGE_KEY || event.key === null) syncControls();
        }, { signal });
        syncControls();
    }

    window.dantalianReaderPreferences = { get direction() { return direction(); }, initControls };
})();
