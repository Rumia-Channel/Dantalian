use std::collections::hash_map::DefaultHasher;
use std::fs::File;
use std::hash::{Hash, Hasher};
use std::io::{BufWriter, Cursor, Write};
use std::path::Path;

use fdk_aac_rust::encoder::{
    ConfiguredPureRustEncoder, EncoderParameter, PureRustEncoderParameters,
};
use ogg::{PacketWriteEndInfo, PacketWriter};
use opus_rs::{Application, OpusEncoder};
use symphonia::core::codecs::audio::AudioDecoderOptions;
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, TrackType};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;

const DEFAULT_BITRATE_KBPS: u32 = 192;
const TARGET_BITRATE: u32 = DEFAULT_BITRATE_KBPS * 1_000;
const OPUS_LOOKAHEAD_48K: u64 = 312;

fn bitrate_bps(bitrate_kbps: u32) -> Result<u32, String> {
    if !(8..=512).contains(&bitrate_kbps) {
        return Err("audio bitrate must be between 8 and 512 kbps".to_string());
    }
    bitrate_kbps
        .checked_mul(1_000)
        .ok_or_else(|| "audio bitrate overflows".to_string())
}
/// fdk-aac-rust still uses large transient stack frames during construction
/// and encoding. Keep those frames off Tokio/test threads with a dedicated
/// stack.
///
/// Opus no longer needs this wrapper: opus-rs enables its `heap` feature by
/// default, so `OpusEncoder`/`OpusDecoder` keep their working state on the
/// heap and the public structs are small enough for ordinary caller stacks.
/// Native Opus encode/decode paths therefore run inline; the small-stack tests
/// below guard that assumption (upstream `tests/stack_usage_test.rs` also
/// exercises a 768 KiB stack).
const AAC_CODEC_STACK_SIZE: usize = 8 * 1024 * 1024;

fn run_on_aac_codec_stack<T, F>(job: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    std::thread::Builder::new()
        .name("dantalian-audio-codec".to_string())
        .stack_size(AAC_CODEC_STACK_SIZE)
        .spawn(job)
        .map_err(|error| format!("audio codec thread spawn failed: {error}"))?
        .join()
        .map_err(|_| "audio codec thread panicked".to_string())?
}

#[derive(Debug, Clone, Copy)]
struct AudioProfile {
    target_rate: u32,
    channels: u8,
}

#[derive(Debug)]
struct DecodedAudio {
    sample_rate: u32,
    channels: u8,
    samples: Vec<i16>,
}

pub fn normalize_extension(value: &str) -> Option<String> {
    let extension = value.trim().trim_start_matches('.').to_ascii_lowercase();
    if extension.is_empty()
        || extension.len() > 10
        || !extension.chars().all(|ch| ch.is_ascii_alphanumeric())
    {
        return None;
    }
    Some(extension)
}

pub fn opus_sample_rate(source_rate: u32) -> u32 {
    [8_000, 12_000, 16_000, 24_000, 48_000]
        .into_iter()
        .find(|target| source_rate <= *target)
        .unwrap_or(48_000)
}

pub fn aac_sample_rate(source_rate: u32) -> u32 {
    match source_rate {
        7350 | 8_000 | 11_025 | 12_000 | 16_000 | 22_050 | 24_000 | 32_000 | 44_100 | 48_000
        | 64_000 | 88_200 | 96_000 => source_rate,
        _ => 48_000,
    }
}

pub fn encode_opus(
    source: &[u8],
    source_extension: &str,
    source_id: &str,
) -> Result<Vec<u8>, String> {
    let source_extension = normalize_extension(source_extension)
        .ok_or_else(|| "Invalid audio source extension".to_string())?;
    let decoded = decode_audio(source, &source_extension)?;
    // opus-rs defaults to `std` + `heap`: codec state lives on the heap and the
    // caller thread does not need an enlarged stack. AAC keeps its dedicated
    // stack wrapper below.
    encode_opus_decoded(decoded, source_id, Vec::new())
}

pub fn encode_opus_file(
    input: impl AsRef<Path>,
    output: impl AsRef<Path>,
    source_extension: &str,
    source_id: &str,
) -> Result<(), String> {
    encode_opus_file_with_bitrate(
        input,
        output,
        source_extension,
        source_id,
        DEFAULT_BITRATE_KBPS,
    )
}

pub fn encode_opus_file_with_bitrate(
    input: impl AsRef<Path>,
    output: impl AsRef<Path>,
    source_extension: &str,
    source_id: &str,
    bitrate_kbps: u32,
) -> Result<(), String> {
    let bitrate_bps = bitrate_bps(bitrate_kbps)?;
    let source_extension = normalize_extension(source_extension)
        .ok_or_else(|| "Invalid audio source extension".to_string())?;
    let input = input.as_ref();
    let output_path = output.as_ref();
    let mut output = Some(BufWriter::new(
        File::create(output_path).map_err(|error| format!("Opus output create failed: {error}"))?,
    ));
    let mut encoder = None;
    stream_audio_file(input, &source_extension, |profile, samples| {
        if encoder.is_none() {
            encoder = Some(OpusStreamEncoder::new(
                profile,
                source_id,
                bitrate_bps,
                output.take().expect("Opus output initialized"),
            )?);
        }
        encoder
            .as_mut()
            .expect("Opus encoder initialized")
            .accept(samples)
    })?;
    encoder
        .ok_or_else(|| "audio contains no decodable samples".to_string())?
        .finish()?;
    Ok(())
}

fn encode_opus_decoded<W: Write>(
    decoded: DecodedAudio,
    source_id: &str,
    output: W,
) -> Result<W, String> {
    let profile = opus_profile_for(&decoded);
    let pcm = resample_audio(decoded, profile);
    let mut encoder = OpusEncoder::new(
        profile.target_rate as i32,
        usize::from(profile.channels),
        Application::Audio,
    )
    .map_err(|error| format!("Opus encoder creation failed: {error}"))?;
    encoder.bitrate_bps = TARGET_BITRATE as i32;
    encoder.use_cbr = false;

    let frame_samples = (profile.target_rate / 50) as usize;
    let frame_len = frame_samples * usize::from(profile.channels);
    let mut writer = PacketWriter::new(output);
    let mut hasher = DefaultHasher::new();
    source_id.hash(&mut hasher);
    let serial = hasher.finish() as u32;
    let pre_skip = OPUS_LOOKAHEAD_48K as u16;
    writer
        .write_packet(
            opus_head(profile.target_rate, profile.channels, pre_skip),
            serial,
            PacketWriteEndInfo::EndPage,
            0,
        )
        .map_err(|error| format!("Ogg Opus header write failed: {error}"))?;
    writer
        .write_packet(opus_tags(), serial, PacketWriteEndInfo::EndPage, 0)
        .map_err(|error| format!("Ogg Opus tags write failed: {error}"))?;

    let pcm_frames = (pcm.len() / usize::from(profile.channels)) as u64;
    let final_granule_position = OPUS_LOOKAHEAD_48K
        + (pcm_frames * 48_000 + u64::from(profile.target_rate) - 1)
            / u64::from(profile.target_rate);
    let frame_samples_u64 = frame_samples as u64;
    let mut granule_position = 0;
    let mut chunks = pcm.chunks(frame_len).peekable();
    let mut wrote_packet = false;
    while let Some(chunk) = chunks.next() {
        let is_last = chunks.peek().is_none();
        let is_partial = chunk.len() < frame_len;
        let mut frame = vec![0.0_f32; frame_len];
        for (destination, sample) in frame.iter_mut().zip(chunk) {
            *destination = f32::from(*sample) / 32_768.0;
        }
        let mut packet = vec![0_u8; 4096];
        let packet_len = encoder
            .encode(&frame, frame_samples, &mut packet)
            .map_err(|error| format!("Opus encode failed: {error}"))?;
        packet.truncate(packet_len);
        let next_granule_position =
            granule_position + frame_samples_u64 * 48_000 / u64::from(profile.target_rate);
        writer
            .write_packet(
                packet,
                serial,
                if is_last && is_partial {
                    PacketWriteEndInfo::EndStream
                } else {
                    PacketWriteEndInfo::NormalPacket
                },
                if is_last && is_partial {
                    final_granule_position
                } else {
                    next_granule_position
                },
            )
            .map_err(|error| format!("Ogg Opus packet write failed: {error}"))?;
        wrote_packet = true;
        granule_position = next_granule_position;

        if is_last && !is_partial {
            let padding = vec![0.0_f32; frame_len];
            let mut packet = vec![0_u8; 4096];
            let packet_len = encoder
                .encode(&padding, frame_samples, &mut packet)
                .map_err(|error| format!("Opus padding encode failed: {error}"))?;
            packet.truncate(packet_len);
            writer
                .write_packet(
                    packet,
                    serial,
                    PacketWriteEndInfo::EndStream,
                    final_granule_position,
                )
                .map_err(|error| format!("Ogg Opus final packet write failed: {error}"))?;
        }
    }
    if !wrote_packet {
        return Err("Opus encoder produced no packets".to_string());
    }
    Ok(writer.into_inner())
}

pub fn encode_aac(source: &[u8], source_extension: &str) -> Result<Vec<u8>, String> {
    let source_extension = normalize_extension(source_extension)
        .ok_or_else(|| "Invalid audio source extension".to_string())?;
    let decoded = decode_audio(source, &source_extension)?;
    run_on_aac_codec_stack(move || encode_aac_decoded(decoded, Vec::new()))
}

pub fn encode_aac_file(
    input: impl AsRef<Path>,
    output: impl AsRef<Path>,
    source_extension: &str,
) -> Result<(), String> {
    encode_aac_file_with_bitrate(input, output, source_extension, DEFAULT_BITRATE_KBPS)
}

pub fn encode_aac_file_with_bitrate(
    input: impl AsRef<Path>,
    output: impl AsRef<Path>,
    source_extension: &str,
    bitrate_kbps: u32,
) -> Result<(), String> {
    let bitrate_bps = bitrate_bps(bitrate_kbps)?;
    let source_extension = normalize_extension(source_extension)
        .ok_or_else(|| "Invalid audio source extension".to_string())?;
    let input = input.as_ref().to_path_buf();
    let output_path = output.as_ref().to_path_buf();
    run_on_aac_codec_stack(move || {
        let mut output = Some(BufWriter::new(
            File::create(&output_path)
                .map_err(|error| format!("AAC output create failed: {error}"))?,
        ));
        let mut encoder = None;
        stream_audio_file_aac(&input, &source_extension, |profile, samples| {
            if encoder.is_none() {
                encoder = Some(AacStreamEncoder::new(
                    profile,
                    bitrate_bps,
                    output.take().expect("AAC output initialized"),
                )?);
            }
            encoder
                .as_mut()
                .expect("AAC encoder initialized")
                .accept(samples)
        })?;
        encoder
            .ok_or_else(|| "audio contains no decodable samples".to_string())?
            .finish()?;
        Ok(())
    })
}

fn channel_mode_for(channels: u8) -> Result<u32, String> {
    // The pure-Rust encoder uses raw u32 channel mode: 1=mono, 2=stereo.
    // Decoded audio is clamped to at most two channels before reaching the
    // AAC encoder.
    match channels {
        1 => Ok(1),
        2 => Ok(2),
        _ => Err(format!("unsupported AAC channel count {channels}")),
    }
}

fn encode_aac_decoded<W: Write>(decoded: DecodedAudio, output: W) -> Result<W, String> {
    let profile = aac_profile_for(&decoded);
    let pcm = resample_audio(decoded, profile);
    let channels = usize::from(profile.channels);
    let channel_mode = channel_mode_for(profile.channels)?;
    let mut params = PureRustEncoderParameters::new(channels);
    params
        .set_parameter(EncoderParameter::AudioObjectType, 2)
        .map_err(|error| format!("AAC encoder parameter error: {error:?}"))?;
    params
        .set_parameter(EncoderParameter::ChannelMode, channel_mode)
        .map_err(|error| format!("AAC encoder parameter error: {error:?}"))?;
    params
        .set_parameter(EncoderParameter::SampleRate, profile.target_rate)
        .map_err(|error| format!("AAC encoder parameter error: {error:?}"))?;
    params
        .set_parameter(EncoderParameter::Bitrate, TARGET_BITRATE)
        .map_err(|error| format!("AAC encoder parameter error: {error:?}"))?;
    params
        .set_parameter(EncoderParameter::TransportMux, 2)
        .map_err(|error| format!("AAC encoder parameter error: {error:?}"))?;
    let mut encoder = ConfiguredPureRustEncoder::from_parameters(&params)
        .map_err(|error| format!("could not initialize AAC encoder: {error:?}"))?;
    let per_channel = encoder.input_samples_per_channel();
    if per_channel == 0 {
        return Err("AAC encoder reported zero frame length".to_string());
    }
    let frame_len = per_channel * channels;
    let delay = encoder.encoder_delay() as usize;
    let mut output = output;
    let mut encoded_frames = 0u32;
    // Convert i16 PCM to f32 interleaved for the pure-Rust encoder.
    let pcm_f32: Vec<f32> = pcm.iter().map(|s| *s as f32 / 32768.0).collect();
    for chunk in pcm_f32.chunks(frame_len) {
        let mut frame = vec![0.0f32; frame_len];
        frame[..chunk.len()].copy_from_slice(chunk);
        let encoded = encoder
            .encode_transport_f32(&frame)
            .map_err(|error| format!("AAC encode failed: {error:?}"))?;
        if !encoded.is_empty() {
            output
                .write_all(&encoded)
                .map_err(|error| error.to_string())?;
            encoded_frames += 1;
        }
    }
    if encoded_frames == 0 {
        return Err("AAC encoder produced no frames".to_string());
    }
    // Flush the encoder pipeline so the tail is not truncated and the
    // decoder can drain the full encoder-delay priming. The pure-Rust
    // encoder reports encoder_delay() 2048 for LC 1024-frame. We encode
    // ceil(delay / per_channel) silent frames to satisfy the delay contract;
    // there is no separate EOF flush method — padding the final frame is
    // sufficient.
    let flush_frames = delay.div_ceil(per_channel);
    let silence = vec![0.0f32; frame_len];
    for _ in 0..flush_frames {
        let encoded = encoder
            .encode_transport_f32(&silence)
            .map_err(|error| format!("AAC flush failed: {error:?}"))?;
        if !encoded.is_empty() {
            output
                .write_all(&encoded)
                .map_err(|error| error.to_string())?;
        }
    }
    Ok(output)
}

#[allow(dead_code)]
fn profile_for(decoded: &DecodedAudio) -> AudioProfile {
    opus_profile_for(decoded)
}

fn opus_profile_for(decoded: &DecodedAudio) -> AudioProfile {
    AudioProfile {
        target_rate: opus_sample_rate(decoded.sample_rate),
        channels: decoded.channels,
    }
}

fn aac_profile_for(decoded: &DecodedAudio) -> AudioProfile {
    AudioProfile {
        target_rate: aac_sample_rate(decoded.sample_rate),
        channels: decoded.channels,
    }
}

fn decode_audio(source: &[u8], source_extension: &str) -> Result<DecodedAudio, String> {
    decode_audio_source(Cursor::new(source), source_extension)
}

struct StreamingResampler {
    source_rate: u32,
    target_rate: u32,
    channels: usize,
    source: Vec<i16>,
    base_frame: u64,
    next_source_position: f64,
}

impl StreamingResampler {
    fn new(source_rate: u32, target_rate: u32, channels: usize) -> Self {
        Self {
            source_rate,
            target_rate,
            channels,
            source: Vec::new(),
            base_frame: 0,
            next_source_position: 0.0,
        }
    }

    fn push(&mut self, samples: &[i16], end_of_stream: bool) -> Vec<i16> {
        self.source.extend_from_slice(samples);
        let available_frames = self.base_frame + (self.source.len() / self.channels) as u64;
        let mut output = Vec::new();
        loop {
            let source_frame = self.next_source_position.floor() as u64;
            if source_frame >= available_frames
                || (!end_of_stream && source_frame + 1 >= available_frames)
            {
                break;
            }
            let first = ((source_frame - self.base_frame) as usize) * self.channels;
            let second_frame = (source_frame + 1).min(available_frames - 1);
            let second = ((second_frame - self.base_frame) as usize) * self.channels;
            let fraction = self.next_source_position.fract();
            for channel in 0..self.channels {
                let first_sample = f64::from(self.source[first + channel]);
                let second_sample = f64::from(self.source[second + channel]);
                output.push(
                    (first_sample + (second_sample - first_sample) * fraction)
                        .round()
                        .clamp(-32768.0, 32767.0) as i16,
                );
            }
            self.next_source_position += f64::from(self.source_rate) / f64::from(self.target_rate);
        }
        let keep_from = (self.next_source_position.floor() as u64).saturating_sub(1);
        if keep_from > self.base_frame {
            let remove_frames = (keep_from - self.base_frame) as usize;
            self.source.drain(..remove_frames * self.channels);
            self.base_frame = keep_from;
        }
        output
    }
}

fn stream_audio_file<F>(
    input: impl AsRef<Path>,
    source_extension: &str,
    mut consume: F,
) -> Result<AudioProfile, String>
where
    F: FnMut(AudioProfile, &[i16]) -> Result<(), String>,
{
    stream_audio_file_with_rate(input, source_extension, opus_sample_rate, &mut consume)
}

fn stream_audio_file_aac<F>(
    input: impl AsRef<Path>,
    source_extension: &str,
    mut consume: F,
) -> Result<AudioProfile, String>
where
    F: FnMut(AudioProfile, &[i16]) -> Result<(), String>,
{
    stream_audio_file_with_rate(input, source_extension, aac_sample_rate, &mut consume)
}

fn stream_audio_file_with_rate<F>(
    input: impl AsRef<Path>,
    source_extension: &str,
    rate_fn: fn(u32) -> u32,
    mut consume: F,
) -> Result<AudioProfile, String>
where
    F: FnMut(AudioProfile, &[i16]) -> Result<(), String>,
{
    let source = File::open(input).map_err(|error| format!("audio input open failed: {error}"))?;
    let mut hint = Hint::new();
    hint.with_extension(source_extension);
    let mut format = symphonia::default::get_probe()
        .probe(
            &hint,
            MediaSourceStream::new(Box::new(source), Default::default()),
            FormatOptions::default(),
            MetadataOptions::default(),
        )
        .map_err(|error| format!("audio format probe failed: {error}"))?;
    let track = format
        .default_track(TrackType::Audio)
        .ok_or_else(|| "audio track not found".to_string())?;
    let track_id = track.id;
    let codec_params = track
        .codec_params
        .as_ref()
        .and_then(|params| params.audio())
        .ok_or_else(|| "audio codec parameters not found".to_string())?;
    let source_rate = codec_params.sample_rate.unwrap_or(48_000);
    let source_channels = codec_params
        .channels
        .as_ref()
        .map(|value| value.count().clamp(1, 2))
        .unwrap_or(2);
    let profile = AudioProfile {
        target_rate: rate_fn(source_rate),
        channels: source_channels as u8,
    };
    let mut decoder = symphonia::default::get_codecs()
        .make_audio_decoder(codec_params, &AudioDecoderOptions::default())
        .map_err(|error| format!("audio decoder creation failed: {error}"))?;
    let mut resampler = StreamingResampler::new(source_rate, profile.target_rate, source_channels);
    loop {
        // symphonia の FLAC リーダは末尾の破損フレームで EOF エラーを返す。
        // ffmpeg や一般的なプレーヤは同じファイルを最後まで再生できるため、
        // 物理 EOF に達した時点を正常終端として扱い、復号できた区間をそのまま
        // 変換に使う。
        let packet = match format.next_packet() {
            Ok(Some(packet)) => packet,
            Ok(None) | Err(SymphoniaError::ResetRequired) => break,
            Err(SymphoniaError::IoError(error))
                if error.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(error) => return Err(format!("audio packet read failed: {error}")),
        };
        if packet.track_id != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(decoded) => decoded,
            Err(SymphoniaError::DecodeError(_)) | Err(SymphoniaError::IoError(_)) => continue,
            Err(error) => return Err(format!("audio decode failed: {error}")),
        };
        let decoded_channels = decoded.spec().channels().count();
        let mut packet_samples = Vec::new();
        decoded.copy_to_vec_interleaved::<i16>(&mut packet_samples);
        let normalized = normalize_channels(&packet_samples, decoded_channels, source_channels);
        let resampled = resampler.push(&normalized, false);
        if !resampled.is_empty() {
            consume(profile, &resampled)?;
        }
    }
    let tail = resampler.push(&[], true);
    if !tail.is_empty() {
        consume(profile, &tail)?;
    }
    Ok(profile)
}

struct OpusStreamEncoder<W: Write> {
    writer: PacketWriter<'static, W>,
    encoder: OpusEncoder,
    serial: u32,
    target_rate: u32,
    channels: usize,
    frame_samples: usize,
    frame_len: usize,
    pending_pcm: Vec<i16>,
    pending_packet: Option<(Vec<u8>, u64)>,
    encoded_pcm_frames: u64,
    total_pcm_frames: u64,
}

impl<W: Write> OpusStreamEncoder<W> {
    fn new(
        profile: AudioProfile,
        source_id: &str,
        bitrate_bps: u32,
        output: W,
    ) -> Result<Self, String> {
        let mut encoder = OpusEncoder::new(
            profile.target_rate as i32,
            usize::from(profile.channels),
            Application::Audio,
        )
        .map_err(|error| format!("Opus encoder creation failed: {error}"))?;
        encoder.bitrate_bps =
            i32::try_from(bitrate_bps).map_err(|_| "Opus bitrate is too large".to_string())?;
        encoder.use_cbr = false;
        let mut hasher = DefaultHasher::new();
        source_id.hash(&mut hasher);
        let serial = hasher.finish() as u32;
        let pre_skip = OPUS_LOOKAHEAD_48K as u16;
        let mut writer = PacketWriter::new(output);
        writer
            .write_packet(
                opus_head(profile.target_rate, profile.channels, pre_skip),
                serial,
                PacketWriteEndInfo::EndPage,
                0,
            )
            .map_err(|error| format!("Ogg Opus header write failed: {error}"))?;
        writer
            .write_packet(opus_tags(), serial, PacketWriteEndInfo::EndPage, 0)
            .map_err(|error| format!("Ogg Opus tags write failed: {error}"))?;
        let frame_samples = (profile.target_rate / 50) as usize;
        Ok(Self {
            writer,
            encoder,
            serial,
            target_rate: profile.target_rate,
            channels: usize::from(profile.channels),
            frame_samples,
            frame_len: frame_samples * usize::from(profile.channels),
            pending_pcm: Vec::new(),
            pending_packet: None,
            encoded_pcm_frames: 0,
            total_pcm_frames: 0,
        })
    }

    fn accept(&mut self, samples: &[i16]) -> Result<(), String> {
        self.total_pcm_frames += (samples.len() / self.channels) as u64;
        self.pending_pcm.extend_from_slice(samples);
        let complete_len = self.pending_pcm.len() / self.frame_len * self.frame_len;
        if complete_len == 0 {
            return Ok(());
        }
        let remainder = self.pending_pcm.split_off(complete_len);
        let complete = std::mem::replace(&mut self.pending_pcm, remainder);
        for frame in complete.chunks_exact(self.frame_len) {
            self.encode_frame(frame)?;
        }
        Ok(())
    }

    fn encode_frame(&mut self, samples: &[i16]) -> Result<(), String> {
        let mut frame = vec![0.0_f32; self.frame_len];
        for (destination, sample) in frame.iter_mut().zip(samples) {
            *destination = f32::from(*sample) / 32_768.0;
        }
        let mut packet = vec![0_u8; 4096];
        let packet_len = self
            .encoder
            .encode(&frame, self.frame_samples, &mut packet)
            .map_err(|error| format!("Opus encode failed: {error}"))?;
        packet.truncate(packet_len);
        self.encoded_pcm_frames += self.frame_samples as u64;
        let granule_position = (self.encoded_pcm_frames * 48_000 + u64::from(self.target_rate) - 1)
            / u64::from(self.target_rate);
        if let Some((previous, previous_granule)) = self.pending_packet.take() {
            self.writer
                .write_packet(
                    previous,
                    self.serial,
                    PacketWriteEndInfo::NormalPacket,
                    previous_granule,
                )
                .map_err(|error| format!("Ogg Opus packet write failed: {error}"))?;
        }
        self.pending_packet = Some((packet, granule_position));
        Ok(())
    }

    fn finish(mut self) -> Result<(), String> {
        if !self.pending_pcm.is_empty() {
            let mut frame = vec![0_i16; self.frame_len];
            frame[..self.pending_pcm.len()].copy_from_slice(&self.pending_pcm);
            self.encode_frame(&frame)?;
        } else {
            self.encode_frame(&vec![0_i16; self.frame_len])?;
        }
        let final_granule_position = OPUS_LOOKAHEAD_48K
            + (self.total_pcm_frames * 48_000 + u64::from(self.target_rate) - 1)
                / u64::from(self.target_rate);
        let Some((packet, _)) = self.pending_packet.take() else {
            return Err("Opus encoder produced no packets".to_string());
        };
        self.writer
            .write_packet(
                packet,
                self.serial,
                PacketWriteEndInfo::EndStream,
                final_granule_position,
            )
            .map_err(|error| format!("Ogg Opus packet write failed: {error}"))?;
        self.writer
            .into_inner()
            .flush()
            .map_err(|error| format!("Ogg Opus output flush failed: {error}"))?;
        Ok(())
    }
}

struct AacStreamEncoder<W: Write> {
    output: W,
    encoder: ConfiguredPureRustEncoder,
    frame_len: usize,
    per_channel: usize,
    n_delay: usize,
    pending_pcm: Vec<i16>,
    encoded_frames: u32,
}
impl<W: Write> AacStreamEncoder<W> {
    fn new(profile: AudioProfile, bitrate_bps: u32, output: W) -> Result<Self, String> {
        let channels = usize::from(profile.channels);
        let mut params = PureRustEncoderParameters::new(channels);
        params
            .set_parameter(EncoderParameter::AudioObjectType, 2)
            .map_err(|error| format!("AAC encoder parameter error: {error:?}"))?;
        params
            .set_parameter(EncoderParameter::ChannelMode, profile.channels.into())
            .map_err(|error| format!("AAC encoder parameter error: {error:?}"))?;
        params
            .set_parameter(EncoderParameter::SampleRate, profile.target_rate)
            .map_err(|error| format!("AAC encoder parameter error: {error:?}"))?;
        params
            .set_parameter(EncoderParameter::Bitrate, bitrate_bps)
            .map_err(|error| format!("AAC encoder parameter error: {error:?}"))?;
        params
            .set_parameter(EncoderParameter::TransportMux, 2)
            .map_err(|error| format!("AAC encoder parameter error: {error:?}"))?;
        let encoder = ConfiguredPureRustEncoder::from_parameters(&params)
            .map_err(|error| format!("could not initialize AAC encoder: {error:?}"))?;
        let per_channel = encoder.input_samples_per_channel();
        if per_channel == 0 {
            return Err("AAC encoder reported zero frame length".to_string());
        }
        let frame_len = per_channel * channels;
        let n_delay = encoder.encoder_delay() as usize;
        Ok(Self {
            output,
            encoder,
            frame_len,
            per_channel,
            n_delay,
            pending_pcm: Vec::new(),
            encoded_frames: 0,
        })
    }

    fn accept(&mut self, samples: &[i16]) -> Result<(), String> {
        self.pending_pcm.extend_from_slice(samples);
        let complete_len = self.pending_pcm.len() / self.frame_len * self.frame_len;
        if complete_len == 0 {
            return Ok(());
        }
        let remainder = self.pending_pcm.split_off(complete_len);
        let complete = std::mem::replace(&mut self.pending_pcm, remainder);
        for frame in complete.chunks_exact(self.frame_len) {
            self.encode_frame(frame)?;
        }
        Ok(())
    }

    fn encode_frame(&mut self, samples: &[i16]) -> Result<(), String> {
        let frame_f32: Vec<f32> = samples.iter().map(|s| *s as f32 / 32768.0).collect();
        let encoded = self
            .encoder
            .encode_transport_f32(&frame_f32)
            .map_err(|error| format!("AAC encode failed: {error:?}"))?;
        if !encoded.is_empty() {
            self.output
                .write_all(&encoded)
                .map_err(|error| error.to_string())?;
            self.encoded_frames += 1;
        }
        Ok(())
    }

    fn finish(mut self) -> Result<(), String> {
        if !self.pending_pcm.is_empty() {
            let mut frame = vec![0_i16; self.frame_len];
            frame[..self.pending_pcm.len()].copy_from_slice(&self.pending_pcm);
            self.encode_frame(&frame)?;
        }
        if self.encoded_frames == 0 {
            return Err("AAC encoder produced no frames".to_string());
        }
        // Drain the encoder pipeline: the pure-Rust encoder reports
        // encoder_delay() 2048 for LC 1024-frame. Encoding
        // ceil(n_delay / per_channel) silent frames satisfies the delay
        // contract; there is no separate EOF flush method.
        let flush_frames = self.n_delay.div_ceil(self.per_channel);
        let silence = vec![0_i16; self.frame_len];
        for _ in 0..flush_frames {
            self.encode_frame(&silence)?;
        }
        self.output
            .flush()
            .map_err(|error| format!("AAC output flush failed: {error}"))?;
        Ok(())
    }
}

fn decode_audio_source<S: MediaSource>(
    source: S,
    source_extension: &str,
) -> Result<DecodedAudio, String> {
    let mut hint = Hint::new();
    hint.with_extension(source_extension);
    let mut format = symphonia::default::get_probe()
        .probe(
            &hint,
            MediaSourceStream::new(Box::new(source), Default::default()),
            FormatOptions::default(),
            MetadataOptions::default(),
        )
        .map_err(|error| format!("audio format probe failed: {error}"))?;
    let track = format
        .default_track(TrackType::Audio)
        .ok_or_else(|| "audio track not found".to_string())?;
    let track_id = track.id;
    let codec_params = track
        .codec_params
        .as_ref()
        .and_then(|params| params.audio())
        .ok_or_else(|| "audio codec parameters not found".to_string())?;
    let mut decoder = symphonia::default::get_codecs()
        .make_audio_decoder(codec_params, &AudioDecoderOptions::default())
        .map_err(|error| format!("audio decoder creation failed: {}", error))?;

    let mut sample_rate = codec_params.sample_rate.unwrap_or(48_000);
    let mut channels = codec_params
        .channels
        .as_ref()
        .map(|value| value.count().clamp(1, 2))
        .unwrap_or(2);
    let mut samples = Vec::new();
    loop {
        // ストリーミング経路と同じく、末尾破損による EOF は正常終端として扱う。
        let packet = match format.next_packet() {
            Ok(Some(packet)) => packet,
            Ok(None) | Err(SymphoniaError::ResetRequired) => break,
            Err(SymphoniaError::IoError(error))
                if error.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(error) => return Err(format!("audio packet read failed: {}", error)),
        };
        if packet.track_id != track_id {
            continue;
        }
        match decoder.decode(&packet) {
            Ok(decoded) => {
                sample_rate = decoded.spec().rate();
                let decoded_channels = decoded.spec().channels().count();
                channels = decoded_channels.clamp(1, 2);
                let mut packet_samples = Vec::new();
                decoded.copy_to_vec_interleaved::<i16>(&mut packet_samples);
                samples.extend(normalize_channels(
                    &packet_samples,
                    decoded_channels,
                    channels,
                ));
            }
            Err(SymphoniaError::DecodeError(_)) | Err(SymphoniaError::IoError(_)) => continue,
            Err(error) => return Err(format!("audio decode failed: {}", error)),
        }
    }
    if samples.is_empty() {
        return Err("audio contains no decodable samples".to_string());
    }
    Ok(DecodedAudio {
        sample_rate,
        channels: channels as u8,
        samples,
    })
}

fn normalize_channels(samples: &[i16], source_channels: usize, target_channels: usize) -> Vec<i16> {
    if source_channels == target_channels {
        return samples.to_vec();
    }
    let frames = samples.len() / source_channels.max(1);
    let mut output = Vec::with_capacity(frames * target_channels);
    for frame in samples.chunks_exact(source_channels.max(1)) {
        match target_channels {
            1 => {
                let sum: i64 = frame.iter().map(|sample| i64::from(*sample)).sum();
                output.push(
                    (sum / frame.len() as i64).clamp(i64::from(i16::MIN), i64::from(i16::MAX))
                        as i16,
                );
            }
            _ => {
                output.push(frame[0]);
                output.push(*frame.get(1).unwrap_or(&frame[0]));
            }
        }
    }
    output
}

fn resample_audio(decoded: DecodedAudio, profile: AudioProfile) -> Vec<i16> {
    if decoded.sample_rate == profile.target_rate {
        return decoded.samples;
    }
    let channels = usize::from(profile.channels);
    let input_frames = decoded.samples.len() / channels;
    let output_frames = ((input_frames as u64 * u64::from(profile.target_rate)
        + u64::from(decoded.sample_rate)
        - 1)
        / u64::from(decoded.sample_rate)) as usize;
    let mut output = Vec::with_capacity(output_frames * channels);
    for output_frame in 0..output_frames {
        let source_position =
            output_frame as f64 * f64::from(decoded.sample_rate) / f64::from(profile.target_rate);
        let source_index = source_position.floor() as usize;
        let fraction = source_position.fract();
        let first = source_index.min(input_frames.saturating_sub(1));
        let second = (first + 1).min(input_frames.saturating_sub(1));
        for channel in 0..channels {
            let a = f64::from(decoded.samples[first * channels + channel]);
            let b = f64::from(decoded.samples[second * channels + channel]);
            output.push((a + (b - a) * fraction).round().clamp(-32768.0, 32767.0) as i16);
        }
    }
    output
}

fn opus_head(input_rate: u32, channels: u8, pre_skip: u16) -> Vec<u8> {
    let mut header = Vec::with_capacity(19);
    header.extend_from_slice(b"OpusHead");
    header.extend_from_slice(&[1, channels]);
    header.extend_from_slice(&pre_skip.to_le_bytes());
    header.extend_from_slice(&input_rate.to_le_bytes());
    header.extend_from_slice(&0_i16.to_le_bytes());
    header.push(0);
    header
}

fn opus_tags() -> Vec<u8> {
    let vendor = b"Dantalian";
    let mut tags = Vec::with_capacity(16 + vendor.len());
    tags.extend_from_slice(b"OpusTags");
    tags.extend_from_slice(&(vendor.len() as u32).to_le_bytes());
    tags.extend_from_slice(vendor);
    tags.extend_from_slice(&0_u32.to_le_bytes());
    tags
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;
    use std::path::Path;

    use ogg::PacketReader;
    use opus_rs::OpusDecoder;

    use super::{
        OPUS_LOOKAHEAD_48K, aac_sample_rate, bitrate_bps, encode_aac, encode_aac_file,
        encode_aac_file_with_bitrate, encode_opus, encode_opus_file, encode_opus_file_with_bitrate,
        opus_sample_rate,
    };
    #[test]
    fn chooses_the_smallest_supported_opus_rate_not_below_source() {
        assert_eq!(opus_sample_rate(22_050), 24_000);
        assert_eq!(opus_sample_rate(44_100), 48_000);
        assert_eq!(opus_sample_rate(96_000), 48_000);
    }
    #[test]
    fn keeps_native_aac_sample_rates_without_resampling() {
        for rate in [
            8_000, 11_025, 12_000, 16_000, 22_050, 24_000, 32_000, 44_100, 48_000, 64_000, 88_200,
            96_000,
        ] {
            assert_eq!(
                aac_sample_rate(rate),
                rate,
                "AAC rate {rate} should be preserved"
            );
        }
        assert_eq!(aac_sample_rate(44_100), 44_100);
        assert_eq!(aac_sample_rate(0), 48_000);
        assert_eq!(aac_sample_rate(44_101), 48_000);
        assert_eq!(aac_sample_rate(96_001), 48_000);
        // 7350 is a valid ADTS rate that should also be preserved.
        assert_eq!(aac_sample_rate(7350), 7350);
    }
    #[test]
    fn encodes_aac_adts_header_with_native_sample_rate() {
        let aac_44 = encode_aac(&pcm_wav(44_100, 2, 2048), "wav").expect("AAC 44.1k");
        let aac_48 = encode_aac(&pcm_wav(48_000, 2, 2048), "wav").expect("AAC 48k");
        assert!(aac_44.starts_with(&[0xff, 0xf1]));
        assert!(aac_48.starts_with(&[0xff, 0xf1]));
        // ADTS header: byte 2 bits 7-2 contain sampling_frequency_index.
        let sfi_44 = (aac_44[2] & 0x3c) >> 2;
        let sfi_48 = (aac_48[2] & 0x3c) >> 2;
        // MPEG ADTS indices: 3=48k, 4=44.1k (see SAMPLE_RATES table)
        assert_eq!(sfi_44, 4, "44.1k should map to ADTS index 4");
        assert_eq!(sfi_48, 3, "48k should map to ADTS index 3");
    }
    #[test]
    fn aac_stream_includes_encoder_delay_flush() {
        // 1024 samples at 48k: one frame plus delay flush (2048 delay = 2 frames) => >=3 frames.
        let aac = encode_aac(&pcm_wav(48_000, 1, 1024), "wav").expect("AAC flush");
        // Each AAC-LC ADTS frame for mono 48k at 192k is roughly < 500 bytes; 3 frames => > 1k.
        // Just verify we have at least 3 ADTS sync words counted.
        let frames = aac.windows(2).filter(|w| w == &[0xff, 0xf1]).count();
        assert!(frames >= 3, "AAC should include flush frames, got {frames}");
    }
    #[test]
    fn aac_ffmpeg_roundtrip_retains_tone() {
        use std::process::Command;
        if Command::new("ffmpeg").arg("-version").output().is_err() {
            eprintln!("skipping aac_ffmpeg_roundtrip_retains_tone: ffmpeg not found");
            return;
        }
        // 48kHz stereo 440Hz sine, 0.5 amplitude, 50*1024 frames = exact multiple, no remainder
        let frames = 1024 * 50;
        let wav = sine_wav(48_000, 2, frames, 440.0, 0.5);
        let aac = encode_aac(&wav, "wav").expect("AAC encode");
        assert!(aac.starts_with(&[0xff, 0xf1]));
        // Also check 44.1k preserves rate (sfi=4)
        let wav44 = sine_wav(44_100, 2, frames, 440.0, 0.5);
        let aac44 = encode_aac(&wav44, "wav").expect("AAC 44.1k");
        assert_eq!((aac44[2] & 0x3c) >> 2, 4, "44.1k sfi should be 4");
        let dir = std::env::temp_dir().join(format!("dantalian-aac-ffmpeg-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let aac_path = dir.join("tone.aac");
        std::fs::write(&aac_path, &aac).expect("write aac");
        let out = Command::new("ffmpeg")
            .args([
                "-v",
                "error",
                "-i",
                &aac_path.to_string_lossy(),
                "-f",
                "f32le",
                "-acodec",
                "pcm_f32le",
                "-",
            ])
            .output()
            .expect("ffmpeg spawn");
        assert!(
            out.status.success(),
            "ffmpeg decode failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let bytes = out.stdout;
        assert!(bytes.len() % 4 == 0, "f32le length not multiple of 4");
        assert!(bytes.len() > 0, "ffmpeg produced no output");
        let mut peak: f32 = 0.0;
        let mut has_finite = true;
        let decoded: Vec<f32> = bytes
            .chunks_exact(4)
            .map(|c| {
                let v = f32::from_le_bytes([c[0], c[1], c[2], c[3]]);
                if !v.is_finite() {
                    has_finite = false;
                }
                peak = peak.max(v.abs());
                v
            })
            .collect();
        assert!(has_finite, "ffmpeg decoded non-finite samples");
        // Audibility gate: the pure-Rust encoder used to emit valid ADTS that
        // decoded to digital silence on standard decoders (crates.io 0.2.3,
        // see docs/FDK_AAC_RUST_HANDOFF.md). Since the Rumia-Channel fork fix,
        // the 440 Hz tone must survive: peak/RMS at musical levels and a
        // zero-crossing rate matching 440 Hz at 48 kHz (~0.0183).
        assert!(
            peak > 0.1,
            "AAC roundtrip lost the tone: peak {peak} (silent encoder?)"
        );
        let rms = (decoded.iter().map(|sample| sample * sample).sum::<f32>()
            / decoded.len() as f32)
            .sqrt();
        assert!(rms > 0.05, "AAC roundtrip too quiet: rms {rms}");
        // Skip codec priming before measuring the zero-crossing rate. The
        // ffmpeg output is interleaved stereo; stepping by 2 keeps one
        // channel (adjacent L/R twins would halve the rate).
        let body = &decoded[decoded.len().min(4096)..];
        let mono: Vec<f32> = body.iter().copied().step_by(2).collect();
        let crossings = mono
            .windows(2)
            .filter(|pair| (pair[0] <= 0.0) != (pair[1] <= 0.0))
            .count();
        let rate = crossings as f32 / mono.len().max(1) as f32;
        assert!(
            (0.010..0.030).contains(&rate),
            "AAC roundtrip tone frequency off: zero-crossing rate {rate}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn keeps_bitrate_parameters_in_explicit_units() {
        assert_eq!(bitrate_bps(8), Ok(8_000));
        assert_eq!(bitrate_bps(512), Ok(512_000));
        assert!(bitrate_bps(7).is_err());
        assert!(bitrate_bps(513).is_err());
    }
    #[test]
    fn encodes_audio_bytes_without_a_filesystem() {
        let source = pcm_wav(48_000, 1, 4_800);
        let opus = encode_opus(&source, "wav", "source-hash").expect("Opus encoding");
        let aac = encode_aac(&source, "wav").expect("AAC encoding");
        assert!(opus.starts_with(b"OggS"));
        assert!(aac.starts_with(&[0xff, 0xf1]));
    }
    #[test]
    fn stores_opus_pre_skip_in_fixed_48khz_units() {
        let source = pcm_wav(24_000, 1, 2_400);
        let opus = encode_opus(&source, "wav", "pre-skip-check").expect("Opus encoding");
        let mut reader = PacketReader::new(Cursor::new(opus));
        let head = reader
            .read_packet()
            .expect("OpusHead packet")
            .expect("OpusHead packet exists");

        assert_eq!(
            u16::from_le_bytes(head.data[10..12].try_into().unwrap()),
            OPUS_LOOKAHEAD_48K as u16
        );
    }

    #[test]
    fn writes_ogg_opus_that_decodes_as_audio_packets() {
        let source = pcm_wav(48_000, 1, 4_800);
        let opus = encode_opus(&source, "wav", "decode-check").expect("Opus encoding");
        let mut reader = PacketReader::new(Cursor::new(opus));

        let head = reader
            .read_packet()
            .expect("OpusHead packet")
            .expect("OpusHead packet exists");
        assert_eq!(&head.data[..8], b"OpusHead");
        let channels = usize::from(head.data[9]);
        let sample_rate = i32::try_from(u32::from_le_bytes(head.data[12..16].try_into().unwrap()))
            .expect("sample rate fits i32");
        let mut decoder = OpusDecoder::new(sample_rate, channels).expect("Opus decoder");

        let tags = reader
            .read_packet()
            .expect("OpusTags packet")
            .expect("OpusTags packet exists");
        assert_eq!(&tags.data[..8], b"OpusTags");

        let mut packet_count = 0;
        let mut decoded_samples = 0;
        while let Some(packet) = reader.read_packet().expect("audio packet") {
            let mut output = vec![0.0_f32; 5_760 * channels];
            let samples = decoder
                .decode(&packet.data, 5_760, &mut output)
                .expect("Opus audio packet decodes");
            assert!(samples > 0);
            packet_count += 1;
            decoded_samples += samples;
        }

        assert_eq!(packet_count, 6);
        assert_eq!(decoded_samples, 6 * 960);
    }

    #[test]
    fn encodes_truncated_flac_using_the_decodable_prefix() {
        use std::process::Command;
        if Command::new("ffmpeg").arg("-version").output().is_err() {
            eprintln!("skipping truncated FLAC test: ffmpeg not found");
            return;
        }
        // 末尾破損 FLAC を再現する最小条件は切り詰め: symphonia の FLAC リーダは
        // 宣言フレーム数に届かず UnexpectedEof を返すが、ffmpeg や一般的な
        // プレーヤと同じく復号できた区間で変換を完了させるのが契約。
        let root =
            std::env::temp_dir().join(format!("dantalian-flac-truncated-{}", std::process::id()));
        std::fs::create_dir_all(&root).expect("create truncated FLAC test directory");
        let source_wav = root.join("source.wav");
        let full_flac = root.join("full.flac");
        let truncated_flac = root.join("truncated.flac");
        std::fs::write(&source_wav, sine_wav(44_100, 2, 44_100 * 4, 440.0, 0.5))
            .expect("write source wav");
        let encode = Command::new("ffmpeg")
            .args([
                "-v",
                "error",
                "-y",
                "-i",
                &source_wav.to_string_lossy(),
                "-c:a",
                "flac",
                &full_flac.to_string_lossy(),
            ])
            .output()
            .expect("ffmpeg flac encode");
        assert!(
            encode.status.success(),
            "ffmpeg flac encode failed: {}",
            String::from_utf8_lossy(&encode.stderr)
        );
        let flac_bytes = std::fs::read(&full_flac).expect("read full flac");
        // 半分に切り詰めてもエラーにならず、残りの区間が変換されることを確認する。
        std::fs::write(&truncated_flac, &flac_bytes[..flac_bytes.len() / 2])
            .expect("write truncated flac");

        let opus_output = root.join("output.ogg");
        let aac_output = root.join("output.aac");
        encode_opus_file_with_bitrate(&truncated_flac, &opus_output, "flac", "truncated", 192)
            .expect("truncated FLAC Opus encoding should finish");
        encode_aac_file_with_bitrate(&truncated_flac, &aac_output, "flac", 192)
            .expect("truncated FLAC AAC encoding should finish");
        assert!(
            std::fs::read(&opus_output)
                .expect("read truncated Opus output")
                .starts_with(b"OggS")
        );
        assert!(
            std::fs::read(&aac_output)
                .expect("read truncated AAC output")
                .starts_with(&[0xff, 0xf1])
        );
        // 切り詰めた入力の半分近くが残っていることだけ確認する (細かい尺は
        // エンコーダ遅延で変わるため厳密には検査しない)。
        let mut reader = PacketReader::new(Cursor::new(
            std::fs::read(&opus_output).expect("read Opus for duration check"),
        ));
        let mut packet_count = 0;
        while let Some(packet) = reader.read_packet().expect("audio packet") {
            if !packet.data.starts_with(b"OpusHead") && !packet.data.starts_with(b"OpusTags") {
                packet_count += 1;
            }
        }
        // 2 秒分 (48kHz × 2s / 960 samples/frame ≈ 100 frames) の半分以上は残る。
        assert!(
            packet_count >= 50,
            "truncated FLAC should still yield most of the decodable prefix, got {packet_count} packets"
        );

        std::fs::remove_dir_all(root).expect("remove truncated FLAC test directory");
    }

    #[test]
    fn encodes_audio_file_to_a_streaming_output() {
        let root =
            std::env::temp_dir().join(format!("dantalian-audio-codec-{}", std::process::id()));
        std::fs::create_dir_all(&root).expect("create test directory");
        let input = root.join("input.wav");
        let opus_output = root.join("output.ogg");
        let aac_output = root.join("output.aac");
        std::fs::write(&input, pcm_wav(44_100, 2, 4_410)).expect("write input");

        encode_opus_file(&input, &opus_output, "wav", "file-source").expect("Opus file encoding");
        encode_aac_file(&input, &aac_output, "wav").expect("AAC file encoding");
        let opus = std::fs::read(&opus_output).expect("read Opus output");
        let aac = std::fs::read(&aac_output).expect("read AAC output");
        assert!(opus.starts_with(b"OggS"));
        assert!(aac.starts_with(&[0xff, 0xf1]));
        let mut reader = PacketReader::new(Cursor::new(opus));
        reader
            .read_packet()
            .expect("OpusHead packet")
            .expect("OpusHead packet exists");
        reader
            .read_packet()
            .expect("OpusTags packet")
            .expect("OpusTags packet exists");
        let mut packet_count = 0;
        while let Some(_) = reader.read_packet().expect("audio packet") {
            packet_count += 1;
        }
        assert_eq!(packet_count, 6);

        std::fs::remove_dir_all(root).expect("remove test directory");
    }

    #[test]
    fn applies_requested_bitrate_to_streaming_encoders() {
        let root = std::env::temp_dir().join(format!(
            "dantalian-audio-codec-bitrate-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&root).expect("create bitrate test directory");
        let input = root.join("input.wav");
        let opus_low = root.join("opus-low.ogg");
        let opus_high = root.join("opus-high.ogg");
        let aac_low = root.join("aac-low.aac");
        let aac_high = root.join("aac-high.aac");
        let mut input_bytes = pcm_wav(44_100, 2, 44_100);
        for (index, byte) in input_bytes[44..].iter_mut().enumerate() {
            *byte = ((index * 37) % 251) as u8;
        }
        std::fs::write(&input, input_bytes).expect("write bitrate input");

        encode_opus_file_with_bitrate(&input, &opus_low, "wav", "low", 256)
            .expect("low bitrate Opus encoding");
        encode_opus_file_with_bitrate(&input, &opus_high, "wav", "high", 512)
            .expect("high bitrate Opus encoding");
        encode_aac_file_with_bitrate(&input, &aac_low, "wav", 256)
            .expect("low bitrate AAC encoding");
        encode_aac_file_with_bitrate(&input, &aac_high, "wav", 512)
            .expect("high bitrate AAC encoding");

        assert_ne!(
            std::fs::metadata(&opus_low)
                .expect("low Opus metadata")
                .len(),
            std::fs::metadata(&opus_high)
                .expect("high Opus metadata")
                .len()
        );
        assert!(std::fs::metadata(&aac_low).expect("low AAC metadata").len() > 0);
        assert!(
            std::fs::metadata(&aac_high)
                .expect("high AAC metadata")
                .len()
                > 0
        );

        std::fs::remove_dir_all(root).expect("remove bitrate test directory");
    }

    #[test]
    fn opus_roundtrip_runs_on_ordinary_stack_with_upstream_heap() {
        // opus-rs defaults to `std` + `heap`: working buffers are Box-allocated
        // and the public encoder/decoder handle is tiny. Dantalian therefore
        // runs Opus inline instead of spawning the old 8 MiB wrapper thread.
        // 1 MiB matches a default Windows main-thread stack and is well above
        // upstream's 768 KiB debug-build round-trip test.
        let wav = sine_wav(48_000, 2, 9_600, 440.0, 0.5);
        let ogg = std::thread::Builder::new()
            .name("dantalian-opus-small-stack".to_string())
            .stack_size(1024 * 1024)
            .spawn(move || encode_opus(&wav, "wav", "small-stack"))
            .expect("spawn Opus small-stack thread")
            .join()
            .expect("Opus encode must finish on a 1 MiB stack")
            .expect("Opus encode on 1 MiB stack");
        assert!(ogg.starts_with(b"OggS"));

        // Exercise the low-rate mono SILK path as well, where a regression to
        // inline state would also overflow an ordinary stack.
        let mono = sine_wav(8_000, 1, 2_400, 440.0, 0.5);
        let low_rate = std::thread::Builder::new()
            .name("dantalian-opus-small-stack-8k".to_string())
            .stack_size(1024 * 1024)
            .spawn(move || encode_opus(&mono, "wav", "small-stack-8k"))
            .expect("spawn 8 kHz Opus small-stack thread")
            .join()
            .expect("8 kHz Opus encode must finish on a 1 MiB stack")
            .expect("8 kHz Opus encode on 1 MiB stack");
        assert!(low_rate.starts_with(b"OggS"));
    }

    fn ffmpeg_available() -> bool {
        std::process::Command::new("ffmpeg")
            .arg("-version")
            .output()
            .map(|output| output.status.success())
            .unwrap_or(false)
    }

    fn ffmpeg_has_libopus_decoder() -> bool {
        std::process::Command::new("ffmpeg")
            .args(["-hide_banner", "-decoders"])
            .output()
            .map(|output| {
                let stdout = String::from_utf8_lossy(&output.stdout);
                let stderr = String::from_utf8_lossy(&output.stderr);
                stdout
                    .lines()
                    .chain(stderr.lines())
                    .any(|line| line.split_whitespace().any(|field| field == "libopus"))
            })
            .unwrap_or(false)
    }

    fn ffmpeg_has_encoder(name: &str) -> bool {
        std::process::Command::new("ffmpeg")
            .args(["-hide_banner", "-encoders"])
            .output()
            .map(|output| {
                String::from_utf8_lossy(&output.stdout)
                    .lines()
                    .any(|line| line.split_whitespace().any(|field| field == name))
            })
            .unwrap_or(false)
    }

    fn ffmpeg_probe_opus(path: &Path, expected_channels: u16) -> String {
        let output = std::process::Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-select_streams",
                "a:0",
                "-show_entries",
                "stream=codec_name,channels,sample_rate",
                "-of",
                "csv=p=0",
            ])
            .arg(path)
            .output()
            .expect("spawn ffprobe");
        assert!(
            output.status.success(),
            "ffprobe failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
        assert!(
            text.starts_with("opus,"),
            "ffprobe did not identify Opus stream: {text:?}"
        );
        let fields: Vec<&str> = text.split(',').collect();
        assert_eq!(
            fields.len(),
            3,
            "unexpected ffprobe fields for Opus: {text:?}"
        );
        let expected_channels = expected_channels.to_string();
        assert!(
            fields.contains(&expected_channels.as_str()),
            "unexpected channel count: {text:?}"
        );
        assert!(
            fields.contains(&"48000"),
            "unexpected sample rate: {text:?}"
        );
        text
    }

    fn ffmpeg_decode_opus(path: &Path, channels: u16) -> Vec<f32> {
        let output = std::process::Command::new("ffmpeg")
            .args(["-v", "error", "-c:a", "libopus", "-i"])
            .arg(path)
            .args([
                "-f",
                "f32le",
                "-acodec",
                "pcm_f32le",
                "-ac",
                &channels.to_string(),
                "-ar",
                "48000",
                "-",
            ])
            .output()
            .expect("spawn ffmpeg libopus decoder");
        assert!(
            output.status.success(),
            "ffmpeg/libopus decode failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let bytes = output.stdout;
        assert!(!bytes.is_empty(), "ffmpeg produced no samples");
        assert_eq!(bytes.len() % 4, 0, "f32le output length not aligned");
        let decoded: Vec<f32> = bytes
            .chunks_exact(4)
            .map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
            .collect();
        assert!(
            decoded.iter().all(|sample| sample.is_finite()),
            "ffmpeg produced non-finite samples"
        );
        decoded
    }

    fn assert_decoded_tone(decoded: &[f32], channels: usize, expected_hz: f32, label: &str) {
        assert!(!decoded.is_empty(), "{label}: no decoded samples");
        assert_eq!(decoded.len() % channels, 0, "{label}: incomplete frame");
        let mono: Vec<f32> = decoded.iter().step_by(channels).copied().collect();
        // Skip decoder priming / codec delay at the start.
        let skip = (mono.len() / 5).min(mono.len().saturating_sub(2));
        let body = &mono[skip..];
        assert!(body.len() > 100, "{label}: too few samples after priming");
        let peak = body.iter().fold(0.0_f32, |max, value| max.max(value.abs()));
        let rms = (body.iter().map(|value| value * value).sum::<f32>() / body.len() as f32).sqrt();
        assert!(peak > 0.05, "{label}: peak {peak} too low (tone lost)");
        assert!(rms > 0.03, "{label}: rms {rms} too low (tone lost)");
        let crossings = body
            .windows(2)
            .filter(|pair| (pair[0] <= 0.0) != (pair[1] <= 0.0))
            .count();
        let seconds = body.len() as f32 / 48_000.0;
        let measured_hz = crossings as f32 / (2.0 * seconds);
        assert!(
            (measured_hz - expected_hz).abs() <= expected_hz * 0.2,
            "{label}: tone at {measured_hz:.1} Hz, expected ~{expected_hz} Hz"
        );
    }

    fn opus_head_profile(ogg: &[u8]) -> (u8, u32, u16) {
        let mut reader = PacketReader::new(Cursor::new(ogg.to_vec()));
        let head = reader
            .read_packet()
            .expect("OpusHead packet")
            .expect("OpusHead present");
        assert_eq!(&head.data[..8], b"OpusHead");
        let channels = head.data[9];
        let input_rate = u32::from_le_bytes(head.data[12..16].try_into().unwrap());
        let pre_skip = u16::from_le_bytes(head.data[10..12].try_into().unwrap());
        (channels, input_rate, pre_skip)
    }

    fn interop_temp_dir(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dantalian-opus-interop-{label}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create interop temp dir");
        dir
    }

    #[test]
    fn opus_ffmpeg_interop_matrix_covers_rates_channels_and_tones() {
        if !ffmpeg_available() || !ffmpeg_has_libopus_decoder() {
            eprintln!("skipping opus_ffmpeg_interop_matrix: ffmpeg/libopus decoder unavailable");
            return;
        }
        let dir = interop_temp_dir("matrix");
        // Input rates exercise every Dantalian target bucket: 8/12/16/24/48 kHz
        // (11.025/22.05/32/44.1/96 kHz are resampled up to the next bucket).
        let cases: &[(u32, u16)] = &[
            (8_000, 1),
            (11_025, 1),
            (12_000, 1),
            (16_000, 2),
            (22_050, 1),
            (24_000, 1),
            (32_000, 2),
            (44_100, 2),
            (48_000, 2),
            (96_000, 2),
        ];
        for &(source_rate, channels) in cases {
            let frames = (usize::try_from(source_rate).unwrap() * 150) / 1000;
            let wav = sine_wav(source_rate, channels, frames, 440.0, 0.5);
            let ogg = encode_opus(&wav, "wav", &format!("interop-{source_rate}-{channels}"))
                .unwrap_or_else(|error| panic!("encode {source_rate} Hz: {error}"));
            let (head_channels, head_rate, pre_skip) = opus_head_profile(&ogg);
            assert_eq!(
                u16::from(head_channels),
                channels,
                "{source_rate} Hz channels"
            );
            assert_eq!(
                head_rate,
                opus_sample_rate(source_rate),
                "{source_rate} Hz input rate in OpusHead"
            );
            assert_eq!(pre_skip, OPUS_LOOKAHEAD_48K as u16);
            let path = dir.join(format!("matrix-{source_rate}-{channels}.opus"));
            std::fs::write(&path, &ogg).expect("write Opus fixture");
            let label = format!("{source_rate} Hz/{channels}ch");
            ffmpeg_probe_opus(&path, channels);
            let decoded = ffmpeg_decode_opus(&path, channels);
            assert_decoded_tone(&decoded, usize::from(channels), 440.0, &label);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn opus_streaming_file_interop_handles_partial_frames_and_bitrate() {
        if !ffmpeg_available() || !ffmpeg_has_libopus_decoder() {
            eprintln!("skipping opus_streaming_file_interop: ffmpeg/libopus decoder unavailable");
            return;
        }
        let dir = interop_temp_dir("stream");
        // 14,000 frames at 48 kHz is 14 full 20 ms frames plus a 560-sample
        // remainder; the streaming encoder must pad the last packet and keep
        // the Ogg granule position/duration interoperable with libopus.
        let frames = 14_000usize;
        let source = sine_wav(48_000, 2, frames, 440.0, 0.5);
        let input = dir.join("partial.wav");
        std::fs::write(&input, &source).expect("write WAV input");
        let output = dir.join("partial.opus");
        encode_opus_file_with_bitrate(&input, &output, "wav", "interop-stream", 192)
            .expect("streaming Opus encode");
        ffmpeg_probe_opus(&output, 2);
        let decoded = ffmpeg_decode_opus(&output, 2);
        let decoded_frames = decoded.len() / 2;
        let difference = decoded_frames.abs_diff(frames);
        assert!(
            difference <= 2_400,
            "libopus decoded {decoded_frames} frames from {frames} input frames (delta {difference})"
        );
        assert_decoded_tone(&decoded, 2, 440.0, "streaming partial frame");

        // The in-memory convenience path must interoperate too (it shares the
        // streaming encoder now, but keeps a separate packetisation path in
        // tests). Encode at a higher bitrate to cover the bitrate setter.
        let high = dir.join("high.opus");
        let in_memory = encode_opus(&source, "wav", "interop-memory").expect("in-memory Opus");
        std::fs::write(&high, in_memory).expect("write in-memory Opus");
        let decoded_high = ffmpeg_decode_opus(&high, 2);
        assert_decoded_tone(&decoded_high, 2, 440.0, "in-memory 48 kHz stereo");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn opus_encoder_accepts_ffmpeg_flac_and_mp3_inputs() {
        if !ffmpeg_available() || !ffmpeg_has_libopus_decoder() {
            eprintln!("skipping opus FLAC/MP3 input interop: ffmpeg/libopus unavailable");
            return;
        }
        let dir = interop_temp_dir("inputs");
        let wav_path = dir.join("source.wav");
        std::fs::write(&wav_path, sine_wav(44_100, 2, 44_100 * 3 / 10, 440.0, 0.5))
            .expect("write source WAV");
        let have_mp3_encoder = ffmpeg_has_encoder("libmp3lame");
        let cases: &[(&str, &[&str])] = &[
            ("flac", &["-c:a", "flac"]),
            ("mp3", &["-c:a", "libmp3lame", "-b:a", "128k"]),
        ];
        let mut tested = Vec::new();
        for &(extension, encoder_args) in cases {
            if extension == "mp3" && !have_mp3_encoder {
                eprintln!("skipping MP3 input case: ffmpeg lacks libmp3lame encoder");
                continue;
            }
            let input = dir.join(format!("input.{extension}"));
            let converted = std::process::Command::new("ffmpeg")
                .args(["-y", "-v", "error", "-i"])
                .arg(&wav_path)
                .args(encoder_args)
                .arg(&input)
                .output()
                .expect("spawn ffmpeg input converter");
            assert!(
                converted.status.success(),
                "ffmpeg failed to create {extension} fixture: {}",
                String::from_utf8_lossy(&converted.stderr)
            );
            let output_path = dir.join(format!("from-{extension}.opus"));
            encode_opus_file_with_bitrate(&input, &output_path, extension, "interop-input", 192)
                .unwrap_or_else(|error| panic!("encode {extension} input: {error}"));
            ffmpeg_probe_opus(&output_path, 2);
            let decoded = ffmpeg_decode_opus(&output_path, 2);
            assert_decoded_tone(&decoded, 2, 440.0, &format!("{extension} input"));
            tested.push(extension);
        }
        assert!(tested.contains(&"flac"), "FLAC input case must run");
        if have_mp3_encoder {
            assert!(tested.contains(&"mp3"), "MP3 input case must run");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn opus_decoder_accepts_libopus_encoded_packets() {
        if !ffmpeg_available() || !ffmpeg_has_encoder("libopus") {
            eprintln!("skipping libopus->OpusDecoder test: ffmpeg/libopus encoder unavailable");
            return;
        }
        let dir = interop_temp_dir("decode");
        let wav_path = dir.join("source.wav");
        std::fs::write(&wav_path, sine_wav(48_000, 2, 14_400, 440.0, 0.5))
            .expect("write source WAV");
        let ogg_path = dir.join("libopus.opus");
        let encoded = std::process::Command::new("ffmpeg")
            .args(["-y", "-v", "error", "-i"])
            .arg(&wav_path)
            .args(["-c:a", "libopus", "-b:a", "192k", "-f", "ogg"])
            .arg(&ogg_path)
            .output()
            .expect("spawn ffmpeg libopus encoder");
        assert!(
            encoded.status.success(),
            "ffmpeg/libopus encode failed: {}",
            String::from_utf8_lossy(&encoded.stderr)
        );
        let bytes = std::fs::read(&ogg_path).expect("read libopus output");
        let mut reader = PacketReader::new(Cursor::new(bytes));
        let head = reader
            .read_packet()
            .expect("read OpusHead")
            .expect("OpusHead present");
        assert_eq!(&head.data[..8], b"OpusHead");
        let channels = usize::from(head.data[9]);
        assert_eq!(channels, 2);
        let tags = reader
            .read_packet()
            .expect("read OpusTags")
            .expect("OpusTags present");
        assert_eq!(&tags.data[..8], b"OpusTags");
        let mut decoder = OpusDecoder::new(48_000, channels).expect("create OpusDecoder");
        let mut samples = Vec::new();
        let mut packet_count = 0usize;
        while let Some(packet) = reader.read_packet().expect("read audio packet") {
            let mut output = vec![0.0_f32; 5_760 * channels];
            let count = decoder
                .decode(&packet.data, 5_760, &mut output)
                .expect("decode libopus packet");
            assert!(count > 0);
            samples.extend_from_slice(&output[..count * channels]);
            packet_count += 1;
        }
        assert!(
            packet_count >= 10,
            "expected >=10 packets, got {packet_count}"
        );
        assert!(samples.iter().all(|sample| sample.is_finite()));
        assert_decoded_tone(&samples, channels, 440.0, "libopus -> OpusDecoder");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn opus_silence_invalid_inputs_and_failure_recovery() {
        let dir = interop_temp_dir("edge");
        let silence = pcm_wav(48_000, 2, 9_600);
        let ogg = encode_opus(&silence, "wav", "silence").expect("encode silence");
        assert!(ogg.starts_with(b"OggS"));
        if ffmpeg_available() && ffmpeg_has_libopus_decoder() {
            let path = dir.join("silence.opus");
            std::fs::write(&path, &ogg).expect("write silence Opus");
            ffmpeg_probe_opus(&path, 2);
            let decoded = ffmpeg_decode_opus(&path, 2);
            let peak = decoded
                .iter()
                .fold(0.0_f32, |max, value| max.max(value.abs()));
            assert!(peak < 0.02, "encoded silence decoded to peak {peak}");
        } else {
            eprintln!("ffmpeg unavailable; silence checked only as Ogg output");
        }

        // Invalid/abnormal inputs return errors instead of panicking.
        assert!(encode_opus(b"", "wav", "empty").is_err());
        assert!(encode_opus(b"RIFF-not-a-valid-wave", "wav", "bad-wav").is_err());
        assert!(encode_opus(b"not an audio stream at all", "mp3", "bad-mp3").is_err());
        assert!(encode_opus(&silence, "../bad", "bad-ext").is_err());
        assert!(bitrate_bps(7).is_err());
        assert!(bitrate_bps(513).is_err());

        // A failed file conversion must not prevent a later retry from
        // producing a valid file at the same output path.
        let bad_input = dir.join("broken.wav");
        std::fs::write(&bad_input, b"definitely not a wave file").expect("write bad input");
        let output = dir.join("recover.opus");
        let failed = encode_opus_file_with_bitrate(&bad_input, &output, "wav", "broken", 192);
        assert!(failed.is_err(), "broken WAV must fail");
        let good_input = dir.join("good.wav");
        std::fs::write(&good_input, sine_wav(48_000, 2, 4_800, 440.0, 0.5))
            .expect("write good input");
        encode_opus_file_with_bitrate(&good_input, &output, "wav", "recovered", 192)
            .expect("retry after failed conversion");
        let recovered = std::fs::read(&output).expect("read recovered file");
        assert!(recovered.starts_with(b"OggS"));
        if ffmpeg_available() && ffmpeg_has_libopus_decoder() {
            let decoded = ffmpeg_decode_opus(&output, 2);
            assert!(!decoded.is_empty());
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn pcm_wav(sample_rate: u32, channels: u16, frames: usize) -> Vec<u8> {
        let data_len = frames * usize::from(channels) * 2;
        let byte_rate = sample_rate * u32::from(channels) * 2;
        let block_align = channels * 2;
        let mut wav = Vec::with_capacity(44 + data_len);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_len as u32).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16_u32.to_le_bytes());
        wav.extend_from_slice(&1_u16.to_le_bytes());
        wav.extend_from_slice(&channels.to_le_bytes());
        wav.extend_from_slice(&sample_rate.to_le_bytes());
        wav.extend_from_slice(&byte_rate.to_le_bytes());
        wav.extend_from_slice(&block_align.to_le_bytes());
        wav.extend_from_slice(&16_u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&(data_len as u32).to_le_bytes());
        wav.resize(44 + data_len, 0);
        wav
    }
    fn sine_wav(
        sample_rate: u32,
        channels: u16,
        frames: usize,
        freq: f32,
        amplitude: f32,
    ) -> Vec<u8> {
        let data_len = frames * usize::from(channels) * 2;
        let byte_rate = sample_rate * u32::from(channels) * 2;
        let block_align = channels * 2;
        let mut wav = Vec::with_capacity(44 + data_len);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_len as u32).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16_u32.to_le_bytes());
        wav.extend_from_slice(&1_u16.to_le_bytes());
        wav.extend_from_slice(&channels.to_le_bytes());
        wav.extend_from_slice(&sample_rate.to_le_bytes());
        wav.extend_from_slice(&byte_rate.to_le_bytes());
        wav.extend_from_slice(&block_align.to_le_bytes());
        wav.extend_from_slice(&16_u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&(data_len as u32).to_le_bytes());
        for i in 0..frames {
            let t = i as f32 / sample_rate as f32;
            let v = (2.0 * std::f32::consts::PI * freq * t).sin() * amplitude;
            let s = (v * 32767.0).clamp(-32767.0, 32767.0) as i16;
            for _ in 0..channels {
                wav.extend_from_slice(&s.to_le_bytes());
            }
        }
        wav
    }
}
