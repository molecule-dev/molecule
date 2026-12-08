use std::io::Cursor;

use hound::{SampleFormat, WavReader};
use molecule_api::{
    ai_speech::pcm::{MAX_AUDIO, SAMPLE_RATE},
    http::HttpError,
};

pub(super) fn samples(audio: &[u8]) -> Result<Vec<f32>, HttpError> {
    if audio.len() > MAX_AUDIO {
        return Err(HttpError::InvalidRequest);
    }
    let mut wav = WavReader::new(Cursor::new(audio)).map_err(|_| HttpError::InvalidRequest)?;
    let format = wav.spec();
    let channels = usize::from(format.channels);
    if !(1..=32).contains(&channels)
        || !(1_000..=384_000).contains(&format.sample_rate)
        || !matches!(format.bits_per_sample, 8 | 16 | 24 | 32)
        || (format.sample_format == SampleFormat::Float && format.bits_per_sample != 32)
        || wav.duration() == 0
    {
        return Err(HttpError::InvalidRequest);
    }
    let frames = u64::from(wav.duration());
    let count = frames * u64::from(SAMPLE_RATE) / u64::from(format.sample_rate);
    if frames > (MAX_AUDIO / 4) as u64 || count > (MAX_AUDIO / 4) as u64 {
        return Err(HttpError::InvalidRequest);
    }
    let mono = match format.sample_format {
        SampleFormat::Int => {
            let scale = (1u64 << (format.bits_per_sample - 1)) as f64;
            mix(
                wav.samples::<i32>()
                    .map(|value| value.map(|sample| f64::from(sample) / scale)),
                channels,
                frames as usize,
            )?
        }
        SampleFormat::Float => mix(
            wav.samples::<f32>().map(|value| value.map(f64::from)),
            channels,
            frames as usize,
        )?,
    };
    if format.sample_rate == SAMPLE_RATE {
        return Ok(mono);
    }
    Ok((0..count)
        .map(|index| {
            let source = index * u64::from(format.sample_rate);
            let first = (source / u64::from(SAMPLE_RATE)) as usize;
            let fraction = (source % u64::from(SAMPLE_RATE)) as f64 / f64::from(SAMPLE_RATE);
            let a = f64::from(mono[first]);
            let b = f64::from(mono[(first + 1).min(mono.len() - 1)]);
            (a + (b - a) * fraction) as f32
        })
        .collect())
}

fn mix(
    mut samples: impl Iterator<Item = hound::Result<f64>>,
    channels: usize,
    frames: usize,
) -> Result<Vec<f32>, HttpError> {
    let mut output = Vec::with_capacity(frames);
    for _ in 0..frames {
        let mut total = 0.0;
        for _ in 0..channels {
            let sample = samples
                .next()
                .and_then(Result::ok)
                .filter(|sample| sample.is_finite())
                .ok_or(HttpError::InvalidRequest)?;
            total += sample;
        }
        output.push((total / f64::from(channels as u32)) as f32);
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use hound::{WavSpec, WavWriter};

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
