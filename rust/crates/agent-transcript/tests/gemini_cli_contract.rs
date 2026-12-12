use molecule_api::agent_transcript::{Input, Role, TranscriptError, TranscriptReader, WriteKind};
use molecule_api_agent_transcripts::{
    GeminiCliReader, looks_like_gemini_session, part_text, read_gemini_session,
};
use serde_json::json;

const LOG: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../packages/api/bonds/agent-transcript/gemini-cli/src/__tests__/fixtures/session-2026-09-29T10-00-a1b2c3d4.jsonl"
));
const LEGACY: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../packages/api/bonds/agent-transcript/gemini-cli/src/__tests__/fixtures/session-legacy.json"
));
const CHECKPOINT: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../packages/api/bonds/agent-transcript/gemini-cli/src/__tests__/fixtures/checkpoint-notes.json"
));
const WRAPPED: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../packages/api/bonds/agent-transcript/gemini-cli/src/__tests__/fixtures/checkpoint-notes-wrapped.json"
));

#[test]
fn gemini_cli_replays_typescript_log_and_legacy_session() {
    for fixture in [LOG, LEGACY] {
        assert!(GeminiCliReader.detect(input(fixture)));
        let session = GeminiCliReader.read(input(fixture)).unwrap();
        assert_eq!(session.format, "gemini-cli");
        assert_eq!(session.harness, "Gemini CLI");
        assert_eq!(session.model.as_deref(), Some("gemini-3-pro"));
        assert_eq!(
            session.started_at.as_deref(),
            Some("2026-09-29T10:00:00.000Z")
        );
        assert_eq!(
            session.turns[0].timestamp.as_deref(),
            Some("2026-09-29T10:00:05.000Z")
        );
        assert_eq!(
            session
                .turns
                .iter()
                .map(|t| (t.role, t.text.as_str()))
                .collect::<Vec<_>>(),
            [
                (
                    Role::User,
                    "Create notes.md with a heading and one sentence about logs."
                ),
                (Role::Assistant, "I will create `notes.md` now."),
                (Role::User, "Rename the heading to Field notes."),
                (
                    Role::Assistant,
                    "Done — the heading is now \"Field notes\"."
                ),
            ]
        );
        let created = &session.turns[1].files;
        assert_eq!(created.len(), 1);
        assert_eq!(created[0].path, "/home/user/demo/notes.md");
        assert_eq!(created[0].kind, WriteKind::Create);
        assert_eq!(created[0].text, "# Notes\n\nLogs show what happened first.");
        assert!(created[0].complete);
        let edited = &session.turns[3].files;
        assert_eq!(edited.len(), 1);
        assert_eq!(edited[0].kind, WriteKind::Edit);
        assert_eq!(edited[0].text, "# Field notes");
    }
}

#[test]
fn gemini_cli_normalizes_bare_and_wrapped_checkpoint_user_and_tool_turns() {
    for fixture in [CHECKPOINT, WRAPPED] {
        assert!(looks_like_gemini_session(fixture));
        let session = read_gemini_session(fixture).unwrap();
        assert!(session.model.is_none());
        assert!(session.started_at.is_none());
        assert_eq!(
            session
                .turns
                .iter()
                .map(|t| (t.role, t.text.as_str()))
                .collect::<Vec<_>>(),
            [
                (
                    Role::User,
                    "Create notes.md with a heading and one sentence about logs."
                ),
                (
                    Role::Assistant,
                    "I will create `notes.md` now.\n\nCreated the file."
                ),
            ]
        );
        let writes = &session.turns[1].files;
        assert_eq!(writes.len(), 1);
        assert_eq!(writes[0].kind, WriteKind::Create);
        assert_eq!(writes[0].text, "# Notes\n\nLogs show what happened first.");
    }
}

#[test]
fn gemini_cli_validates_format_preserves_prose_and_replays_ordered_overwrites() {
    for unsupported in [
        "# Codex conversation",
        r#"[{"role":"user","parts":[{"text":"hi"}]}]"#,
        r#"{"type":"user","message":{"role":"user","content":"hi"}}"#,
    ] {
        assert!(!GeminiCliReader.detect(input(unsupported)));
        assert_eq!(
            GeminiCliReader.read(input(unsupported)).err(),
            Some(TranscriptError::UnsupportedFormat)
        );
    }
    assert_eq!(part_text(&json!("plain")), "plain");
    assert_eq!(part_text(&json!({"text":"one"})), "one");
    assert_eq!(
        part_text(&json!([{"text":"a"},{"text":"hidden","thought":true},{"text":"b"}])),
        "ab"
    );
    let replay = [
        json!({"sessionId":"rust-session","projectHash":"rust-project"}),
        json!({"id":"rust-user","type":"user","content":"Task"}),
        json!({"id":"rust-reply","type":"gemini","content":"First response"}),
        json!({"id":"rust-reply","type":"gemini","content":"Updated response","toolCalls":{"malformed":true}}),
        json!({"id":"rust-next","type":"user","content":"Later"}),
    ].iter().map(ToString::to_string).collect::<Vec<_>>().join("\n");
    let actual = GeminiCliReader.read(input(&replay)).unwrap();
    assert_eq!(
        actual
            .turns
            .iter()
            .map(|t| t.text.as_str())
            .collect::<Vec<_>>(),
        ["Task", "Updated response", "Later"]
    );
    assert!(actual.turns[1].files.is_empty());
}

fn input(text: &str) -> Input<'_> {
    Input {
        text,
        file_name: Some("rust-gemini-session.jsonl"),
    }
}
