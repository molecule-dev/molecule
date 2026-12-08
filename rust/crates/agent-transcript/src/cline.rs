use std::{collections::HashSet, sync::LazyLock};

use molecule_api::agent_transcript::{
    FileWrite, Input, Role, Session, TranscriptError, TranscriptReader, Turn, WriteKind,
};
use regex_lite::Regex;
use serde::Deserialize;

use crate::{MAX_TRANSCRIPT, append_prose, assistant_turn, patch::patch_writes, timestamp_millis};

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum MessageKind {
    Say,
    Ask,
}

#[derive(Deserialize)]
struct Message {
    ts: f64,
    #[serde(rename = "type")]
    kind: MessageKind,
    say: Option<String>,
    ask: Option<String>,
    text: Option<String>,
    #[serde(default)]
    partial: bool,
}

fn messages(text: &str) -> Result<Vec<Message>, TranscriptError> {
    if text.len() > MAX_TRANSCRIPT {
        return Err(TranscriptError::TooLarge);
    }
    let messages: Vec<Message> =
        serde_json::from_str(text).map_err(|_| TranscriptError::UnsupportedFormat)?;
    if messages.is_empty() {
        return Err(TranscriptError::UnsupportedFormat);
    }
    Ok(messages)
}

fn has_conversation(messages: &[Message]) -> bool {
    messages
        .iter()
        .any(|m| matches!(m.say.as_deref(), Some("task" | "text" | "user_feedback")))
}

pub fn looks_like_ui_messages(text: &str) -> bool {
    messages(text).is_ok_and(|messages| has_conversation(&messages))
}

pub struct ClineReader;

impl TranscriptReader for ClineReader {
    fn format(&self) -> &'static str {
        "cline"
    }

    fn label(&self) -> &str {
        "Cline / Roo Code"
    }

    fn detect(&self, input: Input<'_>) -> bool {
        looks_like_ui_messages(input.text)
    }

    fn read(&self, input: Input<'_>) -> Result<Session, TranscriptError> {
        let messages = messages(input.text)?;
        if !has_conversation(&messages) {
            return Err(TranscriptError::UnsupportedFormat);
        }
        Ok(session(messages))
    }
}

pub fn read_ui_messages(text: &str) -> Result<Session, TranscriptError> {
    messages(text).map(session)
}

fn session(messages: Vec<Message>) -> Session {
    let is_cline = messages.iter().any(|m| m.say.as_deref() == Some("task"));
    let started_at = timestamp_millis(messages.first().map(|m| m.ts));
    let mut turns = Vec::new();
    let mut saw_task = false;
    let mut seen_writes = HashSet::new();
    for message in messages.into_iter().filter(|m| !m.partial) {
        let say = message.say.as_deref();
        let ask = message.ask.as_deref();
        let text = message.text.as_deref().unwrap_or_default().trim();
        let timestamp = timestamp_millis(Some(message.ts));
        let is_task = message.kind == MessageKind::Say
            && (say == Some("task") || (!is_cline && !saw_task && say == Some("text")));
        if is_task || (message.kind == MessageKind::Say && say == Some("user_feedback")) {
            saw_task |= is_task;
            if !text.is_empty() {
                let mut turn = Turn::new(Role::User, timestamp);
                turn.text = text.to_owned();
                turns.push(turn);
            }
        } else if (message.kind == MessageKind::Say && say == Some("text"))
            || say == Some("completion_result")
            || ask == Some("completion_result")
        {
            reply(&mut turns, timestamp, text);
        } else if message.kind == MessageKind::Ask
            && matches!(ask, Some("followup" | "plan_mode_respond"))
        {
            let prose = serde_json::from_str::<Question>(text)
                .ok()
                .and_then(|question| question.question.or(question.response));
            reply(&mut turns, timestamp, prose.as_deref().unwrap_or(text));
        } else if say == Some("tool") || ask == Some("tool") {
            let writes = writes_of(text);
            if !writes.is_empty() {
                let turn = assistant_turn(&mut turns, timestamp, None);
                turn.files.extend(writes.into_iter().filter(|write| {
                    seen_writes.insert((
                        write.path.clone(),
                        write.kind == WriteKind::Create,
                        write.text.clone(),
                    ))
                }));
            }
        }
    }
    turns.retain(|turn| turn.role == Role::User || !turn.text.is_empty() || !turn.files.is_empty());
    Session {
        format: "cline".to_owned(),
        harness: if is_cline { "Cline" } else { "Roo Code" }.to_owned(),
        harness_version: None,
        model: None,
        started_at,
        turns,
    }
}

#[derive(Deserialize)]
struct Question {
    question: Option<String>,
    response: Option<String>,
}

fn reply(turns: &mut Vec<Turn>, timestamp: Option<String>, text: &str) {
    let turn = assistant_turn(turns, timestamp, None);
    let text = text.trim();
    if !turn.text.ends_with(text) {
        append_prose(turn, text);
    }
}

#[derive(Deserialize)]
struct ToolWrite {
    tool: String,
    path: String,
    content: Option<String>,
    diff: Option<String>,
}

fn writes_of(text: &str) -> Vec<FileWrite> {
    let Ok(ToolWrite {
        tool,
        path,
        content,
        diff,
    }) = serde_json::from_str(text)
    else {
        return Vec::new();
    };
    if path.is_empty()
        || !matches!(
            tool.as_str(),
            "newFileCreated" | "editedExistingFile" | "appliedDiff"
        )
    {
        return Vec::new();
    }
    let replacements = if tool == "newFileCreated" && content.is_some() {
        Vec::new()
    } else {
        diff.as_deref().map(replacements_of).unwrap_or_default()
    };
    if replacements.is_empty() {
        let complete = content.is_some();
        return vec![FileWrite {
            path,
            kind: if complete {
                WriteKind::Create
            } else {
                WriteKind::Edit
            },
            text: content.unwrap_or_default(),
            complete,
        }];
    }
    replacements
        .into_iter()
        .map(|replacement| FileWrite {
            path: path.clone(),
            kind: if replacement.create {
                WriteKind::Create
            } else {
                WriteKind::Edit
            },
            text: replacement.text,
            complete: true,
        })
        .collect()
}

#[derive(Debug, PartialEq, Eq)]
pub struct Replacement {
    pub text: String,
    pub create: bool,
}

static SEARCH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:-{7,}|<{7}) SEARCH$").unwrap());
static REPLACE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:\+{7,}|>{7}) REPLACE$").unwrap());
static SEARCH_METADATA: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?::start_line:[0-9]+|-{7})$").unwrap());

enum Block<'a> {
    Search { has_content: bool },
    Replacement { create: bool, lines: Vec<&'a str> },
}

pub fn replacements_of(diff: &str) -> Vec<Replacement> {
    let diff = diff.replace("\r\n", "\n").replace('\r', "\n");
    if !diff.lines().any(|line| SEARCH.is_match(line.trim())) {
        return if diff.lines().any(|line| line.starts_with("*** Begin Patch")) {
            patch_writes(&diff)
                .into_iter()
                .map(|write| Replacement {
                    text: write.text,
                    create: write.kind == WriteKind::Create,
                })
                .collect()
        } else {
            Vec::new()
        };
    }
    let mut block = None;
    let mut replacements = Vec::new();
    for raw in diff.lines() {
        let line = raw.trim();
        if SEARCH.is_match(line) {
            block = Some(Block::Search { has_content: false });
            continue;
        }
        match &mut block {
            Some(Block::Search { has_content }) if line == "=======" => {
                block = Some(Block::Replacement {
                    create: !*has_content,
                    lines: Vec::new(),
                });
            }
            Some(Block::Search { has_content }) => {
                *has_content |= !line.is_empty() && !SEARCH_METADATA.is_match(line);
            }
            Some(Block::Replacement { create, lines }) if REPLACE.is_match(line) => {
                replacements.push(Replacement {
                    text: lines.join("\n"),
                    create: *create,
                });
                block = None;
            }
            Some(Block::Replacement { lines, .. }) => lines.push(raw),
            None => {}
        }
    }
    replacements
}
