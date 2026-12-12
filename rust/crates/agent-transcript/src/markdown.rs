use std::{borrow::Cow, sync::LazyLock};

use molecule_api::agent_transcript::{
    Input, Role, Session, TranscriptError, TranscriptReader, Turn,
};
use regex_lite::Regex;

use crate::{MAX_TRANSCRIPT, append_prose};

pub const USER_NAMES: &[&str] = &["user", "human", "you", "me"];
pub const ASSISTANT_NAMES: &[&str] = &[
    "assistant",
    "ai",
    "bot",
    "model",
    "agent",
    "claude",
    "chatgpt",
    "gpt",
    "gemini",
    "copilot",
    "cursor",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChatStyle {
    Heading,
    Bold,
    Plain,
}

const SPEAKER_SPACE: &str = r"[\u{0009}-\u{000D}\u{0020}\u{00A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}]";
const INLINE_TEXT: &str = r"([^\u{2028}\u{2029}]*)";

static PATTERNS: LazyLock<[(ChatStyle, Regex); 3]> = LazyLock::new(|| {
    let names = USER_NAMES
        .iter()
        .chain(ASSISTANT_NAMES)
        .copied()
        .collect::<Vec<_>>()
        .join("|");
    [
        (
            ChatStyle::Heading,
            format!(r"(?i)^#{{1,4}}{SPEAKER_SPACE}+({names}){SPEAKER_SPACE}*:?{SPEAKER_SPACE}*$"),
        ),
        (
            ChatStyle::Bold,
            format!(r"(?i)^\*\*({names})(?::\*\*|\*\*:?){SPEAKER_SPACE}*{INLINE_TEXT}$"),
        ),
        (
            ChatStyle::Plain,
            format!(r"(?i)^({names}):{SPEAKER_SPACE}*{INLINE_TEXT}$"),
        ),
    ]
    .map(|(style, pattern)| {
        (
            style,
            Regex::new(&pattern).expect("static Markdown speaker recognizer"),
        )
    })
});

static SEPARATOR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"\n+-{{3,}}{SPEAKER_SPACE}*$")).expect("static Markdown separator pattern")
});

fn speaker_space(character: char) -> bool {
    character == '\u{FEFF}' || (character != '\u{0085}' && character.is_whitespace())
}

pub struct MarkdownChat;

impl TranscriptReader for MarkdownChat {
    fn format(&self) -> &'static str {
        "markdown-chat"
    }

    fn label(&self) -> &str {
        "Markdown chat"
    }

    fn detect(&self, input: Input<'_>) -> bool {
        input.text.len() <= MAX_TRANSCRIPT && chat_style(input.text).is_some()
    }

    fn read(&self, input: Input<'_>) -> Result<Session, TranscriptError> {
        if input.text.len() > MAX_TRANSCRIPT {
            return Err(TranscriptError::TooLarge);
        }
        let normalized = normalize(input.text);
        let style = normalized_style(&normalized).ok_or(TranscriptError::UnsupportedFormat)?;
        let mut turns = Vec::new();
        let mut current: Option<(Role, Vec<&str>)> = None;
        for (line, fenced) in lines_with_fences(&normalized) {
            let marker = (!fenced).then(|| marker(line, Some(style))).flatten();
            if let Some((_, role, rest)) = marker {
                finish(&mut current, &mut turns);
                let body = if rest.is_empty() {
                    Vec::new()
                } else {
                    vec![rest]
                };
                current = Some((role, body));
            } else if let Some((_, body)) = current.as_mut() {
                body.push(line);
            }
        }
        finish(&mut current, &mut turns);
        for turn in &mut turns {
            let clean = SEPARATOR.replace(&turn.text, "");
            turn.text = clean.trim_matches(speaker_space).to_owned();
        }
        Ok(Session {
            format: self.format().to_owned(),
            harness: self.label().to_owned(),
            harness_version: None,
            model: None,
            started_at: None,
            turns,
        })
    }
}

/// Determine which marker style consistently names both participants.
pub fn chat_style(text: &str) -> Option<ChatStyle> {
    if text.len() > MAX_TRANSCRIPT {
        return None;
    }
    normalized_style(&normalize(text))
}

pub(crate) fn normalize(text: &str) -> Cow<'_, str> {
    if text.contains('\r') {
        Cow::Owned(text.replace("\r\n", "\n").replace('\r', "\n"))
    } else {
        Cow::Borrowed(text)
    }
}

fn normalized_style(text: &str) -> Option<ChatStyle> {
    let mut first = None;
    for (line, fenced) in lines_with_fences(text) {
        if fenced {
            continue;
        }
        if let Some((style, role, _)) = marker(line, first.map(|(style, _)| style)) {
            if let Some((_, previous)) = first {
                if previous != role {
                    return Some(style);
                }
            } else {
                first = Some((style, role));
            }
        }
    }
    None
}

fn marker(line: &str, only: Option<ChatStyle>) -> Option<(ChatStyle, Role, &str)> {
    for (style, pattern) in PATTERNS
        .iter()
        .filter(|(style, _)| only.is_none_or(|only| *style == only))
    {
        let Some(captures) = pattern.captures(line) else {
            continue;
        };
        let name = captures.get(1)?.as_str();
        let role = if USER_NAMES
            .iter()
            .any(|user| name.eq_ignore_ascii_case(user))
        {
            Role::User
        } else {
            Role::Assistant
        };
        let rest = captures
            .get(2)
            .map_or("", |rest| rest.as_str().trim_matches(speaker_space));
        return Some((*style, role, rest));
    }
    None
}

fn lines_with_fences(text: &str) -> impl Iterator<Item = (&str, bool)> {
    let mut fence = None;
    text.split('\n').map(move |line| {
        let trimmed = line.trim_start_matches(speaker_space);
        let delimiter = if trimmed.starts_with("\x60\x60\x60") {
            Some('\x60')
        } else if trimmed.starts_with("~~~") {
            Some('~')
        } else {
            None
        };
        let previously_fenced = fence.is_some();
        if let Some(delimiter) = delimiter {
            match fence {
                None => fence = Some(delimiter),
                Some(open) if open == delimiter => fence = None,
                _ => {}
            }
        }
        (line, previously_fenced || delimiter.is_some())
    })
}

fn finish(current: &mut Option<(Role, Vec<&str>)>, turns: &mut Vec<Turn>) {
    let Some((role, body)) = current.take() else {
        return;
    };
    let body = body.join("\n");
    let body = body.trim_matches(speaker_space);
    if body.is_empty() {
        return;
    }
    if let Some(last) = turns.last_mut().filter(|last| last.role == role) {
        append_prose(last, body);
    } else {
        let mut turn = Turn::new(role, None);
        turn.text = body.to_owned();
        turns.push(turn);
    }
}
