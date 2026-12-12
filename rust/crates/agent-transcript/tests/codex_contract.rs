use std::sync::Arc;

use molecule_api::{
    agent_transcript::{
        AGENT_TRANSCRIPT, Input, Role, TranscriptError, TranscriptReader, WriteKind, provider,
    },
    bond::Registry,
};
use molecule_api_agent_transcripts::CodexReader;
use serde_json::json;

const EXPORTED: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../packages/api/bonds/agent-transcript/codex/src/__tests__/fixtures/export-v0.156.1.md"
));
const ROLLOUT: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../packages/api/bonds/agent-transcript/codex/src/__tests__/fixtures/rollout-v0.156.1.jsonl"
));

fn input(text: &str) -> Input<'_> {
    Input {
        text,
        file_name: None,
    }
}

#[test]
fn codex_export_and_rollout_share_the_typescript_fixture_turns() {
    let registry = Registry::default();
    assert!(provider(&registry).is_err());
    registry.bond(AGENT_TRANSCRIPT, Arc::new(CodexReader));
    let reader = provider(&registry).unwrap();
    assert!(reader.detect(input(EXPORTED)));
    assert!(reader.detect(input(ROLLOUT)));
    let exported = reader.read(input(EXPORTED)).unwrap();
    let rollout = reader.read(input(ROLLOUT)).unwrap();
    let expected: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/codex-typescript-normalized.json")).unwrap();
    assert_eq!(serde_json::to_value(&exported).unwrap(), expected["export"]);
    assert_eq!(serde_json::to_value(&rollout).unwrap(), expected["rollout"]);
    assert_eq!(rollout.harness_version.as_deref(), Some("0.156.1"));
    assert!(rollout.started_at.is_some());
    assert!(rollout.model.is_some());
    assert_eq!(exported.format, "codex");
    assert_eq!(exported.harness, "Codex CLI");
    assert_eq!(exported.turns.len(), 2);
    assert_eq!(rollout.turns.len(), 2);
    assert_eq!(exported.turns[0].role, Role::User);
    assert_eq!(exported.turns[0].text, rollout.turns[0].text);
    for (session, _) in [(&exported, "markdown"), (&rollout, "rollout")] {
        let assistant = &session.turns[1];
        assert_eq!(assistant.role, Role::Assistant);
        assert!(assistant.text.contains("## Why logs first"));
        assert!(assistant.files.iter().any(|file| {
            file.path.ends_with("notes.md")
                && file.kind == WriteKind::Create
                && file.text.starts_with("# Notes\n")
        }));
        assert!(assistant.files.iter().any(|file| {
            file.path.ends_with("notes.md")
                && file.kind == WriteKind::Edit
                && file.text == "# Field notes"
        }));
    }
}

#[test]
fn codex_rollout_ignores_injected_context_tool_output_and_torn_records() {
    let patch = "*** Begin Patch\n*** Add File: rust-fixture.txt\n+hello\n*** Update File: rust-edit.txt\n@@\n-old\n+new\n*** End Patch";
    let tool = format!("text(await tools.apply_patch({}))", json!(patch));
    let records = [
        json!({"type":"session_meta","payload":{"timestamp":"2026-05-12T08:00:00Z","cli_version":"synthetic"}}),
        json!({"type":"turn_context","payload":{"model":"rust-model-one"}}),
        json!({"type":"response_item","payload":{"type":"message","role":"user","content":[
            {"type":"input_text","text":"<environment_context>synthetic ignored text</environment_context>"},
            {"type":"input_text","text":"rust-fixture instruction"},
        ]}}),
        json!({"type":"response_item","payload":{"type":"custom_tool_call","input":tool}}),
        json!({"type":"response_item","payload":{"type":"custom_tool_call_output","output":"synthetic tool output"}}),
        json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[
            {"type":"output_text","text":"first"},
            {"type":"output_text","text":"second"},
        ]}}),
        json!({"type":"turn_context","payload":{"model":"rust-model-two"}}),
        json!({"type":"response_item","payload":{"type":"message","role":"user","content":[
            {"type":"input_text","text":"rust-next-turn"},
        ]}}),
        json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"third"}]}}),
    ];
    let mut input_text = records
        .iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>()
        .join("\n");
    input_text.push_str("\n{\"type\":");
    let session = CodexReader.read(input(&input_text)).unwrap();
    assert_eq!(session.model, None);
    assert_eq!(session.turns.len(), 4);
    assert_eq!(session.turns[0].text, "rust-fixture instruction");
    assert_eq!(session.turns[1].text, "first\n\nsecond");
    assert_eq!(session.turns[1].model.as_deref(), Some("rust-model-one"));
    assert_eq!(session.turns[1].files.len(), 2);
    assert_eq!(session.turns[1].files[0].path, "rust-fixture.txt");
    assert_eq!(session.turns[1].files[0].text, "hello");
    assert_eq!(session.turns[1].files[1].text, "new");
    assert_eq!(session.turns[3].model.as_deref(), Some("rust-model-two"));
    assert!(!format!("{session:?}").contains("rust-fixture instruction"));
}

#[test]
fn codex_refuses_unrecognized_content_without_exposing_file_names() {
    let unrecognized = Input {
        text: "# Rust notes\n## User\nnot an exported conversation",
        file_name: Some("/rust-private-path/notes.md"),
    };
    assert!(!CodexReader.detect(unrecognized));
    let error = CodexReader.read(unrecognized).unwrap_err();
    assert_eq!(error, TranscriptError::UnsupportedFormat);
    assert!(!error.to_string().contains("rust-private"));
}
