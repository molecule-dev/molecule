use std::collections::BTreeSet;

use molecule_api::agent_transcript::{
    FileWrite, Input, Role, Session, TranscriptError, TranscriptReader, Turn, WriteKind,
};
use serde_json::Value;

use crate::{MAX_TRANSCRIPT, append_prose, assistant_turn};

pub struct MoleculeIdeReader;

impl TranscriptReader for MoleculeIdeReader {
    fn format(&self) -> &'static str {
        "molecule-ide"
    }

    fn label(&self) -> &str {
        "Molecule IDE"
    }

    fn detect(&self, input: Input<'_>) -> bool {
        if input.text.len() > MAX_TRANSCRIPT {
            return false;
        }
        serde_json::from_str::<Value>(input.text)
            .ok()
            .is_some_and(|root| messages(&root).is_some())
    }

    fn read(&self, input: Input<'_>) -> Result<Session, TranscriptError> {
        if input.text.len() > MAX_TRANSCRIPT {
            return Err(TranscriptError::TooLarge);
        }
        let root: Value =
            serde_json::from_str(input.text).map_err(|_| TranscriptError::UnsupportedFormat)?;
        let rows = messages(&root).ok_or(TranscriptError::UnsupportedFormat)?;
        let mut turns = Vec::new();
        let mut models = BTreeSet::new();
        for message in rows {
            let prose = string(message, "content").unwrap_or_default().trim();
            let timestamp = string(message, "timestamp").map(str::to_owned);
            match string(message, "role") {
                Some("user") if !hidden(message, prose) => {
                    let mut turn = Turn::new(Role::User, timestamp);
                    turn.text = prose.into();
                    turns.push(turn);
                }
                Some("assistant") => {
                    let model = string(message, "model").filter(|name| !name.is_empty());
                    let current = assistant_turn(&mut turns, timestamp, model.map(str::to_owned));
                    if let Some(model) = model {
                        current.model.get_or_insert_with(|| model.to_owned());
                        models.insert(model);
                    }
                    if !prose.is_empty() {
                        append_prose(current, prose);
                    }
                    for call in calls(message) {
                        add_writes(call, &mut current.files);
                    }
                }
                _ => {}
            }
        }
        turns.retain(|turn| {
            turn.role == Role::User || !turn.text.is_empty() || !turn.files.is_empty()
        });
        let model = (models.len() == 1)
            .then(|| models.pop_first())
            .flatten()
            .map(str::to_owned);
        Ok(Session {
            format: self.format().into(),
            harness: self.label().into(),
            harness_version: None,
            started_at: string(&root, "createdAt")
                .or_else(|| string(&rows[0], "timestamp"))
                .map(str::to_owned),
            model,
            turns,
        })
    }
}

fn messages(root: &Value) -> Option<&[Value]> {
    let rows = root
        .as_array()
        .or_else(|| root.get("messages")?.as_array())?;
    if rows.is_empty() || rows.iter().any(|message| string(message, "role").is_none()) {
        return None;
    }
    let envelope = root.get("projectId").is_some() || root.get("aiContext").is_some();
    let recognized_rows = rows.iter().any(|message| {
        message.get("blocks").is_some_and(Value::is_array)
            || calls(message).any(|call| {
                string(call, "name").is_some_and(|name| !name.is_empty())
                    && call.get("input").is_some_and(Value::is_object)
            })
    });
    (envelope || recognized_rows).then_some(rows)
}

fn string<'a>(record: &'a Value, field: &str) -> Option<&'a str> {
    record.get(field)?.as_str()
}

fn calls(record: &Value) -> impl Iterator<Item = &Value> {
    record
        .get("toolCalls")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
}

fn hidden(message: &Value, prose: &str) -> bool {
    prose.is_empty()
        || message
            .get("hidden")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        || prose.starts_with("[auto-continue]")
        || prose.starts_with("[project-context]")
}

fn add_writes(call: &Value, writes: &mut Vec<FileWrite>) {
    let Some(input) = call.get("input") else {
        return;
    };
    let Some(path) = string(input, "path").filter(|path| !path.is_empty()) else {
        return;
    };
    match string(call, "name") {
        Some("write_file") => {
            if let Some(content) = string(input, "content") {
                let complete = !elided(content);
                let text = if complete {
                    content.into()
                } else {
                    String::new()
                };
                writes.push(FileWrite {
                    path: path.into(),
                    kind: WriteKind::Create,
                    text,
                    complete,
                });
            }
        }
        Some("edit_file") => {
            let replacements = input
                .get("replacements")
                .and_then(Value::as_array)
                .map_or_else(|| std::slice::from_ref(input), Vec::as_slice);
            writes.extend(
                replacements
                    .iter()
                    .filter_map(|edit| string(edit, "new_string"))
                    .map(|text| FileWrite {
                        path: path.into(),
                        kind: WriteKind::Edit,
                        text: text.into(),
                        complete: true,
                    }),
            );
        }
        _ => {}
    }
}

fn elided(content: &str) -> bool {
    let length = content
        .strip_prefix("[elided ")
        .and_then(|prefix| prefix.strip_suffix(" chars; the file is on disk]"));
    length.is_some_and(|length| {
        !length.is_empty() && length.bytes().all(|number| number.is_ascii_digit())
    })
}
