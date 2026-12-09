use std::sync::Arc;

use molecule_api::agent_transcript::{Input, Role, TranscriptError, TranscriptReader};
use molecule_api_agent_transcripts::{
    AutoDetect, ChatStyle, CodexReader, MarkdownChat, chat_style,
};

const HEADING: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../packages/api/bonds/agent-transcript/markdown-chat/src/__tests__/fixtures/headings.md"
));
const BOLD: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../packages/api/bonds/agent-transcript/markdown-chat/src/__tests__/fixtures/bold.md"
));
const PLAIN: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../packages/api/bonds/agent-transcript/markdown-chat/src/__tests__/fixtures/plain.txt"
));

fn input(text: &str) -> Input<'_> {
    Input {
        text,
        file_name: None,
    }
}

#[test]
fn markdown_chat_recognizes_typescript_fixtures_and_ignores_fenced_markers() {
    for (fixture, style) in [
        (HEADING, ChatStyle::Heading),
        (BOLD, ChatStyle::Bold),
        (PLAIN, ChatStyle::Plain),
    ] {
        assert_eq!(chat_style(fixture), Some(style));
        let session = MarkdownChat.read(input(fixture)).unwrap();
        assert_eq!(session.format, "markdown-chat");
        assert_eq!(session.turns[0].role, Role::User);
        assert!(
            session
                .turns
                .iter()
                .any(|turn| turn.role == Role::Assistant)
        );
        assert!(session.turns.iter().all(|turn| turn.files.is_empty()));
    }

    let example = "User: first\r\nUser: second\r\n\r\n---\r\nAssistant: example\r\n~~~text\r\nUser: part of code\r\n~~~\r\nAssistant: continues";
    let example = MarkdownChat.read(input(example)).unwrap();
    assert_eq!(example.turns.len(), 2);
    assert_eq!(example.turns[0].text, "first\n\nsecond");
    assert!(example.turns[1].text.contains("User: part of code"));
    assert!(example.turns[1].text.ends_with("\n\ncontinues"));
    assert_eq!(chat_style("## User\nhello\nAssistant: mixed formats"), None);
    assert_eq!(chat_style("~~~\nUser: fake\nAssistant: fake\n~~~"), None);
}

#[test]
fn markdown_chat_matches_original_unicode_markers_and_normalized_turns() {
    let text = [
        "##\u{00A0}User:",
        "\u{FEFF}rust request\u{FEFF}",
        "\u{FEFF}~~~code",
        "## Assistant",
        "fenced speaker",
        "~~~",
        "##\u{2003}Assistant\u{FEFF}:",
        "\u{0085}kept\u{0085}",
        "---\u{FEFF}",
    ]
    .join("\r");
    assert_eq!(chat_style(&text), Some(ChatStyle::Heading));
    let parsed = MarkdownChat.read(input(&text)).unwrap();
    assert_eq!(
        serde_json::to_value(parsed).unwrap(),
        serde_json::json!({
            "format":"markdown-chat", "harness":"Markdown chat", "turns":[
                {"role":"user", "text":"rust request\u{FEFF}\n\u{FEFF}~~~code\n## Assistant\nfenced speaker\n~~~", "files":[]},
                {"role":"assistant", "text":"\u{0085}kept\u{0085}", "files":[]}
            ]
        })
    );
    assert_eq!(chat_style("User: rust\u{2028}\nAssistant: reply"), None);
    assert_eq!(
        chat_style("User:\u{2028}rust\nAssistant: reply"),
        Some(ChatStyle::Plain)
    );
}

#[test]
fn autodetect_dispatches_in_configured_order() {
    let both = "# Codex conversation\n\n## User\nRust example\n\n## Assistant\nThe same text also has generic markers.";
    let specialized = AutoDetect::new(vec![Arc::new(CodexReader), Arc::new(MarkdownChat)]);
    assert_eq!(specialized.label(), "Codex CLI, Markdown chat");
    assert!(specialized.detect(input(both)));
    assert_eq!(specialized.read(input(both)).unwrap().format, "codex");
    assert_eq!(
        specialized.read(input(PLAIN)).unwrap().format,
        "markdown-chat"
    );

    let unspecialized = AutoDetect::new(vec![Arc::new(MarkdownChat), Arc::new(CodexReader)]);
    assert_eq!(
        unspecialized.read(input(both)).unwrap().format,
        "markdown-chat"
    );
    assert_eq!(
        specialized.read(input("rust unmatched")).unwrap_err(),
        TranscriptError::UnsupportedFormat
    );
}
