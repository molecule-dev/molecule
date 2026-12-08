use molecule_api::agent_transcript::{Input, Role, TranscriptError, TranscriptReader, WriteKind};
use molecule_api_agent_transcripts::{CursorReader, MoleculeIdeReader};

#[test]
fn cursor_export_retains_version_prose_and_same_speaker_message_order() {
    let text = concat!(
        "# Rust notes\r\n",
        "_Exported on 1/23/2026 at 19:23:47 CST from Cursor (2.3.41)_\r\n\r\n",
        "---\r\n\r\n**User**\r\n\r\nA question.\r\n\r\n---\r\n",
        "**Cursor**\r\n\r\nFirst explanation.\r\n\r\n---\r\n",
        "**Cursor**\r\n\r\nFollow-up.\r\n---\r\n",
    );
    assert!(CursorReader.detect(input(text)));
    let session = CursorReader.read(input(text)).unwrap();
    assert_eq!(session.format, "cursor");
    assert_eq!(session.harness, "Cursor");
    assert_eq!(session.harness_version.as_deref(), Some("2.3.41"));
    assert!(session.started_at.is_none() && session.model.is_none());
    assert_eq!(session.turns.len(), 2);
    assert_eq!(session.turns[0].role, Role::User);
    assert_eq!(session.turns[0].text, "A question.");
    assert_eq!(session.turns[1].role, Role::Assistant);
    assert_eq!(session.turns[1].text, "First explanation.\n\nFollow-up.");
    assert!(session.turns.iter().all(|turn| turn.files.is_empty()));
    let unrelated = "# Rust notes\n**User**\nA question.\n**Cursor**\nAn answer.";
    assert!(!CursorReader.detect(input(unrelated)));
    assert_eq!(
        CursorReader.read(input(unrelated)).err(),
        Some(TranscriptError::UnsupportedFormat)
    );
}

#[test]
fn molecule_ide_transcript_distinguishes_user_prompts_and_stored_file_writes() {
    let text = r#"{
        "projectId":"rust-fixture",
        "createdAt":"2026-01-01T01:00:00Z",
        "messages":[
            {"role":"system","content":"Platform notice"},
            {"role":"user","content":"[project-context] private context"},
            {"role":"user","content":"[auto-continue] hidden task"},
            {"role":"user","content":"Hidden record", "hidden":true},
            {"role":"user","content":"  Please update the notes.  ","timestamp":"2026-01-01T01:00:01Z"},
            {"role":"assistant","content":"I updated them.","timestamp":"2026-01-01T01:00:02Z","model":"rust-fixture-model","toolCalls":[
                {"name":"write_file","input":{"path":"rust-notes.md","content":"First note"}},
                {"name":"write_file","input":{"path":"rust-long.md","content":"[elided 2048 chars; the file is on disk]"}},
                {"name":"read_file","input":{"path":"rust-private.md"}}
            ]},
            {"role":"assistant","content":"And added one more.","model":"rust-fixture-model","toolCalls":[
                {"name":"edit_file","input":{"path":"rust-notes.md","replacements":[{"new_string":"Second note"}, {"new_string":null}]}}
            ]},
            {"role":"user","content":"Thanks."},
            {"role":"assistant","content":""}
        ]
    }"#;
    assert!(MoleculeIdeReader.detect(input(text)));
    let session = MoleculeIdeReader.read(input(text)).unwrap();
    assert_eq!(session.model.as_deref(), Some("rust-fixture-model"));
    assert_eq!(session.started_at.as_deref(), Some("2026-01-01T01:00:00Z"));
    assert_eq!(session.turns.len(), 3);
    assert_eq!(session.turns[0].text, "Please update the notes.");
    let assistant = &session.turns[1];
    assert_eq!(assistant.timestamp.as_deref(), Some("2026-01-01T01:00:02Z"));
    assert_eq!(assistant.text, "I updated them.\n\nAnd added one more.");
    assert_eq!(assistant.files.len(), 3);
    assert_eq!(assistant.files[0].kind, WriteKind::Create);
    assert_eq!(assistant.files[0].text, "First note");
    assert!(!assistant.files[1].complete);
    assert!(assistant.files[1].text.is_empty());
    assert_eq!(assistant.files[2].kind, WriteKind::Edit);
    assert_eq!(assistant.files[2].text, "Second note");
    assert_eq!(session.turns[2].text, "Thanks.");
    assert!(!format!("{session:?}").contains("First note"));
}

#[test]
fn molecule_ide_detects_bare_rows_with_ide_markers_and_rejects_generic_conversations() {
    let plain = r#"[{"role":"user","content":"Hello"}]"#;
    assert!(!MoleculeIdeReader.detect(input(plain)));
    let stored = r#"[{"role":"user","content":"Hello","blocks":[],"timestamp":"rust-time"},
        {"role":"assistant","content":"Hello","model":"rust-a"},
        {"role":"assistant","content":"Again","model":"rust-b"}]"#;
    let parsed = MoleculeIdeReader.read(input(stored)).unwrap();
    assert_eq!(parsed.started_at.as_deref(), Some("rust-time"));
    assert!(parsed.model.is_none());
    assert_eq!(parsed.turns[1].model.as_deref(), Some("rust-a"));
}

fn input(text: &str) -> Input<'_> {
    Input {
        text,
        file_name: Some("rust-transcript"),
    }
}
