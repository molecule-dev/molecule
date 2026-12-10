use std::process::Command;

use molecule_api::database::{Cell, Database};
use molecule_api_sqlx::{FailureReporter, Postgres};
use serde_json::{Map, Value, json};

const ARRAYS: &str = r#"
    SELECT ARRAY[TRUE, NULL, FALSE] AS flags,
           ARRAY[8, NULL, -3]::smallint[] AS small_values,
           ARRAY[1, NULL, -2147483648]::integer[] AS values,
           ARRAY[9223372036854775807, NULL, -9007199254740993]::bigint[] AS big_values,
           ARRAY[0.1, NULL, 1.25]::real[] AS real_values,
           ARRAY[2.5, NULL, -0.125]::double precision[] AS double_values,
           ARRAY['rust-a,b', NULL, 'NULL', 'rust"quote']::text[] AS strings,
           ARRAY['rust-varchar', NULL]::varchar[] AS text_values,
           ARRAY['rust-char', NULL]::char(10)[] AS char_values,
           ARRAY['rust-name', NULL, 'rust,display', 'rust"quoted', 'NULL', '']::name[] AS names,
           ARRAY['10000000-0000-0000-0000-000000000001', NULL]::uuid[] AS ids,
           ARRAY['2026-07-07', NULL, '2023-01-01']::date[] AS dates,
           ARRAY['2026-07-07 02:03:04.5678', NULL]::timestamp[] AS local_times,
           ARRAY['2026-07-07 02:03:04.5678+02', NULL]::timestamptz[] AS time_zones,
           ARRAY[789.1200, NULL, -0.125]::numeric[] AS decimals,
           ARRAY['{"rust":true}', NULL, '[1,2]']::json[] AS documents,
           ARRAY['{"rust":false}', NULL, '[3,4]']::jsonb[] AS binary_documents,
           ARRAY[]::text[] AS empty_values,
           NULL::text[] AS missing_values
"#;

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and the published database driver"]
async fn postgres_arrays_match_published_nullable_values_and_field_metadata() {
    let module = std::env::var_os("MOLECULE_TEST_POSTGRES_ARRAY_JS_MODULE").unwrap();
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").unwrap();
    assert!(
        url.rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-"))
    );
    let db = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    let native = db.query(ARRAYS, &[]).await;
    db.close().await;
    let native = native.unwrap();
    let mut rows = Vec::new();
    for row in native.rows {
        let row = row
            .into_iter()
            .map(|(key, value)| {
                let json = match value {
                    Cell::Json(array) => array,
                    Cell::Null => Value::Null,
                    Cell::Text(text) if key == "names" => Value::String(text),
                    _ => panic!("expected an array or a scalar NULL on {key}"),
                };
                (key, json)
            })
            .collect::<Map<_, _>>();
        rows.push(row);
    }
    let fields = native
        .fields
        .into_iter()
        .map(|field| json!({"name": field.name, "dataTypeID": field.data_type_id}))
        .collect::<Vec<_>>();
    let native = json!({"rows": rows, "rowCount": native.row_count, "fields": fields});
    let reference = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("DATABASE_URL", url)
            .env("TZ", "Etc/UTC")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/postgres-array-reference.mjs"
            ))
            .arg(module)
            .arg(ARRAYS)
            .output()
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        reference.status.success(),
        "published PostgreSQL reference failed"
    );
    let reference: Value = serde_json::from_slice(&reference.stdout).unwrap();
    assert_eq!(native, reference);
    assert_eq!(
        native["rows"][0]["big_values"],
        json!(["9223372036854775807", null, "-9007199254740993"])
    );
    assert_eq!(native["rows"][0]["empty_values"], json!([]));
    assert_eq!(native["rows"][0]["missing_values"], Value::Null);
}
