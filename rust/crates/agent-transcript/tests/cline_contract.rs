use molecule_api::agent_transcript::{Input, Role, TranscriptError, TranscriptReader, WriteKind};
use molecule_api_agent_transcripts::{
    ClineReader, Replacement, looks_like_ui_messages, read_ui_messages, replacements_of,
};

const CLINE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../packages/api/bonds/agent-transcript/cline/src/__tests__/fixtures/cline-ui_messages.json"
));
const ROO: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../packages/api/bonds/agent-transcript/cline/src/__tests__/fixtures/roo-ui_messages.json"
));

#[test]
fn cline_matches_typescript_task_transcript_and_deduplicates_approval() {
    assert!(ClineReader.detect(input(CLINE)));
    let session = ClineReader.read(input(CLINE)).unwrap();
    assert_eq!(session, read_ui_messages(CLINE).unwrap());
    assert_eq!(session.harness, "Cline");
    assert_eq!(session.format, "cline");
    assert!(session.model.is_none());
    let timestamp = chrono::DateTime::from_timestamp_millis(1_790_582_401_500)
        .unwrap()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    assert_eq!(session.started_at.as_deref(), Some(timestamp.as_str()));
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
                "I will create the notes file.\n\nShould the heading say \"Field notes\" instead?"
            ),
            (Role::User, "Yes, rename it."),
            (
                Role::Assistant,
                "Created notes.md and renamed its heading to \"Field notes\"."
            ),
        ]
    );
    assert_eq!(session.turns[1].files.len(), 1);
    let created = &session.turns[1].files[0];
    assert_eq!(created.path, "notes.md");
    assert_eq!(created.kind, WriteKind::Create);
    assert_eq!(created.text, "# Notes\n\nLogs show what happened first.");
    assert!(created.complete);
    let edited = &session.turns[3].files[0];
    assert_eq!(edited.kind, WriteKind::Edit);
    assert_eq!(edited.text, "# Field notes");
}

#[test]
fn roo_matches_typescript_search_replace_and_incomplete_diff() {
    let session = ClineReader.read(input(ROO)).unwrap();
    assert_eq!(session.harness, "Roo Code");
    assert_eq!(session.turns[0].text, "Add a greeting function to app.ts.");
    assert_eq!(
        session.turns.iter().map(|t| t.role).collect::<Vec<_>>(),
        [Role::User, Role::Assistant, Role::User, Role::Assistant]
    );
    let edited = &session.turns[1].files[0];
    assert_eq!(edited.path, "src/app.ts");
    assert_eq!(edited.kind, WriteKind::Edit);
    assert!(edited.complete);
    assert_eq!(
        edited.text,
        "export function greet(name: string): string {\n  return `Hello, ${name}`\n}"
    );
    let incomplete = &session.turns[3].files[0];
    assert_eq!(incomplete.kind, WriteKind::Edit);
    assert!(!incomplete.complete);
    assert!(incomplete.text.is_empty());
}

#[test]
fn cline_exports_patch_replacements_and_refuses_other_transcript_shapes() {
    for unrecognized in [
        "[]",
        "# Codex conversation\n\n## User\n\nhi",
        r#"[{"role":"user","content":[{"type":"text","text":"hello"}]}]"#,
        r#"[{"type":"say","ts":"wrong","say":"text"}]"#,
    ] {
        assert!(!looks_like_ui_messages(unrecognized));
        assert_eq!(
            ClineReader.read(input(unrecognized)).err(),
            Some(TranscriptError::UnsupportedFormat)
        );
    }
    assert_eq!(
        replacements_of(
            "*** Begin Patch\n*** Add File: a.md\n+# A\n+text\n*** Update File: b.md\n@@\n-old\n+new\n*** End Patch"
        ),
        [
            Replacement {
                text: "# A\ntext".to_owned(),
                create: true
            },
            Replacement {
                text: "new".to_owned(),
                create: false
            },
        ]
    );
    assert_eq!(
        replacements_of("------- SEARCH\r\n=======\r\n  data\r\n+++++++ REPLACE"),
        [Replacement {
            text: "  data".to_owned(),
            create: true
        },]
    );
}

fn input(text: &str) -> Input<'_> {
    Input {
        text,
        file_name: Some("ui_messages.json"),
    }
}
