use std::sync::Arc;

use molecule_api::{
    config::{ConfigProvider, Values},
    database::{Cell, Database},
    secrets::SecretValue,
};
use molecule_api_sqlx::{ConfiguredPostgresPool, FailureReporter};
use url::Url;

struct Config(Values);

impl ConfigProvider for Config {
    fn get(&self, key: &str) -> Option<SecretValue> {
        self.0.get(key).cloned()
    }

    fn get_all(&self) -> Values {
        self.0.clone()
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL TLS fixture"]
async fn configured_postgres_verifies_the_app_ca_and_respects_explicit_url_trust() {
    let raw_url = std::env::var("MOLECULE_TEST_POSTGRES_TLS_URL").unwrap();
    let url = Url::parse(&raw_url).unwrap();
    assert!(url.path().starts_with("/rust-"));
    let trusted = std::env::var("MOLECULE_TEST_POSTGRES_TLS_CA").unwrap();
    let unrelated = std::env::var("MOLECULE_TEST_POSTGRES_TLS_UNRELATED_CA").unwrap();
    let connect = |url: &Url, root: &str| {
        ConfiguredPostgresPool::new(
            Arc::new(Config(Values::from([
                ("DATABASE_URL".into(), SecretValue::new(url.as_str())),
                ("PGSSLROOTCERT".into(), SecretValue::new(root)),
            ]))),
            FailureReporter::default(),
        )
    };

    let rejected = connect(&url, &unrelated);
    assert!(rejected.pool().await.is_err());
    assert!(!rejected.is_open().await);

    let verified = connect(&url, &trusted);
    let reply = verified
        .pool()
        .await
        .unwrap()
        .query(
            "SELECT ssl AS encrypted FROM pg_stat_ssl WHERE pid = pg_backend_pid()",
            &[],
        )
        .await
        .unwrap();
    assert_eq!(reply.rows[0]["encrypted"], Cell::Boolean(true));
    verified.close().await;

    let mut explicit = url.clone();
    explicit
        .query_pairs_mut()
        .append_pair("sslrootcert", &unrelated);
    let overridden = connect(&explicit, &trusted);
    assert!(overridden.pool().await.is_err());
    assert!(!overridden.is_open().await);
}
