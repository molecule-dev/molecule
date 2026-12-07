use std::collections::BTreeMap;
use std::sync::Arc;

use molecule_api::bond::Registry;
use molecule_api::data_store::Identifier;
use molecule_api::database::Database;
use molecule_api::feature_flags::{
    Context, Definition, FEATURE_FLAGS, FeatureFlagError, FeatureFlagProvider, Percentage,
    evaluate, rollout_bucket,
};
use molecule_api_feature_flags_database::DatabaseFeatureFlags;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::json;
use url::Url;
use uuid::Uuid;

#[test]
fn targeting_matches_typescript_rules_and_utf16_rollout() {
    let mut definition: Definition = serde_json::from_value(json!({
        "name": "rust-beta", "enabled": true, "percentage": 50,
        "rules": [
            { "attribute": "plan", "operator": "eq", "value": "pro" },
            { "attribute": "blocked", "operator": "neq", "value": true },
            { "attribute": "region", "operator": "in", "value": ["EU", "AU"] },
            { "attribute": "status", "operator": "notIn", "value": ["inactive", null] },
            { "attribute": "age", "operator": "gt", "value": 17 },
            { "attribute": "age", "operator": "lt", "value": 100 }
        ]
    }))
    .unwrap();
    let mut context: Context = serde_json::from_value(json!({
        "userId": "Zoë🧪", "attributes": { "plan": "pro", "region": "EU", "age": 18 }
    }))
    .unwrap();
    // Recorded from the provider's TypeScript hash using UTF-16 code units.
    assert_eq!(rollout_bucket("Zoë🧪", "rust-beta"), 49);
    assert_eq!(rollout_bucket("李", "éclair"), 36);
    assert_eq!(rollout_bucket("a", "beta"), 59);
    assert!(evaluate(&definition, Some(&context)));
    definition.percentage = Some(Percentage::try_from(49.0).unwrap());
    assert!(!evaluate(&definition, Some(&context)));
    context.user_id = None;
    assert!(evaluate(&definition, Some(&context)));
    let original = context.attributes.clone();
    for (attribute, wrong) in [
        ("plan", json!("free")),
        ("blocked", json!(true)),
        ("region", json!("US")),
        ("status", json!(null)),
        ("age", json!(17)),
        ("age", json!(100)),
        ("age", json!("18")),
    ] {
        context.attributes = original.clone();
        context.attributes.insert(attribute.to_owned(), wrong);
        assert!(!evaluate(&definition, Some(&context)), "{attribute}");
    }
    assert!(!evaluate(&definition, Some(&Context::default())));
    assert!(evaluate(&definition, None));
    definition.enabled = false;
    assert!(!evaluate(&definition, None));
    assert!(Percentage::try_from(-0.1).is_err());
    assert!(Percentage::try_from(100.1).is_err());
    assert!(Percentage::try_from(f64::NAN).is_err());
}

fn definition(name: &str, enabled: bool) -> Definition {
    Definition {
        name: name.to_owned(),
        enabled,
        description: None,
        rules: None,
        percentage: None,
    }
}

async fn database_contract(database: Arc<dyn Database>) {
    let table = Identifier::new(format!("rust-{}", Uuid::new_v4())).unwrap();
    database.query(&format!(
        "CREATE TABLE {table} (id UUID PRIMARY KEY, name TEXT UNIQUE NOT NULL, enabled BOOLEAN NOT NULL,
        description TEXT, rules TEXT, percentage INTEGER, created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL)"
    ), &[]).await.unwrap();

    let registry = Registry::default();
    let adapter = Arc::new(DatabaseFeatureFlags::new(database.clone(), table.clone()));
    registry.bond(FEATURE_FLAGS, adapter as Arc<dyn FeatureFlagProvider>);
    let provider = registry.require(FEATURE_FLAGS).unwrap();
    assert!(provider.get_flag("rust-missing").await.unwrap().is_none());
    assert!(!provider.is_enabled("rust-missing", None).await.unwrap());

    let original: Definition = serde_json::from_value(json!({
        "name": "rust-z", "enabled": true, "description": "fixture", "percentage": 100,
        "rules": [{ "attribute": "region", "operator": "in", "value": ["EU"] }]
    }))
    .unwrap();
    let created = provider.set_flag(original).await.unwrap();
    assert_eq!(provider.get_flag("rust-z").await.unwrap().unwrap(), created);
    assert!(provider.is_enabled("rust-z", None).await.unwrap());
    assert!(
        !provider
            .is_enabled("rust-z", Some(&Context::default()))
            .await
            .unwrap()
    );
    let (a, b) = tokio::join!(
        provider.set_flag(definition("rust-a", true)),
        provider.set_flag(definition("rust-a", false)),
    );
    assert_eq!(a.unwrap().created_at, b.unwrap().created_at);
    provider
        .set_flag(definition("rust-a", false))
        .await
        .unwrap();
    let names = provider
        .get_all_flags()
        .await
        .unwrap()
        .into_iter()
        .map(|flag| flag.definition.name)
        .collect::<Vec<_>>();
    assert_eq!(names, ["rust-a", "rust-z"]);
    let selected = vec![
        "rust-a".to_owned(),
        "rust-'quoted'".to_owned(),
        "rust-a".to_owned(),
    ];
    assert_eq!(
        provider
            .evaluate_for_user("rust-user", &selected)
            .await
            .unwrap(),
        BTreeMap::from([("rust-a".to_owned(), false),])
    );
    assert_eq!(
        provider.evaluate_for_user("rust-user", &[]).await.unwrap(),
        BTreeMap::from([("rust-a".to_owned(), false), ("rust-z".to_owned(), false),])
    );

    let updated = provider.set_flag(definition("rust-z", true)).await.unwrap();
    assert_eq!(updated.created_at, created.created_at);
    assert_eq!(updated.definition, definition("rust-z", true));
    assert!(
        provider
            .is_enabled("rust-z", Some(&Context::default()))
            .await
            .unwrap()
    );
    provider.delete_flag("rust-z").await.unwrap();
    assert!(matches!(
        provider.delete_flag("rust-z").await,
        Err(FeatureFlagError::Missing)
    ));

    database
        .query(&format!("DROP TABLE {table}"), &[])
        .await
        .unwrap();
    database.close().await;
}

#[tokio::test]
async fn sqlite_flag_provider_contract() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    database_contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_flag_provider_contract() {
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
    database_contract(Arc::new(database)).await;
}
