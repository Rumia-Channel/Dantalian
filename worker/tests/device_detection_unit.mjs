import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const {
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
