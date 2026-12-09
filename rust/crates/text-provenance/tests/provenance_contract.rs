use std::sync::Arc;

use molecule_api::{
    agent_transcript::{FileWrite, Role, Session, Turn, WriteKind},
    bond::Registry,
    text_provenance::{
        AttributionError, Input, Options, Origin, Source, TEXT_PROVENANCE, TextProvenance, provider,
    },
};
use molecule_api_text_provenance_overlap::{Overlap, SHINGLE, shingles, words};
use serde_json::json;

fn turn(role: Role, text: &str) -> Turn {
    let mut turn = Turn::new(role, None);
    turn.text = text.to_owned();
    turn
}

fn session(turns: Vec<Turn>) -> Session {
    Session {
        format: "rust-synthetic".to_owned(),
        harness: "Rust fixtures".to_owned(),
        harness_version: None,
        model: Some("rust-default-model".to_owned()),
        started_at: None,
        turns,
    }
}

#[test]
fn provenance_uses_transcript_turns_files_and_the_latest_tie() {
    let mut first = turn(
        Role::Assistant,
        "The **resilient river** bends through limestone.",
    );
    first.model = Some("rust-first-model".to_owned());
    let mut last = turn(Role::Assistant, "Finished.");
    last.files = vec![FileWrite {
        path: "rust-fixture.md".to_owned(),
        kind: WriteKind::Create,
        text: "My own written greeting came directly from me. The resilient river bends through limestone.".to_owned(),
        complete: true,
    }];
    let sessions = vec![session(vec![
        turn(Role::User, "A report on the river, please."),
        first,
        turn(Role::User, "My own written greeting came directly from me."),
        last,
    ])];
    let paragraphs = [
        "The resilient river bends through limestone.",
        "My own written greeting came directly from me.",
        "limestone",
        "Only my unrelated words now.",
        "",
    ]
    .map(str::to_owned);
    let registry = Registry::default();
    assert!(provider(&registry).is_err());
    registry.bond(TEXT_PROVENANCE, Arc::new(Overlap));
    let result = provider(&registry)
        .unwrap()
        .attribute(Input {
            paragraphs: &paragraphs,
            sessions: &sessions,
            options: Options::default(),
        })
        .unwrap();
    assert_eq!(result.paragraphs[0].origin, Origin::Ai);
    assert_eq!(
        result.paragraphs[0].source,
        Some(Source {
            session: 0,
            turn: 3
        })
    );
    assert_eq!(
        result.paragraphs[0].model.as_deref(),
        Some("rust-default-model")
    );
    assert_eq!(result.paragraphs[1].origin, Origin::Human);
    assert_eq!(result.paragraphs[1].ai_words, 0);
    assert_eq!(result.paragraphs[2].origin, Origin::Ai);
    assert_eq!(result.paragraphs[3].origin, Origin::Human);
    assert_eq!(result.paragraphs[4].words, 0);
    assert_eq!(
        result.prompts,
        ["My own written greeting came directly from me."]
    );
    assert_eq!(result.ai_words, 7);
    let wire = serde_json::to_value(&result).unwrap();
    assert!(wire["paragraphs"][1].get("source").is_none());
    assert_eq!(
        wire["paragraphs"][4],
        json!({ "index": 4, "origin": "human", "words": 0, "aiWords": 0 })
    );
    assert!(!format!("{result:?}").contains("My own written greeting"));
}

#[test]
fn unicode_words_and_configured_threshold_match_the_overlap_model() {
    let tokens = words(
        "ＴＥＡ [Café](https://example.invalid/skip) ![½](image) https://example.invalid/Foo ４",
    );
    assert_eq!(tokens, ["tea", "café", "1", "2", "4"]);
    assert_eq!(
        shingles(&tokens, SHINGLE).collect::<Vec<_>>(),
        ["tea café 1", "café 1 2", "1 2 4"]
    );
    let sessions = [session(vec![
        turn(Role::User, "rust synthetic prompt"),
        turn(Role::Assistant, "orange blossom honey"),
    ])];
    let paragraphs = ["orange blossom honey two extra terms here".to_owned()];
    let input = |threshold| Input {
        paragraphs: &paragraphs,
        sessions: &sessions,
        options: Options {
            min_ai_share: threshold,
        },
    };
    let default = Overlap.attribute(input(None)).unwrap();
    assert_eq!(default.paragraphs[0].origin, Origin::Human);
    assert_eq!(default.paragraphs[0].ai_words, 3);
    assert_eq!(default.ai_words, 0);
    let lower_threshold = Overlap.attribute(input(Some(0.4))).unwrap();
    assert_eq!(lower_threshold.paragraphs[0].origin, Origin::Ai);
    assert_eq!(
        lower_threshold.paragraphs[0].prompt.as_deref(),
        Some("rust synthetic prompt")
    );
    assert!(matches!(
        Overlap.attribute(input(Some(f64::NAN))),
        Err(AttributionError::InvalidMinimumShare)
    ));
    let empty = Overlap
        .attribute(Input {
            paragraphs: &[],
            sessions: &[],
            options: Options::default(),
        })
        .unwrap();
    assert_eq!(empty.ai_share, 0.0);
}

#[test]
fn provenance_matches_source_voting_and_url_word_boundaries() {
    assert_eq!(
        words(
            "before https://example.invalid/rust\u{FEFF}kept https://example.invalid/rust\u{0085}discarded after"
        ),
        ["before", "kept", "after"]
    );
    let mut first = turn(Role::Assistant, "Rust lotus bridge. Rust lotus.");
    first.files = vec![FileWrite {
        path: "rust-draft.md".into(),
        kind: WriteKind::Create,
        text: "Rust lotus.".into(),
        complete: true,
    }];
    let mut second = turn(Role::Assistant, "Rust lotus bridge and rust pine crown.");
    second.model = Some("rust-revision-model".into());
    let sessions = [
        session(vec![turn(Role::User, "first rust request"), first]),
        session(vec![turn(Role::User, "final rust request"), second]),
    ];
    let paragraphs = [
        "rust lotus",
        "rust lotus bridge",
        "rust pine",
        "rust request",
        "different words",
    ]
    .map(str::to_owned);
    let result = Overlap
        .attribute(Input {
            paragraphs: &paragraphs,
            sessions: &sessions,
            options: Options::default(),
        })
        .unwrap();
    assert_eq!(
        serde_json::to_value(result).unwrap(),
        json!({
            "paragraphs":[
                {"index":0,"origin":"ai","words":2,"aiWords":2,"prompt":"first rust request","model":"rust-default-model","source":{"session":0,"turn":1}},
                {"index":1,"origin":"ai","words":3,"aiWords":3,"prompt":"final rust request","model":"rust-revision-model","source":{"session":1,"turn":1}},
                {"index":2,"origin":"ai","words":2,"aiWords":2,"prompt":"final rust request","model":"rust-revision-model","source":{"session":1,"turn":1}},
                {"index":3,"origin":"human","words":2,"aiWords":0},
                {"index":4,"origin":"human","words":2,"aiWords":0}
            ],
            "words":11,"aiWords":7,"aiShare":7.0/11.0,
            "prompts":["first rust request","final rust request"]
        })
    );
}
