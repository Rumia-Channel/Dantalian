# D1 → SQLite 逆移行（Cloudflare Worker から Native Server へ）

Cloudflare Worker（D1 + Wasabi）で運用していたデータを、Native Server プロファイル（SQLite + Wasabi）へ移す逆方向の移行手順です。順方向（SQLite → D1）は既存の [MIGRATION_RUNBOOK.md](MIGRATION_RUNBOOK.md) の `dantalian_migrate` 手順が正本であり、本書はその逆向きに特化します。

> **状態: ツール実装済み・実機未検証。** 逆移行の実装（[`src/migration_reverse.rs`](../src/migration_reverse.rs) と [`src/bin/dantalian_migrate.rs`](../src/bin/dantalian_migrate.rs) の `--reverse` 系 CLI）は存在し、単体テストで dry-run・再実行（`already_applied`）・改変ダンプ拒否を確認しています。一方で、本物の `wrangler d1 export` ダンプを使った本番データでの検証は未実施です（§9）。本番投入前にステージング環境で §6 の検証を行ってください。

---

## 1. 前提と全体像

- **入力**: `wrangler d1 export` で取得した D1 の SQL ダンプ（`d1.sql`）。
- **出力**: 新規の SQLite データベースファイル（例: `/data/db/dantalian.db`）。既存 DB への上書きはしません。
- **メディア**: Wasabi のオブジェクトはそのまま利用します。**再ダウンロード・再アップロードは行いません。** 本ツールは Wasabi へ一切書き込みません。
- **保持されるもの**: すべての ID、外部キー、BLOB（バイナリ列）、`settings` テーブルの設定値、オブジェクトキー（Wasabi 上の配置）。書籍・CD・トラック等の参照はそのまま接続します。

## 2. 手順

### 2.1 準備（書き込み凍結）

1. 移行前に **必ずバックアップを取ります**。Worker 側（D1 Time Travel のブックマーク、Wasabi は原則不変）。
2. カットオーバー直前は Worker への書き込みを止め（凍結）、実行中・未完了の処理を排出（ドレイン）します（§5）。
3. `wrangler d1 export` でダンプを取得します（本番 DB への影響のない読み取り専用操作です）。

```sh
# D1 のエクスポート（データベース名は環境に合わせて置き換えてください）
npx wrangler d1 export <database-name> --output ./d1.sql
```

### 2.2 dry-run（既定・本番に触れない）

```sh
cargo run --release --features native --bin dantalian_migrate -- \
  --reverse \
  --d1-export ./d1.sql \
  --sqlite /data/db/dantalian.db
```

オプションは次の契約です。

| オプション | 必須 | 既定 | 意味 |
| --- | --- | --- | --- |
| `--reverse` | 必須 | — | 逆移行モード |
| `--d1-export <path>` | 必須 | — | D1 SQL ダンプのパス |
| `--sqlite <path>` | 必須 | — | 書き込み先の SQLite ファイルパス |
| `--apply` | 任意 | なし（dry-run） | 実際に書き込む。新規 DB への初期化＋投入を行います |
| `--report <path>` | 任意 | 標準出力／既定レポート | テーブル別件数・検証結果のレポート出力先 |
| `--state <path>` | 任意 | サイドカー既定パス | 移行状態（指紋）の保存先（§3） |

### 2.3 apply

```sh
cargo run --release --features native --bin dantalian_migrate -- \
  --reverse \
  --d1-export ./d1.sql \
  --sqlite /data/db/dantalian.db \
  --apply \
  --report ./migration-report.json
```

動作の契約:

- **投入先は新規ファイルのみ** です。既存の（無関係な）DB があるターゲットは拒否します。
- 変換は **ステージングファイル上で行い、完了後に原子的にリネーム（rename）** します。途中失敗で中途半端な DB が本番パスに残ることはありません。
- 完了した移行は **サイドカー状態ファイルに指紋（fingerprint）を記録** します。同じダンプでの再実行は `already_applied` として無変更で終了します。指紋の異なるダンプ・ターゲットで再実行しようとすると拒否します。
- ロールバック手順は §7 です。ツールは本番の D1 / Wasabi を変更しません。

---

## 3. サイドカー状態と再実行

| 状況 | 動作 |
| --- | --- |
| 同じダンプで再実行 | `already_applied`（無変更） |
| 別のダンプ／無関係なターゲットで再実行 | 拒否（エラー）。新しい移行は新しいターゲットとサイドカーで行ってください |
| 途中でクラッシュした apply | ステージングは破棄され、本番パスは未変更のまま。同じコマンドで再実行してください（サイドカーが完了を記録していなければ再試行できます） |

手作業でサイドカーを書き換えないでください。再実行は同じ `--state` / `--sqlite` パスを指定してください。

---

## 4. テーブル対応（移行対象と除外）

### 4.1 移行する恒常テーブル（21 テーブル）

D1 の恒常テーブルはそのまま SQLite へ写し取ります（ID・FK・BLOB・設定値を保持）。SQLite 側のスキーマ定義は [`src/db/schema.rs`](../src/db/schema.rs) が正本です。

| テーブル | 主な内容 |
| --- | --- |
| `series` | シリーズ |
| `grand_series` / `grand_series_items` | 大シリーズと所属 |
| `authors` | 著者・アーティスト |
| `storage_locations` | 保管場所（階層） |
| `labels` | レーベル |
| `books` | 書籍 |
| `book_files` | 書籍ファイル（EPUB / PDF / ZIP）の参照 |
| `borrowers` | 借主 |
| `copies` | 所蔵コピー |
| `lending_history` | 貸出履歴 |
| `book_authors` | 書籍と著者の紐付け |
| `cds` | CD / オーディオブック |
| `cd_authors` | CD とアーティストの紐付け |
| `cd_metadata` | CD メタデータ |
| `tracks` | トラック |
| `track_authors` | トラックとアーティストの紐付け |
| `track_metadata` | トラック技術メタデータ |
| `playlists` / `playlist_tracks` | プレイリストと曲順 |
| `settings` | 全設定（`narou.*` を含む） |

加えて、Server プロファイルの新規テーブル `audio_jobs` / `multipart_uploads` / `processor_heartbeats` は移行先のスキーマ（v20）によって新規作成されます（Worker 側の同名テーブルからの移行は行いません。§5）。

### 4.2 移行しないもの（除外と再構築）

| 対象 | 扱い | 理由 |
| --- | --- | --- |
| `cover_objects` | 除外。移行先では再構築されます | カバー画像の参照は書籍・CD 行から導出できます（旧手順でも派生情報として扱われていました） |
| `object_uploads` | 除外。移行先では再構築されます | アップロード履歴は派生情報であり、本体の参照は各メディア行にあります |
| `audio_jobs` の実行中ジョブ | `queued` へリセット（試行回数 0、リース情報クリア） | リースは移行先では無効です。再開は Processor の claim で行われます |
| `audio_jobs` の完了・失敗 | そのまま移行 | 履歴として保持します |
| `multipart_uploads` の `pending` / `uploading` | 破棄（警告をレポートに記録） | 未完了の直送セッションは移行先では再開できません。ブラウザは再アップロードする必要があります。Wasabi 側の不完全 multipart は失効処理に任せます（[OPERATIONS_BACKUP_RESTORE.md](OPERATIONS_BACKUP_RESTORE.md) §5） |
| `multipart_uploads` の `complete` / `finalized` 等 | そのまま移行（状態を保持） | 完了済みセッションは finalize の検証に使われます |
| narou 関連の廃止済みキャッシュ（`narou_imports` 等） | 除外 | 廃止済みの派生キャッシュです。現在の narou 連携はサーバーに書誌・EPUB を保存しません（[TECHNICAL_REFERENCE.md](TECHNICAL_REFERENCE.md)）。`narou.*` 設定キーは `settings` 経由で保持されます |

---

## 5. カットオーバー前の排出（凍結）

データ不整合を防ぐため、ダンプ取得前は次の状態を作ってください。

1. **Worker への書き込み停止**: 登録・編集・アップロードの受け付けを止めます（Access ポリシーや Worker の無効化など、運用手段は既存手順に従います）。
2. **実行中ジョブの排出**: `audio_jobs` の `running` ジョブは、完了するか、リース失効で `queued` へ戻るまで待ちます。排出できないものは移行時に `queued`（試行 0、リースクリア）へリセットされる契約（§4.2）であることをレポートで確認してください。
3. **未完了 multipart の扱い**: `pending` / `uploading` セッションは移行時に破棄されます（レポートに警告）。ユーザーのアップロード中だったファイルは再送信が必要です。カットオーバー前にこの旨を周知してください。
4. **バックアップ**: D1 Time Travel のブックマークと、移行先（既存 SQLite がある場合）のバックアップを取ります。ツール自体は本番を変更しませんが、運用手順としての保険です。

---

## 6. 検証（移行後チェック）

apply のレポートで次を確認し、移行先 DB を直接開いても検証します。

1. **整合性**: `PRAGMA integrity_check;` が `ok` を返すこと。
2. **外部キー**: `PRAGMA foreign_key_check;` が空であること。
3. **件数一致**: ソース（D1 ダンプ）と移行先のテーブルごとの行数が一致すること（除外テーブルを除く）。
4. **内容ハッシュ**: 恒常テーブルの内容ハッシュ（レポートに含まれる）がソースと一致すること。
5. **実データ確認**: 書籍 1 件（表紙・EPUB・音声）、CD 1 件で、Native Server からメディアが参照できること（302 → Wasabi の GET が 200 を返すこと）。
6. **ジョブ再開**: Processor を起動し、リセットされた `queued` ジョブが claim されて変換が完了すること（テスト用の短い音声で確認）。

SQLite の CLI で確認する例:

```sh
sqlite3 /data/db/dantalian.db "PRAGMA integrity_check; PRAGMA foreign_key_check; PRAGMA user_version;"
```

---

## 7. ロールバック

移行先が問題なく稼働するまでは、ロールバック可能な状態を保ちます。

1. **Native Server を停止** します（移行先への書き込みを止めます）。
2. **移行前の状態へ戻します**。次のいずれか:
   - 移行前に取った SQLite バックアップを復元する（移行先に既存 DB があった場合）、または
   - 旧ターゲット（移行前のファイル）をそのまま使う。
3. **サイドカー状態ファイルを削除** します（再移行時の指紋混同を避けるため）。
4. **Worker へ戻す場合**: Worker を再デプロイし、D1 / Wasabi は移行中も変更されていないことを確認します（本ツールは両方を変更しません）。
5. ロールバック中に新規に発生したデータ（移行後に Native Server で書き込んだ分）は Worker 側には戻りません。カットオーバー期間中は書き込みを凍結したまま検証することを推奨します。

---

## 8. 順方向移行との対比

| 項目 | 順方向（SQLite → D1） | 逆方向（D1 → SQLite、本書） |
| --- | --- | --- |
| 入力 | SQLite ファイル＋ローカルメディア | `wrangler d1 export` の SQL ダンプ |
| メディア | ローカルから Wasabi へアップロード | Wasabi の既存オブジェクトをそのまま参照（再アップロードなし） |
| 実行 | `dantalian_migrate --sqlite ... --media-root ... [--apply]` | `dantalian_migrate --reverse --d1-export ... --sqlite ... [--apply]` |
| 正本手順書 | [MIGRATION_RUNBOOK.md](MIGRATION_RUNBOOK.md) | 本書（[MIGRATION_RUNBOOK.md](MIGRATION_RUNBOOK.md) からもリンク） |

---

## 9. 実装状態（執筆時点の照合結果）

| 項目 | 状態 | 根拠 |
| --- | --- | --- |
| 順方向 `dantalian_migrate`（SQLite → D1 + Wasabi） | 実装済み | [`src/bin/dantalian_migrate.rs`](../src/bin/dantalian_migrate.rs)、[MIGRATION_RUNBOOK.md](MIGRATION_RUNBOOK.md) |
| 逆方向ツール（`--reverse` / `--d1-export`、ステージング＋検証＋新規 DB へのコピー、サイドカー指紋） | 実装済み（単体テストあり・実機未検証） | [`src/migration_reverse.rs`](../src/migration_reverse.rs)（約2000行。指紋は SHA3-256、既定サイドカーは `<ターゲット>.reverse-migration.json`、`already_applied` と改変ダンプ拒否をテストで確認）。CLI は [`src/bin/dantalian_migrate.rs`](../src/bin/dantalian_migrate.rs) の `--reverse` モード |
| テーブル対応（恒常 21 テーブル、除外・派生情報の扱い） | 実装済み（単体テストあり・実機未検証） | `cover_objects` / `object_uploads` は除外し再導出可能と報告。実行中ジョブは `queued` リセット（試行 0・リースクリア）、`pending`/`uploading` multipart は破棄と警告。整合性・FK・件数・内容ハッシュの検証をレポートに記録（§6）。本物のダンプでの検証は未実施 |

実装は完了していますが、実機検証（本物のダンプでの §6 チェック、レポートの見方、ロールバックの実演）は未実施です。検証が終わったら本表を「実機確認済み」に更新してください。

---

## 関連ドキュメント

- [MIGRATION_RUNBOOK.md](MIGRATION_RUNBOOK.md) — 順方向（Native → Worker）移行手順書
- [NATIVE_SERVER.md](NATIVE_SERVER.md) — 移行先（Server プロファイル）の仕様
- [OPERATIONS_BACKUP_RESTORE.md](OPERATIONS_BACKUP_RESTORE.md) — バックアップと復元、期限切れセッションの掃除
- [TECHNICAL_REFERENCE.md](TECHNICAL_REFERENCE.md) §1 — スキーマバージョンの整合性
