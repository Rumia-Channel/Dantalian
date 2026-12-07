// 著者・アーティスト管理画面 (`/authors/`)。
// SPA ライフサイクルに統合し、?edit=<id> の履歴連動・未保存確認・共有 Store 無効化を管理する。

import { RouteScope } from "../core/lifecycle.js";
import { loadStyles } from "../core/assets.js";

export async function mount(root, context) {
    const scope = new RouteScope({ signal: context.signal });
    const services = context.services;
    const router = context.router || services.router;

    await loadStyles(["/css/detail.css"]);
    if (!scope.isActive()) {
        scope.dispose();
        return { dispose() {} };
    }

    root.innerHTML = '<div id="authors-content"><p class="spa-loading">読み込み中…</p></div>';
    const container = root.querySelector("#authors-content");
    let authors = [];
    let isDirty = false;

    const setDirty = (value) => {
        isDirty = Boolean(value);
        if (router && typeof router.markDirty === "function") {
            router.markDirty(isDirty);
        }
    };

    const loadAuthors = async (force = false) => {
        try {
            const list = await services.library.get("authors", { force, signal: scope.signal });
            if (!scope.isActive()) return;
            authors = Array.isArray(list) ? list : [];
        } catch {
            if (!scope.isActive()) return;
            authors = [];
        }
    };

    const renderAuthorList = ({ updateUrl = true } = {}) => {
        if (!scope.isActive()) return;
        setDirty(false);
        if (updateUrl && window.location.search) {
            window.history.replaceState(window.history.state, "", "/authors/");
        }
        container.innerHTML = `
            <h2>アーティスト一覧 <span class="authors-count">(${authors.length}件)</span></h2>
            <div class="author-create">
                <input type="text" id="new-author-name" placeholder="アーティスト名">
                <input type="text" id="new-author-transcription" placeholder="ヨミガナ（任意）">
                <input type="text" id="new-author-ndl-id" placeholder="NDL ID（任意）">
                <button type="button" data-action="create-author" class="btn btn-primary">追加</button>
            </div>
            <div class="edit-author-list">
                ${authors.map((a) => `
                    <div class="edit-author-item">
                        <div class="edit-author-info">
                            <div class="edit-author-name">${window.escapeHtml(a.name)}</div>
                            <div class="edit-author-meta">
                                ${a.ndl_id ? `<span>NDL: ${window.escapeHtml(a.ndl_id)}</span>` : ""}
                                ${a.transcription ? `<span>${window.escapeHtml(a.transcription)}</span>` : ""}
                            </div>
                        </div>
                        <button type="button" class="btn btn-xs btn-outline-accent" data-action="edit-author" data-author-id="${a.id}">編集</button>
                    </div>
                `).join("")}
                ${authors.length === 0 ? '<p class="series-empty">アーティストがいません</p>' : ""}
            </div>
        `;
    };

    const renderAuthorEdit = (id) => {
        if (!scope.isActive()) return;
        const author = authors.find((a) => a.id === id);
        if (!author) {
            renderAuthorList();
            return;
        }
        setDirty(false);
        window.history.replaceState(window.history.state, "", `/authors/?edit=${author.id}`);
        container.innerHTML = `
            <h2>アーティスト情報編集</h2>
            <div class="edit-author-edit-header">
                <span class="edit-author-id">ID: ${author.id}</span>
                ${author.ndl_id ? `<span class="edit-author-ndl">NDL: ${window.escapeHtml(author.ndl_id)}</span>` : ""}
            </div>
            <form class="edit-form" id="author-edit-form" data-author-id="${author.id}">
                <div class="edit-field">
                    <label>名前 <span class="edit-required">*</span></label>
                    <input type="text" name="name" value="${window.escapeAttr(author.name)}" required>
                </div>
                <div class="edit-field">
                    <label>ヨミガナ</label>
                    <input type="text" name="transcription" value="${window.escapeAttr(author.transcription || "")}">
                </div>
                <div class="edit-field">
                    <label>NDL ID</label>
                    <input type="text" name="ndl_id" value="${window.escapeAttr(author.ndl_id || "")}">
                </div>
                <div class="edit-actions">
                    <button type="button" class="btn btn-md btn-ghost" data-action="back-list">一覧に戻る</button>
                    <button type="button" class="btn btn-md btn-outline-danger" data-action="delete-author" data-author-id="${author.id}">削除</button>
                    <button type="submit" class="btn btn-md btn-primary">保存</button>
                </div>
            </form>
            <h3>重複の統合</h3>
            <p>同じ人物の別表記にチェックを入れて統合すると、書籍・CD・曲の関連付けがこの ID:${author.id} にまとまります。元に戻せません。</p>
            <div class="edit-author-list">
                ${authors.filter((a) => a.id !== author.id).map((a) => `
                    <label class="edit-author-item">
                        <input type="checkbox" class="merge-dupe" value="${a.id}">
                        <span class="edit-author-info">
                            <span class="edit-author-name">${window.escapeHtml(a.name)}</span>
                            <span class="edit-author-meta">ID: ${a.id}${a.ndl_id ? ` NDL: ${window.escapeHtml(a.ndl_id)}` : ""}</span>
                        </span>
                    </label>`).join("")}
            </div>
            <div class="edit-actions">
                <button type="button" class="btn btn-md btn-primary" data-action="merge-authors" data-author-id="${author.id}">選択をこのアーティストに統合</button>
            </div>
        `;
    };

    const createAuthor = async () => {
        const nameEl = container.querySelector("#new-author-name");
        const transEl = container.querySelector("#new-author-transcription");
        const ndlEl = container.querySelector("#new-author-ndl-id");
        const name = nameEl ? nameEl.value.trim() : "";
        if (!name) return;
        try {
            const res = await scope.fetch("/api/authors", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    name,
                    transcription: transEl?.value.trim() || null,
                    ndl_id: ndlEl?.value.trim() || null,
                }),
            });
            if (res.ok && scope.isActive()) {
                services.library.invalidate(["authors"]);
                await loadAuthors(true);
                renderAuthorList();
            }
        } catch {}
    };

    const saveAuthor = async (form, authorId) => {
        const fd = new FormData(form);
        const body = {};
        for (const [key, val] of fd.entries()) {
            body[key] = val === "" ? null : val;
        }
        try {
            const res = await scope.fetch(`/api/authors/${authorId}`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
            });
            if (res.ok && scope.isActive()) {
                setDirty(false);
                services.library.invalidate(["authors", "books", "cds"]);
                await loadAuthors(true);
                renderAuthorEdit(authorId);
                services.notifications?.show({ type: "success", message: "アーティスト情報を保存しました。" });
            }
        } catch {}
    };

    const deleteAuthor = async (authorId) => {
        const author = authors.find((item) => item.id === authorId);
        if (!author) return;
        const ok = await window.showConfirm({
            message: `アーティスト「${author.name}」を削除しますか？\n書籍・CD・曲との関連付けも解除されます。`,
            okLabel: "削除",
        });
        if (!ok || !scope.isActive()) return;
        try {
            const res = await scope.fetch(`/api/authors/${authorId}`, { method: "DELETE" });
            if (res.ok && scope.isActive()) {
                setDirty(false);
                services.library.invalidate(["authors", "books", "cds"]);
                await loadAuthors(true);
                renderAuthorList();
            }
        } catch {}
    };

    const mergeAuthors = async (keepId) => {
        const checked = Array.from(container.querySelectorAll(".merge-dupe:checked"))
            .map((el) => parseInt(el.value, 10))
            .filter((n) => Number.isFinite(n));
        if (checked.length === 0) return;
        const ok = await window.showConfirm({
            message: `選択した ${checked.length} 件のアーティストを ID:${keepId} に統合しますか？\n元に戻せません。`,
            okLabel: "統合",
        });
        if (!ok || !scope.isActive()) return;
        try {
            const res = await scope.fetch("/api/authors/merge", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ keep_id: keepId, merge_ids: checked }),
            });
            if (res.ok && scope.isActive()) {
                setDirty(false);
                services.library.invalidate(["authors", "books", "cds"]);
                await loadAuthors(true);
                renderAuthorEdit(keepId);
            }
        } catch {}
    };

    scope.on(container, "input", (e) => {
        if (e.target.closest("#author-edit-form")) setDirty(true);
    });

    scope.on(container, "submit", (e) => {
        const form = e.target.closest("#author-edit-form");
        if (!form) return;
        e.preventDefault();
        const authorId = parseInt(form.dataset.authorId, 10);
        if (Number.isFinite(authorId)) void saveAuthor(form, authorId);
    });

    scope.on(container, "click", async (e) => {
        const btn = e.target.closest("[data-action]");
        if (!btn) return;
        const action = btn.dataset.action;
        if (action === "create-author") {
            void createAuthor();
        } else if (action === "edit-author") {
            const id = parseInt(btn.dataset.authorId, 10);
            if (Number.isFinite(id)) renderAuthorEdit(id);
        } else if (action === "back-list") {
            if (isDirty) {
                const ok = await window.showConfirm({ message: "未保存の変更があります。一覧に戻りますか？", okLabel: "戻る" });
                if (!ok) return;
            }
            renderAuthorList();
        } else if (action === "delete-author") {
            const id = parseInt(btn.dataset.authorId, 10);
            if (Number.isFinite(id)) void deleteAuthor(id);
        } else if (action === "merge-authors") {
            const id = parseInt(btn.dataset.authorId, 10);
            if (Number.isFinite(id)) void mergeAuthors(id);
        }
    });

    await loadAuthors();
    if (!scope.isActive()) {
        scope.dispose();
        return { dispose() {} };
    }

    const searchParams = new URLSearchParams(context.search || window.location.search);
    const editId = parseInt(searchParams.get("edit"), 10);
    if (Number.isFinite(editId)) {
        renderAuthorEdit(editId);
    } else {
        renderAuthorList({ updateUrl: false });
    }

    return {
        dispose() {
            setDirty(false);
            scope.dispose();
        },
    };
}
