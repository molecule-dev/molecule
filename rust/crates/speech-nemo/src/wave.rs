use molecule_api::http::HttpError;

pub use molecule_api::ai_speech::pcm::{Pcm, SAMPLE_RATE, target_wave};

/// Decoded uncompressed 16-bit PCM WAV audio normalized to mono.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DecodedWav {
    pub sample_rate: u32,
    pub channels: u16,
    pub samples: Vec<i16>,
}

/// Checks whether the bytes start with a RIFF/WAVE header.
pub fn is_wav(bytes: &[u8]) -> bool {
    bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WAVE"
}

/// Decodes an uncompressed 16-bit PCM WAV file into mono PCM16 samples.
pub fn decode_wav(bytes: &[u8]) -> Result<DecodedWav, HttpError> {
    if !is_wav(bytes) {
        return Err(HttpError::InvalidRequest);
    }
    let mut offset = 12;
    let mut format = 0u16;
    let mut channels = 0u16;
    let mut sample_rate = 0u32;
    let mut bits_per_sample = 0u16;
    let mut data: Option<&[u8]> = None;
    while offset + 8 <= bytes.len() {
        let id = &bytes[offset..offset + 4];
        let size = u32::from_le_bytes(
            bytes[offset + 4..offset + 8]
                .try_into()
                .map_err(|_| HttpError::InvalidRequest)?,
        ) as usize;
        let body = offset + 8;
        if id == b"fmt " && body + 16 <= bytes.len() {
            format = u16::from_le_bytes([bytes[body], bytes[body + 1]]);
            channels = u16::from_le_bytes([bytes[body + 2], bytes[body + 3]]);
            sample_rate = u32::from_le_bytes([
                bytes[body + 4],
                bytes[body + 5],
                bytes[body + 6],
                bytes[body + 7],
            ]);
            bits_per_sample = u16::from_le_bytes([bytes[body + 14], bytes[body + 15]]);
        } else if id == b"data" {
            let end = body.saturating_add(size).min(bytes.len());
            data = Some(&bytes[body..end]);
        }
        offset = body
            .checked_add(size)
            .and_then(|v| v.checked_add(size % 2))
            .ok_or(HttpError::InvalidRequest)?;
    }
    if !matches!(format, 1 | 0xfffe) || bits_per_sample != 16 || channels < 1 || sample_rate == 0 {
        return Err(HttpError::InvalidRequest);
    }
    let data = data.ok_or(HttpError::InvalidRequest)?;
    let ch = usize::from(channels);
    let frames = data.len() / (2 * ch);
    let mut samples = Vec::with_capacity(frames);
    for frame in 0..frames {
        let mut sum = 0i32;
        for channel in 0..ch {
            let idx = (frame * ch + channel) * 2;
            sum += i32::from(i16::from_le_bytes([data[idx], data[idx + 1]]));
        }
        samples.push(((f64::from(sum) / ch as f64) + 0.5).floor() as i16);
    }
    Ok(DecodedWav {
        sample_rate,
        channels,
        samples,
    })
}

/// Encodes mono PCM16 samples as a 16-bit PCM WAV file.
pub fn encode_wav(samples: &[i16], sample_rate: u32) -> Vec<u8> {
    let data_bytes = (samples.len() * 2) as u32;
    let mut out = Vec::with_capacity(44 + samples.len() * 2);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36u32.saturating_add(data_bytes)).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&(sample_rate.saturating_mul(2)).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_bytes.to_le_bytes());
    for &sample in samples {
        out.extend_from_slice(&sample.to_le_bytes());
    }
    out
}

/// Serializes PCM16 samples as little-endian bytes.
pub fn samples_to_bytes(samples: &[i16]) -> Vec<u8> {
    let mut out = Vec::with_capacity(samples.len() * 2);
    for &sample in samples {
        out.extend_from_slice(&sample.to_le_bytes());
    }
    out
}

/// Decodes a 16-bit PCM WAV file into raw 16 kHz mono PCM16 little-endian bytes.
pub fn wav_to_target_pcm(bytes: &[u8]) -> Result<Vec<u8>, HttpError> {
    let wav = target_wave(bytes)?;
    Ok(wav[44..].to_vec())
}
