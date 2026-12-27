# Native Server プロファイル運用ガイド

本書は Native バイナリ（Rust / Axum + SQLite）を「サーバー常駐」形態で運用する **Server プロファイル** の運用仕様です。ランタイムの全体像、エンドポイント契約、認証、署名付き配信、リソース設定をまとめます。ストレージと CORS の詳細は [WASABI_AND_CORS.md](WASABI_AND_CORS.md)、音声変換ジョブは [AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md)、コンテナ運用は [OCI_CONTAINERS.md](OCI_CONTAINERS.md)、バックアップ／復旧は [OPERATIONS_BACKUP_RESTORE.md](OPERATIONS_BACKUP_RESTORE.md) を参照してください。

> **本書の位置付け**: 記載内容は実装契約（設計として確定した仕様）です。コードと照合して確認できた項目と、実機未検証の項目を §9 の状態表に明示しています。メモリ使用量などの数値は **設計目標** であり、実測値ではありません（未検証）。

---

## 1. ランタイムプロファイル

| プロファイル | DB | メディア保存 | 音声変換 | バックアップ／メディア同期 | 用途 |
| --- | --- | --- | --- | --- | --- |
| **Local**（既定） | SQLite | ローカルファイルシステム | アプリ内ワーカー（既存のバックグラウンド処理） | 既存のバックアップ／メディア同期（S3 upload-only） | ローカル PC・LAN 内利用（従来動作のまま。変更なし） |
| **Server** | SQLite | Wasabi（S3 互換）を主ストレージ。ブラウザは presigned URL で直送・直取得 | SQLite 永続ジョブキュー + 外部 Audio Processor（ヘッドレス） | DB バックアップのみ（§7）。メディア同期は使用しません | 自宅サーバー／VPS 等への常駐公開 |
| **Cloudflare Worker**（既存・維持） | D1 | Wasabi | Cloudflare Queues + Containers | D1 Time Travel / Wasabi 側 | サーバーレス運用（既存構成・既存手順を維持） |

プロファイルは環境変数 `DANTALIAN_PROFILE=local|server` で選択します（未設定時は `local`）。ストレージバックエンドは `DANTALIAN_STORAGE_BACKEND=local|s3`（別名 `STORAGE_BACKEND`）で選択し、**Server プロファイルでは `s3` が必須**です（`local` を指定すると起動を拒否します。未設定時はプロファイルから自動決定され、Server では S3 設定が揃わない限り起動しません）。判定ロジックの正本は [`src/server_config.rs`](../src/server_config.rs) の `RuntimeProfile::from_env` / `StorageBackend::from_env` です。

### 起動時の必須チェック（Server）

- 認証モードは `DANTALIAN_AUTH_MODE` で選びます（未設定・空・`api-token` は従来の API トークン認証。`cloudflare-access` は **明示した場合だけ** 有効）。未知の値は起動拒否します。
- **`api-token` モード（既定）**: `DANTALIAN_API_TOKEN`（または `DANTALIAN_API_TOKEN_FILE`）と `DANTALIAN_PROCESSOR_TOKEN`（または `DANTALIAN_PROCESSOR_TOKEN_FILE`）が必須で、両者は **異なる値** であること。
- **`cloudflare-access` モード（Server 専用）**: `DANTALIAN_CF_ACCESS_TEAM_DOMAIN`（`<team>.cloudflareaccess.com`）、`DANTALIAN_CF_ACCESS_AUD`（Access Application の AUD）、`DANTALIAN_PROCESSOR_TOKEN`（または `_FILE`）が必須。1 つでも不足・不正なら起動拒否します。`DANTALIAN_API_TOKEN` は不要で、設定されていても読み込み・受理しません。Local プロファイルで指定した場合も起動拒否します。
- S3/Wasabi 接続設定が揃っていること（[WASABI_AND_CORS.md](WASABI_AND_CORS.md) §1）

---

## 2. エンドポイント契約

### 2.1 公開プローブ（認証不要・最小応答）

| パス | 用途 | 応答の性質 |
| --- | --- | --- |
| `GET /healthz` | 死活確認 | 最小の正常応答のみ（内部情報を含めない） |
| `GET /readyz` | 就任確認（DB 等が応答可能） | 最小の正常応答のみ。コンテナ HEALTHCHECK はこれを使用します |
| `GET /version` | バージョン表示 | バージョン文字列のみ |

認証ミドルウェアは上記 3 パスを公開として扱います（[`src/auth.rs`](../src/auth.rs) の `require_auth`）。

### 2.2 運用ステータス（認証必須）

| パス | 用途 |
| --- | --- |
| `GET /api/system/status` | DB 到達性、マイグレーション（スキーマ）バージョン、ストレージ設定（秘密情報はマスキング済み）、audio job キューの件数、Processor の最終確認時刻（heartbeat） |

未認証では `401`/`403` を返します。トークン類・署名付き URL がレスポンスやログに含まれないことが契約です（ストレージ設定は endpoint / region / bucket / prefix 等の非秘密部分のみを返し、アクセスキーは返しません）。

### 2.3 フロントエンド向け機能検出

| パス | 用途 |
| --- | --- |
| `GET /api/health` | 公開。`ok` / `version` / `authentication_required` / `authentication_mode` / `authentication_enforced` に加え、Native は `runtime: "native"`、`profile`（`local` / `server`）、`capabilities`（例: `presigned_multipart` の真偽）を返します。`authentication_required` は **ブラウザが Dantalian API トークンを入力する必要があるか** で、`api-token` モードではトークン設定時に true、`cloudflare-access` モードでは false です。`authentication_mode` は `api-token` / `cloudflare-access`、`authentication_enforced` は入口の認証が必須か（Access では true）を表します。[`static/js/auth.js`](../static/js/auth.js) はこの組で判定し、Access 時は API ログイン画面を表示せず Dantalian 資格情報も保存・送信しません。フロントエンドは `capabilities.presigned_multipart === true` で Server の直送経路を選択します（[`static/js/upload.js`](../static/js/upload.js)）。Worker は従来フィールドのみ（`authentication_mode` なし）を返し、フロントエンドは `api-token` 扱いにフォールバックします |

### 2.4 既存 CRUD

書籍・CD・トラック・シリーズ・アーティスト・プレイリスト等の `/api` CRUD は Native Local と同じ契約をそのまま使用します（Server プロファイルで API 形状は変わりません）。

### 2.5 Presigned multipart（Worker と同一契約）

ブラウザが Wasabi へ直接アップロードする経路です。パートサイズは **8 MiB 固定**（`MULTIPART_PART_SIZE`、[`src/ports/object_storage.rs`](../src/ports/object_storage.rs)）。

| ルート | 用途 |
| --- | --- |
| `POST /api/uploads/multipart/init`（別名 `POST /api/uploads/multipart`） | 書籍ファイル用セッション開始。リクエスト: `{expected_size, content_type, object_kind, file_name}`、応答: `{id, object_key, object_kind, content_type, part_size, status}` |
| `POST /api/books/:id/tracks/:tid/audio/multipart` / `POST /api/cds/:id/tracks/:tid/audio/multipart` | 音声用セッション開始（リクエスト／応答は同上、`object_kind: "audio"`） |
| `POST .../multipart/:id/parts/:n/sign` | パート `n` の presigned PUT URL を発行。応答: `{upload_url, part_number, expires_in}` |
| `POST .../multipart/:id/complete` | パート一覧 `[{part_number, etag}]` で完了。サイズ・Content-Type をセッションと照合します |
| `DELETE .../multipart/:id` | セッション中断（abort） |
| `POST /api/books/:id/files/finalize` | 完了済みセッションを書籍ファイルとして確定。リクエスト: `{session_id, name}` |
| `POST /api/books/:id/tracks/:tid/audio/finalize` / `POST /api/cds/:id/tracks/:tid/audio/finalize` | 完了済みセッションをトラック音声として確定。リクエスト: `{session_id, name}` |

運用上の注意:

- **8 MiB 未満の音声とカバー画像**は従来どおり同一 Origin のフォーム送信経路を使い、サーバーが Wasabi へ書き込みます（Server プロファイル）。書籍ファイルはサイズによらず multipart 直送です（Worker と同一のフロントエンド判定）。
- セッションは SQLite（`multipart_uploads` テーブル）に永続化されます。期限切れセッション（既定 86400 秒、`DANTALIAN_MULTIPART_SESSION_TTL_SECONDS`）は定期クリーンアップ（既定 3600 秒間隔、`DANTALIAN_MULTIPART_CLEANUP_INTERVAL_SECONDS`）で abort され、Wasabi 側の不完全な multipart も掃除されます。
- finalize は `complete` 状態のセッションに対して **1 回だけ** 成功します（二重 finalize は競合エラー）。サイズと Content-Type は finalize 時にも検証されます。
- Worker 現行実装では音声セッションの DELETE（abort）ルートが存在せず、フロントエンドは中断時の 404 を許容します（[`static/js/upload.js`](../static/js/upload.js)）。Server 側の契約では DELETE abort を提供しますが、Worker との差異として運用時は意識してください（未検証: §9）。

### 2.6 音声ジョブ API

詳細は [AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md)。管理 API は `POST /api/audio/jobs`、`GET /api/audio/jobs/:id`、`POST /api/audio/jobs/:id/retry`、内部 API（Processor 専用）は `/api/internal/audio/jobs/{claim,renew,complete,fail}`（プール）と `/api/internal/audio/jobs/:id/{claim,renew,complete,fail}`（ジョブ単位）です。

---

## 3. 認証と CSRF

### 3.1 認証モード

| モード | 有効化 | 管理 API・メディア配信 | 内部ジョブ API `/api/internal/audio/jobs/*` |
| --- | --- | --- | --- |
| `api-token`（既定・従来互換） | `DANTALIAN_AUTH_MODE` 未設定／空／`api-token` | `DANTALIAN_API_TOKEN` の Bearer、または `dantalian_api_token` Cookie | `DANTALIAN_PROCESSOR_TOKEN` の **Bearer のみ**（Cookie・Access JWT は不可） |
| `cloudflare-access` | Server で `DANTALIAN_AUTH_MODE=cloudflare-access` を明示 | 検証済みの `Cf-Access-Jwt-Assertion` のみ（Dantalian API トークンは不要・不受理） | `api-token` モードと同じく `DANTALIAN_PROCESSOR_TOKEN` の **Bearer のみ**。Access JWT だけでは `401` |

#### 共通の契約

- トークン比較・JWT 署名検証はいずれも検証失敗時に拒否する fail-closed です。JWT・API トークン・Processor トークン・認証ヘッダー・クレーム・鍵素材をログやエラー本文へ出力しません。S3 設定の `Debug` 表示もアクセスキーをマスクします。
- Server プロファイルは起動時に必須設定を検証します。`api-token` モードでは API トークンと Processor トークンが必須かつ別値。`cloudflare-access` モードでも Processor トークンは必須で、欠落時は起動拒否します。
- `DANTALIAN_API_TOKEN_FILE` / `DANTALIAN_PROCESSOR_TOKEN_FILE` は従来どおり秘密情報ファイルから読み込みます（直接指定が優先。前後空白を除去）。ただし Access モードは API トークンを読み込まないため `DANTALIAN_API_TOKEN(_FILE)` は不要です。
- ループバックのみの Local は `api-token` モードでトークン未設定でも従来どおり起動できます。Access モードは Local では利用できません。

#### Cloudflare Access JWT 検証（`cloudflare-access`）

- 資格情報は `Cf-Access-Jwt-Assertion` リクエストヘッダーに限定します。欠落、空、重複ヘッダー、非 UTF-8 は `401` です。`Cf-Access-Authenticated-User-Email` 等のメールヘッダーや Cookie の存在だけでは認証済みと判断しません。Access JWT を `Authorization: Bearer` に載せても管理 API の資格情報にはなりません。
- 署名アルゴリズムは **RS256 のみ** を許可します（`none`・HS256・別 RSA アルゴリズム等はヘッダー段階で拒否）。ヘッダーの `kid` が必須で、チームドメイン固定の公開鍵エンドポイント `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`（JWKS）から取得した RSA 署名検証用（`use` が `sig` または未指定、`key_ops` に `verify` を含む、`alg` が RS256 または未指定）の鍵だけを使います。トークンヘッダー内の埋め込み鍵や任意 URL は参照しません。
- issuer は `https://<team>.cloudflareaccess.com` と完全一致（末尾スラッシュ等も不一致）、audience は設定した `DANTALIAN_CF_ACCESS_AUD` を文字列または配列内に含むこと、を必須とします。`exp` は必須で期限切れを拒否、`nbf` が存在する場合は未来時刻を拒否します。時刻の猶予（leeway）は 0 秒とし、必須クレーム欠落・型不正・署名不一致・期限切れ・issuer/audience 不一致はすべて `401 authentication_required` です。
- JWKS はプロセス内キャッシュに 300 秒保持します。未知の `kid` または既知 `kid` の署名不一致では単一フライトで JWKS を再取得し、鍵ローテーション（新旧鍵の併存・差し替え）へ追従します。再取得は最短 10 秒間隔に制限して外部リクエスト増幅を防ぎます。JWKS の取得失敗・HTTP 非成功・不正 JSON・利用可能な鍵なしは認証を許可せず `503 authentication_unavailable` を返します（保持済み鍵での期限切れキャッシュ継続利用はしません）。
- `DANTALIAN_PROCESSOR_TOKEN` は Access モードでも必須で、内部 API `/api/internal/audio/*` は Processor トークンの Bearer が無ければ `401` です。Processor トークンを管理 API に提示した場合は従来どおり `403 processor_token_scope_violation` です。

### 3.2 CSRF チェック（Cookie 認証・Cloudflare Access 認証の状態変更リクエスト）

`dantalian_api_token` Cookie で認証されたリクエストと、**Cloudflare Access JWT で認証されたリクエスト** の `POST` / `PUT` / `PATCH` / `DELETE` には、同じ Origin / Fetch Metadata 検査を適用します（[`src/auth.rs`](../src/auth.rs) の `csrf_check`）。`Origin` ヘッダがある場合は Origin の scheme と authority が設定済み公開 Origin（未設定時はリクエスト Host）と一致しなければ拒否し、`Sec-Fetch-Site: cross-site` は無条件で拒否します。Bearer API トークンや Processor トークンによる非ブラウザ API には適用されません。Access は Cloudflare の Cookie から付与される環境依存の資格情報なので、Access 認証でもこの検査を省略しません。

- `DANTALIAN_PUBLIC_ORIGIN`（例: `https://dantalian.rumia-ch.uk`）を設定すると、この値が CSRF 判定の基準になります。Cloudflare Tunnel 等で Host が書き換わる環境や Access 運用では設定を推奨します。Tunnel 側で元の Host を保持する場合はリクエスト Host との一致でも判定できます。パス・クエリ・userinfo を含む値は起動時検証で拒否されます。
- `DANTALIAN_TRUST_PROXY=true` の場合のみ `X-Forwarded-Host` を信頼します。信頼するプロキシ配下でのみ有効にしてください（なりすまし可能な環境では CSRF 判定が迂回されます）。

### 3.3 Cloudflare Access 運用へ移行する場合の Infra 側変更

Dantalian サーバー（Server プロファイル）の設定だけで切り替えられ、Cloudflare Workers の再デプロイや D1・既存 DB・Wasabi オブジェクト・音声データの変更は行いません。Infra リポジトリ／本番 Quadlet 側では次を設定します。

1. Cloudflare Access アプリケーションのチームドメイン（`<team>.cloudflareaccess.com`）と Application AUD を確認し、サーバーの環境ファイル（例: `~/.config/dantalian/dantalian.env` または Infra 管理の secret/env）へ `DANTALIAN_AUTH_MODE=cloudflare-access`、`DANTALIAN_CF_ACCESS_TEAM_DOMAIN`、`DANTALIAN_CF_ACCESS_AUD` を設定します。既存の MAIL ポリシーと cloudflared 側の Access JWT 検証は維持します。
2. `DANTALIAN_PUBLIC_ORIGIN=https://<公開ドメイン>` を設定します（例: `https://dantalian.rumia-ch.uk`）。Tunnel が元の Host を保持する場合も、Access の状態変更 CSRF 判定を固定するため設定を推奨します。
3. `DANTALIAN_PROCESSOR_TOKEN(_FILE)` と対応する Podman secret `dantalian-processor-token` はそのまま維持し、Audio Processor と共有します。Processor コンテナの環境ファイル・Wasabi 資格情報は変更不要です。
4. `DANTALIAN_API_TOKEN_FILE` は Access モードでは不要です。Access 専用運用へ切り替える場合は、サーバーの環境ファイルから `DANTALIAN_API_TOKEN_FILE`（または `DANTALIAN_API_TOKEN`）を削除し、Quadlet のサーバー側 `Secret=dantalian-api-token,...` 行も外して `dantalian-api-token` secret を必須にしない構成にできます。環境変数を残しても Access モードは読まず受理しませんが、`Secret=` を残す場合は Podman secret 自体は存在させてください。
5. 新しい GHCR イメージへサーバーコンテナだけを更新します（例: 新しい `stable` を取得後 `systemctl --user daemon-reload && systemctl --user restart dantalian.service`）。既存の `/data`・`/cache` Volume、SQLite DB、Wasabi バケット／オブジェクト、音声ファイルはそのまま利用し、再作成・再アップロード・マイグレーションは行いません。

Web UI は Access 検証済みなら API ログインを表示せず、`dantalian_api_token` の入力・保存・Authorization 付与を行いません。Access セッション期限切れ時は API の `401`／Access ログインへのリダイレクトを検知してページを再読み込みし、Cloudflare Access の再認証へ誘導します（短時間の連続リロードは抑止）。

---

## 4. 配信（ダウンロード／再生）

Server プロファイルではメディア本体をサーバーが中継せず、短命な presigned GET URL へ **302 リダイレクト**します。

| パス | リダイレクト先 |
| --- | --- |
| `GET /images/:file` | `images/` オブジェクトの presigned GET |
| `GET /epubs/:file` | `epubs/` オブジェクトの presigned GET |
| `GET /audio/:file` | `audio/` オブジェクトの presigned GET（変換済みは `audio/encoded/...` 配下） |
| `GET /api/audio/stream/:hash?ext=&format=opus|aac` | 原音または変換済み音声の presigned GET（`format` 指定時は変換済み `audio/encoded/{opus,aac}/:hash.{opus,aac}`） |

- presigned GET の TTL は既定 **300 秒**（`DANTALIAN_S3_PRESIGN_GET_TTL_SECONDS`、許容範囲 30–604800 秒）。リダイレクト応答の `Cache-Control` は `private, max-age=<TTL-60>`（既定 240 秒）です。TTL を変更した場合はブラウザ／中間キャッシュの残存と合わせて考え、障害時は TTL を短くして無効化を早められます。
- `HEAD` リクエストには HEAD 用に署名した URL を使用します。Range / ETag / Content-Type / Content-Disposition は Wasabi からの応答がそのまま使われ、署名時のレスポンス上書き（Content-Type 指定等）に対応します。
- 音声要素は `crossOrigin="anonymous"` で取得するため、Wasabi バケットの CORS で再生ドメインからの GET を許可する必要があります（[WASABI_AND_CORS.md](WASABI_AND_CORS.md)）。
- 再生可否確認（playability）はオブジェクトの存在を調べ、不足する変換済み音声があれば省データジョブを投入します。オフラインキャッシュ（IndexedDB）はバイト列を保存するため、変換済みキャッシュ URL の整合性検査は従来どおり保持されます。
- narou.rs 連携の 302（`/api/narou/novels/:id/epub`）と、ブラウザから narou.rs への直接取得・サーバー側 EPUB フォールバックは従来どおりです（§8）。

---

## 5. リソース設定

| 設定 | 既定 | 説明 |
| --- | --- | --- |
| SQLite 接続 | 単一接続（`Mutex<Connection>`） | Native 既存の設計です。書き込みは直列化されるため、同時書き込み競合は起きませんが、長時間トランザクションは遅延要因になります。WAL 等の追加 PRAGMA は未採用です（未検証: §9） |
| `DANTALIAN_CACHE_DIR` | `{DATA_DIR}/cache`（コンテナでは `/cache`） | ローカルキャッシュ置き場。正本（source of truth）ではありません |
| `DANTALIAN_CACHE_MAX_MB` | `512` | キャッシュ上限。超過分は古いファイルから削除されます（§7。シンボリックリンクは辿りません） |
| アップロード一時領域 | `{DATA_DIR}/uploads` | Local のチャンク送信一時領域（Server の presigned 経路では不使用） |
| Audio Processor 同時実行数 | `1` | 外部プロセス側の設定（[AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md)）。一時領域はディスク上の `/work`（汎用サンプル）で、ジョブ開始時に `同時実行数 × MAX_TEMP（既定 4 GiB）+ MIN_FREE（既定 512 MiB）` の空きを事前チェックします（既定で 4.5 GiB。[AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) §4.1） |
| コンテナのメモリ／CPU | 汎用サンプルでは固定値なし（任意） | Quadlet 汎用サンプルに固定制限はなく、制限は任意の systemd `[Service]` ディレクティブ（`MemoryHigh=` 等）で運用側が付けます（[OCI_CONTAINERS.md](OCI_CONTAINERS.md) §5） |

### バックグラウンド処理の違い（Local / Server）

| 処理 | Local | Server |
| --- | --- | --- |
| アプリ内音声変換ワーカー | 有効 | 無効（外部 Audio Processor が SQLite ジョブを処理） |
| メディア同期（S3 upload-only） | 設定に応じて有効 | 使用しません（メディアは最初から Wasabi が主ストレージ） |
| DB バックアップ | 有効（設定時） | 有効（設定時。DB のみ。§7） |
| 期限切れ multipart の掃除 | チャンク一時ファイルの掃除のみ | 上記に加え、DB セッション＋ Wasabi 不完全 multipart の abort |
| キャッシュ容量掃除 | — | `DANTALIAN_CACHE_DIR` を上限内に保つ掃除 |

### メモリ目標（設計目標・未実測）

- Dantalian サーバー本体の RSS 目標: 通常運用で **250 MiB 以下**。
- Audio Processor の RSS 目標: 1 コア変換時で **384–512 MiB**。

これらは設計目標であり、実測値ではありません。測定方法と現状（未検証）は [AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) §7 および §9 を参照してください。

---

## 6. 設定の読み込み

- Local は従来どおりカレントディレクトリの `.env`（dotenvy）または環境変数から読み込みます。
- サーバー運用の完全な設定例は [`.env.server.example`](../.env.server.example)、Local 既存項目を含む例は [`.env.sample`](../.env.sample) です。実値・本物のバケット名・ID をドキュメントやコミットに含めないでください。
- コンテナでは環境ファイルを Podman の `EnvironmentFile`（Quadlet）で注入します。サーバーと Audio Processor では**ファイルを分け**（`dantalian.env` / `audio-processor.env`。汎用サンプル [`deploy/examples/quadlet/`](../deploy/examples/quadlet)）、秘密情報は Podman secrets を `/run/secrets/` へマウントし `*_FILE` で参照する形態を推奨します（[OCI_CONTAINERS.md](OCI_CONTAINERS.md) §4.3）。Processor 側の環境例は [`.env.server.example`](../.env.server.example) には含まれません（`deploy/examples/quadlet/audio-processor.env.example` が正本）。

---

## 7. バックアップとの関係

詳細は [OPERATIONS_BACKUP_RESTORE.md](OPERATIONS_BACKUP_RESTORE.md)。要点のみ:

- Native のバックアップは SQLite の Online Backup API で整合性のある DB スナップショットを作成し、local / WebDAV / S3 へスケジュール保存＋世代保持します。
- Server プロファイルでもバックアップ対象は **DB と設定メタデータのみ** です。Wasabi 上のメディア本体は読みません（メディアの保護は Wasabi 側のバージョン管理／複製／バックアップで別途行います）。
- キャッシュディレクトリは削除しても安全です（正本ではありません）。

---

## 8. narou.rs 互換性

Dantalian（Worker / Native Server）× narou.rs（Worker / Native Server）の組み合わせは従来契約を維持します。設定キーは `narou.url` / `narou.tags` / `narou.use_favorites` / `narou.browser_epub`（`/api/settings` 経由）、接続確認は `/api/narou/connection`、EPUB 取得は `/api/narou/novels/:id/epub` の 302、ブラウザ直接取得（Read API / EPUB / Plan / WASM / IndexedDB / フォールバック）は既存仕様のままです。Dantalian が narou.rs のセッションをプロキシすることはありません。公開 URL と内部 URL の使い分け、CORS、Cloudflare Tunnel / Access との関係は [WASABI_AND_CORS.md](WASABI_AND_CORS.md) §6 と [OCI_CONTAINERS.md](OCI_CONTAINERS.md) §4 を参照してください。

---

## 9. 実装状態（執筆時点の照合結果）

| 項目 | 状態 | 根拠 |
| --- | --- | --- |
| プロファイル／バックエンド選択、S3 設定（別名・`*_FILE`・TTL 検証）、キャッシュ掃除 | 実装済み | [`src/server_config.rs`](../src/server_config.rs) |
| 認証境界（管理／Processor 分離、定数時間比較、CSRF、公開プローブの扱い、Cloudflare Access JWT 検証・JWKS キャッシュ／ローテーション） | 実装済み | [`src/auth.rs`](../src/auth.rs)、[`src/auth/cloudflare_access.rs`](../src/auth/cloudflare_access.rs) |
| SQLite スキーマ v20（`audio_jobs` / `multipart_uploads` / `processor_heartbeats` 追加） | 実装済み | [`src/db/schema.rs`](../src/db/schema.rs)（`SCHEMA_VERSION = 20`） |
| audio job リポジトリ（claim／lease／冪等性／回復） | 実装済み | [`src/db/audio_jobs.rs`](../src/db/audio_jobs.rs) と [`src/ports/audio_jobs.rs`](../src/ports/audio_jobs.rs) |
| multipart セッションの DB 層（状態遷移・二重 finalize 防止・期限切れ検索） | 実装済み | [`src/db/multipart_uploads.rs`](../src/db/multipart_uploads.rs) |
| S3 アダプタ（presigned GET/HEAD/PUT、multipart 作成・署名・完了・中断、レスポンス上書き）と Local/S3 の振り分け | 実装済み | [`src/adapters/s3_object_storage.rs`](../src/adapters/s3_object_storage.rs)、[`src/adapters/media_storage.rs`](../src/adapters/media_storage.rs) の `MediaStorage` enum（Local では multipart 系を明示的に拒否） |
| `/healthz` / `/readyz` / `/version` / `/api/system/status` のルート登録と `/api/health` への `profile` / `capabilities` 追加 | 実装済み | [`src/main.rs`](../src/main.rs)、[`src/api/mod.rs`](../src/api/mod.rs)、[`src/api/system.rs`](../src/api/system.rs) |
| presigned multipart API ルート、finalize 時の検証、二重 finalize ブロック（HTTP 層）、期限切れセッション掃除 | 実装済み | [`src/api/multipart.rs`](../src/api/multipart.rs)、[`src/server_tasks.rs`](../src/server_tasks.rs)、[`src/api/audio_jobs.rs`](../src/api/audio_jobs.rs) |
| Server プロファイル時の起動分岐（S3 バックエンド選択、アプリ内変換ワーカー無効化、メディア同期無効化、presigned リダイレクト配信、playability のオブジェクト検査＋ジョブ投入、直接アップロードの S3 保存） | 実装済み | [`src/main.rs`](../src/main.rs)、[`src/adapters/media_storage.rs`](../src/adapters/media_storage.rs)、[`src/api/audio.rs`](../src/api/audio.rs)、[`src/api/media.rs`](../src/api/media.rs)、[`src/api/server_upload.rs`](../src/api/server_upload.rs) |
| メモリ目標（§5） | 未検証（未実測） | 実機での RSS 測定は未実施。測定手順は [AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) §7 |

HTTP 層・ストレージ・SQLite の結合テストは [`tests/server_profile.rs`](../tests/server_profile.rs)（ローカル完結の fake S3 利用）で検証済みです（認証／CSRF、EPUB・音声の presigned multipart と finalize、abort／期限切れ、Range 再生リダイレクト、ジョブの claim／lease／retry／失効回復、直接アップロード）。Cloudflare Access の単体・HTTP ミドルウェア回帰テストは [`src/auth/cloudflare_access/tests.rs`](../src/auth/cloudflare_access/tests.rs)（ローカル偽 JWKS とテスト専用鍵。正常・欠落・改ざん・期限切れ・AUD/issuer 不一致・鍵ローテーション・取得失敗・Access 認証の CSRF・内部 API 拒否を検証）、フロントエンドの認証回帰は [`worker/tests/auth_session_unit.mjs`](../worker/tests/auth_session_unit.mjs) で検証します。本物の Cloudflare Access／Wasabi を使った実環境 E2E は実機未検証です。

---

## 関連ドキュメント

- [WASABI_AND_CORS.md](WASABI_AND_CORS.md) — Wasabi 環境変数、オブジェクトキー、バケット CORS、セキュリティ境界
- [AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) — 音声ジョブと外部 Processor
- [OCI_CONTAINERS.md](OCI_CONTAINERS.md) — コンテナイメージと Quadlet 運用
- [OPERATIONS_BACKUP_RESTORE.md](OPERATIONS_BACKUP_RESTORE.md) — バックアップ／復旧
- [TECHNICAL_REFERENCE.md](TECHNICAL_REFERENCE.md) §1–§4 — Native / Worker 比較と既存契約
