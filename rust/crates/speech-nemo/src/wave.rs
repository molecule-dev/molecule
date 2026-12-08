use molecule_api::http::HttpError;

pub const SAMPLE_RATE: u32 = 16_000;
pub const MAX_AUDIO: usize = 25 * 1024 * 1024;

pub fn target_wave(source: &[u8]) -> Result<Vec<u8>, HttpError> {
    if source.len() > MAX_AUDIO
        || !source.starts_with(b"RIFF")
        || source.get(8..12) != Some(b"WAVE")
    {
        return Err(HttpError::InvalidRequest);
    }
    let mut format = None;
    let mut data = None;
    let mut offset = 12;
    while let Some(chunk) = source.get(offset..offset + 8) {
        let size = u32::from_le_bytes(
            chunk[4..8]
                .try_into()
                .map_err(|_| HttpError::InvalidRequest)?,
        ) as usize;
        let start = offset + 8;
        let end = start.checked_add(size).ok_or(HttpError::InvalidRequest)?;
        let bytes = source.get(start..end).ok_or(HttpError::InvalidRequest)?;
        match &chunk[..4] {
            b"fmt " => format = Some(bytes),
            b"data" => data = Some(bytes),
            _ => {}
        }
        offset = end.checked_add(size % 2).ok_or(HttpError::InvalidRequest)?;
    }
    let format = format
        .filter(|format| format.len() >= 16)
        .ok_or(HttpError::InvalidRequest)?;
    let encoding = u16::from_le_bytes([format[0], format[1]]);
    let channels = usize::from(u16::from_le_bytes([format[2], format[3]]));
    let rate = u32::from_le_bytes([format[4], format[5], format[6], format[7]]);
    let bits = u16::from_le_bytes([format[14], format[15]]);
    if !matches!(encoding, 1 | 0xfffe) || !(1..=32).contains(&channels) || bits != 16 || rate == 0 {
        return Err(HttpError::InvalidRequest);
    }
    if encoding == 0xfffe
        && format.get(24..40) != Some(&[1, 0, 0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113])
    {
        return Err(HttpError::InvalidRequest);
    }
    let data = data.ok_or(HttpError::InvalidRequest)?;
    if data.is_empty() || data.len() % (channels * 2) != 0 {
        return Err(HttpError::InvalidRequest);
    }

    let frames = data.len() / (channels * 2);
    let out_frames = (frames as u64 * u64::from(SAMPLE_RATE)).div_ceil(u64::from(rate));
    if out_frames > (MAX_AUDIO as u64 - 44) / 2 {
        return Err(HttpError::InvalidRequest);
    }
    let samples = data
        .chunks_exact(channels * 2)
        .map(|frame| {
            let total = frame
                .chunks_exact(2)
                .map(|channel| i32::from(i16::from_le_bytes([channel[0], channel[1]])))
                .sum::<i32>();
            nearest(f64::from(total) / channels as f64)
        })
        .collect::<Vec<_>>();

    let bytes = (out_frames * 2) as u32;
    let mut wave = Vec::with_capacity(bytes as usize + 44);
    wave.extend_from_slice(b"RIFF");
    wave.extend_from_slice(&(bytes + 36).to_le_bytes());
    wave.extend_from_slice(b"WAVEfmt ");
    wave.extend_from_slice(&16u32.to_le_bytes());
    wave.extend_from_slice(&1u16.to_le_bytes());
    wave.extend_from_slice(&1u16.to_le_bytes());
    wave.extend_from_slice(&SAMPLE_RATE.to_le_bytes());
    wave.extend_from_slice(&(SAMPLE_RATE * 2).to_le_bytes());
    wave.extend_from_slice(&2u16.to_le_bytes());
    wave.extend_from_slice(&16u16.to_le_bytes());
    wave.extend_from_slice(b"data");
    wave.extend_from_slice(&bytes.to_le_bytes());
    for i in 0..out_frames {
        let position = i * u64::from(rate);
        let index = (position / u64::from(SAMPLE_RATE)) as usize;
        let fraction = (position % u64::from(SAMPLE_RATE)) as f64 / f64::from(SAMPLE_RATE);
        let first = f64::from(samples[index.min(frames - 1)]);
        let second = f64::from(samples[(index + 1).min(frames - 1)]);
        let sample = nearest(first + (second - first) * fraction);
        wave.extend_from_slice(&sample.to_le_bytes());
    }
    Ok(wave)
}

fn nearest(value: f64) -> i16 {
    (value + 0.5).floor() as i16
}
