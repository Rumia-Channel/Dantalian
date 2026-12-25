# Audio Processor（外部音声変換プロセス）

省データ再生（Opus / AAC 変換）のジョブキューと、外部プロセスとして動作する Audio Processor の運用仕様です。Server プロファイルでは変換はアプリ内では行わず、SQLite に永続化されたジョブを Processor が claim して Wasabi 上で変換します。Local プロファイルのアプリ内変換と、Cloudflare Worker の Queue + Container 構成は維持されます（[TECHNICAL_REFERENCE.md](TECHNICAL_REFERENCE.md) §4）。

> 本書の数値（リース秒数・試行上限・既定値）はコードと照合済みのものを記載しています。メモリ使用量は **設計目標であり未実測** です（§7）。

---

## 1. ジョブのライフサイクル

`audio_jobs` テーブル（SQLite。スキーマは [`src/db/schema.rs`](../src/db/schema.rs)、リポジトリは [`src/db/audio_jobs.rs`](../src/db/audio_jobs.rs)、ポート定義は [`src/ports/audio_jobs.rs`](../src/ports/audio_jobs.rs)）が唯一の権限者（オーソリティ）です。Redis / RabbitMQ / Cloudflare Queue は Server プロファイルでは使用しません。

状態遷移: `queued → running → completed`（失敗時は `failed`、リトライで `queued` へ戻ります）。

### 投入（enqueue）

- 管理 API: `POST /api/audio/jobs`（ブラウザ・管理画面）、状態確認 `GET /api/audio/jobs/:id`、失敗時の手動リトライ `POST /api/audio/jobs/:id/retry`。
- 再生可否確認（playability）や設定変更時に、不足している変換済み音声のジョブが自動投入されます（Worker と同一の契約）。
- **冪等性**: `(owner, idempotency_key)` に一意制約があります。同じ冪等キーの再投入は新しいジョブを作りません。省データ走査の自動リトライは同一音源・同一コーデックにつき最大 3 世代（`data-saver:<hash>:<codec>:retry<N>`）までで、恒久失敗が無限に再登録されることを防ぎます（手動リトライ API には適用されません）。
- **アクティブ出力の競合防止**: `(owner, output_object_key)` に対して `queued` / `running` / `completed` のジョブが存在する場合は、二重変換を避けるため新規投入が抑止されます。

### claim とリース（processor のみ）

内部 API（Processor トークン必須）は次の 2 形態を持ちます。Processor は設定に応じて自動で選択します（§3）。

| 形態 | ルート | 備考 |
| --- | --- | --- |
| プール | `POST /api/internal/audio/jobs/{claim,renew,complete,fail}` | 次に処理可能なジョブを 1 件 claim します |
| ジョブ単位 | `POST /api/internal/audio/jobs/:id/{claim,renew,complete,fail}` | 特定ジョブのみを対象にします（固定ジョブ実行モード） |
| 旧プール（互換） | `POST /api/audio/jobs/{claim,renew,complete,fail}` | Worker 既存契約との互換用です。Server では内部トークン境界（§NATIVE_SERVER §3）の外にあるため、通常運用では内部プール形態を使ってください |

- **リース時間**: 30–3600 秒、既定 **900 秒**（`DANTALIAN_PROCESSOR_LEASE_SECONDS`）。範囲外はクランプされます。
- **heartbeat（renew）**: リース時間の 1/3 ごとに renew し、間隔は 30–300 秒にクランプされます（`heartbeat_interval`、[`src/bin/audio_processor.rs`](../src/bin/audio_processor.rs)）。900 秒リースでは 300 秒間隔です。
- **試行上限**: 1 ジョブの claim は最大 **3 回**（`MAX_AUDIO_JOB_ATTEMPTS`）。上限に達したジョブは `failed` として確定します。
- **期限切れリースの回復**: claim のたびに（および回復処理で）期限切れの `running` ジョブが走査され、試行上限未満なら `queued` へ再投入、上限なら `failed` になります。
- **古いリースの無効化**: リースが失効した後、旧 `processor_id` / 旧 `lease_token` からの renew / complete / fail は拒否されます。二重完了や別プロセスによる横取り完了は起きません。
- **失敗とバックオフ**: Processor は失敗種別に応じて retryable / permanent を報告し、バックオフ（`next_attempt_at`）を伴って再投入されます。手動リトライは `POST /api/audio/jobs/:id/retry` です。
- **キャンセルについて**: 専用のキャンセル API は現行契約にありません（Worker 既存契約と同一）。実行中ジョブのキャンセルは、Processor 側のシャットダウンで失敗報告して再投入するか、§6 の手順（停止）で行ってください。未検証: UI 経由のキャンセル導線は存在しません。

---

## 2. Processor の処理内容

1. 内部 API からジョブを claim する（§1）。
2. 入力オブジェクトを Wasabi から **ストリーミングでダウンロード** し、一時ワークスペースへ置く（全体をメモリに読み込みません）。
3. ファイルストリーミングでデコード／エンコードする（[`src/audio_codec.rs`](../src/audio_codec.rs) の `stream_audio_file_with_rate`。ローカルアプリ内ワーカーも同じストリーミング経路を使います）。出力はファイルに書き出されます。
4. 変換済みオブジェクトを Wasabi へ **ストリーミングでアップロード** する（`ByteStream::from_path`）。
5. complete を報告する。失敗時は fail を報告し、ワークスペースは後始末されます。

入力・出力のキーはジョブが保持します（`input_object_key` / `output_object_key`。例: `audio/{id}.flac` → `audio/encoded/opus/{id}.opus`）。ブラウザは変換の完了を待ちません（再生可否確認と次回ロード時に反映されます）。

---

## 3. 起動モードとルート選択

Processor のルート選択（[`src/bin/audio_processor.rs`](../src/bin/audio_processor.rs) の `select_route`）は次のとおりです。

| 条件 | ルート形態 | 用途 |
| --- | --- | --- |
| `DANTALIAN_AUDIO_JOB_ID` が設定されている | ジョブ単位（`/api/internal/audio/jobs/:id/{op}`） | 固定ジョブ実行（テスト・単発実行） |
| `DANTALIAN_PROCESSOR_TOKEN` がある、または `DANTALIAN_PROCESSOR_INTERNAL_API` が真 | 内部プール（`/api/internal/audio/jobs/{op}`） | Server プロファイルの通常運用 |
| 上記なし | 旧プール（`/api/audio/jobs/{op}`） | Worker 既存契約との互換（レガシー） |

`DANTALIAN_PROCESSOR_ONCE=1` の場合は、claim がジョブなしを返すまで排出して終了します（単発実行・スモーク用。通常運用では常駐モードで使用します）。

---

## 4. 環境変数

正本は [`src/bin/audio_processor.rs`](../src/bin/audio_processor.rs) の設定読み込みです（変数名・既定値とも照合済み）。

| 変数 | 既定 | 説明 |
| --- | --- | --- |
| `DANTALIAN_INTERNAL_API_URL` | （必須） | サーバーの内部 API 基点 URL（コンテナ内 DNS 名など。例: `http://dantalian:3000`）。ブラウザ向け公開 URL ではありません |
| `DANTALIAN_WORKER_BASE_URL` | — | 互換名。`DANTALIAN_INTERNAL_API_URL` 未設定時のみ使用します |
| `DANTALIAN_PROCESSOR_TOKEN` | （必須※） | 内部 API 用トークン。※旧プール互換モードでは `DANTALIAN_API_TOKEN` へのフォールバックがありますが、Server 運用では Processor 専用トークンを必ず設定してください |
| `DANTALIAN_API_TOKEN` | — | 互換フォールバック（旧プールモードのみ） |
| `DANTALIAN_PROCESSOR_INTERNAL_API` | — | 真（`1` 等）で内部プール形態を強制します |
| `DANTALIAN_AUDIO_JOB_ID` | — | 設定すると固定ジョブモード（32 文字 hex のジョブ ID） |
| `DANTALIAN_PROCESSOR_ID` | 自動生成 | プロセス識別子（1–128 文字）。ログと heartbeat の突き合わせに使います |
| `DANTALIAN_PROCESSOR_CONCURRENCY` | `1` | 同時変換数。Server のリソース目標では `1` を推奨します |
| `DANTALIAN_PROCESSOR_LEASE_SECONDS` | `900` | リース時間（30–3600 にクランプ） |
| `DANTALIAN_PROCESSOR_POLL_INTERVAL_SECONDS` | `5` | ジョブなし時のポーリング間隔 |
| `DANTALIAN_PROCESSOR_POLL_MAX_SECONDS` | `60` | ポーリング間隔の上限（バックオフ上限） |
| `DANTALIAN_PROCESSOR_MAX_INPUT_BYTES` | 3 GiB | 入力オブジェクトの上限（超過は失敗として報告） |
| `DANTALIAN_PROCESSOR_MAX_TEMP_BYTES` | 4 GiB | 一時ワークスペースの上限 |
| `DANTALIAN_PROCESSOR_MIN_FREE_BYTES` | 512 MiB | 処理開始に必要な空き容量の下限 |
| `DANTALIAN_PROCESSOR_TMP_DIR` | `TMPDIR` 解決値（コンテナでは `/tmp`） | 一時ワークスペース置き場 |
| `DANTALIAN_PROCESSOR_STALE_WORKSPACE_SECONDS` | `3600` | 起動時の残留ワークスペース掃除の対象年齢。起動時に前回の残骸を掃除します |
| `DANTALIAN_PROCESSOR_SHUTDOWN_GRACE_MS` | `3000` | シグナル受信時の猶予 |
| `DANTALIAN_PROCESSOR_HEALTH_FILE` | `{TMP_DIR}/dantalian-audio-processor.health` | heartbeat ファイルのパス（§5） |
| `DANTALIAN_PROCESSOR_HEALTH_MAX_AGE_SECONDS` | `120` | `--healthcheck` が正常とみなす最終更新からの上限 |
| `DANTALIAN_PROCESSOR_ONCE` | — | 真で単発排出モード（§3） |
| `WASABI_*` / `S3_*` | （必須） | Wasabi 接続。`WASABI_BUCKET`、`WASABI_ACCESS_KEY_ID`、`WASABI_SECRET_ACCESS_KEY`、`WASABI_ENDPOINT`、`WASABI_REGION`（別名 `S3_*`、`S3_ENDPOINT_URL`）。プレフィックスはジョブのオブジェクトキーに含まれます |

---

## 5. 死活監視・終了処理

- **`--healthcheck`**: heartbeat ファイルの更新時刻が `DANTALIAN_PROCESSOR_HEALTH_MAX_AGE_SECONDS`（既定 120 秒）以内なら終了コード 0、そうでなければ非 0 を返します。コンテナの `HEALTHCHECK` および systemd の死活確認に使えます。
- **heartbeat ファイル**: 常駐中は定期的に更新されます（ファイル不在・陳腐化は未起動または停止とみなされます）。
- **sd_notify**: `NOTIFY_SOCKET` がある環境（systemd）では `READY=1` / `WATCHDOG=1` / `STOPPING=1` を通知します。コンテナ内（socket なし）では無効化されます。
- **シグナル**: `SIGTERM` / `SIGINT` を受けると、処理中のジョブを安全に終わらせる猶予（`DANTALIAN_PROCESSOR_SHUTDOWN_GRACE_MS`）の後に停止します。中断されたジョブはリース失効後に自動で再投入されます（§1）。
- **残留ワークスペース**: 起動時に古い一時ワークスペースを掃除します（`DANTALIAN_PROCESSOR_STALE_WORKSPACE_SECONDS`）。プロセスをKillしても、次回起動で回収されます。
- **ログ**: 構造化イベント（`audio_job.claimed` / `completed` / `failed` / `cancelled` 等）を出力します。トークン・署名付き URL・オブジェクトの中身は出力されません。

systemd テンプレートやコンテナ定義は [OCI_CONTAINERS.md](OCI_CONTAINERS.md) を参照してください。

---

## 6. 運用手順

### 起動（コンテナ）

Quadlet のサンプルでは Processor コンテナはポートを公開せず、`dantalian.network` 内でサーバーへ到達します（[`deploy/quadlet/dantalian-audio-processor.container`](../deploy/quadlet/dantalian-audio-processor.container)）。設定ファイルはサーバーと共通の `dantalian.env` を使います（[`.env.server.example`](../.env.server.example)）。

### ジョブ滞留時の確認順序

1. **サーバー側**: `GET /api/system/status` でキューの件数と Processor の最終確認時刻を見る。
2. **Processor 側**: コンテナの heartbeat（`--healthcheck`）とログ（`audio_job.claim_error` が続いていないか）を確認する。
3. **認証**: Processor トークンがサーバーの `DANTALIAN_PROCESSOR_TOKEN` と一致するか（不一致は claim の `401` として観測されます）。
4. **ストレージ**: Processor の Wasabi キー／権限、プレフィックスの一致（[WASABI_AND_CORS.md](WASABI_AND_CORS.md) §5）。
5. **容量**: 入力が `MAX_INPUT_BYTES` 超過、空き容量不足（`MIN_FREE_BYTES`）で失敗していないか。

### 手動リトライ

`POST /api/audio/jobs/:id/retry`（管理トークン）で失敗ジョブを再投入できます。自動リトライの世代上限（3 世代）は手動リトライには適用されません。

---

## 7. メモリ目標と測定（未検証）

設計目標（**実測値ではありません**）:

| 対象 | 目標 | 条件 |
| --- | --- | --- |
| Dantalian サーバー | RSS 250 MiB 以下 | 通常運用（アイドル〜通常リクエスト） |
| Audio Processor | RSS 384–512 MiB | 1 コアでの同時変換 1 件（`CONCURRENCY=1`） |

根拠となる設計上の配慮:

- 変換処理はファイルストリーミングであり、入力全体や PCM 全体をメモリに保持しません（[`src/audio_codec.rs`](../src/audio_codec.rs) の `stream_audio_file_with_rate`、`ByteStream::from_path` によるストリーミング送受信）。
- ローカルアプリ内ワーカーも同じストリーミング経路に切り替わっています。

**現状: RSS は未測定です。** 以下の方法で実測し、本節に追記してください（数値を「実測」と書く場合は測定条件（バイナリのバージョン、入力形式・長さ、同時実行数、測定ツール）を必ず添付してください）。

```sh
# コンテナの RSS（ピーク）を cgroup から確認する例（Podman / Docker 共通の考え方）
podman stats --no-stream dantalian-audio-processor
podman exec dantalian-audio-processor cat /sys/fs/cgroup/memory.peak 2>/dev/null || true

# ホスト上のプロセスで直接見る例
ps -o pid,rss,vsz,comm -p "$(pgrep -f audio_processor | head -1)"

# ローカル変換の所要時間・結果確認用ユーティリティ（アプリ内ワーカーと同じ経路）
cargo run --release --features native --bin memory_check -- <audio-dir> <file-hash> [ext]
```

負荷条件の目安: 数分の FLAC を 1 件変換中のピークと、アイドル時を分けて記録してください。長時間入力ではストリーミングによりピークが入力サイズに比例しないことを確認するのが目的です。

---

## 8. 実装状態（執筆時点の照合結果）

| 項目 | 状態 | 根拠 |
| --- | --- | --- |
| ジョブ状態機械（claim／lease／冪等キー／アクティブ出力競合／失効回復／試行上限） | 実装済み | [`src/db/audio_jobs.rs`](../src/db/audio_jobs.rs)、[`src/ports/audio_jobs.rs`](../src/ports/audio_jobs.rs) |
| Processor バイナリ（ルート選択、heartbeat、`--healthcheck`、sd_notify、シグナル処理、起動時掃除、ストリーミング入出力） | 実装済み | [`src/bin/audio_processor.rs`](../src/bin/audio_processor.rs)、[`container/Dockerfile`](../container/Dockerfile) |
| 管理／内部ジョブ API のハンドラ（submit / get / retry、claim / renew / complete / fail のプール・ジョブ単位・旧互換別名） | 実装済み | [`src/api/audio_jobs.rs`](../src/api/audio_jobs.rs) と [`src/api/mod.rs`](../src/api/mod.rs) でルート登録済み。認証境界は [`src/auth.rs`](../src/auth.rs)。SQLite＋fake S3 の HTTP 統合テスト（[`tests/server_profile.rs`](../tests/server_profile.rs)）でライフサイクル・失効リース・再試行を検証済み |
| Processor とサーバーの同一キー運用（E2E） | 未検証（実機確認が必要） | 本物の Wasabi と内部 API を使った変換完了確認は未実施。手順は §6 |
| RSS 目標（§7） | 未検証（未実測） | 測定手順のみ記載 |

---

## 関連ドキュメント

- [NATIVE_SERVER.md](NATIVE_SERVER.md) §2.6 — エンドポイント対応表
- [WASABI_AND_CORS.md](WASABI_AND_CORS.md) — Wasabi 設定
- [OCI_CONTAINERS.md](OCI_CONTAINERS.md) — コンテナ定義と更新順序
- [TECHNICAL_REFERENCE.md](TECHNICAL_REFERENCE.md) §4 — 既存（Local / Worker）の省データ変換仕様
