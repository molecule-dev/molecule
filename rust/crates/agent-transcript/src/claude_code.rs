use std::collections::HashSet;

use molecule_api::agent_transcript::{
    FileWrite, Input, Role, Session, TranscriptError, TranscriptReader, Turn, WriteKind,
};
use serde_json::Value;

use crate::{
    MAX_TRANSCRIPT, append_prose, assistant_turn, looks_like_export_text, read_export_text,
};

pub struct ClaudeCodeReader;

impl TranscriptReader for ClaudeCodeReader {
    fn format(&self) -> &'static str {
        "claude-code"
    }

    fn label(&self) -> &str {
        "Claude Code"
    }

    fn detect(&self, input: Input<'_>) -> bool {
        looks_like_session_jsonl(input.text) || looks_like_export_text(input.text)
    }

    fn read(&self, input: Input<'_>) -> Result<Session, TranscriptError> {
        if input.text.len() > MAX_TRANSCRIPT {
            return Err(TranscriptError::TooLarge);
        }
        if looks_like_session_jsonl(input.text) {
            read_session_jsonl(input.text)
        } else if looks_like_export_text(input.text) {
            read_export_text(input.text)
        } else {
            Err(TranscriptError::UnsupportedFormat)
        }
    }
}

pub fn looks_like_session_jsonl(text: &str) -> bool {
    if text.len() > MAX_TRANSCRIPT {
        return false;
    }
    for line in text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .take(21)
    {
        if !line.starts_with('{') {
            return false;
        }
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            return false;
        };
        if role(&record).is_some()
            && record["message"].is_object()
            && ["sessionId", "uuid"]
                .into_iter()
                .any(|key| record[key].as_str().is_some_and(|id| !id.is_empty()))
        {
            return true;
        }
    }
    false
}

pub fn read_session_jsonl(text: &str) -> Result<Session, TranscriptError> {
    if text.len() > MAX_TRANSCRIPT {
        return Err(TranscriptError::TooLarge);
    }
    let records = text
        .lines()
        .map(str::trim)
        .filter(|line| line.starts_with('{'))
        .filter_map(|line| serde_json::from_str::<Value>(line).ok());
    let mut session = base_session();
    let mut models = HashSet::new();
    for record in records {
        let Some(role) = role(&record) else { continue };
        if record["isMeta"] == true || record["isSidechain"] == true {
            continue;
        }
        let time = record["timestamp"].as_str().map(str::to_owned);
        if session.started_at.is_none() {
            session.started_at = time.clone();
        }
        if session.harness_version.is_none() {
            session.harness_version = record["version"].as_str().map(str::to_owned);
        }
        let message = &record["message"];
        let content = &message["content"];
        let blocks = content.as_array().into_iter().flatten();
        if role == Role::User {
            let typed = content
                .as_str()
                .into_iter()
                .chain(blocks.filter_map(text_block))
                .filter(|text| !injected(text))
                .collect::<Vec<_>>();
            if !typed.is_empty() {
                let mut turn = Turn::new(Role::User, time);
                turn.text = typed.join("\n\n").trim().to_owned();
                session.turns.push(turn);
            }
        } else {
            let turn = assistant_turn(&mut session.turns, time, None);
            if let Some(model) = message["model"]
                .as_str()
                .filter(|m| !m.is_empty() && !m.starts_with('<'))
            {
                turn.model.get_or_insert_with(|| model.to_owned());
                models.insert(model.to_owned());
            }
            if let Some(text) = content
                .as_str()
                .map(str::trim)
                .filter(|text| !text.is_empty())
            {
                append_prose(turn, text);
            }
            for block in blocks {
                if let Some(text) = text_block(block)
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                {
                    append_prose(turn, text);
                } else if block["type"] == "tool_use" {
                    turn.files.extend(writes(block));
                }
            }
        }
    }
    session
        .turns
        .retain(|turn| turn.role == Role::User || !turn.text.is_empty() || !turn.files.is_empty());
    session.model = (models.len() == 1).then(|| models.into_iter().next().unwrap());
    Ok(session)
}

pub(super) fn base_session() -> Session {
    Session {
        format: "claude-code".to_owned(),
        harness: "Claude Code".to_owned(),
        harness_version: None,
        model: None,
        started_at: None,
        turns: Vec::new(),
    }
}

fn role(record: &Value) -> Option<Role> {
    match record["type"].as_str() {
        Some("user") => Some(Role::User),
        Some("assistant") => Some(Role::Assistant),
        _ => None,
    }
}

fn text_block(block: &Value) -> Option<&str> {
    (block["type"] == "text")
        .then(|| block["text"].as_str())
        .flatten()
}

fn injected(text: &str) -> bool {
    let Some(text) = text.trim_start().strip_prefix('<') else {
        return false;
    };
    let Some((tag, _)) = text.split_once('>') else {
        return false;
    };
    matches!(
        tag,
        "command-name"
            | "command-message"
            | "command-args"
            | "local-command-stdout"
            | "local-command-stderr"
            | "local-command-caveat"
            | "system-reminder"
            | "bash-input"
            | "bash-stdout"
            | "bash-stderr"
    )
}

fn writes(block: &Value) -> Vec<FileWrite> {
    let input = &block["input"];
    let Some(path) = input["file_path"]
        .as_str()
        .or_else(|| input["path"].as_str())
        .filter(|path| !path.is_empty())
    else {
        return Vec::new();
    };
    let (kind, texts) = match block["name"].as_str() {
        Some("Write") => (
            WriteKind::Create,
            input["content"].as_str().into_iter().collect(),
        ),
        Some("Edit") => (
            WriteKind::Edit,
            input["new_string"].as_str().into_iter().collect(),
        ),
        Some("MultiEdit") => (
            WriteKind::Edit,
            input["edits"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|edit| edit["new_string"].as_str())
                .collect::<Vec<_>>(),
        ),
        _ => return Vec::new(),
    };
    texts
        .into_iter()
        .map(|text| FileWrite {
            path: path.to_owned(),
            kind,
            text: text.to_owned(),
            complete: true,
        })
        .collect()
}
