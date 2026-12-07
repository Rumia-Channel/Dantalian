// 編集画面 (`/edit/?book=...` / `/edit/?cd=...`)。
// フォーム未保存ガードを備えつつ、開始済みのファイル／音声アップロードは
// 画面遷移で中断せず UploadService 経由で継続する。

import { RouteScope } from "../core/lifecycle.js";
import { loadStyles, loadClassicScript } from "../core/assets.js";

export async function mount(root, context) {
    const scope = new RouteScope({ signal: context.signal });
    const services = context.services;
    const router = context.router || services?.router;

    await Promise.all([
        loadStyles(["/css/form.css", "/css/detail.css"]),
        loadClassicScript("/js/book-links.js"),
        loadClassicScript("/js/searchable-select.js"),
        loadClassicScript("/js/upload-target.js"),
        loadClassicScript("/js/upload.js"),
        loadClassicScript("/js/audio-preprocessor.js"),
        loadClassicScript("/js/edit/copies.js"),
        loadClassicScript("/js/edit/track-duration.js"),
        loadClassicScript("/js/edit/tracks.js"),
        loadClassicScript("/js/edit/book-files.js"),
        loadClassicScript("/js/edit/main.js"),
    ]);
    if (!scope.isActive()) {
        scope.dispose();
        return { dispose() {} };
    }

    root.innerHTML = '<div id="edit-content"><p class="spa-loading">読み込み中…</p></div>';
    const container = root.querySelector("#edit-content");

    window.bindEditBookFiles?.(container, scope.signal);

    // フォーム入力時の未保存ガード（ファイル選択以外の入力変更を追跡）
    scope.on(container, "input", (e) => {
        if (e.target.type === "file") return;
        if (e.target.closest("form")) router?.markDirty?.(true);
    });
    scope.on(container, "submit", () => {
        router?.markDirty?.(false);
    });

    const editHandle = typeof window.mountEditPage === "function"
        ? await window.mountEditPage({
            search: context.search || window.location.search,
            signal: scope.signal,
            router,
            services,
        })
        : null;

    if (!scope.isActive()) {
        editHandle?.dispose?.();
        scope.dispose();
        return { dispose() {} };
    }

    return {
        dispose() {
            router?.markDirty?.(false);
            editHandle?.dispose?.();
            scope.dispose();
        },
    };
}
