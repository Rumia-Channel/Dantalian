import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export const manifestName = 'build-manifest.json';
export const importManifestName = 'import-manifest.json';
export const requiredAssets = [
    'index.html', 'and/jo.js', 'and/managed-host.mjs', 'presets/default.js',
    'info/MANAGED_EMBEDDED_HOST_ja.md',
    'resources/scripts/bibi.js', 'resources/scripts/bibi.wand.js', 'resources/styles/bibi.css',
    'wardrobe/everyday/bibi.dress.css', 'extensions/sanitizer.js', 'extensions/zine.js',
    'extensions/extractor/at-once.js', 'extensions/extractor/on-the-fly.js',
    'extensions/extractor/on-the-fly.worker.js',
    'extensions/extractor/on-the-fly.bibi-zip-loader.worker.js',
    'resources/pdf/pdf.mjs', 'resources/pdf/pdf.worker.mjs', 'resources/pdf/LICENSE',
];
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// 読書ページのミニプレイヤー用に bibi.js の前へ足す player 一式 (index.html と同じ順序)。
const hostPlayerScripts = [
    '/js/player/diagnostics.js', '/js/player/audio-source.js', '/js/player/audio-cache.js',
    '/js/player/prefetch.js', '/js/player/media-session.js', '/js/player/audiobook-progress.js',
    '/js/player/engine.js', '/js/player/runtime.js', '/js/player/queue-snapshot.js',
    '/js/reader-player.js',
];

// dantalian.html から参照されるホスト側スクリプトとスタイル (拡張は preset 経由で読まれる)。
// すべて hostReaderVersion の SHA-256 ダイジェスト対象であり、内容が変われば注入 URL の ?v= も変わる。
// /js/ 配下は immutable 長期キャッシュで配信されるため、注入するスクリプトがダイジェスト対象から
// 漏れると ?v= が変わらず古い内容が永遠に使われ続ける。注入とダイジェストの逸脱を防ぐため、
// player 一式は hostPlayerScripts から派生させる。
export const hostReaderScripts = [
    'epub-cache.js', 'epub-cache-reader.js', 'epub-cache-bibi.js', 'narou-client.js',
    'narou-epub-conversion.js', 'narou-epub-conversion-worker.js', 'vendor/narou-epub-wasm.js',
    'reader-preferences.js', 'reader-preferences-bibi.js',
    ...hostPlayerScripts.map(path => path.replace(/^\/js\//, '')),
];
export const hostReaderStylesheets = ['reader-player.css'];

export async function hostReaderVersion() {
    const digests = await Promise.all([
        ...hostReaderScripts.map(async name =>
            `${name}\0${sha256(await readFile(new URL(`../../static/js/${name}`, import.meta.url)))}`),
        ...hostReaderStylesheets.map(async name =>
            `css/${name}\0${sha256(await readFile(new URL(`../../static/css/${name}`, import.meta.url)))}`),
    ]);
    return sha256(Buffer.from(digests.join('\n')));
}

export function renderHostEntry(indexBytes, presetBytes, hostVersion) {
    const html = indexBytes.toString('utf8');
    const presetAttribute = 'data-bibi-preset=""';
    const readerScript = /<script\b[^>]*\bsrc="resources\/scripts\/bibi\.js\?v=([^"]+)"[^>]*>\s*<\/script>/g;
    if (html.split(presetAttribute).length !== 2 || [...html.matchAll(readerScript)].length !== 1 ||
        !/^[a-f0-9]{64}$/.test(hostVersion)) {
        throw new Error('Bibi entry must have one empty preset, one versioned reader bundle and a host asset digest.');
    }
    return Buffer.from(html.replace(readerScript, (_, version) =>
        `<link rel="stylesheet" href="/css/reader-player.css?v=${hostVersion}">\n` +
        `<script src="/js/epub-cache.js?v=${hostVersion}"></script>\n` +
        `<script src="/js/narou-client.js?v=${hostVersion}"></script>\n` +
        `<script src="/js/reader-preferences.js?v=${hostVersion}"></script>\n` +
        hostPlayerScripts.map(path => `<script src="${path}?v=${hostVersion}"></script>`).join('\n') + '\n' +
        `<script id="dantalian-reader-bootstrap" src="/js/epub-cache-reader.js?v=${hostVersion}" data-bibi-source="resources/scripts/bibi.js?v=${version}.${sha256(presetBytes)}.${hostVersion}"></script>`));
}

export async function filesUnder(root) {
    const stat = await lstat(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Not a regular distribution directory: ${root}`);
    const files = [];
    async function visit(directory, prefix = '') {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
            const name = prefix + entry.name;
            if (entry.isDirectory()) await visit(join(directory, entry.name), name + '/');
            else if (entry.isFile()) files.push(name);
            else throw new Error(`Unsupported distribution entry: ${name}`);
        }
    }
    await visit(root);
    return files.sort();
}

function validateInventory(files) {
    if (!Array.isArray(files) || !files.length) throw new Error('Missing distribution file inventory.');
    const names = files.map(file => file.path);
    for (const file of files) {
        if (typeof file.path !== 'string' || file.path.includes('\\') || file.path.includes(':') ||
            file.path.includes('\0') || file.path.split('/').some(part => !part || part === '.' || part === '..') ||
            !Number.isSafeInteger(file.bytes) || file.bytes <= 0 || !/^[a-f0-9]{64}$/.test(file.sha256)) {
            throw new Error(`Invalid distribution file entry: ${file.path}`);
        }
    }
    if (names.some((name, index) => index > 0 && names[index - 1] >= name)) {
        throw new Error('Distribution inventory must be sorted and unique.');
    }
    return names;
}

export async function verifyUpstream(root, pin, additions = []) {
    const manifestBytes = await readFile(join(root, manifestName));
    const manifest = JSON.parse(manifestBytes);
    if (manifest.schemaVersion !== 1 || manifest.version !== pin.version ||
        manifest.source?.commit !== pin.commit || manifest.source?.dirty !== false ||
        manifest.source?.lockSha256 !== pin.lockSha256 || manifest.source?.sourceDateEpoch !== pin.sourceDateEpoch ||
        manifest.toolchain?.node !== pin.toolchain.node || manifest.toolchain?.bun !== pin.toolchain.bun) {
        throw new Error('Bibi manifest does not match the pinned clean source and toolchain.');
    }
    const names = validateInventory(manifest.files);
    if (names.includes(manifestName) || names.includes(importManifestName) || additions.some(name => names.includes(name))) {
        throw new Error('Bibi inventory collides with host import metadata or additions.');
    }
    for (const name of requiredAssets) if (!names.includes(name)) throw new Error(`Missing reader asset: ${name}`);
    const expected = [...names, manifestName, ...additions].sort();
    const actual = await filesUnder(root);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('Bibi distribution contains missing or unexpected files.');
    for (const file of manifest.files) {
        const bytes = await readFile(join(root, file.path));
        if (bytes.length !== file.bytes || sha256(bytes) !== file.sha256) throw new Error(`Bibi digest mismatch: ${file.path}`);
    }
    return { manifest, manifestBytes };
}

export async function verifyImported(root, pin, presetBytes) {
    const additions = ['LICENSE', 'dantalian.html', 'presets/dantalian.js'];
    const upstream = await verifyUpstream(root, pin, [...additions, importManifestName]);
    const hostEntry = renderHostEntry(await readFile(join(root, 'index.html')), presetBytes, await hostReaderVersion());
    const metadata = JSON.parse(await readFile(join(root, importManifestName)));
    if (metadata.schemaVersion !== 1 || metadata.repository !== pin.repository ||
        metadata.upstreamManifestSha256 !== sha256(upstream.manifestBytes)) {
        throw new Error('Invalid Bibi host import manifest.');
    }
    const names = validateInventory(metadata.files);
    if (JSON.stringify(names) !== JSON.stringify(additions)) throw new Error('Invalid Bibi host additions.');
    for (const file of metadata.files) {
        const bytes = await readFile(join(root, file.path));
        const expectedHash = file.path === 'LICENSE' ? pin.licenseSha256 : sha256(file.path === 'dantalian.html' ? hostEntry : presetBytes);
        if (bytes.length !== file.bytes || sha256(bytes) !== file.sha256 || file.sha256 !== expectedHash) {
            throw new Error(`Bibi host addition mismatch: ${file.path}`);
        }
    }
    return upstream.manifest;
}
