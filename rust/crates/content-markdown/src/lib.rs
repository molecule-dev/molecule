//! Markdown content files with validated YAML front matter.

use std::{
    borrow::Cow,
    collections::BTreeMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::LazyLock,
};

use async_trait::async_trait;
use chrono::{
    DateTime, Days, FixedOffset, Local, NaiveDate, NaiveDateTime, SecondsFormat, TimeZone, Utc,
};
use molecule_api::{
    content::{
        ContentProvider, ContentReadOptions, ContentRecord, ContentSource, ContentValidationError,
    },
    middleware::validation::trim_coercion_whitespace,
    timestamp::parse_iso_date_with_rollover,
};
use regex::Regex;
use serde_json::{Map, Value};
use serde_saphyr::{MergeKeyPolicy, Options};

const FENCE: &str = "---";
const MAX_FILE_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum SlugSource {
    #[default]
    FrontMatter,
    Filename,
}

#[derive(Clone, Debug)]
pub struct MarkdownConfig {
    pub extensions: Vec<String>,
    pub recursive: bool,
    pub slug_from: SlugSource,
    pub draft_field: String,
    pub date_field: String,
}

impl Default for MarkdownConfig {
    fn default() -> Self {
        Self {
            extensions: vec![".md".to_owned(), ".markdown".to_owned()],
            recursive: true,
            slug_from: SlugSource::FrontMatter,
            draft_field: "draft".to_owned(),
            date_field: "date".to_owned(),
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct Markdown {
    config: MarkdownConfig,
}

impl Markdown {
    pub fn new(mut config: MarkdownConfig) -> Self {
        for extension in &mut config.extensions {
            *extension = extension.to_lowercase();
        }
        Self { config }
    }

    fn read_directory_sync(
        &self,
        directory: &str,
        options: &ContentReadOptions,
    ) -> Result<Vec<ContentRecord>, ContentValidationError> {
        let root = Path::new(directory);
        let metadata = fs::metadata(root).map_err(|error| directory_error(root, error))?;
        if !metadata.is_dir() {
            return Err(ContentValidationError::new(
                directory,
                "content path is not a directory",
                None,
            ));
        }
        let mut paths = self.list_files(root)?;
        paths.sort_by(|left, right| {
            left.to_string_lossy()
                .encode_utf16()
                .cmp(right.to_string_lossy().encode_utf16())
        });
        let mut records = Vec::new();
        let mut seen = BTreeMap::new();
        for path in paths {
            let name = path.to_string_lossy();
            let source = read_file(&path, &name)?;
            let record = self.parse(
                ContentSource {
                    source: &source,
                    path: &name,
                },
                options,
            )?;
            if let Some(prior) = seen.insert(record.slug.clone(), record.path.clone()) {
                return Err(ContentValidationError::new(
                    &name,
                    format!("slug \"{}\" is already used by {prior}", record.slug),
                    None,
                ));
            }
            if !record.draft || options.include_drafts {
                records.push(record);
            }
        }
        records.sort_by(|left, right| {
            right
                .date
                .cmp(&left.date)
                .then_with(|| left.slug.cmp(&right.slug))
        });
        Ok(records)
    }

    fn list_files(&self, root: &Path) -> Result<Vec<PathBuf>, ContentValidationError> {
        let mut pending = vec![root.to_path_buf()];
        let mut paths = Vec::new();
        while let Some(directory) = pending.pop() {
            for entry in
                fs::read_dir(&directory).map_err(|error| directory_error(&directory, error))?
            {
                let entry = entry.map_err(|error| directory_error(&directory, error))?;
                let path = entry.path();
                let kind = entry
                    .file_type()
                    .map_err(|error| directory_error(&path, error))?;
                if kind.is_dir() && self.config.recursive {
                    pending.push(path);
                } else if kind.is_file() {
                    let extension = path
                        .extension()
                        .and_then(|value| value.to_str())
                        .map_or_else(String::new, |value| format!(".{}", value.to_lowercase()));
                    if self.config.extensions.contains(&extension) {
                        paths.push(path);
                    }
                }
            }
        }
        Ok(paths)
    }
}

#[async_trait]
impl ContentProvider for Markdown {
    fn name(&self) -> &'static str {
        "markdown"
    }

    fn parse(
        &self,
        input: ContentSource<'_>,
        options: &ContentReadOptions,
    ) -> Result<ContentRecord, ContentValidationError> {
        let parts = split_front_matter(input.source, input.path)?;
        let front_matter = parts
            .yaml
            .as_deref()
            .map(|yaml| parse_front_matter(yaml, input.path))
            .transpose()?
            .unwrap_or_default();
        let error = |reason| ContentValidationError::new(input.path, reason, None);
        for field in &options.required_fields {
            let missing = front_matter.get(field).is_none_or(|value| {
                value.is_null()
                    || value
                        .as_str()
                        .is_some_and(|text| trim_coercion_whitespace(text).is_empty())
            });
            if missing {
                return Err(error(format!(
                    "required front-matter field \"{field}\" is missing or empty"
                )));
            }
        }
        let slug = match (self.config.slug_from, front_matter.get("slug")) {
            (SlugSource::FrontMatter, Some(value)) => value
                .as_str()
                .map(str::to_owned)
                .ok_or_else(|| error("slug must be a string".to_owned()))?,
            _ => Path::new(input.path)
                .file_stem()
                .and_then(|stem| stem.to_str())
                .unwrap_or_default()
                .to_lowercase(),
        };
        if !valid_slug(&slug) {
            return Err(error(format!(
                "slug \"{slug}\" is not lowercase letters, digits and hyphens starting with a letter or digit"
            )));
        }
        let draft = front_matter
            .get(&self.config.draft_field)
            .map(|value| {
                value.as_bool().ok_or_else(|| {
                    error(format!("{} must be true or false", self.config.draft_field))
                })
            })
            .transpose()?
            .unwrap_or(false);
        let date = normalized_date(&front_matter, &self.config.date_field, input.path)?;
        let title = front_matter
            .get("title")
            .and_then(Value::as_str)
            .map(str::to_owned);
        Ok(ContentRecord {
            slug,
            path: input.path.to_owned(),
            front_matter,
            body: parts.body,
            draft,
            date,
            title,
        })
    }

    async fn read_directory(
        &self,
        directory: &str,
        options: &ContentReadOptions,
    ) -> Result<Vec<ContentRecord>, ContentValidationError> {
        let provider = self.clone();
        let path = directory.to_owned();
        let options = options.clone();
        tokio::task::spawn_blocking(move || provider.read_directory_sync(&path, &options))
            .await
            .map_err(|_| {
                ContentValidationError::new(
                    directory,
                    "content directory read was interrupted",
                    None,
                )
            })?
    }
}

pub fn content_error(
    path: &str,
    reason: impl Into<String>,
    line: Option<usize>,
) -> ContentValidationError {
    ContentValidationError::new(path, reason, line)
}

#[derive(Debug, PartialEq, Eq)]
pub struct FrontMatter {
    pub yaml: Option<String>,
    pub body: String,
    pub body_line: usize,
}

pub fn split_front_matter(source: &str, path: &str) -> Result<FrontMatter, ContentValidationError> {
    if source.len() > MAX_FILE_BYTES {
        return Err(ContentValidationError::new(
            path,
            "content file exceeds the supported size",
            None,
        ));
    }
    let source = source.strip_prefix('\u{feff}').unwrap_or(source);
    if source
        .split('\n')
        .next()
        .is_none_or(|line| trim_coercion_whitespace(line) != FENCE)
    {
        return Ok(FrontMatter {
            yaml: None,
            body: source.to_owned(),
            body_line: 1,
        });
    }
    let normalized = source.replace("\r\n", "\n");
    let lines: Vec<_> = normalized.split('\n').collect();
    let end = lines
        .iter()
        .enumerate()
        .skip(1)
        .find_map(|(index, line)| (trim_coercion_whitespace(line) == FENCE).then_some(index))
        .ok_or_else(|| {
            ContentValidationError::new(
                path,
                "front matter opened with --- but never closed",
                Some(1),
            )
        })?;
    let yaml = lines[1..end].join("\n");
    let mut body_start = end + 1;
    if lines.get(body_start) == Some(&"") {
        body_start += 1;
    }
    Ok(FrontMatter {
        yaml: Some(yaml),
        body: lines[body_start..].join("\n"),
        body_line: body_start + 1,
    })
}

pub fn parse_front_matter(
    yaml: &str,
    path: &str,
) -> Result<Map<String, Value>, ContentValidationError> {
    if trim_coercion_whitespace(yaml).is_empty() {
        return Ok(Map::new());
    }
    if yaml.len() > MAX_FILE_BYTES {
        return Err(ContentValidationError::new(
            path,
            "front matter exceeds the supported size",
            Some(2),
        ));
    }
    let mut options = Options::default();
    options.merge_keys = MergeKeyPolicy::AsOrdinary;
    let parsed: Value = serde_saphyr::from_str_with_options(yaml, options).map_err(|error| {
        let line = error
            .location()
            .and_then(|position| usize::try_from(position.line()).ok())
            .map(|line| line.saturating_add(1))
            .or(Some(2));
        ContentValidationError::new(path, "front matter is not valid YAML", line)
    })?;
    if let Value::Object(mapping) = parsed {
        Ok(mapping)
    } else {
        Err(ContentValidationError::new(
            path,
            "front matter must be a YAML mapping (key: value lines)",
            Some(2),
        ))
    }
}

pub fn valid_slug(slug: &str) -> bool {
    let allowed = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    let mut bytes = slug.bytes();
    bytes.next().is_some_and(allowed) && bytes.all(|byte| allowed(byte) || byte == b'-')
}

fn normalized_date(
    mapping: &Map<String, Value>,
    field: &str,
    path: &str,
) -> Result<Option<String>, ContentValidationError> {
    let Some(raw) = mapping
        .get(field)
        .filter(|value| !value.is_null() && value.as_str() != Some(""))
    else {
        return Ok(None);
    };
    let date = match raw {
        Value::String(value) => parse_date(value),
        Value::Number(value) => parse_date(&value.to_string()),
        _ => None,
    };
    date.map(|date| Some(date.to_rfc3339_opts(SecondsFormat::Millis, true)))
        .ok_or_else(|| {
            ContentValidationError::new(path, format!("{field} is not a date: {raw}"), None)
        })
}

fn parse_date(value: &str) -> Option<DateTime<Utc>> {
    if matches!(value.as_bytes().get(10), Some(b'T' | b't')) {
        let date = parse_iso_date_with_rollover(value.get(..10)?).ok()?;
        return parse_iso_date_time(date, value.get(11..)?);
    }
    if let Ok(timestamp) =
        DateTime::parse_from_rfc3339(value).or_else(|_| DateTime::parse_from_rfc2822(value))
    {
        return Some(timestamp.to_utc());
    }
    for format in [
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%dT%H:%M",
        "%Y-%m-%d %H:%M",
    ] {
        if let Ok(timestamp) = NaiveDateTime::parse_from_str(value, format) {
            return local_date(timestamp);
        }
    }
    let trimmed = trim_coercion_whitespace(value);
    if trimmed.len() <= 3 && trimmed.bytes().all(|byte| byte.is_ascii_digit()) {
        // Short decimal strings use the legacy local calendar. Four-digit
        // strings below continue to use the date-only ISO rules.
        let number = trimmed.parse::<u32>().ok()?;
        let (year, month) = match number {
            0 => (2000, 1),
            1..=12 => (2001, number),
            13..=31 => return None,
            32..=49 => (2000 + number as i32, 1),
            50..=99 => (1900 + number as i32, 1),
            _ => (number as i32, 1),
        };
        return local_date(NaiveDate::from_ymd_opt(year, month, 1)?.and_hms_opt(0, 0, 0)?);
    }
    let day = match trimmed.len() {
        4 => Cow::Owned(format!("{trimmed}-01-01")),
        7 => Cow::Owned(format!("{trimmed}-01")),
        _ => Cow::Borrowed(trimmed),
    };
    let iso = parse_iso_date_with_rollover(&day).ok().or_else(|| {
        trimmed
            .starts_with(['+', '-'])
            .then(|| NaiveDate::parse_from_str(&day, "%Y-%m-%d").ok())
            .flatten()
    });
    if let Some(date) = iso {
        let midnight = date.and_hms_opt(0, 0, 0)?;
        return if trimmed.len() == value.len() {
            Some(midnight.and_utc())
        } else {
            local_date(midnight)
        };
    }
    if let Some(date) = parse_legacy_numeric_date(trimmed) {
        return local_date(date.and_hms_opt(0, 0, 0)?);
    }
    for format in ["%b %e, %Y", "%B %e, %Y", "%e %b %Y", "%e %B %Y"] {
        if let Ok(date) = NaiveDate::parse_from_str(trimmed, format) {
            return local_date(date.and_hms_opt(0, 0, 0)?);
        }
    }
    None
}

fn parse_legacy_numeric_date(value: &str) -> Option<NaiveDate> {
    let mut parts = value.split(['-', '/', '.']);
    let number = |part: &str| {
        if part.bytes().all(|byte| byte.is_ascii_digit()) {
            part.parse::<u32>().ok()
        } else {
            None
        }
    };
    let first = number(parts.next()?)?;
    let second = number(parts.next()?)?;
    let third = match parts.next() {
        Some(part) => Some(number(part)?),
        None => None,
    };
    if parts.next().is_some() {
        return None;
    }
    let (year, month, day) = if (1..=31).contains(&first) {
        (third.unwrap_or(2001), first, second)
    } else {
        (first, second, third.unwrap_or(1))
    };
    let year = match year {
        0..=49 => year + 2000,
        50..=99 => year + 1900,
        _ => year,
    };
    if !(1..=31).contains(&day) {
        return None;
    }
    NaiveDate::from_ymd_opt(i32::try_from(year).ok()?, month, 1)?
        .checked_add_days(Days::new(u64::from(day - 1)))
}

fn parse_iso_date_time(date: NaiveDate, time: &str) -> Option<DateTime<Utc>> {
    static TIME: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"\A(?P<hour>[0-9]{2}):(?P<minute>[0-9]{2})",
            r"(?::(?P<second>[0-9]{2})(?:\.(?P<fraction>[0-9]+))?)?",
            r"(?:(?P<utc>[Zz])|(?P<sign>[+-])(?P<offset_hour>[0-9]{2}):?(?P<offset_minute>[0-9]{2}))?\z",
        ))
        .expect("valid ISO time syntax")
    });
    let fields = TIME.captures(time)?;
    let number = |name| {
        fields
            .name(name)
            .and_then(|field| field.as_str().parse::<u32>().ok())
    };
    let hour = number("hour")?;
    let minute = number("minute")?;
    let second = number("second").unwrap_or(0);
    let fraction = fields.name("fraction").map_or("", |field| field.as_str());
    let milliseconds = fraction
        .bytes()
        .zip([100, 10, 1])
        .map(|(digit, place)| u32::from(digit - b'0') * place)
        .sum();
    let local = if hour == 24
        && minute == 0
        && second == 0
        && fraction.bytes().all(|digit| digit == b'0')
    {
        date.succ_opt()?.and_hms_opt(0, 0, 0)?
    } else {
        date.and_hms_milli_opt(hour, minute, second, milliseconds)?
    };

    let Some(sign) = fields.name("sign") else {
        return if fields.name("utc").is_some() {
            Some(local.and_utc())
        } else {
            local_date(local)
        };
    };
    let hours = number("offset_hour")?;
    let minutes = number("offset_minute")?;
    if hours >= 24 || minutes >= 60 {
        return None;
    }
    let seconds = (hours * 3600 + minutes * 60) as i32;
    let offset = if sign.as_str() == "-" {
        FixedOffset::west_opt(seconds)
    } else {
        FixedOffset::east_opt(seconds)
    }?;
    Some(offset.from_local_datetime(&local).single()?.to_utc())
}

fn local_date(timestamp: NaiveDateTime) -> Option<DateTime<Utc>> {
    if let Some(earliest) = Local.from_local_datetime(&timestamp).earliest() {
        return Some(earliest.to_utc());
    }
    // A clock jump can skip the requested wall time. Use the preceding offset
    // so the result advances by the gap, as it does when JavaScript reads it.
    let previous = timestamp.checked_sub_days(Days::new(1))?;
    let before_gap = Local.from_local_datetime(&previous).earliest()?;
    before_gap
        .offset()
        .from_local_datetime(&timestamp)
        .single()
        .map(|timestamp| timestamp.to_utc())
}

fn directory_error(path: &Path, error: std::io::Error) -> ContentValidationError {
    ContentValidationError::new(
        &path.to_string_lossy(),
        format!("content directory cannot be read: {error}"),
        None,
    )
}

fn read_file(path: &Path, name: &str) -> Result<String, ContentValidationError> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let mut source = Vec::new();
    options
        .open(path)
        .and_then(|file| {
            if !file.metadata()?.is_file() {
                return Err(std::io::Error::other("path is not a regular file"));
            }
            file.take(MAX_FILE_BYTES as u64 + 1)
                .read_to_end(&mut source)
        })
        .map_err(|error| {
            ContentValidationError::new(name, format!("content file cannot be read: {error}"), None)
        })?;
    if source.len() > MAX_FILE_BYTES {
        return Err(ContentValidationError::new(
            name,
            "content file exceeds the supported size",
            None,
        ));
    }
    Ok(String::from_utf8_lossy(&source).into_owned())
}
