// Dantalian Persistent App Shell ブートストラップ。
// トップレベル HTML ドキュメントのライフタイム中 1 度だけ起動し、
// AudioRuntime・グローバル Player UI・共有サービス・ReaderController・SpaRouter を永続管理する。

import { importModule } from "./assets.js";
import { SpaRouter } from "./router.js";
import { libraryStore, settingsStore, uploadService, notificationService } from "./store.js";
import { ReaderController } from "../reader/controller.js";

const ROUTE_MODULE_PATHS = Object.freeze({
    catalogue: "/js/pages/catalogue.js",
    music: "/js/pages/music.js",
    authors: "/js/pages/authors.js",
    register: "/js/pages/register.js",
    edit: "/js/pages/edit.js",
    manage: "/js/pages/manage.js",
    licenses: "/js/pages/licenses.js",
});

function renderNotifications(container, notifications, uploads, actionHandlers) {
    if (!container) return;
    container.innerHTML = "";

    const activeUploads = uploads ? uploads.getJobs({ active: true }) : [];
    for (const job of activeUploads) {
        const el = document.createElement("div");
        el.className = "app-notice";
        el.setAttribute("role", "status");
        const pct = Number.isFinite(job.progress) && job.progress > 0
            ? ` (${Math.round(job.progress * 100)}%)`
            : "";
        const text = document.createElement("span");
        text.className = "app-notice-text";
        text.textContent = `アップロード中: ${job.label || "ファイル"}${pct}`;
        el.appendChild(text);
        container.appendChild(el);
    }

    for (const item of notifications.getAll()) {
        const el = document.createElement("div");
        el.className = `app-notice app-notice--${item.type || "info"}`;
        el.setAttribute("role", item.type === "error" ? "alert" : "status");
        const text = document.createElement("span");
        text.className = "app-notice-text";
        text.textContent = item.message;
        el.appendChild(text);

        const actions = document.createElement("div");
        actions.className = "app-notice-actions";
        const handler = actionHandlers.get(item.id);
        if (item.action?.label && typeof handler === "function") {
            const actionBtn = document.createElement("button");
            actionBtn.type = "button";
            actionBtn.className = "btn btn-xs btn-primary";
            actionBtn.textContent = item.action.label;
            actionBtn.addEventListener("click", () => handler());
            actions.appendChild(actionBtn);
        }
        if (item.dismissible !== false) {
            const closeBtn = document.createElement("button");
            closeBtn.type = "button";
            closeBtn.className = "btn btn-xs btn-ghost";
            closeBtn.setAttribute("aria-label", "閉じる");
            closeBtn.textContent = "閉じる";
            closeBtn.addEventListener("click", () => {
                actionHandlers.delete(item.id);
                notifications.dismiss(item.id);
            });
            actions.appendChild(closeBtn);
        }
        el.appendChild(actions);
        container.appendChild(el);
    }
}

export function bootstrapApp() {
    if (window.DantalianApp && window.DantalianApp.booted) {
        return window.DantalianApp;
    }

    window.DANTALIAN_SPA = true;
    const outlet = document.getElementById("route-outlet");
    const playerRoot = document.getElementById("music-player-root");
    const notificationsEl = document.getElementById("app-notifications");
    if (!outlet) return null;

    // 1. 永続 Audio Runtime & グローバル Player UI（画面遷移で破棄しない）
    const audioRuntime = typeof window.getAudioRuntime === "function"
        ? window.getAudioRuntime()
        : null;
    if (audioRuntime && typeof audioRuntime.refreshDataSaverPolicy === "function") {
        void audioRuntime.refreshDataSaverPolicy();
    }
    const playerUI = playerRoot && typeof window.createPlayerUI === "function"
        ? window.createPlayerUI(playerRoot, { runtime: audioRuntime })
        : null;
    if (playerUI) {
        window.musicPlayer = playerUI;
    }

    // 2. 共有サービス（シングルトンを全画面で共有）
    const library = libraryStore;
    const settings = settingsStore;
    const uploads = uploadService;
    const notifications = notificationService;
    const reader = new ReaderController();
    const actionHandlers = new Map();

    const showActionNotice = (options, onAction) => {
        const created = notifications.show(options);
        if (typeof onAction === "function") {
            actionHandlers.set(created.id, onAction);
        }
        return created;
    };

    const syncNotices = () => renderNotifications(notificationsEl, notifications, uploads, actionHandlers);
    notifications.subscribe(syncNotices);
    uploads.subscribe(syncNotices);

    // 3. アップロード継続中はタブ終了時のみ警告（SPA 内の画面遷移は止めない）
    window.addEventListener("beforeunload", (event) => {
        if (!uploads.hasActiveUploads()) return;
        event.preventDefault();
        event.returnValue = "";
    });

    // 4. Service Worker 更新通知（再生中は無条件リロードせずユーザー承認で適用）
    const showSwUpdateBanner = (applyUpdate) => {
        const playing = Boolean(audioRuntime?.engine?.isPlaying);
        showActionNotice(
            {
                id: "sw-update",
                type: "info",
                message: playing
                    ? "新しいバージョンが利用可能です（再生が途切れないタイミングで更新できます）。"
                    : "新しいバージョンが利用可能です。",
                action: { label: "更新する" },
                timeoutMs: 0,
            },
            () => {
                actionHandlers.delete("sw-update");
                notifications.dismiss("sw-update");
                if (typeof applyUpdate === "function") applyUpdate();
            },
        );
    };
    window.addEventListener("dantalian:sw-update-available", (event) => {
        showSwUpdateBanner(event?.detail?.applyUpdate);
    });
    if (window.DantalianPwaUpdate?.waiting) {
        showSwUpdateBanner(window.DantalianPwaUpdate.applyUpdate);
    }

    // 5. ルーター初期化と遅延ページモジュール読み込み
    let lastRecordedPath = window.location.pathname + window.location.search;
    const services = {
        library,
        settings,
        uploads,
        notifications,
        showActionNotice,
        reader,
        audioRuntime,
        playerUI,
        getControlsSlot: () => document.getElementById("route-controls-slot"),
    };

    const router = new SpaRouter({
        outlet,
        navSelector: "#dantalian-header nav a[data-nav]",
        load: async ({ view }) => {
            const modulePath = ROUTE_MODULE_PATHS[view];
            if (!modulePath) throw new Error(`不明な画面モジュール: ${view}`);
            const mod = await importModule(modulePath);
            return {
                page: [{
                    url: modulePath,
                    namespace: {
                        mount: (root, context) => mod.mount(root, { ...context, services }),
                    },
                }],
            };
        },
        onNavigate: (info) => {
            if (typeof window.updateHeaderActiveNav === "function" && info?.nav) {
                window.updateHeaderActiveNav(info.nav);
            }
            const nextPath = (info?.path || window.location.pathname) + window.location.search;
            if (audioRuntime && typeof audioRuntime.recordRouteChange === "function" && nextPath !== lastRecordedPath) {
                audioRuntime.recordRouteChange(lastRecordedPath, nextPath);
            }
            lastRecordedPath = nextPath;
        },
    });

    services.router = router;
    const app = {
        booted: true,
        router,
        services,
        audioRuntime,
        playerUI,
        library,
        settings,
        uploads,
        notifications,
        reader,
    };
    window.DantalianApp = app;

    router.start();
    const initialTarget = window.location.pathname + window.location.search + window.location.hash;
    void router.navigate(initialTarget, { history: "replace", revalidate: true });
    return app;
}

if (typeof document !== "undefined" && document.getElementById("route-outlet")) {
    bootstrapApp();
}
