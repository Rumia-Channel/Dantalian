# 外部 API・メタデータ連携仕様

Dantalian が書籍・CD・オーディオブックのメタデータ取得および Web 小説表示に利用する外部サービスとの連携仕様です。

---

## 1. 国立国会図書館サーチ SRU（書籍メタデータ）

ISBN 登録時に書誌情報を取得する第一候補です。

- **エンドポイント**: `https://ndlsearch.ndl.go.jp/api/sru`
- **パラメータ**: `operation=searchRetrieve&version=1.2&recordSchema=dcndl_v3&onlyBib=true&maximumRecords=10&startRecord=1&recordPacking=xml&query=isbn%3D%22{isbn}%22`
- **仕様**: SRU 1.2 / DC-NDL（RDF）ver.3.0（Native / Worker 共通）
- **参考資料**:
  - [国立国会図書館サーチ API 利用案内](https://ndlsearch.ndl.go.jp/help/api)
  - [外部提供インタフェース仕様書 第1.5版](https://ndlsearch.ndl.go.jp/file/help/api/specifications/ndlsearch_api_20260925.pdf)
  - [DC-NDL ver.3.0](https://ndlsearch.ndl.go.jp/renkei/dcndl/version3)

### 検索・候補選択の挙動

1. **ISBN-10 / ISBN-13 の直列検索**: 入力された形式を先に検索し、書誌が見つかれば即座に採用します。未検出・HTTP 429 以外の失敗・パース失敗の場合のみ相互変換した別形式を検索します（ISBN の OR クエリは実サービスで `illegal query syntax` になるため使用しません）。**HTTP 429 または共有クールダウン中は別形式を検索せず、残りの NDL リクエスト（著者典拠補完・Native の IPv4 再試行を含む）も中止して Open Library へフォールバックします。**
2. **候補の選択**: 1 回の検索で最大 10 件を取得し、著者典拠 ID の有無、NDL 自身の書誌、メタデータの充足度を基に最良候補を選びます。
3. **取得フィールド**: タイトル・読み、著者・読み・NDL 典拠 ID、出版社、出版日、解説、シリーズ名・読み、別タイトル・読み、巻次・読み、価格、ページ数、全国書誌番号（JPNO）、NDL URL。
4. **パース**: `#material` の書誌情報のみを対象とし、管理情報・個体情報の値を混入させません。SRU 診断エラーや途中で切れたレコードは「検索結果なし」と区別します。
5. **エラー分類とログ**: 上流 NDL が返した HTTP ステータスと、Worker コーディネータ内部のタイムアウト・通信失敗を別の失敗種別として扱い、構造化ログに `upstream_status`・`duration_ms`・`failure_cause` などを記録します（詳細は §4）。

---

## 2. Web NDL Authorities SPARQL 1.1（著者典拠）

書誌から NDL 典拠 ID を得られなかった著者の典拠 ID・読みを補完します。

- **エンドポイント**: `https://id.ndl.go.jp/auth/ndla/sparql`（[公式案内](https://id.ndl.go.jp/information/sparql-11/)）
- **方式**: URL エンコードした `query` と `format=json` を POST 送信（旧 `output=json` は不使用）
- **一括検索**: 典拠 ID が不足する著者だけを最大 50 名ずつ `VALUES` 句にまとめて 1 クエリで照会します。
- **対応付けと失敗時**: 結果に位置情報を含めて応答順に依存せず対応付け、既存の典拠 ID は上書きしません。同名候補が一意に特定できない場合や他機関 URI は採用しません。典拠補完が失敗しても、取得済みの書籍・著者情報は保持します。HTTP 429 または共有クールダウン中は残りの著者バッチを送信せず、共有クールダウンを NDL 書誌検索と共通で更新します。

---

## 3. Open Library Search API（NDL 未検出・取得失敗時のフォールバック）

- **エンドポイント**: `https://openlibrary.org/search.json`（[Search API](https://openlibrary.org/dev/docs/api/search) / [利用ガイド](https://openlibrary.org/developers/api) / [ライセンス](https://openlibrary.org/developers/licensing)）
- **切り替え条件**: NDL で ISBN-10 / ISBN-13 の**両方**を検索した結果、未検出（0 件または SRU 診断 `info:srw/diagnostic/1/1`「Record does not exist」）の場合、または取得に失敗（HTTP 4xx/5xx・HTTP 429・共有クールダウン中・タイムアウト・通信失敗・不正な応答など）した場合に使用します。NDL の失敗を「未登録」と扱わず、Open Library の結果で登録を継続します。NDL のクールダウンは Open Library の呼び出しをブロックしません。
- **検索と版の照合**: `isbn:(...)` で最大 5 作品を取得し、親作品全体ではなく入力／変換済み ISBN に一致する `editions.docs` のタイトル・出版社・刊行日を採用します（著者名は作品の `author_name` を使用）。Open Library の Covers API は呼び出しません。
- **登録ソースと日付**: 新規登録時の `source` は `"open_library"`。JPNO・NDL URL・NDL 典拠 ID は未設定とし、説明・表紙の Amazon 補完は維持します。日付は `YYYY-MM-DD` / `YYYY-MM-NN` / `YYYY-NN-NN` 形式へ正規化します。
- **失敗時の扱い**:
  - NDL が失敗し、Open Library で書誌を取得できた場合は `source: "open_library"` として登録します。
  - NDL が失敗し、Open Library でも該当書誌が見つからない場合は未登録（404）とせず、NDL の取得エラーを返します。
  - NDL と Open Library の両方が失敗した場合は、両方のエラー内容を含むエラーを返します。
  - NDL が未検出で Open Library だけが失敗した場合は、従来どおり Open Library のエラーを返します。
- **識別・利用条件**:
  - `User-Agent` に Dantalian のバージョンとプロジェクト URL を付与します。環境変数 `OPEN_LIBRARY_CONTACT` を設定すると同ヘッダーに公開連絡先を追加します。
  - 利用者の ISBN 登録操作時のみ呼び出し、登録済み ISBN は DB キャッシュを再利用します。Open Library 自体の HTTP 429 / 5xx や不正 JSON はエラーとして返します（Open Library への自動リトライや IPv4 切替は行いません）。

---

## 4. NDL / Open Library 共通のアクセス制御

外部 API への負荷を避けるため、NDL 書誌検索・NDL 典拠検索・Open Library 検索は共通の直列制御を通ります。

| 項目 | 仕様 |
| --- | --- |
| 送信間隔 | 各リクエスト送信前に最低 **2 秒**待機（初回・失敗・キャンセル後の次回も含む）。前の応答本文の取得完了まで次を送らない |
| Native の直列化 | プロセス内非同期ロック + OS 一時ディレクトリ内の `dantalian-ndl-request.lock` によるファイルロック。ロック取得失敗時は迂回せずエラー |
| Worker の直列化 | `NDL_COORDINATOR` にバインドした `NdlCoordinator` Durable Object（固定名 `ndl`、マイグレーション `ndl-coordinator-v1`）へ集約。バインド欠如時はエラー |
| タイムアウト | 応答ヘッダーと本文を合わせて Native / Worker とも **30 秒**（Native は送信と本文読み取りを同一期限で制限、Worker はコーディネータが 30 秒で中断し外部通信も中止）。Worker の Open Library は従来どおり **10 秒** |
| 429 時の扱い | NDL（SRU・著者典拠）の HTTP 429 で共有クールダウンを開始し、別 ISBN 表記・Native の IPv4 再試行・残りの著者バッチを中止。Open Library へのフォールバックは継続 |
| バックオフ | 連続する NDL HTTP 429 に対し **10 → 20 → 40 → 80 秒**（以降は 80 秒を繰り返し）。完了した NDL 2xx 応答で連続回数とクールダウンをリセット |
| `Retry-After` | 上流の `Retry-After`（delta-seconds または HTTP-date）を解析して保持し、待機時間は `max(バックオフ, Retry-After)`（上限 24 時間）。上流がヘッダーを返さない場合はバックオフ値を `Retry-After` として返す |
| 共有クールダウン | Native はプロセス全体で共有。Worker は `NdlCoordinator` Durable Object が全 API アイソレート向けに共有し、DO ストレージへ保存して eviction 後も維持。クールダウン中は上流へ送信せず即座に拒否する |
| 制御の範囲 | 別マシン・別 OS ユーザー・異なる Worker デプロイ・Native/Worker 間ではロックやクールダウンを共有しないため、併用時は運用側で多重アクセスを避ける |

### 失敗時のエラー分類

| 状況 | Worker の登録 API | Native の登録 API | エラー本文の例 |
| --- | --- | --- | --- |
| 上流 NDL が HTTP 502 などを返した | `502` | `502` | `NDL upstream returned HTTP 502` |
| 上流 NDL の HTTP 429 | `503` + `Retry-After` | `502`（本文に `Retry-After` 秒数を含む） | `NDL upstream returned HTTP 429` |
| 共有クールダウンにより送信を拒否 | `503` + `Retry-After` | `502`（本文に残り秒数を含む） | `NDL request blocked by shared cooldown; retry after N seconds` |
| 内部タイムアウト（応答ヘッダー待ち・本文読み取り） | `504`（`NDL request timed out after 30 seconds (Worker coordinator)`） | `502`（`NDL request timed out after 30 seconds`） | 上流 HTTP 502 とは別の失敗種別・文言 |
| 通信失敗・不正な応答 | `502` | `502` | 原因を含む（`NDL response could not be parsed: ...` など） |

NDL と Open Library の両方が失敗した場合は、NDL 側の失敗を先頭に `; Open Library fallback failed: ...` を連結します。Worker では HTTP ステータスと `Retry-After` も NDL 側の分類に従い、Native は従来どおり `502` を返しつつ本文の失敗種別・文言で区別します。上流ステータス・応答時間・失敗原因は Native の `tracing` 構造化フィールド、Worker の 1 行 JSON ログ（`upstream_status`, `duration_ms`, `outcome`, `failure_cause`, `retry_after_seconds`, `cooldown_seconds`, `backoff_seconds`, `consecutive_rate_limits` など）に記録します。

### 契約回帰テスト

```sh
# Worker ビルド後に実行（外部 API へは接続せずローカルフィクスチャで検証）
node --test worker/tests/ndl_api_contract.mjs
```

---

## 5. Amazon.co.jp（表紙画像・タイトル補完）

NDL / Open Library には表紙画像が含まれないため、商品ページから紙版表紙を取得します（Native では `scraper` + `tokio::task::spawn_blocking` を使用）。

1. **検索ページ**: `https://www.amazon.co.jp/s?k={isbn}` から `[cel_widget_id^="MAIN-SEARCH_RESULTS-"]` 内の候補を収集し、Kindle / Audible / 電子書籍を除外して紙版候補を優先します。詳細ページ上の `tmm-grid-swatch-*` で紙版が選択されていれば紙版候補として扱います。
2. **年齢確認ページ対応**: HTML に `black-curtain-verification` が含まれる場合、`/black-curtain/save-eligibility/black-curtain?returnUrl={/dp/パス}` を経由してセッションクッキーを更新したうえで再取得します（`cookie_store(true)`）。
3. **画像 URL 抽出優先順**:
   1. `img#landingImage` の `data-old-hires`
   2. `img#landingImage` の `data-a-dynamic-image`（JSON キーのうち文字列長が最長のもの）
   3. `img#imgBlkFront` の `src`
4. **人間確認・CAPTCHA ページの検出**: 検索結果や商品詳細の代わりに返される anti-bot ページ（`checkpointForm`・`/checkpoint/validate`・`continueCheck` 等を持つチェックボックス式の人間確認ページ、`/errors/validateCaptcha`・`captchacharacters` 等を持つ CAPTCHA ページ）を検出した場合、その応答を商品データとして解釈せず、Amazon の取得処理を直ちに中止します（Native / Worker 共通）。チェックボックスの操作やフォームの自動送信、CAPTCHA の解読は行わず、別の検索 URL・別の商品候補・年齢確認後の再取得・IPv4 フォールバック・遅延リトライも発行しません。この場合、Amazon 由来の補完情報（表紙・説明・発売日・CD タイトル）だけを諦め、NDL / Open Library / MusicBrainz / Discogs 等から取得済みの書誌・カバーはそのまま登録します。商品情報を 1 つも含まない詳細応答も有効な商品として扱いません。
5. **保存**: SHA3-256（URL-safe Base64）+ 拡張子（`Content-Type` から判定）で保存し、既存ファイルがあれば再ダウンロードをスキップします。表紙 URL が画像以外（HTML の確認ページ等）を返した場合は保存しません。

---

## 6. DLsite（書籍・CD・オーディオブック / ASMR）

`POST /api/dlsite` により DLsite 作品 ID（英字 2 文字 + 数字 6〜8 桁、または作品 URL）から書誌・トラック情報を登録します。

- **種別の明示**: `media_type`（`book` / `cd` / `audiobook`）の指定が必須です（ID 接頭辞からの自動推測は行いません）。CD とオーディオブックの登録済み種別が競合する場合は `409` を返します。
- **取得対象**:
  - 作品情報 JSON（`/home/product/info/ajax?product_id=...`）および作品ページ HTML（`/home/work/=/product_id/...`）からタイトル、サークル（出版社欄へ保存）、販売日、説明、クレジット、表紙を取得します。
  - 作者・著者・原作・イラスト・シナリオ・声優・音楽等の有効なクレジットがない場合のみ、サークル名を著者にも補完します。声優は音声作品のアーティスト欄にも保存します。
  - 音声作品のトラックリストを掲載順に取り込みます（時間未記載は未設定、トラックリスト未掲載の作品は 0 件のまま保存し、ダミートラックは生成しません）。
- **音声の扱い**: 無料公開・試聴・サンプル音声および購入済み音声ファイル自体は一切取得・保存しません。実際の音声ファイルは利用者が後からアップロードします。

---

## 7. Web 小説（narou.rs）ブラウザ直接連携

管理画面の **設定 → Web 小説（narou.rs）** から接続先と対象タグを設定することで、通常の本一覧（`/`・`/books/`）に Web 小説を統合表示し、Bibi で閲覧できます。

### 設計方針

- Dantalian のサーバー（DB・ローカルディスク・D1・S3）には narou.rs の書誌情報・EPUB・長期トークンを一切保存しません。
- 書誌情報・お気に入りタグの取得および EPUB 本体の取得は、**利用者のブラウザが narou.rs へ直接アクセス**して行います（既存の narou.rs ログイン Cookie を利用）。

### 設定項目

| 設定キー | 説明 | 既定値 |
| --- | --- | --- |
| `narou.url` | ブラウザから到達できる narou.rs の HTTPS URL（Native ループバックのみ HTTP 可、パス接頭辞可） | 空（無効） |
| `narou.use_favorites` | narou.rs のお気に入りタグを対象に含めるか | `true` |
| `narou.browser_epub` | ブラウザ EPUB 変換を使うか（`true` / `false`）。Dantalian のサーバー側 DB の `settings` に保存され、`GET /api/narou/connection` の `browser_epub` でブラウザへ返る。管理画面でチェックを切り替えると単独で `PUT /api/settings` へ保存され、すべてのブラウザ・端末で共有される。Native / Worker 共通 | `false` |
| `narou.tags` | 対象タグの条件の JSON 配列（UI では 1 行に 1 条件）。行どうしは OR、行の中の空白区切りは AND、`|` は OR、先頭の `-` は除外。空白を含むタグは `"..."` で囲む | `[]` |

### 動作・制約

- **CORS 設定**: narou.rs 側の `external-api.allowed-origins` に Dantalian の Origin（スキーム・ホスト・ポート、パスなし）を登録しておく必要があります（`/api/read/v1` が credentialed CORS を返します）。
- **同一サイト Cookie**: ローカル Native 同士を連携する場合は、両方 `127.0.0.1` または両方 `localhost` で開いてください。
- **対象作品の絞り込み**: タグ条件は narou.rs 側のクエリ（`/api/read/v1/novels` の `tag` / `not_tag` パラメータ）で絞り込みます。条件行ごとに 1 クエリを発行し、作品 ID の和集合を表示します（全件取得は行いません）。`narou.use_favorites` のお気に入りタグは 1 タグ 1 条件の OR として追加されます。タグの照合は完全一致です。この絞り込みには繰り返し `tag` / `not_tag` を解釈できる narou.rs（0.6.14 以降相当）が必要で、古い narou.rs では `|` を含む候補や除外が効かず結果が空になります。表紙は空欄とし、著者名で通常書籍と同じグループに表示します。
- **ブラウザ EPUB 変換**: `narou.browser_epub=true` かつ接続がオンラインのとき、キャッシュミスした作品の EPUB は利用者のブラウザ内で次のように生成されます。
  - ブラウザが narou.rs の `{api_base}/novels/{id}/browser-epub/plan` を取得し、ローカルの `epub_wasm` ローダーと plan の `wasm_url` から取得・SHA-256 検証した wasm を Dedicated Worker で実行します。plan は schema 3 / ABI 2 対応の narou.rs と Dantalian の epub_wasm が必要です。仮想小説のメンバー順 plan は TOC・挿絵候補などのメタデータだけを返し、wasm が本文取得時に挿絵エイリアスを初出順で割り当てます（narou.rs 側の S3 マニフェストキャッシュは透過的に利用されます）。
  - 本文セクション・挿絵は narou.rs が発行した短期限の presigned S3 GET URL から直接取得し、AozoraEpub3_Lite + 本文コンバーターで EPUB を組み立てます。キャッシュ済み `novel.txt` の有無や独自 EPUB 順・仮想小説かどうかでは制限されません。
  - Worker は内容が同一の挿絵入力（同じ SHA-256 とサイズの `encoding: "none"`）を 1 回の取得で共有し、別内容の挿絵は同時 4 件まで先行取得します。SPA の Managed Embedded リーダーはブラウザ変換が有効なオンラインの narou.rs 作品だけ起動待ち期限を 15 分に延長します。
  - 認証エラー (401/403) は既存のエラー導線へ伝え、それ以外の未対応 plan・エンジン不一致・ネットワーク/CORS・変換失敗・生成物の読み込み失敗は従来の `/api/narou/novels/{id}/epub`（Worker EPUB）へ自動フォールバックします。キャッシュヒット時は plan/wasm/S3 を取得しません。
  - 有効化には Dantalian の `narou.browser_epub` に加え、narou.rs 側の GPL 版 Worker に `epub_wasm` が含まれること、narou.rs Web UI「設定 → Global」の `convert.browser-epub` が有効（既定 ON）なこと、narou.rs の `external-api.allowed-origins` に Dantalian の Origin が含まれること、S3 バケット CORS が GET/HEAD を許可していることが必要です。
  - ブラウザ変換には GPL-3.0-only の `epub_wasm`（AozoraEpub3_Lite）を使用します。ライセンス/ソース情報は `/licenses/narou-epub-wasm-LICENSE.md` / `/licenses/narou-epub-wasm-SOURCE.txt` を参照してください。
- **エンドポイント**:
  - `GET /api/narou/connection`: 設定済みの接続先 URL・対象タグ・お気に入り設定に加え、`browser_epub` (bool) を返します。
  - `GET|HEAD /api/narou/novels/{id}/epub`: 設定済み narou.rs の `/api/read/v1/novels/{id}/epub` へ `302` リダイレクトするのみで、本文を中継・保存しません。
- **Worker デプロイの補足**: 同一 Cloudflare zone の Route 上にある narou.rs へ公開側 Worker / Access 経由で接続できるよう、`wrangler.toml` では `global_fetch_strictly_public` 互換フラグを有効にしています。
