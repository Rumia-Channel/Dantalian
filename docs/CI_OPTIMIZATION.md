# CI/CD 最適化（変更範囲フィルタ・ビルドコンテキスト・依存グラフ）

2026-12-26 時点の `develop` に対する CI/CD 追加最適化の記録です。既存の最適化（QEMU を使わない arm64 ネイティブビルド、amd64/arm64 並列、BuildKit GHA キャッシュ、Dockerfile 依存キャッシュ層、Bibi キャッシュ、verify/smoke 並列、Rust キャッシュ、digest によるマルチアーキ公開、Cloudflare prebuilt 対応）は維持しています。

> **現行状態（2026-12-26、VPS + Rootless Podman 環境への移行）**
>
> [build.yml](../.github/workflows/build.yml) の Cloudflare 実環境デプロイ Job `develop` / `staging` / `production` は `if: false` で無効化中です。元の `if` 条件はコメントアウトして保持し、Job 本体・Cloudflare 関連ソース・Wrangler 設定・`worker/ci/*` スクリプト・GitHub Secrets は削除していません。切り替え用の GitHub Variables や新しいトグルスクリプトも設けていません。
>
> - 無効化中も Native Server / Workers / Audio Processor のビルド・テスト（Bibi、WASM、ローカル D1・ローカル Worker 契約テストを含む）、Quadlet 検証、ドキュメント検査、`oci.yml` の OCI ビルド・Smoke・GHCR 配布は維持します。
> - Cloudflare Worker / Audio Controller / Cloudflare Containers の配備、D1 / Queue の自動作成、D1 Time Travel 復旧地点の取得とマイグレーション、Secrets 更新、Custom Domain / Routes の反映、Cloudflare Access / workers.dev の実環境検証、実環境 Smoke Test は CI から自動実行されません。
> - 正規リリースタグ（master 由来の `v*` タグ）の push では、独立した `release` Job が既存のビルド・テスト成功、`v*` タグ、master 由来の検証を条件に GitHub Release を作成します（無効化中の `production` には依存しません）。
> - `ci-result` は無効化した `develop` / `staging` / `production` と、タグ push 以外の `release` の意図的な `skipped` を正常扱いし、必要な Job の `failure` / `cancelled` と想定外の結果を失敗として検出します。
>
> 以下の最適化・実測記録は主に無効化前の履歴であり、現行状態は上記のとおりです。

## 1. 変更範囲による実行判定

両ワークフロー（[build.yml](../.github/workflows/build.yml) / [oci.yml](../.github/workflows/oci.yml)）の先頭に `changes` ジョブを置き、[change_scope.py](../.github/scripts/change_scope.py) が変更ファイルを保守的に分類します。PR トリガーには workflow-level の `paths` フィルタを付けず、ジョブ単位の `if:` で実行を決めます。PR は常に aggregator チェックを返せるため、Required Checks が未起動のまま Pending になりません。

### 範囲の決め方

- `push`: `github.event.before..github.event.after` の**全コミット範囲**を diff（複数コミット push・マージコミット対応）。
- `pull_request`: base SHA..head SHA。
- 初回 push（before/after が全ゼロ）・`v*` タグ push・`workflow_dispatch`・未知イベント・diff 不能・空 diff・未知パスは **full**（全検証）。
- ルート `Cargo.toml` / `Cargo.lock` / `build.rs` / about・LICENSE 入力、Dockerfile / .dockerignore、`.github/**` は full。新規の未知トップレベル領域も full に倒します。
- 代表パターンの自動テスト: `scripts/test_change_scope.py`（35 tests）が docs / Quadlet / frontend / Bibi / native / worker / processor / 共通 Rust / manifests / Dockerfile / 未知ファイル / 初回 push / タグ / dispatch / PR / 複数コミット範囲を検証。`scripts/test_ci_workflows.py`（23 tests）がワークフローのトリガー・依存・ゲート・dedupe、Cloudflare デプロイ Job の無効化と条件保持、独立 GitHub Release、`ci-result` の skipped 許容と失敗検出を検証します。

### 変更種別 → 実行ジョブ（PR / open PR の無い feature push）

| 変更 | build.yml | oci.yml |
| --- | --- | --- |
| ドキュメントのみ | changes, docs, ci-result | changes, docs, ci-result |
| Quadlet・サンプルのみ | changes, quadlet, docs, ci-result | changes, quadlet, docs, ci-result |
| Frontend（static 等） | changes, bibi, worker, ci-result | changes, bibi, verify-frontend, smoke-server, ci-result |
| Bibi スクリプト・lock のみ | bibi（＋frontend 扱いで worker） | bibi, verify-frontend, smoke-server |
| Native 固有 Rust | bibi, native, ci-result | bibi, verify-rust, smoke-server, ci-result |
| Worker 固有・`worker/Cargo.*` | bibi, worker, ci-result | changes, ci-result のみ（OCI 不要） |
| Audio Processor バイナリのみ | bibi, native, audio, processor-image, ci-result | verify-rust, smoke-processor, ci-result（Bibi 不要・server smoke 不要） |
| `container/Dockerfile` 等 | bibi, native, audio, processor-image | verify-rust, smoke-processor |
| 共通 Rust / Rust manifests / `build.rs` / ルート Dockerfile / `.github/**` / 未知 | full（デプロイ ref 以外は publish/deploy なし） | full（PR は publish なし） |

- **deploy ref**（`develop` / `master` / `v*` タグへの push）のうち、`develop` / `master` で docs / Quadlet のみの変更ではビルド・publish を行いません。`v*` タグ push は分類器が常に full とし、正規リリースの検証と GitHub Release 作成のためビルド・テストを実行します。
- deploy ref でコードに影響する変更がある場合、build.yml は成果物を生成する全ジョブ（bibi/native/audio/worker/processor-image）を従来どおり実行します。Cloudflare 実環境デプロイ（`develop` / `staging` / `production`）は `if: false` により常に skipped です。oci.yml はイメージへの影響が無い変更（例: Worker のみ）では publish しません。
- **manual dispatch / schedule** は full 検証ですが、build.yml の deploy と release は `github.event_name == 'push'`（release はさらに `v*` タグ）を必須とし、deploy は `if: false` のため、手動検証でデプロイ・GitHub Release 作成・GHCR push は発生しません（update-opus-rs の自動 PR 検証用 dispatch も安全）。
- `master` / `v*` タグ push 時の `release` Job は、全 producer の成功と master 由来のタグ検証を経て GitHub Release を作成します。無効化中の deploy Job 内のタグ検証・D1 Time Travel 取得・migration・Access 境界・Wasabi E2E 等の既存ステップは将来の復活のため削除していません（現在は実行されません）。

### ジョブグラフの変更

build.yml（変更前）: `bibi → native`、`audio` 並列、`worker needs [bibi, audio]`、deploy は `[bibi, native, worker]`。

build.yml（最適化直後。現在は `develop` / `staging` / `production` が `if: false`、タグ用に独立 `release` を追加）:

```text
changes ─┬─> bibi ─┬─> native ────────────────┐
         │         └─> worker（audio を待たない）├─> develop / staging / production
         ├─> audio ─> processor-image ────────┤    （全 producer が success のときのみ）
         ├─> quadlet / docs                    │
         └─> ci-result（常に実行・失敗/キャンセルのみ失敗）─┘
```

- Worker ジョブから Audio Processor の release ビルド待ちを除去。prebuilt コンテナイメージ build は新設の `processor-image` ジョブ（`needs: [changes, audio]`）へ移動し、Worker ビルド・単体テスト・contract テストと並列化。
- deploy は `needs: [changes, native, worker, audio, processor-image]` かつ全 producer の `result == 'success'` を要求。Bibi 失敗時に native/worker が skipped のまま deploy が走る事故を防ぐため、安易な `!= failure` 条件は使っていません（現在 deploy は `if: false` で停止中、この条件と本体はコメント・ステップとして保持）。独立 `release` Job も同じ producer の成功を条件にしつつ、無効化中の `production` には依存しません。
- feature ブランチの push は変更範囲検証のため実行可能。**同じブランチに open PR がある場合**、changes ジョブが `gh pr list --head <branch>` で検出し push run は全ジョブを skip（aggregator のみ success）。PR イベント側が検証を担当するため push+PR の二重実行を抑えます。deploy refs は dedupe 対象外。open PR の無い feature push は従来どおり変更範囲を検証します。

oci.yml（変更前）: `bibi`、`verify` 並列 → `smoke needs [bibi]` → `publish-build needs [bibi, verify, smoke]`（4 レグ共通）→ `publish-manifest`。

oci.yml（変更後）:

```text
changes ─┬─> bibi ───────> smoke-server ───┐
         ├─> verify-frontend ──────────────┼─> publish-server ───> publish-manifest-server
         ├─> verify-rust ──────────────────┘
         ├─> smoke-processor ───────────────> publish-processor ─> publish-manifest-processor
         ├─> quadlet / docs
         └─> ci-result（常に実行）
```

- `verify` を `verify-frontend`（Node/SPA/Worker 単体/型チェック）と `verify-rust`（fmt/clippy/wasm audio-codec/Native テスト、Rust キャッシュ）に分割。
- `smoke-server`（server amd64、Bibi 必要）と `smoke-processor`（processor amd64、Bibi 不要・verify を待たない）に分割。Audio Processor のイメージ検証・公開は Bibi を待ちません（Bibi download ステップも削除）。
- publish をイメージ別 `publish-server` / `publish-processor`（各 amd64/arm64 ネイティブ runner の matrix）に分離。server は bibi + smoke-server + 関連 verify、processor は smoke-processor + verify-rust の成功を必須にし、verify-frontend は不要なら skipped を許可。
- GHCR push は `github.event_name == 'push'` かつ deploy ref のみ。**未検証イメージを publish しない**ため、publish job は検証成功後だけ実行されます。digest 単体 push → 両アーキが揃ってから `publish-manifest-*` でタグ付け（従来のタグ規則: `sha-<8hex>`、`develop`、`stable`、セマンティックバージョン）。
- 現時点では arm64 コンパイルも smoke の成功を待ちます（キャッシュ専用の事前コンパイル job は未追加。下記「今後の候補」）。

### 既存の arm64 ネイティブビルドとキャッシュは維持

- runner: amd64 `ubuntu-24.04` / arm64 `ubuntu-24.04-arm`、QEMU 不使用。
- 各イメージ・アーキの GHA BuildKit cache scope（`dantalian-amd64|arm64`、`dantalian-audio-processor-amd64|arm64`）を維持。smoke が作成した amd64 cache を publish-server/processor が再利用。
- Dockerfile 依存クレートキャッシュ層（プレースホルダ + 実ソース `touch` 再コンパイル）を維持。
- Bibi キャッシュキーを `bibi-reader-v2-<os>-hash(bibi.lock.json, scripts/bibi/**, scripts/import_bibi.mjs, scripts/install_ci_fonts.mjs, scripts/epub-cache/**, static/js/**, static/css/reader-player.css)` に拡張（旧キーは host 対象 JS/CSS 変更時に古いリーダーを固定する不具合があった）。build.yml にも同じキャッシュを導入。
- Rust `Swatinem/rust-cache@v2`、build.yml の固定版 Cargo ツール（cargo-about/worker-build/wasm-bindgen-cli）キャッシュを維持。
- provenance / SBOM は従来どおり新しいネイティブ digest 分割方式では付与していません。

## 2. Docker ビルドコンテキスト最適化

[Dockerfile](../Dockerfile) と [container/Dockerfile](../container/Dockerfile) の `COPY . .` を明示 COPY に置換:

```dockerfile
COPY Cargo.toml Cargo.lock build.rs about.toml about.hbs LICENSE NOTICE MODULE_LICENSE_FRAUNHOFER bibi.lock.json ./
COPY src ./src/
COPY static ./static/
COPY scripts/bibi ./scripts/bibi/
```

- `build.rs` の入力（about/LICENSE/NOTICE/MODULE_LICENSE_FRAUNHOFER/bibi.lock.json/scripts/bibi/static 全体。`static/vendor/bibi` は存在時のみ）、`src/main.rs` の `include_str!`（static/index.html, static/sw.js）、オプションの Bibi vendor をすべて包含。テスト時のみ参照する `worker/tests/fixtures` は Dockerfile の release ビルド対象外。
- docs / README / tests / tools / worker / Node・wrangler 設定 / deploy / .github は COPY 対象から除外し、`.dockerignore` にも明示（ルートと `container/` の両方）。`static/`・`scripts/bibi/` は除外しない。
- 依存キャッシュ層と実ソースの `touch` は維持。最終ステージがコピーするのは実ビルドのバイナリと static のみで、プレースホルダバイナリは配布イメージに混入しません。
- ローカルに Docker エンジンがないため、COPY パス存在・dockerignore シミュレーション・YAML/静的検証のみ実施。実ビルドは push 後の CI で確認します。

## 3. 重複削減と残る重複

削減した主な重複・待ち:

1. docs-only / Quadlet-only push で両ワークフローの全ビルド・テスト・publish/deploy が走っていたものを静的検証のみに削減。
2. Audio Processor 固有変更時に Server イメージの smoke/publish が不要に走る経路を除去（processor カテゴリを native から分離）。
3. Worker が audio release ビルドを待つ直列依存を除去し、prebuilt コンテナ build を別ジョブ化。
4. OCI の processor 系が Bibi / server smoke を待つ依存と Bibi download を除去。
5. verify を frontend/rust に分割し、変更種別で一方のみ実行可能に。
6. feature push + open PR の二重実行を dedupe。
7. build.yml Bibi のキャッシュ導入、OCI Bibi cache key の陳腐化修正。

残っている重複（今後の候補）:

- develop/master のフル run では build.yml の native テストと oci.yml の verify-rust が同じ Rust テストを別ワークフローで実行します（sccache/rust-cache でキャッシュは効くが実行回数は 2 回）。reusable workflow / 共通 `ci.yml` への集約、または build.yml から重複テストを外す設計は、Required Checks とデプロイ契約を調整して段階移行する必要があります（本コミットでは未実施）。
- Bibi は両ワークフローで別々にビルド／キャッシュされます（共有キャッシュ可能だが、同一実行内キャッシュのため完全共有はできません）。上流 Bibi ビルドと host import 検証の分離（別々のキャッシュキー）は効果が大きい次期改善です。
- smoke の amd64 イメージは GHA キャッシュ経由で publish が再構築しています（完全な同一成果物再利用ではない）。OCI layout/tar artifact 受け渡しは数百 MB の転送が再構築コストを上回るため採用せず、現行キャッシュ方式を継続。同一ジョブ内で smoke 後に push する案は将来の Phase 2。
- arm64 コンパイルは smoke の完了を待ちます（キャッシュ専用 build → 検証後 push の分離は将来）。

## 4. 性能基準と実測

既存の実測（変更前のアーキテクチャ、2026-12-25）:

| run | 内容 | 全体 | 内訳 |
| --- | --- | --- | --- |
| `51751195434` | キャッシュ一部利用・cold smoke/arm64 | 20 分 39 秒 | Bibi 17 秒、verify 1 分 59 秒、smoke 13 分 33 秒、arm64 初回 約 5 分 48 秒/6 分 10 秒 |
| `51754133076` | ドキュメントのみ変更（旧構成はフル実行） | 6 分 19 秒 | Bibi 13 秒、verify 2 分 14 秒、smoke 3 分 10 秒、arm64 約 1 分 50 秒〜2 分 01 秒 |

### 新構成の実測（2026-12-26）

一時的な検証用ブランチ／PR（#3 docs-only `8393df2`、#4 Quadlet-only `68292b8`。検証後に PR をクローズしブランチ削除済み）で実際の GitHub Actions を確認:

| シナリオ | run | 実測 | 実行されたジョブ |
| --- | --- | --- | --- |
| docs-only PR | build `51876522660` | 01:18:41→01:19:17 = **36 秒** | changes, docs, ci-result のみ（Bibi/native/audio/worker/processor-image/deploy は skipped） |
| docs-only PR | oci `51876522580` | 01:18:41→01:19:13 = **32 秒** | changes, docs, ci-result のみ（verify/smoke/publish/Bibi/quadlet は skipped） |
| docs-only push（open PR あり） | build `51876506777` | **24 秒** | changes, ci-result のみ（dedupe により全アプリ/デプロイ skipped） |
| Quadlet-only PR | build `51876568686` | 01:19:06→01:19:41 = **35 秒** | changes, quadlet, docs, ci-result のみ |
| Quadlet-only PR | oci `51876568670` | 01:19:06→01:19:58 = **52 秒** | changes, quadlet, docs, ci-result のみ（イメージ/publish は skipped） |

- docs-only / Quadlet-only の目標 **1 分以内**は、PR 実行で到達（32〜52 秒）。
- 新規 feature ブランチの初回 push は分類器の仕様で full（検証用初回 push はキャンセル）。同じブランチの 2 回目 docs-only push（`51876829001`）では changes が成功し、docs 以外の全ビルド・デプロイが skipped になることを確認（ランナーキュー待ちのため実行時間は参考外）。
- 既存ブランチの 2 回目以降の push は before..after の差分で判定される。初回 push や不明ケースは安全側の full。

### フル CI の実測（2026-12-26、develop push `1b70682`）

キャッシュが一部 cold の状態（Cargo.lock の opus-rs 移行・明示 COPY 反映後の初回）で、両ワークフローとも **成功**しました。

| ワークフロー | run | 全体 | 主な内訳 |
| --- | --- | --- | --- |
| build | `51876173385` | 01:15:33→01:33:23 = **17 分 50 秒** | Bibi 7 分 04 秒（v2 キャッシュ cold）、audio 3 分 46 秒、processor-image 23 秒、native 6 分 22 秒、worker 8 分 22 秒、Deploy develop 1 分 45 秒（成功）、staging/production skipped、ci-result 成功 |
| oci | `51876173516` | 01:15:33→01:36:53 = **21 分 20 秒** | changes 6 秒、verify-frontend 12 秒、verify-rust 4 分 40 秒（opus 移行を含む Linux テスト成功）、Bibi 6 分 35 秒、smoke-processor 5 分 54 秒、smoke-server 7 分 45 秒、processor publish amd64 1 分 15 秒 / arm64 5 分 55 秒 / manifest 18 秒、server publish amd64 1 分 06 秒 / arm64 5 分 55 秒 / manifest 22 秒、ci-result 成功 |

- 初回 cold OCI は目標 10〜15 分に対し **21 分 20 秒**で未達。Bibi v2 キャッシュが新規 cold（旧 key から変更）だったことに加え、opus-rs の依存追加・Cargo.lock 変更・明示 COPY で依存キャッシュ層が cold になり、smoke-server（7 分 45 秒）の後に server arm64（5 分 55 秒）が直列で走ったことが要因です。
- 既存の初回基準 run `51751195434`（20 分 39 秒、Bibi/Rust はキャッシュヒット）と比べると、Bibi が cold の分を含みながら同程度で完了しました。
- 明示 COPY でも **native / worker / processor-image / smoke-server / 両イメージの publish がすべて成功**し、ビルド入力の不足はありませんでした。
- Deploy develop は通常の開発向けデプロイとして成功し、staging/production は skipped、OCI の publish は push イベント時のみ実行されました。

### warm full 検証（workflow_dispatch、キャッシュ利用時）

cold run の直後、同じ develop HEAD `33c5a57` に対して build.yml / oci.yml を workflow_dispatch し、キャッシュが効いた状態の全検証を確認しました（手動実行のため deploy・publish は skipped）。

| ワークフロー | run | 全体 | 主な内訳 |
| --- | --- | --- | --- |
| oci | `51878769706` | 01:39:33→01:42:05 = **2 分 32 秒** | Bibi 13 秒、verify-frontend 15 秒、verify-rust 1 分 45 秒、smoke-processor 1 分 19 秒、smoke-server 1 分 34 秒、publish/manifest はすべて skipped、ci-result 成功 |
| build | `51878766853` | 01:39:31→01:47:00 = **7 分 29 秒** | Bibi 14 秒、audio 2 分 46 秒、processor-image 19 秒、native 5 分 24 秒、worker 6 分 41 秒、Deploy 3 種はすべて skipped、ci-result 成功 |

目標値との比較:

- docs / Quadlet のみ: **達成**（PR 実行で 32〜52 秒、目標 1 分以内）。
- キャッシュ利用時の OCI: **達成**（2 分 32 秒、目標 3〜5 分）。
- キャッシュ利用時の build: **未達**（7 分 29 秒、目標 3〜5 分）。worker（6 分 41 秒）と native（5 分 24 秒）が支配的で、sccache WebDAV のヒット率・worker の contract テスト群・Rust debug テストの実行時間が残っています。
- cold OCI: **未達**（21 分 20 秒、目標 10〜15 分）。Bibi v2 cold と、smoke 後に直列で走る server arm64 ビルドが主因です。

目標値はランナー待機・キャッシュ状況で変動し、保証値ではありません。

## 5. 検証・未検証

- ローカルで実行済み: `test_change_scope.py` 35 tests、`test_ci_workflows.py` 23 tests、`test_check_docs_links.py` 4 tests、`test_update_opus_rs.py` 7 tests、`check_docs_links.py`、`test_quadlet_examples.sh --static`、`smoke_oci.sh` bash -n、全 workflow YAML parse、Rust audio codec 18 tests・native lib 223 tests・processor 21 tests、wasm32 check。
- GitHub Actions 実機: run `51876173385`（build）と `51876173516`（oci）が成功。明示 COPY での Docker build、smoke-server/smoke-processor、arm64/amd64 の native publish、multi-arch manifest を確認済みです。
- Deploy develop（開発環境）は run `51876173385` で成功しましたが、staging/production デプロイ・本番タグリリースは実行していません。
- workflow_dispatch の全検証 run（oci `51878769706` = 2 分 32 秒、build `51878766853` = 7 分 29 秒）は両方 success。deploy と GHCR publish/manifest はすべて skipped で、手動検証から本番公開されないことを確認しました。
- ローカルには Docker エンジンがないため、ローカル Docker build・rootless Podman／Quadlet 実行・本番 Cloudflare 環境は未検証です。

## 6. Required Checks / ブランチ保護

2026-12-26 の時点で GitHub API 上、`master` / `develop` に branch protection は設定されていません（404）。今後 Required Checks を設定する場合は **`Build CI result`**（build.yml の `ci-result`）と **`OCI CI result`**（oci.yml の `ci-result`）を指定してください。旧 job 名（`Verify (fmt / clippy / native / frontend)`、`Smoke test OCI images (amd64)`、`publish-build` 系など）は分割後は存在しません。PR は無条件トリガーのため aggregator は常に報告され、skipped は成功扱い（無効化中の Cloudflare デプロイや対象外の `release` を含む）、failure/cancelled と想定外の結果のみ失敗になります。
