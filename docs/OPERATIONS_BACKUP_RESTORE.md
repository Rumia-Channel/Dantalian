# 運用: バックアップと復旧（Native / Server 共通）

Native バイナリのバックアップ、復旧手順、期限切れセッションの掃除、破壊的操作をしない原則をまとめます。Local と Server のどちらでも DB バックアップの仕組みは共通です。メディア（Wasabi）の保護は本書の範囲外（Wasabi 側の対策）であり、その境界を明示します。

---

## 1. バックアップの範囲（重要）

| 対象 | バックアップされるか | 備考 |
| --- | --- | --- |
| SQLite データベース（書誌・設定・ジョブ・セッション等すべて） | **される** | Online Backup API による整合スナップショット（§2） |
| `settings` の設定メタデータ | **される**（DB の一部として） | 設定は DB 優先（環境変数は初期値）の既存契約です |
| Wasabi 上のメディア本体（画像・EPUB・音声・変換済み音声） | **されない** | Server プロファイルでも読みません。Wasabi のバージョン管理／レプリケーション／ライフサイクル等で別途保護してください（§4） |
| ローカルメディアファイル（Local の `images/` / `audio/` / `epubs/`） | **されない** | バックアップ対象は DB のみです。Local のファイル保護はメディア同期（upload-only）やファイルシステム側の対策で行ってください |
| キャッシュディレクトリ | **されない**（不要） | 削除しても安全です（正本ではありません。§5） |
| Audio Processor の一時ワークスペース（`/work`） | **されない**（不要） | ディスク上の使い捨て領域であり、実行中ジョブの作業コピーしか入りません。消失してもジョブは失敗→再投入されます（§5.2）。`/data`（永続）と混同しないでください |

つまり「バックアップを復元すれば完全に戻せる」のは DB（と設定）であり、メディア本体の損失にはなりません。Wasabi 側の保護とセットで運用してください。

---

## 2. バックアップの仕組み

実装は [`src/backup.rs`](../src/backup.rs)（保存先・スケジュール・保持、新規作成は [`src/db/books.rs`](../src/db/books.rs) の `backup_to_file` が rusqlite の Online Backup API を使用）です。

- **方式**: SQLite Online Backup API で一時ファイルへスナップショットを作成してから保存先へ運びます。アプリ稼働中のまま整合のあるコピーが得られます（書き込み停止は不要。原理上は SQLite 内部で安全にコピーされます）。
- **保存先（`BACKUP_DEST_TYPE`）**: `local`（ローカルパス）/ `webdav` / `s3`。設定キーは `backup.*`（DB）または `BACKUP_*`（環境変数）。DB 設定が優先されます。
- **スケジュール**: `BACKUP_SCHEDULE_TIME`（`HH:MM`）＋ `BACKUP_SCHEDULE_TZ`。起動時にも設定を読んで常駐します。
- **保持（世代）**: `BACKUP_RETENTION`（既定 7 世代）。超過分は古いファイルから削除されます（保存先ごとの保持に限ります。Wasabi のメディアには影響しません）。
- **終了時バックアップ**: 設定が有効な場合、グレースフルシャットダウン時にもバックアップが実行されます（従来動作）。
- **S3 保存先について**: バックアップ専用の S3 設定（`BACKUP_S3_*`）はメディア用 Wasabi 設定とは別です。混同しないでください（[`.env.sample`](../.env.sample) のバックアップ節）。

Server プロファイルでもこの仕組みはそのまま使えます。メディア同期（`MEDIA_SYNC_*`）は Local 専用のため、Server では設定しないでください（[NATIVE_SERVER.md](NATIVE_SERVER.md) §5）。

---

## 3. 復旧手順（リストア）

```sh
# 1) アプリ（サーバーおよび Processor）を停止する
systemctl --user stop dantalian.service dantalian-audio-processor.service

# 2) 現在の DB を退避する（念のため）
cp /data/db/dantalian.db /data/db/dantalian.db.before-restore

# 3) バックアップファイルで DB を置き換える
cp <backup-file> /data/db/dantalian.db

# 4) 整合性を検証する
sqlite3 /data/db/dantalian.db "PRAGMA integrity_check; PRAGMA foreign_key_check; PRAGMA user_version;"

# 5) アプリを起動し、メディア参照を確認する（302 → Wasabi GET 200）
systemctl --user start dantalian.service dantalian-audio-processor.service
curl -fsS -H "Authorization: Bearer <token>" https://<app-host>/api/system/status
```

復旧時の注意:

- **Wasabi の設定はそのまま維持してください。** バケット・プレフィックス・キーを変えると、DB が参照するオブジェクトキーとずれます。復旧先で S3 設定（endpoint / bucket / prefix / キー）を変える場合は、メディア側の配置も合わせて移行してください（[WASABI_AND_CORS.md](WASABI_AND_CORS.md) §2）。
- スキーマが新しいバックアップで古いバイナリを起動しないでください。新しいスキーマの DB を古いバイナリは拒否します（逆も、移行は additive のみを前提としています。詳細は [OCI_CONTAINERS.md](OCI_CONTAINERS.md) §6）。
- 検証（`integrity_check` が `ok`、`foreign_key_check` が空）を終えるまで書き込みを受け付けない運用を推奨します。
- リストア直後は未完了だった multipart セッションやリース中のジョブが残っている可能性があります。期限切れジョブ／セッションは自動で回復・掃除されます（§5）。

---

## 4. Wasabi メディアの保護（別途必要）

DB バックアップにはメディア本体が含まれません。Wasabi 側で次を検討してください（本リポジトリの設定対象外）。

- **バージョン管理**: オブジェクトの上書き・削除を履歴として残します。誤削除からの復旧はバージョン単位で行えます。
- **レプリケーション／クロスリージョン複製**: バケット障害への備えです。
- **ライフサイクル**: 不完全 multipart の残骸の自動失効（セッション期限と合わせて二重に掃除されます。§5）。
- **アクセスキー運用**: アプリ用と Processor 用の分離、最小権限、定期ローテーション（[WASABI_AND_CORS.md](WASABI_AND_CORS.md) §4）。

---

## 5. 期限切れセッションとキャッシュの掃除（破壊的操作をしない原則）

### 5.1 multipart セッションの掃除

- 期限を過ぎた `pending` / `uploading` セッション（既定 86400 秒。`DANTALIAN_MULTIPART_SESSION_TTL_SECONDS`）は、定期クリーンアップ（既定 3600 秒間隔）で abort され、Wasabi 側の不完全 multipart も掃除されます（`ServerOptions`、[`src/server_config.rs`](../src/server_config.rs)）。
- 掃除の対象は **サーバーが作成したセッションのみ**（DB の `multipart_uploads` に記録されたもの）です。他用途の不完全 multipart や既存オブジェクトは対象外です。
- `complete`（完了済みだが未 finalize）セッションは掃除対象ではありません。finalize 待ちのセッションを勝手に消すことはしません。

### 5.2 キャッシュの掃除

- `DANTALIAN_CACHE_DIR`（既定 `{DATA_DIR}/cache`）は正本ではありません。安全に削除できます。
- 上限（`DANTALIAN_CACHE_MAX_MB`、既定 512 MiB）を超えた場合、古い通常ファイルから削除されます。シンボリックリンクは辿らず、ディレクトリは削除しません（[`cleanup_cache_dir`](../src/server_config.rs)）。
- キャッシュを全削除してもアプリは再構築できます（初回アクセス時に再生成されます）。

### 5.2.1 Audio Processor の一時ワークスペース（`/work`）

- `/work` はディスク上の使い捨て領域です（汎用サンプルでは named volume。tmpfs ではありません）。バックアップ対象外です（§1）。
- ワークスペースは、正常終了・エラー・キャンセル・SIGTERM のいずれでも後片付けされ、ロックファイルで実行中を保護します。起動時の掃除は設定ディレクトリ配下の自プレフィックス付きに限定され、ユーザーのメディア・設定・DB・無関係なファイルを削除しません（[AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) §5）。
- 復旧時に `/work`（および `/data` 等）へ機械的な再帰 `chown` をかけないでください。イメージが用意するディレクトリは uid/gid 10001 で作成され、named volume はその所有権で初期化されます（[OCI_CONTAINERS.md](OCI_CONTAINERS.md) §1）。既存データの所有権が壊れている場合は、対象を特定して個別に対処してください。

### 5.3 既存オブジェクトへの原則

- **一時的な S3 障害で既存オブジェクトを自動削除しません。** ストレージの到達性エラーは失敗として扱われ、GC の対象にはしません。
- **既定では破壊的 GC を行いません。** 参照されていないと見えるオブジェクトの自動削除は行いません（参照の真実は DB 側にありますが、誤判定による消失を防ぐためです）。
- 参考: Local のチャンクアップロード一時ファイルも定期掃除の対象ですが、これは一時領域内のみです。Processor の `/work` 掃除も同様に一時領域内に限定されます（§5.2.1）。

---

## 6. 日常運用チェック

| 確認 | 方法 |
| --- | --- |
| バックアップが成功しているか | 保存先に新しい世代ファイルがあるか。アプリログ（`Starting database backup` 以降のエラー有無） |
| Processor が生きているか | `GET /api/system/status` の Processor 最終確認時刻が新しいか／Processor コンテナの `--healthcheck`（[AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) §5） |
| ジョブが滞留していないか | `GET /api/system/status` のキュー件数。滞留時は [AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) §6 の確認順序で切り分け |
| 期限切れセッションの蓄積 | `multipart_uploads` の `pending` / `uploading` が古いまま増えていないか（掃除間隔の設定を確認） |

---

## 7. 実装状態（執筆時点の照合結果）

| 項目 | 状態 | 根拠 |
| --- | --- | --- |
| Online Backup API による DB バックアップ（local / WebDAV / S3、スケジュール、保持、終了時） | 実装済み | [`src/backup.rs`](../src/backup.rs)、[`src/db/books.rs`](../src/db/books.rs) の `backup_to_file` |
| キャッシュ上限の掃除（シンボリックリンクを辿らない） | 実装済み | [`src/server_config.rs`](../src/server_config.rs) の `cleanup_cache_dir` |
| 期限切れ multipart の DB 検索（掃除対象の抽出） | 実装済み | [`src/db/multipart_uploads.rs`](../src/db/multipart_uploads.rs) の `expired_multipart_sessions` |
| 定期クリーンアップの配線（セッション abort＋ Wasabi 掃除、キャッシュ掃除のスケジュール） | 実装済み | [`src/server_tasks.rs`](../src/server_tasks.rs) と [`src/main.rs`](../src/main.rs)（起動時＋定期実行）。失効セッションは fake S3 との統合テストで検証済み |
| Wasabi バージョン管理等の設定 | 対象外（運用側） | バケット側の設定であり、本リポジトリには含みません（§4） |

---

## 関連ドキュメント

- [NATIVE_SERVER.md](NATIVE_SERVER.md) §7 — バックアップとの関係（要約）
- [WASABI_AND_CORS.md](WASABI_AND_CORS.md) — Wasabi の保護と境界
- [D1_TO_SQLITE_MIGRATION.md](D1_TO_SQLITE_MIGRATION.md) — 逆移行時のバックアップとロールバック
- [OCI_CONTAINERS.md](OCI_CONTAINERS.md) §6 — 更新前後のバックアップと切り戻し
