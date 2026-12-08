//! Transcript readers for explicit inputs.

mod codex;
mod cursor;
mod markdown;
mod molecule_ide;
mod patch;

pub use codex::CodexReader;
pub use cursor::CursorReader;
pub use markdown::{ASSISTANT_NAMES, ChatStyle, MarkdownChat, USER_NAMES, chat_style};
pub use molecule_ide::MoleculeIdeReader;

use std::sync::Arc;

use molecule_api::agent_transcript::{
    Input, Role, Session, TranscriptError, TranscriptReader, Turn,
};

const MAX_TRANSCRIPT: usize = 32 * 1024 * 1024;

fn assistant_turn(
    turns: &mut Vec<Turn>,
    timestamp: Option<String>,
    model: Option<String>,
) -> &mut Turn {
    if turns.last().is_none_or(|last| last.role == Role::User) {
        let mut turn = Turn::new(Role::Assistant, timestamp);
        turn.model = model;
        turns.push(turn);
    }
    turns.last_mut().expect("appended assistant turn")
}

fn append_prose(turn: &mut Turn, text: &str) {
    if !turn.text.is_empty() {
        turn.text.push_str("\n\n");
    }
    turn.text.push_str(text);
}

/// Compose readers in priority order and dispatch to the first recognized format.
pub struct AutoDetect {
    readers: Vec<Arc<dyn TranscriptReader>>,
    labels: String,
}

impl AutoDetect {
    pub fn new(readers: Vec<Arc<dyn TranscriptReader>>) -> Self {
        let labels = readers
            .iter()
            .map(|reader| reader.label())
            .collect::<Vec<_>>()
            .join(", ");
        Self { readers, labels }
    }

    fn reader(&self, input: Input<'_>) -> Option<&dyn TranscriptReader> {
        self.readers
            .iter()
            .find(|reader| reader.detect(input))
            .map(Arc::as_ref)
    }
}

impl TranscriptReader for AutoDetect {
    fn format(&self) -> &'static str {
        "autodetect"
    }

    fn label(&self) -> &str {
        &self.labels
    }

    fn detect(&self, input: Input<'_>) -> bool {
        self.reader(input).is_some()
    }

    fn read(&self, input: Input<'_>) -> Result<Session, TranscriptError> {
        if input.text.len() > MAX_TRANSCRIPT {
            return Err(TranscriptError::TooLarge);
        }
        self.reader(input)
            .ok_or(TranscriptError::UnsupportedFormat)?
            .read(input)
    }
}
