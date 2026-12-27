# 本番デプロイチェックリスト（Cloudflare Workers / D1 / Wasabi）

本番環境（`v*` タグによるデプロイ）およびステージング環境への反映前後で確認するチェックリストです。

> **重要: Cloudflare 実環境の CI/CD は現在無効化中です（VPS + Rootless Podman 環境への移行に伴う）。** 2026-12-26 時点で [`build.yml`](../.github/workflows/build.yml) の `develop` / `staging` / `production` Job は `if: false` で停止しており、Cloudflare Worker / Audio Controller / Cloudflare Containers の配備、D1 / Queue の自動作成、D1 Time Travel 復旧地点の取得とマイグレーション、Secrets 更新、Custom Domain / Routes の反映、Cloudflare Access / workers.dev の実環境検証、実環境 Smoke Test は CI から自動実行されません。既存の Cloudflare 上のリソース・Workers・GitHub Secrets・Wrangler 設定・ソース・スクリプトは変更・削除していません。
>
> CI では引き続きビルド・テスト（Bibi、Native、Workers、Audio Processor、WASM、Quadlet、ドキュメント）と [`oci.yml`](../.github/workflows/oci.yml) による GHCR イメージ配布が動作します。正規の `v*` タグ（master 由来）を push すると、独立した `release` Job が GitHub Release を作成します。本書の以下の手順は将来デプロイ Job を復活させる場合および手動運用時のチェックリストとして保持しており、「CI が自動検証」等の記述はデプロイ Job 復活後（または該当リモート操作を実施する場合）に適用されます。

---

## 1. デプロイ前の確認

- [ ] `develop` の変更がレビュー済みであり、リリース候補として `master` へ `--no-ff` マージされている（従来手順: `master` への push で staging、本番は `master` 上の `v*` タグのみでデプロイ。現在 CI の develop/staging/production は無効化中）。
- [ ] バージョン番号が `python scripts/bump_version.py X.Y.Z` で更新され、旧バージョン文字列の残存がない。
- [ ] Native 環境から移行する場合、SQLite バックアップの取得とリストア確認が完了し、移行スナップショット中の Native 書き込みを停止している。
- [ ] 本番 D1 の移行前スナップショットについて、D1 Time Travel の復元用ブックマークが記録されている（復元は書き込み停止後に `wrangler d1 time-travel restore` を使用）。
- [ ] 対象の D1 データベースへ最新の `worker/migrations/` が適用済みである。
- [ ] Wasabi のバケット・リージョン・エンドポイント・環境別プレフィックス（staging: `dantalian/staging`、production: `dantalian/production`）を確認済み。
- [ ] D1 / Wasabi / トークン類はシークレットストアのみに格納し、ログやビルド成果物に平文出力されない。

---

## 2. Cloudflare Access / セキュリティ境界

- [ ] 本番カスタムドメイン（`SERVICE_DOMAIN`）が Cloudflare Access アプリケーションで保護され、明示的な許可ポリシーが設定されている。
- [ ] Native Server を Cloudflare Access 認証で運用する場合、`DANTALIAN_AUTH_MODE=cloudflare-access`、`DANTALIAN_CF_ACCESS_TEAM_DOMAIN`、`DANTALIAN_CF_ACCESS_AUD` を設定し、アプリ自身も `Cf-Access-Jwt-Assertion` を検証する（Access の入口保護やメールヘッダーだけに依存しない）。`/api/internal/audio/*` は Access JWT では利用できず、`DANTALIAN_PROCESSOR_TOKEN` が必要。
- [ ] `workers.dev` ルートが無効化されており、未認証の `GET /api/health` がアプリへ到達しない（デプロイ Job 復活時は本番 CI が自動検証。現在は無効化中のため手動確認）。
- [ ] 署名付き URL 発行ルートはすべて Access 保護下のアプリ境界内からのみ到達可能である。
- [ ] `DANTALIAN_STAGING_API_TOKEN`（staging テスト用）は本番トークンと独立したランダム値になっている。

---

## 3. 外部音声プロセッサ（Queue / Container）

- [ ] GitHub Environment `production` の環境変数（Cloudflare API 認証情報、5 つの Wasabi `*_SECRET_NAME`、`DANTALIAN_D1_DATABASE_NAME=dantalian`、`DANTALIAN_AUDIO_JOB_QUEUE=dantalian-audio-jobs`、`SERVICE_DOMAIN`）が揃っている。
- [ ] `wrangler.audio.toml` を本番へ手動デプロイしていない（CI の描画済み本番設定を使用する。現在 CI デプロイは無効化中）。
- [ ] 音声プロセッサ用の Wasabi アクセスキーには最小権限 IAM キーを使用し、ルートキーを使っていない。
- [ ] キューの ack がコンテナ起動後に返され、音声プロセッサのログに機密値や署名付き URL 全文が出力されない。
- [ ] テスト用の短い音声で Opus / AAC 変換ジョブが `queued → running → completed`（および失敗時リトライ）に遷移することを確認済み。

---

## 4. Wasabi バケット CORS 設定（ブラウザ直送用）

Worker 本番環境では全書籍ファイル（EPUB / PDF / ZIP）および 8 MiB 以上の音声をブラウザから Wasabi へ presigned multipart で直接アップロードし、再生・閲覧時は署名付き URL へ `302` リダイレクトします。Wasabi バケットに以下の CORS ルールを設定してください（未設定の場合、ブラウザ側で `net::ERR_FAILED` や ETag 取得不可エラーになります）。具体的な CORS XML ポリシー例・署名ヘッダの扱い・セキュリティ境界（Cloudflare Access は Wasabi 直通 URL を保護しない）は [`docs/WASABI_AND_CORS.md`](WASABI_AND_CORS.md) §3–§4 が正本です。Server プロファイル（Native + Wasabi）でも同一の CORS が必要です。

- [ ] **Allowed Origins**: `https://<SERVICE_DOMAIN>` のみ（ワイルドカード `*` 不可）
- [ ] **Allowed Methods**: `PUT`, `GET`, `HEAD`
- [ ] **Allowed Headers**: 指定不要（クライアントはカスタムヘッダを送らないため単純リクエストになる）
- [ ] **Expose Headers**: `ETag`（multipart 完了通知で各パートの ETag 読み取りに必須）
- [ ] **ブラウザ EPUB 変換を有効にする場合**: narou.rs 側の S3 バケット CORS でも Dantalian の Origin (`https://<SERVICE_DOMAIN>`) からの `GET` / `HEAD` を許可し、narou.rs の `external-api.allowed-origins` に同じ Origin を登録する。Dantalian 管理画面「設定 → Web 小説（narou.rs）」のブラウザ変換を ON にし、narou.rs Web UI「設定 → Global」の `convert.browser-epub` が ON（既定）であることを確認する。

---

## 5. デプロイ・スモーク確認

- [ ] CI の全チェック（`bibi` ビルド検証、`native` チェック・テスト、`worker` wasm ビルド・各種契約テスト）が成功している。deployed E2E・Access / workers.dev 検証・実環境スモークはデプロイ Job 復活時のみ自動実行され、無効化中は手動で確認する。
- [ ] 静的アセット（`_headers`）のレスポンスに `X-Content-Type-Options` / `X-Frame-Options` / `Referrer-Policy` / `Content-Security-Policy` が付与されている。
- [ ] 書籍登録、カバー画像アップロード（上限 10 MiB、Worker 経由）、書籍ファイルアップロード（EPUB / PDF / ZIP、Wasabi 直送）、CD・8 MiB 以上の音声アップロード（Wasabi 直送 + ローカル WASM メタデータ解析）が成功し、Network パネルで `PUT` 応答の `ETag` と `/finalize` の `200` を確認できる。
- [ ] Bibi リーダーで書籍を開き、ブラウザコンソールに CSP 違反が出ない。
- [ ] 移行（`dantalian_migrate`）を実施した場合、reconciliation レポートで件数・チェックサムの不整合がない。切り戻しが必要になるまで Native 環境をロールバック用として保持する。

---

## 6. ロールバック手順

1. Worker への書き込みトラフィックを停止し、読み書きを Native（または復元した D1 Time Travel ポイント）へ切り戻す。
2. 移行ステート／レポートおよび機密情報をマスクしたログを保全する。
3. ロールバック中に共有 Wasabi バケット上のオブジェクトを削除しない（テスト用プレフィックスのみ個別調査後に削除）。
4. D1 とオブジェクトストレージの整合性を確認してから再実施する。

---

## 7. Native Server / OCI デプロイ（Server プロファイル）

正本は [`docs/OCI_CONTAINERS.md`](OCI_CONTAINERS.md) と [`docs/NATIVE_SERVER.md`](NATIVE_SERVER.md) です。Worker 本番への影響がないよう、以下は Server プロファイル専用の追加チェックです。

- [ ] `DANTALIAN_PROFILE=server` かつ `DANTALIAN_STORAGE_BACKEND=s3` で起動する（`local` 指定時は起動拒否が契約）。認証は既定の `DANTALIAN_AUTH_MODE` 未設定／`api-token` なら `DANTALIAN_API_TOKEN` と `DANTALIAN_PROCESSOR_TOKEN` が必須かつ別値（`*_FILE` でも可）。`DANTALIAN_AUTH_MODE=cloudflare-access` なら `DANTALIAN_CF_ACCESS_TEAM_DOMAIN`・`DANTALIAN_CF_ACCESS_AUD`・`DANTALIAN_PROCESSOR_TOKEN` が必須で、Dantalian API トークンは不要・不受理。設定不足・不正値は起動拒否。
- [ ] Wasabi の CORS がアプリ公開 Origin に対して設定済みである（§4 / [`docs/WASABI_AND_CORS.md`](WASABI_AND_CORS.md) §3）。バケットは非公開のままであること。
- [ ] GHCR イメージは digest 固定で導入する（`ghcr.io/rumia-channel/dantalian` / `ghcr.io/rumia-channel/dantalian-audio-processor`）。可変タグ（`stable`）は自動更新と併用する場合のみとし、切り戻し先を記録する。
- [ ] CI の Required Checks を設定する場合は `Build CI result`（build.yml）と `OCI CI result`（oci.yml）の集約チェックを指定する（旧個別 job 名は分割により存在しない。詳細は [`docs/CI_OPTIMIZATION.md`](CI_OPTIMIZATION.md)）。opus-rs 自動更新 PR の通常 CI を確実に起動する場合は repository secret `OPUS_UPDATE_TOKEN`（contents/pull-requests write）を設定する（未設定時は GITHUB_TOKEN で PR 作成後に workflow_dispatch で検証）。
- [ ] Quadlet デプロイの場合（汎用サンプル: [`deploy/examples/quadlet/`](../deploy/examples/quadlet)）: linger が有効、`dantalian.network` 内で Processor が `http://dantalian:3000` へ到達できる。汎用サンプルはループバック公開のみで固定リソース制限は入っていない。本番の公開方法（前段プロキシ等）・制限・自動更新ポリシーはインフラ側で決める（サンプルは特定 VPS・ドメインを前提にしない）。環境ファイルはサーバー／Processor で分離し、秘密情報は Podman secrets（`/run/secrets/`）＋`*_FILE` とする。Processor の `/work` はディスク上ボリュームで、既定設定なら事前チェックに 4.5 GiB 以上の空きが要る（[`docs/AUDIO_PROCESSOR.md`](AUDIO_PROCESSOR.md) §4.1）。前段が `Host` を変える場合は `DANTALIAN_PUBLIC_ORIGIN`。
- [ ] スモーク確認: `/healthz`・`/readyz`・`/version`、認証付き `/api/system/status`（§2 のステータス項目）、短い音声での変換ジョブ完了（`queued → running → completed`）。Access モードでは Access 認証後のブラウザで `/api/health` が `authentication_mode=cloudflare-access`・`authentication_required=false` を返し、API ログイン画面なしで CRUD・閲覧・再生・バックアップ設定を利用できること、未認証の `/api/books` が `401`、`/api/internal/audio/*` が Access だけでは拒否されることを確認する。
- [ ] 更新前の DB バックアップ（Online Backup の世代）を確認済みで、切り戻し時にスキーマ v20 の互換性（additive のみ、古いバイナリでは開けない）を把握している（[`docs/OPERATIONS_BACKUP_RESTORE.md`](OPERATIONS_BACKUP_RESTORE.md)）。
- [ ] 本番投入前に、各専用ドキュメント末尾の実装状態表で「契約のみ（配線待ち）」「未検証（実機確認が必要）」の項目が解消されていること。特に実機 E2E（本物の Wasabi、Podman／Quadlet ランタイム、大容量入力）は未検証扱いのまま投入しないこと。汎用 Quadlet サンプルの静的検証（`bash scripts/test_quadlet_examples.sh --static`、Windows では `python scripts/check_quadlet_examples.py`）を実行すること。
