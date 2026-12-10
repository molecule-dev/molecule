use std::sync::Arc;

use molecule_api::database::{Cell, Database, Parameter};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_password_bcrypt::Bcrypt;
use molecule_api_sqlx::{FailureReporter, Postgres};
use url::Url;
use uuid::Uuid;

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-*"]
async fn simultaneous_auth_startups_share_one_postgres_schema() {
    let raw_url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").unwrap();
    let mut url = Url::parse(&raw_url).unwrap();
    assert!(url.path().starts_with("/rust-"));
    let admin = Postgres::open(url.as_str(), FailureReporter::default())
        .await
        .unwrap();
    let name = format!("rust-auth-schema-{}", Uuid::new_v4().simple());
    let schema = format!("\"{name}\"");
    admin
        .query(&format!("CREATE SCHEMA {schema}"), &[])
        .await
        .unwrap();
    url.query_pairs_mut()
        .append_pair("options[search_path]", &schema);
    let result =
        async {
            let pool = Arc::new(Postgres::open(url.as_str(), FailureReporter::default()).await?);
            let current = pool.query("SELECT current_schema() AS schema", &[]).await?;
            if current.rows[0]["schema"] != Cell::Text(name.clone()) {
                pool.close().await;
                return Ok::<_, molecule_api::database::DatabaseError>((false, 0usize, Cell::Null));
            }
            let signing_key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
            let fresh = || {
                Auth::with_password_provider(
                    pool.clone(),
                    &signing_key,
                    AuthConfig::default(),
                    Arc::new(Bcrypt::new(4).unwrap()),
                )
            };
            let (first, second, third, fourth) = tokio::join!(fresh(), fresh(), fresh(), fresh());
            let started = [first, second, third, fourth]
                .into_iter()
                .filter(Result::is_ok)
                .count();
            let tables = pool.query(
            "SELECT count(*) AS count FROM information_schema.tables WHERE table_schema = $1",
            &[Parameter::Text(&name)],
        ).await;
            pool.close().await;
            Ok((true, started, tables?.rows[0]["count"].clone()))
        }
        .await;
    admin
        .query(&format!("DROP SCHEMA {schema} CASCADE"), &[])
        .await
        .unwrap();
    admin.close().await;
    let (isolated, started, tables) = result.unwrap();
    assert!(isolated, "authentication fixture must use its own schema");
    assert_eq!(started, 4);
    assert_eq!(tables, Cell::Integer(5));
}
