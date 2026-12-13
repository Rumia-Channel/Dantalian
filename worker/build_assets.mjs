import { createHash } from "node:crypto";
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const workerDir = dirname(fileURLToPath(import.meta.url));
const projectDir = resolve(workerDir, "..");
const sourceDir = join(projectDir, "static");
const outputDir = join(workerDir, "public");
const assetVersionPath = join(workerDir, ".asset-version");
const buildInputs = [
    fileURLToPath(import.meta.url),
    join(projectDir, "about.hbs"),
    join(projectDir, "about.toml"),
    join(projectDir, "LICENSE"),
    join(projectDir, "NOTICE"),
    join(workerDir, "Cargo.toml"),
    join(workerDir, "Cargo.lock"),
];

function run(command, args) {
    return new Promise((resolvePromise, reject) => {
        const child = spawn(command, args, { cwd: projectDir, stdio: "inherit" });
        child.once("error", reject);
        child.once("exit", (code, signal) => {
            if (code === 0) {
                resolvePromise();
                return;
            }
            reject(new Error(`${command} exited with ${code ?? signal}`));
        });
    });
}

await run(process.execPath, [join(projectDir, "scripts", "import_bibi.mjs"), "--verify"]);
await run(process.execPath, [join(projectDir, "scripts", "build_audio_preprocessor.mjs")]);

async function filesUnder(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
            files.push(...await filesUnder(path));
        } else if (entry.isFile()) {
            files.push(path);
        }
    }
    return files.sort();
}

const sourceFiles = await filesUnder(sourceDir);
const hash = createHash("sha256");
for (const sourceFile of [...sourceFiles, ...buildInputs]) {
    hash.update(relative(projectDir, sourceFile).replaceAll("\\", "/"));
    hash.update(await readFile(sourceFile));
}
const assetVersion = hash.digest("hex").slice(0, 16);
let previousAssetVersion = "";
try {
    previousAssetVersion = await readFile(assetVersionPath, "utf8");
} catch {}
if (previousAssetVersion.trim() === assetVersion && await readFile(join(outputDir, "index.html"), "utf8").then(() => true).catch(() => false) && await readFile(join(outputDir, "_headers"), "utf8").then(() => true).catch(() => false)) {
    console.log(`Worker assets unchanged: ${assetVersion}`);
    process.exit(0);
}

// Cloudflare Workers Static Assets の `_headers`。API 応答は Worker 側で
// 設定するが、静的な UI/アセット応答にも基本ヘッダーを付与する。
// CSP: ホスト UI のインラインイベントハンドラと Bibi (new Function / DOMPurify
// 済み EPUB のインラインスタイル / blob フレーム / 同一 origin の Worker) を
// 許可する。Worker の音声・画像・EPUB は presigned URL へ 302 リダイレクト
// するため、リダイレクト先 (Wasabi の https origin) を connect/img/media で
// 許可する必要がある（リダイレクト先も CSP の検査対象）。
const securityHeaders = [
    "/*",
    `  X-Dantalian-Asset-Version: ${assetVersion}`,
    "  X-Content-Type-Options: nosniff",
    "  X-Frame-Options: SAMEORIGIN",
    "  Referrer-Policy: same-origin",
    "  Permissions-Policy: camera=(), microphone=(), geolocation=()",
    "  Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline' blob:; img-src 'self' data: blob: https:; media-src 'self' data: blob: https:; font-src 'self' data: blob: https:; frame-src 'self' blob:; worker-src 'self' blob:; child-src 'self' blob:; connect-src 'self' https: http://localhost:* http://127.0.0.1:*; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
    // HTML references JS/CSS with an ?v=<asset version> cache buster
    // (build.rs hashes the static tree), so versioned assets can be cached for a
    // year. Bibi's internal asset URLs are digest-versioned as well; its HTML
    // entry points are deliberately excluded because they are not versioned.
    "/js/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "/css/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "/wasm/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "/vendor/bibi/and/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "/vendor/bibi/extensions/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "/vendor/bibi/presets/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "/vendor/bibi/resources/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "/vendor/bibi/wardrobe/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "/fonts/*",
    "  Cache-Control: public, max-age=2592000",
    "/",
    "  Cache-Control: no-cache",
    "/books/",
    "  Cache-Control: no-cache",
    "/music/",
    "  Cache-Control: no-cache",
    "/authors/",
    "  Cache-Control: no-cache",
    "/register/",
    "  Cache-Control: no-cache",
    "/edit/",
    "  Cache-Control: no-cache",
    "/manage/",
    "  Cache-Control: no-cache",
    "/sw.js",
    "  Cache-Control: no-cache",
    "",
].join("\n");

// public は生成物専用。削除した画面やアセットを次のビルドに持ち越さない。
await rm(outputDir, { recursive: true, force: true });
await cp(sourceDir, outputDir, { recursive: true });
await cp(join(projectDir, "LICENSE"), join(outputDir, "LICENSE"));
await cp(join(projectDir, "NOTICE"), join(outputDir, "NOTICE"));
await writeFile(join(outputDir, "_headers"), securityHeaders);

const generatedLicensePath = join(workerDir, ".worker-license.html");
await rm(generatedLicensePath, { force: true });
await run("cargo", [
    "about",
    "generate",
    "--manifest-path",
    join(workerDir, "Cargo.toml"),
    "--config",
    join(projectDir, "about.toml"),
    "--locked",
    "--offline",
    "--output-file",
    generatedLicensePath,
    join(projectDir, "about.hbs"),
]);
const generatedLicense = await readFile(generatedLicensePath, "utf8");
const dantalianLicense = await readFile(join(projectDir, "LICENSE"), "utf8");
await writeFile(
    join(outputDir, "licenses", "index.html"),
    generatedLicense
        .replace("__DANTALIAN_LICENSE__", dantalianLicense)
        .replaceAll("ASSET_VERSION", assetVersion),
);
await rm(generatedLicensePath, { force: true });

for (const sourceFile of sourceFiles.filter((file) => file.endsWith(".html"))) {
    const outputFile = join(outputDir, relative(sourceDir, sourceFile));
    const html = await readFile(outputFile, "utf8");
    await writeFile(outputFile, html.replaceAll("ASSET_VERSION", assetVersion));
}

// 既知の SPA ルートへ共通 App Shell (static/index.html) を配置する。
// 存在しない API や静的アセットへ App Shell を誤配信しないため、ワイルドカードフォールバックは使わない。
const appShellHtml = await readFile(join(outputDir, "index.html"), "utf8");
const spaRouteDirs = ["books", "music", "authors", "register", "edit", "manage", "reader"];
for (const dir of spaRouteDirs) {
    const routeDir = join(outputDir, dir);
    await mkdir(routeDir, { recursive: true });
    await writeFile(join(routeDir, "index.html"), appShellHtml);
}

// Service Worker 内のバージョン文字列も App Shell と一致させる。
const swOutputPath = join(outputDir, "sw.js");
const swSource = await readFile(swOutputPath, "utf8");
await writeFile(swOutputPath, swSource.replaceAll("ASSET_VERSION", assetVersion));

await writeFile(assetVersionPath, `${assetVersion}\n`);

console.log(`Prepared Worker assets: ${assetVersion}`);
