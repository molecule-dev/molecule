use molecule_api::agent_transcript::{Input, Role, TranscriptError, TranscriptReader, WriteKind};
use molecule_api_agent_transcripts::{AiderReader, CopilotReader, OpenCodeReader, edit_blocks};

#[test]
fn opencode_matches_the_original_completed_tool_export_fixture() {
    let export = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/bonds/agent-transcript/opencode/src/__tests__/fixtures/opencode-export.json"
    ));
    let expected: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/opencode-typescript-normalized.json")).unwrap();
    assert!(OpenCodeReader.detect(input(export)));
    let session = OpenCodeReader.read(input(export)).unwrap();
    assert_eq!(serde_json::to_value(session).unwrap(), expected);
    assert!(!OpenCodeReader.detect(input(r#"{"info":{"id":"other"},"messages":[]}"#)));
}

#[test]
fn opencode_export_retains_user_prose_completed_writes_and_timestamp() {
    let sample = r#"{
        "info":{"id":"ses_rust_example","version":"1.0.5","time":{"created":1767225600000}},
        "messages":[
            {"info":{"role":"user","time":{"created":1767225601000}},"parts":[
                {"type":"text","text":"  Add a note.  "},
                {"type":"text","text":"Attached context","synthetic":true},
                {"type":"text","text":"Ignore this","ignored":true}
            ]},
            {"info":{"role":"assistant","modelID":"rust-fixture-model","time":{"created":1767225602000}},"parts":[
                {"type":"reasoning","text":"Intermediate reasoning"},
                {"type":"text","text":"I added the note."},
                {"type":"tool","tool":"write","state":{"status":"completed","input":{"filePath":"rust-note.txt","content":"Example"}}},
                {"type":"tool","tool":"write","state":{"status":"pending","input":{"filePath":"rust-unwritten.txt","content":"Ignore"}}}
            ]},
            {"info":{"role":"assistant","modelID":"rust-other-model"},"parts":[
                {"type":"text","text":"Follow-up."},
                {"type":"tool","tool":"edit","state":{"status":"completed","input":{"filePath":"rust-note.txt","newString":"Changed"}}},
                {"type":"tool","tool":"apply_patch","state":{"status":"completed","input":{"patchText":"*** Begin Patch\n*** Add File: rust-extra.txt\n+extra\n*** Update File: rust-note.txt\n-Example\n+Revised\n*** End Patch"}}}
            ]}
        ]
    }"#;
    assert!(OpenCodeReader.detect(input(sample)));
    let session = OpenCodeReader.read(input(sample)).unwrap();
    assert_eq!(session.harness_version.as_deref(), Some("1.0.5"));
    assert_eq!(session.model.as_deref(), Some("rust-fixture-model"));
    assert_eq!(
        session.started_at.as_deref(),
        Some("2026-01-01T00:00:00.000Z")
    );
    assert_eq!(session.turns.len(), 2);
    assert_eq!(session.turns[0].text, "Add a note.");
    assert_eq!(session.turns[1].text, "I added the note.\n\nFollow-up.");
    let files = &session.turns[1].files;
    assert_eq!(
        files
            .iter()
            .map(|file| (file.path.as_str(), file.kind, file.text.as_str()))
            .collect::<Vec<_>>(),
        [
            ("rust-note.txt", WriteKind::Create, "Example"),
            ("rust-note.txt", WriteKind::Edit, "Changed"),
            ("rust-extra.txt", WriteKind::Create, "extra"),
            ("rust-note.txt", WriteKind::Edit, "Revised"),
        ]
    );
    let unsupported = r#"{"info":{"id":"rust","time":{"created":1767225600000}},"messages":[{"info":{"role":"system"},"parts":[]}]}"#;
    assert!(!OpenCodeReader.detect(input(unsupported)));
    assert_eq!(
        OpenCodeReader.read(input(unsupported)).err(),
        Some(TranscriptError::UnsupportedFormat)
    );
}

#[test]
fn copilot_export_merges_markdown_and_file_edits_while_skipping_hidden_requests() {
    let sample = r#"{
        "responderUsername":"GitHub Copilot",
        "requests":[
            {"message":"Invisible","hiddenFromTranscript":true,"response":[{"value":"Invisible reply"}]},
            {"message":{"text":"  Update the notes.  "},"timestamp":1767225600000,"modelId":"rust-fixture-model", "response":[
                {"value":"Updated "},
                {"kind":"inlineReference","inlineReference":{"uri":{"path":"/work/rust-notes.txt"}}},
                {"value":"."},
                {"kind":"textEditGroup","uri":{"fsPath":"/work/rust-notes.txt"},"edits":[[{"text":"First"},{"text":""}],[{"text":"Second"}]]}
            ]},
            {"message":"Automatic context", "isSystemInitiated":true,"response":[{"value":"One more note."}]},
            {"message":"Thanks", "timestamp":1767225601000,"response":null}
        ]
    }"#;
    assert!(CopilotReader.detect(input(sample)));
    let session = CopilotReader.read(input(sample)).unwrap();
    assert_eq!(session.harness, "GitHub Copilot Chat");
    assert_eq!(
        session.started_at.as_deref(),
        Some("2026-01-01T00:00:00.000Z")
    );
    assert_eq!(session.model.as_deref(), Some("rust-fixture-model"));
    assert_eq!(session.turns.len(), 3);
    assert_eq!(session.turns[0].text, "Update the notes.");
    assert_eq!(session.turns[1].role, Role::Assistant);
    assert_eq!(
        session.turns[1].text,
        "Updated \x60rust-notes.txt\x60.\n\nOne more note."
    );
    let file = &session.turns[1].files[0];
    assert_eq!(file.path, "/work/rust-notes.txt");
    assert_eq!(file.kind, WriteKind::Edit);
    assert_eq!(file.text, "First\nSecond");
    assert_eq!(session.turns[2].text, "Thanks");
    let other = r#"{"responderUsername":"Other Participant","requests":[]}"#;
    assert_eq!(
        CopilotReader.read(input(other)).unwrap().harness,
        "VS Code Chat (Other Participant)"
    );
    assert!(!CopilotReader.detect(input(r#"{"requests":[]}"#)));
}

fn input(text: &str) -> Input<'_> {
    Input {
        text,
        file_name: Some("rust-transcript-fixture.json"),
    }
}

#[test]
fn aider_history_merges_sessions_and_records_only_applied_file_writes() {
    let sample = concat!(
        "Intro\r\n# aider chat started at 2026-01-01 11:20:00\r\n",
        "> Aider v0.86.1  \r\n> Main model: rust-model with diff edit format  \r\n",
        "#### /help  \r\n#### <blank>  \r\n\r\n",
        "#### Please add notes  \r\n#### and keep the existing header  \r\n\r\n",
        "#### Existing reader-facing heading\r\n> A normal quote\r\n\r\n",
        "rust-fixtures/rust-note.txt\r\n\x60\x60\x60text\r\n<<<<<<< SEARCH\r\nExisting\r\n=======\r\nUpdated\r\n>>>>>>> REPLACE\r\n\x60\x60\x60\r\n",
        "rust-unapplied.txt\r\n\x60\x60\x60text\r\n<<<<<<< SEARCH\r\n=======\r\nUndone\r\n>>>>>>> REPLACE\r\n\x60\x60\x60\r\n",
        "> Applied edit to rust-note.txt  \r\n> Applied edit to rust-elided.txt  \r\n",
        "# aider chat started at 2026-01-02 11:00:00\r\n",
        "> Model: rust-model with whole edit format  \r\n",
        "#### Create a second note  \r\n\r\n",
        "rust-second.txt\r\n\x60\x60\x60text\r\nSecond\r\n\x60\x60\x60\r\n",
        "> Applied edit to rust-second.txt  \r\n",
    );
    assert!(AiderReader.detect(input(sample)));
    let session = AiderReader.read(input(sample)).unwrap();
    assert_eq!(session.started_at.as_deref(), Some("2026-01-01T11:20:00"));
    assert_eq!(session.model.as_deref(), Some("rust-model"));
    assert_eq!(session.turns.len(), 4);
    assert_eq!(
        session.turns[0].text,
        "Please add notes\nand keep the existing header"
    );
    assert!(
        session.turns[1]
            .text
            .contains("#### Existing reader-facing heading\n> A normal quote")
    );
    let blocks = edit_blocks(&session.turns[1].text);
    assert_eq!(blocks.len(), 2);
    assert_eq!(blocks[0].search, "Existing");
    let written = &session.turns[1].files;
    assert_eq!(written.len(), 2);
    assert_eq!(written[0].path, "rust-note.txt");
    assert_eq!(written[0].kind, WriteKind::Edit);
    assert_eq!(written[0].text, "Updated");
    assert!(!written[1].complete);
    assert_eq!(session.turns[3].files[0].kind, WriteKind::Create);
    assert_eq!(session.turns[3].files[0].text, "Second");
    assert!(!AiderReader.detect(input("# An unrelated Markdown file")));
}

#[test]
fn aider_matches_the_original_multisession_history_fixture() {
    let history = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/bonds/agent-transcript/aider/src/__tests__/fixtures/.aider.chat.history.md"
    ));
    let expected: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/aider-typescript-normalized.json")).unwrap();
    assert!(AiderReader.detect(input(history)));
    let session = AiderReader.read(input(history)).unwrap();
    assert_eq!(serde_json::to_value(session).unwrap(), expected);

    let first = history
        .split("# aider chat started at 2026-09-29")
        .next()
        .unwrap();
    let session = AiderReader.read(input(first)).unwrap();
    assert_eq!(
        session.model.as_deref(),
        Some("anthropic/claude-sonnet-4-5")
    );
    assert_eq!(session.turns.len(), 2);
    assert_eq!(
        AiderReader.read(input("# Unrelated notes")).unwrap_err(),
        TranscriptError::UnsupportedFormat
    );
}
