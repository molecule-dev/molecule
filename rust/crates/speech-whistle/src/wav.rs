//! WAV decoding and streaming linear resampling for Whistle (16 kHz mono float PCM).

use std::{fmt, io::Cursor};

use hound::{SampleFormat, WavReader};
use molecule_api::{
    ai_speech::pcm::{MAX_AUDIO, SAMPLE_RATE},
    http::HttpError,
};

/// Sample rate Whistle transcribes (16 kHz mono float PCM).
pub const WHISTLE_SAMPLE_RATE: u32 = SAMPLE_RATE;
/// Lowest source WAV sample rate accepted (4 kHz).
pub const MIN_SOURCE_SAMPLE_RATE: u32 = 4_000;
/// Highest source WAV sample rate accepted (384 kHz).
pub const MAX_SOURCE_SAMPLE_RATE: u32 = 384_000;

const FORMAT_PCM: u16 = 0x0001;
const FORMAT_FLOAT: u16 = 0x0003;
const FORMAT_EXTENSIBLE: u16 = 0xfffe;
const SUBFORMAT_PCM: [u8; 16] = [1, 0, 0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113];
const SUBFORMAT_FLOAT: [u8; 16] = [3, 0, 0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113];

/// Failure classification for [`WhistleWavError`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WhistleWavErrorCode {
    NotWav,
    UnsupportedFormat,
    Truncated,
}

impl WhistleWavErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotWav => "not-wav",
            Self::UnsupportedFormat => "unsupported-format",
            Self::Truncated => "truncated",
        }
    }
}

/// Error returned when audio bytes are not decodable uncompressed WAV.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WhistleWavError {
    pub code: WhistleWavErrorCode,
    pub message: String,
}

impl WhistleWavError {
    pub fn new(code: WhistleWavErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl fmt::Display for WhistleWavError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(&self.message)
    }
}

impl std::error::Error for WhistleWavError {}

/// A decoded WAV normalized to 16 kHz mono float PCM in `[-1, 1]`.
#[derive(Clone, Debug, PartialEq)]
pub struct DecodedWav {
    pub samples: Vec<f32>,
    pub sample_rate: u32,
    pub duration: f64,
    pub source_sample_rate: u32,
}

fn format_name(code: u16) -> Option<&'static str> {
    match code {
        0x0006 => Some("a-law"),
        0x0007 => Some("μ-law"),
        0x0011 => Some("IMA ADPCM"),
        0xfffe => Some("WAVE_FORMAT_EXTENSIBLE"),
        _ => None,
    }
}

fn read_u16(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
}

fn read_u32(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}

/// Linearly resample mono float samples from `from_rate` Hz to `to_rate` Hz.
pub fn resample_linear(samples: &[f32], from_rate: u32, to_rate: u32) -> Vec<f32> {
    if from_rate == to_rate {
        return samples.to_vec();
    }
    if samples.is_empty() || from_rate == 0 || to_rate == 0 {
        return Vec::new();
    }
    let ratio = f64::from(from_rate) / f64::from(to_rate);
    let out_len = (samples.len() as f64 / ratio).floor() as usize;
    let mut out = Vec::with_capacity(out_len);
    for index in 0..out_len {
        let position = index as f64 * ratio;
        let left = position.floor() as usize;
        let frac = position - left as f64;
        let a = f64::from(*samples.get(left).unwrap_or(&0.0));
        let b = f64::from(*samples.get(left + 1).unwrap_or(&(a as f32)));
        out.push((a + (b - a) * frac) as f32);
    }
    out
}

/// Streaming linear resampler over float samples: push arbitrary-size chunks
/// at `from_rate`, receive fixed-size `block_size` blocks at `to_rate`.
#[derive(Clone, Debug)]
pub struct FloatBlockResampler {
    from_rate: f64,
    to_rate: f64,
    block_size: usize,
    raw: Vec<f32>,
    raw_start: usize,
    produced: usize,
}

impl FloatBlockResampler {
    pub fn new(from_rate: f64, to_rate: f64, block_size: usize) -> Result<Self, String> {
        for (name, rate) in [("fromRate", from_rate), ("toRate", to_rate)] {
            if !rate.is_finite() || rate <= 0.0 {
                return Err(format!(
                    "FloatBlockResampler: {name} must be a finite, positive sample rate (got {rate})"
                ));
            }
        }
        if block_size == 0 {
            return Err(
                "FloatBlockResampler: blockSize must be a finite, positive number of samples (got 0)"
                    .to_owned(),
            );
        }
        Ok(Self {
            from_rate,
            to_rate,
            block_size,
            raw: Vec::new(),
            raw_start: 0,
            produced: 0,
        })
    }

    pub fn push(&mut self, chunk: &[f32]) -> Vec<Vec<f32>> {
        if self.from_rate == self.to_rate {
            self.raw.extend_from_slice(chunk);
            let mut blocks = Vec::new();
            let mut start = 0;
            while start + self.block_size <= self.raw.len() {
                blocks.push(self.raw[start..start + self.block_size].to_vec());
                start += self.block_size;
            }
            if start > 0 {
                self.raw.drain(..start);
            }
            return blocks;
        }

        let ratio = self.from_rate / self.to_rate;
        self.raw.extend_from_slice(chunk);
        let mut blocks = Vec::new();
        loop {
            let last_needed =
                (((self.produced + self.block_size - 1) as f64) * ratio).floor() as usize + 1;
            if self.raw.is_empty() || last_needed > self.raw_start + self.raw.len() - 1 {
                break;
            }
            let mut block = Vec::with_capacity(self.block_size);
            for offset in 0..self.block_size {
                let position = (self.produced + offset) as f64 * ratio - self.raw_start as f64;
                let index = position.floor() as usize;
                let frac = position - index as f64;
                let a = f64::from(*self.raw.get(index).unwrap_or(&0.0));
                let b = f64::from(*self.raw.get(index + 1).unwrap_or(&(a as f32)));
                block.push((a + (b - a) * frac) as f32);
            }
            self.produced += self.block_size;
            let target_start = ((self.produced as f64) * ratio).floor() as usize;
            let keep_from = target_start
                .saturating_sub(self.raw_start)
                .min(self.raw.len());
            if keep_from > 0 {
                self.raw.drain(..keep_from);
                self.raw_start += keep_from;
            }
            blocks.push(block);
        }
        blocks
    }

    pub fn flush(&mut self) -> Option<Vec<f32>> {
        if self.raw.is_empty() {
            return None;
        }
        let ratio = self.from_rate / self.to_rate;
        let last_absolute = self.raw_start + self.raw.len() - 1;
        let max_output = (last_absolute as f64 / ratio).floor() as isize;
        let count = max_output - self.produced as isize + 1;
        if count <= 0 {
            return None;
        }
        let count = count as usize;
        let mut block = Vec::with_capacity(count);
        for offset in 0..count {
            let position = (self.produced + offset) as f64 * ratio - self.raw_start as f64;
            let index = position.floor() as usize;
            let frac = position - index as f64;
            let a = f64::from(*self.raw.get(index).unwrap_or(&0.0));
            let b = f64::from(*self.raw.get(index + 1).unwrap_or(&(a as f32)));
            block.push((a + (b - a) * frac) as f32);
        }
        self.produced += count;
        if self.from_rate == self.to_rate {
            self.raw_start += self.raw.len();
            self.raw.clear();
        } else {
            let last = *self.raw.last().unwrap();
            self.raw_start = last_absolute;
            self.raw.clear();
            self.raw.push(last);
        }
        Some(block)
    }
}

/// Decode uncompressed WAV bytes (8/16/24/32-bit integer PCM or 32-bit float PCM)
/// into 16 kHz mono float samples in `[-1, 1]`.
pub fn decode_wav_to_mono_16k(audio: &[u8]) -> Result<DecodedWav, WhistleWavError> {
    if audio.len() > MAX_AUDIO {
        return Err(WhistleWavError::new(
            WhistleWavErrorCode::UnsupportedFormat,
            format!("WAV payload exceeds maximum supported size of {MAX_AUDIO} bytes"),
        ));
    }
    if audio.len() < 12 || &audio[0..4] != b"RIFF" {
        return Err(WhistleWavError::new(
            WhistleWavErrorCode::NotWav,
            "audio is not a RIFF/WAVE file",
        ));
    }
    if &audio[8..12] != b"WAVE" {
        return Err(WhistleWavError::new(
            WhistleWavErrorCode::NotWav,
            "RIFF container is not a WAVE file",
        ));
    }

    let mut offset: usize = 12;
    let mut audio_format: u16 = 0;
    let mut channels: u16 = 0;
    let mut sample_rate: u32 = 0;
    let mut bits_per_sample: u16 = 0;
    let mut data: Option<&[u8]> = None;

    while offset + 8 <= audio.len() {
        let chunk_id = &audio[offset..offset + 4];
        let chunk_size = read_u32(audio, offset + 4) as usize;
        let body = offset + 8;
        if chunk_id == b"fmt " {
            if body + 16 > audio.len() {
                return Err(WhistleWavError::new(
                    WhistleWavErrorCode::Truncated,
                    "fmt chunk is truncated",
                ));
            }
            audio_format = read_u16(audio, body);
            channels = read_u16(audio, body + 2);
            sample_rate = read_u32(audio, body + 4);
            bits_per_sample = read_u16(audio, body + 14);
            if audio_format == FORMAT_EXTENSIBLE && chunk_size >= 40 && body + 40 <= audio.len() {
                let subformat = &audio[body + 24..body + 40];
                if subformat == SUBFORMAT_PCM {
                    audio_format = FORMAT_PCM;
                } else if subformat == SUBFORMAT_FLOAT {
                    audio_format = FORMAT_FLOAT;
                }
            }
        } else if chunk_id == b"data" {
            let end = body.saturating_add(chunk_size).min(audio.len());
            data = Some(&audio[body..end]);
        }
        let Some(next) = body
            .checked_add(chunk_size)
            .and_then(|end| end.checked_add(chunk_size % 2))
        else {
            break;
        };
        offset = next;
    }

    if audio_format == 0 || channels == 0 || sample_rate == 0 {
        return Err(WhistleWavError::new(
            WhistleWavErrorCode::Truncated,
            "WAV file has no fmt chunk",
        ));
    }
    let Some(data) = data.filter(|bytes| !bytes.is_empty()) else {
        return Err(WhistleWavError::new(
            WhistleWavErrorCode::Truncated,
            "WAV file has no data chunk",
        ));
    };
    if audio_format != FORMAT_PCM && audio_format != FORMAT_FLOAT {
        let name = format_name(audio_format)
            .map(str::to_owned)
            .unwrap_or_else(|| audio_format.to_string());
        return Err(WhistleWavError::new(
            WhistleWavErrorCode::UnsupportedFormat,
            format!(
                "WAV audio format {name} is compressed or exotic — decode to uncompressed PCM WAV first (e.g. ffmpeg -i in.webm out.wav)"
            ),
        ));
    }
    if audio_format == FORMAT_FLOAT && bits_per_sample != 32 {
        return Err(WhistleWavError::new(
            WhistleWavErrorCode::UnsupportedFormat,
            format!("float WAV must be 32-bit, got {bits_per_sample}-bit"),
        ));
    }
    if !matches!(bits_per_sample, 8 | 16 | 24 | 32) {
        return Err(WhistleWavError::new(
            WhistleWavErrorCode::UnsupportedFormat,
            format!(
                "unsupported PCM bit depth {bits_per_sample} (8/16/24/32-bit integer or 32-bit float)"
            ),
        ));
    }
    if !(1..=32).contains(&channels) {
        return Err(WhistleWavError::new(
            WhistleWavErrorCode::UnsupportedFormat,
            format!("unsupported WAV channel count {channels}"),
        ));
    }
    if !(MIN_SOURCE_SAMPLE_RATE..=MAX_SOURCE_SAMPLE_RATE).contains(&sample_rate) {
        return Err(WhistleWavError::new(
            WhistleWavErrorCode::UnsupportedFormat,
            format!(
                "WAV sample rate {sample_rate} Hz is outside the supported range ({MIN_SOURCE_SAMPLE_RATE}–{MAX_SOURCE_SAMPLE_RATE} Hz)"
            ),
        ));
    }

    let bytes_per_sample = usize::from(bits_per_sample / 8);
    let ch = usize::from(channels);
    let frame_count = data.len() / (bytes_per_sample * ch);
    if frame_count == 0 {
        return Err(WhistleWavError::new(
            WhistleWavErrorCode::Truncated,
            "WAV file has no complete audio frames",
        ));
    }
    let out_estimate = (frame_count as u64).saturating_mul(u64::from(WHISTLE_SAMPLE_RATE))
        / u64::from(sample_rate);
    if frame_count > MAX_AUDIO / 4 || out_estimate > (MAX_AUDIO / 4) as u64 {
        return Err(WhistleWavError::new(
            WhistleWavErrorCode::UnsupportedFormat,
            "WAV audio exceeds maximum decodable frame count",
        ));
    }

    let aligned_data_len = frame_count * ch * bytes_per_sample;
    let aligned_data = &data[..aligned_data_len];
    let byte_rate = sample_rate
        .saturating_mul(u32::from(channels))
        .saturating_mul(bytes_per_sample as u32);
    let block_align = channels.saturating_mul(bytes_per_sample as u16);
    let mut canonical = Vec::with_capacity(44 + aligned_data_len);
    canonical.extend_from_slice(b"RIFF");
    canonical.extend_from_slice(&(36u32.saturating_add(aligned_data_len as u32)).to_le_bytes());
    canonical.extend_from_slice(b"WAVEfmt ");
    canonical.extend_from_slice(&16u32.to_le_bytes());
    canonical.extend_from_slice(&audio_format.to_le_bytes());
    canonical.extend_from_slice(&channels.to_le_bytes());
    canonical.extend_from_slice(&sample_rate.to_le_bytes());
    canonical.extend_from_slice(&byte_rate.to_le_bytes());
    canonical.extend_from_slice(&block_align.to_le_bytes());
    canonical.extend_from_slice(&bits_per_sample.to_le_bytes());
    canonical.extend_from_slice(b"data");
    canonical.extend_from_slice(&(aligned_data_len as u32).to_le_bytes());
    canonical.extend_from_slice(aligned_data);

    let mut reader = WavReader::new(Cursor::new(canonical)).map_err(|_| {
        WhistleWavError::new(
            WhistleWavErrorCode::UnsupportedFormat,
            "WAV sample stream could not be decoded",
        )
    })?;
    let mono = match reader.spec().sample_format {
        SampleFormat::Int => {
            let scale = (1u64 << (bits_per_sample - 1)) as f64;
            mix_channels(
                reader
                    .samples::<i32>()
                    .map(|value| value.map(|sample| f64::from(sample) / scale)),
                ch,
                frame_count,
            )?
        }
        SampleFormat::Float => mix_channels(
            reader.samples::<f32>().map(|value| value.map(f64::from)),
            ch,
            frame_count,
        )?,
    };

    let samples = resample_linear(&mono, sample_rate, WHISTLE_SAMPLE_RATE);
    let duration = samples.len() as f64 / f64::from(WHISTLE_SAMPLE_RATE);
    Ok(DecodedWav {
        samples,
        sample_rate: WHISTLE_SAMPLE_RATE,
        duration,
        source_sample_rate: sample_rate,
    })
}

fn mix_channels(
    mut samples: impl Iterator<Item = hound::Result<f64>>,
    channels: usize,
    frames: usize,
) -> Result<Vec<f32>, WhistleWavError> {
    let mut output = Vec::with_capacity(frames);
    for _ in 0..frames {
        let mut total = 0.0;
        for _ in 0..channels {
            let sample = samples
                .next()
                .and_then(Result::ok)
                .filter(|sample| sample.is_finite())
                .ok_or_else(|| {
                    WhistleWavError::new(
                        WhistleWavErrorCode::UnsupportedFormat,
                        "WAV audio contains invalid or non-finite sample data",
                    )
                })?;
            total += sample;
        }
        output.push((total / channels as f64) as f32);
    }
    Ok(output)
}

pub(super) fn samples(audio: &[u8]) -> Result<Vec<f32>, HttpError> {
    decode_wav_to_mono_16k(audio)
        .map(|decoded| decoded.samples)
        .map_err(|_| HttpError::InvalidRequest)
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;
    use hound::{SampleFormat, WavSpec, WavWriter};

    #[test]
    fn stereo_pcm_mixes_channels_and_resamples_with_fractional_positions() {
        let mut bytes = Vec::new();
        let mut writer = WavWriter::new(
            Cursor::new(&mut bytes),
            WavSpec {
                channels: 2,
                sample_rate: 8_000,
                bits_per_sample: 24,
                sample_format: SampleFormat::Int,
            },
        )
        .unwrap();
        for sample in [0i32, 0, 4_194_304, 0] {
            writer.write_sample(sample).unwrap();
        }
        writer.finalize().unwrap();
        assert_eq!(samples(&bytes).unwrap(), [0.0, 0.125, 0.25, 0.25]);
        assert_eq!(samples(b"broken"), Err(HttpError::InvalidRequest));
    }
}
