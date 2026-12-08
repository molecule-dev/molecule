use std::collections::BTreeSet;

use molecule_api::agent_transcript::{
    FileWrite, Input, Role, Session, TranscriptError, TranscriptReader, Turn, WriteKind,
};
use serde::Deserialize;
use serde_json::Value;

use crate::{
    MAX_TRANSCRIPT, append_prose, assistant_turn, markdown::normalize, patch::patch_writes,
    timestamp_millis,
};

pub struct OpenCodeReader;

#[derive(Deserialize)]
struct Export {
    info: SessionInfo,
    messages: Vec<Message>,
}

#[derive(Deserialize)]
struct SessionInfo {
    #[serde(rename = "id")]
    _id: String,
    version: Option<String>,
    time: Start,
}

#[derive(Deserialize)]
struct Start {
    created: f64,
}

#[derive(Deserialize)]
struct Message {
    info: MessageInfo,
    parts: Vec<Value>,
}

#[derive(Deserialize)]
struct MessageInfo {
    role: Role,
    time: Option<Time>,
    #[serde(rename = "modelID")]
    model: Option<String>,
}

#[derive(Deserialize)]
struct Time {
    created: Option<f64>,
}

impl TranscriptReader for OpenCodeReader {
    fn format(&self) -> &'static str {
        "opencode"
    }

    fn label(&self) -> &str {
        "OpenCode"
    }

    fn detect(&self, input: Input<'_>) -> bool {
        input.text.len() <= MAX_TRANSCRIPT && serde_json::from_str::<Export>(input.text).is_ok()
    }

    fn read(&self, input: Input<'_>) -> Result<Session, TranscriptError> {
        if input.text.len() > MAX_TRANSCRIPT {
            return Err(TranscriptError::TooLarge);
        }
        let export: Export =
            serde_json::from_str(input.text).map_err(|_| TranscriptError::UnsupportedFormat)?;
        let mut turns = Vec::new();
        for entry in export.messages {
            let prose = entry
                .parts
                .iter()
                .filter_map(text)
                .collect::<Vec<_>>()
                .join("\n\n");
            let time = timestamp_millis(entry.info.time.and_then(|time| time.created));
            match entry.info.role {
                Role::User if !prose.is_empty() => {
                    let mut turn = Turn::new(Role::User, time);
                    turn.text = prose;
                    turns.push(turn);
                }
                Role::Assistant => {
                    let turn = assistant_turn(&mut turns, time, entry.info.model);
                    if !prose.is_empty() {
                        append_prose(turn, &prose);
                    }
                    for part in entry.parts.iter().filter(|part| part["type"] == "tool") {
                        turn.files.extend(writes(part));
                    }
                }
                _ => {}
            }
        }
        turns.retain(|turn| {
            turn.role == Role::User || !turn.text.is_empty() || !turn.files.is_empty()
        });
        let models: BTreeSet<_> = turns
            .iter()
            .filter_map(|turn| turn.model.as_deref())
            .filter(|model| !model.is_empty())
            .collect();
        Ok(Session {
            format: self.format().into(),
            harness: self.label().into(),
            harness_version: export.info.version,
            model: (models.len() == 1).then(|| models.first().unwrap().to_string()),
            started_at: timestamp_millis(Some(export.info.time.created)),
            turns,
        })
    }
}

fn text(part: &Value) -> Option<&str> {
    let visible = part["type"] == "text" && part["synthetic"] != true && part["ignored"] != true;
    visible
        .then(|| part["text"].as_str())
        .flatten()
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

fn writes(part: &Value) -> Vec<FileWrite> {
    let state = &part["state"];
    if state["status"] != "completed" {
        return Vec::new();
    }
    let input = &state["input"];
    let output = match part["tool"].as_str() {
        Some("apply_patch") => {
            return input["patchText"]
                .as_str()
                .map_or_else(Vec::new, |patch| patch_writes(&normalize(patch)));
        }
        Some("write") => (WriteKind::Create, input["content"].as_str()),
        Some("edit") => (WriteKind::Edit, input["newString"].as_str()),
        _ => return Vec::new(),
    };
    let Some((path, text)) = input["filePath"]
        .as_str()
        .filter(|path| !path.is_empty())
        .zip(output.1)
    else {
        return Vec::new();
    };
    vec![FileWrite {
        path: path.into(),
        kind: output.0,
        text: text.into(),
        complete: true,
    }]
}
