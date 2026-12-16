// 音声のオフラインキャッシュ。
// 大きな音声本体は IndexedDB、一覧・容量確認用の軽い管理情報は localStorage に保存する。

const AUDIO_CACHE_DB_NAME = "dantalian-audio-cache-v2";
const AUDIO_CACHE_DB_VERSION = 1;
const AUDIO_CACHE_STORE = "tracks";
const AUDIO_CACHE_MANIFEST_KEY = "dantalian_audio_cache_manifest_v2";
const AUDIO_CACHE_FETCH_TIMEOUT_MS = 120_000;
const AUDIO_PREFETCH_FETCH_TIMEOUT_MS = 30_000;
const AUDIO_PREFETCH_MAX_TRACK_BYTES = 64 * 1024 * 1024;

let audioCacheDbPromise = null;

function notifyAudioCacheChanged() {
    try {
        const target = typeof globalThis !== "undefined" ? globalThis : null;
        if (!target || typeof target.dispatchEvent !== "function") return;
        const event = typeof CustomEvent === "function"
            ? new CustomEvent("dantalian:audio-cache-changed")
            : new Event("dantalian:audio-cache-changed");
        target.dispatchEvent(event);
    } catch {
        // 通知失敗でキャッシュ操作を止めない。
    }
}

function isAudioCacheBlob(value) {
    return value && typeof value.size === "number" && value.size > 0;
}

function openAudioCacheDb() {
    if (typeof indexedDB === "undefined") {
        return Promise.reject(new Error("このブラウザは音声キャッシュに対応していません"));
    }
    if (audioCacheDbPromise) return audioCacheDbPromise;

    audioCacheDbPromise = new Promise((resolve, reject) => {
        const request = indexedDB.open(AUDIO_CACHE_DB_NAME, AUDIO_CACHE_DB_VERSION);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(AUDIO_CACHE_STORE)) {
                db.createObjectStore(AUDIO_CACHE_STORE, { keyPath: "fileHash" });
            }
        };
        request.onsuccess = () => {
            const db = request.result;
            db.onversionchange = () => db.close();
            resolve(db);
        };
        request.onblocked = () => {
            audioCacheDbPromise = null;
            reject(new Error("音声キャッシュDBが別のタブで使用中です"));
        };
        request.onerror = () => {
            audioCacheDbPromise = null;
            reject(request.error || new Error("音声キャッシュDBを開けません"));
        };
    });
    return audioCacheDbPromise;
}

function readAudioCacheManifest() {
    try {
        const value = JSON.parse(localStorage.getItem(AUDIO_CACHE_MANIFEST_KEY) || "{}");
        return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
        return {};
    }
}

function writeAudioCacheManifest(manifest) {
    try {
        localStorage.setItem(AUDIO_CACHE_MANIFEST_KEY, JSON.stringify(manifest));
    } catch {
        // IndexedDB が本体の正であり、localStorage は補助的な管理情報なので保存失敗を許容する。
    }
}

async function readAudioCacheRecord(fileHash) {
    const db = await openAudioCacheDb();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(AUDIO_CACHE_STORE, "readonly");
        const request = transaction.objectStore(AUDIO_CACHE_STORE).get(fileHash);
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error || new Error("音声キャッシュを読み込めません"));
    });
}

async function writeAudioCacheRecord(record) {
    const db = await openAudioCacheDb();
    await new Promise((resolve, reject) => {
        const transaction = db.transaction(AUDIO_CACHE_STORE, "readwrite");
        transaction.objectStore(AUDIO_CACHE_STORE).put(record);
        transaction.oncomplete = resolve;
        transaction.onerror = () => reject(transaction.error || new Error("音声キャッシュを保存できません"));
        transaction.onabort = () => reject(transaction.error || new Error("音声キャッシュの保存が中断されました"));
    });

    const manifest = readAudioCacheManifest();
    manifest[record.fileHash] = {
        format: record.format,
        size: record.size,
        cachedAt: record.cachedAt,
        trackId: record.trackId ?? null,
        cdId: record.cdId ?? null,
        title: record.title || "",
    };
    writeAudioCacheManifest(manifest);
    notifyAudioCacheChanged();
}

async function deleteAudioCacheRecord(fileHash) {
    const db = await openAudioCacheDb();
    await new Promise((resolve, reject) => {
        const transaction = db.transaction(AUDIO_CACHE_STORE, "readwrite");
        transaction.objectStore(AUDIO_CACHE_STORE).delete(fileHash);
        transaction.oncomplete = resolve;
        transaction.onerror = () => reject(transaction.error || new Error("音声キャッシュを削除できません"));
        transaction.onabort = () => reject(transaction.error || new Error("音声キャッシュの削除が中断されました"));
    });

    const manifest = readAudioCacheManifest();
    delete manifest[fileHash];
    writeAudioCacheManifest(manifest);
    notifyAudioCacheChanged();
}

function audioCacheUsesCompressedVariant(track) {
    return typeof audioDataSaverPolicy !== "undefined"
        && audioDataSaverPolicy.enabled
        && audioDataSaverPolicy.extensions.has(audioTrackExtension(track));
}

function audioCacheRecordIsUsable(track, record) {
    if (!isAudioCacheBlob(record?.blob)) return false;
    if (!audioCacheUsesCompressedVariant(track)) return record.format === "original";
    if (record.format !== "opus" && record.format !== "aac") return false;
    // このブラウザが復号できない形式のキャッシュを先に再生すると読み込みが失敗し、
    // 配信元の候補へ落ちる。再生できないキャッシュは優先も利用もしない。
    return audioVariantCanPlay(record.format);
}


function audioCacheOriginalUrl(fileHash) {
    return `/audio/${encodeURIComponent(fileHash)}`;
}

function audioCacheEncodedUrl(fileHash, extension, format) {
    const query = new URLSearchParams({
        ext: extension,
        format,
        cache: "true",
        wait: "true",
    });
    return `/api/audio/stream/${encodeURIComponent(fileHash)}?${query.toString()}`;
}

function audioCacheHashStem(fileHash) {
    const dot = fileHash.lastIndexOf(".");
    return dot > 0 ? fileHash.slice(0, dot) : fileHash;
}

function audioCacheIsEncodedResponse(response, fileHash, format) {
    try {
        const path = new URL(response.url, window.location.href).pathname;
        const fileName = `${audioCacheHashStem(fileHash)}.${format}`;
        const expected = `/audio/encoded/${format}/${fileName}`;
        return path === expected || path.endsWith(expected);
    } catch {
        return false;
    }
}

async function fetchAudioCacheCandidate(url, timeoutMs = AUDIO_CACHE_FETCH_TIMEOUT_MS) {
    if (typeof AbortController === "undefined") {
        return fetch(url, {
            cache: "no-store",
            credentials: "same-origin",
        });
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, {
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
        });
    } finally {
        clearTimeout(timeout);
    }
}

function audioCacheCandidates(track, playability = null) {
    const fileHash = String(track?.file_hash || "");
    if (!fileHash) return [];
    const extension = audioTrackExtension(track);
    if (!audioCacheUsesCompressedVariant(track)) {
        return [{ format: "original", mime: "application/octet-stream", url: audioCacheOriginalUrl(fileHash) }];
    }
    const formats = playability?.preferred_format === "aac"
        ? ["aac", "opus"]
        : ["opus", "aac"];
    const candidates = formats.map((format) => ({
        format,
        mime: AUDIO_VARIANT_MIME_TYPES[format]?.[0] || "application/octet-stream",
        url: audioCacheEncodedUrl(fileHash, extension, format),
    }));
    return candidates;
}

async function cacheAudioTrack(track, context = {}) {
    const fileHash = String(track?.file_hash || "");
    if (!fileHash) return { ok: false, error: "音声ファイルがありません" };

    const existing = await readAudioCacheRecord(fileHash).catch(() => null);
    if (audioCacheRecordIsUsable(track, existing)) {
        return { ok: true, format: existing.format, size: existing.size, reused: true };
    }

    let playability = null;
    const compressedVariant = audioCacheUsesCompressedVariant(track);
    if (compressedVariant && typeof fetchAudioPlayability === "function") {
        playability = await fetchAudioPlayability(track, audioTrackExtension(track));
    }
    let lastError = null;
    let playableCompressed = false;
    for (const candidate of audioCacheCandidates(track, playability)) {
        if (candidate.format !== "original") {
            if (!audioVariantCanPlay(candidate.format)) continue;
            playableCompressed = true;
        }

        try {
            const response = await fetchAudioCacheCandidate(candidate.url);
            if (!response.ok) {
                lastError = new Error(`HTTP ${response.status}`);
                continue;
            }
            // エンコード失敗時のAPIは原音へリダイレクトするため、opus/aacとして保存しない。
            if (candidate.format !== "original" && !audioCacheIsEncodedResponse(response, fileHash, candidate.format)) {
                lastError = new Error(`${candidate.format} が生成されませんでした`);
                continue;
            }

            const blob = await response.blob();
            if (!blob.size) {
                lastError = new Error("空の音声データです");
                continue;
            }
            const record = {
                fileHash,
                blob,
                format: candidate.format,
                mime: blob.type || candidate.mime,
                size: blob.size,
                cachedAt: new Date().toISOString(),
                trackId: track.id ?? null,
                cdId: context.cdId ?? null,
                title: track.title || "",
            };
            await writeAudioCacheRecord(record);
            return { ok: true, format: record.format, size: record.size, reused: false };
        } catch (error) {
            lastError = error instanceof Error ? error : new Error(String(error));
        }
    }

    if (!lastError && compressedVariant && !playableCompressed) {
        return { ok: false, error: "このブラウザは省データ再生の圧縮音声を再生できません" };
    }
    return { ok: false, error: lastError?.message || "再生可能な音声を取得できませんでした" };
}

// 次曲先読み専用に音声本体をメモリ上の Blob URL として取得する。
// 明示キャッシュではないため IndexedDB へは書き込まず、世代交代時は objectURL の解放に任せる。
async function fetchAudioPrefetchSource(track) {
    const fileHash = String(track?.file_hash || "");
    if (!fileHash || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return null;

    const playability = await fetchAudioPlayabilityCached(track, audioTrackExtension(track));
    for (const candidate of audioCacheCandidates(track, playability)) {
        if (candidate.format !== "original" && !audioVariantCanPlay(candidate.format)) continue;
        const knownSize = Number(playability?.[candidate.format]?.size_bytes);
        if (Number.isFinite(knownSize) && knownSize > AUDIO_PREFETCH_MAX_TRACK_BYTES) continue;

        try {
            const response = await fetchAudioCacheCandidate(candidate.url, AUDIO_PREFETCH_FETCH_TIMEOUT_MS);
            if (!response.ok) continue;
            // エンコード失敗時のAPIは原音へリダイレクトするため、opus/aacとして採用しない。
            if (candidate.format !== "original" && !audioCacheIsEncodedResponse(response, fileHash, candidate.format)) {
                continue;
            }

            const blob = await response.blob();
            if (!blob || !blob.size) continue;
            return {
                url: URL.createObjectURL(blob),
                format: candidate.format,
                size: blob.size,
            };
        } catch {
            // 次の候補を試す。先読みは失敗しても再生側が通常のネットワーク候補へ落ちる。
        }
    }
    return null;
}

async function cacheAudioAlbum(cd, onProgress) {
    const tracks = [...new Map(
        (cd?.tracks || [])
            .filter((track) => track && track.file_hash)
            .map((track) => [String(track.file_hash), track])
    ).values()];
    const results = [];
    for (let index = 0; index < tracks.length; index += 1) {
        const track = tracks[index];
        if (typeof onProgress === "function") {
            onProgress({ index: index + 1, total: tracks.length, track, phase: "start" });
        }
        const result = await cacheAudioTrack(track, { cdId: cd?.id });
        results.push({ track, ...result });
        if (typeof onProgress === "function") {
            onProgress({ index: index + 1, total: tracks.length, track, result, phase: "complete" });
        }
    }
    return {
        total: tracks.length,
        results,
        succeeded: results.filter((item) => item.ok),
        failed: results.filter((item) => !item.ok),
    };
}

async function getAudioCacheStatus(tracks) {
    const uniqueTracks = [...new Map(
        (tracks || [])
            .filter((track) => track && track.file_hash)
            .map((track) => [String(track.file_hash), track])
    ).values()];
    const records = await Promise.all(uniqueTracks.map((track) =>
        readAudioCacheRecord(String(track.file_hash)).catch(() => null)
    ));
    const cached = records.filter((record, index) =>
        audioCacheRecordIsUsable(uniqueTracks[index], record)
    );
    return {
        total: uniqueTracks.length,
        cached: cached.length,
        allCached: uniqueTracks.length > 0 && cached.length === uniqueTracks.length,
        bytes: cached.reduce((sum, record) => sum + (Number(record.size) || record.blob.size || 0), 0),
        formats: cached.reduce((map, record) => {
            map[record.format] = (map[record.format] || 0) + 1;
            return map;
        }, {}),
    };
}

// キャッシュ済み音声のメタ情報を一覧で返す。オフライン時の再生可否表示用。
async function getAudioCacheSnapshot() {
    const snapshot = {};
    if (typeof indexedDB === "undefined") return snapshot;
    try {
        const db = await openAudioCacheDb();
        await new Promise((resolve) => {
            let settled = false;
            const finish = () => {
                if (settled) return;
                settled = true;
                resolve();
            };
            let transaction;
            try {
                transaction = db.transaction(AUDIO_CACHE_STORE, "readonly");
            } catch {
                finish();
                return;
            }
            const request = transaction.objectStore(AUDIO_CACHE_STORE).openCursor();
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) return;
                const record = cursor.value || {};
                const fileHash = String(record.fileHash || cursor.key || "");
                const size = Number(record.size) || (record.blob && Number(record.blob.size)) || 0;
                if (fileHash && isAudioCacheBlob(record.blob) && size > 0) {
                    snapshot[fileHash] = {
                        format: String(record.format || "original"),
                        size,
                    };
                }
                cursor.continue();
            };
            request.onerror = finish;
            transaction.oncomplete = finish;
            transaction.onerror = finish;
            transaction.onabort = finish;
        });
    } catch {
        return {};
    }
    return snapshot;
}

// スナップショット上で、このブラウザの現在の省データ設定に合うキャッシュがあるか。
function audioCacheHasTrack(snapshot, track) {
    const fileHash = String(track?.file_hash || "");
    if (!fileHash || !snapshot || typeof snapshot !== "object") return false;
    const entry = snapshot[fileHash];
    if (!entry) return false;
    const size = Number(entry.size);
    if (!Number.isFinite(size) || size <= 0) return false;
    return audioCacheRecordIsUsable(track, {
        format: entry.format || "original",
        blob: { size },
    });
}

async function deleteAudioCacheAlbum(cd) {
    const hashes = [...new Set(
        (cd?.tracks || [])
            .filter((track) => track && track.file_hash)
            .map((track) => String(track.file_hash))
    )];
    for (const hash of hashes) {
        await deleteAudioCacheRecord(hash);
    }
    return hashes.length;
}

async function getCachedAudioSource(track) {
    const fileHash = String(track?.file_hash || "");
    if (!fileHash || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return null;
    const record = await readAudioCacheRecord(fileHash).catch(() => null);
    if (!audioCacheRecordIsUsable(track, record)) return null;
    return {
        url: URL.createObjectURL(record.blob),
        format: record.format,
        size: Number(record.size) || record.blob.size,
    };
}

function releaseCachedAudioSource(sourceUrl) {
    if (!sourceUrl || typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
    URL.revokeObjectURL(sourceUrl);
}
