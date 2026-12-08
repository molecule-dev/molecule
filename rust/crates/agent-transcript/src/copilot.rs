use std::{collections::BTreeSet, fmt::Write};

use molecule_api::agent_transcript::{
    FileWrite, Input, Role, Session, TranscriptError, TranscriptReader, Turn, WriteKind,
};
use serde::Deserialize;
use serde_json::Value;

use crate::{MAX_TRANSCRIPT, append_prose, assistant_turn, timestamp_millis};

pub struct CopilotReader;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Export {
    responder_username: String,
    requests: Vec<Request>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    message: Prompt,
    response: Option<Vec<Value>>,
    timestamp: Option<f64>,
    model_id: Option<String>,
    is_system_initiated: Option<bool>,
    hidden_from_transcript: Option<bool>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Prompt {
    Text(String),
    Parts { text: Option<String> },
}

impl TranscriptReader for CopilotReader {
    fn format(&self) -> &'static str {
        "copilot-chat"
    }

    fn label(&self) -> &str {
        "GitHub Copilot Chat"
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
        for request in export
            .requests
            .into_iter()
            .filter(|request| !request.hidden_from_transcript.unwrap_or(false))
        {
            let timestamp = timestamp_millis(request.timestamp);
            let said = match &request.message {
                Prompt::Text(text) => text.as_str(),
                Prompt::Parts { text } => text.as_deref().unwrap_or_default(),
            }
            .trim();
            if !said.is_empty() && !request.is_system_initiated.unwrap_or(false) {
                let mut turn = Turn::new(Role::User, timestamp.clone());
                turn.text = said.into();
                turns.push(turn);
            }
            let (reply, files) = read_reply(request.response.as_deref().unwrap_or_default());
            if !reply.is_empty() || !files.is_empty() {
                let turn = assistant_turn(&mut turns, timestamp, request.model_id);
                if !reply.is_empty() {
                    append_prose(turn, &reply);
                }
                turn.files.extend(files);
            }
        }
        let models: BTreeSet<_> = turns
            .iter()
            .filter_map(|turn| turn.model.as_deref())
            .filter(|model| !model.is_empty())
            .collect();
        let harness = if export
            .responder_username
            .to_ascii_lowercase()
            .contains("copilot")
        {
            self.label().into()
        } else {
            format!("VS Code Chat ({})", export.responder_username)
        };
        Ok(Session {
            format: self.format().into(),
            harness,
            harness_version: None,
            model: (models.len() == 1).then(|| models.first().unwrap().to_string()),
            started_at: turns.first().and_then(|turn| turn.timestamp.clone()),
            turns,
        })
    }
}

fn read_reply(parts: &[Value]) -> (String, Vec<FileWrite>) {
    let mut prose = String::new();
    let mut files = Vec::new();
    for part in parts {
        match part.get("kind").and_then(Value::as_str) {
            None if part.get("kind").is_none() => {
                if let Some(markdown) = part["value"].as_str() {
                    prose.push_str(markdown);
                }
            }
            Some("inlineReference") => {
                let name = part["name"].as_str().or_else(|| {
                    path(&part["inlineReference"]).and_then(|path| path.rsplit('/').next())
                });
                if let Some(name) = name.filter(|name| !name.is_empty()) {
                    write!(prose, "\x60{name}\x60").expect("writing to a string is infallible");
                }
            }
            Some("textEditGroup") => {
                if let Some(path) = path(&part["uri"]).filter(|name| !name.is_empty()) {
                    let inserts = part["edits"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_array)
                        .flatten()
                        .filter_map(|edit| edit["text"].as_str())
                        .filter(|text| !text.is_empty())
                        .collect::<Vec<_>>();
                    if !inserts.is_empty() {
                        files.push(FileWrite {
                            path: path.into(),
                            kind: WriteKind::Edit,
                            text: inserts.join("\n"),
                            complete: true,
                        });
                    }
                }
            }
            _ => {}
        }
    }
    (prose.trim().into(), files)
}

fn path(mut uri: &Value) -> Option<&str> {
    while let Some(nested) = uri.get("uri").filter(|nested| nested.is_object()) {
        uri = nested;
    }
    uri["fsPath"].as_str().or_else(|| uri["path"].as_str())
}
