# CI/CD 最適化（変更範囲フィルタ・ビルドコンテキスト・依存グラフ）

2026-12-26 時点の `develop` に対する CI/CD 追加最適化の記録です。既存の最適化（QEMU を使わない arm64 ネイティブビルド、amd64/arm64 並列、BuildKit GHA キャッシュ、Dockerfile 依存キャッシュ層、Bibi キャッシュ、verify/smoke 並列、Rust キャッシュ、digest によるマルチアーキ公開、Cloudflare prebuilt 対応）は維持しています。

## 1. 変更範囲による実行判定

両ワークフロー（[build.yml](../.github/workflows/build.yml) / [oci.yml](../.github/workflows/oci.yml)）の先頭に `changes` ジョブを置き、[change_scope.py](../.github/scripts/change_scope.py) が変更ファイルを保守的に分類します。PR トリガーには workflow-level の `paths` フィルタを付けず、ジョブ単位の `if:` で実行を決めます。PR は常に aggregator チェックを返せるため、Required Checks が未起動のまま Pending になりません。

### 範囲の決め方

- `push`: `github.event.before..github.event.after` の**全コミット範囲**を diff（複数コミット push・マージコミット対応）。
- `pull_request`: base SHA..head SHA。
- 初回 push（before/after が全ゼロ）・`v*` タグ push・`workflow_dispatch`・未知イベント・diff 不能・空 diff・未知パスは **full**（全検証）。
- ルート `Cargo.toml` / `Cargo.lock` / `build.rs` / about・LICENSE 入力、Dockerfile / .dockerignore、`.github/**` は full。新規の未知トップレベル領域も full に倒します。
- 代表パターンの自動テスト: `scripts/test_change_scope.py`（35 tests）が docs / Quadlet / frontend / Bibi / native / worker / processor / 共通 Rust / manifests / Dockerfile / 未知ファイル / 初回 push / タグ / dispatch / PR / 複数コミット範囲を検証。`scripts/test_ci_workflows.py`（19 tests）がワークフローのトリガー・依存・ゲート・dedupe を検証します。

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

- **deploy ref**（`develop` / `master` / `v*` タグへの push）で docs / Quadlet のみの場合は、ビルド・デプロイ・GHCR publish を一切行いません。
- deploy ref でコードに影響する変更がある場合、build.yml は既存のデプロイ契約を守るため成果物を生成する全ジョブ（bibi/native/audio/worker/processor-image）と該当 deploy を実行します。oci.yml はイメージへの影響が無い変更（例: Worker のみ）では publish しません。
- **manual dispatch / schedule** は full 検証ですが、build.yml の deploy と oci.yml の publish/manifest は `github.event_name == 'push'` を必須にしたため、手動検証で本番デプロイや GHCR push は発生しません（update-opus-rs の自動 PR 検証用 dispatch も安全）。
- `master` / `v*` の本番デプロイ・stable publish は push イベント時のみ。本番 job のタグ検証・D1 バックアップ・migration・Access 境界・Wasabi E2E 等の既存ステップは削除していません。

### ジョブグラフの変更

build.yml（変更前）: `bibi → native`、`audio` 並列、`worker needs [bibi, audio]`、deploy は `[bibi, native, worker]`。

build.yml（変更後）:

```text
changes ─┬─> bibi ─┬─> native ────────────────┐
         │         └─> worker（audio を待たない）├─> develop / staging / production
         ├─> audio ─> processor-image ────────┤    （全 producer が success のときのみ）
         ├─> quadlet / docs                    │
         └─> ci-result（常に実行・失敗/キャンセルのみ失敗）─┘
```

- Worker ジョブから Audio Processor の release ビルド待ちを除去。prebuilt コンテナイメージ build は新設の `processor-image` ジョブ（`needs: [changes, audio]`）へ移動し、Worker ビルド・単体テスト・contract テストと並列化。
- deploy は `needs: [changes, native, worker, audio, processor-image]` かつ全 producer の `result == 'success'` を要求。Bibi 失敗時に native/worker が skipped のまま deploy が走る事故を防ぐため、安易な `!= failure` 条件は使っていません。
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

今回の新構成（job-level path filter・明示 COPY・分割）の実測 run と、目標値（docs/sample 1 分以内、通常キャッシュ 3〜5 分、cold OCI 10〜15 分）への到達状況は push 後に追記します。ランナー待機・キャッシュ状況で変動し、目標値は保証値ではありません。

## 5. 検証・未検証

- ローカルで実行済み: `test_change_scope.py` 35 tests、`test_ci_workflows.py` 19 tests、`test_check_docs_links.py` 4 tests、`test_update_opus_rs.py` 7 tests、`check_docs_links.py`、`test_quadlet_examples.sh --static`、`smoke_oci.sh` bash -n、全 workflow YAML parse、Rust audio codec 18 tests・native lib 223 tests・processor 21 tests、wasm32 check。
- GitHub Actions 実機（初回の新 workflow run）、Docker build（明示 COPY）、Cloudflare deploy、Linux arm64/rootless Podman 実行は push 後に確認が必要です。
- ローカルには Docker エンジンが無く、Cloudflare の本番・staging デプロイは未実行です。

## 6. Required Checks / ブランチ保護

2026-12-26 の時点で GitHub API 上、`master` / `develop` に branch protection は設定されていません（404）。今後 Required Checks を設定する場合は **`Build CI result`**（build.yml の `ci-result`）と **`OCI CI result`**（oci.yml の `ci-result`）を指定してください。旧 job 名（`Verify (fmt / clippy / native / frontend)`、`Smoke test OCI images (amd64)`、`publish-build` 系など）は分割後は存在しません。PR は無条件トリガーのため aggregator は常に報告され、skipped は成功扱い、failure/cancelled のみ失敗になります。

<!-- CI path-filter docs-only verification note -->
