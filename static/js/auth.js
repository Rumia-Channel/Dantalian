(function initializeAuth() {
    var AUTH_STORAGE_KEY = "dantalian_api_token";
    var authDialog = null;
    var authPromise = null;
    var resolveAuth = null;
    var authButton = document.getElementById("auth-open");
    var authSettings = document.getElementById("auth-settings");
    var originalFetch = window.fetch.bind(window);
    var authRequirementPromise = null;
    var AUTH_REQUIRED_CACHE_KEY = "dantalian_auth_required";
    var AUTH_REQUIRED_CACHE_TTL = 5 * 60 * 1000;
    // 完全オフラインでも SPA が起動できるよう、認証要件を localStorage に永続化する。
    var AUTH_REQUIRED_PERSIST_KEY = "dantalian_auth_required_v1";
    var AUTH_REQUIRED_PERSIST_TTL = 7 * 24 * 60 * 60 * 1000;

    function getAuthToken() {
        try {
            return (sessionStorage.getItem(AUTH_STORAGE_KEY) || "").trim();
        } catch {
            return "";
        }
    }

    function hasAuthCookie() {
        try {
            return String(document.cookie || "").split(";").some(function (part) {
                var pair = part.trim();
                return pair.indexOf("dantalian_api_token=") === 0 &&
                    pair.length > "dantalian_api_token=".length;
            });
        } catch {
            return false;
        }
    }

    function notifyAuthCleared() {
        if (typeof CustomEvent === "function" && typeof window.dispatchEvent === "function") {
            try { window.dispatchEvent(new CustomEvent("dantalian:auth-cleared")); } catch {}
        }
    }

    function setAuthCookie(token) {
        if (!token) return;
        try {
            var cookie = "dantalian_api_token=" + encodeURIComponent(token) +
                "; Max-Age=28800; Path=/; SameSite=Strict";
            if (window.location.protocol === "https:") cookie += "; Secure";
            document.cookie = cookie;
        } catch {}
    }

    function setAuthToken(token) {
        var previousToken = getAuthToken();
        var hadCookie = hasAuthCookie();
        try {
            sessionStorage.setItem(AUTH_STORAGE_KEY, token);
        } catch {}
        setAuthCookie(token);
        updateAuthButton();
        // 資格情報を置き換えたときだけ、以前の資格情報で取得したデータを破棄する。
        // 未認証状態からの初回ログインでは進行中の取得を無効化しない。
        if ((previousToken || hadCookie) && previousToken !== token) {
            notifyAuthCleared();
        }
    }

    function syncAuthCookie() {
        setAuthCookie(getAuthToken());
    }

    function clearAuthToken() {
        var hadCredential = Boolean(getAuthToken()) || hasAuthCookie();
        try {
            sessionStorage.removeItem(AUTH_STORAGE_KEY);
        } catch {}
        try {
            var cookie = "dantalian_api_token=; Max-Age=0; Path=/; SameSite=Strict";
            if (window.location.protocol === "https:") cookie += "; Secure";
            document.cookie = cookie;
        } catch {}
        updateAuthButton();
        if (hadCredential) {
            notifyAuthCleared();
        }
    }


    function updateAuthButton() {
        if (!authButton) return;
        authButton.textContent = getAuthToken() ? "認証設定" : "APIログイン";
    }

    function setAuthRequired(required) {
        if (authSettings) authSettings.classList.toggle("hidden", !required);
        if (!required) clearAuthToken();
        updateAuthButton();
    }

    function readCachedAuthRequirement() {
        try {
            var raw = sessionStorage.getItem(AUTH_REQUIRED_CACHE_KEY);
            if (!raw) return null;
            var cached = JSON.parse(raw);
            if (!cached || typeof cached.required !== "boolean") return null;
            if (Date.now() - cached.at > AUTH_REQUIRED_CACHE_TTL) return null;
            return cached.required;
        } catch {
            return null;
        }
    }

    function writeCachedAuthRequirement(required) {
        try {
            sessionStorage.setItem(AUTH_REQUIRED_CACHE_KEY, JSON.stringify({
                required: required,
                at: Date.now(),
            }));
        } catch {}
    }

    function clearCachedAuthRequirement() {
        try {
            sessionStorage.removeItem(AUTH_REQUIRED_CACHE_KEY);
        } catch {}
        try {
            localStorage.removeItem(AUTH_REQUIRED_PERSIST_KEY);
        } catch {}
    }

    // 永続化した認証要件 (TTL 7 日)。読み書きの失敗は握りつぶす。
    function readPersistedAuthRequirement() {
        try {
            var raw = localStorage.getItem(AUTH_REQUIRED_PERSIST_KEY);
            if (!raw) return null;
            var persisted = JSON.parse(raw);
            if (!persisted || typeof persisted.required !== "boolean") return null;
            if (typeof persisted.at !== "number" || Date.now() - persisted.at > AUTH_REQUIRED_PERSIST_TTL) return null;
            return persisted.required;
        } catch {
            return null;
        }
    }

    function persistAuthRequirement(required) {
        try {
            localStorage.setItem(AUTH_REQUIRED_PERSIST_KEY, JSON.stringify({
                required: required,
                at: Date.now(),
            }));
        } catch {}
    }

    function readAuthRequirement() {
        if (!authRequirementPromise) {
            // The mode rarely changes; cache it so every page does not pay an
            // extra /api/health round trip before its first data request.
            var cached = readCachedAuthRequirement();
            if (cached !== null) {
                setAuthRequired(cached);
                authRequirementPromise = Promise.resolve(cached);
                return authRequirementPromise;
            }
            authRequirementPromise = originalFetch("/api/health", {
                cache: "no-store",
                credentials: "same-origin",
            })
                .then(async function (response) {
                    var required;
                    if (!response.ok) {
                        required = response.status !== 404;
                    } else {
                        var body = await response.json().catch(function () { return null; });
                        required = !body || body.authentication_required !== false;
                    }
                    // 応答を受け取れたときだけ永続値を更新する。
                    persistAuthRequirement(required);
                    return required;
                })
                .catch(function () {
                    // network error のときだけ永続値へフォールバックする。
                    // 永続値が無ければ従来どおり required=true と見なす。
                    var persisted = readPersistedAuthRequirement();
                    return persisted === null ? true : persisted;
                })
                .then(function (required) {
                    writeCachedAuthRequirement(required);
                    setAuthRequired(required);
                    return required;
                });
        }
        return authRequirementPromise;
    }

    function createAuthDialog() {
        if (authDialog) return;
        authDialog = document.createElement("div");
        authDialog.id = "auth-dialog-overlay";
        authDialog.className = "auth-dialog-overlay hidden";
        authDialog.innerHTML =
            '<form class="auth-dialog" role="dialog" aria-modal="true" aria-labelledby="auth-dialog-title">' +
                '<h2 id="auth-dialog-title">Dantalian APIログイン</h2>' +
                '<p id="auth-dialog-message">APIを利用するにはAPIトークンが必要です。</p>' +
                '<label for="auth-dialog-token">APIトークン</label>' +
                '<input id="auth-dialog-token" type="password" autocomplete="current-password" required>' +
                '<div class="auth-dialog-actions">' +
                    '<button type="submit" class="btn btn-primary">ログイン</button>' +
                    '<button type="button" class="btn btn-ghost" id="auth-dialog-clear">認証情報を削除</button>' +
                '</div>' +
                '<small>トークンはこのタブのsessionStorageに保存され、音声・画像の取得用に同一origin cookieも設定されます。</small>' +
            '</form>';
        document.body.appendChild(authDialog);

        authDialog.querySelector("form").addEventListener("submit", function (event) {
            event.preventDefault();
            var input = document.getElementById("auth-dialog-token");
            var token = input.value.trim();
            if (!token) {
                input.setCustomValidity("APIトークンを入力してください");
                input.reportValidity();
                return;
            }
            input.setCustomValidity("");
            setAuthToken(token);
            authDialog.classList.add("hidden");
            if (resolveAuth) {
                var resolve = resolveAuth;
                resolveAuth = null;
                authPromise = null;
                resolve(token);
            }
        });

        authDialog.querySelector("#auth-dialog-clear").addEventListener("click", function () {
            clearAuthToken();
            authDialog.classList.add("hidden");
            window.location.reload();
        });
    }

    function showAuthDialog(message) {
        createAuthDialog();
        var messageEl = document.getElementById("auth-dialog-message");
        if (messageEl && message) messageEl.textContent = message;
        var input = document.getElementById("auth-dialog-token");
        if (input) {
            input.value = "";
            window.setTimeout(function () { input.focus(); }, 0);
        }
        authDialog.classList.remove("hidden");
    }

    function waitForToken() {
        var token = getAuthToken();
        if (token) return Promise.resolve(token);
        if (!authPromise) {
            authPromise = new Promise(function (resolve) {
                resolveAuth = resolve;
            });
            showAuthDialog();
        }
        return authPromise;
    }

    async function sendApiRequest(input, init) {
        var url = new URL(typeof input === "string" ? input : input.url || input.href, location.href);
        var method = String((init && init.method) || (input instanceof Request ? input.method : "GET")).toUpperCase();
        var options = Object.assign({}, init || {});
        if (method === "GET" && url.pathname.startsWith("/api/")) options.cache = "no-store";
        var response = await originalFetch(input, options);
        var changesData = ["books", "cds", "authors", "series", "grand-series", "labels",
            "storage-locations", "borrowers", "copies", "playlists", "dlsite", "settings"].some(function (name) {
                return url.pathname === "/api/" + name || url.pathname.startsWith("/api/" + name + "/");
            }) || url.pathname === "/api/uploads/covers/complete";
        if (response.ok && ["POST", "PUT", "PATCH", "DELETE"].includes(method) &&
            changesData && !url.pathname.includes("/audio/multipart")) {
            try {
                localStorage.setItem("dantalian_data_revision", Date.now() + "-" + Math.random().toString(36).slice(2));
            } catch {}
            if (typeof CustomEvent === "function" && typeof window.dispatchEvent === "function") {
                try {
                    window.dispatchEvent(new CustomEvent("dantalian:data-mutated", {
                        detail: { pathname: url.pathname, method: method },
                    }));
                } catch {}
            }
        }
        return response;
    }

    function protectedApiRequest(input) {
        var rawUrl = typeof input === "string"
            ? input
            : input instanceof URL
                ? input.href
                : input && input.url;
        if (!rawUrl) return false;
        try {
            var url = new URL(rawUrl, window.location.href);
            return url.origin === window.location.origin &&
                url.pathname !== "/api/health" &&
                (url.pathname.startsWith("/api/") ||
                    url.pathname.startsWith("/audio/") ||
                    url.pathname.startsWith("/images/") ||
                    url.pathname.startsWith("/epubs/"));
        } catch {
            return false;
        }
    }

    window.fetch = async function (input, init) {
        if (!protectedApiRequest(input)) {
            return originalFetch(input, init);
        }

        if (!await readAuthRequirement()) {
            return sendApiRequest(input, init);
        }

        var token = await waitForToken();
        var headers = new Headers(input instanceof Request ? input.headers : undefined);
        if (init && init.headers) {
            new Headers(init.headers).forEach(function (value, key) {
                headers.set(key, value);
            });
        }
        if (token && !headers.has("authorization")) {
            headers.set("Authorization", "Bearer " + token);
        }

        var requestInit = Object.assign({}, init || {}, { headers: headers });
        var response = await sendApiRequest(input, requestInit);
        if (response.status === 401 && token === getAuthToken()) {
            clearAuthToken();
            clearCachedAuthRequirement();
            authPromise = null;
            resolveAuth = null;
            showAuthDialog("APIトークンが無効です。正しいトークンを入力してください。");
        }
        return response;
    };

    if (authButton) {
        authButton.addEventListener("click", function () {
            showAuthDialog(getAuthToken()
                ? "現在の認証情報を変更できます。"
                : "APIを利用するにはAPIトークンが必要です。");
        });
    }
    syncAuthCookie();
    updateAuthButton();
})();
