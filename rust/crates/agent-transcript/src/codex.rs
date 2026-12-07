use std::collections::BTreeSet;

use molecule_api::agent_transcript::{
    FileWrite, Input, Role, Session, TranscriptError, TranscriptReader, Turn, WriteKind,
};
use serde::Deserialize;

use crate::{MAX_TRANSCRIPT, append_prose, assistant_turn, patch::tool_writes};

pub struct CodexReader;

impl TranscriptReader for CodexReader {
    fn format(&self) -> &'static str {
        "codex"
    }

    fn label(&self) -> &str {
        "Codex CLI"
    }

    fn detect(&self, input: Input<'_>) -> bool {
        input.text.len() <= MAX_TRANSCRIPT
            && (looks_like_rollout(input.text) || looks_like_export(input.text))
    }

    fn read(&self, input: Input<'_>) -> Result<Session, TranscriptError> {
        if input.text.len() > MAX_TRANSCRIPT {
            return Err(TranscriptError::TooLarge);
        }
        if looks_like_rollout(input.text) {
            Ok(read_rollout(input.text))
        } else if looks_like_export(input.text) {
            Ok(read_export(input.text))
        } else {
            Err(TranscriptError::UnsupportedFormat)
        }
    }
}

fn session() -> Session {
    Session {
        format: CodexReader.format().to_owned(),
        harness: CodexReader.label().to_owned(),
        harness_version: None,
        model: None,
        started_at: None,
        turns: Vec::new(),
    }
}

fn first_record(text: &str) -> Option<&str> {
    text.lines().find(|line| !line.trim().is_empty())
}

fn looks_like_rollout(text: &str) -> bool {
    #[derive(Deserialize)]
    struct Meta {
        #[serde(rename = "type")]
        kind: String,
    }
    first_record(text)
        .and_then(|line| serde_json::from_str::<Meta>(line).ok())
        .is_some_and(|line| line.kind == "session_meta")
}

#[derive(Deserialize)]
struct RolloutLine {
    #[serde(rename = "type")]
    kind: String,
    timestamp: Option<String>,
    #[serde(default)]
    payload: Payload,
}

#[derive(Default, Deserialize)]
struct Payload {
    #[serde(rename = "type")]
    kind: Option<String>,
    timestamp: Option<String>,
    cli_version: Option<String>,
    model: Option<String>,
    role: Option<String>,
    content: Option<Vec<Block>>,
    input: Option<String>,
    arguments: Option<String>,
}

#[derive(Deserialize)]
struct Block {
    #[serde(rename = "type")]
    kind: String,
    text: Option<String>,
}

fn read_rollout(text: &str) -> Session {
    let mut session = session();
    let mut active_model = None;
    let mut models = BTreeSet::new();
    for record in text
        .lines()
        .filter_map(|line| serde_json::from_str::<RolloutLine>(line).ok())
    {
        let payload = record.payload;
        match (record.kind.as_str(), payload.kind.as_deref()) {
            ("session_meta", _) => {
                session.harness_version = payload.cli_version;
                session.started_at = payload.timestamp.or(record.timestamp);
            }
            ("turn_context", _) => {
                if let Some(model) = payload.model.filter(|model| !model.is_empty()) {
                    models.insert(model.clone());
                    active_model = Some(model);
                }
            }
            ("response_item", Some("message")) => {
                let blocks = payload.content.unwrap_or_default();
                match payload.role.as_deref() {
                    Some("user") => {
                        let typed = blocks
                            .into_iter()
                            .filter(|block| block.kind == "input_text")
                            .filter_map(|block| block.text)
                            .filter(|text| !text.is_empty() && !injected(text))
                            .map(|text| text.trim().to_owned())
                            .collect::<Vec<_>>();
                        if !typed.is_empty() {
                            let mut turn = Turn::new(Role::User, record.timestamp);
                            turn.text = typed.join("\n\n");
                            session.turns.push(turn);
                        }
                    }
                    Some("assistant") => {
                        let said = blocks
                            .iter()
                            .filter(|block| block.kind == "output_text")
                            .filter_map(|block| block.text.as_deref())
                            .map(str::trim)
                            .filter(|text| !text.is_empty())
                            .collect::<Vec<_>>();
                        if !said.is_empty() {
                            let turn = assistant_turn(
                                &mut session.turns,
                                record.timestamp,
                                active_model.clone(),
                            );
                            for text in said {
                                append_prose(turn, text);
                            }
                        }
                    }
                    _ => {}
                }
            }
            ("response_item", Some(kind)) if kind.ends_with("call") => {
                let input = payload.input.or(payload.arguments).unwrap_or_default();
                let files = tool_writes(&input);
                if !files.is_empty() {
                    assistant_turn(&mut session.turns, record.timestamp, active_model.clone())
                        .files
                        .extend(files);
                }
            }
            _ => {}
        }
    }
    if models.len() == 1 {
        session.model = models.pop_first();
    }
    session
}

fn injected(text: &str) -> bool {
    let text = text.trim();
    let Some(open) = text
        .strip_prefix('<')
        .and_then(|rest| rest.split_once('>'))
        .map(|(open, _)| open)
    else {
        return false;
    };
    let tag = open
        .split(|character: char| !character.is_ascii_alphanumeric() && character != '_')
        .next()
        .unwrap_or_default();
    let starts_like_tag = tag
        .as_bytes()
        .first()
        .is_some_and(|character| character.is_ascii_alphabetic() || *character == b'_');
    let closing = format!("</{tag}>");
    starts_like_tag
        && text
            .get(text.len().saturating_sub(closing.len())..)
            .is_some_and(|last| last.eq_ignore_ascii_case(&closing))
}

#[derive(Clone, Copy)]
enum Section {
    User,
    Assistant,
    Activity,
}

fn heading(line: &str) -> Option<Section> {
    match line.trim_end() {
        "## User" => Some(Section::User),
        "## Assistant" => Some(Section::Assistant),
        "## Activity" => Some(Section::Activity),
        _ => None,
    }
}

fn looks_like_export(text: &str) -> bool {
    first_record(text).map(str::trim_end) == Some("# Codex conversation")
        && text
            .lines()
            .any(|line| matches!(heading(line), Some(Section::User | Section::Assistant)))
}

fn read_export(text: &str) -> Session {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut session = session();
    let mut section = None;
    let mut body = Vec::new();
    for line in normalized.lines() {
        if let Some(next) = heading(line) {
            finish_section(&mut session.turns, section, &body);
            body.clear();
            section = Some(next);
        } else if section.is_some() {
            body.push(line);
        }
    }
    finish_section(&mut session.turns, section, &body);
    session
        .turns
        .retain(|turn| !turn.text.is_empty() || !turn.files.is_empty());
    session
}

fn finish_section(turns: &mut Vec<Turn>, section: Option<Section>, lines: &[&str]) {
    let body = lines.join("\n");
    let body = body.trim();
    match section {
        Some(Section::User) => {
            let mut turn = Turn::new(Role::User, None);
            turn.text = body.to_owned();
            turns.push(turn);
        }
        Some(Section::Assistant) => {
            let turn = assistant_turn(turns, None, None);
            if !body.is_empty() {
                append_prose(turn, body);
            }
        }
        Some(Section::Activity) => assistant_turn(turns, None, None)
            .files
            .extend(activity_writes(lines)),
        _ => {}
    }
}

fn activity_path<'a>(line: &'a str, action: &str) -> Option<&'a str> {
    let rest = line.strip_prefix(action)?;
    let path = rest.strip_prefix(": ").or_else(|| {
        let (_, path) = rest.strip_prefix(" {")?.split_once("}: ")?;
        Some(path)
    })?;
    (!path.is_empty()).then_some(path.trim())
}

fn activity_writes(lines: &[&str]) -> Vec<FileWrite> {
    let mut writes = Vec::new();
    let mut current: Option<(FileWrite, Vec<&str>)> = None;
    let finish = |current: &mut Option<(FileWrite, Vec<&str>)>, writes: &mut Vec<FileWrite>| {
        if let Some((mut file, mut lines)) = current.take() {
            while lines.last().is_some_and(|line| line.trim().is_empty()) {
                lines.pop();
            }
            file.text = lines.join("\n");
            writes.push(file);
        }
    };
    for raw in lines {
        let line = raw.strip_prefix("    ").unwrap_or(raw);
        let action = line
            .strip_prefix("Add: ")
            .filter(|path| !path.is_empty())
            .map(|path| (path.trim(), WriteKind::Create))
            .or_else(|| activity_path(line, "Update").map(|path| (path, WriteKind::Edit)));
        if let Some((path, kind)) = action {
            finish(&mut current, &mut writes);
            current = Some((
                FileWrite {
                    path: path.to_owned(),
                    kind,
                    text: String::new(),
                    complete: true,
                },
                Vec::new(),
            ));
        } else if line.starts_with("file changes: ") || activity_path(line, "Delete").is_some() {
            finish(&mut current, &mut writes);
        } else if let Some((file, lines)) = &mut current {
            if file.kind == WriteKind::Create {
                lines.push(line.trim_end());
            } else if !line.starts_with("+++") {
                if let Some(inserted) = line.strip_prefix('+') {
                    lines.push(inserted.trim_end());
                }
            }
        }
    }
    finish(&mut current, &mut writes);
    writes
}
