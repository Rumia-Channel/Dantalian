import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import { EventEmitter, once } from 'node:events';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const bibiSource = path.resolve(process.argv.includes('--bibi-source') ? process.argv[process.argv.indexOf('--bibi-source') + 1] : path.join(project, '.tmp/bibi-source'));
const requireBibi = createRequire(path.join(bibiSource, 'package.json'));
export const playwright = requireBibi('playwright');
const JSZip = requireBibi('jszip');

const spaPaths = new Set(['/', '/books', '/books/', '/music', '/music/', '/authors', '/authors/', '/register', '/register/', '/edit', '/edit/', '/manage', '/manage/']);

function playbackFixture() {
    const sampleRate = 8_000;
    const samples = 20 * sampleRate;
    const pcmBytes = samples * 2;
    const bytes = Buffer.alloc(44 + pcmBytes);
    bytes.write('RIFF');
    bytes.writeUInt32LE(36 + pcmBytes, 4);
    bytes.write('WAVEfmt ', 8);
    bytes.writeUInt32LE(16, 16);
    bytes.writeUInt16LE(1, 20);
    bytes.writeUInt16LE(1, 22);
    bytes.writeUInt32LE(sampleRate, 24);
    bytes.writeUInt32LE(2 * sampleRate, 28);
    bytes.writeUInt16LE(2, 32);
    bytes.writeUInt16LE(16, 34);
    bytes.write('data', 36);
    bytes.writeUInt32LE(pcmBytes, 40);
    return bytes;
}

async function epub(marker) {
    const zip = new JSZip();
    zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
    zip.file('META-INF/container.xml', '<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="book/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
    zip.file('book/package.opf', `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" unique-identifier="id" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">cache-fixture</dc:identifier><dc:title>Device EPUB cache</dc:title><dc:language>en</dc:language><meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>`);
    zip.file('book/chapter.xhtml', `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Cache fixture</title></head><body><h1>Device EPUB cache</h1><p id="cache-marker">${marker}</p></body></html>`);
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

const fixtureSha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function fixtureCrc32(bytes) { let crc = 0xffffffff; for (const b of bytes) crc = CRC_TABLE[(crc ^ b) & 0xff] ^ (crc >>> 8); return (crc ^ 0xffffffff) >>> 0; }
function browserSectionYaml() {
    const q = (v) => JSON.stringify(v == null ? '' : String(v));
    const lines = ['---', 'index: "1"', 'href: "1.html"', 'chapter: ""', 'subchapter: ""',
        'subtitle: "ブラウザ変換第一話"', 'file_subtitle: "ブラウザ変換第一話"', 'subdate: "2026-01-01"', 'element:',
        '  data_type: ""', '  introduction: ""', '  postscript: ""',
        '  body: "これはブラウザ変換の本文です。\\n［＃挿絵（挿絵/0001.png）入る］\\n"'];
    return Buffer.from(lines.join('\n') + '\n', 'utf8');
}
function browserFixtureSettings() {
    return { id: 1, author: 'テスト著者', title: 'テスト小説', archive_path: '', replace_patterns: [],
        enable_yokogaki: false, enable_inspect: false, enable_convert_num_to_kanji: true,
        enable_kanji_num_with_units: true, enable_kanji_num_with_units_explicit: false,
        kanji_num_with_units_lower_digit_zero: 3, enable_alphabet_force_zenkaku: false,
        disable_alphabet_word_to_zenkaku: false, enable_half_indent_bracket: true,
        enable_auto_indent: true, enable_force_indent: false, enable_auto_join_in_brackets: true,
        enable_auto_join_line: true, enable_enchant_midashi: true, enable_author_comments: true,
        enable_erase_introduction: false, enable_erase_postscript: false, enable_ruby: true,
        enable_illust: true, enable_transform_fraction: false, enable_transform_date: false,
        date_format: '%Y年%m月%d日', enable_convert_horizontal_ellipsis: true,
        enable_convert_page_break: false, to_page_break_threshold: 10, enable_dakuten_font: false,
        enable_display_end_of_book: true, enable_add_date_to_title: false,
        title_date_format: '(%-m/%-d)', title_date_align: 'right', title_date_target: 'general_lastup',
        enable_ruby_youon_to_big: false, enable_pack_blank_line: true, enable_kana_ni_to_kanji_ni: true,
        enable_insert_word_separator: false, enable_insert_char_separator: false,
        enable_strip_decoration_tag: false, enable_strip_title_prefix: false,
        enable_add_end_to_title: false, enable_prolonged_sound_mark_to_dash: false,
        cut_old_subtitles: 0, slice_size: 0, author_comment_style: 'css', novel_author: '',
        novel_title: '', output_filename: '' };
}
function browserPlanInput(key, role, url, bytes) {
    return { key, role, url, size: bytes.length, stored_size: bytes.length, encoding: 'none',
        crc32: fixtureCrc32(bytes), sha256: fixtureSha256(bytes), expires_at: '2099-01-01T00:00:00Z' };
}
export async function startCacheFixture(port = 0) {
    const books = { a: await epub('Revision A: the complete original EPUB.'), b: await epub('Revision B: the updated EPUB replaces the original.') };
    const state = { revision: '2026-01-01T00:00:00Z', edition: 'a', epubStatus: 200, metadataStatus: 200, sourceDownloads: 0, s3Downloads: 0, metadataReads: 0, settingsWrites: 0, delay: null, browserEpub: false, browserPlanMode: 'source', planRequests: 0, wasmRequests: 0, inputRequests: 0 };
    state.cds = [];
    state.authors = [];
    state.catalogue = [];
    state.assetVersion = 'cache-fixture';
    const browserSectionBytes = browserSectionYaml();
    const browserPngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
    const browserInputs = new Map([['section.yaml', browserSectionBytes], ['image.png', browserPngBytes]]);
    let engineCache = null;
    async function loadEngine() {
        if (engineCache) return engineCache;
        const dirs = [process.env.NAROU_EPUB_ARTIFACTS,
            path.join(project, 'scripts', 'epub-cache', 'fixtures', 'epub-wasm'),
            path.join(project, '..', 'narou.rs', 'target', 'epub-artifacts'),
            path.join(project, '..', 'narou.rs', 'worker_entry', 'public', 'assets', 'epub-wasm')].filter(Boolean);
        for (const dir of dirs) {
            try {
                const manifest = JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8'));
                const wasmBytes = await fs.readFile(path.join(dir, 'epub_wasm_bg.wasm'));
                engineCache = { manifest, wasmBytes };
                return engineCache;
            } catch {}
        }
        return null;
    }
    function browserSourcePlan(engine, revision) {
        const sectionKey = 'novels/test/book/本文/1 ブラウザ変換第一話.yaml';
        const imageKey = 'novels/test/book/挿絵/0001.png';
        const manifest = engine.manifest;
        return {
            schema_version: manifest.schema_version,
            engine: { build_id: manifest.build_id, abi_version: manifest.abi_version, schema_version: manifest.schema_version,
                manifest_url: sourceOrigin + '/assets/epub-wasm/manifest.json', loader_url: sourceOrigin + '/assets/epub-wasm/epub_wasm.js',
                loader_sha256: manifest.files['epub_wasm.js'].sha256, wasm_url: sourceOrigin + '/engine/epub_wasm_bg.wasm',
                wasm_sha256: manifest.files['epub_wasm_bg.wasm'].sha256 },
            novel: { id: 1, revision, title: 'テスト小説', author: 'テスト著者', filename: 'テスト小説.epub' },
            options: { title: 'テスト小説', author: 'テスト著者', vertical: true, cover_from_first_image: false, font_always: false, line_height: 1.8, rotate_image: null, image_compress: null },
            illustration_index: null, stored_illustrations: ['挿絵/0001.png'], cover_image: null,
            object_prefix: 'novels/test/book',
            inputs: [browserPlanInput(sectionKey, 'section', sourceOrigin + '/browser-inputs/section.yaml', browserSectionBytes),
                browserPlanInput(imageKey, 'illustration', sourceOrigin + '/browser-inputs/image.png', browserPngBytes)],
            max_images: 512, url_ttl_seconds: 300, illustration_sources: {},
            source: { record: { id: 1, author: 'テスト著者', title: 'テスト小説', file_title: 'テスト小説', toc_url: 'https://example.invalid/novel/', sitename: 'example', last_update: revision },
                settings: browserFixtureSettings(),
                toc: { title: 'テスト小説', author: 'テスト著者', toc_url: 'https://example.invalid/novel/', subtitles: [{ index: '1', href: '1.html', chapter: '', subchapter: '', subtitle: 'ブラウザ変換第一話', file_subtitle: 'ブラウザ変換第一話', subdate: '2026-01-01' }] },
                sections: [{ input_key: sectionKey, override_headings: false }], virtual_members: [] },
        };
    }
    let wave;
    const sourceRequests = new EventEmitter();
    let hostOrigin, sourceOrigin;
    const json = (response, value, status = 200, headers = {}) => { response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers }); response.end(JSON.stringify(value)); };
    const source = http.createServer(async (request, response) => {
        const headers = { 'Access-Control-Allow-Origin': request.headers.origin || hostOrigin, 'Access-Control-Allow-Credentials': 'true', 'Cache-Control': 'no-store' };
        const url = new URL(request.url, 'http://localhost');
        if (request.method === 'OPTIONS') { response.writeHead(204, { ...headers, 'Access-Control-Allow-Headers': 'Range', 'Access-Control-Allow-Methods': 'GET, OPTIONS' }); response.end(); return; }
        if (url.pathname === '/signed.epub') {
            if (url.searchParams.get('signature') !== 'fixture') { json(response, { error: 'forbidden' }, 403, headers); return; }
            state.s3Downloads++;
            response.writeHead(200, { ...headers, 'Content-Type': 'application/epub+zip' }); response.end(books.a); return;
        }
        if (url.pathname.startsWith('/browser-inputs/')) {
            const bytes = browserInputs.get(decodeURIComponent(url.pathname.slice('/browser-inputs/'.length)));
            if (!bytes) { json(response, { error: 'not_found' }, 404, headers); return; }
            state.inputRequests++;
            response.writeHead(200, { ...headers, 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Credentials': 'false', 'Content-Type': 'application/octet-stream' }); response.end(bytes); return;
        }
        if (url.pathname === '/engine/epub_wasm_bg.wasm') {
            const engine = await loadEngine();
            if (!engine) { json(response, { error: 'engine_unavailable' }, 404, headers); return; }
            state.wasmRequests++;
            response.writeHead(200, { ...headers, 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Credentials': 'false', 'Content-Type': 'application/wasm' }); response.end(engine.wasmBytes); return;
        }
        if (!request.headers.cookie?.includes('cache-auth=granted')) { json(response, { error: 'unauthorized' }, 401, headers); return; }
        if (url.pathname === '/api/read/v1/novels/1/browser-epub/plan') {
            state.planRequests++;
            if (state.browserPlanMode === 'auth') { json(response, { error: 'unauthorized' }, 401, headers); return; }
            if (state.browserPlanMode === 'unsupported') { json(response, { schema_version: 3, supported: false, fallback_reason: 'browser_epub_disabled' }, 200, headers); return; }
            if (state.browserPlanMode === 'http500') { json(response, { error: 'unavailable' }, 500, headers); return; }
            const engine = await loadEngine();
            if (!engine) { json(response, { schema_version: 3, supported: false, fallback_reason: 'engine_unavailable' }, 200, headers); return; }
            json(response, { schema_version: 3, supported: true, plan: browserSourcePlan(engine, state.revision) }, 200, headers); return;
        }
        if (url.pathname === '/api/read/v1/novels/1') {
            state.metadataReads++;
            if (state.metadataStatus !== 200) { json(response, { error: 'unavailable' }, state.metadataStatus, headers); return; }
            json(response, { id: 1, title: 'Cache fixture', author: 'Fixture author', last_update: state.revision, general_all_no: 1, length: 50 }, 200, headers); return;
        }
        if (url.pathname === '/api/read/v1/novels/1/epub') {
            state.sourceDownloads++;
            sourceRequests.emit('download');
            if (state.delay) await state.delay;
            if (state.epubStatus !== 200) { json(response, { error: 'memory_capacity', retryable: true }, state.epubStatus, headers); return; }
            response.writeHead(200, { ...headers, 'Content-Type': 'application/epub+zip' });
            const bytes = books[state.edition];
            response.write(bytes.subarray(0, 512)); response.end(bytes.subarray(512)); return;
        }
        json(response, { error: 'not_found' }, 404, headers);
    });
    const host = http.createServer(async (request, response) => {
        const url = new URL(request.url, 'http://localhost');
        if (url.pathname === '/login') { response.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'cache-auth=granted; HttpOnly; SameSite=Lax; Path=/' }); response.end('<!doctype html>Authenticated cache fixture'); return; }
        if (url.pathname === '/__fixture/state') {
            if (request.method === 'POST') {
                const chunks = []; for await (const chunk of request) chunks.push(chunk);
                const changes = JSON.parse(Buffer.concat(chunks).toString());
                for (const key of ['revision', 'edition', 'epubStatus', 'metadataStatus', 'browserEpub', 'browserPlanMode']) if (Object.hasOwn(changes, key)) state[key] = changes[key];
            }
            json(response, { ...state, delay: !!state.delay }); return;
        }
        if (url.pathname.startsWith('/api/')) {
            if (!request.headers.cookie?.includes('cache-auth=granted')) { json(response, { error: 'unauthorized' }, 401); return; }
            if (url.pathname === '/api/health') { json(response, { ok: true, authentication_required: false, runtime: 'cloudflare-worker' }); return; }
            if (url.pathname === '/api/narou/connection') { json(response, { configured: true, source: sourceOrigin, api_base: sourceOrigin + '/api/read/v1', tags: [], use_favorites: false, ...(state.browserEpub === true ? { browser_epub: true } : {}) }); return; }
            if (url.pathname === '/api/narou/novels/1/epub') { response.writeHead(302, { Location: sourceOrigin + '/api/read/v1/novels/1/epub', 'Cache-Control': 'no-store' }); response.end(); return; }
            if (url.pathname === '/api/books/1') { json(response, { id: 1, title: 'Immutable S3 EPUB', files: [{ id: 1, file_hash: 'immutable.epub', file_name: 'fixture.epub' }] }); return; }
            if (url.pathname === '/api/books') { json(response, { items: state.catalogue, next_cursor: null }); return; }
            if (url.pathname === '/api/cds') { json(response, state.cds); return; }
            if (url.pathname === '/api/authors') { json(response, state.authors); return; }
            if (url.pathname === '/api/settings') {
                if (request.method !== 'GET') state.settingsWrites++;
                json(response, { 'narou.url': sourceOrigin, 'narou.tags': '[]', 'narou.use_favorites': 'false' }); return;
            }
            json(response, []); return;
        }
        if (url.pathname === '/epubs/immutable.epub') { response.writeHead(302, { Location: sourceOrigin + '/signed.epub?signature=fixture', 'Cache-Control': 'no-store' }); response.end(); return; }
        if (url.pathname === '/audio/fixture.wav') {
            wave ??= playbackFixture();
            response.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': wave.length, 'Cache-Control': 'no-store' });
            response.end(wave); return;
        }
        const relative = spaPaths.has(url.pathname)
            ? 'index.html'
            : decodeURIComponent(url.pathname).replace(/^\//, '') + (url.pathname.endsWith('/') ? 'index.html' : '');
        const file = path.resolve(project, 'static', relative);
        if (!file.startsWith(path.join(project, 'static') + path.sep)) { response.writeHead(403); response.end(); return; }
        try {
            let bytes = await fs.readFile(file);
            if (file.endsWith('.html') || url.pathname === '/sw.js') bytes = Buffer.from(bytes.toString().replaceAll('ASSET_VERSION', state.assetVersion));
            const type = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' }[path.extname(file)] || 'application/octet-stream';
            response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Dantalian-Asset-Version': state.assetVersion });
            response.end(bytes);
        } catch { response.writeHead(404); response.end(); }
    });
    const listen = (server, requested = 0) => new Promise(resolve => server.listen(requested, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port)));
    hostOrigin = await listen(host, port); sourceOrigin = await listen(source);
    return {
        origin: hostOrigin, sourceOrigin, state,
        async waitForSourceDownloads(count) {
            while (state.sourceDownloads < count) {
                await once(sourceRequests, 'download', { signal: AbortSignal.timeout(10000) });
            }
        },
        async close() { await Promise.all([host, source].map(server => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }))); },
    };
}

if (process.argv.includes('--serve')) {
    const fixture = await startCacheFixture(8836);
    console.log(`EPUB cache fixture ready: ${fixture.origin}`);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await fixture.close(); process.exit(); });
}
