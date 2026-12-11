use std::fmt::Write;

use crate::{MediaError, StreamSegment, TranscodeVariant};

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum PlaylistType {
    #[default]
    Vod,
    Event,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PlaylistOptions {
    pub version: Option<u32>,
    pub target_duration: Option<f64>,
    pub playlist_type: PlaylistType,
    pub media_sequence: u64,
}

/// Generates a complete media playlist from ordered segments.
pub fn media_playlist(
    segments: &[StreamSegment],
    options: PlaylistOptions,
) -> Result<String, MediaError> {
    if options.version == Some(0) {
        return Err(MediaError::InvalidVersion);
    }
    let longest = segments.iter().try_fold(0.0_f64, |longest, segment| {
        if !segment.duration.is_finite() || segment.duration < 0.0 || !valid_uri(&segment.uri) {
            return Err(MediaError::InvalidSegment);
        }
        Ok(longest.max(segment.duration))
    })?;
    let target = options.target_duration.unwrap_or_else(|| longest.ceil());
    if !target.is_finite() || target < 0.0 {
        return Err(MediaError::InvalidDuration);
    }
    let version = options.version.unwrap_or(3);
    let kind = match options.playlist_type {
        PlaylistType::Vod => "VOD",
        PlaylistType::Event => "EVENT",
    };
    let mut output = format!(
        "#EXTM3U\n#EXT-X-VERSION:{version}\n#EXT-X-TARGETDURATION:{target}\n#EXT-X-MEDIA-SEQUENCE:{}\n#EXT-X-PLAYLIST-TYPE:{kind}\n",
        options.media_sequence,
    );
    for segment in segments {
        let duration = format_segment_duration(segment.duration);
        writeln!(output, "#EXTINF:{duration},\n{}", segment.uri)
            .expect("writing to a string cannot fail");
    }
    output.push_str("#EXT-X-ENDLIST\n");
    Ok(output)
}

/// Generates a master playlist containing the given named variants.
pub fn master_playlist(variants: &[TranscodeVariant]) -> Result<String, MediaError> {
    let mut output = String::from("#EXTM3U\n");
    for variant in variants {
        if !super::safe_component(&variant.profile) || !valid_uri(&variant.uri) {
            return Err(MediaError::InvalidProfile);
        }
        writeln!(
            output,
            "#EXT-X-STREAM-INF:BANDWIDTH={},RESOLUTION={}x{},NAME=\"{}\"\n{}",
            variant.bitrate, variant.width, variant.height, variant.profile, variant.uri,
        )
        .expect("writing to a string cannot fail");
    }
    Ok(output)
}

fn format_segment_duration(duration: f64) -> String {
    let duration = duration.abs();
    let rendered = format!("{duration:.6}");
    // A binary float can land exactly between microseconds only at odd
    // multiples of 1/128. JavaScript rounds those ties up, including the
    // cases where Rust's ties-to-even formatting rounds down.
    if (duration * 128.0).rem_euclid(4.0) != 1.0 {
        return rendered;
    }
    let (seconds, fraction) = rendered.split_once('.').expect("fixed decimal point");
    let micros = fraction.parse::<u32>().expect("fixed six-digit fraction") + 1;
    format!("{seconds}.{micros:06}")
}

fn valid_uri(uri: &str) -> bool {
    !uri.is_empty() && !uri.starts_with('#') && !uri.contains(['\0', '\r', '\n'])
}
