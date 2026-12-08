use std::convert::Infallible;
use std::sync::Arc;

use chrono::{DateTime, Utc};
use molecule_api::data_store::{DataStore, Identifier};
use molecule_api::database::Parameter;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use molecule_api_utilities::{
    animation, breach_check, quiz, rank, recurrence, slug, spaced_repetition, stack, validation,
};
use serde::Deserialize;
use serde_json::{Value, json};
use url::Url;
use uuid::Uuid;

#[derive(Deserialize)]
struct Fixtures {
    slug: Vec<Slug>,
    rank: Vec<Rank>,
    review: Vec<Review>,
    quiz: Vec<Quiz>,
    animation: Vec<Animation>,
    recurrence: Vec<Recurrence>,
    stack: Vec<Stack>,
    groups: Value,
    validation: Validation,
    breach: Vec<Breach>,
}

#[derive(Deserialize)]
struct Validation {
    uuid: Vec<ValidationCase>,
    email: Vec<ValidationCase>,
}

#[derive(Deserialize)]
struct ValidationCase {
    input: String,
    #[serde(default)]
    strict: bool,
    expected: bool,
}

#[derive(Deserialize)]
struct Breach {
    input: String,
    prefix: String,
    suffix: String,
    cases: Vec<RangeResponse>,
}

#[derive(Deserialize)]
struct RangeResponse {
    body: String,
    expected: u64,
}

#[derive(Deserialize)]
struct Slug {
    text: String,
    options: SlugOptions,
    expected: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SlugOptions {
    separator: Option<String>,
    max_length: Option<usize>,
}

#[derive(Deserialize)]
struct Rank {
    algorithm: rank::Algorithm,
    item: rank::Item,
    context: rank::Context,
    expected: f64,
}

#[derive(Deserialize)]
struct Review {
    state: spaced_repetition::State,
    grade: spaced_repetition::Grade,
    now: DateTime<Utc>,
    expected: spaced_repetition::State,
}

#[derive(Deserialize)]
struct Quiz {
    question: quiz::QuestionSpec,
    answer: Value,
    options: quiz::Options,
    expected: quiz::Grade,
}

#[derive(Deserialize)]
struct Animation {
    track: Vec<animation::Keyframe>,
    samples: Vec<(f64, Option<animation::TrackValue>)>,
}

#[derive(Deserialize)]
struct Recurrence {
    rule: recurrence::Rule,
    window: recurrence::Window,
    options: recurrence::OccurrenceOptions,
    expanded: Vec<DateTime<Utc>>,
    next: Option<DateTime<Utc>>,
}

#[derive(Deserialize)]
struct Stack {
    input: stack::Input,
    options: StackOptions,
    frames: Vec<stack::Frame>,
    expected: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StackOptions {
    top_frames: Option<usize>,
    include_type: Option<bool>,
    include_message: Option<bool>,
}

fn fixtures() -> Fixtures {
    serde_json::from_str(include_str!("../data/contract.json"))
        .expect("valid synced TypeScript cases")
}

#[test]
fn validation_predicates_match_typescript() {
    let validation = fixtures().validation;
    for case in validation.uuid {
        assert_eq!(
            validation::is_uuid(&case.input),
            case.expected,
            "{:?}",
            case.input
        );
    }
    for case in validation.email {
        assert_eq!(
            validation::is_email(&case.input, case.strict),
            case.expected,
            "{:?} strict={}",
            case.input,
            case.strict
        );
    }
    #[derive(Debug, Deserialize)]
    struct Props {
        name: String,
        tags: Vec<String>,
    }
    let props: Props = validation::get_valid_props(
        "Article",
        serde_json::json!({"name":"rust-example","tags":["rust-new"]}),
    )
    .unwrap();
    assert_eq!(props.name, "rust-example");
    assert_eq!(props.tags, ["rust-new"]);
    let rejected = validation::get_valid_props::<Props>(
        "Article",
        serde_json::json!({"name":"rust-example","tags":[false]}),
    )
    .unwrap_err();
    assert_eq!(rejected.resource, "Article");
    assert_eq!(rejected.field, "tags.0");

    type Grid = std::collections::BTreeMap<String, Vec<Vec<u8>>>;
    let grid = serde_json::json!({"[2]": [[1], [2, false]]});
    let nested = validation::get_valid_props::<Grid>("Grid", grid).unwrap_err();
    assert_eq!(nested.field, "[2].1.1");

    let flags = serde_json::json!([true, 0]);
    let at_root = validation::get_valid_props::<Vec<bool>>("Flags", flags).unwrap_err();
    assert_eq!(at_root.field, "1");
}

#[test]
fn programmatic_schema_validation_retains_all_issues_with_typescript_resource_prefixes() {
    use molecule_api::middleware::validation::{PaginationQuery, PaginationSchema};

    let raw = serde_json::json!({"page":"2","perPage":"3","ignored":"rust-unknown"});
    let parsed: PaginationQuery = validation::validate::<PaginationSchema>(raw.clone()).unwrap();
    assert_eq!(parsed.page, 2);
    assert_eq!(parsed.per_page, 3);
    assert_eq!(
        validation::safe_parse::<PaginationSchema>(raw.clone()).unwrap(),
        parsed
    );
    assert_eq!(
        validation::get_valid_props_with_schema::<PaginationSchema>("List", raw).unwrap(),
        parsed
    );

    let invalid = serde_json::json!({"page":"0","perPage":"101"});
    let issues = validation::safe_parse::<PaginationSchema>(invalid.clone()).unwrap_err();
    assert_eq!(issues.len(), 2);
    assert_eq!(issues[0].field, "page");
    assert_eq!(issues[0].code, "too_small");
    assert_eq!(issues[1].field, "perPage");
    assert_eq!(issues[1].code, "too_big");
    assert_eq!(
        validation::validate::<PaginationSchema>(invalid.clone()).unwrap_err(),
        issues
    );
    let rejected =
        validation::get_valid_props_with_schema::<PaginationSchema>("List", invalid).unwrap_err();
    assert_eq!(rejected.issues, issues);
    assert_eq!(
        rejected.to_string(),
        "List.page: Too small: expected number to be >0, List.perPage: Too big: expected number to be <=100"
    );
}

#[test]
fn range_hash_and_count_match_typescript() {
    for case in fixtures().breach {
        let hash = breach_check::sha1_split(&case.input);
        assert_eq!(hash.prefix, case.prefix);
        assert_eq!(hash.suffix, case.suffix);
        for reply in case.cases {
            assert_eq!(
                breach_check::find_count(&reply.body, &hash.suffix),
                reply.expected
            );
        }
    }
}

#[test]
fn recurrence_matches_typescript_in_utc_and_rejects_duplicate_selectors() {
    for case in fixtures().recurrence {
        let dates =
            recurrence::expand_occurrences(&case.rule, &case.window, &case.options).unwrap();
        assert_eq!(dates, case.expanded, "{:?}", case.rule);
        let next = recurrence::next_occurrence(&case.rule, Some(case.window.start), &case.options)
            .unwrap();
        assert_eq!(next, case.next, "{:?}", case.rule);
    }
    let rule: recurrence::Rule = serde_json::from_value(serde_json::json!({
        "frequency": "WEEKLY", "startDate": "2026-01-05T12:00:00Z", "byDay": ["MO", "MO"],
    }))
    .unwrap();
    assert_eq!(
        recurrence::validate(&rule),
        Err(recurrence::RuleError::InvalidWeekdays)
    );
}

#[test]
fn stack_parser_fingerprints_and_groups_match_typescript() {
    let fixture = fixtures();
    let defaults = stack::Options::default();
    let mut inputs = Vec::new();
    for (index, case) in fixture.stack.into_iter().enumerate() {
        let options = stack::Options {
            top_frames: case.options.top_frames.unwrap_or(defaults.top_frames),
            include_type: case.options.include_type.unwrap_or(defaults.include_type),
            include_message: case
                .options
                .include_message
                .unwrap_or(defaults.include_message),
            ..defaults
        };
        assert_eq!(
            stack::parse_frames(case.input.stack.as_deref()),
            case.frames
        );
        assert_eq!(
            stack::fingerprint_error(&case.input, &options),
            case.expected
        );
        if index % 3 == 0 {
            inputs.push(case.input);
        }
    }
    let groups = stack::group_errors(&inputs, &defaults);
    assert_eq!(serde_json::to_value(groups).unwrap(), fixture.groups);
}

#[test]
fn slug_matches_typescript_normalization_and_boundaries() {
    let defaults = slug::Options::default();
    for case in fixtures().slug {
        let options = slug::Options {
            separator: case
                .options
                .separator
                .as_deref()
                .unwrap_or(defaults.separator),
            max_length: case.options.max_length.unwrap_or(defaults.max_length),
        };
        assert_eq!(slug::slugify(&case.text, &options), case.expected);
    }
}

#[test]
fn rank_matches_every_typescript_algorithm() {
    for case in fixtures().rank {
        let observed = rank::score(case.algorithm, &case.item, &case.context).unwrap();
        assert!(
            (observed - case.expected).abs() <= 1e-12,
            "{:?}",
            case.algorithm
        );
    }
    assert_eq!(rank::sign(-0.0), 0);
    assert_eq!(rank::hours_between(3_600_000.0, 0.0), -1.0);
    assert_eq!(
        rank::to_epoch_ms(&rank::Timestamp::Text("invalid".to_owned())),
        Err(rank::RankError::InvalidTimestamp)
    );
}

#[test]
fn sm2_matches_typescript_at_each_recall_grade() {
    for case in fixtures().review {
        let result = spaced_repetition::review(&case.state, case.grade, Some(case.now)).unwrap();
        assert_eq!(result.interval_days, case.expected.interval_days);
        assert_eq!(result.repetitions, case.expected.repetitions);
        assert_eq!(result.lapses, case.expected.lapses);
        assert_eq!(result.next_review, case.expected.next_review);
        assert!((result.ease_factor - case.expected.ease_factor).abs() < 1e-12);
        let json = serde_json::to_value(&result).unwrap();
        assert_eq!(
            json["next_review"],
            serde_json::to_value(case.expected).unwrap()["next_review"]
        );
    }
    assert!(spaced_repetition::Grade::try_from(6).is_err());
}

#[test]
fn animation_tracks_match_typescript_at_boundaries_and_between_keyframes() {
    for case in fixtures().animation {
        for (time, expected) in case.samples {
            assert_eq!(animation::value_at_time(&case.track, time), expected);
        }
    }
}

#[test]
fn animation_snapshot_applies_ordered_tracks_transforms_and_nested_groups() {
    let source = r##"{
        "width": 400, "height": 300, "duration": 1, "background": "#111",
        "layers": [{
            "id": "rust-group", "kind": "group", "shape": {},
            "transform": {"opacity": 0.75},
            "children": [{
                "id": "rust-child", "kind": "rect",
                "shape": {"width": 80, "x": 1, "fill": "#f00"},
                "transform": {"x": 2, "scaleX": 1.5},
                "tracks": {
                    "x": [{"time": 0, "value": 7}],
                    "transform.x": [{"time": 0, "value": 0}, {"time": 1, "value": 100}],
                    "fill": [{"time": 0, "value": "#f00"}, {"time": 1, "value": "#00f"}],
                    "width": []
                }
            }]
        }]
    }"##;
    let doc: animation::AnimationDocument = serde_json::from_str(source).unwrap();
    let frame = animation::snapshot_at_time(&doc, 0.5);
    assert_eq!((frame.width, frame.height), (400.0, 300.0));
    assert_eq!(frame.background.as_deref(), Some("#111"));
    let group = &frame.layers[0];
    assert_eq!(group["kind"], "group");
    assert_eq!(group["opacity"].as_f64(), Some(0.75));
    let child = &group["children"][0];
    assert_eq!(child["kind"], "rect");
    assert_eq!(child["width"], 80);
    assert_eq!(child["x"].as_f64(), Some(50.0));
    assert_eq!(child["scaleX"].as_f64(), Some(1.5));
    assert_eq!(child["fill"], "#800080");
    assert!(child.get("id").is_none());
    assert_eq!(doc.layers[0].children.as_ref().unwrap()[0].shape["x"], 1);
}

#[test]
fn quiz_matches_typescript_normalization_partial_credit_and_speed() {
    for case in fixtures().quiz {
        let grade = case
            .question
            .grade_json(case.answer, &case.options)
            .unwrap();
        assert_eq!(grade.is_correct, case.expected.is_correct);
        assert_eq!(grade.explanation, case.expected.explanation);
        assert!((grade.points_earned - case.expected.points_earned).abs() <= 1e-12);
    }
    assert_eq!(quiz::edit_distance("a", "🙃"), 2);
}

#[test]
fn quiz_wire_validation_matches_typescript_schemas() {
    let valid = json!({
        "kind": "type-answer",
        "payload": {"acceptedAnswers": ["café"], "match": {"maxEditDistance": 1, "trim": true}},
        "points": 2,
        "timeLimitMs": 0,
    });
    let parsed = serde_json::from_value::<quiz::QuestionSpec>(valid.clone()).unwrap();
    assert_eq!(
        parsed
            .grade_json(json!("cafe"), &quiz::Options::default())
            .unwrap()
            .points_earned,
        2.0
    );
    let roundtrip = serde_json::to_value(parsed).unwrap();
    assert!(roundtrip.get("id").is_none());
    assert!(serde_json::from_value::<quiz::QuestionSpec>(roundtrip).is_ok());

    for (field, value) in [
        ("points", json!(-1)),
        ("timeLimitMs", json!(null)),
        ("id", json!(null)),
        ("extra", json!(true)),
    ] {
        let mut invalid = valid.clone();
        invalid[field] = value;
        assert!(
            serde_json::from_value::<quiz::QuestionSpec>(invalid).is_err(),
            "{field}"
        );
    }
    for payload in [
        json!({"acceptedAnswers":[]}),
        json!({"acceptedAnswers":["ok"],"match":{"maxEditDistance":-1}}),
        json!({"acceptedAnswers":["ok"],"match":{"trim":null}}),
        json!({"acceptedAnswers":["ok"],"match":{"unknown":true}}),
    ] {
        let mut invalid = valid.clone();
        invalid["payload"] = payload;
        assert!(serde_json::from_value::<quiz::QuestionSpec>(invalid).is_err());
    }
    for value in [
        json!({"kind":"fill-blank","payload":{"blanks":[]}}),
        json!({"kind":"fill-blank","payload":{"blanks":[{"acceptedAnswers":[]}]}}),
        json!({"kind":"fill-blank","payload":{"blanks":[{"acceptedAnswers":[""]}],"match":{"unknown":true}}}),
        json!({"kind":"numeric","payload":{"correct":-5,"tolerance":-0.5}}),
        json!({"kind":"multi-choice","payload":{"correctIndices":[0],"optionCount":0}}),
        json!({"kind":"matching","payload":{"pairs":{},"allowPartial":null}}),
    ] {
        assert!(serde_json::from_value::<quiz::QuestionSpec>(value).is_err());
    }
    for options in [json!({"elapsedMs":-1}), json!({"speedBonusMaxFactor":null})] {
        assert!(serde_json::from_value::<quiz::Options>(options).is_err());
    }
    for value in [
        json!({"is_correct":true,"points_earned":1.0}),
        json!({"is_correct":false,"points_earned":0.5,"explanation":"rust-custom"}),
    ] {
        let parsed = serde_json::from_value::<quiz::GradeResult>(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), value);
    }
    for value in [
        json!({"is_correct":false,"points_earned":-1}),
        json!({"is_correct":false,"points_earned":0,"explanation":null}),
    ] {
        assert!(serde_json::from_value::<quiz::GradeResult>(value).is_err());
    }
}

#[tokio::test]
async fn unique_slug_numbers_collisions_and_limits_random_retries() {
    let options = slug::UniqueOptions::default();
    let selected = slug::unique_slug("Hello World", &options, |slug| async move {
        Ok::<_, Infallible>(matches!(slug.as_str(), "hello-world" | "hello-world-2"))
    })
    .await
    .unwrap();
    assert_eq!(selected, "hello-world-3");
    let always = slug::UniqueOptions {
        always_suffix: true,
        ..options
    };
    let selected = slug::unique_slug("Hello", &always, |_| async { Ok::<_, Infallible>(false) })
        .await
        .unwrap();
    assert_eq!(selected.strip_prefix("hello-").unwrap().len(), 6);
    let exhausted =
        slug::unique_slug("Hello", &always, |_| async { Ok::<_, Infallible>(true) }).await;
    assert!(matches!(exhausted, Err(slug::UniqueError::Exhausted)));
}

async fn slug_store(database: Arc<dyn molecule_api::database::Database>) {
    let table = Identifier::new(format!("rust-{}", Uuid::new_v4())).unwrap();
    database
        .query(
            &format!("CREATE TABLE {table} (id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL)"),
            &[],
        )
        .await
        .unwrap();
    database
        .query(
            &format!("INSERT INTO {table} (id, slug) VALUES ($1, $2)"),
            &[Parameter::Text("rust-a1"), Parameter::Text("hello")],
        )
        .await
        .unwrap();
    let store = DataStore::new(database.clone());
    let column = Identifier::new("slug").unwrap();
    let options = slug::UniqueOptions::default();
    let new = slug::unique_slug_in_table(&store, &table, &column, "Hello", &options, None)
        .await
        .unwrap();
    assert_eq!(new, "hello-2");
    let keep = slug::unique_slug_in_table(
        &store,
        &table,
        &column,
        "Hello",
        &options,
        Some(Parameter::Text("rust-a1")),
    )
    .await
    .unwrap();
    assert_eq!(keep, "hello");
    database
        .query(&format!("DROP TABLE {table}"), &[])
        .await
        .unwrap();
    database.close().await;
}

#[tokio::test]
async fn sqlite_slug_store_checks_the_correct_column_and_exclusion() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    slug_store(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_slug_store_checks_the_correct_column_and_exclusion() {
    let url =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("set the disposable PostgreSQL URL");
    let parsed = Url::parse(&url).unwrap_or_else(|_| panic!("the PostgreSQL test URL is invalid"));
    assert!(
        parsed.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    slug_store(Arc::new(database)).await;
}
