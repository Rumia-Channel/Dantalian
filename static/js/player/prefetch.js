// 再生キューの先読み。
// 直近の曲の再生を優先するため、軽量なメタデータ解決と音声本体の Blob URL 化を段階的に行う。
//   1. 再生可否APIの解決 (音声本体は取得しない)
//   2. IndexedDB キャッシュ済み音声、または画面表示中に取得した音声本体の Blob URL 化 (最大 maxBlobUrls 件)
// キュー・シャッフル・リピート・省データ設定が変わるたびに世代を進め、
// 古い世代の完了結果は捨てて、漏れた Blob URL は必ず解放する。

const AUDIO_PREFETCH_DEFAULT_LOOKAHEAD_METADATA = 12;
const AUDIO_PREFETCH_DEFAULT_LOOKAHEAD_BLOB = 3;
const AUDIO_PREFETCH_DEFAULT_MAX_CONCURRENCY = 2;
const AUDIO_PREFETCH_DEFAULT_MAX_BLOB_URLS = 4;
const AUDIO_PREFETCH_GLOBALS = typeof globalThis !== "undefined"
    ? globalThis
    : (typeof self !== "undefined" ? self : this);

// グローバル関数を引くときは必ず globalThis 経由で参照する。
// (vm では別スクリプトの宣言的バインディングが古い値を見ることがあるため)
function audioPrefetchGlobal(name) {
    if (!AUDIO_PREFETCH_GLOBALS) return null;
    const value = AUDIO_PREFETCH_GLOBALS[name];
    return typeof value === "function" ? value : null;
}

function audioPrefetchDocumentHidden() {
    const doc = AUDIO_PREFETCH_GLOBALS && AUDIO_PREFETCH_GLOBALS.document;
    if (doc) return doc.hidden === true;
    try {
        return typeof document !== "undefined" && document.hidden === true;
    } catch (error) {
        return false;
    }
}

function audioPrefetchPositiveInteger(value, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 1) return fallback;
    return Math.floor(number);
}

function audioPrefetchFileHash(track) {
    return String(track?.file_hash || "");
}

// キューの論理エントリ ({ track, album }) とトラックそのものの両方を受け付ける。
function audioPrefetchTrackOf(entry) {
    if (!entry || typeof entry !== "object") return null;
    const track = entry.track && typeof entry.track === "object" ? entry.track : entry;
    return audioPrefetchFileHash(track) ? track : null;
}

function audioPrefetchEntryKey(entry) {
    const track = audioPrefetchTrackOf(entry);
    if (!track) return "";
    const id = track.id;
    if (id !== null && id !== undefined) return `id:${String(id)}`;
    return `hash:${audioPrefetchFileHash(track)}`;
}

function audioPrefetchEntryNo(entry) {
    const value = entry && typeof entry === "object" ? entry.no : undefined;
    return value === null || value === undefined ? null : value;
}

class AudioPrefetchManager {
    constructor(options = {}) {
        const settings = options && typeof options === "object" ? options : {};
        this.lookaheadMetadata = audioPrefetchPositiveInteger(
            settings.lookaheadMetadata,
            AUDIO_PREFETCH_DEFAULT_LOOKAHEAD_METADATA,
        );
        this.lookaheadBlob = audioPrefetchPositiveInteger(
            settings.lookaheadBlob,
            AUDIO_PREFETCH_DEFAULT_LOOKAHEAD_BLOB,
        );
        this.maxConcurrency = audioPrefetchPositiveInteger(
            settings.maxConcurrency,
            AUDIO_PREFETCH_DEFAULT_MAX_CONCURRENCY,
        );
        this.maxBlobUrls = audioPrefetchPositiveInteger(
            settings.maxBlobUrls,
            AUDIO_PREFETCH_DEFAULT_MAX_BLOB_URLS,
        );
        this.dependsOnPolicy = settings.dependsOnPolicy !== false;
        // key -> 解決中の軽量ジョブ
        this._metadata = new Map();
        // key -> 予定済み / 取得中の Blob エントリ
        this._blobs = new Map();
        this._generation = 0;
        this._sequence = 0;
        this._scheduledKey = null;
        this._metadataQueue = [];
        this._metadataRunning = 0;
        this._blobQueue = [];
        this._blobRunning = 0;
        this._disposed = false;
    }

    // 省データ設定が変わると候補が変わるため、並びが同じでも作り直す。
    schedule(entries) {
        if (this._disposed) return;
        const list = Array.isArray(entries) ? entries : [];
        const policyStamp = this.dependsOnPolicy ? AudioPrefetchManager._policyStamp() : "";
        const keys = [];
        const seen = new Set();
        for (const entry of list) {
            const key = audioPrefetchEntryKey(entry);
            if (!key || seen.has(key)) continue;
            seen.add(key);
            keys.push(key);
        }
        const nextKey = `${policyStamp}|${keys.join("\n")}`;
        if (nextKey === this._scheduledKey) return;
        const policyChanged = this._lastPolicyStamp !== undefined && this._lastPolicyStamp !== policyStamp;
        this._lastPolicyStamp = policyStamp;
        this._scheduledKey = nextKey;
        this._restart(list, !policyChanged);
    }

    // 省データ設定の現在値を読む。globalThis を優先し、辞書的にしか見えない環境でも読めるようにする。
    static _policyStamp() {
        let current = AUDIO_PREFETCH_GLOBALS ? AUDIO_PREFETCH_GLOBALS.audioDataSaverPolicy : undefined;
        if (current === undefined) {
            try {
                // 辞書環境 (vm) では別スクリプトのバインディング経由で取得する。
                current = new Function("return typeof audioDataSaverPolicy === 'undefined' ? undefined : audioDataSaverPolicy")();
            } catch (error) {
                current = undefined;
            }
        }
        if (!current) return "0:";
        const extensions = current.extensions && typeof current.extensions.forEach === "function"
            ? [...current.extensions]
            : [];
        return `${current.enabled ? "1" : "0"}:${extensions.sort().join(",")}`;
    }

    // 予定済みの先読みを取り出す。取り出した Blob URL の所有権は呼び出し側へ移る。
    take(entry) {
        const key = audioPrefetchEntryKey(entry);
        if (!key) return null;
        this._metadata.delete(key);
        const prepared = this._blobs.get(key);
        if (!prepared) return null;
        this._blobs.delete(key);
        // 取り出し後に非同期の Blob 取得が完了しても、その URL は二重管理しない。
        prepared.state = "exclusive";
        return prepared;
    }

    // エンジンが同期クリティカルパスで使う統合結果 ({ urls, sizes, cachedUrl, cachedFormat, fromPlayabilityCache, fromPrefetch })。
    // 事前解決 (Blob URL またはキャッシュ済み playability) が無ければ null を返す。
    takeResolved(entry) {
        const track = audioPrefetchTrackOf(entry);
        if (!track) return null;
        const prepared = this.take(entry);
        const cachedReady = prepared && prepared.state === "exclusive" && prepared.url ? prepared : null;
        if (prepared && !cachedReady) {
            // まだ読み込み中だったレコードは後着完了時に破棄されるよう所有権を戻す。
            prepared.state = "revoked";
        }
        const sync = this.resolveSyncFallback(entry);
        if (!cachedReady && !sync.fromPlayabilityCache) return null;
        const urls = cachedReady ? [cachedReady.url, ...sync.urls] : [...sync.urls];
        const sizes = cachedReady ? [cachedReady.size ?? null, ...sync.sizes] : [...sync.sizes];
        return {
            entry,
            urls,
            sizes,
            cachedUrl: cachedReady ? cachedReady.url : null,
            cachedFormat: cachedReady ? cachedReady.format : null,
            fromPlayabilityCache: sync.fromPlayabilityCache,
            fromPrefetch: Boolean(cachedReady || sync.fromPlayabilityCache),
            audioBodyReady: Boolean(cachedReady),
        };
    }

    peek(entry) {
        const key = audioPrefetchEntryKey(entry);
        if (!key) return null;
        return this._blobs.get(key) || null;
    }

    // 音声本体の Blob URL が取得完了しているか。再生可否メタデータだけの
    // 準備完了 (playability cache) とは明確に区別する。
    isBodyReady(entry) {
        const prepared = this.peek(entry);
        return Boolean(prepared && prepared.state === "ready" && prepared.url);
    }

    // 非同期解決を待てない場面 (画面ロック中等) 向けの同期フォールバック候補。
    resolveSyncFallback(entry) {
        const track = audioPrefetchTrackOf(entry);
        if (!track) return { urls: [], sizes: [], fromPlayabilityCache: false };
        const sync = audioPrefetchGlobal("audioSourceSelectionSync");
        if (sync) {
            const selection = sync(track);
            return {
                urls: Array.isArray(selection?.urls) ? [...selection.urls] : [],
                sizes: Array.isArray(selection?.sizes) ? [...selection.sizes] : [],
                fromPlayabilityCache: Boolean(selection?.fromPlayabilityCache),
            };
        }
        const candidates = audioPrefetchGlobal("audioSourceCandidates");
        return {
            urls: candidates ? [...candidates(track)] : [],
            sizes: [],
            fromPlayabilityCache: false,
        };
    }

    invalidateAll() {
        if (this._disposed) return;
        this._scheduledKey = null;
        this._restart([]);
    }

    // 個別の音声が差し替わった場合に、そのファイル由来の先読みだけを捨てる。
    invalidateFileHash(fileHash) {
        const hash = String(fileHash || "");
        if (!hash) return;
        for (const [key, job] of this._metadata) {
            if (job.fileHash === hash) this._metadata.delete(key);
        }
        for (const [key, prepared] of this._blobs) {
            if (prepared.fileHash !== hash) continue;
            this._blobs.delete(key);
            this._releaseEntry(prepared);
        }
    }

    pendingCount() {
        return this._metadata.size + this._blobQueue.length;
    }

    dispose() {
        if (this._disposed) return;
        this._scheduledKey = null;
        this._restart([]);
        this._disposed = true;
        this._metadata.clear();
        this._blobs.clear();
        this._metadataQueue = [];
        this._blobQueue = [];
    }

    // ---- 内部実装 ----

    // 世代を進め、不要な仕事を捨てる。ポリシー不変で次ウィンドウにも残る準備済み Blob URL は再利用し、
    // ウィンドウ外へ落ちた Blob URL は即座に解放する。
    _restart(entries, reuseReadyBlobs = false) {
        this._generation += 1;
        const previousBlobs = reuseReadyBlobs ? new Map(this._blobs) : new Map();
        if (!reuseReadyBlobs) {
            for (const prepared of this._blobs.values()) this._releaseEntry(prepared);
        }
        this._blobs.clear();
        this._metadata.clear();
        this._metadataQueue = [];
        this._blobQueue = [];
        this._sequence = 0;

        const seen = new Set();
        const items = [];
        for (const entry of entries) {
            const track = audioPrefetchTrackOf(entry);
            const key = audioPrefetchEntryKey(entry);
            if (!track || !key || seen.has(key)) continue;
            seen.add(key);
            items.push({
                key,
                entry,
                entryNo: audioPrefetchEntryNo(entry),
                track,
                fileHash: audioPrefetchFileHash(track),
                sequence: this._sequence,
                generation: this._generation,
            });
            this._sequence += 1;
        }

        // Blob 枠は先頭の何件かを確保する。順序は並び順で固定し、
        // 既に ready な同一キー・同一ハッシュの Blob URL があれば再利用して IDB 再読込を避ける。
        const keptKeys = new Set();
        for (const item of items.slice(0, this.lookaheadBlob)) {
            const existing = previousBlobs.get(item.key);
            if (existing && existing.state === "ready" && existing.url && existing.fileHash === item.fileHash) {
                existing.entry = item.entry;
                existing.entryNo = item.entryNo;
                existing.track = item.track;
                existing.sequence = item.sequence;
                existing.generation = item.generation;
                this._blobs.set(item.key, existing);
                keptKeys.add(item.key);
                continue;
            }
            const record = {
                key: item.key,
                entry: item.entry,
                entryNo: item.entryNo,
                track: item.track,
                fileHash: item.fileHash,
                sequence: item.sequence,
                generation: item.generation,
                format: null,
                size: null,
                url: null,
                state: "pending",
            };
            this._blobs.set(item.key, record);
            this._blobQueue.push(item);
        }
        if (reuseReadyBlobs) {
            for (const [key, prepared] of previousBlobs) {
                if (!keptKeys.has(key)) this._releaseEntry(prepared);
            }
        }
        for (const item of items.slice(0, this.lookaheadMetadata)) {
            this._metadata.set(item.key, item);
            this._metadataQueue.push(item);
        }
        this._pumpMetadata();
        this._pumpBlobs();
    }

    // 軽量ジョブは maxConcurrency 件まで走らせる。
    _pumpMetadata() {
        while (
            !this._disposed
            && this._metadataRunning < this.maxConcurrency
            && this._metadataQueue.length > 0
        ) {
            const item = this._metadataQueue.shift();
            if (!this._metadata.has(item.key)) continue;
            this._metadataRunning += 1;
            this._runMetadata(item);
        }
    }

    _runMetadata(item) {
        const generation = item.generation;
        const getCached = audioPrefetchGlobal("getCachedAudioPlayability");
        const fetchCached = audioPrefetchGlobal("fetchAudioPlayabilityCached");
        const fetchDirect = audioPrefetchGlobal("fetchAudioPlayability");
        const extensionOf = audioPrefetchGlobal("audioTrackExtension");
        let pending;
        try {
            const known = getCached ? getCached(item.track) : null;
            if (known) {
                pending = Promise.resolve(known);
            } else if (fetchCached) {
                pending = fetchCached(item.track, extensionOf ? extensionOf(item.track) : "");
            } else if (fetchDirect) {
                pending = fetchDirect(item.track, extensionOf ? extensionOf(item.track) : "");
            } else {
                pending = Promise.resolve(null);
            }
        } catch (error) {
            pending = Promise.resolve(null);
        }
        Promise.resolve(pending)
            .catch(() => null)
            .then(() => {
                if (generation === this._generation) this._metadata.delete(item.key);
            })
            .finally(() => {
                this._metadataRunning = Math.max(0, this._metadataRunning - 1);
                if (!this._disposed) this._pumpMetadata();
            });
    }

    // Blob 取得の全体は maxBlobUrls 件まで。スロットの順序 (sequence) だけで決まる。
    _pumpBlobs() {
        while (!this._disposed && this._blobQueue.length > 0) {
            const next = this._blobQueue[0];
            if (this._blobRunning >= this.maxConcurrency) return;
            if (!this._blobSlotAvailable(next.sequence)) return;
            this._blobQueue.shift();
            const record = this._blobs.get(next.key);
            if (!record || record.generation !== this._generation) continue;
            this._blobRunning += 1;
            this._runBlob(record);
        }
    }

    _blobSlotAvailable(sequence) {
        let earlier = 0;
        for (const record of this._blobs.values()) {
            if (record.sequence >= sequence) continue;
            if (record.state === "exclusive" || record.state === "ready") earlier += 1;
        }
        return earlier < this.maxBlobUrls;
    }

    _runBlob(record) {
        const generation = record.generation;
        const getCached = audioPrefetchGlobal("getCachedAudioSource");
        let pending;
        try {
            pending = getCached ? getCached(record.track) : Promise.resolve(null);
        } catch (error) {
            pending = Promise.resolve(null);
        }
        Promise.resolve(pending)
            .catch(() => null)
            .then((source) => {
                if (source && source.url) return source;
                // 画面ロック中に新しいネットワーク取得を始めると iOS では完了しない。
                // IndexedDB 参照だけは従来どおり行い、本体の取得は visible な間だけに限定する。
                if (audioPrefetchDocumentHidden()) return null;
                if (generation !== this._generation || this._blobs.get(record.key) !== record) return null;
                const fetchPrefetch = audioPrefetchGlobal("fetchAudioPrefetchSource");
                if (!fetchPrefetch) return null;
                try {
                    return Promise.resolve(fetchPrefetch(record.track)).catch(() => null);
                } catch (error) {
                    return null;
                }
            })
            .then((source) => {
                if (source && source.url) {
                    this._adoptBlob(record, source, generation);
                    return;
                }
                if (generation === this._generation && this._blobs.get(record.key) === record) {
                    this._blobs.delete(record.key);
                }
            })
            .finally(() => {
                this._blobRunning = Math.max(0, this._blobRunning - 1);
                if (!this._disposed) this._pumpBlobs();
            });
    }

    // 取得した Blob URL を採用する。古い世代・破棄済みの完了は URL を即座に解放する。
    _adoptBlob(record, source, generation) {
        if (generation !== this._generation || this._disposed) {
            this._releaseUrl(source.url);
            return;
        }
        if (this._blobs.get(record.key) !== record) {
            // 取り出し済みなら所有権は呼び出し側にあるため、ここで解放しない。
            if (record.state !== "exclusive" && record.state !== "external") {
                this._releaseUrl(source.url);
            }
            return;
        }
        if (record.state === "exclusive" || record.state === "external") {
            // 取り出してから完了した場合、URL は呼び出し側の所有物。
            // 呼び出し時はまだ URL が無かったため、遅れて渡す。
            if (!record.url) record.url = source.url;
            else this._releaseUrl(source.url);
            return;
        }
        record.format = source.format || null;
        record.size = source.size ?? null;
        record.url = source.url;
        record.state = "ready";
    }

    // 解放直前に URL を無効化する。後続の観測 (テストやログ) でも解放済みと判別できるようにするため、
    // URL を null にする前に解放し、その後で参照を外す。
    _releaseEntry(record) {
        if (!record) return;
        if (record.state === "exclusive") {
            record.state = "external";
            return;
        }
        if (record.state === "external") return;
        record.state = "revoked";
        this._releaseUrl(record.url);
        record.url = null;
    }

    _releaseUrl(url) {
        if (!url) return;
        const release = audioPrefetchGlobal("releaseCachedAudioSource");
        if (release) {
            try {
                release(url);
                return;
            } catch (error) {
                // 解放処理の失敗は直接解放へフォールバックする。
            }
        }
        if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
            try {
                URL.revokeObjectURL(url);
            } catch (error) {
                // 既に解放済みの URL は無視する。
            }
        }
    }
}

(function exposeAudioPrefetchManager(root) {
    if (!root || (typeof root !== "object" && typeof root !== "function")) return;
    root.AudioPrefetchManager = AudioPrefetchManager;
})(
    typeof globalThis !== "undefined" ? globalThis : (typeof self !== "undefined" ? self : this),
);

if (typeof module !== "undefined" && module && module.exports) {
    module.exports = { AudioPrefetchManager };
}
