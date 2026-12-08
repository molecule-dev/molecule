use molecule_api::agent_transcript::{Input, Role, TranscriptError, TranscriptReader, WriteKind};
use molecule_api_agent_transcripts::{
    AutoDetect, ClaudeCodeReader, harness_readers, looks_like_export_text,
    looks_like_session_jsonl, read_export_text, read_session_jsonl,
};

const EXPORT: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../packages/api/bonds/agent-transcript/claude-code/src/__tests__/fixtures/export-v2.1.281.txt"
));
const LOG: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../packages/api/bonds/agent-transcript/claude-code/src/__tests__/fixtures/session-v2.1.281.jsonl"
));
const PROMPT: &str = "Reply with a markdown heading \"## Why logs first\", then two short paragraphs about reading logs before code, one with bold words, then a bullet list of two items. Do not use any tools.";

#[test]
fn claude_code_matches_typescript_terminal_export_prose_and_inline_file_diffs() {
    assert!(looks_like_export_text(EXPORT));
    let export = ClaudeCodeReader.read(input(EXPORT)).unwrap();
    assert_eq!(export, read_export_text(EXPORT).unwrap());
    assert_eq!(export.harness, "Claude Code");
    assert_eq!(export.harness_version.as_deref(), Some("2.1.281"));
    assert_eq!(export.model.as_deref(), Some("Haiku 4.5"));
    assert_eq!(
        export.turns.iter().map(|t| t.role).collect::<Vec<_>>(),
        [Role::User, Role::Assistant, Role::User, Role::Assistant]
    );
    assert_eq!(export.turns[0].text, PROMPT);
    let second_prompt = &export.turns[2].text;
    assert!(second_prompt.starts_with("Now use the Write tool "));
    assert!(second_prompt.ends_with("change \"Notes\" to \"Field notes\". Then say: written"));
    let reply: Vec<_> = export.turns[1].text.split("\n\n").collect();
    assert_eq!(reply[0], "Why logs first");
    assert!(reply[1].starts_with(
        "When debugging, logs are your most direct window into what the code actually did."
    ));
    assert!(reply[1].ends_with("logs tell you what did happen."));
    assert_eq!(reply[3].lines().count(), 2);
    let written = &export.turns[3];
    assert_eq!(written.text, "written");
    assert_eq!(
        written
            .files
            .iter()
            .map(|w| (w.path.as_str(), w.kind, w.text.as_str(), w.complete))
            .collect::<Vec<_>>(),
        [
            (
                "notes.md",
                WriteKind::Create,
                "# Notes\n\nThis is the first sentence of my notes. This is the second sentence of my notes.",
                true
            ),
            ("notes.md", WriteKind::Edit, "# Field notes", true),
        ]
    );
    let collapsed = EXPORT.replace(
        "❯ Now use",
        "  Made 1 scratchpad edit +1 (ctrl+o to expand)\n\n❯ Now use",
    );
    assert_eq!(
        read_export_text(&collapsed).unwrap().turns[2].text,
        *second_prompt
    );
}

#[test]
fn claude_code_matches_typescript_jsonl_and_skips_sidechains_and_torn_records() {
    assert!(looks_like_session_jsonl(LOG));
    let session = ClaudeCodeReader.read(input(LOG)).unwrap();
    assert_eq!(session.harness_version.as_deref(), Some("2.1.281"));
    assert_eq!(session.model.as_deref(), Some("claude-haiku-4-5-20251001"));
    assert!(
        session
            .started_at
            .as_deref()
            .unwrap()
            .starts_with("2026-09-24T")
    );
    assert_eq!(session.turns.len(), 4);
    assert_eq!(session.turns[0].text, PROMPT.replace("bold", "**bold**"));
    assert!(session.turns[1].text.starts_with("## Why logs first"));
    assert!(session.turns[1].text.contains("**"));
    let written = &session.turns[3];
    assert_eq!(written.text, "written");
    assert!(written.files[0].path.ends_with("/notes.md"));
    assert!(written.files[0].text.contains("# Notes"));
    assert_eq!(written.files[0].kind, WriteKind::Create);
    assert!(written.files[0].complete);
    assert!(written.files[1].text.contains("Field notes"));
    assert_eq!(written.files[1].kind, WriteKind::Edit);
    let sidechain = r#"{"type":"user","isSidechain":true,"uuid":"rust-sidechain","message":{"role":"user","content":"Subagent task"}}"#;
    let torn = format!("{LOG}\n{sidechain}\n{{\"type\":");
    assert_eq!(read_session_jsonl(&torn).unwrap(), session);
    for unrecognized in [
        "Plain notes",
        "# Codex conversation\n\n## User\n\nhi",
        "Human: hi\n\nAssistant: hello",
    ] {
        assert!(!ClaudeCodeReader.detect(input(unrecognized)));
        assert_eq!(
            ClaudeCodeReader.read(input(unrecognized)).err(),
            Some(TranscriptError::UnsupportedFormat)
        );
    }
}

#[test]
fn autodetect_filters_harnesses_and_uses_markdown_only_as_a_fallback() {
    assert_eq!(harness_readers().len(), 10);
    let auto = AutoDetect::default();
    let harnesses = AutoDetect::harnesses();
    assert_eq!(auto.read(input(LOG)).unwrap().format, "claude-code");
    assert_eq!(harnesses.read(input(EXPORT)).unwrap().format, "claude-code");
    let plain = input("## User\n\nCan you help?\n\n## Assistant\n\nOf course.");
    assert!(auto.detect(plain));
    assert_eq!(auto.read(plain).unwrap().format, "markdown-chat");
    assert!(!harnesses.detect(plain));
}

fn input(text: &str) -> Input<'_> {
    Input {
        text,
        file_name: Some("rust-claude-transcript"),
    }
}
