# Wasabi（S3 互換ストレージ）と CORS

Server プロファイルおよび Cloudflare Worker プロファイルで使う Wasabi の設定・オブジェクトキー・バケット CORS・セキュリティ境界をまとめます。Server プロファイル全体は [NATIVE_SERVER.md](NATIVE_SERVER.md)、コンテナへの注入方法は [OCI_CONTAINERS.md](OCI_CONTAINERS.md) を参照してください。

> 実値（本物のエンドポイント、バケット名、アクセスキー、ID）は本書や設定例に書かないでください。設定例はすべてプレースホルダです。

---

## 1. 環境変数

正本は [`src/server_config.rs`](../src/server_config.rs) の `S3Config::from_env` です。優先順位は「直接指定 > `*_FILE`」で、ファイル内容は前後空白を除去して読み込みます。空欄のみの変数は未設定として扱います。

| 論理項目 | 優先名（正） | 別名（互換） | 備考 |
| --- | --- | --- | --- |
| エンドポイント | `WASABI_ENDPOINT` | `S3_ENDPOINT` / `DANTALIAN_S3_ENDPOINT` | 必須（S3 有効時）。URL 形式を検証します |
| リージョン | `WASABI_REGION` | `S3_REGION` / `DANTALIAN_S3_REGION` | 既定 `us-east-1` |
| バケット | `WASABI_BUCKET` | `DANTALIAN_BUCKET` / `S3_BUCKET` / `DANTALIAN_S3_BUCKET` | 必須。パス区切りを含めません |
| プレフィックス | `WASABI_PREFIX` | `S3_PREFIX` / `DANTALIAN_S3_PREFIX` | 任意。例: `dantalian/production`。前後スラッシュは正規化されます |
| アクセスキー ID | `WASABI_ACCESS_KEY_ID` | `S3_ACCESS_KEY_ID` / `DANTALIAN_S3_ACCESS_KEY_ID` | 必須。`*_FILE` 版あり（`WASABI_ACCESS_KEY_ID_FILE` 等） |
| シークレットキー | `WASABI_SECRET_ACCESS_KEY` | `S3_SECRET_ACCESS_KEY` / `DANTALIAN_S3_SECRET_ACCESS_KEY` | 必須。`*_FILE` 版あり |
| presigned GET TTL（秒） | `DANTALIAN_S3_PRESIGN_GET_TTL_SECONDS` | — | 既定 300、範囲 30–604800 |
| presigned PUT TTL（秒） | `DANTALIAN_S3_PRESIGN_PUT_TTL_SECONDS` | — | 既定 600、範囲 30–86400 |

関連する秘密情報ファイル:

| 変数 | 用途 |
| --- | --- |
| `DANTALIAN_API_TOKEN_FILE` | 既定 `api-token` モードで管理 API トークンをファイルから読み込む（直接指定 `DANTALIAN_API_TOKEN` が優先。`cloudflare-access` モードでは不要・不読み込み） |
| `DANTALIAN_PROCESSOR_TOKEN_FILE` | Processor トークンをファイルから読み込む（両認証モードで必須） |

注意:

- 一部の変数だけを設定すると起動エラーになります（部分設定は許容されません）。正しい組み合わせは [`.env.server.example`](../.env.server.example) を参照してください。
- 認証モードは `DANTALIAN_AUTH_MODE` で選びます（`api-token` が既定）。Server で `cloudflare-access` を明示する場合は `DANTALIAN_CF_ACCESS_TEAM_DOMAIN`・`DANTALIAN_CF_ACCESS_AUD`・`DANTALIAN_PROCESSOR_TOKEN(_FILE)` が必須で、API トークンは不要・不受理です。Access JWT は `Cf-Access-Jwt-Assertion` を Cloudflare 公開鍵で検証し、Wasabi 資格情報や署名付き URL の扱いは変わりません（[NATIVE_SERVER.md](NATIVE_SERVER.md) §3）。
- アクセスキーは `Debug` 表示・ステータス API・ログでマスクされます。設定エラー時もファイル内容やキーは出力されません（パス名のみ出力されます）。
- Audio Processor も同じ `WASABI_*` / `S3_*` 変数を読みます（Processor 側は `S3_ENDPOINT_URL` も受理します）。詳細は [AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) §4。

---

## 2. オブジェクトキー

`WASABI_PREFIX` を `{prefix}` とすると、メディアは次のキーで保存されます（[`src/ports/object_storage.rs`](../src/ports/object_storage.rs) の `object_key` / `audio_object_keys`）。**既存の Wasabi オブジェクトはキー体系が変わらないため、再アップロードなしにそのまま利用できます。**

| 種別 | キー |
| --- | --- |
| カバー画像 | `{prefix}/images/{id}.{ext}` |
| 書籍ファイル（EPUB / PDF / ZIP） | `{prefix}/epubs/{id}.{ext}` |
| 原音声 | `{prefix}/audio/{id}.{ext}` |
| 変換済み Opus | `{prefix}/audio/encoded/opus/{id}.opus` |
| 変換済み AAC | `{prefix}/audio/encoded/aac/{id}.aac` |

プレフィックス未設定時は先頭の `{prefix}/` がありません。旧形式の `file_hash`（拡張子付き `<hash>.<ext>`）と新形式（拡張子なし `<hash>`）は、拡張子を剥がして同一の `{id}` に解決されます（`media_object_id`）。そのため、旧来の直送アップロードで保存された原音と、presigned multipart で保存された変換済み成果物が同じキーで見つかります。

### メディア同期との関係

Local プロファイルのメディア同期（`MEDIA_SYNC_*`、S3 upload-only）は **Local 専用** です。Server プロファイルではメディアの主ストレージ自体が Wasabi であるためメディア同期は使用しません。間違えて Server で有効化しても主経路には影響しませんが、設定しないでください。

---

## 3. バケット CORS（ブラウザ直送・直取得の前提）

ブラウザは Wasabi へ直接 PUT（multipart パート）および GET（再生・閲覧・ダウンロード）を行います。次の CORS ルールをバケットに設定してください。**未設定の場合、ブラウザ側で `net::ERR_FAILED` や ETag 取得不可エラーになります。**

### CORS ルール例（XML）

Wasabi コンソールまたは S3 API の `PutBucketCors` で次のルールを設定します。`AllowedOrigin` はアプリの公開 Origin に置き換えてください（例はプレースホルダ）。

```xml
<CORSConfiguration>
  <CORSRule>
    <AllowedOrigin>https://app.example.com</AllowedOrigin>
    <AllowedMethod>GET</AllowedMethod>
    <AllowedMethod>HEAD</AllowedMethod>
    <AllowedMethod>PUT</AllowedMethod>
    <AllowedHeader>Content-Type</AllowedHeader>
    <AllowedHeader>Range</AllowedHeader>
    <ExposeHeader>ETag</ExposeHeader>
    <ExposeHeader>Content-Length</ExposeHeader>
    <ExposeHeader>Content-Range</ExposeHeader>
    <ExposeHeader>Accept-Ranges</ExposeHeader>
    <MaxAgeSeconds>3600</MaxAgeSeconds>
  </CORSRule>
</CORSConfiguration>
```

項目の意味と注意点:

| 項目 | 設定 | 理由 |
| --- | --- | --- |
| `AllowedOrigin` | アプリの正確な Origin（`https://<公開ドメイン>`）。複数ドメインを使う場合はドメインごとにエントリを追加 | 認証情報付きリクエストと組み合わせるため **ワイルドカード `*` は使用しません**。ワイルドカードは資格情報を伴う取得をブロックするか、セキュリティ境界を壊します |
| `AllowedMethod` | `GET` / `HEAD` / `PUT` | ブラウザが Wasabi へ直接行う操作はこの 3 つのみです。multipart の作成・完了・中断（CreateMultipartUpload 等）はサーバー／プロセッサ側の署名付き API 呼び出しであり、ブラウザは行いません。そのため `POST` / `DELETE` はブラウザ直送のために不要です |
| `AllowedHeader` | `Content-Type`、`Range`（および署名対象に含まれるその他のヘッダがあればそれも） | presigned URL の署名に含まれるヘッダは、ブラウザが実際に送信するリクエスト側でも許可が必要です。現行フロントエンドはパート PUT に `Content-Type` を付けず単純リクエストに寄せていますが、将来のクライアントが付ける場合はここで許可してください |
| `ExposeHeader` | `ETag`、`Content-Length`、`Content-Range`、`Accept-Ranges` | `ETag` は multipart 完了通知で各パートの照合に必須です。Range 系はシーク・部分取得の判定に必要です |
| `MaxAgeSeconds` | 例: `3600` | ブラウザの preflight キャッシュ時間。長くするほど設定変更の反映が遅れます |

補足:

- ブラウザのリクエストに `Authorization` ヘッダは含まれません（認証は presigned URL のクエリ署名で完結します）。CORS の `AllowedHeader` に `Authorization` を追加する必要はありませんし、追加しても意味がありません。
- ヘッダを追加して署名する想定の presigned PUT（例: `x-amz-*` 系の署名対象ヘッダ）を使う場合は、そのヘッダ名を `AllowedHeader` に追加してください。署名対象ヘッダが CORS で許可されていないと、ブラウザのリクエスト自体がブロックされます。
- バケット自体は **非公開（private）のまま** にしてください。パブリック読み取りに変更しないでください（§4）。
- 設定変更後はブラウザの preflight キャッシュ（`MaxAgeSeconds`）が残るため、反映確認はキャッシュを避ける（プライベートウィンドウ等）か、時間を置いてから行ってください。

---

## 4. セキュリティ境界

Server 形態では、エンドポイント側の認証（§NATIVE_SERVER §3）と Wasabi の presigned URL がセキュリティ境界です。次の点を前提としてください。

- **presigned URL は「知っている者だけが使える短命の鍵」です。** TTL（GET 既定 300 秒）以内は URL を知る誰でもオブジェクトにアクセスできます。URL をログ・画面・共有リンクに出さないでください。障害時は TTL を短くすることで実効的な無効化を早められます（既に発行済みの URL は TTL が切れるまで有効です）。
- **Cloudflare Access は Wasabi への直接アクセスを保護しません。** Access はアプリのドメイン（Tunnel 経由の入口）を守りますが、presigned URL で Wasabi に直接アクセスする経路は Access の対象外です。したがって「Access で守っているからバケットを公開してもよい」は誤りです。バケットは非公開のまま、CORS と短い TTL が境界になります。
- **認証はアプリ側の 302 発行時に行われます。** `/images/:file` 等の同一 Origin パスは、`api-token` モードでは API トークン、`cloudflare-access` モードでは検証済み Access JWT を要求し、通過した場合のみ presigned URL を発行します（[NATIVE_SERVER.md](NATIVE_SERVER.md) §3–§4）。
- **最小権限のキーを使います。** アプリ用キーと Processor 用キーは分離し、不要な権限（バケット削除等）を与えないでください。ルートキーは使用しないでください。
- **侵害時はキーをローテーションします。** ローテーションすると既存の presigned URL はすべて無効になります（利用中セッションは失敗しますが、再発行されます）。

### 例外: 期限切れセッションの掃除

Server は期限切れの **自ら作成した** multipart セッションのみを abort します（DB の `multipart_uploads` に記録され、期限を過ぎた `pending` / `uploading`）。他用途の不完全 multipart や既存オブジェクトを無断で削除することはありません（[OPERATIONS_BACKUP_RESTORE.md](OPERATIONS_BACKUP_RESTORE.md) §5）。

---

## 5. トラブルシューティング

| 症状 | 確認項目 |
| --- | --- |
| パート PUT が `ERR_FAILED` / CORS エラー | バケット CORS の `AllowedOrigin` がアプリ Origin と一致するか（`http` / `https`、ポート、サブドメインの取り違えに注意）。`ExposeHeader` に `ETag` があるか |
| `ETag` が読めない（multipart が進まない） | `ExposeHeader` に `ETag` を追加したか。追加後に preflight キャッシュが残っていないか |
| 署名エラー（`SignatureDoesNotMatch`） | サーバーと Processor で同じバケット／プレフィックス／リージョン／キーを使っているか。`WASABI_PREFIX` の不一致が最頻出です |
| 404 になる（Object Not Found） | プレフィックスとオブジェクトキーの対応（§2）。旧形式 `file_hash` は自動で正規化されますが、プレフィックス違いは正規化されません |
| 音声が再生できない（CORS） | 音声要素は `crossOrigin="anonymous"` です。再生ドメインが `AllowedOrigin` に含まれるか、`GET` が許可されているかを確認してください |
| 設定変更が反映されない | `MaxAgeSeconds` の preflight キャッシュと、302 応答の `Cache-Control: private, max-age=<TTL-60>` による中間キャッシュを確認してください。確認時はキャッシュを避けてください |

---

## 6. narou.rs 側の CORS と URL の使い分け

narou.rs 連携では、ブラウザが narou.rs 側のストレージへ直接アクセスする経路があります（リファレンス: [BIBI_INTEGRATION.md](BIBI_INTEGRATION.md) の narou 直接取得の項）。

- narou.rs の S3 バケット CORS でも、Dantalian の公開 Origin からの `GET` / `HEAD` を許可し、同じ Origin を narou.rs の `external-api.allowed-origins` に登録してください（詳細は [DEPLOYMENT_CHECKLIST.md](DEPLOYMENT_CHECKLIST.md) §4 と narou.rs 側ドキュメント）。
- **公開 URL と内部 URL は別物です。** コンテナ内から Dantalian サーバーへ到達する内部 URL（例: `http://dantalian:3000`）と、ブラウザが使う公開 URL（Tunnel / Access 経由の `https://...`）を混同しないでください。Processor の `DANTALIAN_INTERNAL_API_URL` は内部 URL であり、ブラウザ向け Origin には使えません。
- Cloudflare Tunnel で公開する場合、Tunnel が元の `Host` を保持するか、`DANTALIAN_PUBLIC_ORIGIN` を設定して CSRF 判定の基準を明示してください（[NATIVE_SERVER.md](NATIVE_SERVER.md) §3）。
- Dantalian は narou.rs のセッション（Cookie）をプロキシしません。ブラウザ変換（`narou.browser_epub`）が無効な場合は、従来の `/api/narou/novels/:id/epub` → 302 のフォールバックがそのまま機能します。

---

## 7. 実装状態（執筆時点の照合結果）

| 項目 | 状態 | 根拠 |
| --- | --- | --- |
| S3 設定の読み込み（別名・`*_FILE`・検証・TTL 範囲） | 実装済み | [`src/server_config.rs`](../src/server_config.rs) |
| presigned GET/HEAD/PUT・パート署名の実装 | 実装済み | [`src/adapters/s3_object_storage.rs`](../src/adapters/s3_object_storage.rs)（path-style、チェックサムヘッダを署名対象にしない設定を含む） |
| サーバーからの 302 配信ルート（§NATIVE_SERVER §4） | 実装済み | [`src/api/media.rs`](../src/api/media.rs)、[`src/api/audio.rs`](../src/api/audio.rs)、[`src/main.rs`](../src/main.rs)。fake S3 で Location／TTL／Range を検証済み |
| バケット CORS の実効確認 | 未検証（実機確認が必要） | 本物のバケットでの検証手順は §5。CI のマシン検証はありません |

---

## 関連ドキュメント

- [NATIVE_SERVER.md](NATIVE_SERVER.md) — プロファイル、認証、配信契約
- [AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) — Processor 側の Wasabi 設定
- [OCI_CONTAINERS.md](OCI_CONTAINERS.md) — コンテナへの秘密情報注入
- [DEPLOYMENT_CHECKLIST.md](DEPLOYMENT_CHECKLIST.md) §4 — Worker 本番での CORS 確認項目（本書と共通）
