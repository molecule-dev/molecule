use std::collections::{HashMap, HashSet};

use molecule_api::agent_transcript::{
    FileWrite, Input, Role, Session, TranscriptError, TranscriptReader, Turn, WriteKind,
};
use serde::{Deserialize, Deserializer};
use serde_json::Value;

use crate::{MAX_TRANSCRIPT, append_prose, assistant_turn, timestamp_millis};

pub struct PiReader;

impl TranscriptReader for PiReader {
    fn format(&self) -> &'static str {
        "pi"
    }

    fn label(&self) -> &str {
        "Pi"
    }

    fn detect(&self, input: Input<'_>) -> bool {
        looks_like_pi_session(input.text)
    }

    fn read(&self, input: Input<'_>) -> Result<Session, TranscriptError> {
        read_pi_session(input.text)
    }
}

#[derive(Deserialize)]
struct Header {
    #[serde(rename = "type")]
    kind: String,
    #[serde(rename = "id")]
    _id: String,
    #[serde(rename = "cwd")]
    _cwd: String,
    #[serde(default, deserialize_with = "read_version")]
    version: Option<f64>,
    timestamp: Option<String>,
}

fn read_version<'de, D: Deserializer<'de>>(value: D) -> Result<Option<f64>, D::Error> {
    f64::deserialize(value).map(Some)
}

fn header(text: &str) -> Result<Header, TranscriptError> {
    if text.len() > MAX_TRANSCRIPT {
        return Err(TranscriptError::TooLarge);
    }
    let first = text.lines().next().unwrap_or_default();
    let header: Header =
        serde_json::from_str(first).map_err(|_| TranscriptError::UnsupportedFormat)?;
    if header.kind != "session" || header.version.is_some_and(|v| !(1.0..=3.0).contains(&v)) {
        return Err(TranscriptError::UnsupportedFormat);
    }
    Ok(header)
}

pub fn looks_like_pi_session(text: &str) -> bool {
    header(text).is_ok()
}

pub fn read_pi_session(text: &str) -> Result<Session, TranscriptError> {
    let header = header(text)?;
    let records: Vec<Value> = text
        .lines()
        .skip(1)
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect();
    let messages = conversation(&records);
    let succeeded: HashSet<_> =
        messages
            .iter()
            .map(|(message, _)| *message)
            .filter(|message| message["role"] == "toolResult" && message["isError"] != true)
            .chain(records.iter().filter(|record| {
                record["type"] == "tool_execution_end" && record["isError"] == false
            }))
            .filter_map(|event| event["toolCallId"].as_str())
            .collect();
    let mut turns = Vec::new();
    for (message, timestamp) in messages {
        let content = &message["content"];
        match message["role"].as_str() {
            Some("user") => {
                let text = prose(content);
                if !text.is_empty() {
                    let mut turn = Turn::new(Role::User, timestamp);
                    turn.text = text;
                    turns.push(turn);
                }
            }
            Some("assistant") => {
                let turn = assistant_turn(
                    &mut turns,
                    timestamp,
                    message["model"].as_str().map(str::to_owned),
                );
                let text = prose(content);
                if !text.is_empty() {
                    append_prose(turn, &text);
                }
                if let Some(blocks) = content.as_array() {
                    for call in blocks.iter().filter(|block| {
                        block["type"] == "toolCall"
                            && block["id"]
                                .as_str()
                                .is_some_and(|id| succeeded.contains(id))
                    }) {
                        turn.files.extend(writes_of(call));
                    }
                }
            }
            _ => {}
        }
    }
    turns.retain(|turn| turn.role == Role::User || !turn.text.is_empty() || !turn.files.is_empty());
    let models: HashSet<_> = turns
        .iter()
        .filter_map(|turn| turn.model.as_deref())
        .filter(|model| !model.is_empty())
        .collect();
    Ok(Session {
        format: "pi".to_owned(),
        harness: "Pi".to_owned(),
        harness_version: None,
        model: (models.len() == 1).then(|| models.iter().next().unwrap().to_string()),
        started_at: header.timestamp,
        turns,
    })
}

fn conversation(records: &[Value]) -> Vec<(&Value, Option<String>)> {
    let entries: Vec<_> = records
        .iter()
        .filter_map(|record| record["id"].as_str().map(|id| (id, record)))
        .collect();
    let Some(&(last_id, last_entry)) = entries.last() else {
        return records
            .iter()
            .filter(|event| event["type"] == "message_end" && event["message"].is_object())
            .map(|event| {
                let message = &event["message"];
                (message, timestamp_millis(message["timestamp"].as_f64()))
            })
            .collect();
    };
    let by_id: HashMap<_, _> = entries.into_iter().collect();
    let mut branch = Vec::new();
    let mut seen = HashSet::new();
    let mut next = Some((last_id, last_entry));
    while let Some((_, entry)) = next.filter(|(id, _)| seen.insert(*id)) {
        if entry["type"] == "message" && entry["message"].is_object() {
            branch.push((
                &entry["message"],
                entry["timestamp"].as_str().map(str::to_owned),
            ));
        }
        next = entry["parentId"]
            .as_str()
            .filter(|parent| !parent.is_empty())
            .and_then(|parent| by_id.get(parent).map(|entry| (parent, *entry)));
    }
    branch.reverse();
    branch
}

fn prose(content: &Value) -> String {
    if let Some(text) = content.as_str() {
        return text.trim().to_owned();
    }
    content
        .as_array()
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "text")
        .filter_map(|block| block["text"].as_str())
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn writes_of(call: &Value) -> Vec<FileWrite> {
    let args = &call["arguments"];
    let Some(path) = args["path"].as_str().filter(|path| !path.is_empty()) else {
        return Vec::new();
    };
    let make_write = |kind, text: &str| FileWrite {
        path: path.to_owned(),
        kind,
        text: text.to_owned(),
        complete: true,
    };
    match call["name"].as_str() {
        Some("write") => args["content"]
            .as_str()
            .map(|text| make_write(WriteKind::Create, text))
            .into_iter()
            .collect(),
        Some("edit") => {
            let decoded;
            let edits = if let Some(encoded) = args["edits"].as_str() {
                let Ok(value) = serde_json::from_str::<Value>(encoded) else {
                    return Vec::new();
                };
                decoded = value;
                &decoded
            } else {
                &args["edits"]
            };
            let edits = edits
                .as_array()
                .map_or(std::slice::from_ref(edits), Vec::as_slice);
            let legacy = args["oldText"].as_str().and(args["newText"].as_str());
            edits
                .iter()
                .filter_map(|edit| edit["newText"].as_str())
                .chain(legacy)
                .map(|text| make_write(WriteKind::Edit, text))
                .collect()
        }
        _ => Vec::new(),
    }
}
