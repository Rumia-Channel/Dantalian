# Dantalian 汎用 Quadlet サンプル（rootless Podman）

Dantalian 本体と Audio Processor を **rootless Podman + systemd Quadlet** で
セルフホストするための汎用的な参考構成です。

- このディレクトリはアプリケーション配布物の一部であり、特定の VPS 事業者、
  CPU／メモリ容量、本番ドメイン、Cloudflare Tunnel、narou.rs 構成には依存しません。
- **本番 VPS 向けの Quadlet、専用ネットワーク／Volume、CPU・メモリ制限、
  Cloudflare Tunnel／Access、OS 設定、自動更新ポリシー、定期バックアップ、
  監視、narou.rs 等との統合構成**は、利用者側（例: 別途運用する Private な
  `Rumia-Channel/infra` リポジトリ）で管理してください。このリポジトリには
  本番固有の設定を置きません。
- ここでは Dantalian 単独（本体 + Audio Processor）で動作する最小構成を示します。
  Cloudflare Workers / D1 / Queues / Containers 構成は従来どおりです。

## ファイル

| ファイル | 役割 |
| --- | --- |
| `dantalian.container` | Dantalian 本体（Server プロファイル、uid/gid 10001、`127.0.0.1:3000` をホスト公開） |
| `dantalian-audio-processor.container` | Audio Processor（ポート公開なし、`dantalian.network` 経由で本体に接続） |
| `dantalian.network` | 両コンテナ用の rootless bridge ネットワーク（S3 外向き通信のため internal ではない） |
| `dantalian-data.volume` | 本体の永続データ用 Volume（`/data`: SQLite DB、一時アップロード、任意のローカルバックアップ） |
| `dantalian-cache.volume` | 本体の破棄可能キャッシュ用 Volume（`/cache`） |
| `dantalian-audio-tmp.volume` | Audio Processor の**ディスクベース**一時作業 Volume（`/work`） |
| `dantalian.env.example` | 本体専用の環境変数例（`*_FILE=/run/secrets/...` で秘密情報を参照） |
| `audio-processor.env.example` | Processor 専用の環境変数例（管理者トークンを含まない） |

## 前提

- rootless Podman（Quadlet の `.container` / `.network` / `.volume` と
  `Secret=` の `uid/gid/mode` 指定に対応する比較的新しい Podman。目安 5.x 以降）
- systemd ユーザーインスタンス（`systemctl --user`）
- 初回のみ `sudo loginctl enable-linger "$USER"` を設定すると、
  ログアウト後・ブート時にもユーザーサービスが起動します。
- イメージは GHCR から取得します（プライベートパッケージなら `podman login ghcr.io`）。
  `docs/OCI_CONTAINERS.md` の GHCR 手順も参照してください。

## セットアップ

```sh
mkdir -p ~/.config/containers/systemd ~/.config/dantalian
cp deploy/examples/quadlet/dantalian.container \
   deploy/examples/quadlet/dantalian-audio-processor.container \
   deploy/examples/quadlet/dantalian.network \
   deploy/examples/quadlet/dantalian-data.volume \
   deploy/examples/quadlet/dantalian-cache.volume \
   deploy/examples/quadlet/dantalian-audio-tmp.volume \
   ~/.config/containers/systemd/
cp deploy/examples/quadlet/dantalian.env.example ~/.config/dantalian/dantalian.env
cp deploy/examples/quadlet/audio-processor.env.example ~/.config/dantalian/audio-processor.env
chmod 600 ~/.config/dantalian/dantalian.env ~/.config/dantalian/audio-processor.env
```

環境ファイルのプレースホルダ（バケット名、エンドポイント、リージョン、プレフィックス等）を
自分の環境に合わせて編集します。実値の入ったファイルはコミットしないでください。

### 秘密情報（Podman secrets）

サンプルは認証情報を環境ファイルへ直書きせず、Podman secrets を
`/run/secrets/<name>` に uid/gid 10001・mode 0400 でマウントし、
既存の `*_FILE` 読み込み機能で参照します。イメージには秘密情報を含めません。

```sh
# サーバー: 管理 API 用トークン（長いランダム値に置き換える）
printf '%s' 'replace-with-a-long-admin-token' | podman secret create dantalian-api-token -
# 両コンテナで同じ値を使う専用 Processor トークン（管理 API では使えない）
printf '%s' 'replace-with-a-different-processor-token' | podman secret create dantalian-processor-token -

# Wasabi 認証情報（サーバー用と Processor 用を分けることを推奨）
printf '%s' 'server-access-key-id'   | podman secret create dantalian-wasabi-access-key-id -
printf '%s' 'server-secret-key'      | podman secret create dantalian-wasabi-secret-access-key -
printf '%s' 'processor-access-key-id' | podman secret create dantalian-processor-wasabi-access-key-id -
printf '%s' 'processor-secret-key'    | podman secret create dantalian-processor-wasabi-secret-access-key -
```

- `dantalian.container` が参照する secret:
  `dantalian-api-token`, `dantalian-processor-token`,
  `dantalian-wasabi-access-key-id`, `dantalian-wasabi-secret-access-key`
- `dantalian-audio-processor.container` が参照する secret:
  `dantalian-processor-token`,
  `dantalian-processor-wasabi-access-key-id`,
  `dantalian-processor-wasabi-secret-access-key`

Wasabi 側では、可能なら **サーバー用と Processor 用で別の認証情報** を発行し、
Processor 側は対象の音声オブジェクトの読み取り・書き込みに必要な最小権限に絞ってください。
1 組の認証情報しか使えない場合は、両方の secret 名に同じ値を登録してください。
secret は作成後に内容を変更できないため、ローテーション時は
`podman secret rm <name>` → 再作成 → コンテナ再作成（`systemctl --user restart ...`）を行います。

`*_FILE` を使わず直接 `DANTALIAN_API_TOKEN` 等を環境ファイルに書くこともできます
（直接値が優先）。その場合も環境ファイルは `chmod 600` とし、イメージには入れないでください。
Docker 等で Podman secrets を使わない場合は、読み取り可能な場所へファイルをマウントするか
直接環境変数で渡します。rootless Podman のバインドマウントはホスト UID の見え方が
コンテナ内と異なるため、Podman secrets の利用を推奨します。

### Cloudflare Access 認証モード（任意・Server 専用）

既定（`DANTALIAN_AUTH_MODE` 未設定または `api-token`）は上記の従来どおり
`DANTALIAN_API_TOKEN` と `DANTALIAN_PROCESSOR_TOKEN` を使います。
`dantalian.env` へ次の 3 つを設定すると、Cloudflare Access の JWT 検証モードへ
切り替えられます（サーバー本体のみの変更で、Worker の再デプロイは不要です）。

```dotenv
DANTALIAN_AUTH_MODE=cloudflare-access
DANTALIAN_CF_ACCESS_TEAM_DOMAIN=<team>.cloudflareaccess.com
DANTALIAN_CF_ACCESS_AUD=<Cloudflare Access Application の AUD>
DANTALIAN_PUBLIC_ORIGIN=https://dantalian.example.com
```

- Access モードは `DANTALIAN_PROCESSOR_TOKEN_FILE` と
  `dantalian-processor-token` secret を引き続き必須とします（Audio Processor 側は変更不要）。
- Access モードでは Dantalian API トークンは不要かつ不受理です。Access 専用運用では
  `dantalian.env` の `DANTALIAN_API_TOKEN_FILE` と `dantalian.container` の
  `Secret=dantalian-api-token,...` 行を削除できます。行を残す場合は
  `dantalian-api-token` secret 自体は存在させてください。
- `DANTALIAN_PUBLIC_ORIGIN` は Access 認証の状態変更リクエストにも CSRF の
  Origin 検査を行うため設定を推奨します。値は公開 URL の scheme と host に一致させてください。
- 既存の `/data`・`/cache` Volume、DB、Wasabi オブジェクト、音声データは変更しません。
  詳細は [`docs/NATIVE_SERVER.md`](../../../docs/NATIVE_SERVER.md) §3.3 を参照してください。

### 起動

```sh
systemctl --user daemon-reload
systemctl --user enable --now dantalian.service dantalian-audio-processor.service
systemctl --user status dantalian.service dantalian-audio-processor.service
journalctl --user -u dantalian -f
journalctl --user -u dantalian-audio-processor -f
```

Dantalian は `http://127.0.0.1:3000` で待ち受けます（コンテナ内は `BIND_ADDR=0.0.0.0`、
ホスト公開は `127.0.0.1:3000:3000` のみ）。既定の `api-token` モードでは、認証が必要な
API／メディア取得に `DANTALIAN_API_TOKEN`（Bearer またはログイン時の Cookie）を使います。
`cloudflare-access` モードでは Cloudflare Access のメール認証を通過したブラウザが
そのまま利用でき、Dantalian API トークンの入力は不要です。
外部公開する場合は、利用者側でリバースプロキシや Cloudflare Tunnel + Access を
前段に置き、`DANTALIAN_PUBLIC_ORIGIN` 等の CSRF 設定を確認してください。

## ネットワークとコンテナ DNS

- 両コンテナは `Network=dantalian.network` で接続します。
- Processor は `DANTALIAN_INTERNAL_API_URL=http://dantalian:3000` で本体へ接続します。
  `ContainerName=dantalian` により、ユーザー定義ネットワークの DNS で
  `dantalian` が解決されます。
- Processor は**ホストへポートを公開しません**。Wasabi/S3 へは外向き通信します。
- 本番共通ネットワークや narou.rs コンテナには依存しません。narou.rs 連携は
  アプリの既存設定（`narou.url` 等）で利用できます。

## Volume・権限・SELinux

- イメージは非 root の **uid/gid 10001（`dantalian`）** で動作します。
- イメージビルド時に以下を作成・所有権設定しています:
  - Dantalian: `/data`, `/cache`, `/config`
  - Audio Processor: `/work`（他に `/tmp`）
- 新しい named volume のマウントポイントは Podman によりイメージ側ディレクトリの
  所有権で初期化されるため、初回起動から uid 10001 が書き込めます。
  `chmod 777` や既存データへの無条件 `chown -R` は不要です（実行しないでください）。
- マウントには `:Z` を付けています。SELinux 有効環境ではラベルが付与され、
  Debian 等の SELinux 無効環境では無視されます。
- Volume は役割ごとに分離しています:
  - `dantalian-data` (`/data`): 永続。SQLite DB（`/data/db/dantalian.db`）・一時アップロード等。バックアップ対象。
  - `dantalian-cache` (`/cache`): 破棄可能。容量上限あり。
  - `dantalian-audio-tmp` (`/work`): Audio Processor の一時ワークスペース専用。破棄可能。**バックアップ対象外**。
- 同じ VPS に既存データがある場合、所有権が従来と異なる可能性があります。
  既存データの所有者を確認し、必要な場合だけバックアップ後に手動で移行してください。

## Audio Processor の一時領域と容量

以前のサンプルには `Tmpfs=/tmp:...size=1g` がありましたが、tmpfs は RAM を消費し、
独自のサイズ上限が Processor のワークスペース上限（既定 4 GiB）や最低空き容量
（既定 512 MiB）と矛盾しました。現在のサンプルは **ディスクベースの専用 Volume
`/work`** を使い、Health Check ファイルだけをコンテナの一時層 `/tmp` に置きます。

- `DANTALIAN_PROCESSOR_TMP_DIR=/work`（ワークスペース）
- `DANTALIAN_PROCESSOR_HEALTH_FILE=/tmp/dantalian-audio-processor.health`（ヘルスファイル）
- 既定値:
  - `DANTALIAN_PROCESSOR_MAX_INPUT_BYTES` = 3 GiB（入力オブジェクト上限）
  - `DANTALIAN_PROCESSOR_MAX_TEMP_BYTES` = 4 GiB（ジョブごとのワークスペース総量、入力+出力）
  - `DANTALIAN_PROCESSOR_MIN_FREE_BYTES` = 512 MiB（空き容量の最低ヘッドルーム）
  - `DANTALIAN_PROCESSOR_CONCURRENCY` = 1
- 開始前の空き容量要件:
  `concurrency × MAX_TEMP_BYTES + MIN_FREE_BYTES`
  - 既定（同時 1）: 4 GiB + 512 MiB = **4.5 GiB（4608 MiB）以上**
  - 1 ジョブが使う最大は入力 3 GiB + 出力 1 GiB。3 GiB 入力は、変換結果が
    残り 1 GiB に収まる場合に処理できます。より大きい出力が見込まれる場合は
    `DANTALIAN_PROCESSOR_MAX_TEMP_BYTES` を増やし、Volume もそれに応じて拡張してください。
  - 目安として **5 GiB 以上** の Volume を推奨します。同時実行数を増やす場合は
    `N × 4 GiB + 512 MiB` 以上（例: 2 並列なら 8.5 GiB 以上）が必要です。
- 入出力はストリーミング処理され、ワークスペースには入力と出力が同時に存在します。
  出力サイズはおおよそ `bitrate_kbps × 1000 ÷ 8 × 再生時間(秒)` です。
- 一時ファイルは正常終了・変換失敗・キャンセル・SIGTERM 時に削除されます。
  SIGKILL 等で残ったワークスペースは、次回起動時のスイープが
  `dantalian-audio-*` ディレクトリとロックファイルを確認して回収します
  （実行中の別プロセスのロックは保護し、ユーザーのメディアや DB には触れません）。
- ディスク不足時はリトライ可能エラーとして 300 秒バックオフで再試行し、
  サーバー側の最大試行回数（3 回）で打ち切られます。無限リトライはしません。

## リソース制限（任意）

サンプルには `PodmanArgs=--memory=... --cpus=...` のような固定の CPU／メモリ制限を
**入れていません**。利用者のホストに合わせて、`[Service]` セクションで systemd の
cgroup 設定をコメントアウト解除・調整してください。

```ini
[Service]
MemoryHigh=768M     # ソフト上限。超えるとメモリ回収が強まる
MemoryMax=1G        # ハード上限。超えると OOM killer がコンテナを終了し得る
CPUQuota=150%       # CPU 時間の上限（1.5 コア相当）
```

- **上限（MemoryHigh / MemoryMax / CPUQuota）** はリソース使用を制限します。
  `MemoryMax` を超えるとその cgroup のプロセスが OOM kill される可能性があり、
  Audio Processor の場合はジョブが失敗・Lease 失効後に再試行されます。
  `MemoryHigh` はハード kill ではなくスロットリング／回収を促します。
- **事前予約（MemoryMin / MemoryLow 等）** は「最低限確保したいメモリ」を表し、
  上限とは意味が異なります。CPU も `CPUQuota`（上限）と `CPUWeight`（相対配分）を
  混同しないでください。予約は空きメモリを他用途から守るものではありません。
- 過剰な制限は OOM やスループット低下を招きます。まず実測してから余裕を持って設定してください。
  アプリケーション側の `DANTALIAN_PROCESSOR_CONCURRENCY=1` は過負荷を避けるため
  既定のまま維持してください（CPU 制限とは別の同時変換数制御です）。
- 参考目標（設計目標であり実測保証値ではありません）: 本体通常時 RSS ≤250 MiB、
  Processor 変換時 384〜512 MiB／1 コア相当。

## 自動更新（任意・既定では無効）

`AutoUpdate=registry` はサンプルではコメントアウトされています。自動更新するか、
バージョン／digest を固定するかは利用者の運用方針で選んでください。

```sh
# 1) 手動更新の確認（dry-run）
podman auto-update --dry-run

# 2) 自動更新を有効にする場合
#    *.container の「#AutoUpdate=registry」を外す
systemctl --user daemon-reload
systemctl --user enable --now podman-auto-update.timer
```

更新戦略:

- **stable タグ追従**: `ghcr.io/rumia-channel/dantalian:stable` /
  `...-audio-processor:stable`（master の最新）。手軽だが予期せぬ更新が入り得る。
- **バージョン固定**: `vX.Y.Z` タグ（リリースごとに明示更新）。
- **digest 固定**: `image@sha256:...`（最も再現性が高い。自動更新とは併用しないか、
  digest を更新する運用にする）。

本体と Processor のバージョンは一時的にずれても内部 API は後方互換です
（更新順序はどちらが先でも可）。ただし DB スキーマ更新を伴うリリースでは、
更新前に SQLite Online Backup を取り、切り戻し時は旧イメージ＋旧 DB バックアップへ
戻してください（`docs/OPERATIONS_BACKUP_RESTORE.md`）。新しいスキーマの DB を
古いバイナリでは開けません。更新失敗時は `journalctl --user -u ...` を確認し、
旧バージョン／digest へ戻して再起動します。

## systemd の依存関係と停止

- `dantalian.service`: `After=network-online.target`, `Wants=network-online.target`,
  `Restart=on-failure`, `RestartSec=5`, `TimeoutStopSec=60`。
- `dantalian-audio-processor.service`: `After=network-online.target dantalian.service`,
  `Wants=network-online.target dantalian.service`（`Requires=` は使いません）。
  本体を再起動・更新しても Processor は停止せず、接続失敗時は 5→60 秒の指数バックオフで
  待機・再接続します。
- Processor は SIGTERM を受けると新規ジョブ取得を止め、既定 3 秒の猶予で
  実行中処理を中断・ワークスペースを清掃して終了します。
  `TimeoutStopSec=60` はこの猶予と大きな一時ファイルの削除に十分な余裕を確保します。
  強制終了された場合も、サーバー側で Lease 失効後にジョブが再投入されます。

## 動作確認の例

```sh
# ヘルス／バージョン
curl -fsS http://127.0.0.1:3000/healthz
curl -fsS http://127.0.0.1:3000/readyz
curl -fsS http://127.0.0.1:3000/version

# 認証付きの内部ステータス（管理トークン）
curl -fsS -H "Authorization: Bearer $DANTALIAN_ADMIN_TOKEN" \
  http://127.0.0.1:3000/api/system/status

# コンテナ内の書き込み権限（uid 10001）とマウント確認
podman exec dantalian id
podman exec dantalian sh -c 'touch /data/.write-test /cache/.write-test && rm /data/.write-test /cache/.write-test'
podman exec dantalian-audio-processor sh -c 'id; touch /work/.write-test && rm /work/.write-test'
podman exec dantalian-audio-processor getent hosts dantalian
```

より包括的な静的検証・（Linux 上で Podman/Quadlet が使える場合の）生成／起動テストは
リポジトリの `scripts/test_quadlet_examples.sh` を参照してください。
本リポジトリの Windows 開発環境では rootless Podman/Quadlet の実起動は未検証です。
