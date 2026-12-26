const SETTINGS_KEYS = [
    "discogs_token",
    "upload.cover_max_mb",
    "upload.audio_max_mb",
    "upload.file_max_mb",
    "audio.data_saver.enabled",
    "audio.data_saver.extensions",
    "backup.enabled",
    "backup.schedule_time",
    "backup.schedule_tz",
    "backup.retention",
    "backup.dest_type",
    "backup.local_path",
    "backup.webdav_url",
    "backup.webdav_user",
    "backup.webdav_pass",
    "backup.s3_endpoint",
    "backup.s3_region",
    "backup.s3_bucket",
    "backup.s3_access_key",
    "backup.s3_secret_key",
    "backup.s3_prefix",
    "media_sync.enabled",
    "media_sync.types",
    "media_sync.schedule_time",
    "media_sync.schedule_tz",
    "media_sync.s3_endpoint",
    "media_sync.s3_region",
    "media_sync.s3_bucket",
    "media_sync.s3_access_key",
    "media_sync.s3_secret_key",
    "media_sync.s3_prefix",
];

const SECRET_SETTING_KEYS = new Set([
    "discogs_token",
    "backup.webdav_pass",
    "backup.s3_access_key",
    "backup.s3_secret_key",
    "media_sync.s3_access_key",
    "media_sync.s3_secret_key",
]);
const WORKER_UNSUPPORTED_SETTING_KEYS = new Set([
    "upload.cover_max_mb",
    "upload.audio_max_mb",
    "upload.file_max_mb",
]);
let workerSettingsRuntime = false;
let serverSettingsRuntime = false;

// /api/health から設定画面のランタイム種別を決める。
// Worker 応答は runtime のみ、Native は profile (local/server) を返す。
// profile/capabilities の無い旧 Native 応答は Local として扱う。
async function detectSettingsRuntime() {
    try {
        const response = await fetch("/api/health", { cache: "no-store" });
        if (!response.ok) return "local";
        const body = await response.json().catch(() => null);
        if (body?.runtime === "cloudflare-worker") return "worker";
        const capabilities = body?.capabilities && typeof body.capabilities === "object"
            ? body.capabilities
            : {};
        if (body?.profile === "server" || capabilities.presigned_multipart === true) return "server";
        return "local";
    } catch {
        return "local";
    }
}
function isWorkerUnsupportedSettingKey(key) {
    return WORKER_UNSUPPORTED_SETTING_KEYS.has(key)
        || key.startsWith("backup.")
        || key.startsWith("media_sync.");
}
// Server ではアップロード上限 (presigned 直送のため無し) とメディア同期
// (Local 専用) を保存対象にしない。バックアップは Server でも使える。
function isServerUnsupportedSettingKey(key) {
    return WORKER_UNSUPPORTED_SETTING_KEYS.has(key)
        || key.startsWith("media_sync.");
}

const TZ_OPTIONS = [
    { value: "Asia/Tokyo", label: "Asia/Tokyo (UTC+9)" },
    { value: "Asia/Seoul", label: "Asia/Seoul (UTC+9)" },
    { value: "Asia/Shanghai", label: "Asia/Shanghai (UTC+8)" },
    { value: "Asia/Hong_Kong", label: "Asia/Hong_Kong (UTC+8)" },
    { value: "Asia/Bangkok", label: "Asia/Bangkok (UTC+7)" },
    { value: "Asia/Kolkata", label: "Asia/Kolkata (UTC+5:30)" },
    { value: "Europe/London", label: "Europe/London" },
    { value: "Europe/Berlin", label: "Europe/Berlin (UTC+1/+2)" },
    { value: "America/New_York", label: "America/New_York (UTC-5/-4)" },
    { value: "America/Chicago", label: "America/Chicago (UTC-6/-5)" },
    { value: "America/Denver", label: "America/Denver (UTC-7/-6)" },
    { value: "America/Los_Angeles", label: "America/Los_Angeles (UTC-8/-7)" },
    { value: "UTC", label: "UTC" },
];

async function loadSettings() {
    const res = await fetch("/api/settings", { cache: "no-store" });

    if (!res.ok) {
        throw new Error(`設定の読み込みに失敗しました (HTTP ${res.status})`);
    }
    return await res.json();
}

async function saveSettings(settings) {
    const body = {};
    for (const key of SETTINGS_KEYS) {
        if (workerSettingsRuntime && isWorkerUnsupportedSettingKey(key)) continue;
        if (serverSettingsRuntime && isServerUnsupportedSettingKey(key)) continue;
        if (settings[key] !== undefined) {
            body[key] = String(settings[key]);
        }
    }
    try {
        const res = await fetch("/api/settings", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
        if (!res.ok) {
            let message = `HTTP ${res.status}`;
            try {
                const error = await res.json();
                if (error?.error) message = error.error;
            } catch {}
            throw new Error(message);
        }
        alert("設定を保存しました。");
        return true;
    } catch (error) {
        alert(`設定の保存に失敗しました。${error?.message ? `\n${error.message}` : ""}`);
        return false;
    }
}

function getValue(settings, key, defaultVal) {
    if (settings[key] !== undefined && settings[key] !== null && settings[key] !== "") {
        return settings[key];
    }
    return defaultVal !== undefined ? defaultVal : "";
}

function isSettingConfigured(settings, key) {
    return settings[`${key}.__configured`] === "true";
}

function secretInput(settings, key, id, type = "password", disabledAttr = "") {
    const configured = isSettingConfigured(settings, key);
    const current = settings[key] || "";
    const placeholder = current ? "" : (configured ? "設定済み（変更時のみ入力）" : "未設定");
    return `<input type="${type}" id="${id}" value="${escapeAttr(current)}" class="form-input" placeholder="${placeholder}" autocomplete="new-password"${disabledAttr}>`;
}

function addSecretSetting(settings, key, id) {
    if (!SECRET_SETTING_KEYS.has(key)) return;
    const value = document.getElementById(id)?.value || "";
    if (value.trim() !== "") settings[key] = value;
}

async function renderSettingsForm() {
    const container = document.getElementById("settings-form");
    if (!container) return;
    let settings;
    let runtime;
    try {
        // Settings and runtime detection are independent; run them together.
        [settings, runtime] = await Promise.all([
            loadSettings(),
            detectSettingsRuntime(),
        ]);
    } catch (error) {
        container.innerHTML = `
            <div class="load-error" role="alert">
                <p>${escapeHtml(error?.message || "設定を読み込めませんでした")}</p>
                <button type="button" class="btn btn-ghost" onclick="renderSettingsForm()">再読み込み</button>
            </div>`;
        return;
    }
    workerSettingsRuntime = runtime === "worker";
    serverSettingsRuntime = runtime === "server";
    const workerDisabledAttr = workerSettingsRuntime ? ' disabled aria-disabled="true"' : "";
    const workerSectionClass = workerSettingsRuntime
        ? " settings-form-section-disabled"
        : "";
    const workerRuntimeNote = workerSettingsRuntime
        ? '<p class="settings-runtime-note">Workerではこの設定は利用できません。Cloudflare管理下の実行環境を使用します。</p>'
        : "";
    // アップロード上限は presigned multipart 対応ランタイム (Worker / Server) では
    // 入力欄を出さず、直送方法だけを案内する。
    const uploadSettingsNote = workerSettingsRuntime
        ? '<p class="settings-runtime-note">音声（8 MiB以上）・書籍ファイルはブラウザから Wasabi へ直接送信します。Native 専用の音声100 MB・書籍500 MBの既定上限は適用されません。カバー画像の上限は10 MiBです。</p>'
        : serverSettingsRuntime
            ? '<p class="settings-runtime-note">書籍ファイルと8 MiB以上の音声は presigned multipart で直接送信し、小さい音声・カバーは直接送信します。Local Native 専用のアップロード上限設定は適用されません。</p>'
            : null;
    const enabled = getValue(settings, "backup.enabled", "false");
    const scheduleTime = getValue(settings, "backup.schedule_time", "");
    const scheduleTz = getValue(settings, "backup.schedule_tz", "Asia/Tokyo");
    const retention = getValue(settings, "backup.retention", "7");
    const destType = getValue(settings, "backup.dest_type", "local");

    const msEnabled = getValue(settings, "media_sync.enabled", "false");
    const msTypesStr = getValue(settings, "media_sync.types", "epubs,audio");
    const msScheduleTime = getValue(settings, "media_sync.schedule_time", "");
    const msScheduleTz = getValue(settings, "media_sync.schedule_tz", "Asia/Tokyo");
    const msTypesSet = new Set(
        msTypesStr.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
    );

    const tzOptionsHtml = TZ_OPTIONS.map((tz) =>
        `<option value="${escapeAttr(tz.value)}" ${tz.value === scheduleTz ? "selected" : ""}>${escapeHtml(tz.label)}</option>`
    ).join("");

    const msTzOptionsHtml = TZ_OPTIONS.map((tz) =>
        `<option value="${escapeAttr(tz.value)}" ${tz.value === msScheduleTz ? "selected" : ""}>${escapeHtml(tz.label)}</option>`
    ).join("");

    const destOptions = [
        { value: "local", label: "ローカル" },
        { value: "webdav", label: "WebDAV" },
        { value: "s3", label: "S3互換" },
    ];
    const destOptionsHtml = destOptions.map((d) =>
        `<option value="${escapeAttr(d.value)}" ${d.value === destType ? "selected" : ""}>${escapeHtml(d.label)}</option>`
    ).join("");

    const uploadCoverMb = getValue(settings, "upload.cover_max_mb", "10");
    const uploadAudioMb = getValue(settings, "upload.audio_max_mb", "100");
    const uploadFileMb = getValue(settings, "upload.file_max_mb", "500");
    const dataSaverEnabled = getValue(settings, "audio.data_saver.enabled", "false");
    const dataSaverExtensions = getValue(settings, "audio.data_saver.extensions", "wav,flac,aiff,alac");

    container.innerHTML = `
        <div class="settings-form-section">
            <h3>外部API</h3>

            <div class="settings-form-row">
                <label class="settings-form-label-inline" for="s-discogs-token">Discogs Token</label>
                ${secretInput(settings, "discogs_token", "s-discogs-token")}
                <span class="settings-note settings-note--inline">CD検索のMusicBrainzフォールバックに使用</span>
            </div>
        </div>

        <div class="settings-form-section">
            <h3>アップロード</h3>
            ${uploadSettingsNote
                ?? `
            <div class="settings-form-row">
                <label class="settings-form-label-inline" for="s-upload-cover-mb">カバー画像 (MB)</label>
                <input type="number" id="s-upload-cover-mb" value="${escapeAttr(uploadCoverMb)}" min="1" max="4096" class="form-input" style="width:6rem"${workerDisabledAttr}>
            </div>
            <div class="settings-form-row">
                <label class="settings-form-label-inline" for="s-upload-audio-mb">音声ファイル (MB)</label>
                <input type="number" id="s-upload-audio-mb" value="${escapeAttr(uploadAudioMb)}" min="1" max="4096" class="form-input" style="width:6rem"${workerDisabledAttr}>
            </div>
            <div class="settings-form-row">
                <label class="settings-form-label-inline" for="s-upload-file-mb">書籍ファイル epub/pdf/zip (MB)</label>
                <input type="number" id="s-upload-file-mb" value="${escapeAttr(uploadFileMb)}" min="1" max="4096" class="form-input" style="width:6rem"${workerDisabledAttr}>
            </div>
            <div class="settings-form-row">
                <p class="settings-note">アプリ側の上限です。前面のリバースプロキシ (nginx: client_max_body_size 等) や Cloudflare の上限もこれ以上に引き上げる必要があります。上限は 4096MB (4GB) まで。</p>
            </div>
            `}
        </div>

        <div class="settings-form-section">
            <h3>省データ再生</h3>
            <div class="settings-form-row">
                <label class="settings-form-label">
                    <input type="checkbox" id="s-data-saver-enabled" ${dataSaverEnabled === "true" ? "checked" : ""}>
                    対応形式を Opus/AAC に変換して再生する
                </label>
            </div>
            <div class="settings-form-row">
                <label class="settings-form-label-inline" for="s-data-saver-extensions">変換対象の拡張子</label>
                <input type="text" id="s-data-saver-extensions" value="${escapeAttr(dataSaverExtensions)}" class="form-input" placeholder="wav,flac,aiff,alac">
            </div>
            <div class="settings-form-row">
                <p class="settings-note">${workerSettingsRuntime ? "Workerでは保存時と定期スキャン時に対象音声のエンコードjobを自動登録し、ContainerでOpus/AACを生成します。生成中の曲は原音を再生します。" : serverSettingsRuntime ? "Serverでは保存時と定期スキャン時に対象音声のエンコードjobを登録し、キュー経由でOpus/AACを生成します。生成中の曲は原音を再生します。" : "カンマ区切り。設定を有効にするとバックグラウンドで順番に Opus と AAC を生成し、生成中の曲は原音を再生します。"}</p>
            </div>
        </div>

        <div class="settings-form-section${workerSectionClass}">
            <h3>バックアップ</h3>
            ${workerRuntimeNote}

            <div class="settings-form-row">
                <label class="settings-form-label">
                    <input type="checkbox" id="s-backup-enabled" ${enabled === "true" ? "checked" : ""}${workerDisabledAttr}>
                    バックアップを有効にする
                </label>
            </div>

            <div class="settings-form-row">
                <label class="settings-form-label-inline">定時バックアップ時刻</label>
                <div class="settings-form-group">
                    <input type="time" id="s-schedule-time" value="${escapeAttr(scheduleTime)}" class="form-input" style="width:auto"${workerDisabledAttr}>
                    <select id="s-schedule-tz" class="form-input" style="width:auto"${workerDisabledAttr}>${tzOptionsHtml}</select>
                </div>
            </div>

            <div class="settings-form-row">
                <label class="settings-form-label-inline" for="s-retention">保持世代数</label>
                <input type="number" id="s-retention" value="${escapeAttr(retention)}" min="1" max="365" class="form-input" style="width:5rem"${workerDisabledAttr}>
            </div>

            <div class="settings-form-row">
                <label class="settings-form-label-inline" for="s-dest-type">バックアップ先</label>
                <select id="s-dest-type" class="form-input" style="width:auto"${workerDisabledAttr}>${destOptionsHtml}</select>
            </div>

            <div id="dest-fields">${renderDestFields(destType, settings, workerDisabledAttr)}</div>
        </div>

        ${serverSettingsRuntime ? "" : `
        <div class="settings-form-section${workerSectionClass}">
            <h3>メディア同期 (S3 upload-only)</h3>
            ${workerRuntimeNote}

            <div class="settings-form-row">
                <label class="settings-form-label">
                    <input type="checkbox" id="s-media-sync-enabled" ${msEnabled === "true" ? "checked" : ""}${workerDisabledAttr}>
                    メディア同期を有効にする
                </label>
            </div>

            <div class="settings-form-row">
                <label class="settings-form-label-inline">対象メディア</label>
                <div class="settings-form-group">
                    <label class="settings-form-label"><input type="checkbox" id="s-media-sync-type-images" ${msTypesSet.has("images") ? "checked" : ""}${workerDisabledAttr}> 画像 (cover)</label>
                    <label class="settings-form-label"><input type="checkbox" id="s-media-sync-type-audio" ${msTypesSet.has("audio") ? "checked" : ""}${workerDisabledAttr}> 音声 (audio)</label>
                    <label class="settings-form-label"><input type="checkbox" id="s-media-sync-type-epubs" ${msTypesSet.has("epubs") ? "checked" : ""}${workerDisabledAttr}> 書籍ファイル (epub/pdf/zip)</label>
                </div>
            </div>

            <div class="settings-form-row">
                <label class="settings-form-label-inline">定時同期時刻</label>
                <div class="settings-form-group">
                    <input type="time" id="s-media-sync-schedule-time" value="${escapeAttr(msScheduleTime)}" class="form-input" style="width:auto"${workerDisabledAttr}>
                    <select id="s-media-sync-schedule-tz" class="form-input" style="width:auto"${workerDisabledAttr}>${msTzOptionsHtml}</select>
                </div>
            </div>

            <div class="settings-form-row">
                <p class="settings-note">
                    S3 設定が空の場合はバックアップの S3 設定を流用します。
                </p>
            </div>

            <details class="settings-help settings-override-details"${["media_sync.s3_endpoint","media_sync.s3_region","media_sync.s3_bucket","media_sync.s3_access_key","media_sync.s3_secret_key","media_sync.s3_prefix"].some((k) => (settings[k] || "").trim()) ? " open" : ""}>
                <summary>S3 設定を個別に上書き（省略時はバックアップの S3 設定を使用）</summary>
            <div class="settings-form-row">
                <label class="settings-form-label-inline" for="s-media-sync-s3-endpoint">エンドポイント</label>
                <input type="url" id="s-media-sync-s3-endpoint" value="${escapeAttr(getValue(settings, "media_sync.s3_endpoint", ""))}" class="form-input" placeholder="https://s3.example.com (未入力ならバックアップの S3 設定を使用)"${workerDisabledAttr}>
            </div>
            <div class="settings-form-row">
                <label class="settings-form-label-inline" for="s-media-sync-s3-region">リージョン</label>
                <input type="text" id="s-media-sync-s3-region" value="${escapeAttr(getValue(settings, "media_sync.s3_region", ""))}" class="form-input" placeholder="未入力ならバックアップの S3 設定 / us-east-1"${workerDisabledAttr}>
            </div>
            <div class="settings-form-row">
                <label class="settings-form-label-inline" for="s-media-sync-s3-bucket">バケット</label>
                <input type="text" id="s-media-sync-s3-bucket" value="${escapeAttr(getValue(settings, "media_sync.s3_bucket", ""))}" class="form-input" placeholder="未入力ならバックアップの S3 設定を使用"${workerDisabledAttr}>
            </div>
            <div class="settings-form-row">
                <label class="settings-form-label-inline" for="s-media-sync-s3-access-key">アクセスキー</label>
                ${secretInput(settings, "media_sync.s3_access_key", "s-media-sync-s3-access-key", "text", workerDisabledAttr)}
            </div>
            <div class="settings-form-row">
                <label class="settings-form-label-inline" for="s-media-sync-s3-secret-key">シークレットキー</label>
                ${secretInput(settings, "media_sync.s3_secret_key", "s-media-sync-s3-secret-key", "password", workerDisabledAttr)}
            </div>
            <div class="settings-form-row">
                <label class="settings-form-label-inline" for="s-media-sync-s3-prefix">プレフィックス</label>
                <input type="text" id="s-media-sync-s3-prefix" value="${escapeAttr(getValue(settings, "media_sync.s3_prefix", ""))}" class="form-input" placeholder="dantalian (未入力ならバックアップの S3 設定を使用)"${workerDisabledAttr}>
            </div>
            </details>

            <div class="settings-form-row">
                <button class="btn btn-ghost" type="button" onclick="runMediaSyncNow()"${workerDisabledAttr}>今すぐ同期</button>
                <span class="settings-note">※ upload-only。S3 側の削除は行いません。</span>
            </div>

            <div id="media-sync-result"></div>
        </div>
        `}

        <div class="settings-form-row settings-form-actions">
            <button class="btn btn-primary" type="button" onclick="submitSettings()">保存</button>
        </div>
    `;
    const fields = document.getElementById("dest-fields");

    document.getElementById("s-dest-type").addEventListener("change", function () {
        captureDestinationFields(settings);
        settings["backup.dest_type"] = this.value;
        fields.innerHTML = renderDestFields(this.value, settings, workerDisabledAttr);
    });
}

function captureDestinationFields(settings) {
    const read = (id, key) => {
        const element = document.getElementById(id);
        if (element) settings[key] = element.value;
    };
    read("s-local-path", "backup.local_path");
    read("s-webdav-url", "backup.webdav_url");
    read("s-webdav-user", "backup.webdav_user");
    read("s-webdav-pass", "backup.webdav_pass");
    read("s-s3-endpoint", "backup.s3_endpoint");
    read("s-s3-region", "backup.s3_region");
    read("s-s3-bucket", "backup.s3_bucket");
    read("s-s3-access-key", "backup.s3_access_key");
    read("s-s3-secret-key", "backup.s3_secret_key");
    read("s-s3-prefix", "backup.s3_prefix");
}

function renderDestFields(destType, settings, disabledAttr = "") {
    switch (destType) {
        case "local":
            return `
                <div class="settings-form-row">
                    <label class="settings-form-label-inline" for="s-local-path">保存ディレクトリ</label>
                    <input type="text" id="s-local-path" value="${escapeAttr(getValue(settings, "backup.local_path", ""))}" class="form-input" placeholder="/path/to/backups"${disabledAttr}>
                </div>`;
        case "webdav":
            return `
                <div class="settings-form-row">
                    <label class="settings-form-label-inline" for="s-webdav-url">URL</label>
                    <input type="url" id="s-webdav-url" value="${escapeAttr(getValue(settings, "backup.webdav_url", ""))}" class="form-input" placeholder="https://webdav.example.com/backups/"${disabledAttr}>
                </div>
                <div class="settings-form-row">
                    <label class="settings-form-label-inline" for="s-webdav-user">ユーザー名</label>
                    <input type="text" id="s-webdav-user" value="${escapeAttr(getValue(settings, "backup.webdav_user", ""))}" class="form-input"${disabledAttr}>
                </div>
                <div class="settings-form-row">
                    <label class="settings-form-label-inline" for="s-webdav-pass">パスワード</label>
                    ${secretInput(settings, "backup.webdav_pass", "s-webdav-pass", "password", disabledAttr)}
                </div>`;
        case "s3":
            return `
                <div class="settings-form-row">
                    <label class="settings-form-label-inline" for="s-s3-endpoint">エンドポイント</label>
                    <input type="url" id="s-s3-endpoint" value="${escapeAttr(getValue(settings, "backup.s3_endpoint", ""))}" class="form-input" placeholder="https://s3.example.com"${disabledAttr}>
                </div>
                <div class="settings-form-row">
                    <label class="settings-form-label-inline" for="s-s3-region">リージョン</label>
                    <input type="text" id="s-s3-region" value="${escapeAttr(getValue(settings, "backup.s3_region", "us-east-1"))}" class="form-input"${disabledAttr}>
                </div>
                <div class="settings-form-row">
                    <label class="settings-form-label-inline" for="s-s3-bucket">バケット</label>
                    <input type="text" id="s-s3-bucket" value="${escapeAttr(getValue(settings, "backup.s3_bucket", ""))}" class="form-input"${disabledAttr}>
                </div>
                <div class="settings-form-row">
                    <label class="settings-form-label-inline" for="s-s3-access-key">アクセスキー</label>
                    ${secretInput(settings, "backup.s3_access_key", "s-s3-access-key", "text", disabledAttr)}
                </div>
                <div class="settings-form-row">
                    <label class="settings-form-label-inline" for="s-s3-secret-key">シークレットキー</label>
                    ${secretInput(settings, "backup.s3_secret_key", "s-s3-secret-key", "password", disabledAttr)}
                </div>
                <div class="settings-form-row">
                    <label class="settings-form-label-inline" for="s-s3-prefix">プレフィックス</label>
                    <input type="text" id="s-s3-prefix" value="${escapeAttr(getValue(settings, "backup.s3_prefix", ""))}" class="form-input" placeholder="dantalian/"${disabledAttr}>
                </div>`;
        default:
            return "";
    }
}

async function submitSettings() {
    const settings = {};
    addSecretSetting(settings, "discogs_token", "s-discogs-token");
    settings["audio.data_saver.enabled"] = document.getElementById("s-data-saver-enabled").checked ? "true" : "false";
    settings["audio.data_saver.extensions"] = document.getElementById("s-data-saver-extensions").value;

    if (!workerSettingsRuntime) {
        // Server は presigned 直送 (アップロード上限なし) なので、Local 専用の
        // アップロード上限とメディア同期は入力欄自体が無い。バックアップは共通。
        if (!serverSettingsRuntime) {
            settings["upload.cover_max_mb"] = document.getElementById("s-upload-cover-mb").value;
            settings["upload.audio_max_mb"] = document.getElementById("s-upload-audio-mb").value;
            settings["upload.file_max_mb"] = document.getElementById("s-upload-file-mb").value;
        }
        settings["backup.enabled"] = document.getElementById("s-backup-enabled").checked ? "true" : "false";
        settings["backup.schedule_time"] = document.getElementById("s-schedule-time").value;
        settings["backup.schedule_tz"] = document.getElementById("s-schedule-tz").value;
        settings["backup.retention"] = document.getElementById("s-retention").value;
        const destType = document.getElementById("s-dest-type").value;
        settings["backup.dest_type"] = destType;

        switch (destType) {
            case "local":
                settings["backup.local_path"] = document.getElementById("s-local-path").value;
                break;
            case "webdav":
                settings["backup.webdav_url"] = document.getElementById("s-webdav-url").value;
                settings["backup.webdav_user"] = document.getElementById("s-webdav-user").value;
                addSecretSetting(settings, "backup.webdav_pass", "s-webdav-pass");
                break;
            case "s3":
                settings["backup.s3_endpoint"] = document.getElementById("s-s3-endpoint").value;
                settings["backup.s3_region"] = document.getElementById("s-s3-region").value;
                settings["backup.s3_bucket"] = document.getElementById("s-s3-bucket").value;
                addSecretSetting(settings, "backup.s3_access_key", "s-s3-access-key");
                addSecretSetting(settings, "backup.s3_secret_key", "s-s3-secret-key");
                settings["backup.s3_prefix"] = document.getElementById("s-s3-prefix").value;
                break;
        }

        if (!serverSettingsRuntime) {
        settings["media_sync.enabled"] = document.getElementById("s-media-sync-enabled").checked ? "true" : "false";
        const msTypes = [];
        if (document.getElementById("s-media-sync-type-images").checked) msTypes.push("images");
        if (document.getElementById("s-media-sync-type-audio").checked) msTypes.push("audio");
        if (document.getElementById("s-media-sync-type-epubs").checked) msTypes.push("epubs");
        if (document.getElementById("s-media-sync-enabled").checked && msTypes.length === 0) {
            alert("メディア同期の「対象メディア」が1つも選択されていません。最低1つをチェックしてください。");
            return;
        }
        settings["media_sync.types"] = msTypes.join(",");
        settings["media_sync.schedule_time"] = document.getElementById("s-media-sync-schedule-time").value;
        settings["media_sync.schedule_tz"] = document.getElementById("s-media-sync-schedule-tz").value;
        settings["media_sync.s3_endpoint"] = document.getElementById("s-media-sync-s3-endpoint").value;
        settings["media_sync.s3_region"] = document.getElementById("s-media-sync-s3-region").value;
        settings["media_sync.s3_bucket"] = document.getElementById("s-media-sync-s3-bucket").value;
        addSecretSetting(settings, "media_sync.s3_access_key", "s-media-sync-s3-access-key");
        addSecretSetting(settings, "media_sync.s3_secret_key", "s-media-sync-s3-secret-key");
        settings["media_sync.s3_prefix"] = document.getElementById("s-media-sync-s3-prefix").value;
        }
    }

    await saveSettings(settings);
}

function renderMediaSyncResult(container, data, isError) {
    if (!data) {
        container.innerHTML = "";
        return;
    }
    const lines = [];
    if (isError) {
        lines.push(`<div class="settings-msg settings-msg--error">エラー: ${escapeHtml(data.error || "unknown")}</div>`);
    } else {
        const failed = data.failed ?? 0;
        const ok = data.ok === true && failed === 0;
        const headerClass = ok ? "settings-msg--dim" : "settings-msg--error";
        const headerText = ok ? "同期完了" : (failed > 0 ? `同期失敗 (${failed}件)` : "同期に失敗しました");
        const message = data.message ? ` — ${escapeHtml(String(data.message))}` : "";
        lines.push(`<div class="settings-msg ${headerClass}">${headerText}: scanned=${data.scanned ?? 0}, uploaded=${data.uploaded ?? 0}, skipped=${data.skipped ?? 0}, failed=${failed}, missing_local=${data.missing_local ?? 0}${message}</div>`);
        if (data.per_type && typeof data.per_type === "object") {
            const rows = Object.keys(data.per_type).map((k) => {
                const r = data.per_type[k];
                return `<li>${escapeHtml(k)}: scanned=${r.scanned ?? 0}, uploaded=${r.uploaded ?? 0}, skipped=${r.skipped ?? 0}, failed=${r.failed ?? 0}, missing_local=${r.missing_local ?? 0}</li>`;
            }).join("");
            if (rows) lines.push(`<ul class="settings-msg-list">${rows}</ul>`);
        }
    }
    container.innerHTML = lines.join("");
}

async function runMediaSyncNow() {
    const container = document.getElementById("media-sync-result");
    if (container) container.innerHTML = '<div class="settings-msg settings-msg--dim">同期中...</div>';
    try {
        const res = await fetch("/api/media-sync/run", { method: "POST" });
        let body = null;
        try { body = await res.json(); } catch {}
        if (!res.ok) {
            renderMediaSyncResult(container, body || { error: `HTTP ${res.status}` }, true);
            return;
        }
        renderMediaSyncResult(container, body, false);
    } catch (e) {
        renderMediaSyncResult(container, { error: String(e) }, true);
    }
}
