use std::convert::Infallible;
use std::sync::Arc;

use chrono::{DateTime, Utc};
use molecule_api::data_store::{DataStore, Identifier};
use molecule_api::database::Parameter;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use molecule_api_utilities::{quiz, rank, slug, spaced_repetition};
use serde::Deserialize;
use serde_json::Value;
use url::Url;
use uuid::Uuid;

#[derive(Deserialize)]
struct Fixtures {
    slug: Vec<Slug>,
    rank: Vec<Rank>,
    review: Vec<Review>,
    quiz: Vec<Quiz>,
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

fn fixtures() -> Fixtures {
    serde_json::from_str(include_str!("../data/contract.json"))
        .expect("valid synced TypeScript cases")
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
