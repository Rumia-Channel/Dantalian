import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { hostReaderScripts, hostReaderStylesheets, hostReaderVersion, importManifestName, manifestName, renderHostEntry, requiredAssets, sha256, verifyImported, verifyUpstream } from './distribution.mjs';

const project = new URL('../../', import.meta.url);
const sourcePin = JSON.parse(await readFile(new URL('bibi.lock.json', project)));
const preset = await readFile(new URL('scripts/bibi/dantalian.js', project));
const hostVersion = await hostReaderVersion();

async function fixture(t, imported = false) {
    const temp = await mkdtemp(join(tmpdir(), 'dantalian-bibi-integrity-'));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const root = join(temp, 'reader');
    const license = Buffer.from('Fixture license notice\n');
    const pin = { ...sourcePin, licenseSha256: sha256(license) };
    const files = [];
    for (const path of [...requiredAssets].sort()) {
        const bytes = Buffer.from(path === 'index.html' ? '<!doctype html><script src="resources/scripts/bibi.js?v=fixture" data-bibi-preset=""></script>' : `Distribution fixture: ${path}\n`);
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), bytes);
        files.push({ path, bytes: bytes.length, sha256: sha256(bytes) });
    }
    const manifest = {
        schemaVersion: 1, version: pin.version,
        source: { commit: pin.commit, dirty: false, lockSha256: pin.lockSha256, sourceDateEpoch: pin.sourceDateEpoch },
        toolchain: pin.toolchain, files,
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifest));
    await writeFile(join(root, manifestName), manifestBytes);
    let metadata;
    if (imported) {
        await writeFile(join(root, 'LICENSE'), license);
        await writeFile(join(root, 'presets/dantalian.js'), preset);
        const hostEntry = renderHostEntry(await readFile(join(root, 'index.html')), preset, hostVersion);
        await writeFile(join(root, 'dantalian.html'), hostEntry);
        metadata = {
            schemaVersion: 1, repository: pin.repository, upstreamManifestSha256: sha256(manifestBytes),
            files: [
                { path: 'LICENSE', bytes: license.length, sha256: sha256(license) },
                { path: 'dantalian.html', bytes: hostEntry.length, sha256: sha256(hostEntry) },
                { path: 'presets/dantalian.js', bytes: preset.length, sha256: sha256(preset) },
            ],
        };
        await writeFile(join(root, importManifestName), JSON.stringify(metadata));
        await verifyImported(root, pin, preset);
    } else {
        await verifyUpstream(root, pin);
    }
    return { root, pin, manifest, metadata };
}

async function saveManifest(fixture) {
    await writeFile(join(fixture.root, manifestName), JSON.stringify(fixture.manifest));
}

test('changed reader bytes invalidate a previously valid distribution', async t => {
    const f = await fixture(t);
    await writeFile(join(f.root, 'and/jo.js'), 'corrupted reader');
    await assert.rejects(verifyUpstream(f.root, f.pin));
});

test('a different revision, dirty build, lockfile or toolchain cannot replace the pin', async t => {
    for (const change of [
        manifest => { manifest.source.commit = '0'.repeat(40); },
        manifest => { manifest.source.dirty = true; },
        manifest => { manifest.source.lockSha256 = '0'.repeat(64); },
        manifest => { manifest.toolchain = { ...manifest.toolchain, node: '0.0.0' }; },
    ]) {
        const f = await fixture(t);
        change(f.manifest);
        await saveManifest(f);
        await assert.rejects(verifyUpstream(f.root, f.pin));
    }
});

test('missing Jo and unrecorded assets are rejected', async t => {
    const missing = await fixture(t);
    await rm(join(missing.root, 'and/jo.js'));
    await assert.rejects(verifyUpstream(missing.root, missing.pin));
    const extra = await fixture(t);
    await writeFile(join(extra.root, 'unexpected.js'), 'extra script');
    await assert.rejects(verifyUpstream(extra.root, extra.pin));
});

test('inventory traversal and duplicate paths are rejected', async t => {
    const traversal = await fixture(t);
    traversal.manifest.files[0].path = '../outside.js';
    await saveManifest(traversal);
    await assert.rejects(verifyUpstream(traversal.root, traversal.pin));
    const duplicate = await fixture(t);
    duplicate.manifest.files.splice(1, 0, { ...duplicate.manifest.files[0] });
    await saveManifest(duplicate);
    await assert.rejects(verifyUpstream(duplicate.root, duplicate.pin));
});

test('re-signing a modified host entry, preset or license does not authorize it', async t => {
    for (const path of ['LICENSE', 'dantalian.html', 'presets/dantalian.js']) {
        const f = await fixture(t, true);
        const changed = Buffer.from('Unauthorized host addition\n');
        await writeFile(join(f.root, path), changed);
        Object.assign(f.metadata.files.find(file => file.path === path), { bytes: changed.length, sha256: sha256(changed) });
        await writeFile(join(f.root, importManifestName), JSON.stringify(f.metadata));
        await assert.rejects(verifyImported(f.root, f.pin, preset));
    }
});

test('host metadata cannot claim a different upstream manifest', async t => {
    const f = await fixture(t, true);
    f.metadata.upstreamManifestSha256 = '0'.repeat(64);
    await writeFile(join(f.root, importManifestName), JSON.stringify(f.metadata));
    await assert.rejects(verifyImported(f.root, f.pin, preset));
});

test('the host entry injects the mini-player stylesheet and player scripts before the bootstrap', () => {
    const indexBytes = Buffer.from('<!doctype html><script src="resources/scripts/bibi.js?v=fixture" data-bibi-preset=""></script>');
    const html = renderHostEntry(indexBytes, preset, hostVersion).toString('utf8');
    assert.ok(html.includes(`<link rel="stylesheet" href="/css/reader-player.css?v=${hostVersion}">`),
        'the mini-player stylesheet must be injected');
    const playerScripts = [
        '/js/player/diagnostics.js', '/js/player/audio-source.js', '/js/player/audio-cache.js',
        '/js/player/prefetch.js', '/js/player/media-session.js', '/js/player/audiobook-progress.js',
        '/js/player/engine.js', '/js/player/runtime.js', '/js/player/queue-snapshot.js',
        '/js/reader-player.js',
    ];
    let previous = -1;
    for (const path of playerScripts) {
        const tag = `<script src="${path}?v=${hostVersion}"></script>`;
        const at = html.indexOf(tag);
        assert.ok(at >= 0, `${tag} must be injected`);
        assert.ok(at > previous, `${path} must keep the index.html script order`);
        previous = at;
    }
    // 注入された /js/ スクリプトはすべて hostReaderVersion のダイジェスト対象でなければならない。
    // 漏れた資産は ?v= が内容に縛られず、immutable キャッシュに古い版が永遠に滞留する。
    const injectedScripts = [...html.matchAll(/<script\b[^>]*\bsrc="(\/js\/[^"?]+)\?v=[^"]+"[^>]*>/g)]
        .map(match => match[1]);
    assert.ok(injectedScripts.length > 0, 'the host entry must inject host scripts');
    for (const path of injectedScripts) {
        assert.ok(hostReaderScripts.includes(path.slice('/js/'.length)),
            `${path} must be a hostReaderVersion digest target`);
    }
    for (const path of ['/js/epub-cache.js', '/js/narou-client.js', '/js/reader-preferences.js']) {
        assert.ok(html.includes(`<script src="${path}?v=${hostVersion}"></script>`), `${path} stays injected`);
    }
    assert.ok(html.indexOf('id="dantalian-reader-bootstrap"') > previous,
        'the reader bootstrap stays the last injected script');
    assert.ok(html.indexOf('<link ') < html.indexOf('<script'), 'the stylesheet link precedes the scripts');
});

test('hostReaderVersion digests every injected host script and the stylesheet', async () => {
    // 共有 player 一式 (engine / prefetch / audio-cache など) も注入対象なので必ずダイジェストに載る。
    for (const name of ['player/engine.js', 'player/prefetch.js', 'player/audio-cache.js', 'reader-player.js']) {
        assert.ok(hostReaderScripts.includes(name), `${name} must be a hostReaderVersion digest target`);
    }
    assert.deepEqual(hostReaderStylesheets, ['reader-player.css']);
    const digests = [];
    for (const name of hostReaderScripts) {
        digests.push(`${name}\0${sha256(await readFile(new URL(`static/js/${name}`, project)))}`);
    }
    for (const name of hostReaderStylesheets) {
        digests.push(`css/${name}\0${sha256(await readFile(new URL(`static/css/${name}`, project)))}`);
    }
    assert.equal(hostVersion, sha256(Buffer.from(digests.join('\n'))));
});
