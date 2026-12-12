//! Transcript readers for explicit inputs.

mod aider;
mod claude_code;
mod claude_export;
mod cline;
mod codex;
mod copilot;
mod cursor;
mod gemini_cli;
mod markdown;
mod molecule_ide;
mod opencode;
mod patch;
mod pi;

pub use aider::{AiderReader, EditBlock, edit_blocks};
pub use claude_code::{ClaudeCodeReader, looks_like_session_jsonl, read_session_jsonl};
pub use claude_export::{looks_like_export_text, read_export_text};
pub use cline::{
    ClineReader, Replacement, looks_like_ui_messages, read_ui_messages, replacements_of,
};
pub use codex::CodexReader;
pub use copilot::CopilotReader;
pub use cursor::CursorReader;
pub use gemini_cli::{GeminiCliReader, looks_like_gemini_session, part_text, read_gemini_session};
pub use markdown::{ASSISTANT_NAMES, ChatStyle, MarkdownChat, USER_NAMES, chat_style};
pub use molecule_ide::MoleculeIdeReader;
pub use opencode::OpenCodeReader;
pub use pi::{PiReader, looks_like_pi_session, read_pi_session};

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

fn timestamp_millis(value: Option<f64>) -> Option<String> {
    let millis = value.filter(|millis| millis.is_finite() && millis.abs() <= 8.64e15)? as i64;
    chrono::DateTime::from_timestamp_millis(millis)
        .map(|date| date.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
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

    /// Include only readers for recognized application and CLI exports.
    pub fn harnesses() -> Self {
        Self::new(harness_readers())
    }

    fn reader(&self, input: Input<'_>) -> Option<&dyn TranscriptReader> {
        self.readers
            .iter()
            .find(|reader| reader.detect(input))
            .map(Arc::as_ref)
    }
}

impl Default for AutoDetect {
    fn default() -> Self {
        let mut readers = harness_readers();
        readers.push(Arc::new(MarkdownChat));
        Self::new(readers)
    }
}

/// Readers in the same priority order as the TypeScript native harness provider.
pub fn harness_readers() -> Vec<Arc<dyn TranscriptReader>> {
    vec![
        Arc::new(ClaudeCodeReader),
        Arc::new(CodexReader),
        Arc::new(MoleculeIdeReader),
        Arc::new(GeminiCliReader),
        Arc::new(ClineReader),
        Arc::new(OpenCodeReader),
        Arc::new(PiReader),
        Arc::new(CopilotReader),
        Arc::new(CursorReader),
        Arc::new(AiderReader),
    ]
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
