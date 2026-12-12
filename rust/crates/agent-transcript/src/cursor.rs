use std::sync::LazyLock;

use molecule_api::agent_transcript::{
    Input, Role, Session, TranscriptError, TranscriptReader, Turn,
};
use regex_lite::Regex;

use crate::{MAX_TRANSCRIPT, append_prose, markdown::normalize};

static EXPORTED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^_Exported on .+ from Cursor(?: \(([^)]+)\))?_$").expect("static export header")
});

pub struct CursorReader;

impl TranscriptReader for CursorReader {
    fn format(&self) -> &'static str {
        "cursor"
    }

    fn label(&self) -> &str {
        "Cursor"
    }

    fn detect(&self, input: Input<'_>) -> bool {
        if input.text.len() > MAX_TRANSCRIPT {
            return false;
        }
        let text = normalize(input.text);
        header(&text).is_some()
    }

    fn read(&self, input: Input<'_>) -> Result<Session, TranscriptError> {
        if input.text.len() > MAX_TRANSCRIPT {
            return Err(TranscriptError::TooLarge);
        }
        let text = normalize(input.text);
        let version = header(&text).ok_or(TranscriptError::UnsupportedFormat)?;
        let mut turns = Vec::new();
        let mut current = None;
        for line in text.lines() {
            if let Some(role) = speaker(line) {
                finish(&mut current, &mut turns);
                current = Some((role, Vec::new()));
            } else if let Some((_, body)) = current.as_mut() {
                body.push(line);
            }
        }
        finish(&mut current, &mut turns);
        Ok(Session {
            format: self.format().into(),
            harness: self.label().into(),
            harness_version: version.map(str::to_owned),
            model: None,
            started_at: None,
            turns,
        })
    }
}

fn header(text: &str) -> Option<Option<&str>> {
    let mut lines = text.lines().filter(|line| !line.trim().is_empty());
    if !lines.next()?.starts_with("# ") {
        return None;
    }
    let capture = EXPORTED.captures(lines.next()?.trim_end())?;
    lines
        .any(|line| speaker(line).is_some())
        .then(|| capture.get(1).map(|m| m.as_str()))
}

fn speaker(line: &str) -> Option<Role> {
    match line.trim_end() {
        "**User**" => Some(Role::User),
        "**Cursor**" => Some(Role::Assistant),
        _ => None,
    }
}

fn finish(current: &mut Option<(Role, Vec<&str>)>, turns: &mut Vec<Turn>) {
    let Some((role, mut lines)) = current.take() else {
        return;
    };
    while lines.last().is_some_and(|line| line.trim().is_empty()) {
        lines.pop();
    }
    if lines.last().is_some_and(|line| line.trim() == "---") {
        lines.pop();
    }
    let body = lines.join("\n");
    let body = body.trim();
    if body.is_empty() {
        return;
    }
    if let Some(previous) = turns.last_mut().filter(|previous| previous.role == role) {
        append_prose(previous, body);
    } else {
        let mut turn = Turn::new(role, None);
        turn.text = body.into();
        turns.push(turn);
    }
}
