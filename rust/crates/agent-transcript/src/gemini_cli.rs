use std::collections::HashSet;

use indexmap::IndexMap;
use molecule_api::agent_transcript::{
    FileWrite, Input, Role, Session, TranscriptError, TranscriptReader, Turn, WriteKind,
};
use serde_json::Value;

use crate::{MAX_TRANSCRIPT, append_prose, assistant_turn};

pub struct GeminiCliReader;

impl TranscriptReader for GeminiCliReader {
    fn format(&self) -> &'static str {
        "gemini-cli"
    }

    fn label(&self) -> &str {
        "Gemini CLI"
    }

    fn detect(&self, input: Input<'_>) -> bool {
        looks_like_gemini_session(input.text)
    }

    fn read(&self, input: Input<'_>) -> Result<Session, TranscriptError> {
        parse(input.text, true).map(session)
    }
}

enum Recording<'a> {
    Legacy(Value),
    Checkpoint(Value),
    Log(&'a str),
}

fn parse(text: &str, require_messages: bool) -> Result<Recording<'_>, TranscriptError> {
    if text.len() > MAX_TRANSCRIPT {
        return Err(TranscriptError::TooLarge);
    }
    let text = text.trim();
    if let Ok(whole) = serde_json::from_str::<Value>(text) {
        if checkpoint_history(&whole).is_some() {
            return Ok(Recording::Checkpoint(whole));
        }
        if session_header(&whole) && (!require_messages || whole["messages"].is_array()) {
            return Ok(Recording::Legacy(whole));
        }
    } else if text
        .lines()
        .next()
        .and_then(|line| serde_json::from_str(line).ok())
        .is_some_and(|first| session_header(&first))
    {
        return Ok(Recording::Log(text));
    }
    Err(TranscriptError::UnsupportedFormat)
}

pub fn looks_like_gemini_session(text: &str) -> bool {
    parse(text, true).is_ok()
}

pub fn read_gemini_session(text: &str) -> Result<Session, TranscriptError> {
    parse(text, false).map(session)
}

pub fn part_text(content: &Value) -> String {
    content
        .as_array()
        .map_or(std::slice::from_ref(content), Vec::as_slice)
        .iter()
        .filter_map(|part| {
            part.as_str()
                .or_else(|| part["text"].as_str().filter(|_| part["thought"] != true))
        })
        .collect()
}

fn session_header(value: &Value) -> bool {
    value["sessionId"].is_string() && value["projectHash"].is_string()
}

fn checkpoint_history(value: &Value) -> Option<&[Value]> {
    let content = value.as_array().or_else(|| value["history"].as_array())?;
    (content.iter().any(|part| part["role"] == "model")
        && content.iter().all(|part| {
            matches!(part["role"].as_str(), Some("user" | "model")) && part["parts"].is_array()
        }))
    .then_some(content)
}

fn session(recording: Recording<'_>) -> Session {
    let (started_at, turns) = match recording {
        Recording::Legacy(whole) => (
            string(&whole["startTime"]),
            record_turns(whole["messages"].as_array().into_iter().flatten()),
        ),
        Recording::Log(text) => {
            let (time, records) = replay(text);
            (time, record_turns(records.values()))
        }
        Recording::Checkpoint(whole) => (
            None,
            checkpoint_turns(checkpoint_history(&whole).expect("recognized checkpoint history")),
        ),
    };
    let models: HashSet<_> = turns
        .iter()
        .filter_map(|turn| turn.model.as_deref())
        .filter(|model| !model.is_empty())
        .collect();
    Session {
        format: "gemini-cli".to_owned(),
        harness: "Gemini CLI".to_owned(),
        harness_version: None,
        model: (models.len() == 1).then(|| models.iter().next().unwrap().to_string()),
        started_at,
        turns,
    }
}

fn replay(text: &str) -> (Option<String>, IndexMap<String, Value>) {
    let mut time = None;
    let mut messages = IndexMap::new();
    for record in text
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
    {
        if let Some(id) = record["$rewindTo"].as_str() {
            messages.truncate(messages.get_index_of(id).unwrap_or(0));
        } else if let Some(id) = string(&record["id"]) {
            messages.insert(id, record);
        } else {
            let update = &record["$set"];
            let set = update.is_object();
            let metadata = if set {
                update
            } else if session_header(&record) {
                &record
            } else {
                continue;
            };
            if let Some(value) = metadata.get("startTime") {
                time = string(value);
            }
            if let Some(entries) = metadata["messages"].as_array() {
                if set {
                    messages.clear();
                }
                for entry in entries {
                    if let Some(id) = string(&entry["id"]) {
                        messages.insert(id, entry.clone());
                    }
                }
            }
        }
    }
    (time, messages)
}

fn record_turns<'a>(records: impl IntoIterator<Item = &'a Value>) -> Vec<Turn> {
    let mut turns = Vec::new();
    for record in records {
        let display = &record["displayContent"];
        let content = if display.is_null() {
            &record["content"]
        } else {
            display
        };
        let text = part_text(content);
        let text = text.trim();
        let time = string(&record["timestamp"]);
        match record["type"].as_str() {
            Some("user") if !text.is_empty() && !injected(text) => {
                let mut turn = Turn::new(Role::User, time);
                turn.text = text.to_owned();
                turns.push(turn);
            }
            Some("gemini") => {
                let turn = assistant_turn(&mut turns, time, string(&record["model"]));
                if turn.model.as_deref().is_none_or(str::is_empty) {
                    turn.model = string(&record["model"]).or(turn.model.take());
                }
                if !text.is_empty() {
                    append_prose(turn, text);
                }
                if let Some(calls) = record["toolCalls"].as_array() {
                    turn.files.extend(
                        calls
                            .iter()
                            .filter(|call| call["status"] == "success")
                            .filter_map(write),
                    );
                }
            }
            _ => {}
        }
    }
    turns
}

fn checkpoint_turns(history: &[Value]) -> Vec<Turn> {
    let mut turns = Vec::new();
    let mut skip_reply = false;
    for record in history {
        let parts = &record["parts"];
        let text = part_text(parts);
        let text = text.trim();
        if record["role"] == "user" {
            skip_reply = injected(text);
            if !skip_reply && !text.is_empty() {
                let mut turn = Turn::new(Role::User, None);
                turn.text = text.to_owned();
                turns.push(turn);
            }
        } else {
            let calls = parts
                .as_array()
                .into_iter()
                .flatten()
                .map(|part| &part["functionCall"])
                .filter(|call| call.is_object())
                .collect::<Vec<_>>();
            let omit = skip_reply && calls.is_empty();
            skip_reply = false;
            if !omit {
                let turn = assistant_turn(&mut turns, None, None);
                if !text.is_empty() {
                    append_prose(turn, text);
                }
                turn.files.extend(calls.into_iter().filter_map(write));
            }
        }
    }
    turns
}

fn write(call: &Value) -> Option<FileWrite> {
    let args = &call["args"];
    let path = args["file_path"].as_str().filter(|path| !path.is_empty())?;
    let (kind, text) = match call["name"].as_str()? {
        "write_file" => (WriteKind::Create, args["content"].as_str()?),
        "replace" => (WriteKind::Edit, args["new_string"].as_str()?),
        _ => return None,
    };
    Some(FileWrite {
        path: path.to_owned(),
        kind,
        text: text.to_owned(),
        complete: true,
    })
}

fn injected(text: &str) -> bool {
    text.starts_with(['/', '?'])
        || text.starts_with("<session_context>")
        || text.starts_with("<hook_context>")
}

fn string(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}
