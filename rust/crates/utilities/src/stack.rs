//! Stable error fingerprints for V8 and SpiderMonkey stacks.

use std::collections::BTreeMap;
use std::sync::LazyLock;

use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};

const ANONYMOUS: &str = "<anonymous>";
const UNKNOWN: &str = "<unknown>";
const EVAL: &str = "<eval>";

static V8: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*at\s+(?:(.+?)\s+\()?(.*?)\)?$").expect("valid V8 expression")
});
static ALIAS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s+\[as\s+[^\]]+\]\s*$").expect("valid alias expression"));
static EVAL_AT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\beval at\b").expect("valid call expression"));
static INNER_EVAL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"eval at .+?, (.+)$").expect("valid V8 eval expression"));
static MOZ_EVAL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r">\s*(?:eval|Function)(?:\s+|:)(.+)$").expect("valid Firefox eval expression")
});
static FRAME_START: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*at\b").expect("valid frame prefix expression"));

/// One parsed stack line. Raw text is retained for presentation to the caller.
#[derive(Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Frame {
    pub function: String,
    pub file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub column: Option<u64>,
    pub is_eval: bool,
    pub is_native: bool,
    pub raw: String,
}

/// The function and path fields that participate in a fingerprint.
#[derive(Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct NormalizedFrame {
    pub function: String,
    pub file: String,
}

/// The parts of an error used for grouping.
#[derive(Deserialize, Serialize)]
pub struct Input {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stack: Option<String>,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
}

impl AsRef<Input> for Input {
    fn as_ref(&self) -> &Input {
        self
    }
}

/// A custom path transformation that runs after the built-in normalizers.
pub type PathNormalizer<'a> = &'a dyn Fn(&str) -> String;

/// Controls grouping breadth and path normalization.
pub struct Options<'a> {
    pub top_frames: usize,
    pub path_normalizers: &'a [PathNormalizer<'a>],
    pub include_type: bool,
    pub include_message: bool,
}

impl Default for Options<'_> {
    fn default() -> Self {
        Self {
            top_frames: 5,
            path_normalizers: &[],
            include_type: true,
            include_message: false,
        }
    }
}

/// A group of matching errors and the first representative error.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Group<'a, T = Input> {
    pub fingerprint: String,
    pub count: usize,
    pub sample_error: &'a T,
}

/// Parse standard V8 and SpiderMonkey frames while preserving unknown lines.
pub fn parse_frames(stack: Option<&str>) -> Vec<Frame> {
    let mut lines = stack
        .unwrap_or_default()
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .peekable();
    if lines
        .peek()
        .is_some_and(|line| !line.contains('@') && !FRAME_START.is_match(line))
    {
        lines.next();
    }
    lines
        .map(|raw| {
            if let Some(frame) = parse_v8(raw).or_else(|| parse_moz(raw)) {
                return frame;
            }
            Frame {
                function: UNKNOWN.to_owned(),
                file: raw.to_owned(),
                line: None,
                column: None,
                is_eval: false,
                is_native: false,
                raw: raw.to_owned(),
            }
        })
        .collect()
}

fn parse_v8(raw: &str) -> Option<Frame> {
    if !raw.starts_with("at ") {
        return None;
    }
    let captures = V8.captures(raw)?;
    let mut location = captures.get(2).map_or("", |value| value.as_str().trim());
    if let Some(stripped) = location.strip_prefix('(') {
        location = stripped;
    }
    if raw == "at <anonymous>" {
        location = "";
    }
    let captured_name = captures
        .get(1)
        .map_or(ANONYMOUS, |value| value.as_str().trim());
    let is_eval = captured_name == "eval" || EVAL_AT.is_match(location);
    if is_eval {
        if let Some(evaluated) = INNER_EVAL.captures(location).and_then(|value| value.get(1)) {
            location = evaluated.as_str();
        }
    }
    let mut name = ALIAS.replace(captured_name, "");
    if location.is_empty() && captured_name.contains(':') {
        location = captured_name;
        name = ANONYMOUS.into();
    }
    if name.ends_with(".<anonymous>") {
        name = ANONYMOUS.into();
    }
    let (file, line, column) = split_location(location);
    Some(Frame {
        function: name.into_owned(),
        file: file.to_owned(),
        line,
        column,
        is_eval,
        is_native: file.starts_with("node:") || file == "native" || raw.contains("(native)"),
        raw: raw.to_owned(),
    })
}

fn parse_moz(raw: &str) -> Option<Frame> {
    let (function, rest) = raw.split_once('@')?;
    if rest.is_empty() || rest.contains('\r') {
        return None;
    }
    let function = function.trim();
    let rest = rest.trim();
    let evaluated = MOZ_EVAL.captures(rest).and_then(|value| value.get(1));
    let (file, line, column) = split_location(evaluated.map_or(rest, |value| value.as_str()));
    Some(Frame {
        function: if function.is_empty() {
            ANONYMOUS
        } else {
            function
        }
        .to_owned(),
        file: file.to_owned(),
        line,
        column,
        is_eval: evaluated.is_some(),
        is_native: file.starts_with("node:") || file == "native",
        raw: raw.to_owned(),
    })
}

fn split_location(location: &str) -> (&str, Option<u64>, Option<u64>) {
    let location = location.trim();
    let Some((head, tail)) = numeric_suffix(location) else {
        return (location, None, None);
    };
    if let Some((path, line)) = numeric_suffix(head) {
        (path, Some(line), Some(tail))
    } else {
        (head, Some(tail), None)
    }
}

fn numeric_suffix(location: &str) -> Option<(&str, u64)> {
    let (head, tail) = location.rsplit_once(':')?;
    if tail.is_empty() || !tail.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    Some((head, tail.parse().ok()?))
}

static TMP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/(?:private/)?var/folders/[^/]+/[^/]+/T/")
        .expect("valid temporary path expression")
});
static DOT_HASH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\.[a-f0-9]{6,32}(\.[a-z]+)$").expect("valid extension hash expression")
});
static DASH_HASH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)-[a-f0-9]{6,32}(\.[a-z]+)$").expect("valid file hash expression")
});
static PACKAGE_VERSION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(@[a-z0-9-]+/[a-z0-9-]+|[a-z0-9-]+)@[\w.+-]+/")
        .expect("valid package version expression")
});

/// Normalize a frame's function and path for matching across environments.
pub fn normalize_frame(frame: &Frame, options: &Options<'_>) -> NormalizedFrame {
    if frame.is_eval {
        return NormalizedFrame {
            function: EVAL.to_owned(),
            file: EVAL.to_owned(),
        };
    }
    if frame.function == UNKNOWN {
        return NormalizedFrame {
            function: UNKNOWN.to_owned(),
            file: normalize_path(&frame.raw, options),
        };
    }
    let function = ALIAS.replace(frame.function.trim(), "");
    let abbreviated = function
        .strip_prefix("Object.")
        .or_else(|| function.strip_prefix("Module."));
    let function = abbreviated
        .filter(|name| {
            name.chars()
                .next()
                .is_some_and(|first| !first.is_whitespace())
        })
        .unwrap_or(&function);
    let function = if function.is_empty() {
        ANONYMOUS
    } else {
        function
    };
    NormalizedFrame {
        function: function.to_owned(),
        file: normalize_path(&frame.file, options),
    }
}

fn normalize_path(path: &str, options: &Options<'_>) -> String {
    let replaced = path
        .strip_prefix("file://")
        .unwrap_or(path)
        .replace('\\', "/");
    let path = if replaced
        .as_bytes()
        .first()
        .is_some_and(u8::is_ascii_alphabetic)
        && replaced.as_bytes().get(1..3) == Some(b":/")
    {
        &replaced[2..]
    } else {
        &replaced
    };
    let normalized = TMP.replace(path, "/tmp/");
    let marker = normalized.rfind("/node_modules/").or_else(|| {
        ["/src/", "/dist/", "/lib/", "/build/", "/app/"]
            .iter()
            .find_map(|marker| normalized.rfind(marker))
    });
    let path = marker.map_or(normalized.as_ref(), |offset| &normalized[offset + 1..]);
    let path = DOT_HASH.replace(path, "$1");
    let path = DASH_HASH.replace(&path, "$1");
    let path = path.split_once('?').map_or(path.as_ref(), |(path, _)| path);
    let mut output = PACKAGE_VERSION.replace_all(path, "$1/").into_owned();
    for normalize in options.path_normalizers {
        output = normalize(&output);
    }
    output
}

/// Compute the Molecule SHA-1 grouping identifier.
pub fn fingerprint_error(input: &Input, options: &Options<'_>) -> String {
    let mut parts = Vec::new();
    let kind = input.kind.as_deref().unwrap_or_default();
    let message = input.message.as_deref().unwrap_or_default();
    if options.include_type && !kind.is_empty() {
        parts.push(format!("type:{kind}"));
    }
    if options.include_message && !message.is_empty() {
        parts.push(format!("message:{message}"));
    }
    let frames = parse_frames(input.stack.as_deref());
    if frames.is_empty() || options.top_frames == 0 {
        parts.push(format!("bare:{kind}:{message}"));
    } else {
        parts.extend(frames.iter().take(options.top_frames).map(|frame| {
            let frame = normalize_frame(frame, options);
            format!("frame:{}|{}", frame.function, frame.file)
        }));
    }
    format!("{:x}", Sha1::digest(parts.join("\n")))
}

/// Group by fingerprint, keeping descending counts and first-seen tie order.
pub fn group_errors<'a, T: AsRef<Input>>(
    errors: &'a [T],
    options: &Options<'_>,
) -> Vec<Group<'a, T>> {
    let mut index = BTreeMap::new();
    let mut groups = Vec::<Group<'a, T>>::new();
    for error in errors {
        let fingerprint = fingerprint_error(error.as_ref(), options);
        let position = index.entry(fingerprint.clone()).or_insert(groups.len());
        if let Some(group) = groups.get_mut(*position) {
            group.count += 1;
        } else {
            groups.push(Group {
                fingerprint,
                count: 1,
                sample_error: error,
            });
        }
    }
    groups.sort_by_key(|group| std::cmp::Reverse(group.count));
    groups
}
