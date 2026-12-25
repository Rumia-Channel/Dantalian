# OCI コンテナ（GHCR イメージ）と Quadlet 運用

Server プロファイル向けの 2 つの OCI イメージ（サーバー本体と Audio Processor）のビルド、配布、デプロイ、更新、切り戻しをまとめます。Cloudflare Worker のデプロイは従来どおり [DEPLOYMENT_CHECKLIST.md](DEPLOYMENT_CHECKLIST.md) の手順です（本書は置き換えません）。

> イメージ名・タグ・ビルド定義はリポジトリ内の実ファイル（[`Dockerfile`](../Dockerfile)、[`container/Dockerfile`](../container/Dockerfile)、[`.github/workflows/oci.yml`](../.github/workflows/oci.yml)）と照合済みです。公開レジストリへの実際のプッシュ・pull・実機起動は **未検証** です（§8）。

---

## 1. イメージ

| イメージ | ビルド定義 | 実行バイナリ | ポート |
| --- | --- | --- | --- |
| `ghcr.io/rumia-channel/dantalian` | [`Dockerfile`](../Dockerfile)（マルチステージ。builder `rust:1.96-bookworm` → runtime `debian:bookworm-slim`） | `/usr/local/bin/dantalian` | 3000（`EXPOSE`。公開はしない想定） |
| `ghcr.io/rumia-channel/dantalian-audio-processor` | [`container/Dockerfile`](../container/Dockerfile)（マルチステージ。`PROCESSOR_SOURCE=builder` が OCI 用） | `/usr/local/bin/audio_processor` | なし（ポーリング型） |

共通事項:

- **マルチアーキテクチャ**: `linux/amd64` + `linux/arm64`。
- **非 root**: uid/gid `10001`（`dantalian` ユーザー）。Processor イメージは `--healthcheck` 対応、サーバーイメージは `/readyz` への HTTP ヘルスチェックを持ちます。いずれも `STOPSIGNAL SIGTERM` です。
- **最小ランタイム**: CA 証明書（`ca-certificates`）、サーバー側は `libssl3` とヘルスチェック用の `curl` のみ。ソースやツールチェーンは含みません。
- **マウントポイント**: サーバーは `/data`（DB・キャッシュ等。`DATA_DIR=/data`）、`/cache`（`DANTALIAN_CACHE_DIR=/cache`）、`/config`（環境ファイル・秘密情報の置き場）です。Processor の作業領域は `/tmp` です。
- サーバーイメージの既定環境は fail-closed です: `DANTALIAN_PROFILE=server`、`DANTALIAN_STORAGE_BACKEND=s3`、`BIND_ADDR=0.0.0.0`。トークン等が無い場合は起動しません。ローカルで一体型に使う場合は少なくとも `DANTALIAN_PROFILE=local`、`DANTALIAN_STORAGE_BACKEND=local`、`BIND_ADDR=127.0.0.1`（またはポートをループバックに限定＋トークン設定）へ上書きしてください。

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
| `bibi` | 固定ピン（[`bibi.lock.json`](../bibi.lock.json)）で Bibi をビルド・検証し、成果物を各ジョブへ渡します（サーバーイメージが `static/` を同梱するため） |
| `verify` | フォーマットチェック、clippy（警告で落とさない）、Native テスト、フロントエンドテスト、Worker 単体回帰 |
| `smoke` | amd64 イメージをローカルビルドし、[`scripts/smoke_oci.sh`](../scripts/smoke_oci.sh) で起動・プローブ・Processor `--healthcheck` を確認します（throwaway な Local プロファイル＋一時トークン。Wasabi・本番秘密情報には触れません） |
| `publish` | `needs: [bibi, verify, smoke]`。マルチアーキテクチャで両イメージを GHCR へ push し、provenance と SBOM を付与します。pull request では push しません |

トリガー: `develop` / `master` への push、`v*` タグ、pull request（ビルド・検証・スモークまで）、手動実行（workflow_dispatch）。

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

- 可変タグ（`stable`）は常に最新マスターを指します。自動更新（Quadlet の `AutoUpdate=registry` + `podman-auto-update.timer`）を使う場合も、意図せぬ即時反映を避けるため原則として digest 固定を推奨します。
- digest を確認するには `podman inspect` の `Digest`、またはレジストリ側のパッケージ詳細で確認できます。

---

## 4. Quadlet（rootless Podman）によるデプロイ

サンプルは [`deploy/quadlet/`](../deploy/quadlet) にあります。手順の概要:

```sh
mkdir -p ~/.config/containers/systemd ~/.config/dantalian
cp deploy/quadlet/dantalian.* ~/.config/containers/systemd/
cp deploy/quadlet/dantalian.env.example ~/.config/dantalian/dantalian.env
chmod 600 ~/.config/dantalian/dantalian.env   # 実値を設定（コミットしないこと）
systemctl --user daemon-reload
systemctl --user enable --now dantalian.service dantalian-audio-processor.service
journalctl --user -u dantalian -f
```

前提:

- **linger**: `sudo loginctl enable-linger "$USER"` で、ブート時にもユーザーサービスが起動するようにします。
- **自動更新（任意）**: `systemctl --user enable --now podman-auto-update.timer`。`AutoUpdate=registry` と組み合わせると、レジストリのタグが動いたときに pull＋再起動します。本番では digest 固定（§1）も併用してください。
- **ネットワーク**: 両コンテナは `dantalian.network` を共有します。Processor はサーバーを `http://dantalian:3000` で名指しします（`DANTALIAN_INTERNAL_API_URL`）。ポートは公開しません。
- **ログ**: `journald` ドライバ。`journalctl --user -u <unit>` で確認します。

### 公開経路（Cloudflare Tunnel + Access）

ポートを公開する代わりに、cloudflared（ingress: 公開ホスト名 → `http://dantalian:3000`）を前段に置き、Cloudflare Access アプリケーションでそのホスト名を保護します（Quadlet コメントにも同趣旨の記載があります）。Tunnel が元の `Host` を保持しない場合は `DANTALIAN_PUBLIC_ORIGIN` を設定してください（[NATIVE_SERVER.md](NATIVE_SERVER.md) §3）。

なお、Cloudflare Access はアプリ入口の保護であり、Wasabi への presigned 直接アクセスは保護しません（[WASABI_AND_CORS.md](WASABI_AND_CORS.md) §4）。

### 秘密情報の注入

- コンテナには `EnvironmentFile=` で `~/.config/dantalian/dantalian.env` を注入し、同じファイルを `/config` に読み取り専用マウントします（`DANTALIAN_ENV_FILE=/config/dantalian.env` 既定。SELinux 環境では `:Z` ラベル付きサンプルがあります）。
- 値を直接書く方式に加え、`*_FILE` 変数でファイルから読む方式も使えます（`/config/secrets/...` 等。例は [`deploy/quadlet/dantalian.env.example`](../deploy/quadlet/dantalian.env.example)）。ファイルを読むのはコンテナ内部なので、マウント範囲内に置く必要があります。
- 設定項目の完全な一覧とプレースホルダ例は [`.env.server.example`](../.env.server.example) が正本です。

---

## 5. リソース制限（サンプル値）

Quadlet サンプルは両コンテナとも `--memory=512m --cpus=1` を指定しています。これは [AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) §7 の設計目標（Processor 384–512 MiB、サーバー通常時 250 MiB 以下目安）に合わせた値であり、**実測に基づく保証値ではありません**。実機のピーク RSS を測ってから値を確定してください（OOM で落とすより、マージンを確保して観測する方を優先してください）。

Processor の一時領域はサンプルではサイズ上限付き tmpfs（`/tmp:rw,noexec,nosuid,size=1g`）です。`DANTALIAN_PROCESSOR_MAX_TEMP_BYTES`（既定 4 GiB）や `MIN_FREE_BYTES` との整合を確認してください（tmpfs の上限が変換ワークスペースより小さいと処理が失敗します）。運用ではディスク上に十分な空きのあるボリュームを `/tmp` 相当へマウントする構成も検討してください。

---

## 6. 更新と切り戻し

### 更新順序と互換性

| 対象 | 互換性 | 手順 |
| --- | --- | --- |
| DB スキーマ | **v19 → v20 は additive（追加のみ）**。`audio_jobs` / `multipart_uploads` / `processor_heartbeats` テーブルとインデックスの追加で、既存行への破壊的変更はありません（[`src/db/schema.rs`](../src/db/schema.rs) の `MIGRATE_V19_TO_V20_SQL`）。より新しいスキーマの DB は起動を拒否します | イメージ更新だけで移行されます。ただし、旧イメージへ戻す場合は v20 DB を旧バイナリが開けません。切り戻し前に DB バックアップを取るか、§6.2 の手順に従ってください |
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
| GHCR ワークフロー（verify→smoke→publish、provenance / SBOM、タグ規則） | 実在 | [`.github/workflows/oci.yml`](../.github/workflows/oci.yml) |
| Quadlet サンプル（両ユニット、network／volume、env 例） | 実在 | [`deploy/quadlet/`](../deploy/quadlet) |
| スモークスクリプトの存在と確認項目 | 実在 | [`scripts/smoke_oci.sh`](../scripts/smoke_oci.sh) |
| GHCR への実際の push・pull・digest 固定での起動・Quadlet での実機デプロイ | 未検証（実機確認が必要） | CI と実機の結果が揃うまでは「未検証」と明記すること |
| Processor の実変換 E2E（ONCE モード含む） | 未検証（実機確認が必要） | スモークは `--healthcheck` とクリーン失敗まで。[AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) §8 |

---

## 関連ドキュメント

- [NATIVE_SERVER.md](NATIVE_SERVER.md) — プロファイルとエンドポイント
- [AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) — Processor の設定と監視
- [OPERATIONS_BACKUP_RESTORE.md](OPERATIONS_BACKUP_RESTORE.md) — 更新前後のバックアップ
- [DEPLOYMENT_CHECKLIST.md](DEPLOYMENT_CHECKLIST.md) — Worker 側の本番チェックリスト（併用する場合）
