// 端末判定とレイアウト状態の一元管理。
// <head> で同期的に評価し、初回描画前に <html> の data-* を確定する。
// 判定は OS・端末種別・入力方式・ビューポート・PWA 起動状態を独立させ、
// 端末種別だけを画面幅や DPR の単独条件から決めない。
//
// ブラウザの「デスクトップサイト」は UA / UA-CH を desktop 相当へ偽装する。
// そのため OS 文字列は証拠の一つに留め、物理画面の論理サイズ・タッチ能力・
// ポインター構成を組み合わせて端末種別を決める。それでも確証できない場合は
// unknown にし、レイアウトは従来どおり利用可能なビューポート幅へフォールバックする。
//
// 純粋関数 (collect/classify) とブラウザ適用部分を分け、worker/tests から
// Node.js で直接検証できるようにする。このファイルは classic script としても
// 読み込まれるため、トップレベルでは document に触れない。

(function initDeviceDetectionNamespace(root) {
    "use strict";

    const STORAGE_KEY = "dantalian_device_override";
    const OVERRIDE_VALUES = ["auto", "smartphone", "tablet", "desktop"];
    const OS_VALUES = ["android", "ios", "ipados", "windows", "macos", "linux", "chromeos", "unknown"];

    const MEDIA_QUERY_DEFINITIONS = Object.freeze({
        pointerCoarse: "(pointer: coarse)",
        pointerFine: "(pointer: fine)",
        anyPointerCoarse: "(any-pointer: coarse)",
        anyPointerFine: "(any-pointer: fine)",
        hoverHover: "(hover: hover)",
        hoverNone: "(hover: none)",
        anyHoverHover: "(any-hover: hover)",
        orientationPortrait: "(orientation: portrait)",
        displayStandalone: "(display-mode: standalone)",
        displayFullscreen: "(display-mode: fullscreen)",
        displayMinimalUi: "(display-mode: minimal-ui)",
        widthMax30rem: "(max-width: 30rem)",
        widthMax40rem: "(max-width: 40rem)",
        widthMax56rem: "(max-width: 56rem)",
        legacyWide: "(pointer: coarse) and (max-width: 40rem)",
        legacyLandscape: "(pointer: coarse) and (max-height: 30rem) and (max-width: 64rem)",
        displayBrowser: "(display-mode: browser)",
    });

    function lower(value) {
        return typeof value === "string" ? value.trim().toLowerCase() : "";
    }

    function finiteNumber(value) {
        return Number.isFinite(value) ? value : null;
    }

    function positiveNumber(value) {
        const number = finiteNumber(value);
        return number !== null && number > 0 ? number : null;
    }

    function largestPositive(...values) {
        const valid = values.map(positiveNumber).filter((value) => value !== null);
        return valid.length > 0 ? Math.max(...valid) : null;
    }

    function booleanOrNull(value) {
        return typeof value === "boolean" ? value : null;
    }

    function safeGet(fn, fallback = null) {
        try {
            const value = fn();
            return value === undefined ? fallback : value;
        } catch {
            return fallback;
        }
    }

    function mediaMatches(rootObject, query) {
        if (!rootObject || typeof rootObject.matchMedia !== "function") return null;
        return safeGet(() => Boolean(rootObject.matchMedia(query).matches), null);
    }

    function collectDeviceEnvironment(rootObject) {
        const win = rootObject && typeof rootObject === "object" ? rootObject : {};
        const nav = win.navigator && typeof win.navigator === "object" ? win.navigator : {};
        const scr = win.screen && typeof win.screen === "object" ? win.screen : {};
        const doc = win.document && typeof win.document === "object" ? win.document : {};
        const docEl = doc.documentElement && typeof doc.documentElement === "object" ? doc.documentElement : {};
        const visual = win.visualViewport && typeof win.visualViewport === "object" ? win.visualViewport : {};
        const userAgentData = nav.userAgentData && typeof nav.userAgentData === "object" ? nav.userAgentData : {};
        const orientation = scr.orientation && typeof scr.orientation === "object" ? scr.orientation : {};

        const media = {};
        for (const [key, query] of Object.entries(MEDIA_QUERY_DEFINITIONS)) {
            media[key] = mediaMatches(win, query);
        }

        return {
            userAgent: safeGet(() => nav.userAgent, ""),
            userAgentDataPlatform: safeGet(() => userAgentData.platform, ""),
            userAgentDataMobile: booleanOrNull(userAgentData.mobile),
            legacyPlatform: safeGet(() => nav.platform, ""),
            vendor: safeGet(() => nav.vendor, ""),
            maxTouchPoints: finiteNumber(nav.maxTouchPoints),
            screenWidth: positiveNumber(scr.width),
            screenHeight: positiveNumber(scr.height),
            availWidth: positiveNumber(scr.availWidth),
            availHeight: positiveNumber(scr.availHeight),
            orientationType: safeGet(() => orientation.type, ""),
            orientationAngle: finiteNumber(orientation.angle),
            viewportWidth: positiveNumber(win.innerWidth),
            viewportHeight: positiveNumber(win.innerHeight),
            documentWidth: positiveNumber(docEl.clientWidth),
            documentHeight: positiveNumber(docEl.clientHeight),
            bodyWidth: positiveNumber(safeGet(() => doc.body.clientWidth, null)),
            bodyHeight: positiveNumber(safeGet(() => doc.body.clientHeight, null)),
            visualViewportWidth: positiveNumber(visual.width),
            visualViewportHeight: positiveNumber(visual.height),
            visualViewportScale: positiveNumber(visual.scale),
            devicePixelRatio: positiveNumber(win.devicePixelRatio),
            iosStandalone: booleanOrNull(nav.standalone),
            media,
        };
    }

    function normalizeDeviceOverride(value) {
        const normalized = lower(value);
        return OVERRIDE_VALUES.includes(normalized) ? normalized : "auto";
    }

    function screenShape(env) {
        const width = positiveNumber(env.screenWidth);
        const height = positiveNumber(env.screenHeight);
        if (!width || !height) {
            return { shortest: null, longest: null, ratio: null, form: "unknown" };
        }
        const shortest = Math.min(width, height);
        const longest = Math.max(width, height);
        // 480px は従来の 30rem スマートフォン境界。481–840px は小型/中型
        // タブレットと開いた折りたたみ端末が集中する帯。境界だけで決めず、
        // OS・タッチ・ポインターの証拠と合成する。
        const form = shortest <= 480 ? "compact" : shortest <= 840 ? "medium" : "large";
        return { shortest, longest, ratio: longest / shortest, form };
    }

    function detectReportedOs(env, shape, touchCapable) {
        const ua = lower(env.userAgent);
        const uaPlatform = lower(env.userAgentDataPlatform);
        const legacyPlatform = lower(env.legacyPlatform);
        const platformText = `${uaPlatform} ${ua} ${legacyPlatform}`;
        const vendor = lower(env.vendor);
        const touchPoints = finiteNumber(env.maxTouchPoints) || 0;
        const macLike = platformText.includes("macintosh")
            || platformText.includes("mac os x")
            || uaPlatform === "macos"
            || legacyPlatform.includes("mac");
        const compactAppleTouch = shape.form === "compact"
            && vendor.includes("apple")
            && touchCapable;

        if (platformText.includes("android")) return "android";
        if (platformText.includes("iphone") || platformText.includes("ipod")) return "ios";
        if (platformText.includes("ipad")) return "ipados";
        // 近年の iPadOS は Macintosh 相当の UA を返す。画面が小さい Apple
        // デバイスは iPhone の desktop 表示、それ以外は iPadOS とみなす。
        if (macLike && touchPoints > 1) return compactAppleTouch ? "ios" : "ipados";
        if (/\b(cros|chrome os|chromeos)\b/.test(platformText)) return "chromeos";
        if (ua.includes("linux") || ua.includes("x11")) return "linux";
        if (platformText.includes("windows") || platformText.includes("win32") || platformText.includes("win64")) return "windows";
        if (macLike) return "macos";
        if (platformText.includes("linux") || platformText.includes("x11")) return "linux";
        return "unknown";
    }

    function classifyInput(env) {
        const media = env.media && typeof env.media === "object" ? env.media : {};
        const touchPoints = finiteNumber(env.maxTouchPoints) || 0;
        const touchCapable = touchPoints > 0 || media.pointerCoarse === true || media.anyPointerCoarse === true;
        const fineCapable = media.pointerFine === true || media.anyPointerFine === true;
        if (touchCapable && fineCapable) return { input: "hybrid", touchCapable, fineCapable };
        if (touchCapable) return { input: "touch", touchCapable, fineCapable };
        if (fineCapable) return { input: "mouse", touchCapable, fineCapable };
        return { input: "unknown", touchCapable, fineCapable };
    }

    function viewportMetrics(env) {
        // desktop-site 表示では documentElement.clientWidth が視覚幅しか返さないことがある。
        // innerWidth・レイアウト済み body・visualViewport を含めた最大値をレイアウト幅とする。
        const rawShape = screenShape(env);
        // 幅は body.clientWidth がレイアウト幅を保持する環境があるため採用する。
        // 一方 body.clientHeight は Dantalian のスクロールするページではコンテンツ高になり
        // viewport より大きくなる。body が documentElement / innerWidth より明確に広い
        // desktop-site 表示の変則環境でのみ、レイアウト済み body の高さも手掛かりに加える。
        const width = largestPositive(env.documentWidth, env.bodyWidth, env.viewportWidth, env.visualViewportWidth)
            || rawShape.shortest;
        const bodyWidth = positiveNumber(env.bodyWidth);
        const rootOrViewportWidth = Math.max(positiveNumber(env.documentWidth) || 0, positiveNumber(env.viewportWidth) || 0);
        const bodyCarriesLayout = bodyWidth !== null && bodyWidth > rootOrViewportWidth * 1.1;
        const height = largestPositive(
            env.documentHeight,
            bodyCarriesLayout ? env.bodyHeight : null,
            env.viewportHeight,
            env.visualViewportHeight,
        ) || rawShape.longest;
        let orientation = "unknown";
        if (width && height) orientation = width > height ? "landscape" : "portrait";
        else {
            const type = lower(env.orientationType);
            if (type.startsWith("landscape")) orientation = "landscape";
            else if (type.startsWith("portrait")) orientation = "portrait";
        }
        return { width, height, orientation, compact: Boolean(width && width <= 480) };
    }

    function displayModeOf(env) {
        const media = env.media && typeof env.media === "object" ? env.media : {};
        if (media.displayFullscreen === true) return "fullscreen";
        if (media.displayStandalone === true || env.iosStandalone === true) return "standalone";
        if (media.displayMinimalUi === true) return "minimal-ui";
        return media.displayBrowser ? "browser" : "unknown";
    }

    // 環境スナップショットを端末状態へ変換する純粋関数。
    function classifyDeviceEnvironment(environment, options = {}) {
        const env = environment && typeof environment === "object" ? environment : {};
        const media = env.media && typeof env.media === "object" ? env.media : {};
        const rawShape = screenShape(env);
        const inputInfo = classifyInput(env);
        const viewport = viewportMetrics(env);
        const displayMode = displayModeOf(env);
        const override = normalizeDeviceOverride(options.override);
        const ua = lower(env.userAgent);
        const mobileToken = /(^|[^a-z])mobile\b/.test(ua);
        const uaMobile = booleanOrNull(env.userAgentDataMobile);
        const mobile = uaMobile === true || mobileToken;
        const pointerCoarse = media.pointerCoarse === true;
        const pointerFine = media.pointerFine === true;
        const installed = displayMode === "standalone" || displayMode === "fullscreen"
            || displayMode === "minimal-ui" || env.iosStandalone === true;
        const dpr = positiveNumber(env.devicePixelRatio);
        // Android の desktop-site 表示や Edge 系 PWA は、画面情報に端末ピクセル数や
        // 仮想デスクトップ幅を返すことがある。レイアウト畳み込み前の情報で OS の
        // 手掛かりを確認し、phone と判断できる場合だけ screen.* を CSS px に正規化する。
        const preliminaryOs = detectReportedOs(env, rawShape, inputInfo.touchCapable);
        const mobileLike = ["android", "ios", "ipados"].includes(preliminaryOs) || mobile
            || (pointerCoarse && !pointerFine && dpr !== null && dpr >= 2.5);
        const rawScreenWidth = positiveNumber(env.screenWidth);
        const rawScreenHeight = positiveNumber(env.screenHeight);
        let screenWidth = rawScreenWidth;
        let screenHeight = rawScreenHeight;
        let screenNormalization = "css";
        const estimatedShortSide = rawShape.shortest && dpr ? rawShape.shortest / dpr : null;
        if (rawShape.shortest && rawShape.shortest >= 600 && inputInfo.touchCapable && dpr && dpr >= 1.5
            && mobileLike && estimatedShortSide !== null && estimatedShortSide >= 220 && estimatedShortSide < 600) {
            const layoutShort = viewport.width && viewport.height ? Math.min(viewport.width, viewport.height) : null;
            // レイアウト幅より大きい screen.* は、実端末ピクセルか仮想デスクトップ幅のどちらか。
            const rawIsInflated = Boolean(layoutShort) && rawShape.shortest > layoutShort * 1.1;
            const layoutIsAlreadyPhoneSized = Boolean(layoutShort) && layoutShort < 600;
            // DPR が高いのに 1000px 以上ある場合も、レイアウト幅まで端末ピクセルで埋まっている。
            const rawLooksLikeLargeDevicePixels = rawShape.shortest >= 1000 && dpr >= 2.5;
            // インストール済み PWA は仮想デスクトップ幅 (945〜980px 前後) を screen.* に返すことがある。
            const looksLikeInstalledVirtualScreen = installed && pointerCoarse && !pointerFine
                && dpr >= 2.5 && rawShape.shortest >= 900 && Boolean(layoutShort) && rawShape.shortest <= layoutShort * 1.1;
            if (rawIsInflated && layoutIsAlreadyPhoneSized) {
                // レイアウト幅が既に物理 phone 幅。二重に縮小せず、その幅へ比率を合わせる。
                const factor = layoutShort / rawShape.shortest;
                screenWidth = rawScreenWidth * factor;
                screenHeight = rawScreenHeight * factor;
                screenNormalization = "layout-viewport";
            } else if (rawIsInflated || rawLooksLikeLargeDevicePixels) {
                screenWidth = rawScreenWidth / dpr;
                screenHeight = rawScreenHeight / dpr;
                screenNormalization = "device-pixels";
            } else if (looksLikeInstalledVirtualScreen) {
                screenWidth = rawScreenWidth / dpr;
                screenHeight = rawScreenHeight / dpr;
                screenNormalization = "installed-virtual-screen";
            }
        }
        const shape = screenShape({ screenWidth, screenHeight });
        const reportedOs = detectReportedOs(env, shape, inputInfo.touchCapable);
        // 画面は CSS px。DPR・表示モード・主ポインターの変化では端末を切り替えない。
        const smallTouch = inputInfo.touchCapable && shape.shortest && shape.shortest < 600;
        let device = "unknown";
        let confidence = "low";
        const reasons = [];
        function detect(kind, certainty, reason) {
            device = kind;
            confidence = certainty;
            reasons.push(reason);
        }
        if (reportedOs === "ios" || reportedOs === "ipados") {
            detect(reportedOs === "ios" ? "smartphone" : "tablet", "high", reportedOs);
        } else if (reportedOs === "android") {
            if (mobile) detect("smartphone", "high", "Android + mobile UA/CH");
            else if (smallTouch) detect("smartphone", "medium", "Android + small touchscreen");
            else if (shape.shortest >= 600 || uaMobile === false)
                detect("tablet", "medium", "Android without mobile token + screen/CH");
        } else if (smallTouch || (mobile && inputInfo.touchCapable)) {
            detect("smartphone", "medium", smallTouch
                ? (installed ? "compact touch screen in installed display mode" : "small touchscreen")
                : "mobile hints + touch");
        } else if (["windows", "macos", "chromeos"].includes(reportedOs) && !mobile) {
            detect("desktop", "high", `${reportedOs} without mobile hints`);
        } else if (reportedOs === "linux" && (inputInfo.fineCapable || shape.form === "large")) {
            detect("desktop", "medium", "Linux + fine pointer or large display");
        }
        if (device === "unknown") reasons.push("insufficient evidence; use available width");
        // desktop 表示のモバイルブラウザは Linux/Windows 相当を名乗ることがある。
        // 確実な OS を再構成できない場合は誤った desktop OS 表示より unknown を公開し、
        // reportedOs は診断へ残す。
        let os = reportedOs;
        if ((reportedOs === "linux" || reportedOs === "macos" || reportedOs === "windows" || reportedOs === "chromeos")
            && device === "smartphone"
            && !lower(env.userAgent).includes("android")
            && !lower(env.userAgent).includes("iphone")
            && !lower(env.vendor).includes("apple")) {
            os = "unknown";
            reasons.push("os=unknown: desktop-site mode hides the mobile operating system");
        }

        const profile = override === "auto" ? device : override;
        const width = viewport.width;
        // 仮想幅を補正する場合、文字だけでなく全ブレークポイントも同じ幅で判定する。
        // 物理幅は現在の向きに合わせ、正規化後の画面短辺・長辺から求める。
        // screen.orientation が取れない環境ではレイアウト寸法で代用するが、
        // ソフトウェアキーボードで viewport 高さだけが短辺未満に縮んだ場合は
        // 横向きと誤認しない（desktop-site 表示の縦持ちを維持する）。
        const orientationType = lower(env.orientationType);
        let layoutLandscape = width && viewport.height ? width > viewport.height : false;
        if (orientationType.startsWith("landscape")) layoutLandscape = true;
        else if (orientationType.startsWith("portrait")) layoutLandscape = false;
        else if (layoutLandscape && rawShape.shortest && viewport.height < rawShape.shortest) layoutLandscape = false;
        const physicalLayoutWidth = shape.shortest ? (layoutLandscape ? shape.longest : shape.shortest) : null;
        const scaled = profile === "smartphone" && shape.shortest && shape.shortest < 600
            && physicalLayoutWidth && width > physicalLayoutWidth * 1.1;
        const uiScale = scaled ? Math.min(3, width / physicalLayoutWidth) : 1;
        const effectiveWidth = width && width / uiScale;
        const fits = (query, rem) => scaled || query == null
            ? effectiveWidth != null && effectiveWidth <= rem * 16
            : query;
        const compact = fits(media.widthMax30rem, 30);
        const narrow = fits(media.widthMax40rem, 40);
        const constrained = fits(media.widthMax56rem, 56);
        const mobileLayout = profile === "smartphone" || (override !== "desktop" &&
            (compact || (profile === "unknown" && (media.legacyWide || media.legacyLandscape))));
        const layoutOrientation = viewport.orientation;

        return {
            os: OS_VALUES.includes(os) ? os : "unknown",
            reportedOs: OS_VALUES.includes(reportedOs) ? reportedOs : "unknown",
            device,
            orientation: layoutOrientation,
            uiScale,
            input: inputInfo.input,
            displayMode,
            layout: `${mobileLayout ? "mobile" : "desktop"}-${layoutOrientation}`,
            confidence,
            reasons,
            override,
            screenNormalization,
            screenShortest: shape.shortest,
            rawScreenShortest: rawShape.shortest,
            layoutWidth: width,
            physicalLayoutWidth,
            evidence: {
                effectiveWidth,
                narrow,
                constrained,
                compact: compact || (profile === "smartphone" && shape.form === "compact"),
                formFactor: shape.form,
                shortestScreenSide: shape.shortest,
                longestScreenSide: shape.longest,
                screenAspectRatio: shape.ratio,
                compactViewport: viewport.compact,
                touchCapable: inputInfo.touchCapable,
                fineCapable: inputInfo.fineCapable,
            },
        };
    }

    function readStoredOverride(rootObject) {
        return safeGet(() => normalizeDeviceOverride(rootObject.localStorage.getItem(STORAGE_KEY)), "auto");
    }

    function writeStoredOverride(rootObject, value) {
        const normalized = normalizeDeviceOverride(value);
        safeGet(() => {
            if (normalized === "auto") rootObject.localStorage.removeItem(STORAGE_KEY);
            else rootObject.localStorage.setItem(STORAGE_KEY, normalized);
        });
        return normalized;
    }

    function applyStateToDocument(documentObject, state) {
        const rootElement = documentObject && documentObject.documentElement;
        if (!rootElement || !state) return;
        rootElement.dataset.os = state.os;
        rootElement.dataset.device = state.device;
        rootElement.dataset.orientation = state.orientation;
        rootElement.dataset.input = state.input;
        rootElement.dataset.displayMode = state.displayMode;
        rootElement.dataset.layout = state.layout;
        rootElement.dataset.screenForm = state.evidence?.formFactor || "unknown";
        rootElement.dataset.deviceConfidence = state.confidence;
        rootElement.dataset.deviceOverrideState = state.override;
        rootElement.dataset.constrained = String(state.evidence.constrained);
        rootElement.dataset.narrow = String(state.evidence.narrow);
        rootElement.dataset.compact = String(state.evidence.compact);
        if (state.uiScale > 1) rootElement.style.setProperty("--phone-font-size", `${state.uiScale * 100}%`);
        else rootElement.style.removeProperty("--phone-font-size");
        rootElement.dataset.touchUi = state.input === "touch" || state.input === "hybrid" ? "true" : "false";
    }

    function syncOverrideControls(documentObject, override) {
        if (!documentObject || typeof documentObject.querySelectorAll !== "function") return;
        documentObject.querySelectorAll(".device-override-btn[data-device-override]").forEach((button) => {
            const active = button.dataset.deviceOverride === override;
            button.classList.toggle("active", active);
            button.setAttribute("aria-pressed", String(active));
        });
    }

    function createDeviceController(rootObject) {
        let environment = null;
        let state = null;
        let scheduled = false;

        function refresh(reason = "refresh") {
            environment = collectDeviceEnvironment(rootObject);
            const previous = state;
            state = classifyDeviceEnvironment(environment, { override: readStoredOverride(rootObject) });
            state.refreshReason = reason;
            if (!previous || ["os", "device", "orientation", "layout", "input", "displayMode", "override", "confidence", "uiScale"]
                .some(key => previous[key] !== state[key]) || previous.evidence.compact !== state.evidence.compact
                || previous.evidence.narrow !== state.evidence.narrow
                || previous.evidence.constrained !== state.evidence.constrained
                || previous.evidence.formFactor !== state.evidence.formFactor) {
                applyStateToDocument(rootObject.document, state);
                syncOverrideControls(rootObject.document, state.override);
            }
            return state;
        }

        function scheduleRefresh(reason) {
            if (scheduled) return;
            scheduled = true;
            const run = () => {
                scheduled = false;
                refresh(reason);
            };
            if (typeof rootObject.requestAnimationFrame === "function") rootObject.requestAnimationFrame(run);
            else if (typeof rootObject.setTimeout === "function") rootObject.setTimeout(run, 80);
            else run();
        }

        function installObservers() {
            if (typeof rootObject.addEventListener === "function") {
                rootObject.addEventListener("resize", () => scheduleRefresh("resize"), { passive: true });
                rootObject.addEventListener("pageshow", () => scheduleRefresh("pageshow"), { passive: true });
            }
            const documentObject = rootObject.document;
            if (documentObject && typeof documentObject.addEventListener === "function") {
                documentObject.addEventListener("visibilitychange", () => {
                    if (documentObject.visibilityState === "visible") scheduleRefresh("visibilitychange");
                }, { passive: true });
            }
            const visual = rootObject.visualViewport;
            if (visual && typeof visual.addEventListener === "function") {
                visual.addEventListener("resize", () => scheduleRefresh("visual-viewport-resize"), { passive: true });
            }
            const orientation = rootObject.screen && rootObject.screen.orientation;
            if (orientation && typeof orientation.addEventListener === "function") {
                orientation.addEventListener("change", () => scheduleRefresh("orientationchange"));
            }
            if (typeof rootObject.matchMedia === "function") {
                for (const query of Object.values(MEDIA_QUERY_DEFINITIONS)) {
                    const list = safeGet(() => rootObject.matchMedia(query));
                    if (!list) continue;
                    const listener = () => scheduleRefresh(`media:${query}`);
                    if (typeof list.addEventListener === "function") list.addEventListener("change", listener);
                    else if (typeof list.addListener === "function") list.addListener(listener);
                }
            }
        }

        function diagnosticTable() {
            const documentObject = rootObject.document || {};
            const docEl = documentObject.documentElement || {};
            const table = {
                userAgent: environment?.userAgent || "",
                platform: environment?.userAgentDataPlatform || environment?.legacyPlatform || "",
                mobile: environment?.userAgentDataMobile,
                screenWidth: environment?.screenWidth,
                screenHeight: environment?.screenHeight,
                availWidth: environment?.availWidth,
                availHeight: environment?.availHeight,
                viewportWidth: environment?.viewportWidth,
                viewportHeight: environment?.viewportHeight,
                documentWidth: environment?.documentWidth,
                documentHeight: environment?.documentHeight,
                visualViewportWidth: environment?.visualViewportWidth,
                visualViewportHeight: environment?.visualViewportHeight,
                visualViewportScale: environment?.visualViewportScale,
                devicePixelRatio: environment?.devicePixelRatio,
                touchPoints: environment?.maxTouchPoints,
                coarse: environment?.media?.pointerCoarse,
                fine: environment?.media?.pointerFine,
                anyCoarse: environment?.media?.anyPointerCoarse,
                anyFine: environment?.media?.anyPointerFine,
                hover: environment?.media?.hoverHover,
                anyHover: environment?.media?.anyHoverHover,
                portrait: environment?.media?.orientationPortrait,
                standalone: environment?.media?.displayStandalone,
                fullscreen: environment?.media?.displayFullscreen,
                iosStandalone: environment?.iosStandalone,
                viewportMeta: documentObject.querySelector?.('meta[name="viewport"]')?.content || null,
                detectedOS: docEl.dataset?.os,
                detectedDevice: docEl.dataset?.device,
                detectedOrientation: docEl.dataset?.orientation,
                detectedInput: docEl.dataset?.input,
                detectedLayout: docEl.dataset?.layout,
                screenForm: docEl.dataset?.screenForm,
                confidence: state?.confidence,
                reasons: state?.reasons?.join("; "),
            };
            if (rootObject.console && typeof rootObject.console.table === "function") rootObject.console.table(table);
            else if (rootObject.console && typeof rootObject.console.log === "function") rootObject.console.log(table);
            return table;
        }

        async function collectDiagnostics() {
            const documentObject = rootObject.document || {};
            const nav = safeGet(() => documentObject.querySelector("nav"));
            const navStyle = nav && typeof rootObject.getComputedStyle === "function"
                ? rootObject.getComputedStyle(nav)
                : null;
            const rootStyle = documentObject.documentElement && typeof rootObject.getComputedStyle === "function"
                ? rootObject.getComputedStyle(documentObject.documentElement)
                : null;
            const app = safeGet(() => documentObject.querySelector("#app"));
            const appStyle = app && typeof rootObject.getComputedStyle === "function"
                ? rootObject.getComputedStyle(app)
                : null;

            const serviceWorker = { supported: Boolean(rootObject.navigator?.serviceWorker) };
            if (serviceWorker.supported) {
                serviceWorker.controller = Boolean(rootObject.navigator.serviceWorker.controller);
                try {
                    const registration = await rootObject.navigator.serviceWorker.getRegistration();
                    serviceWorker.registration = registration ? {
                        scope: registration.scope,
                        active: registration.active?.state || null,
                        waiting: registration.waiting?.state || null,
                        installing: registration.installing?.state || null,
                    } : null;
                } catch (error) {
                    serviceWorker.error = error && error.message ? error.message : String(error);
                }
            }

            return {
                generatedAt: new Date().toISOString(),
                detection: state,
                environment,
                mediaQueries: environment?.media || {},
                viewportMeta: documentObject.querySelector?.('meta[name="viewport"]')?.content || null,
                assetVersion: rootObject.DANTALIAN_ASSET_CACHE_KEY || rootObject.DANTALIAN_ASSET_VERSION || null,
                serviceWorker,
                computed: {
                    navigation: navStyle ? {
                        position: navStyle.position,
                        bottom: navStyle.bottom,
                        left: navStyle.left,
                        right: navStyle.right,
                        zIndex: navStyle.zIndex,
                        display: navStyle.display,
                    } : null,
                    bottomNavHeight: rootStyle ? rootStyle.getPropertyValue("--bottom-nav-h").trim() || null : null,
                    appPaddingBottom: appStyle ? appStyle.paddingBottom : null,
                },
            };
        }

        refresh("initial");
        installObservers();

        return {
            refresh,
            getState: () => state,
            getEnvironment: () => environment,
            get override() { return state?.override || readStoredOverride(rootObject); },
            setOverride(value) {
                const normalized = writeStoredOverride(rootObject, value);
                refresh("manual-override");
                return normalized;
            },
            syncControls() {
                syncOverrideControls(rootObject.document, state?.override || "auto");
            },
            classify: classifyDeviceEnvironment,
            collectEnvironment: collectDeviceEnvironment,
            collectDiagnostics,
            diagnosticTable,
            logTable: diagnosticTable,
            STORAGE_KEY,
        };
    }

    if (root && root.document && root.document.documentElement && !root.DantalianDevice) {
        root.DantalianDevice = createDeviceController(root);
    }

    if (typeof module !== "undefined" && module && module.exports) {
        module.exports = {
            collectDeviceEnvironment,
            classifyDeviceEnvironment,
            normalizeDeviceOverride,
            MEDIA_QUERY_DEFINITIONS,
            STORAGE_KEY,
        };
    }
}(typeof globalThis !== "undefined" ? globalThis : (typeof self !== "undefined" ? self : this)));
