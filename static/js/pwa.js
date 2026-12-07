// PWA: Service Worker 登録と非破壊的な更新通知。
// 再生中のアプリを強制リロードしないため、新しい SW が待機状態になっても
// ユーザーが更新を選ぶまで skipWaiting / reload を行わない。

(function initPwaRegistration() {
    if (!("serviceWorker" in navigator)) return;

    var userRequestedReload = false;
    var updateNotified = false;

    function notifyUpdateAvailable(registration) {
        if (!registration || !registration.waiting || updateNotified) return;
        updateNotified = true;
        var applyUpdate = function () {
            userRequestedReload = true;
            try {
                if (registration.waiting) {
                    registration.waiting.postMessage({ type: "SKIP_WAITING" });
                } else {
                    window.location.reload();
                }
            } catch {
                window.location.reload();
            }
        };
        window.DantalianPwaUpdate = { applyUpdate: applyUpdate, waiting: true };
        if (typeof CustomEvent === "function") {
            window.dispatchEvent(new CustomEvent("dantalian:sw-update-available", {
                detail: { applyUpdate: applyUpdate },
            }));
        }
    }

    function watchRegistration(registration) {
        if (!registration) return;
        if (registration.waiting && navigator.serviceWorker.controller) {
            notifyUpdateAvailable(registration);
        }
        registration.addEventListener("updatefound", function () {
            var installing = registration.installing;
            if (!installing) return;
            installing.addEventListener("statechange", function () {
                if (installing.state === "installed" && navigator.serviceWorker.controller) {
                    notifyUpdateAvailable(registration);
                }
            });
        });
    }

    navigator.serviceWorker.addEventListener("controllerchange", function () {
        if (userRequestedReload) {
            userRequestedReload = false;
            window.location.reload();
        }
    });

    window.addEventListener("load", function () {
        navigator.serviceWorker.register("/sw.js").then(watchRegistration).catch(function () {});
    });
})();
