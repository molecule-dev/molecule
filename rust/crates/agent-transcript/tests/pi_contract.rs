use molecule_api::agent_transcript::{Input, Role, TranscriptError, TranscriptReader, WriteKind};
use molecule_api_agent_transcripts::{PiReader, looks_like_pi_session, read_pi_session};

const SESSION: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../packages/api/bonds/agent-transcript/pi/src/__tests__/fixtures/session-v1.0.0.jsonl"
));
const STREAM: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../packages/api/bonds/agent-transcript/pi/src/__tests__/fixtures/pi-mode-json.jsonl"
));

#[test]
fn pi_matches_typescript_session_branch_and_successful_edit_shapes() {
    assert!(PiReader.detect(input(SESSION)));
    let session = PiReader.read(input(SESSION)).unwrap();
    assert_eq!(session, read_pi_session(SESSION).unwrap());
    assert_eq!(session.format, "pi");
    assert_eq!(session.harness, "Pi");
    assert_eq!(session.model.as_deref(), Some("claude-sonnet-5-5"));
    assert_eq!(
        session.started_at.as_deref(),
        Some("2026-10-03T10:15:34.739Z")
    );
    assert!(session.harness_version.is_none());
    assert_eq!(
        session.turns[0].timestamp.as_deref(),
        Some("2026-10-03T10:16:00.000Z")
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
                "Create notes.md with a heading and one line about logs."
            ),
            (
                Role::Assistant,
                "Creating `notes.md`.\n\nDone \u{2028} created it."
            ),
            (
                Role::User,
                "Rename the heading to Field notes and add a changelog line."
            ),
            (
                Role::Assistant,
                "Renaming.\n\nRenamed it and added the changelog line."
            ),
        ]
    );
    assert_eq!(session.turns[1].files.len(), 1);
    let created = &session.turns[1].files[0];
    assert_eq!(
        (
            created.path.as_str(),
            created.kind,
            created.text.as_str(),
            created.complete
        ),
        (
            "notes.md",
            WriteKind::Create,
            "# Notes\n\nLogs show what happened first.",
            true
        )
    );
    assert_eq!(
        session.turns[3]
            .files
            .iter()
            .map(|w| (w.path.as_str(), w.kind, w.text.as_str(), w.complete))
            .collect::<Vec<_>>(),
        [
            ("notes.md", WriteKind::Edit, "# Field notes", true),
            ("notes.md", WriteKind::Edit, "first, then why.", true),
            (
                "CHANGELOG.md",
                WriteKind::Edit,
                "# Changelog\n\n- Renamed the heading.",
                true
            ),
            ("README.md", WriteKind::Edit, "b", true),
            ("LEGACY.md", WriteKind::Edit, "y", true),
        ]
    );
}

#[test]
fn pi_follows_the_branch_ending_at_the_last_entry_and_ignores_torn_json() {
    let mut lines: Vec<_> = SESSION.lines().collect();
    let abandoned = lines
        .iter()
        .position(|line| line.contains(r#""id":"b0000003""#))
        .unwrap();
    let moved = lines.remove(abandoned);
    lines.extend([moved, "{\"type\":"]);
    let session = read_pi_session(&lines.join("\n")).unwrap();
    assert_eq!(
        session
            .turns
            .iter()
            .map(|t| t.text.as_str())
            .collect::<Vec<_>>(),
        [
            "Create notes.md with a heading and one line about logs.",
            "Creating `notes.md`.\n\nDone \u{2028} created it.",
            "Delete it instead.",
            "",
        ]
    );
    assert_eq!(session.turns[3].files.len(), 1);
    let write = &session.turns[3].files[0];
    assert_eq!(
        (
            write.path.as_str(),
            write.kind,
            write.text.as_str(),
            write.complete
        ),
        ("notes.md", WriteKind::Create, "", true)
    );
}

#[test]
fn pi_reads_completed_stream_messages_and_rejects_foreign_headers() {
    assert!(looks_like_pi_session(STREAM));
    let stream = PiReader.read(input(STREAM)).unwrap();
    assert_eq!(stream.turns.len(), 2);
    assert_eq!(stream.turns[0].text, "Fix the failing test.");
    assert_eq!(
        stream.turns[1].text,
        "Fixing the test.\n\nDone \u{2028} the sum now adds."
    );
    let timestamp = chrono::DateTime::from_timestamp_millis(1_791_022_599_000).unwrap();
    assert_eq!(
        stream.turns[0].timestamp.as_deref(),
        Some(
            timestamp
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
                .as_str()
        )
    );
    assert_eq!(stream.turns[1].files.len(), 1);
    let write = &stream.turns[1].files[0];
    assert_eq!(
        (
            write.path.as_str(),
            write.kind,
            write.text.as_str(),
            write.complete
        ),
        ("src/math.ts", WriteKind::Edit, "a + b", true)
    );
    for foreign in [
        r#"{"type":"session_meta","payload":{}}"#,
        r#"{"type":"session","id":"x"}"#,
        r#"{"type":"session","version":9,"id":"x","cwd":"/"}"#,
        r#"{"type":"session","version":null,"id":"x","cwd":"/"}"#,
        r#"{"parentUuid":null,"type":"user","message":{}}"#,
        "hello",
    ] {
        assert!(!looks_like_pi_session(foreign));
        assert_eq!(
            PiReader.read(input(foreign)).err(),
            Some(TranscriptError::UnsupportedFormat)
        );
    }
}

fn input(text: &str) -> Input<'_> {
    Input {
        text,
        file_name: Some("rust-session.jsonl"),
    }
}
