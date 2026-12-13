import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { playwright, startCacheFixture } from './fixture.mjs';

let fixture, browser, context, page;
before(async () => { fixture = await startCacheFixture(); browser = await playwright.chromium.launch({ headless: true }); });
beforeEach(async () => {
    if (context) await context.close();
    context = await browser.newContext(); page = await context.newPage();
    Object.assign(fixture.state, { revision: '2026-01-01T00:00:00Z', edition: 'a', epubStatus: 200, metadataStatus: 200, sourceDownloads: 0, s3Downloads: 0, metadataReads: 0, settingsWrites: 0, delay: null });
    await page.goto(fixture.origin + '/login');
    await page.addScriptTag({ url: fixture.origin + '/js/epub-cache.js' });
});
after(async () => { await browser?.close(); await fixture?.close(); });

function readerUrl(kind = 'narou') {
    const url = new URL('/vendor/bibi/dantalian.html', fixture.origin);
    url.searchParams.set('book', kind === 'narou' ? '/api/narou/novels/1/epub' : '/epubs/immutable.epub');
    if (kind !== 'narou') url.searchParams.set('book-key', 'book:1');
    return url.href;
}
function bibiReady() {
    return () => window.Bibi?.API?.getState().status === 'ready' && Bibi.API.getState().operable;
}

async function readerFrames(target) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
        const readers = target.frames().filter(frame => frame.url().includes('dantalian.html'));
        if (readers.length) return readers;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    return [];
}

async function ready(target = page) {
    // Reader pages own Bibi directly; the SPA owns it inside a managed iframe.
    // Neither host page defines Bibi, so resolve page targets to child frames.
    if (typeof target.frames === "function") {
        const frames = await readerFrames(target);
        assert.notEqual(frames.length, 0, 'timed out before a Bibi frame existed');
        await Promise.all(frames.map(frame => frame.waitForFunction(bibiReady(), { timeout: 20000 })));
        return;
    }
    await target.waitForFunction(bibiReady(), { timeout: 20000 });
}
async function contents(target = page) {
    return (await Promise.all(target.frames().map(frame => frame.locator('body').innerText().catch(() => '')))).join('\n');
}
async function stats() { return page.evaluate(() => epubCache.stats()); }

test('immutable S3 EPUB reopens from device bytes without another object download', async () => {
    await page.goto(readerUrl('s3')); await ready();
    assert.match(await contents(), /Revision A: the complete original EPUB/);
    assert.equal(fixture.state.s3Downloads, 1);
    await page.reload(); await ready();
    assert.match(await contents(), /Revision A: the complete original EPUB/);
    assert.equal(fixture.state.s3Downloads, 1);
    assert.equal((await stats()).count, 1);
});

test('narou last_update reuses unchanged bytes and replaces an updated EPUB', async () => {
    await page.goto(readerUrl()); await ready();
    assert.match(await contents(), /Revision A: the complete original EPUB/);
    const originalHash = new URL(page.url()).searchParams.get('content-hash');
    await page.reload(); await ready();
    assert.match(await contents(), /Revision A: the complete original EPUB/);
    assert.equal(fixture.state.sourceDownloads, 1);
    Object.assign(fixture.state, { revision: '2026-01-02T00:00:00Z', edition: 'b' });
    await page.reload(); await ready();
    assert.match(await contents(), /Revision B: the updated EPUB replaces the original/);
    assert.notEqual(new URL(page.url()).searchParams.get('content-hash'), originalHash);
    assert.equal(fixture.state.sourceDownloads, 2);
    assert.equal((await stats()).count, 1);
    await page.reload(); await ready();
    assert.match(await contents(), /Revision B: the updated EPUB replaces the original/);
    assert.equal(fixture.state.sourceDownloads, 2);
});

test('failed update preserves the real 503 and never supplies old bytes as the new version', async () => {
    await page.goto(readerUrl()); await ready();
    Object.assign(fixture.state, { revision: '2026-01-02T00:00:00Z', edition: 'b', epubStatus: 503 });
    await page.reload();
    await page.waitForFunction(() => window.Bibi?.API?.getState().status === 'error');
    assert.match(await page.locator('body').innerText(), /503/);
    assert.doesNotMatch(await contents(), /Revision A: the complete original EPUB/);
    assert.equal(fixture.state.sourceDownloads, 2);
    assert.equal((await stats()).count, 1);
    fixture.state.epubStatus = 200;
    await page.reload(); await ready();
    assert.match(await contents(), /Revision B: the updated EPUB replaces the original/);
});

test('cached private book is not served when fresh source authentication fails', async () => {
    await page.goto(readerUrl()); await ready();
    fixture.state.metadataStatus = 401;
    await page.reload();
    await page.getByRole('alert').waitFor();
    assert.doesNotMatch(await contents(), /Revision A: the complete original EPUB/);
    assert.equal(fixture.state.sourceDownloads, 1);
});

test('byte limit, LRU, shrink, version ordering and clear generation are atomic', async () => {
    const result = await page.evaluate(async () => {
        await epubCache.setLimitBytes(10);
        let generation = (await epubCache.settings()).generation;
        const put = (key, revision = 'a', revisionTime = 1) => epubCache.put({ key, revision, revisionTime, blob: new Blob(['12345']) }, generation);
        await put('a'); await put('b'); await epubCache.read('a', 'a'); await put('c');
        const evicted = await epubCache.read('b', 'a');
        const retained = !!await epubCache.read('a', 'a');
        const full = await epubCache.stats();
        const shrink = await epubCache.setLimitBytes(5);
        generation = (await epubCache.settings()).generation;
        await put('version', 'new', 200);
        const older = await put('version', 'old', 100);
        const newSurvives = !!await epubCache.read('version', 'new');
        const oversize = await epubCache.put({ key: 'large', revision: 'a', revisionTime: null, blob: new Blob(['123456']) }, generation);
        await epubCache.clear();
        const stale = await put('late');
        const empty = await epubCache.stats();
        await epubCache.setLimitBytes(0);
        generation = (await epubCache.settings()).generation;
        const disabled = await put('disabled');
        return { evicted, retained, full, shrink, older, newSurvives, oversize, stale, empty, disabled };
    });
    assert.equal(result.evicted, null); assert.equal(result.retained, true);
    assert.deepEqual([result.full.usedBytes, result.full.count], [10, 2]);
    assert.deepEqual([result.shrink.usedBytes, result.shrink.count], [5, 1]);
    assert.equal(result.older.stored, false); assert.equal(result.newSurvives, true);
    assert.equal(result.oversize.reason, 'oversize');
    assert.equal(result.stale.stored, false); assert.equal(result.empty.count, 0);
    assert.equal(result.disabled.stored, false);
});

test('simultaneous readers share one download and clear prevents an in-flight cache resurrection', async () => {
    let release;
    fixture.state.delay = new Promise(resolve => { release = resolve; });
    const second = await context.newPage();
    await Promise.all([page.goto(readerUrl()), second.goto(readerUrl())]);
    await fixture.waitForSourceDownloads(1);
    release(); fixture.state.delay = null;
    await Promise.all([ready(), ready(second)]);
    assert.equal(fixture.state.sourceDownloads, 1);
    assert.match(await contents(second), /Revision A: the complete original EPUB/);
    await second.close();
    await page.evaluate(() => epubCache.clear());
    fixture.state.delay = new Promise(resolve => { release = resolve; });
    await page.reload();
    await fixture.waitForSourceDownloads(2);
    await page.evaluate(() => epubCache.clear());
    release(); fixture.state.delay = null;
    await ready();
    assert.match(await contents(), /Revision A: the complete original EPUB/);
    assert.equal((await stats()).count, 0);
});

test('oversize EPUB remains readable without storage and disabled cache never persists', async () => {
    await page.evaluate(() => epubCache.setLimitBytes(1));
    await page.goto(readerUrl()); await ready();
    assert.match(await contents(), /Revision A: the complete original EPUB/);
    assert.equal((await stats()).count, 0);
    await page.evaluate(() => epubCache.setLimitBytes(0));
    await page.reload(); await ready();
    assert.match(await contents(), /Revision A: the complete original EPUB/);
    assert.equal((await stats()).count, 0);
    assert.equal(fixture.state.sourceDownloads, 2);
});

test('management controls save locally, show usage and remove cached EPUBs', async () => {
    await page.goto(readerUrl()); await ready();
    await page.goto(fixture.origin + '/manage/');
    await page.getByRole('tab', { name: '設定', exact: true }).click();
    await page.locator('#epub-cache-limit-mib').waitFor();
    await page.waitForFunction(() => document.querySelector('#epub-cache-usage').textContent.includes('保存数 1 冊'));
    await page.locator('#epub-cache-limit-mib').fill('2');
    await page.locator('#epub-cache-form button[type=submit]').click();
    await page.waitForFunction(() => document.querySelector('#epub-cache-status').textContent === '保存しました。');
    assert.equal((await stats()).limitBytes, 2 * 1024 * 1024);
    assert.equal(fixture.state.settingsWrites, 0);
    await page.locator('#epub-cache-clear').click();
    await page.getByRole('button', { name: '削除する', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#epub-cache-status').textContent.includes('削除しました'));
    assert.equal((await stats()).count, 0);
    await page.locator('#epub-cache-limit-mib').fill('0');
    await page.locator('#epub-cache-form button[type=submit]').click();
    await page.waitForFunction(() => document.querySelector('#epub-cache-status').textContent.includes('無効化'));
    assert.equal((await stats()).limitBytes, 0);
    assert.equal(fixture.state.settingsWrites, 0);
});

test('a revision changed during generation is not stored under the earlier last_update', async () => {
    let release;
    fixture.state.delay = new Promise(resolve => { release = resolve; });
    await page.goto(readerUrl());
    await fixture.waitForSourceDownloads(1);
    Object.assign(fixture.state, { revision: '2026-01-02T00:00:00Z', edition: 'b' });
    release(); fixture.state.delay = null;
    await ready();
    assert.match(await contents(), /Revision B: the updated EPUB replaces the original/);
    assert.equal((await stats()).count, 0);
    await page.reload(); await ready();
    assert.match(await contents(), /Revision B: the updated EPUB replaces the original/);
    assert.equal((await stats()).count, 1);
    assert.equal(fixture.state.sourceDownloads, 2);
});

test('music deep links and history navigation keep the current audio playing', async () => {
    fixture.state.cds = [{
        id: 1, title: 'SPA playback album', media_type: 'cd',
        tracks: [{ id: 1, track_number: 1, title: 'Continuous track', file_hash: 'fixture.wav', file_name: 'fixture.wav', duration_seconds: 20 }],
    }];
    fixture.state.catalogue = [{ id: 1, title: 'Immutable S3 EPUB', authors: [] }];
    fixture.state.authors = [{ id: 7, name: 'SPA fixture artist' }];
    try {
        await page.goto(fixture.origin + '/music?view=grid');
        const play = page.getByRole('button', { name: 'SPA playback albumを再生' });
        await play.click({ timeout: 5000 });
        const playback = await page.evaluateHandle(() => {
            const { engine } = window.DantalianApp.audioRuntime;
            return { engine, audio: engine.audio, track: engine.current() };
        });
        await page.waitForFunction(({ audio }) => !audio.paused && audio.currentTime > 0, playback, { timeout: 5000 });
        const start = await playback.evaluate(({ audio }) => audio.currentTime);
        await page.getByRole('button', { name: '一覧に戻る' }).click();
        await page.locator('#nav-authors').click();
        await page.getByText('SPA fixture artist', { exact: true }).waitFor({ timeout: 5000 });
        await page.goBack();
        await play.waitFor({ timeout: 5000 });
        assert.equal(new URL(page.url()).search, '?view=grid');

        const assertPlayback = async (route) => assert.equal(
            await playback.evaluate(({ engine, audio, track }) =>
                window.DantalianApp.audioRuntime.engine === engine
                && engine.audio === audio && engine.current() === track && !audio.paused), true, route);
        for (const [nav, visible] of [
            ['home', page.locator('#book-grid').getByText('Immutable S3 EPUB', { exact: true })],
            ['books', page.getByRole('link', { name: 'Immutable S3 EPUBを読む' })],
            ['register', page.locator('#register-form')],
            ['manage', page.getByRole('tab', { name: '設定', exact: true })],
            ['licenses', page.getByRole('heading', { name: 'ライセンス', exact: true })],
        ]) {
            await page.locator(`#nav-${nav}`).click({ timeout: 5000 });
            await visible.waitFor({ timeout: 5000 });
            await page.locator(`#nav-${nav}[aria-current=page]`).waitFor({ timeout: 5000 });
            await assertPlayback(nav);
        }
        await page.locator('#nav-home').click({ timeout: 5000 });
        await page.locator('#book-grid').getByText('Immutable S3 EPUB', { exact: true }).click({ timeout: 5000 });
        await page.getByRole('link', { name: '編集', exact: true }).click({ timeout: 5000 });
        await page.locator('#edit-form').waitFor({ timeout: 5000 });
        await assertPlayback('edit');
        await page.locator('#nav-music').click({ timeout: 5000 });
        await play.waitFor({ timeout: 5000 });
        await assertPlayback('music');
        assert.ok(await playback.evaluate(({ audio }) => audio.currentTime) > start);
    } finally {
        fixture.state.cds = [];
        fixture.state.authors = [];
        fixture.state.catalogue = [];
    }
});

test('cancelling browser Back keeps unsaved registration input and its URL', async () => {
    await page.goto(fixture.origin + '/');
    await page.locator('#nav-register').click({ timeout: 5000 });
    const isbn = page.getByRole('textbox', { name: 'ISBN', exact: true });
    await isbn.fill('9784000000000');
    await page.goBack();
    await page.getByRole('button', { name: 'キャンセル', exact: true }).click({ timeout: 5000 });
    await page.waitForURL('**/register/', { timeout: 5000 });
    assert.equal(await isbn.inputValue(), '9784000000000');
    await page.goBack();
    await page.getByRole('button', { name: 'OK', exact: true }).click({ timeout: 5000 });
    await page.getByRole('heading', { name: /登録済み一覧/ }).waitFor({ timeout: 5000 });
});

test('an active shell refuses an uncached page module from a different generation', async () => {
    await page.goto(fixture.origin + '/');
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), undefined, { timeout: 8000 });
    const originalVersion = fixture.state.assetVersion;
    try {
        fixture.state.assetVersion = 'cache-fixture-next';
        await page.evaluate(async () => (await navigator.serviceWorker.ready).update());
        const update = page.getByRole('button', { name: '更新する' });
        await update.waitFor({ timeout: 8000 });
        await page.locator('#nav-music').click({ timeout: 5000 });
        await page.getByRole('heading', { name: '読み込みに失敗しました' }).waitFor({ timeout: 5000 });
        await update.click();
        await page.getByRole('heading', { name: /音楽/ }).waitFor({ timeout: 8000 });
        assert.equal(new URL(page.url()).pathname, '/music/');
    } finally {
        fixture.state.assetVersion = originalVersion;
    }
});

test('reader launch from the catalogue retains the filtered return URL', async () => {
    fixture.state.catalogue = [{ id: 1, title: 'Immutable S3 EPUB', authors: [] }];
    try {
        await page.goto(fixture.origin + '/books?q=Immutable&view=grid');
        await page.locator('#book-grid').getByText('Immutable S3 EPUB', { exact: true }).click({ timeout: 5000 });
        await ready();
        const reader = page.frames().find(frame => frame.url().includes('dantalian.html'));
        assert.ok(reader, 'reader iframe');
        assert.equal(new URL(reader.url()).searchParams.get('host-return-to'), '/books/?q=Immutable&view=grid');
        assert.equal(new URL(page.url()).pathname, '/reader/');
        await page.goBack();
        await page.locator('#book-grid').getByText('Immutable S3 EPUB', { exact: true }).waitFor();
        assert.equal(new URL(page.url()).search, '?q=Immutable&view=grid');
    } finally {
        fixture.state.catalogue = [];
    }
});

test('phone hardware keeps bottom navigation when desktop mode forces a wide viewport', async () => {
    const desktopMode = await browser.newContext({
        viewport: { width: 980, height: 1600 },
        screen: { width: 412, height: 915 },
        isMobile: true,
        hasTouch: true,
    });
    try {
        const mobile = await desktopMode.newPage();
        await mobile.goto(fixture.origin + '/login');
        await mobile.goto(fixture.origin + '/');
        await mobile.locator('nav').waitFor({ timeout: 5000 });
        const state = await mobile.evaluate(() => {
            const navigation = document.querySelector('nav');
            const style = getComputedStyle(navigation);
            const icon = document.querySelector('.nav-icon');
            return {
                innerWidth,
                screenWidth: screen.width,
                position: style.position,
                bottom: style.bottom,
                iconDisplay: getComputedStyle(icon).display,
            };
        });
        assert.equal(state.innerWidth, 980);
        assert.equal(state.screenWidth, 412);
        assert.equal(state.position, 'fixed');
        assert.equal(state.bottom, '0px');
        assert.equal(state.iconDisplay, 'block');
    } finally {
        await desktopMode.close();
    }
});

test('the visited settings view reloads offline with its saved reader preference', async () => {
    await page.goto(fixture.origin + '/manage/?tab=settings');
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
    await page.reload();
    const direction = page.getByRole('button', { name: '左読み（左 → 右）' });
    await direction.click({ timeout: 5000 });
    assert.equal(await direction.getAttribute('aria-pressed'), 'true');
    await context.setOffline(true);
    await page.reload();
    await direction.waitFor({ timeout: 5000 });
    assert.equal(await direction.getAttribute('aria-pressed'), 'true');
});

test('a waiting PWA update reloads only when the user accepts it', async () => {
    await page.goto(fixture.origin + '/manage/?tab=settings');
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), undefined, { timeout: 8000 });
    const originalVersion = fixture.state.assetVersion;
    const originalDocument = await page.evaluate(() => performance.timeOrigin);
    try {
        fixture.state.assetVersion = 'cache-fixture-next';
        await page.evaluate(async () => (await navigator.serviceWorker.ready).update());
        const update = page.getByRole('button', { name: '更新する' });
        await update.waitFor({ timeout: 8000 });
        assert.equal(await page.evaluate(() => performance.timeOrigin), originalDocument);
        assert.equal(await page.evaluate(() => window.DANTALIAN_ASSET_CACHE_KEY), originalVersion);
        await update.click();
        await page.waitForFunction(() => window.DANTALIAN_ASSET_CACHE_KEY === 'cache-fixture-next', undefined, { timeout: 8000 });
        assert.notEqual(await page.evaluate(() => performance.timeOrigin), originalDocument);
        assert.equal(new URL(page.url()).search, '?tab=settings');
    } finally {
        fixture.state.assetVersion = originalVersion;
    }
});
