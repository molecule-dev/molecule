use std::{
    collections::HashSet,
    ffi::OsString,
    path::{Path, PathBuf},
};

use crate::{
    Channel, Effect, Error, Format, Options, Parameter, Session, assert_safe_channel_id,
    sanitize_audio_path,
};

pub(crate) struct Plan {
    pub sources: Vec<PathBuf>,
    pub graph: String,
    pub output: String,
}

impl Plan {
    pub fn arguments(self, session: &Session, options: &Options) -> Vec<OsString> {
        let mut args = vec![
            "-filter_complex".into(),
            self.graph.into(),
            "-map".into(),
            format!("[{}]", self.output).into(),
        ];
        args.extend([
            "-t".into(),
            session.duration.to_string().into(),
            "-ar".into(),
            options.sample_rate.to_string().into(),
            "-ac".into(),
            options.channels.to_string().into(),
        ]);
        let codec = match options.format {
            Format::Wav => "pcm_s16le",
            Format::Mp3 => "libmp3lame",
            Format::Flac => "flac",
        };
        args.extend([
            "-c:a".into(),
            codec.into(),
            "-f".into(),
            options.format.extension().into(),
        ]);
        if options.format == Format::Mp3 {
            args.extend(["-b:a".into(), options.bitrate.clone().into()]);
        }
        args
    }
}

pub(crate) fn plan(session: &Session, options: &Options) -> Result<Plan, Error> {
    if !(0.001..=86_400.0).contains(&session.duration)
        || !(8000..=192_000).contains(&options.sample_rate)
        || !matches!(options.channels, 1 | 2)
        || session.channels.len() > 128
        || session
            .channels
            .iter()
            .map(|channel| channel.clips.len())
            .sum::<usize>()
            > 512
        || !bounded(session.master_volume, 0.0, 16.0)
        || options.format == Format::Mp3 && !bitrate(&options.bitrate)
    {
        return Err(Error::InvalidSession);
    }
    let mut sources = Vec::new();
    let mut graph = Vec::new();
    let mut labels = Vec::new();
    let mut ids = HashSet::new();
    for channel in &session.channels {
        assert_safe_channel_id(&channel.id)?;
        if !ids.insert(&channel.id)
            || !bounded(channel.volume, 0.0, 16.0)
            || !bounded(channel.pan, -1.0, 1.0)
            || channel.effects.len() > 32
        {
            return Err(Error::InvalidSession);
        }
        for effect in &channel.effects {
            effect_filter(effect)?;
        }
        for clip in &channel.clips {
            sanitize_audio_path(&clip.audio_url)?;
            if !(0.0..=86_400.0).contains(&clip.start_time)
                || !(0.001..=86_400.0).contains(&clip.duration)
                || !bounded(clip.source_offset, 0.0, 86_400.0)
            {
                return Err(Error::InvalidSession);
            }
        }
        if channel.muted || channel.clips.is_empty() {
            continue;
        }
        labels.push(channel_graph(channel, &mut graph, &mut sources)?);
    }
    let label = "mix";
    match labels.len() {
        0 => {
            let layout = if options.channels == 1 {
                "mono"
            } else {
                "stereo"
            };
            graph.push(format!(
                "anullsrc=channel_layout={layout}:sample_rate={}[{label}]",
                options.sample_rate
            ));
        }
        1 => graph.push(format!("{}anull[{label}]", labels[0])),
        _ => graph.push(format!(
            "{}amix=inputs={}:duration=longest:dropout_transition=0[{label}]",
            labels.concat(),
            labels.len()
        )),
    }
    let mut gain = vec![format!("apad=whole_dur={}", session.duration)];
    if let Some(volume) = session.master_volume.filter(|value| *value != 1.0) {
        gain.push(format!("volume={volume}"));
    }
    graph.push(format!("[{label}]{}[rendered]", gain.join(",")));
    Ok(Plan {
        sources,
        graph: graph.join(";"),
        output: "rendered".to_owned(),
    })
}

pub(crate) fn command(
    session: &Session,
    options: &Options,
    output_path: &Path,
) -> Result<(Vec<OsString>, String, String), Error> {
    sanitize_audio_path(output_path)?;
    let plan = plan(session, options)?;
    let filter_graph = plan.graph.clone();
    let output_stream_label = plan.output.clone();
    let mut args: Vec<OsString> = ["-nostdin", "-y", "-hide_banner", "-loglevel", "error"]
        .map(Into::into)
        .to_vec();
    for source in &plan.sources {
        args.extend([
            "-protocol_whitelist".into(),
            "file".into(),
            "-format_whitelist".into(),
            "wav,mp3,flac,ogg,aac,aiff".into(),
            "-i".into(),
            source.as_os_str().to_owned(),
        ]);
    }
    args.extend(plan.arguments(session, options));
    args.push(output_path.as_os_str().to_owned());
    Ok((args, filter_graph, output_stream_label))
}

fn channel_graph(
    channel: &Channel,
    graph: &mut Vec<String>,
    sources: &mut Vec<PathBuf>,
) -> Result<String, Error> {
    let mut labels = Vec::new();
    for (index, clip) in channel.clips.iter().enumerate() {
        if !(0.0..=86_400.0).contains(&clip.start_time)
            || !(0.001..=86_400.0).contains(&clip.duration)
            || !bounded(clip.source_offset, 0.0, 86_400.0)
        {
            return Err(Error::InvalidSession);
        }
        let input = sources.len();
        let output = format!("clip_{}_{index}", channel.id);
        let mut trim = Vec::new();
        if let Some(offset) = clip.source_offset.filter(|offset| *offset > 0.0) {
            trim.push(format!("atrim=start={offset}"));
            trim.push("asetpts=PTS-STARTPTS".to_owned());
        }
        trim.push(format!("atrim=duration={}", clip.duration));
        trim.push("asetpts=PTS-STARTPTS".into());
        trim.push("aformat=channel_layouts=stereo".into());
        let delay = (clip.start_time * 1000.0).round() as u64;
        if delay > 0 {
            trim.push(format!("adelay={delay}:all=1"));
        }
        graph.push(format!("[{input}:a]{}[{output}]", trim.join(",")));
        labels.push(format!("[{output}]"));
        sources.push(clip.audio_url.clone());
    }
    let mixed = format!("channel_{}_mix", channel.id);
    if labels.len() == 1 {
        graph.push(format!("{}anull[{mixed}]", labels[0]));
    } else {
        graph.push(format!(
            "{}amix=inputs={}:duration=longest:dropout_transition=0[{mixed}]",
            labels.concat(),
            labels.len()
        ));
    }
    let mut effects = Vec::new();
    if let Some(volume) = channel.volume.filter(|value| *value != 1.0) {
        effects.push(format!("volume={volume}"));
    }
    if let Some(pan) = channel.pan.filter(|value| *value != 0.0) {
        effects.push(format!(
            "pan=stereo|c0={:.4}*c0|c1={:.4}*c1",
            1.0 - pan,
            1.0 + pan
        ));
    }
    for effect in &channel.effects {
        if let Some(filter) = effect_filter(effect)? {
            effects.push(filter);
        }
    }
    if effects.is_empty() {
        return Ok(format!("[{mixed}]"));
    }
    let output = format!("channel_{}_out", channel.id);
    graph.push(format!("[{mixed}]{}[{output}]", effects.join(",")));
    Ok(format!("[{output}]"))
}

fn effect_filter(effect: &Effect) -> Result<Option<String>, Error> {
    let parameter = |names: &[&str], fallback: f64, range: std::ops::RangeInclusive<f64>| {
        let value = names.iter().find_map(|name| effect.params.get(*name));
        let value = match value {
            Some(Parameter::Number(value)) => *value,
            Some(Parameter::Text(value)) => value.parse().map_err(|_| Error::InvalidSession)?,
            None => fallback,
        };
        if range.contains(&value) {
            Ok(value)
        } else {
            Err(Error::InvalidSession)
        }
    };
    Ok(match effect.kind.as_str() {
        "gain" if effect.params.contains_key("gain") || effect.params.contains_key("value") => {
            Some(format!(
                "volume={}",
                parameter(&["gain", "value"], 1.0, 0.0..=16.0)?
            ))
        }
        "lowpass" | "highpass" => Some(format!(
            "{}=f={}",
            effect.kind,
            parameter(&["frequency", "f"], 1000.0, 1.0..=96_000.0)?
        )),
        "reverb" => Some(format!(
            "aecho=0.8:0.9:{}:{}",
            parameter(&["delays"], 60.0, 1.0..=90_000.0)?,
            parameter(&["decays"], 0.4, 0.0..=1.0)?
        )),
        _ => None,
    })
}

fn bounded(value: Option<f64>, low: f64, high: f64) -> bool {
    value.is_none_or(|value| (low..=high).contains(&value))
}

fn bitrate(value: &str) -> bool {
    value
        .strip_suffix('k')
        .and_then(|number| number.parse::<u16>().ok())
        .is_some_and(|number| (8..=320).contains(&number))
}
