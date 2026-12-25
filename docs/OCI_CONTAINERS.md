# OCI コンテナ（GHCR イメージ）と Quadlet 運用

Server プロファイル向けの 2 つの OCI イメージ（サーバー本体と Audio Processor）のビルド、配布、デプロイ、更新、切り戻しをまとめます。Cloudflare Worker のデプロイは従来どおり [DEPLOYMENT_CHECKLIST.md](DEPLOYMENT_CHECKLIST.md) の手順です（本書は置き換えません）。

> イメージ名・タグ・ビルド定義はリポジトリ内の実ファイル（[`Dockerfile`](../Dockerfile)、[`container/Dockerfile`](../container/Dockerfile)、[`.github/workflows/oci.yml`](../.github/workflows/oci.yml)）と照合済みです。GitHub Actions（run `51751195434`、`f78d1e5`）でビルド・スモーク・両イメージの amd64/arm64 マニフェストの GHCR push 成功を確認済みです。一方、利用者環境での pull と実機起動（rootless Podman／Quadlet デプロイ）は **未検証** です（§8）。

---

## 1. イメージ

| イメージ | ビルド定義 | 実行バイナリ | ポート |
| --- | --- | --- | --- |
| `ghcr.io/rumia-channel/dantalian` | [`Dockerfile`](../Dockerfile)（マルチステージ。builder `rust:1.96-bookworm` → runtime `debian:bookworm-slim`） | `/usr/local/bin/dantalian` | 3000（コンテナ内。汎用サンプルではループバックのみ公開。§4） |
| `ghcr.io/rumia-channel/dantalian-audio-processor` | [`container/Dockerfile`](../container/Dockerfile)（マルチステージ。`PROCESSOR_SOURCE=builder` が OCI 用） | `/usr/local/bin/audio_processor` | なし（ポーリング型） |

共通事項:

- **マルチアーキテクチャ**: `linux/amd64` + `linux/arm64`。CI は各アーキテクチャをネイティブ runner で個別ビルドし、digest をまとめてマルチアーキ index を作ります。
- **非 root**: uid/gid `10001`（`dantalian` ユーザー）。Processor イメージは `--healthcheck` 対応、サーバーイメージは `/readyz` への HTTP ヘルスチェックを持ちます。いずれも `STOPSIGNAL SIGTERM` です。イメージ側で所有権を用意するディレクトリ（サーバーの `/data`・`/cache`・`/config`、Processor の `/work`）は named volume マウント時にその所有権で初期化されるため、ホスト側での `chmod 777` や既存データへの一括再帰 `chown` は不要です（`/config` はイメージ所有の `0700` ディレクトリで、任意のカスタム設定ファイル置き場として残ります。SELinux 環境向けにボリュームには `:Z` を付けます）。
- **最小ランタイム**: CA 証明書（`ca-certificates`）、サーバー側は `libssl3` とヘルスチェック用の `curl` のみ。ソースやツールチェーンは含みません。
- **マウントポイント**: サーバーは `/data`（DB。`DATA_DIR=/data`）、`/cache`（キャッシュ。`DANTALIAN_CACHE_DIR=/cache`）、`/config`（任意のカスタム設定。イメージ所有 `0700`）です。`/data` は永続、`/cache` は正本ではないためディスクベースの使い捨てです。Processor の一時ワークスペースは **ディスク上の named volume `/work`**（`DANTALIAN_PROCESSOR_TMP_DIR=/work`。既定容量でも数 GiB を扱うため、メモリ上の tmpfs には置きません）です。heartbeat ファイルだけはコンテナ階層の一時領域 `/tmp`（`DANTALIAN_PROCESSOR_HEALTH_FILE=/tmp/dantalian-audio-processor.health`）に置き、永続ボリュームとはライフサイクルを分離します（[AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) §5）。
- サーバーイメージの既定環境は fail-closed です: `DANTALIAN_PROFILE=server`、`DANTALIAN_STORAGE_BACKEND=s3`、`BIND_ADDR=0.0.0.0`（コンテナ内での待受。ホストへの公開範囲は Podman の公開設定で決まります）。トークン等が無い場合は起動しません。ローカルで一体型に使う場合は少なくとも `DANTALIAN_PROFILE=local`、`DANTALIAN_STORAGE_BACKEND=local`、`BIND_ADDR=127.0.0.1`（またはポートをループバックに限定＋トークン設定）へ上書きしてください。

### タグ

| タグ | 条件 |
| --- | --- |
| `develop` | `develop` ブランチへの push |
| `stable` | `master` ブランチへの push |
| `vX.Y.Z`（および `X.Y`） | `v*` タグ（セマンティックバージョン） |
| `sha-<8hex>` | すべてのビルド（コミット SHA の短縮形） |

本番では可変タグ（`stable` 等）ではなく、**digest（`@sha256:...`）または `sha-` タグへの固定**を推奨します。再現性のあるデプロイと切り戻しが可能になります。

---

## 2. GHCR ワークフロー

[`.github/workflows/oci.yml`](../.github/workflows/oci.yml) は独立したワークフローで、`build.yml`（Worker デプロイの正規パイプライン）は置き換えません。本番シークレットは使いません（GHCR へのプッシュは自動発行の `GITHUB_TOKEN` を使用します）。

構成:

| ジョブ | 内容 |
| --- | --- |
| `bibi` | 固定ピン（[`bibi.lock.json`](../bibi.lock.json)）で Bibi をビルド・検証し、成果物を各ジョブへ渡します（サーバーイメージが `static/` を同梱するため）。検証済み `static/vendor/bibi` は lock・インポートスクリプトのハッシュで `actions/cache` に保存し、次回はビルドを省略します |
| `verify` | 汎用 Quadlet サンプルの静的検証、フォーマットチェック、clippy（警告で落とさない）、Native テスト、フロントエンドテスト、Worker 単体回帰。`Swatinem/rust-cache` で Cargo のビルド成果物を再利用します |
| `smoke` | amd64 イメージをローカルビルドし、[`scripts/smoke_oci.sh`](../scripts/smoke_oci.sh) でイメージの非 root 所有権（uid/gid 10001）、`/work` の新規 named volume 書き込み、起動・プローブ・Processor `--healthcheck` を確認します（throwaway な Local プロファイル＋一時トークン。Wasabi・本番秘密情報には触れません） |
| `publish-build` | `needs: [bibi, verify, smoke]`。両イメージを **ネイティブ runner でアーキテクチャ別に** ビルドし（amd64: `ubuntu-24.04`、arm64: `ubuntu-24.04-arm`。QEMU によるクロスビルドはしません）、単一アーキのイメージを digest で GHCR へ push します。pull request では実行しません |
| `publish-manifest` | `publish-build` の両アーキ digest を集め、`docker buildx imagetools create` でマルチアーキ index を作成してタグを付けます（タグ: `sha-<8hex>`、`develop`／`stable`、リリースタグ）。pull request では実行しません |

トリガー: `develop` / `master` への push、`v*` タグ、pull request（ビルド・検証・スモークまで）、手動実行（workflow_dispatch）。

### ビルドキャッシュと高速化

- **クリティカルパスの並列化**: `verify` は Bibi 成果物を必要としないため `bibi` と並列に実行し、`smoke` も `bibi` だけに依存して `verify` と並行します。`publish-build` は全検証完了後に 2 アーキをネイティブ並列ビルドします。
- **QEMU を廃止し、アーキテクチャ別ネイティブビルド**: 以前は 1 ジョブで `linux/amd64,linux/arm64` を QEMU エミュレーションでビルドしていたため arm64 の Rust コンパイルが極端に遅くなりました。現在は `publish-build` が 4 つのネイティブジョブ（2 イメージ × 2 アーキ）に分かれ、`publish-manifest` が digest を束ねます。
- **Dockerfile の依存クレートキャッシュ層**: builder は先に `Cargo.toml` / `Cargo.lock` とプレースホルダのソースだけをコピーして外部クレートを release ビルドし、その後に実ソースをコピーしてローカルクレートだけを再ビルドします。ソース変更時に全依存を再コンパイルしません。
- **BuildKit GHA レイヤーキャッシュ**: `smoke` は amd64 ビルドを scope `dantalian-amd64` / `dantalian-audio-processor-amd64` に保存し、`publish-build` の amd64 はそれを復元します。arm64 は `-arm64` scope に保存し、次回以降のビルドで再利用します。
- **Bibi / Rust キャッシュ**: 上表のとおり `bibi` の検証済み成果物と `verify` の Cargo 成果物をキャッシュします。`build.yml` では固定バージョンの `cargo-about` / `worker-build` / `wasm-bindgen-cli` バイナリもキャッシュします。
- **実測（2026-12-25、GitHub Actions のジョブ時刻から算出）**: 以前は arm64 を QEMU でクロスビルドしていたため、`publish` が 80 分超進行中でも完了しませんでした。ネイティブ化後の run `51749678987`（`f281bf0`）では、キャッシュが無い状態の Bibi ビルドが 6 分 04 秒、Rust の `verify` が 5 分 56 秒で並列に完了しました（この run の smoke はプレースホルダ修正前の失敗）。修正後の run `51751195434`（`f78d1e5`）は全体 **20 分 39 秒**で成功: Bibi はキャッシュヒットで 17 秒、`verify` はキャッシュヒットで 1 分 59 秒、`smoke` は 2 イメージの初回 Docker ビルドを含む 13 分 33 秒、`publish-build` は amd64 が smoke の GHA キャッシュを復元して約 1 分 13 秒／1 分 30 秒、ネイティブ arm64 が初回約 5 分 48 秒／6 分 10 秒、マニフェスト作成が 15〜21 秒でした。
- **キャッシュヒット時**: 続くドキュメントのみの push（run `51754133076`、`5da09d7`）では全体 **6 分 19 秒**で成功し、Bibi 13 秒、`verify` 2 分 14 秒、`smoke` 3 分 10 秒、ネイティブ arm64 約 1 分 50 秒〜2 分 01 秒、amd64 約 1 分 28 秒〜1 分 37 秒、マニフェスト約 15〜22 秒でした。ソース変更時の短縮幅は変更内容・キャッシュ容量・初回ビルドかどうかで変わります（この数値は将来の実行時間を保証するものではありません）。
- **注意**: 現行の `publish-build` は provenance / SBOM 添付を行いません（両アーキの index を別ジョブで作る構成のため。必要なら別途 attestation 手順を追加してください）。

### ローカルビルド

```sh
# サーバーイメージ（要: static/ を含むビルドコンテキスト）
docker build -t dantalian:local .

# Audio Processor イメージ（OCI 用は PROCESSOR_SOURCE=builder、コンテキストはリポジトリルート）
docker build -t dantalian-audio-processor:local --build-arg PROCESSOR_SOURCE=builder .

# 検証済み Bibi が無い場合、リーダー機能だけが使えません（COPY 自体は失敗しません）
# スモークテスト（Docker / Podman のいずれかと curl が必要）
DANTALIAN_IMAGE=dantalian:local PROCESSOR_IMAGE=dantalian-audio-processor:local bash scripts/smoke_oci.sh
```

スモークテスト（[`scripts/smoke_oci.sh`](../scripts/smoke_oci.sh)）の確認項目: Processor の `--healthcheck` 終了コード、`GET /healthz` / `/readyz` / `/version` の応答、未認証・認証済みの `/api/system/status`。Processor の実ジョブ変換（ONCE モードのモック API 連携）は範囲外であり、任意のモック URL に対しては「きれいに失敗すること」だけを確認する設計です（実際の変換 E2E は未検証。§8）。

---

## 3. サーバーへの pull（GHCR）

パッケージの可視性設定に応じてログインが必要です。

```sh
# プライベートパッケージの場合（読み取り権限のトークンでログイン）
podman login ghcr.io
# または docker login ghcr.io

# イメージ取得（digest 固定の例。値はプレースホルダに置き換えてください）
podman pull ghcr.io/rumia-channel/dantalian:stable
podman pull ghcr.io/rumia-channel/dantalian-audio-processor:stable
```

- 可変タグ（`stable`）は常に最新マスターを指します。汎用サンプルでは自動更新は**有効化されていません**（`AutoUpdate=` はコメントアウト）。任意で有効にする場合の考え方は §6 を参照してください。意図せぬ即時反映を避けるため、原則として digest 固定を推奨します。
- digest を確認するには `podman inspect` の `Digest`、またはレジストリ側のパッケージ詳細で確認できます。

---

## 4. Quadlet（rootless Podman）によるデプロイ

汎用サンプルは [`deploy/examples/quadlet/`](../deploy/examples/quadlet) にあります（手順書は同ディレクトリの [`README.md`](../deploy/examples/quadlet/README.md)）。ファイル構成:

| ファイル | 内容 |
| --- | --- |
| `dantalian.container` | サーバー本体（ループバック公開のみ。§4.2） |
| `dantalian-audio-processor.container` | 外部 Audio Processor（ポート公開なし。ディスク上の `/work` ボリューム使用） |
| `dantalian.network` | 両コンテナ共通ネットワーク（コンテナ名で相互到達） |
| `dantalian-data.volume` / `dantalian-cache.volume` / `dantalian-audio-tmp.volume` | `/data`（永続）／`/cache`（使い捨て可）／`/work`（使い捨て可）の named volume |
| `dantalian.env.example` / `audio-processor.env.example` | サーバー専用／Processor 専用の環境変数例（分離。§4.3） |
| `README.md` | サンプルの導入手順・秘密情報の作成・確認コマンド |

> **リポジトリの責任範囲**: 本リポジトリが所有するのはアプリ・Processor・OCI/GHCR イメージ・CI・内部 API 契約・環境変数仕様・汎用サンプル・自己ホスト手順です。本番 VPS のインフラ（本番用 Quadlet、ネットワーク／ボリューム／制限、Cloudflare Tunnel、OS、自動更新ポリシー、バックアップ、監視、narou.rs 連携）は別途非公開のインフラリポジトリの担当です。汎用サンプルは特定の VPS・CPU・メモリ・ドメイン・narou.rs 依存を前提としません。前段プロキシや公開方法は運用者側の選択です。

```sh
mkdir -p ~/.config/containers/systemd ~/.config/dantalian
cp deploy/examples/quadlet/dantalian.* ~/.config/containers/systemd/
cp deploy/examples/quadlet/dantalian.env.example ~/.config/dantalian/dantalian.env
cp deploy/examples/quadlet/audio-processor.env.example ~/.config/dantalian/audio-processor.env
chmod 600 ~/.config/dantalian/dantalian.env ~/.config/dantalian/audio-processor.env   # 実値を設定（コミットしないこと）
# Podman secrets の作成は §4.3（printf '%s' ... | podman secret create ... -）
systemctl --user daemon-reload
systemctl --user enable --now dantalian.service dantalian-audio-processor.service
journalctl --user -u dantalian -f
```

前提:

- **linger**: `sudo loginctl enable-linger "$USER"` で、ブート時にもユーザーサービスが起動するようにします。
- **自動更新**: サンプルでは無効（コメントアウト）。有効化の手順と注意は §6。
- **ネットワーク**: 両コンテナは `dantalian.network` を共有し、コンテナ名 `dantalian` / `dantalian-audio-processor` で相互到達します。Processor はサーバーを `http://dantalian:3000` で名指しします（`DANTALIAN_INTERNAL_API_URL`）。Processor 側はポートを公開しません。
- **systemd**: 両ユニットとも `[Service]` に `Restart=on-failure`、`RestartSec=5`、`TimeoutStopSec=60` を置きます（Processor のシャットダウン猶予は既定 3 秒＋後片付け。60 秒は十分な余裕で、リース／heartbeat の安全性はサーバー側のリース失効回復が担保します）。Processor ユニットは `Wants=dantalian.service` + `After=dantalian.service` であり（`Requires` ではありません）、サーバー側の再起動・更新で Processor が停止し続けることはありません。Processor は自身の障害でのみ終了し、サーバー停止中は claim エラーを指数バックオフ（5 秒→最大 60 秒）で再試行し、復旧時に自動で再接続します。
- **ログ**: `journald` ドライバ。`journalctl --user -u <unit>` で確認します。

### 4.2 公開範囲（汎用サンプルはループバックのみ）

汎用サンプルの Dantalian コンテナは `PublishPort=127.0.0.1:3000:3000` で、ホストのループバックからだけ到達できます（コンテナ内は `BIND_ADDR=0.0.0.0` / `PORT=3000`）。インターネット公開や前段プロキシ（リバースプロキシ、Tunnel、Access 等）は汎用サンプルに含めず、運用者側のインフラ構成として任意に組み合わせます。前段が元の `Host` を保持しない場合は `DANTALIAN_PUBLIC_ORIGIN` を設定してください（[NATIVE_SERVER.md](NATIVE_SERVER.md) §3）。

なお、入口の認証機構（例: Cloudflare Access）はアプリ入口の保護であり、Wasabi への presigned 直接アクセスは保護しません（[WASABI_AND_CORS.md](WASABI_AND_CORS.md) §4）。

### 4.3 環境変数の分離と Podman secrets

環境ファイルはサーバーと Processor で**分離**されています（共有しません）。

| コンテナ | `EnvironmentFile=` | 中身（例ファイル） |
| --- | --- | --- |
| Dantalian（サーバー） | `%h/.config/dantalian/dantalian.env` | プロファイル／ストレージ、トークン（原則 `*_FILE`）、Wasabi 接続、公開 Origin、presigned TTL、multipart／保守、バックアップ・外部 API。Processor 実行時キーは含めません（[`dantalian.env.example`](../deploy/examples/quadlet/dantalian.env.example)、[`.env.server.example`](../.env.server.example)） |
| Audio Processor | `%h/.config/dantalian/audio-processor.env` | 内部 API URL、Processor トークン、Processor 専用 Wasabi 資格情報、同時実行数、一時領域、容量・リース・ポーリング。管理 API トークン（`DANTALIAN_API_TOKEN` 系）は含めません（[`audio-processor.env.example`](../deploy/examples/quadlet/audio-processor.env.example)） |

秘密情報はホスト設定ディレクトリをコンテナへマウントするのではなく、Podman secrets としてマウントします（`Secret=name,type=mount,target=name,uid=10001,gid=10001,mode=0400`）。`rootless` 環境での UID の取り違えを避け、各コンテナに必要な秘密だけを届けられます。secret 名は次のとおりです。

| 対象 | secret 名 | コンテナ内パス（`*_FILE` の指す先） |
| --- | --- | --- |
| サーバー | `dantalian-api-token` | `/run/secrets/dantalian-api-token` |
| サーバー（内部 API 検証用） | `dantalian-processor-token` | `/run/secrets/dantalian-processor-token` |
| サーバー | `dantalian-wasabi-access-key-id` / `dantalian-wasabi-secret-access-key` | `/run/secrets/<name>` |
| Processor | `dantalian-processor-token` | `/run/secrets/dantalian-processor-token` |
| Processor | `dantalian-processor-wasabi-access-key-id` / `dantalian-processor-wasabi-secret-access-key` | `/run/secrets/<name>` |

一意な secret 名は 6 個です（`dantalian-processor-token` は両コンテナが参照しますが、同じトークン値を共有するためのもので、管理トークンとは別値です）。

作成例（末尾の `-` は標準入力から読み込む指定。値はシェル履歴やイメージに残りません）:

```sh
printf '%s' '<api-token>' | podman secret create dantalian-api-token -
printf '%s' '<processor-token>' | podman secret create dantalian-processor-token -
printf '%s' '<server-access-key>' | podman secret create dantalian-wasabi-access-key-id -
printf '%s' '<server-secret-key>' | podman secret create dantalian-wasabi-secret-access-key -
printf '%s' '<processor-access-key>' | podman secret create dantalian-processor-wasabi-access-key-id -
printf '%s' '<processor-secret-key>' | podman secret create dantalian-processor-wasabi-secret-access-key -
```

- Wasabi 資格情報はサーバー用と Processor 用に**別キー（最小権限）**を用意することを推奨します（[WASABI_AND_CORS.md](WASABI_AND_CORS.md) §4）。
- `*_FILE` の直接指定（平文の環境変数）は非コンテナ運用向けの代替手段です。コンテナ運用では secret マウント＋`*_FILE` を主とし、平文は静的検証用のフォールバックとして扱ってください（[`.env.server.example`](../.env.server.example)）。
- Processor 側の旧 Cloudflare Containers 向け認証フォールバック（`DANTALIAN_API_TOKEN` への互換）は、汎用サンプルでは使いません。`audio-processor.env.example` に管理トークン系キーは含まれません。

---

## 5. リソース制限（汎用サンプルでは無制限＝任意設定）

汎用 Quadlet サンプルには固定の `PodmanArgs=--memory/--cpus` は**入っていません**。制限は運用環境ごとに、実測（ピーク RSS。[AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) §7）に基づいて決めてください。任意で制限を付ける場合は、`[Service]` セクションのコメントアウトされた systemd ディレクティブを有効化します。

| ディレクティブ | 意味 | 性格 |
| --- | --- | --- |
| `MemoryMin=` / `MemoryLow=` | 予約（確保保証）。メモリ不足時に優先的に保護 | 制限ではなく予約。メモリを「取らない」ことは保証しません |
| `MemoryHigh=` | 超過時にスロットル（`/swap` 等）して実行速度を落とす上限目安 | 硬い上限ではありません |
| `MemoryMax=` | 硬い上限。超過分は OOM Kill の対象になり得ます | プロセスが落ちます。ジョブはサーバー側でリース失効により再投入されますが、繰り返す場合は緩和してください |
| `CPUWeight=` | 競合時の相対的な優先度（予約に近い性質） | CPU 時間の保証ではありません |
| `CPUQuota=` | CPU 使用率の硬い上限（例: `100%` = 1 コア） | 変換速度に直接効きます |

アプリ側の同時実行数（既定 `DANTALIAN_PROCESSOR_CONCURRENCY=1`）は制限とは独立したアプリケーションレベルの上限です。メモリ目標（Processor 384–512 MiB 目安、[AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) §7）は**設計目標であり実測保証ではありません**。制限を付ける場合は、まず観測してから決めてください。

Processor の一時領域は、ディスク上の named volume `/work` です（tmpfs ではありません。メモリを消費しないことが目的です）。容量は同時実行数と上限設定から決まります: ジョブ開始前の事前チェックで `有効同時実行数 × MAX_TEMP（既定 4 GiB）+ MIN_FREE（既定 512 MiB）` の空きが `/work` に必要です（既定 concurrency=1 で **4.5 GiB = 4608 MiB**。推奨は余裕を見て **5 GiB 以上**。詳細は [AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) §4.1）。

---

## 6. 更新と切り戻し

### 更新順序と互換性

| 対象 | 互換性 | 手順 |
| --- | --- | --- |
| DB スキーマ | **v19 → v20 は additive（追加のみ）**。`audio_jobs` / `multipart_uploads` / `processor_heartbeats` テーブルとインデックスの追加で、既存行への破壊的変更はありません（[`src/db/schema.rs`](../src/db/schema.rs) の `MIGRATE_V19_TO_V20_SQL`）。より新しいスキーマの DB は起動を拒否します | イメージ更新だけで移行されます。ただし、旧イメージへ戻す場合は v20 DB を旧バイナリが開けません。切り戻し前に DB バックアップを取り、本節の切り戻し手順に従ってください |
| Processor ↔ サーバー | 内部 API は後方互換です（プール形態の追加、ジョブ単位形態の維持。旧プール互換経路も存在します）。**Processor とサーバーの更新順序はどちらが先でも構いません** | 先行更新した側が未対応のルートを叩くことはありません。ただし claim の失敗が続く場合は両者のバージョンと設定（ルート選択）を確認してください（[AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) §3） |

### 更新手順の例（digest 固定）

```sh
# 1) 新しい digest を取得・確認する
podman pull ghcr.io/rumia-channel/dantalian@sha256:<digest>
podman pull ghcr.io/rumia-channel/dantalian-audio-processor@sha256:<digest>

# 2) Quadlet の Image= を新しい digest に書き換える（cp してから編集）
systemctl --user daemon-reload

# 3) サーバーと Processor を再起動（順序は §6.1 のとおり入れ替え可能）
systemctl --user restart dantalian.service dantalian-audio-processor.service

# 4) 確認: プローブ、ステータス、短い音声での変換完了
curl -fsS http://127.0.0.1:3000/readyz   # ポートを公開していない場合はコンテナ内/ネットワーク内から確認
curl -fsS -H "Authorization: Bearer <token>" https://<app-host>/api/system/status
```

### 自動更新（任意・サンプルでは無効）

汎用サンプルの `AutoUpdate=` はコメントアウトされています。有効にする場合は、運用側のポリシーとして次を判断してください。

| 対象タグ | 意味 | 向き不向き |
| --- | --- | --- |
| `stable` | `master` 追随（常に最新） | 本番では意図せぬ更新が入り得るため非推奨 |
| `vX.Y.Z` などのバージョンタグ | リリース単位で明示更新 | 検証した版に固定する運用向き |
| digest 固定（`@sha256:...`） | イメージ内容まで固定 | 最も再現性が高い。有効化時は digest の更新手順が必要 |

```sh
# 実際に更新せず、対象と差分だけを確認する（推奨の事前確認）
podman auto-update --dry-run dantalian dantalian-audio-processor
# 有効化する場合（運用側の判断）: Quadlet の AutoUpdate=registry を有効化し、
#   systemctl --user enable --now podman-auto-update.timer
```

- サーバーと Processor のバージョンは一時的にずれても動作します（内部 API は後方互換。§6 の表）。ただし、片方の更新で失敗し続ける場合は両方の版とルート設定を確認してください。
- DB スキーマ移行を伴う更新は、自動更新に任せず事前バックアップ（[OPERATIONS_BACKUP_RESTORE.md](OPERATIONS_BACKUP_RESTORE.md)）＋手動更新を推奨します。切り戻しは下記手順（旧 digest＋旧 DB 復元）です。

### 切り戻し（ロールバック）

1. サーバーおよび Processor の書き込みを止めます（`systemctl --user stop ...`）。
2. イメージを旧 digest に戻して再起動します。**DB のスキーマバージョンに注意**: v20 でマイグレーションされた DB は v19 以前のバイナリでは開けません。旧イメージへ戻す場合は、更新前バックアップ（[OPERATIONS_BACKUP_RESTORE.md](OPERATIONS_BACKUP_RESTORE.md)）から DB を復元してください。
3. Wasabi オブジェクトは共有されるため、切り戻しで削除しないでください（[OPERATIONS_BACKUP_RESTORE.md](OPERATIONS_BACKUP_RESTORE.md) §5）。

---

## 7. トラブルシューティング

| 症状 | 確認項目 |
| --- | --- |
| コンテナが起動直後に終了する | 設定の必須項目（トークン、S3 設定）が揃っているか（fail-closed）。`journalctl --user -u dantalian` のエラーメッセージ（秘密情報そのものは出力されません） |
| Processor の `--healthcheck` が非 0 | heartbeat ファイルの陳腐化。Processor のログで claim エラーが続いていないか（[AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) §6） |
| イメージが pull できない | GHCR へのログイン要否、digest／タグの綴り。可変タグは思わぬ更新を招くため本番では digest 固定を推奨（§3） |
| 頻繁に再起動する／OOM で落ちる | cgroup 制限と §5 の整合。実測（ピーク RSS）を行ってから制限を定めること |

---

## 8. 実装状態（執筆時点の照合結果）

| 項目 | 状態 | 根拠 |
| --- | --- | --- |
| 両イメージの Dockerfile（マルチステージ・非 root・ヘルスチェック・`linux/amd64`+`arm64` 対応） | 実在 | [`Dockerfile`](../Dockerfile)、[`container/Dockerfile`](../container/Dockerfile) |
| GHCR ワークフロー（verify→smoke→publish-build→publish-manifest、ネイティブ amd64/arm64、GHA キャッシュ、タグ規則） | 実在 | [`.github/workflows/oci.yml`](../.github/workflows/oci.yml) |
| Quadlet 汎用サンプル（両ユニット、network、3つの volume、サーバー／Processor 分離 env 例、README） | 実在・静的検証済み | [`deploy/examples/quadlet/`](../deploy/examples/quadlet)。`scripts/check_quadlet_examples.py` が構造・秘密分離・固定制限なし・所有権を検証します。実機起動は §8 の未検証扱いです |
| スモークスクリプトの存在と確認項目 | 実在・CI 成功（run `51751195434`） | [`scripts/smoke_oci.sh`](../scripts/smoke_oci.sh)。Docker 上でイメージ内 uid/gid 10001 のディレクトリ所有権、`/work` 新規 named volume の所有権・書き込み、起動・プローブ・`--healthcheck` を確認済み。rootless Podman 実機での同じ確認は未実施です |
| GHCR への実際の push（CI） | CI 成功（run `51751195434`） | `publish-build`（ネイティブ amd64/arm64）と `publish-manifest` が成功し、両イメージのマルチアーキ index を GHCR へ push しました |
| GHCR からの pull・digest 固定での起動・Quadlet での実機デプロイ | 未検証（実機確認が必要） | この開発環境（Windows）では rootless Podman／Quadlet／systemd の実行時テストは実行できないため、静的検証（`scripts/test_quadlet_examples.sh`、Windows では `python scripts/check_quadlet_examples.py`）と実機確認に分離しています。利用者環境（Linux＋rootless Podman）での pull／起動／復旧確認が必要です |
| Processor のディスク上の `/work` ワークスペースと容量事前チェック | 実装済み・単体テスト済み（実機の大容量ジョブは未検証） | [AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) §4.1・§5。`src/bin/audio_processor.rs` の単体テストで容量式・ディスク圧迫バックオフ・ロック保護・`*_FILE` 解決を確認。実機の大容量入力・実ディスク満杯・Podman 上での掃除は未検証 |
| Processor の実変換 E2E（ONCE モード含む） | 未検証（実機確認が必要） | スモークは `--healthcheck` とクリーン失敗まで。[AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) §8 |

---

## 関連ドキュメント

- [NATIVE_SERVER.md](NATIVE_SERVER.md) — プロファイルとエンドポイント
- [AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) — Processor の設定と監視
- [OPERATIONS_BACKUP_RESTORE.md](OPERATIONS_BACKUP_RESTORE.md) — 更新前後のバックアップ
- [DEPLOYMENT_CHECKLIST.md](DEPLOYMENT_CHECKLIST.md) — Worker 側の本番チェックリスト（併用する場合）
