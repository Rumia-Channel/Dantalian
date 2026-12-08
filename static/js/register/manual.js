// --- Manual registration ---
let manualAllAuthors = [];
let manualAllSeries = [];
let manualAllGrandSeries = [];
let manualBookCoverFile = null;
let manualCdCoverFile = null;
let manualCoverPreview = null;
let manualAuthorIds = [];
let manualCdTracks = [];
let manualRendered = false;
let manualAuthorSelect = null;
let manualSeriesSelect = null;
let manualCdSeriesSelect = null;
let manualGrandSeriesSelect = null;

// 登録種別に合わせてフィールド群の hidden / required / disabled を揃える。
// 非表示 (display:none) の required コントロールを残すと、ブラウザが検証エラーを
// 表示できず submit 自体を中断する ("An invalid form control with name='title'
// is not focusable")。
function syncManualMediaTypeFields() {
    const mediaTypeEl = document.getElementById("manual-media-type");
    const bookFields = document.getElementById("manual-book-fields");
    const cdFields = document.getElementById("manual-cd-fields");
    if (!mediaTypeEl || !bookFields || !cdFields) return;

    const isCd = mediaTypeEl.value === "cd";
    bookFields.hidden = isCd;
    cdFields.hidden = !isCd;

    for (const [group, active] of [
        [bookFields, !isCd],
        [cdFields, isCd],
    ]) {
        for (const el of group.querySelectorAll("input, select, textarea")) {
            el.disabled = !active;
        }
    }

    const bookTitle = bookFields.querySelector('input[name="title"]');
    const cdTitle = cdFields.querySelector('input[name="cd_title"]');
    if (bookTitle) bookTitle.required = !isCd;
    if (cdTitle) cdTitle.required = isCd;
}

async function renderManualForm() {
    if (manualRendered) return;
    manualRendered = true;

    try {
        const [authorsRes, seriesRes, gsRes] = await Promise.all([
            fetch("/api/authors"),
            fetch("/api/series"),
            fetch("/api/grand-series"),
        ]);
        if (authorsRes.ok) manualAllAuthors = await authorsRes.json();
        if (seriesRes.ok) manualAllSeries = await seriesRes.json();
        if (gsRes.ok) manualAllGrandSeries = await gsRes.json();
    } catch {}

    const container = document.getElementById("manual-form-container");
    container.innerHTML = `
        <form class="edit-form" id="manual-form" onsubmit="submitManualForm(event)">
            <div class="edit-field">
                <label>登録種別 <span class="edit-required">*</span></label>
                <select name="media_type" id="manual-media-type">
                    <option value="book">書籍 (Book)</option>
                    <option value="cd">CD</option>
                </select>
            </div>
            <div id="manual-book-fields">
            <input type="hidden" name="series_id" value="">
            <input type="hidden" name="grand_series_id" value="">
            <div class="edit-field">
                <label>タイトル <span class="edit-required">*</span></label>
                <input type="text" name="title" required>
            </div>
            <div class="edit-field">
                <label>DLsite ID（ISBN / ISDN の代わりにも使用可）</label>
                <input type="text" name="dlsite_id" placeholder="RJ01676238 またはDLsite作品URL">
            </div>
            <div class="edit-field">
                <label>タイトル(よみ)</label>
                <input type="text" name="title_transcription">
            </div>
            <div class="edit-row">
                <div class="edit-field">
                    <label>出版社 / サークル名</label>
                    <input type="text" name="publisher">
                </div>
                <div class="edit-field">
                    <label>出版日 / 発行日</label>
                <input type="text" name="publish_date" data-publish-date placeholder="YYYY-MM-DD / YYYY-MM-NN">
                </div>
            </div>
            <div class="edit-row">
                <div class="edit-field">
                    <label>価格</label>
                    <input type="text" name="price">
                </div>
                <div class="edit-field">
                    <label>ページ数 / 体裁</label>
                    <input type="text" name="extent">
                </div>
            </div>
            <div class="edit-row">
                <div class="edit-field">
                    <label>巻</label>
                    <input type="text" name="volume">
                </div>
                <div class="edit-field">
                    <label>巻(よみ)</label>
                    <input type="text" name="volume_transcription">
                </div>
            </div>
            <div class="edit-field">
                <label>シリーズ名(NDL)</label>
                <input type="text" name="series_title">
            </div>
            <div class="edit-field">
                <label>シリーズ名(よみ)</label>
                <input type="text" name="series_title_transcription">
            </div>
            <div class="edit-field">
                <label>別タイトル</label>
                <input type="text" name="alternative">
            </div>
            <div class="edit-field">
                <label>別タイトル(よみ)</label>
                <input type="text" name="alternative_transcription">
            </div>
            <div class="edit-field">
                <label>説明</label>
                <textarea name="description" rows="6"></textarea>
            </div>
            <details class="edit-section edit-section-collapsible">
                <summary class="edit-section-title">ISBN / NDL 固有</summary>
                <div class="edit-row">
                    <div class="edit-field">
                        <label>ISBN</label>
                        <input type="text" name="isbn">
                    </div>
                    <div class="edit-field">
                        <label>JPNO</label>
                        <input type="text" name="jpno">
                    </div>
                </div>
                <div class="edit-field">
                    <label>NDL URL</label>
                    <input type="text" name="ndl_url">
                </div>
            </details>
            <details class="edit-section edit-section-collapsible">
                <summary class="edit-section-title">ISDN 固有</summary>
                <div class="edit-row">
                    <div class="edit-field">
                        <label>ISDN</label>
                        <input type="text" name="isdn">
                    </div>
                    <div class="edit-field">
                        <label>Cコード</label>
                        <input type="text" name="isdn_c_code">
                    </div>
                </div>
                <div class="edit-row">
                    <div class="edit-field">
                        <label>区分</label>
                        <input type="text" name="isdn_class">
                    </div>
                    <div class="edit-field">
                        <label>形態</label>
                        <input type="text" name="isdn_type">
                    </div>
                </div>
                <div class="edit-row">
                    <div class="edit-field">
                        <label>レーティング(性別)</label>
                        <input type="text" name="isdn_rating_gender">
                    </div>
                    <div class="edit-field">
                        <label>レーティング(年齢)</label>
                        <input type="text" name="isdn_rating_age">
                    </div>
                </div>
                <div class="edit-row">
                    <div class="edit-field">
                        <label>地域</label>
                        <input type="text" name="isdn_region">
                    </div>
                    <div class="edit-field">
                        <label>ジャンルコード</label>
                        <input type="text" name="isdn_genre_code">
                    </div>
                </div>
                <div class="edit-row">
                    <div class="edit-field">
                        <label>ジャンル名</label>
                        <input type="text" name="isdn_genre_name">
                    </div>
                    <div class="edit-field">
                        <label>ジャンル補足</label>
                        <input type="text" name="isdn_genre_user">
                    </div>
                </div>
                <div class="edit-row">
                    <div class="edit-field">
                        <label>販売対象</label>
                        <input type="text" name="isdn_author">
                    </div>
                    <div class="edit-field">
                        <label>書籍形態(Cコード)</label>
                        <input type="text" name="isdn_shape">
                    </div>
                </div>
                <div class="edit-row">
                    <div class="edit-field">
                        <label>内容(Cコード)</label>
                        <input type="text" name="isdn_contents">
                    </div>
                    <div class="edit-field">
                        <label>バーコード2段目</label>
                        <input type="text" name="isdn_barcode2">
                    </div>
                </div>
                <div class="edit-field">
                    <label>サンプル画像URL</label>
                    <input type="text" name="isdn_sample_image_url">
                </div>
            </details>
            <div class="edit-field">
                <label>表紙画像</label>
                <div class="manual-cover-row">
                    <label class="btn btn-xs btn-outline-accent manual-cover-label">
                        ファイルを選択
                        <input type="file" id="manual-cover-input" accept="image/*" hidden>
                    </label>
                    <span class="manual-cover-filename" id="manual-cover-filename"></span>
                    ${manualCoverPreview ? `<img class="manual-cover-preview" id="manual-cover-preview" src="${manualCoverPreview}" alt="">` : '<img class="manual-cover-preview" id="manual-cover-preview" src="" alt="" hidden>'}
                </div>
            </div>
            </div>
            <div id="manual-cd-fields" hidden>
            <div class="edit-field">
                <label>タイトル <span class="edit-required">*</span></label>
                <input type="text" name="cd_title" id="manual-cd-title">
            </div>
            <div class="edit-row">
                <div class="edit-field">
                    <label>アーティスト</label>
                    <input type="text" name="cd_artist">
                </div>
                <div class="edit-field">
                    <label>出版社</label>
                    <input type="text" name="cd_publisher">
                </div>
            </div>
            <div class="edit-row">
                <div class="edit-field">
                    <label>レーベル</label>
                    <input type="text" name="cd_label">
                </div>
                <div class="edit-field">
                    <label>カタログ番号</label>
                    <input type="text" name="cd_catalog_number">
                </div>
            </div>
            <div class="edit-row">
                <div class="edit-field">
                    <label>JAN</label>
                    <input type="text" name="cd_jan" id="manual-cd-jan">
                </div>
                <div class="edit-field">
                    <label>発売日</label>
                    <input type="text" name="cd_publish_date" data-publish-date placeholder="YYYY-MM-DD / YYYY-MM-NN">
                </div>
            </div>
            <div class="edit-row">
                <div class="edit-field">
                    <label>ディスク数</label>
                    <input type="number" name="cd_disc_count" min="1" step="1">
                </div>
                <div class="edit-field">
                    <label>巻</label>
                    <input type="text" name="cd_volume">
                </div>
            </div>
            <div class="edit-row">
                <div class="edit-field">
                    <label>種別</label>
                    <select name="cd_media_type">
                        <option value="cd">CD</option>
                        <option value="audiobook">オーディオブック</option>
                    </select>
                </div>
                <div class="edit-field">
                    <label>親書籍ID</label>
                    <input type="number" name="cd_parent_book_id" min="1" step="1">
                </div>
            </div>
            <div class="edit-section">
                <h3 class="edit-section-title">シリーズ設定</h3>
                <div class="edit-row">
                    <div class="edit-field">
                        <label>シリーズ</label>
                        <div id="manual-cd-series-select-container"></div>
                    </div>
                    <div class="edit-field">
                        <label>シリーズ巻数</label>
                        <input type="number" name="cd_series_number" min="1" step="1">
                    </div>
                </div>
            </div>
            <div class="edit-field">
                <label>説明</label>
                <textarea name="cd_description" rows="3"></textarea>
            </div>
            <div class="edit-section">
                <h3 class="edit-section-title">アルバム情報 <span class="edit-section-hint">(全トラックで共有)</span></h3>
                <div class="edit-row">
                    <div class="edit-field">
                        <label>作曲</label>
                        <input type="text" name="cd_meta_composer">
                    </div>
                    <div class="edit-field">
                        <label>ジャンル</label>
                        <input type="text" name="cd_meta_genre">
                    </div>
                </div>
                <div class="edit-row">
                    <div class="edit-field">
                        <label>年</label>
                        <input type="number" name="cd_meta_year" min="1000" max="9999">
                    </div>
                    <div class="edit-field">
                        <label>ISRC</label>
                        <input type="text" name="cd_meta_isrc">
                    </div>
                </div>
            </div>
            <div class="edit-section">
                <h3 class="edit-section-title">トラック</h3>
                <div id="manual-cd-tracks-list"><p class="manual-cd-tracks-empty">トラックなし</p></div>
                <div class="manual-cd-track-add">
                    <button type="button" class="btn btn-sm btn-outline-accent" onclick="addManualCdTrack()">+ トラック追加</button>
                </div>
            </div>
            <div class="edit-field">
                <label>表紙画像</label>
                <div class="manual-cover-row">
                    <label class="btn btn-sm btn-outline-accent manual-cover-label">
                        ファイルを選択
                        <input type="file" id="manual-cd-cover-input" accept="image/*" hidden>
                    </label>
                    <span class="manual-cover-filename" id="manual-cd-cover-filename"></span>
                    <img class="manual-cover-preview" id="manual-cd-cover-preview" src="" alt="" hidden>
                </div>
            </div>
            </div>
            <div class="edit-section">
                <h3 class="edit-section-title">アーティスト</h3>
                <div class="edit-author-list" id="manual-author-list"></div>
                <div class="edit-author-add">
                    <div id="manual-author-select-container"></div>
                    <button type="button" class="btn btn-xs btn-outline-accent" onclick="addManualAuthor()">追加</button>
                </div>
            </div>
            <div class="edit-section">
                <h3 class="edit-section-title">シリーズ設定</h3>
                <div class="edit-row">
                    <div class="edit-field">
                        <label>シリーズ</label>
                        <div id="manual-series-select-container"></div>
                    </div>
                    <div class="edit-field">
                        <label>シリーズ巻数</label>
                        <input type="number" name="series_number" min="1" step="1">
                    </div>
                </div>
                <div class="edit-field">
                    <label>大シリーズ</label>
                    <div id="manual-grand-series-select-container"></div>
                </div>
            </div>
            <div id="manual-register-status"></div>
            <div id="manual-cd-register-status"></div>
            <div class="edit-actions">
                <button type="submit" class="btn btn-md btn-primary">登録</button>
            </div>
        </form>
    `;

    bindPublishDateInputs(container);

    document.getElementById("manual-media-type").addEventListener("change", syncManualMediaTypeFields);
    syncManualMediaTypeFields();

    const form = document.getElementById("manual-form");

    manualSeriesSelect = createSearchableSelect(document.getElementById("manual-series-select-container"), {
        options: manualAllSeries.map((s) => ({ value: s.id, label: s.name })),
        value: null,
        placeholder: "なし",
        onChange: (val) => {
            form.querySelector("input[name=series_id]").value = val != null ? val : "";
        },
    });

    manualGrandSeriesSelect = createSearchableSelect(document.getElementById("manual-grand-series-select-container"), {
        options: manualAllGrandSeries.map((gs) => ({ value: gs.id, label: gs.name })),
        value: null,
        placeholder: "なし",
        onChange: (val) => {
            form.querySelector("input[name=grand_series_id]").value = val != null ? val : "";
        },
    });

    const manualCdSeriesContainer = document.getElementById("manual-cd-series-select-container");
    manualCdSeriesSelect = manualCdSeriesContainer ? createSearchableSelect(manualCdSeriesContainer, {
        options: manualAllSeries.map((s) => ({ value: s.id, label: s.name })),
        value: null,
        placeholder: "なし",
    }) : null;

    manualAuthorSelect = createSearchableSelect(document.getElementById("manual-author-select-container"), {
        options: manualAllAuthors.map((a) => ({ value: a.id, label: a.name })),
        value: null,
        placeholder: "アーティストを追加...",
        clearable: false,
    });

    document.getElementById("manual-form").querySelector("input[name=isbn]").addEventListener("input", function () {
        this.value = this.value
            .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
            .replace(/[\s\u3000\-－ー]/g, "");
    });

    const isdnField = document.getElementById("manual-form").querySelector("input[name=isdn]");
    if (isdnField) {
        isdnField.addEventListener("input", function () {
            this.value = this.value
                .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
                .replace(/[\s\u3000\-－ー]/g, "");
        });
    }

    document.getElementById("manual-cover-input").addEventListener("change", (e) => {
        const file = e.target.files[0];
        if (!file) return;
        manualBookCoverFile = file;
        document.getElementById("manual-cover-filename").textContent = file.name;
        const reader = new FileReader();
        reader.onload = (ev) => {
            const img = document.getElementById("manual-cover-preview");
            img.src = ev.target.result;
            img.hidden = false;
        };
        reader.readAsDataURL(file);
    });

    const cdCoverInput = document.getElementById("manual-cd-cover-input");
    if (cdCoverInput) {
        cdCoverInput.addEventListener("change", (e) => {
            const file = e.target.files[0];
            if (!file) return;
            manualCdCoverFile = file;
            document.getElementById("manual-cd-cover-filename").textContent = file.name;
            const reader = new FileReader();
            reader.onload = (ev) => {
                const img = document.getElementById("manual-cd-cover-preview");
                img.src = ev.target.result;
                img.hidden = false;
            };
            reader.readAsDataURL(file);
        });
    }

    const cdJanInput = document.getElementById("manual-cd-jan");
    if (cdJanInput) {
        cdJanInput.addEventListener("input", function () {
            this.value = this.value
                .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
                .replace(/[\s\u3000\-－ー]/g, "");
        });
    }
}

function renderManualAuthorList() {
    const list = document.getElementById("manual-author-list");
    if (!list) return;
    list.innerHTML = "";
    manualAuthorIds.forEach((aid, idx) => {
        const author = manualAllAuthors.find((a) => a.id === aid);
        if (!author) return;
        const div = document.createElement("div");
        div.className = "edit-author-item";
        div.innerHTML = `
            <div class="edit-author-info">
                <div class="edit-author-name">${escapeHtml(author.name)}</div>
                <div class="edit-author-meta">
                    ${author.transcription ? `<span class="edit-author-yomi">${escapeHtml(author.transcription)}</span>` : ""}
                    ${author.ndl_id ? `<span class="edit-author-ndl">NDL: ${escapeHtml(author.ndl_id)}</span>` : ""}
                </div>
            </div>
            <button type="button" class="btn btn-xs btn-outline-danger" data-idx="${idx}">削除</button>
        `;
        div.querySelector("button").addEventListener("click", () => {
            manualAuthorIds.splice(idx, 1);
            renderManualAuthorList();
        });
        list.appendChild(div);
    });
}

function addManualAuthor() {
    if (!manualAuthorSelect) return;
    const aid = manualAuthorSelect.getValue();
    if (!aid) return;
    if (manualAuthorIds.includes(aid)) return;
    manualAuthorIds.push(aid);
    manualAuthorSelect.setValue(null);
    renderManualAuthorList();
}

function submitManualForm(e) {
    e.preventDefault();
    const mediaType = document.getElementById("manual-media-type").value;
    if (mediaType === "cd") {
        submitManualCd(e);
    } else {
        submitManualBook(e);
    }
}

async function submitManualBook(e) {
    e.preventDefault();
    const form = e.target;
    const fd = new FormData(form);
    const body = {};
    for (const [key, val] of fd.entries()) {
        if (key === "series_id" || key === "grand_series_id" || key === "series_number") {
            body[key] = val === "" ? null : parseInt(val, 10);
        } else if (key === "isbn" || key === "isdn") {
            body[key] = val === "" ? null : val;
        } else {
            body[key] = val === "" ? null : val;
        }
    }
    body.author_ids = manualAuthorIds.length > 0 ? manualAuthorIds : undefined;

    const statusEl = document.getElementById("manual-register-status");

    try {
        const res = await fetch("/api/books/manual", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
        const data = await res.json();

        if (!res.ok) {
            statusEl.textContent = data.error || "登録に失敗しました";
            statusEl.className = "error";
            return;
        }

        const bookId = data.book.id;
        let coverUploadFailed = false;

        if (manualBookCoverFile && bookId) {
            const coverRes = await uploadFileWithChunks(`/api/books/${bookId}/cover`, "cover", manualBookCoverFile);
            if (!coverRes.ok) {
                coverUploadFailed = true;
            }
        }

        manualBookCoverFile = null;
        manualCdCoverFile = null;
        manualCoverPreview = null;
        manualAuthorIds = [];
        manualCdTracks = [];
        manualRendered = false;
        manualAuthorSelect = null;
        manualSeriesSelect = null;
        manualCdSeriesSelect = null;
        manualGrandSeriesSelect = null;
        await renderManualForm();
        const resultEl = document.getElementById("manual-register-status");
        resultEl.textContent = coverUploadFailed
            ? `「${data.book.title}」を登録しましたが、カバー画像のアップロードに失敗しました`
            : `「${data.book.title}」を登録しました`;
        resultEl.className = coverUploadFailed ? "error" : "success";
    } catch (err) {
        statusEl.textContent = "通信エラーが発生しました";
        statusEl.className = "error";
    }
}

async function submitManualCd(e) {
    e.preventDefault();
    const title = document.getElementById("manual-cd-title").value.trim();
    if (!title) return;

    const body = {
        jan: document.querySelector("input[name=cd_jan]")?.value || null,
        title: title,
        artist: document.querySelector("input[name=cd_artist]")?.value || null,
        publisher: document.querySelector("input[name=cd_publisher]")?.value || null,
        label: document.querySelector("input[name=cd_label]")?.value || null,
        catalog_number: document.querySelector("input[name=cd_catalog_number]")?.value || null,
        publish_date: document.querySelector("input[name=cd_publish_date]")?.value || null,
        description: document.querySelector("textarea[name=cd_description]")?.value || null,
        disc_count: parseInt(document.querySelector("input[name=cd_disc_count]")?.value) || null,
        volume: document.querySelector("input[name=cd_volume]")?.value || null,
        media_type: document.querySelector("select[name=cd_media_type]")?.value || null,
        parent_book_id: parseInt(document.querySelector("input[name=cd_parent_book_id]")?.value) || null,
        series_id: manualCdSeriesSelect ? manualCdSeriesSelect.getValue() : null,
        series_number: parseInt(document.querySelector("input[name=cd_series_number]")?.value, 10) || null,
        grand_series_id: manualGrandSeriesSelect ? manualGrandSeriesSelect.getValue() : null,
        author_ids: manualAuthorIds.slice(),
        tracks: manualCdTracks.map((track) => {
            const copy = { ...track };
            // バックエンドは track_number (i64) と title (String) を必須とする。
            // 入力を空に戻すと null になるため、送信時にディスク内位置番号・空文字へ倒す。
            if (copy.track_number == null) {
                const disc = Number(copy.disc_number) || 1;
                copy.track_number =
                    manualCdTracks.filter((entry) => (Number(entry.disc_number) || 1) === disc).indexOf(track) + 1;
            }
            if (copy.title == null) copy.title = "";
            return copy;
        }),
        metadata: {
            composer: document.querySelector("input[name=cd_meta_composer]")?.value?.trim() || null,
            genre: document.querySelector("input[name=cd_meta_genre]")?.value?.trim() || null,
            year: document.querySelector("input[name=cd_meta_year]")?.value?.trim()
                ? parseInt(document.querySelector("input[name=cd_meta_year]").value, 10)
                : null,
            isrc: document.querySelector("input[name=cd_meta_isrc]")?.value?.trim() || null,
        },
        manual: true,
    };
    for (const key in body) {
        if (body[key] === "") body[key] = null;
    }
    const statusEl = document.getElementById("manual-cd-register-status");

    try {
        const res = await fetch("/api/cds", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
        const data = await res.json();

        if (!res.ok) {
            statusEl.textContent = data.error || "登録に失敗しました";
            statusEl.className = "error";
            return;
        }

        const cdId = data.cd?.id || data.id;

        let coverUploadFailed = false;
        if (manualCdCoverFile && cdId) {
            const coverRes = await uploadFileWithChunks(`/api/cds/${cdId}/cover`, "cover", manualCdCoverFile);
            if (!coverRes.ok) {
                coverUploadFailed = true;
            }
        }

        const registeredTitle = data.cd?.title || data.title;
        manualBookCoverFile = null;
        manualCdCoverFile = null;
        manualCoverPreview = null;
        manualAuthorIds = [];
        manualCdTracks = [];
        manualRendered = false;
        manualCdSeriesSelect = null;
        await renderManualForm();
        document.getElementById("manual-media-type").value = "cd";
        syncManualMediaTypeFields();
        const resultEl = document.getElementById("manual-cd-register-status");
        resultEl.textContent = coverUploadFailed
            ? `「${registeredTitle}」を登録しましたが、カバー画像のアップロードに失敗しました`
            : `「${registeredTitle}」を登録しました`;
        resultEl.className = coverUploadFailed ? "error" : "success";
    } catch (err) {
        statusEl.textContent = "通信エラーが発生しました";
        statusEl.className = "error";
    }
}

function renderManualCdTracks() {
    const list = document.getElementById("manual-cd-tracks-list");
    if (!list) return;
    if (manualCdTracks.length === 0) {
        list.innerHTML = "<p class='manual-cd-tracks-empty'>トラックなし (下の「+ トラック追加」で追加してください)</p>";
        return;
    }
    const groups = {};
    for (const t of manualCdTracks) {
        const d = Number(t.disc_number) || 1;
        if (!groups[d]) groups[d] = [];
        groups[d].push(t);
    }
    const discKeys = Object.keys(groups).sort((a, b) => a - b);
    let html = "";
    for (const d of discKeys) {
        const tracks = groups[d].slice().sort((a, b) => (a.track_number || 0) - (b.track_number || 0));
        const header = discKeys.length > 1
            ? `<div class="manual-disc-header">Disc ${d} <span class="edit-disc-count">(${tracks.length} トラック)</span></div>`
            : "";
        html += header;
        html += tracks.map((t, idx) => {
            const realIdx = manualCdTracks.indexOf(t);
            const numLabel = discKeys.length > 1
                ? `${d}-${String(t.track_number).padStart(2, "0")}`
                : String(t.track_number).padStart(2, "0");
            return `
                <div class="manual-cd-track-card" data-idx="${realIdx}">
                    <div class="manual-cd-track-head">
                        <span class="edit-track-num" title="Disc ${d} / Track ${t.track_number}">${numLabel}</span>
                        <input type="text" class="manual-cd-track-input manual-cd-track-title" value="${escapeAttr(t.title || '')}" placeholder="タイトル" onchange="updateManualTrack(${realIdx}, 'title', this.value)">
                        <input type="text" class="manual-cd-track-input manual-cd-track-dur" value="${escapeAttr(t.duration || '')}" placeholder="MM:SS" onchange="updateManualTrack(${realIdx}, 'duration', this.value)">
                        <button type="button" class="btn btn-xs btn-outline-danger manual-cd-track-del" onclick="removeManualCdTrack(${realIdx})" title="削除">&#10005;</button>
                    </div>
                    <div class="manual-cd-track-sub">
                        <label class="manual-cd-track-subfield">Disc
                            <input type="number" class="manual-cd-track-input manual-cd-track-disc" value="${escapeAttr(t.disc_number || 1)}" min="1" step="1" onchange="updateManualTrack(${realIdx}, 'disc_number', this.value)">
                        </label>
                        <label class="manual-cd-track-subfield">Track
                            <input type="number" class="manual-cd-track-input manual-cd-track-num" value="${escapeAttr(t.track_number)}" min="1" step="1" onchange="updateManualTrack(${realIdx}, 'track_number', this.value)">
                        </label>
                        <details class="manual-cd-track-meta">
                            <summary>メタデータ</summary>
                            <div class="manual-cd-track-meta-grid">
                            <label>アーティスト<input type="text" value="${escapeAttr(t.artist || '')}" onchange="updateManualTrack(${realIdx}, 'artist', this.value)"></label>
                            <label>アルバム<input type="text" value="${escapeAttr(t.album || '')}" onchange="updateManualTrack(${realIdx}, 'album', this.value)"></label>
                            <label>作曲<input type="text" value="${escapeAttr(t.composer || '')}" onchange="updateManualTrack(${realIdx}, 'composer', this.value)"></label>
                            <label>ジャンル<input type="text" value="${escapeAttr(t.genre || '')}" onchange="updateManualTrack(${realIdx}, 'genre', this.value)"></label>
                            <label>年<input type="number" value="${escapeAttr(t.year != null ? t.year : '')}" min="1000" max="9999" onchange="updateManualTrack(${realIdx}, 'year', this.value)"></label>
                            <label>トラック総数<input type="number" value="${escapeAttr(t.track_total != null ? t.track_total : '')}" min="1" onchange="updateManualTrack(${realIdx}, 'track_total', this.value)"></label>
                            <label>ディスク総数<input type="number" value="${escapeAttr(t.disc_total != null ? t.disc_total : '')}" min="1" onchange="updateManualTrack(${realIdx}, 'disc_total', this.value)"></label>
                            <label>ISRC<input type="text" value="${escapeAttr(t.isrc || '')}" onchange="updateManualTrack(${realIdx}, 'isrc', this.value)"></label>
                            </div>
                        </details>
                    </div>
                </div>
            `;
        }).join("");
    }
    list.innerHTML = html;
}

function updateManualTrack(idx, field, value) {
    const t = manualCdTracks[idx];
    if (!t) return;
    if (["disc_number", "track_number", "track_total", "disc_total", "year"].includes(field)) {
        const n = parseInt(value, 10);
        t[field] = isNaN(n) ? null : n;
    } else {
        t[field] = value ? value.trim() : null;
    }
    if (field === "disc_number" || field === "track_number") {
        renderManualCdTracks();
    }
}

function addManualCdTrack() {
    const inDisc = manualCdTracks.filter(t => (Number(t.disc_number) || 1) === 1);
    const nextNum = inDisc.length + 1;
    manualCdTracks.push({
        disc_number: 1,
        track_number: nextNum,
        title: "",
        duration: null,
        artist: null,
        album: null,
        composer: null,
        genre: null,
        year: null,
        track_total: null,
        disc_total: null,
        isrc: null,
    });
    renderManualCdTracks();
    setTimeout(() => {
        const list = document.getElementById("manual-cd-tracks-list");
        if (list) {
            const last = list.querySelector(`.manual-cd-track-card[data-idx="${manualCdTracks.length - 1}"]`);
            if (last) {
                const titleInput = last.querySelector(".manual-cd-track-title");
                if (titleInput) titleInput.focus();
            }
        }
    }, 0);
}

function removeManualCdTrack(idx) {
    manualCdTracks.splice(idx, 1);
    renderManualCdTracks();
}

window.resetRegisterManual = function resetRegisterManual() {
    manualRendered = false;
    manualBookCoverFile = null;
    manualCdCoverFile = null;
    manualAuthorIds = [];
    manualCdTracks = [];
    if (manualCoverPreview && manualCoverPreview.startsWith("blob:")) {
        try { URL.revokeObjectURL(manualCoverPreview); } catch {}
    }
    manualCoverPreview = null;
};
