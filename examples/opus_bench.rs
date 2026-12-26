//! Reproducible Opus encode benchmark helper (release builds only).
//!
//! Usage:
//!   cargo run --release --features audio-codec --example opus_bench -- \
//!     --input <audio file> --extension flac --bitrate-kbps 192 \
//!     --output <out.opus> --rounds 5 [--label upstream]
//!
//! Emits one JSON line with wall time, average ms, output bytes and speed.
//! Peak working-set/RSS must be sampled externally while the process runs.
use std::path::PathBuf;
use std::time::Instant;

use dantalian::audio_codec::encode_opus_file_with_bitrate;

fn main() -> Result<(), String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let value = |name: &str| -> Option<String> {
        args.windows(2)
            .find(|pair| pair[0] == name)
            .map(|pair| pair[1].clone())
    };
    let input = value("--input").ok_or("missing --input")?;
    let output = value("--output").ok_or("missing --output")?;
    let extension = value("--extension").unwrap_or_else(|| "flac".to_string());
    let bitrate_kbps: u32 = value("--bitrate-kbps")
        .unwrap_or_else(|| "192".to_string())
        .parse()
        .map_err(|_| "--bitrate-kbps must be an integer")?;
    let rounds: u32 = value("--rounds")
        .unwrap_or_else(|| "1".to_string())
        .parse()
        .map_err(|_| "--rounds must be an integer")?;
    if rounds == 0 {
        return Err("--rounds must be positive".to_string());
    }
    let label = value("--label").unwrap_or_default();
    let input_path = PathBuf::from(&input);
    let input_bytes = std::fs::metadata(&input_path)
        .map_err(|error| format!("input metadata failed: {error}"))?
        .len();

    let mut elapsed_ms = Vec::with_capacity(rounds as usize);
    let mut output_bytes = 0u64;
    for _ in 0..rounds {
        let started = Instant::now();
        encode_opus_file_with_bitrate(&input_path, &output, &extension, "benchmark", bitrate_kbps)?;
        elapsed_ms.push(started.elapsed().as_secs_f64() * 1000.0);
        output_bytes = std::fs::metadata(&output)
            .map_err(|error| format!("output metadata failed: {error}"))?
            .len();
    }
    let total_ms: f64 = elapsed_ms.iter().sum();
    let average_ms = total_ms / f64::from(rounds);
    let min_ms = elapsed_ms.iter().copied().fold(f64::INFINITY, f64::min);
    let max_ms = elapsed_ms.iter().copied().fold(0.0_f64, f64::max);
    println!(
        "{}",
        serde_json::json!({
            "label": label,
            "input": input,
            "input_bytes": input_bytes,
            "output_bytes": output_bytes,
            "extension": extension,
            "bitrate_kbps": bitrate_kbps,
            "rounds": rounds,
            "total_ms": total_ms,
            "average_ms": average_ms,
            "min_ms": min_ms,
            "max_ms": max_ms,
            "rounds_ms": elapsed_ms,
        })
    );
    Ok(())
}
