# opus-rs 上流移行（Rumia-Channel fork → restsend/opus-rs）

2026-12-25〜26 に実施した Opus エンコーダー依存の上流移行、検証、および追従 Workflow の記録です。

## 1. 依存関係の変更前後

| 項目 | 移行前 | 移行後 |
| --- | --- | --- |
| リポジトリ | `https://github.com/Rumia-Channel/opus-rs.git`（fork） | `https://github.com/restsend/opus-rs.git`（上流） |
| 指定 | `rev = "a04201ec5fdf4575931be4086737d2ddb33f24aa"` | `branch = "main"` |
| `Cargo.toml` | `version = "0", optional = true, git = ..., rev = ...` | `opus-rs = { git = "https://github.com/restsend/opus-rs.git", branch = "main", optional = true }` |
| `Cargo.lock` の版 | v0.1.32 | v0.1.42 |
| `Cargo.lock` の source | `git+https://github.com/Rumia-Channel/opus-rs.git?rev=a04201ec...#a04201ec...` | `git+https://github.com/restsend/opus-rs.git?branch=main#91f7e8651f6a758b8a2e892b8641b6b2f53a220c` |
| 追加された推移的依存 | — | `fearless_simd` 1.4.0（x86/x86_64/aarch64/wasm32 向け。Cargo.lock で固定） |

更新は `cargo update -p opus-rs` で行い、`Cargo.lock` は **opus-rs と新規の推移的依存 fearless_simd だけ**が変化しました（他の 172 パッケージは unchanged）。通常ビルド・CI・本番相当ビルドは引き続き `--locked` です。

### 独自 fork の差分と上流への反映

- 移行時点で fork の `main` は上流 `main` と同一 SHA（91f7e865...）を指していました。fork 独自の作業ブランチ `fix/audio-fidelity` は a04201ec の 1 コミット（celt haar1 AVX deinterleave、VBR nominal cap、VBR fragile tests）で、**このコミットは上流 main の祖先**です（PR #17 として取り込み済み）。
- a04201ec から上流 main 91f7e865 までは 587 コミット。上流は libopus main（1.6.1 以降）への追従、SIMD（fearless_simd）、`heap` / `no_std`、panic 耐性、FEC/PLC、多数の差分テストを追加しています。fork の haar1 修正は上流の安全な scalar 実装（`c328dcf` 系）で置き換えられ、VBR nominal cap は上流の CBR 限定 cap として一般化済みです。未マージの fork 独自修正は残っていません。
- そのため Dantalian 側の独自回避コードは不要。`src/audio_codec.rs` の公開 API 呼び出し（`Application::Audio`、`OpusEncoder::new` / `.bitrate_bps` / `.use_cbr` / `.encode`、`OpusDecoder::new` / `.decode`）はそのままコンパイル・動作しました。

### API・機能・ライセンス

- ライセンス: fork・上流とも **BSD-3-Clause**（上流 `COPYING` は restsend/Xiph/Skype 等の著作権表示）。新たなライセンス義務は発生しません。
- `Cargo.toml`: edition 2024、version 0.1.42。default features は `std` + `heap`（std は `fearless_simd/std` を有効化）。新規ランタイム依存は `fearless_simd`（x86/x86_64/aarch64/wasm32）と、任意の `libm`（no_std 用）。
- 公開 API は互換。エンコーダーの出力バイト列は上流の信号解析・VBR 制約・SIMD カーネル追従により以前と変わり得ます（ビットストリーム仕様・ビットレート設定・Ogg カプセル化は維持）。事前に生成済みの音声ファイルは再変換しません。
- `fearless_simd` により x86 では実行時 CPU レベル選択（scalar/SSE2/SSE4.1/AVX2）、aarch64/wasm32 は scalar 同等のカーネルです。`std` が無効な wasm32 では `libm` が必要ですが、Dantalian の `audio-codec` は default features（std + heap）を使うため変更不要です。Worker 本体は opus-rs をビルド対象に含めません。

## 2. スタック拡張処理の再評価

移行前から上流 fork の default は `std` + `heap` でしたが、`src/audio_codec.rs` は Opus と AAC の両方を 8 MiB の専用スレッド（`run_on_codec_stack`）で包んでいました。上流 main では:

- `heap` 有効時、エンコーダー/デコーダーの作業状態は Box 確保され、公開構造体は小さい（上流 README では約 3 KB / 0.1 KB）。
- 上流の `tests/stack_usage_test.rs` は 768 KiB スタックでの Audio 128 kbps / stereo Hybrid 32 kbps の構築＋エンコード＋デコードを検証し、`src/lib.rs` の small-stack テストは release でさらに 128 KiB を確認しています。
- fdk-aac-rust 側のスタック要件は Opus の根拠にできません。

対応:

- **Opus**: 専用スレッドラッパーを削除し、通常の呼び出しスレッドで実行（`encode_opus` / `encode_opus_file_with_bitrate`）。不要な `Box<OpusEncoder>` 二重ラップも削除しました。
- **AAC**: 既存の専用 8 MiB スレッドを `run_on_aac_codec_stack` / `AAC_CODEC_STACK_SIZE` として維持（fdk-aac-rust の挙動は変えていません）。
- 回帰テスト `opus_roundtrip_runs_on_ordinary_stack_with_upstream_heap`: 1 MiB スタックのスレッドで 48 kHz stereo と 8 kHz mono の Opus エンコードを実行し成功（debug ビルド）。1 MiB は Windows の既定メインスレッドスタック相当で、旧 8 MiB 専用スレッドは不要と判断しました。

## 3. 動作保証・検証結果

ローカル環境: Windows、Rust 1.100.1（release benchmark）/ cargo test debug、ffmpeg 9.1 full build（`libopus` encoder/decoder を含む）。CI の Rust は 1.96.0 固定、Linux で検証されます。

CI への影響: 新規ランタイム依存 `fearless_simd` により、Linux amd64/arm64 のネイティブビルドと wasm32-unknown-unknown の audio-codec チェックが対象になります。ローカルでは後者の wasm32 チェックまで通過を確認しています。

### 自動テスト（`src/audio_codec.rs`）

`cargo test --locked --features native --lib audio_codec:: -- --test-threads=1`: **18 passed / 0 failed**（82.50s）。既存 12 テスト（AAC/ffmpeg 往復・AAC flush/レート・ビットレート・Opus pre-skip・自己デコード・切り詰め FLAC・ファイルストリーミング・ビットレート差）＋新規 6 テスト:

- `opus_roundtrip_runs_on_ordinary_stack_with_upstream_heap`: 1 MiB スタックで 48k stereo / 8k mono。
- `opus_ffmpeg_interop_matrix_covers_rates_channels_and_tones`: 入力 8k/11.025k/12k/16k/22.05k/24k/32k/44.1k/48k/96k Hz、mono/stereo。OpusHead のチャンネル・入力レート（8/12/16/24/48 kHz へ正規化）・pre-skip、Ogg を ffprobe が `opus` と認識、**ffmpeg の `libopus` デコーダー**でデコードして tone (440 Hz) の peak/RMS/ゼロクロス周波数を確認。
- `opus_streaming_file_interop_handles_partial_frames_and_bitrate`: 48 kHz stereo 14,000 フレーム（20 ms の端数 560 サンプル）をファイルストリーミング経路でエンコードし、libopus デコードのサンプル数差 ≤2,400、tone 維持、192 kbps 設定を確認。メモリ経路も外部デコード。
- `opus_encoder_accepts_ffmpeg_flac_and_mp3_inputs`: ffmpeg で生成した FLAC / MP3（と WAV 経路）を Dantalian でデコード→Opus エンコードし、libopus デコードで tone を確認（MP3 は libmp3lame がある環境のみ）。
- `opus_decoder_accepts_libopus_encoded_packets`: ffmpeg/libopus が生成した Ogg Opus パケットを Dantalian の `OpusDecoder` でデコードし tone を確認（逆方向の相互運用）。
- `opus_silence_invalid_inputs_and_failure_recovery`: 無音の外部デコード（peak < 0.02）、空/壊れた WAV・MP3・不正拡張子・ビットレート範囲外が panic せずエラー、失敗後の同一出力パスへの再試行成功。

補足: ffmpeg/libopus が無い環境では相互運用テストは `eprintln!` してスキップし、既存の構造テストは実行されます（ローカルでは全テスト実行済み）。

追加のローカル回帰: `cargo test --locked --features native --lib -- --test-threads=1 --skip ndl_requests_wait_between_failures_across_books_and_author_lookups` は **223 passed / 0 failed**（Windows のプロキシ待ちになる既知 1 テストのみスキップ）、`cargo test --locked --features native --bin audio_processor` は **21 passed / 0 failed**。`cargo check --locked --no-default-features --features audio-codec --target wasm32-unknown-unknown` と `cargo check --locked --manifest-path worker/Cargo.toml --target wasm32-unknown-unknown` も成功（exit 0）。Linux 上での全 CI は push 後に確認します。

### 変換速度・メモリ（実測）

条件: 120 秒・48 kHz stereo 16-bit（440 Hz sine, amplitude 0.5, ffmpeg 生成）、Opus 192 kbps、release ビルド、単一プロセス、10 ラウンド平均。作業ディレクトリは同じ。RSS 相当は Windows のプロセス peak working set を 10 ms 間隔でサンプル（最小ベンチマークプロセスの値で、Dantalian サーバー/Processor 全体や OS の RSS 定義とは異なります）。

| 入力 | 指標 | fork v0.1.32 (a04201ec) | 上流 v0.1.42 (91f7e865) | 差分 |
| --- | --- | --- | --- | --- |
| FLAC 120s 48k stereo | 平均エンコード時間 | 1,693.19 ms | 2,319.21 ms | +37.0% |
| | 最小〜最大 | 1,515.64〜1,945.82 ms | 2,226.09〜2,408.0 ms | — |
| | peak working set | 6.93 MiB | 9.47 MiB | +2.54 MiB（サンプル依存） |
| | 出力 | 2,900,361 B（約193.4 kbps） | 2,900,362 B（約193.4 kbps） | +1 B |
| WAV 120s 48k stereo | 平均エンコード時間 | 1,652.97 ms | 2,491.12 ms | +50.7% |
| | 最小〜最大 | 1,469.1〜1,972.82 ms | 2,204.63〜2,705.99 ms | — |
| | peak working set | 6.87 MiB | 6.90 MiB | +0.03 MiB |
| | 出力 | 2,900,361 B | 2,900,362 B | +1 B |

- 上流は 0.1.42 で default complexity 9 の信号解析/VBR 制約が強化されており、この単純音・短期間ベンチマークでは fork より遅くなりました（SIMD 化されていても解析コストが上回る）。出力サイズはほぼ同じで、ビットレート設定と相互運用性は維持されています。Dantalian 側で品質設定を下げる変更はしていません。
- peak working set はプロセス全体の概算でブレがあります。旧 8 MiB スタック専用スレッドの削除は予約スタックの削減であり、実測 peak working set に明確な差は出ていません。
- 再現: `examples/opus_bench.rs` と下記コマンド。fixture は `ffmpeg` で生成し（例: `ffmpeg -f lavfi -i sine=frequency=440:sample_rate=48000:duration=120 -af volume=0.5,pan=stereo|c0=c0|c1=c0 -c:a pcm_s16le`→FLAC/WAV）、release build で実行します。

```sh
cargo build --release --locked --features audio-codec --example opus_bench
target/release/examples/opus_bench --input fixture.flac --extension flac \
  --bitrate-kbps 192 --rounds 10 --output out.opus --label upstream
```

## 4. 上流追従 Workflow

[`.github/workflows/update-opus-rs.yml`](../.github/workflows/update-opus-rs.yml) を追加しました。

- トリガー: 毎日 03:23 UTC の schedule（GitHub Actions の仕様で **default branch 上で実行**）と `workflow_dispatch`。default branch は master のため、本ファイルは master に存在する必要があります。schedule 実体は develop を checkout して比較します（本番リリースは行いません）。
- 検出: `git ls-remote` で上流 main の最新 SHA を取得し、develop の `Cargo.lock` の opus-rs source/SHA と比較。同一なら PR もブランチも作らず即時終了（ローカルの `update_opus_rs.py detect` は現時点で `needs_update=false` を確認済み）。
- 差分がある場合のみ: develop から更新ブランチ `automation/update-opus-rs` を作り、`cargo update -p opus-rs` を実行。解決後 SHA が上流 main と一致すること、変更ファイルが `Cargo.lock` のみであることを検証してコミット。`Cargo.toml` が上流/branch main から外れている場合は自動更新を拒否します。
- PR: base `develop`、既存の open PR（同一 head/base）があれば更新して再利用し、重複作成しません。既存 PR の Cargo.lock が既に上流 SHA を指す場合は no-op。更新前後の版・SHA・上流 compare URL（`https://github.com/restsend/opus-rs/compare/<old>...<new>`）を本文に記載。
- 検証の実行: GitHub の `GITHUB_TOKEN` で作成/更新した PR は再帰防止のため通常の `pull_request` Workflow が起動しません。PAT 等の `OPUS_UPDATE_TOKEN`（contents/pull-requests 書き込み）をリポジトリ secret に設定した場合はそのトークンで PR を作成し、通常の PR CI が起動します。未設定時は `GITHUB_TOKEN` で PR 作成後、`workflow_dispatch`（`GITHUB_TOKEN` でも Workflow を起動できる例外）で `build.yml` と `oci.yml` を明示的に実行します。どちらも更新ブランチ（`--locked`）に対する検証で、push イベント時以外は publish/deploy しません。
- 自動マージ・自動リリース・タグ作成は行いません。通常 CI と本番ビルドの `--locked` は維持されます。
- 2026-12-26 の適用: schedule／workflow_dispatch の仕様に合わせ、default branch **master** に本 Workflow ファイルのみを追加しました（commit `952f316`、`[skip ci]` 付き）。master push による既存の staging デプロイ・stable publish は起動していません。更新ロジックとテストは develop にあり、Workflow は実行時に develop を checkout します。master はリリースマージ・タグ以外で本コミット分だけ進んでいますが、本番リリース・タグ作成は行っていません。
- dry-run 検証: `workflow_dispatch`（run `51876358755`、develop）で、上流 main と Cargo.lock が同一のため「No update needed」となり、ブランチ・PR・検証 run を作成せず正常終了することを GitHub Actions 上で確認しました。

## 5. 未検証・残課題

- 実際の上流更新（SHA 差分あり）での PR 作成・再利用・PAT/fallback dispatch の E2E は、上流 main が進んだ時点またはモックリポジトリでのみ再現可能です。ローカルではヘルパーの単体テスト 7 件と `detect` CLI（実上流）を確認済みです。
- 本物の Wasabi データ・既存本番変換ジョブでの長大音声の回帰は未実施（ローカルは合成音・ffmpeg 相互運用・単体テスト）。既存の変換済みファイルを再変換する処理はありません。
- 速度・peak working set は上記の単一 Windows 環境での測定であり、Linux CI/arm64/wasm 実時間・サーバー常駐時の値ではありません。
- Linux/WASM CI: push 後の run `51876173516`（verify-rust 4 分 40 秒、`cargo test --locked --features native` と wasm32 audio-codec check を含む）および run `51876173385`（native 6 分 22 秒、worker 8 分 22 秒、audio 3 分 46 秒、Deploy develop 1 分 45 秒）がすべて成功しました。workflow_dispatch の dry-run（run `51876358755`）も成功済みで、master への Workflow 反映は完了しています。
