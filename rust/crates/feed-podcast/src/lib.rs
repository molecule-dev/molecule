//! Podcast RSS with iTunes and optional Podcast Index metadata.

use std::{fmt, future::Future};

use chrono::{DateTime, Utc};
use http::{HeaderValue, Response, StatusCode, header};
use molecule_api_feed_rss::{Format, escape_url, to_duration, to_rfc822};
use serde::{Deserialize, Serialize};

pub use molecule_api_feed_rss::{Owner, ShowType, escape_xml, wrap_cdata};

const ITUNES_NS: &str = "http://www.itunes.com/dtds/podcast-1.0.dtd";
const PODCAST_NS: &str = "https://podcastindex.org/namespace/1.0";
const ATOM_NS: &str = "http://www.w3.org/2005/Atom";
const CONTENT_NS: &str = "http://purl.org/rss/1.0/modules/content/";

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Podcast {
    pub title: String,
    pub link: String,
    pub description: String,
    pub language: Option<String>,
    pub copyright: Option<String>,
    pub author: Option<String>,
    pub image_url: Option<String>,
    pub categories: Vec<Category>,
    pub explicit: Option<bool>,
    #[serde(rename = "type")]
    pub show_type: Option<ShowType>,
    pub owner: Option<Owner>,
    pub feed_url: Option<String>,
    pub last_build_date: Option<String>,
    pub episodes: Vec<Episode>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Category {
    pub text: String,
    pub sub_text: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EpisodeType {
    #[default]
    Full,
    Trailer,
    Bonus,
}

impl EpisodeType {
    fn as_str(self) -> &'static str {
        match self {
            Self::Full => "full",
            Self::Trailer => "trailer",
            Self::Bonus => "bonus",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Enclosure {
    pub url: String,
    pub length: f64,
    #[serde(rename = "type")]
    pub media_type: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TranscriptRel {
    Captions,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Transcript {
    pub url: String,
    #[serde(rename = "type")]
    pub media_type: String,
    pub language: Option<String>,
    pub rel: Option<TranscriptRel>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Episode {
    pub guid: String,
    pub title: String,
    pub link: Option<String>,
    pub description: Option<String>,
    pub content_encoded: Option<String>,
    pub author: Option<String>,
    pub image_url: Option<String>,
    pub published_at: Option<String>,
    pub duration_seconds: Option<f64>,
    pub episode_number: Option<u32>,
    pub season_number: Option<u32>,
    pub episode_type: Option<EpisodeType>,
    pub explicit: Option<bool>,
    pub enclosure: Enclosure,
    #[serde(default)]
    pub transcripts: Vec<Transcript>,
}

pub struct Options {
    pub include_podcast_namespace: bool,
    pub build_date: Option<DateTime<Utc>>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            include_podcast_namespace: true,
            build_date: None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PodcastError {
    InvalidDate,
    InvalidDuration,
}

impl fmt::Display for PodcastError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidDate => "invalid RSS timestamp",
            Self::InvalidDuration => "duration must be a non-negative finite number",
        })
    }
}

impl std::error::Error for PodcastError {}

pub fn format_itunes_duration(value: f64) -> Result<String, PodcastError> {
    let value = to_duration(Some(value)).ok_or(PodcastError::InvalidDuration)?;
    Ok(value
        .strip_prefix("00:")
        .map_or(value.clone(), str::to_owned))
}

pub fn format_rfc822(value: &str) -> Result<String, PodcastError> {
    to_rfc822(Some(value)).ok_or(PodcastError::InvalidDate)
}

pub fn serialize_podcast(podcast: &Podcast, options: &Options) -> Result<String, PodcastError> {
    let generated = options.build_date.map(|date| date.to_rfc3339());
    let date = generated
        .as_deref()
        .or_else(|| nonempty(podcast.last_build_date.as_deref()))
        .map_or_else(
            || Ok(Utc::now().format("%a, %d %b %Y %H:%M:%S GMT").to_string()),
            format_rfc822,
        )?;
    let mut namespaces = format!(
        "xmlns:itunes=\"{ITUNES_NS}\" xmlns:atom=\"{ATOM_NS}\" xmlns:content=\"{CONTENT_NS}\""
    );
    if options.include_podcast_namespace {
        namespaces.push_str(&format!(" xmlns:podcast=\"{PODCAST_NS}\""));
    }
    let mut lines = vec![
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>".to_owned(),
        format!("<rss version=\"2.0\" {namespaces}>"),
        "<channel>".to_owned(),
        text("title", &podcast.title),
        url_text("link", &podcast.link),
        cdata("description", &podcast.description),
        text("language", podcast.language.as_deref().unwrap_or("en")),
        text("lastBuildDate", &date),
        text("generator", "@molecule/api-feed-podcast"),
    ];
    optional_text(&mut lines, "copyright", podcast.copyright.as_deref());
    if let Some(url) = nonempty(podcast.feed_url.as_deref()) {
        lines.push(format!(
            "<atom:link href=\"{}\" rel=\"self\" type=\"application/rss+xml\"/>",
            escape_url(Some(url))
        ));
    }
    optional_text(&mut lines, "itunes:author", podcast.author.as_deref());
    lines.push(cdata("itunes:summary", &podcast.description));
    if let Some(image) = nonempty(podcast.image_url.as_deref()) {
        lines.extend([
            format!("<itunes:image href=\"{}\"/>", escape_url(Some(image))),
            "<image>".to_owned(),
            url_text("url", image),
            text("title", &podcast.title),
            url_text("link", &podcast.link),
            "</image>".to_owned(),
        ]);
    }
    for category in &podcast.categories {
        let text = escape_xml(Some(&category.text));
        if let Some(sub) = nonempty(category.sub_text.as_deref()) {
            lines.extend([
                format!("<itunes:category text=\"{text}\">"),
                format!("<itunes:category text=\"{}\"/>", escape_xml(Some(sub))),
                "</itunes:category>".to_owned(),
            ]);
        } else {
            lines.push(format!("<itunes:category text=\"{text}\"/>"));
        }
    }
    lines.push(text(
        "itunes:explicit",
        flag(podcast.explicit.unwrap_or(false)),
    ));
    optional_text(
        &mut lines,
        "itunes:type",
        podcast.show_type.map(ShowType::as_str),
    );
    if let Some(owner) = &podcast.owner {
        lines.extend([
            "<itunes:owner>".to_owned(),
            text("itunes:name", &owner.name),
            text("itunes:email", &owner.email),
            "</itunes:owner>".to_owned(),
        ]);
    }
    for episode in &podcast.episodes {
        episode_xml(&mut lines, episode, options.include_podcast_namespace)?;
    }
    lines.extend(["</channel>".to_owned(), "</rss>".to_owned()]);
    Ok(lines.join("\n"))
}

fn episode_xml(
    lines: &mut Vec<String>,
    episode: &Episode,
    podcast_namespace: bool,
) -> Result<(), PodcastError> {
    lines.extend([
        "<item>".to_owned(),
        text("title", &episode.title),
        format!(
            "<guid isPermaLink=\"false\">{}</guid>",
            escape_xml(Some(&episode.guid))
        ),
    ]);
    if let Some(url) = nonempty(episode.link.as_deref()) {
        lines.push(url_text("link", url));
    }
    if let Some(date) = nonempty(episode.published_at.as_deref()) {
        lines.push(text("pubDate", &format_rfc822(date)?));
    }
    optional_text(lines, "itunes:author", episode.author.as_deref());
    if let Some(description) = &episode.description {
        lines.extend([
            cdata("description", description),
            cdata("itunes:summary", description),
        ]);
    }
    if let Some(content) = &episode.content_encoded {
        lines.push(cdata("content:encoded", content));
    }
    if let Some(image) = nonempty(episode.image_url.as_deref()) {
        lines.push(format!(
            "<itunes:image href=\"{}\"/>",
            escape_url(Some(image))
        ));
    }
    if let Some(duration) = episode.duration_seconds {
        lines.push(text("itunes:duration", &format_itunes_duration(duration)?));
    }
    for (tag, number) in [
        ("itunes:episode", episode.episode_number),
        ("itunes:season", episode.season_number),
    ] {
        if let Some(number) = number {
            lines.push(text(tag, &number.to_string()));
        }
    }
    lines.push(text(
        "itunes:episodeType",
        episode.episode_type.unwrap_or_default().as_str(),
    ));
    if let Some(explicit) = episode.explicit {
        lines.push(text("itunes:explicit", flag(explicit)));
    }
    let url = escape_url(Some(&episode.enclosure.url));
    let media = escape_xml(Some(&episode.enclosure.media_type));
    let length = episode.enclosure.length.floor().max(0.0);
    lines.push(format!(
        "<enclosure url=\"{url}\" length=\"{length}\" type=\"{media}\"/>"
    ));
    if podcast_namespace {
        lines.extend(episode.transcripts.iter().map(transcript_xml));
    }
    lines.push("</item>".to_owned());
    Ok(())
}

fn transcript_xml(transcript: &Transcript) -> String {
    let url = escape_url(Some(&transcript.url));
    let kind = escape_xml(Some(&transcript.media_type));
    let mut element = format!("<podcast:transcript url=\"{url}\" type=\"{kind}\"");
    if let Some(language) = nonempty(transcript.language.as_deref()) {
        element.push_str(&format!(" language=\"{}\"", escape_xml(Some(language))));
    }
    if transcript.rel.is_some() {
        element.push_str(" rel=\"captions\"");
    }
    element.push_str("/>");
    element
}

fn text(tag: &str, value: &str) -> String {
    format!("<{tag}>{}</{tag}>", escape_xml(Some(value)))
}
fn url_text(tag: &str, value: &str) -> String {
    format!("<{tag}>{}</{tag}>", escape_url(Some(value)))
}
fn cdata(tag: &str, value: &str) -> String {
    format!("<{tag}>{}</{tag}>", wrap_cdata(Some(value)))
}
fn nonempty(value: Option<&str>) -> Option<&str> {
    value.filter(|value| !value.is_empty())
}
fn flag(flag: bool) -> &'static str {
    if flag { "true" } else { "false" }
}
fn optional_text(lines: &mut Vec<String>, tag: &str, value: Option<&str>) {
    if let Some(value) = nonempty(value) {
        lines.push(text(tag, value));
    }
}

#[derive(Debug)]
pub enum HandlerError<E> {
    Load(E),
    Serialize(PodcastError),
}

impl<E: fmt::Display> fmt::Display for HandlerError<E> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Load(error) => error.fmt(formatter),
            Self::Serialize(error) => error.fmt(formatter),
        }
    }
}

impl<E: std::error::Error + 'static> std::error::Error for HandlerError<E> {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Load(error) => Some(error),
            Self::Serialize(error) => Some(error),
        }
    }
}

pub struct PodcastFeedHandler<F> {
    load: F,
    options: Options,
}

impl<F> PodcastFeedHandler<F> {
    pub fn new(load: F, options: Options) -> Self {
        Self { load, options }
    }

    pub async fn handle<'a, E, T>(&self, id: &'a str) -> Result<Response<String>, HandlerError<E>>
    where
        F: Fn(&'a str) -> T,
        T: Future<Output = Result<Option<Podcast>, E>>,
    {
        let podcast = (self.load)(id).await.map_err(HandlerError::Load)?;
        let (status, content_type, body) = match podcast {
            Some(podcast) => (
                StatusCode::OK,
                Format::Rss.content_type(),
                serialize_podcast(&podcast, &self.options).map_err(HandlerError::Serialize)?,
            ),
            None => (
                StatusCode::NOT_FOUND,
                "text/plain; charset=utf-8",
                "Podcast not found".to_owned(),
            ),
        };
        let mut response = Response::new(body);
        *response.status_mut() = status;
        response
            .headers_mut()
            .insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
        Ok(response)
    }
}
