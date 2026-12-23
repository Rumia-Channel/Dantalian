import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const {
    collectDeviceEnvironment,
    classifyDeviceEnvironment,
    normalizeDeviceOverride,
} = require("../../static/js/core/device.js");

function media(overrides = {}) {
    return {
        pointerCoarse: false,
        pointerFine: false,
        anyPointerCoarse: false,
        anyPointerFine: false,
        hoverHover: false,
        hoverNone: false,
        anyHoverHover: false,
        orientationPortrait: true,
        displayStandalone: false,
        displayFullscreen: false,
        displayMinimalUi: false,
        widthMax30rem: false,
        widthMax40rem: false,
        widthMax56rem: false,
        deviceWidthMax30rem: false,
        deviceHeightMax30rem: false,
        ...overrides,
    };
}

function environment(overrides = {}) {
    return {
        userAgent: "",
        userAgentDataPlatform: "",
        userAgentDataMobile: null,
        legacyPlatform: "",
        vendor: "",
        maxTouchPoints: 0,
        screenWidth: null,
        screenHeight: null,
        availWidth: null,
        availHeight: null,
        orientationType: "",
        orientationAngle: null,
        viewportWidth: null,
        viewportHeight: null,
        documentWidth: null,
        documentHeight: null,
        bodyWidth: null,
        bodyHeight: null,
        visualViewportWidth: null,
        visualViewportHeight: null,
        visualViewportScale: null,
        devicePixelRatio: 1,
        iosStandalone: null,
        media: media(),
        ...overrides,
    };
}

function touchScreen({ width, height, viewportWidth = width, viewportHeight = height, dpr = 3, pointerFine = false, anyFine = false } = {}) {
    return environment({
        maxTouchPoints: 5,
        screenWidth: width,
        screenHeight: height,
        viewportWidth,
        viewportHeight,
        devicePixelRatio: dpr,
        media: media({
            pointerCoarse: true,
            anyPointerCoarse: true,
            pointerFine,
            anyPointerFine: anyFine || pointerFine,
            hoverNone: true,
            orientationPortrait: viewportHeight >= viewportWidth,
        }),
    });
}

const ANDROID_PHONE_UA = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";
const ANDROID_TABLET_UA = "Mozilla/5.0 (Linux; Android 15; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const DESKTOP_CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const DESKTOP_MODE_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const IPAD_DESKTOP_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const EDGE_ANDROID_UA = "Mozilla/5.0 (Linux; Android 16; SM-S947B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36 EdgA/140.0.0.0";
const EDGE_DESKTOP_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0";

function near(actual, expected, tolerance, label) {
    assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: ${actual} vs ${expected} (tolerance ${tolerance})`);
}

function androidPhone(overrides = {}) {
    return touchScreen({
        width: 412,
        height: 915,
        ...overrides,
    });
}

test("Android smartphone portrait is a smartphone with mobile portrait layout", () => {
    const result = classifyDeviceEnvironment({
        ...androidPhone(),
        userAgent: ANDROID_PHONE_UA,
        userAgentDataPlatform: "Android",
        userAgentDataMobile: true,
    });
    assert.equal(result.device, "smartphone");
    assert.equal(result.os, "android");
    assert.equal(result.input, "touch");
    assert.equal(result.layout, "mobile-portrait");
    assert.equal(result.confidence, "high");
});

test("Android smartphone landscape remains a smartphone with mobile landscape layout", () => {
    const result = classifyDeviceEnvironment({
        ...androidPhone({ viewportWidth: 915, viewportHeight: 412 }),
        userAgent: ANDROID_PHONE_UA,
        userAgentDataPlatform: "Android",
        userAgentDataMobile: true,
    });
    assert.equal(result.device, "smartphone");
    assert.equal(result.orientation, "landscape");
    assert.equal(result.layout, "mobile-landscape");
});

test("Android desktop-site mode is still classified as smartphone from compact touch hardware", () => {
    const result = classifyDeviceEnvironment({
        ...androidPhone({ viewportWidth: 980, viewportHeight: 1600 }),
        userAgent: DESKTOP_MODE_UA,
        userAgentDataPlatform: "Linux",
        userAgentDataMobile: false,
        legacyPlatform: "Linux x86_64",
    });
    assert.equal(result.device, "smartphone");
    assert.equal(result.os, "unknown");
    assert.equal(result.reportedOs, "linux");
    assert.equal(result.layout, "mobile-portrait");
});

test("iPhone portrait and landscape keep smartphone classification", () => {
    const base = {
        ...touchScreen({ width: 393, height: 852 }),
        userAgent: IPHONE_UA,
        vendor: "Apple Computer, Inc.",
    };
    assert.equal(classifyDeviceEnvironment(base).device, "smartphone");
    const landscape = classifyDeviceEnvironment({
        ...base,
        viewportWidth: 852,
        viewportHeight: 393,
        media: media({ pointerCoarse: true, anyPointerCoarse: true, hoverNone: true, orientationPortrait: false }),
    });
    assert.equal(landscape.device, "smartphone");
    assert.equal(landscape.layout, "mobile-landscape");
});

test("iPhone desktop-site mode uses compact Apple touch evidence", () => {
    const result = classifyDeviceEnvironment({
        ...touchScreen({ width: 393, height: 852, viewportWidth: 980, viewportHeight: 1600 }),
        userAgent: IPAD_DESKTOP_UA,
        vendor: "Apple Computer, Inc.",
        legacyPlatform: "MacIntel",
    });
    assert.equal(result.device, "smartphone");
    assert.equal(result.os, "ios");
    assert.equal(result.layout, "mobile-portrait");
});

test("a mouse-connected smartphone remains a smartphone and becomes hybrid input", () => {
    const result = classifyDeviceEnvironment({
        ...androidPhone({ pointerFine: true, anyFine: true }),
        userAgent: ANDROID_PHONE_UA,
        userAgentDataPlatform: "Android",
        userAgentDataMobile: true,
    });
    assert.equal(result.device, "smartphone");
    assert.equal(result.input, "hybrid");
});

test("Android tablet is classified as tablet rather than desktop", () => {
    const result = classifyDeviceEnvironment({
        ...touchScreen({ width: 800, height: 1280, dpr: 2 }),
        userAgent: ANDROID_TABLET_UA,
        userAgentDataPlatform: "Android",
        userAgentDataMobile: false,
    });
    assert.equal(result.device, "tablet");
    assert.equal(result.os, "android");
    assert.equal(result.layout, "desktop-portrait");
});

test("iPadOS desktop-class UA is classified as tablet", () => {
    const result = classifyDeviceEnvironment({
        ...touchScreen({ width: 820, height: 1180, dpr: 2 }),
        userAgent: IPAD_DESKTOP_UA,
        vendor: "Apple Computer, Inc.",
        legacyPlatform: "MacIntel",
    });
    assert.equal(result.device, "tablet");
    assert.equal(result.os, "ipados");
});

test("Windows landscape monitor is desktop", () => {
    const result = classifyDeviceEnvironment(environment({
        userAgent: DESKTOP_CHROME_UA,
        userAgentDataPlatform: "Windows",
        userAgentDataMobile: false,
        legacyPlatform: "Win32",
        screenWidth: 1920,
        screenHeight: 1080,
        viewportWidth: 1920,
        viewportHeight: 980,
        media: media({ pointerFine: true, anyPointerFine: true, hoverHover: true, anyHoverHover: true }),
    }));
    assert.equal(result.device, "desktop");
    assert.equal(result.os, "windows");
    assert.equal(result.layout, "desktop-landscape");
});

test("Windows portrait monitor remains desktop portrait", () => {
    const result = classifyDeviceEnvironment(environment({
        userAgent: DESKTOP_CHROME_UA,
        userAgentDataPlatform: "Windows",
        userAgentDataMobile: false,
        legacyPlatform: "Win32",
        screenWidth: 1080,
        screenHeight: 1920,
        viewportWidth: 1080,
        viewportHeight: 1880,
        media: media({ pointerFine: true, anyPointerFine: true, hoverHover: true, anyHoverHover: true }),
    }));
    assert.equal(result.device, "desktop");
    assert.equal(result.layout, "desktop-portrait");
});

test("high-DPI Windows PC is not classified by density", () => {
    const result = classifyDeviceEnvironment(environment({
        userAgent: DESKTOP_CHROME_UA,
        userAgentDataPlatform: "Windows",
        userAgentDataMobile: false,
        legacyPlatform: "Win32",
        screenWidth: 2560,
        screenHeight: 1440,
        viewportWidth: 2560,
        viewportHeight: 1320,
        devicePixelRatio: 2,
        media: media({ pointerFine: true, anyPointerFine: true }),
    }));
    assert.equal(result.device, "desktop");
});

test("touch-capable Windows PC remains desktop", () => {
    const result = classifyDeviceEnvironment(environment({
        userAgent: DESKTOP_CHROME_UA,
        userAgentDataPlatform: "Windows",
        userAgentDataMobile: false,
        legacyPlatform: "Win32",
        maxTouchPoints: 10,
        screenWidth: 1920,
        screenHeight: 1080,
        viewportWidth: 1920,
        viewportHeight: 980,
        media: media({ pointerFine: true, anyPointerFine: true, anyPointerCoarse: true, hoverHover: true }),
    }));
    assert.equal(result.device, "desktop");
    assert.equal(result.input, "hybrid");
});

test("narrow desktop browser window keeps desktop device but uses compact mobile layout", () => {
    const result = classifyDeviceEnvironment(environment({
        userAgent: DESKTOP_CHROME_UA,
        userAgentDataPlatform: "Windows",
        userAgentDataMobile: false,
        legacyPlatform: "Win32",
        screenWidth: 1920,
        screenHeight: 1080,
        viewportWidth: 420,
        viewportHeight: 900,
        media: media({ pointerFine: true, anyPointerFine: true, widthMax30rem: true, widthMax40rem: true, widthMax56rem: true }),
    }));
    assert.equal(result.device, "desktop");
    assert.equal(result.layout, "mobile-portrait");
});

test("standalone launch does not change desktop or smartphone device classification", () => {
    const standaloneMedia = { displayStandalone: true };
    const desktop = classifyDeviceEnvironment(environment({
        userAgent: DESKTOP_CHROME_UA,
        userAgentDataPlatform: "Windows",
        legacyPlatform: "Win32",
        screenWidth: 1920,
        screenHeight: 1080,
        viewportWidth: 1200,
        viewportHeight: 800,
        media: media({ pointerFine: true, anyPointerFine: true, ...standaloneMedia }),
    }));
    const phone = classifyDeviceEnvironment({
        ...androidPhone(),
        userAgent: ANDROID_PHONE_UA,
        userAgentDataPlatform: "Android",
        userAgentDataMobile: true,
        media: media({ pointerCoarse: true, anyPointerCoarse: true, ...standaloneMedia }),
    });
    assert.equal(desktop.device, "desktop");
    assert.equal(desktop.displayMode, "standalone");
    assert.equal(phone.device, "smartphone");
    assert.equal(phone.displayMode, "standalone");
});

test("software keyboard viewport shrink does not change smartphone classification", () => {
    const normal = classifyDeviceEnvironment({
        ...androidPhone(),
        userAgent: ANDROID_PHONE_UA,
        userAgentDataPlatform: "Android",
        userAgentDataMobile: true,
    });
    const keyboardOpen = classifyDeviceEnvironment({
        ...androidPhone({ viewportHeight: 430 }),
        userAgent: ANDROID_PHONE_UA,
        userAgentDataPlatform: "Android",
        userAgentDataMobile: true,
    });
    assert.equal(keyboardOpen.device, normal.device);
    assert.equal(keyboardOpen.device, "smartphone");
});

test("browser zoom and density changes do not alter the physical device classification", () => {
    for (const dpr of [1, 1.5, 2, 3, 4]) {
        const result = classifyDeviceEnvironment({
            ...androidPhone({ dpr }),
            userAgent: ANDROID_PHONE_UA,
            userAgentDataPlatform: "Android",
            userAgentDataMobile: true,
        });
        assert.equal(result.device, "smartphone");
    }
});

test("missing browser information falls back to unknown instead of inventing a device", () => {
    const result = classifyDeviceEnvironment(environment());
    assert.equal(result.device, "unknown");
    assert.equal(result.os, "unknown");
    assert.equal(result.input, "unknown");
});

test("unfolding and connecting a mouse preserve a mobile Android identity", () => {
    for (const width of [380, 760]) {
        const result = classifyDeviceEnvironment({
            ...touchScreen({ width, height: 860, pointerFine: true }),
            userAgent: ANDROID_PHONE_UA, visualViewportScale: 2,
        });
        assert.equal(result.device, "smartphone");
        assert.equal(result.layout, "mobile-portrait");
    }
});

test("desktop-site scaling follows logical phone width, not pinch zoom, DPR or keyboard height", () => {
    const phone = { ...androidPhone(), userAgent: ANDROID_PHONE_UA, documentWidth: 980, viewportWidth: 980 };
    for (const scale of [0.42, 1, 2]) {
        const env = { ...phone, visualViewportScale: scale, devicePixelRatio: scale * 3, viewportHeight: 350 };
        assert.equal(classifyDeviceEnvironment(env).uiScale, 980 / 412);
    }
    assert.equal(classifyDeviceEnvironment(phone, { override: "desktop" }).uiScale, 1);
    assert.equal(classifyDeviceEnvironment({ ...phone, documentWidth: 412 }).uiScale, 1);
    assert.equal(classifyDeviceEnvironment({ ...phone, userAgent: DESKTOP_CHROME_UA }).uiScale, 1);
});

test("desktop-site phone layout width uses innerWidth and laid-out body when root clientWidth is only visual width", () => {
    const base = androidPhone({ viewportWidth: 980, viewportHeight: 1900, dpr: 3.5 });
    const visualRoot = classifyDeviceEnvironment({
        ...base,
        userAgent: ANDROID_PHONE_UA,
        userAgentDataPlatform: "Android",
        userAgentDataMobile: true,
        documentWidth: 412,
        documentHeight: 915,
        visualViewportWidth: 412,
        visualViewportHeight: 915,
    });
    assert.equal(visualRoot.device, "smartphone");
    assert.equal(visualRoot.layout, "mobile-portrait");
    assert.equal(visualRoot.screenNormalization, "css");
    assert.equal(visualRoot.layoutWidth, 980);
    assert.equal(visualRoot.physicalLayoutWidth, 412);
    near(visualRoot.uiScale, 980 / 412, 1e-10, "visual root width");
    assert.equal(visualRoot.evidence.compact, true);

    // Edge で innerWidth も視覚幅へ潰れる場合でも、レイアウト済み body が 980px を保持する。
    const flattenedViewport = androidPhone({ viewportWidth: 412, viewportHeight: 915, dpr: 3.5 });
    const bodyCarries = classifyDeviceEnvironment({
        ...flattenedViewport,
        userAgent: ANDROID_PHONE_UA,
        userAgentDataPlatform: "Android",
        userAgentDataMobile: true,
        documentWidth: 412,
        documentHeight: 915,
        bodyWidth: 980,
        bodyHeight: 1900,
    });
    assert.equal(bodyCarries.device, "smartphone");
    assert.equal(bodyCarries.layoutWidth, 980);
    near(bodyCarries.uiScale, 980 / 412, 1e-10, "laid-out body width");
    assert.equal(bodyCarries.screenNormalization, "css");
});

test("Galaxy S26 Edge PWA with device-pixel screen metrics keeps phone UI and reader-scale typography", () => {
    const base = androidPhone({ width: 1440, height: 3120, viewportWidth: 980, viewportHeight: 1900, dpr: 3.5 });
    for (const userAgent of [EDGE_ANDROID_UA, EDGE_DESKTOP_UA]) {
        const result = classifyDeviceEnvironment({
            ...base,
            userAgent,
            userAgentDataPlatform: "Android",
            userAgentDataMobile: false,
            legacyPlatform: "Linux armv8l",
            vendor: "Google Inc.",
            documentWidth: 412,
            documentHeight: 915,
            visualViewportWidth: 412,
            visualViewportHeight: 915,
            media: { ...base.media, displayStandalone: true },
        });
        assert.equal(result.device, "smartphone");
        assert.equal(result.displayMode, "standalone");
        assert.equal(result.screenNormalization, "device-pixels");
        assert.equal(result.rawScreenShortest, 1440);
        near(result.screenShortest, 1440 / 3.5, 1e-10, "Edge corrected screen shortest side");
        near(result.physicalLayoutWidth, 1440 / 3.5, 1e-10, "Edge physical layout width");
        near(result.uiScale, 980 / (1440 / 3.5), 1e-10, "Edge phone scale");
        assert.equal(result.evidence.formFactor, "compact");
        assert.equal(result.evidence.compact, true);
        assert.equal(result.layout, "mobile-portrait");
    }

    // Windows を名乗る Edge の desktop UA でも、高 DPR の粗ポインター端末なら compact touch を優先する。
    const windowsEdge = classifyDeviceEnvironment({
        ...base,
        userAgent: EDGE_DESKTOP_UA,
        userAgentDataPlatform: "Windows",
        userAgentDataMobile: false,
        legacyPlatform: "Win32",
        vendor: "Google Inc.",
        documentWidth: 412,
        documentHeight: 915,
        visualViewportWidth: 412,
        visualViewportHeight: 915,
        media: { ...base.media, displayStandalone: true },
    });
    assert.equal(windowsEdge.device, "smartphone");
    assert.equal(windowsEdge.os, "unknown");
    assert.equal(windowsEdge.reportedOs, "windows");
    assert.equal(windowsEdge.screenNormalization, "device-pixels");
    near(windowsEdge.uiScale, 980 / (1440 / 3.5), 1e-10, "Windows-UA Edge phone scale");

    // 端末ピクセルがレイアウト viewport にまでコピーされた変則環境でも、DPR 3.5 なら端末ピクセルと判定する。
    const bothPhysical = classifyDeviceEnvironment({
        ...base,
        userAgent: EDGE_ANDROID_UA,
        userAgentDataPlatform: "Android",
        userAgentDataMobile: true,
        legacyPlatform: "Linux armv8l",
        vendor: "Google Inc.",
        viewportWidth: 1440,
        viewportHeight: 3120,
        documentWidth: 412,
        documentHeight: 915,
        media: { ...base.media, displayStandalone: true },
    });
    assert.equal(bothPhysical.device, "smartphone");
    assert.equal(bothPhysical.screenNormalization, "device-pixels");
    near(bothPhysical.physicalLayoutWidth, 1440 / 3.5, 1e-10, "both-physical phone width");
    assert.equal(bothPhysical.layoutWidth, 1440);
    assert.equal(bothPhysical.uiScale, 3);
    assert.equal(bothPhysical.evidence.compact, true);
});

test("installed phone PWA exposing the virtual desktop width as screen.width falls back to DPR-corrected hardware", () => {
    const base = androidPhone({ width: 945, height: 3120, viewportWidth: 980, viewportHeight: 1900, dpr: 3.5 });
    const result = classifyDeviceEnvironment({
        ...base,
        userAgent: EDGE_ANDROID_UA,
        userAgentDataPlatform: "Android",
        userAgentDataMobile: true,
        legacyPlatform: "Linux armv8l",
        vendor: "Google Inc.",
        documentWidth: 412,
        documentHeight: 915,
        visualViewportWidth: 412,
        visualViewportHeight: 915,
        media: { ...base.media, displayStandalone: true },
    });
    assert.equal(result.device, "smartphone");
    assert.equal(result.displayMode, "standalone");
    assert.equal(result.screenNormalization, "installed-virtual-screen");
    assert.equal(result.rawScreenShortest, 945);
    near(result.screenShortest, 945 / 3.5, 1e-10, "virtual screen corrected width");
    near(result.physicalLayoutWidth, 945 / 3.5, 1e-10, "virtual screen physical width");
    assert.equal(result.uiScale, 3);
    assert.equal(result.evidence.compact, true);
});

test("inflated raw screen metrics on an already phone-sized layout are rescaled once without shrinking the UI", () => {
    for (const rawWidth of [980, 1440]) {
        const base = androidPhone({ width: rawWidth, height: 3120, viewportWidth: 412, viewportHeight: 915, dpr: 3.5 });
        const result = classifyDeviceEnvironment({
            ...base,
            userAgent: EDGE_ANDROID_UA,
            userAgentDataPlatform: "Android",
            userAgentDataMobile: true,
            legacyPlatform: "Linux armv8l",
            documentWidth: 412,
            documentHeight: 915,
            visualViewportWidth: 412,
            visualViewportHeight: 915,
            media: { ...base.media, displayStandalone: true },
        });
        assert.equal(result.device, "smartphone");
        assert.equal(result.screenNormalization, "layout-viewport");
        assert.equal(result.rawScreenShortest, rawWidth);
        near(result.screenShortest, 412, 1e-10, `layout-width normalization for raw ${rawWidth}`);
        near(result.physicalLayoutWidth, 412, 1e-10, `physical width for raw ${rawWidth}`);
        assert.equal(result.uiScale, 1);
        assert.equal(result.evidence.compact, true);
        assert.equal(result.layout, "mobile-portrait");
    }
});

test("ordinary high-DPI tablets and desktop touch screens do not enter phone screen normalization", () => {
    const tablet = classifyDeviceEnvironment({
        ...touchScreen({ width: 800, height: 1280, dpr: 2 }),
        userAgent: ANDROID_TABLET_UA,
        userAgentDataPlatform: "Android",
        userAgentDataMobile: false,
    });
    assert.equal(tablet.device, "tablet");
    assert.equal(tablet.screenNormalization, "css");
    near(tablet.screenShortest, 800, 1e-10, "tablet screen shortest side");
    assert.equal(tablet.uiScale, 1);

    const physicalTablet = classifyDeviceEnvironment({
        ...touchScreen({ width: 1600, height: 2560, viewportWidth: 800, viewportHeight: 1280, dpr: 2 }),
        userAgent: ANDROID_TABLET_UA,
        userAgentDataPlatform: "Android",
        userAgentDataMobile: false,
        documentWidth: 800,
        documentHeight: 1280,
        media: {
            ...touchScreen({ width: 1600, height: 2560, viewportWidth: 800, viewportHeight: 1280, dpr: 2 }).media,
            displayStandalone: true,
        },
    });
    assert.equal(physicalTablet.device, "tablet");
    assert.equal(physicalTablet.screenNormalization, "css");
    assert.equal(physicalTablet.uiScale, 1);
});

test("environment collector records laid-out body dimensions beside root client metrics", () => {
    const win = {
        innerWidth: 980,
        innerHeight: 1900,
        devicePixelRatio: 3,
        matchMedia: (query) => ({ matches: query === "(display-mode: standalone)" }),
        navigator: {
            userAgent: DESKTOP_CHROME_UA,
            platform: "Linux x86_64",
            maxTouchPoints: 5,
            userAgentData: { mobile: false, platform: "Linux" },
        },
        screen: { width: 412, height: 915 },
        visualViewport: { width: 412, height: 915, scale: 0.42 },
        document: {
            documentElement: { clientWidth: 412, clientHeight: 915 },
            body: { clientWidth: 980, clientHeight: 1900 },
        },
    };
    const env = collectDeviceEnvironment(win);
    assert.equal(env.viewportWidth, 980);
    assert.equal(env.documentWidth, 412);
    assert.equal(env.bodyWidth, 980);
    assert.equal(env.bodyHeight, 1900);
    assert.equal(env.devicePixelRatio, 3);
    assert.equal(env.media.displayStandalone, true);
});

test("scrollable page content height does not turn a rotated landscape phone back into portrait", () => {
    const rotated = touchScreen({ width: 915, height: 412, viewportWidth: 915, viewportHeight: 412, dpr: 1 });
    const result = classifyDeviceEnvironment({
        ...rotated,
        userAgent: DESKTOP_MODE_UA,
        userAgentDataPlatform: "Linux",
        userAgentDataMobile: false,
        legacyPlatform: "Linux x86_64",
        vendor: "Google Inc.",
        orientationType: "landscape-primary",
        orientationAngle: 90,
        documentWidth: 915,
        documentHeight: 412,
        // Dantalian のページは縦スクロールするため body.clientHeight が viewport より大きくなる。
        bodyWidth: 915,
        bodyHeight: 831,
        visualViewportWidth: 915,
        visualViewportHeight: 412,
    });
    assert.equal(result.device, "smartphone");
    assert.equal(result.orientation, "landscape");
    assert.equal(result.layout, "mobile-landscape");
    assert.equal(result.layoutWidth, 915);
    assert.equal(result.physicalLayoutWidth, 915);
    assert.equal(result.uiScale, 1);
});

test("manual layout override preserves detected hardware", () => {
    const phoneEnv = {
        ...androidPhone(),
        userAgent: ANDROID_PHONE_UA,
        userAgentDataPlatform: "Android",
        userAgentDataMobile: true,
    };
    const forcedDesktop = classifyDeviceEnvironment(phoneEnv, { override: "desktop" });
    assert.equal(forcedDesktop.device, "smartphone");
    assert.equal(forcedDesktop.override, "desktop");
    assert.equal(forcedDesktop.layout, "desktop-portrait");

    const desktopEnv = environment({
        userAgent: DESKTOP_CHROME_UA,
        userAgentDataPlatform: "Windows",
        legacyPlatform: "Win32",
        screenWidth: 1920,
        screenHeight: 1080,
        viewportWidth: 1280,
        viewportHeight: 800,
        media: media({ pointerFine: true, anyPointerFine: true }),
    });
    const forcedPhone = classifyDeviceEnvironment(desktopEnv, { override: "smartphone" });
    assert.equal(forcedPhone.device, "desktop");
    assert.equal(forcedPhone.layout, "mobile-landscape");
});

test("device override parser accepts only supported values", () => {
    assert.equal(normalizeDeviceOverride("smartphone"), "smartphone");
    assert.equal(normalizeDeviceOverride("tablet"), "tablet");
    assert.equal(normalizeDeviceOverride("desktop"), "desktop");
    assert.equal(normalizeDeviceOverride("auto"), "auto");
    assert.equal(normalizeDeviceOverride("phone"), "auto");
    assert.equal(normalizeDeviceOverride(null), "auto");
});
