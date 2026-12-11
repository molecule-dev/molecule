use std::sync::Arc;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use molecule_api::{
    bond::Registry,
    database::{Cell, Database, Parameter},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_property::{Dialect, PropertyResource, PropertyStore};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_properties_scope_drafts_mutations_and_transactional_child_writes() {
    let db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    contract(
        Arc::new(db),
        Dialect::Sqlite,
        &format!("rust-property-{}", Uuid::new_v4().simple()),
    )
    .await;
}

#[tokio::test]
async fn sqlite_legacy_properties_remain_public_only_when_published_after_owner_upgrade() {
    let db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    let db: Arc<dyn Database> = Arc::new(db);
    let preownership = include_str!("../schema/sqlite.sql")
        .split(';')
        .next()
        .unwrap()
        .replace("  \"ownerId\" TEXT,\n", "");
    db.query(&preownership, &[]).await.unwrap();
    let published = Uuid::new_v4();
    let draft = Uuid::new_v4();
    for (id, slug, status) in [
        (published, "rust-legacy-public", "active"),
        (draft, "rust-legacy-draft", "draft"),
    ] {
        db.query(
            "INSERT INTO properties (id, name, slug, status, \"addressLine1\", city, \"countryCode\", \"createdAt\", \"updatedAt\") VALUES ($1,$2,$2,$3,'Rust Lane','Rust city','EE','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')",
            &[Parameter::Uuid(id), Parameter::Text(slug), Parameter::Text(status)],
        ).await.unwrap();
    }
    let store = PropertyStore::open(db.clone(), Dialect::Sqlite)
        .await
        .unwrap();
    let secret = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::new(db, &secret, AuthConfig::default()).await.unwrap();
    let app = auth
        .router()
        .merge(PropertyResource::new(store, auth, Arc::new(Registry::default())).router());
    let (_, reader_token) = signup(&app, "rust-legacy-reader").await;
    let published = format!("/properties/{published}");
    let draft = format!("/properties/{draft}");
    let (status, result) = call(&app, "GET", &published, None, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(result["ownerId"], Value::Null);
    assert_eq!(result["slug"], "rust-legacy-public");
    assert_error(
        call(&app, "GET", &draft, Some(&reader_token), Value::Null).await,
        StatusCode::NOT_FOUND,
        "property.error.notFound",
    );
    assert_error(
        call(
            &app,
            "PATCH",
            &published,
            Some(&reader_token),
            json!({"status":"draft"}),
        )
        .await,
        StatusCode::FORBIDDEN,
        "property.error.forbidden",
    );
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_properties_scope_drafts_mutations_and_transactional_child_writes() {
    let endpoint = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure isolated property test database");
    assert!(
        endpoint
            .rsplit_once('/')
            .is_some_and(|(_, db)| db.starts_with("rust-"))
    );
    let db = Postgres::open(&endpoint, FailureReporter::default())
        .await
        .expect("open property test database");
    let db: Arc<dyn Database> = Arc::new(db);
    let fixture = format!("rust-property-{}", Uuid::new_v4().simple());
    let checked = {
        let db = db.clone();
        let fixture = fixture.clone();
        tokio::spawn(async move { contract(db, Dialect::Postgres, &fixture).await }).await
    };
    let prefix = format!("{fixture}%");
    db.query(
        "DELETE FROM properties WHERE slug LIKE $1",
        &[Parameter::Text(&prefix)],
    )
    .await
    .unwrap();
    db.query(
        "DELETE FROM users WHERE username LIKE $1",
        &[Parameter::Text(&prefix)],
    )
    .await
    .unwrap();
    checked.unwrap();
}

async fn contract(db: Arc<dyn Database>, dialect: Dialect, fixture: &str) {
    let secret = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::new(Arc::clone(&db), &secret, AuthConfig::default())
        .await
        .unwrap();
    let store = PropertyStore::open(Arc::clone(&db), dialect).await.unwrap();
    let registry = Arc::new(Registry::default());
    let app = auth
        .router()
        .merge(PropertyResource::new(store, auth.clone(), registry).router());
    let (owner, owner_token) = signup(&app, &format!("{fixture}-owner")).await;
    let (other, other_token) = signup(&app, &format!("{fixture}-other")).await;
    let input = json!({"name":fixture,"addressLine1":" 42 Rust Lane ","city":fixture,"countryCode":" ee ","ownerId":other});
    assert_error(
        call(&app, "POST", "/properties", None, input.clone()).await,
        StatusCode::UNAUTHORIZED,
        "property.error.unauthorized",
    );
    assert_error(
        call(
            &app,
            "POST",
            "/properties",
            Some(&owner_token),
            json!({"name":"   "}),
        )
        .await,
        StatusCode::BAD_REQUEST,
        "property.error.nameRequired",
    );
    assert_error(
        call(
            &app,
            "POST",
            "/properties",
            Some(&owner_token),
            json!({"name":fixture}),
        )
        .await,
        StatusCode::BAD_REQUEST,
        "property.error.addressRequired",
    );
    let (status, first) = call(
        &app,
        "POST",
        "/properties",
        Some(&owner_token),
        input.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{first}");
    assert_eq!(first["ownerId"], owner.to_string());
    assert_eq!(first["slug"], fixture);
    assert_eq!(first["type"], "apartment");
    assert_eq!(first["status"], "draft");
    assert_eq!(first["unitCount"], 0);
    assert_eq!(first["addressLine1"], "42 Rust Lane");
    assert_eq!(first["countryCode"], "EE");
    assert!(first["deletedAt"].is_null());
    let (status, other_draft) = call(&app, "POST", "/properties", Some(&other_token), input).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(other_draft["slug"], format!("{fixture}-2"));
    let id: Uuid = first["id"].as_str().unwrap().parse().unwrap();
    let path = format!("/properties/{id}");
    let units = format!("{path}/units");
    let photos = format!("{path}/photos");
    let amenities = format!("{path}/amenities");
    for path in [&path, &units, &photos, &amenities] {
        assert_error(
            call(&app, "GET", path, None, Value::Null).await,
            StatusCode::NOT_FOUND,
            "property.error.notFound",
        );
        assert_error(
            call(&app, "GET", path, Some(&other_token), Value::Null).await,
            StatusCode::NOT_FOUND,
            "property.error.notFound",
        );
        assert_eq!(
            call(&app, "GET", path, Some(&owner_token), Value::Null)
                .await
                .0,
            StatusCode::OK
        );
    }
    let drafts = format!("/properties?status=draft&city={fixture}&page=1&perPage=100");
    assert_eq!(
        call(&app, "GET", &drafts, None, Value::Null).await.1["data"],
        json!([])
    );
    assert_eq!(
        call(&app, "GET", &drafts, Some(&owner_token), Value::Null)
            .await
            .1["data"],
        json!([first])
    );
    assert_eq!(
        call(&app, "GET", &drafts, Some(&other_token), Value::Null)
            .await
            .1["data"],
        json!([other_draft])
    );
    assert_error(
        call(
            &app,
            "PATCH",
            &path,
            Some(&other_token),
            json!({"status":"active"}),
        )
        .await,
        StatusCode::FORBIDDEN,
        "property.error.forbidden",
    );
    assert_error(
        call(&app, "DELETE", &path, Some(&other_token), Value::Null).await,
        StatusCode::FORBIDDEN,
        "property.error.forbidden",
    );
    for child in [&units, &photos, &amenities] {
        assert_error(
            call(&app, "POST", child, Some(&other_token), json!({})).await,
            StatusCode::FORBIDDEN,
            "property.error.forbidden",
        );
    }
    assert_error(
        call(&app, "POST", &units, Some(&owner_token), json!({})).await,
        StatusCode::BAD_REQUEST,
        "property.error.unitNameRequired",
    );
    assert_error(
        call(&app, "POST", &photos, Some(&owner_token), json!({})).await,
        StatusCode::BAD_REQUEST,
        "property.error.photoUrlRequired",
    );
    assert_error(
        call(&app, "POST", &amenities, Some(&owner_token), json!({})).await,
        StatusCode::BAD_REQUEST,
        "property.error.amenityFieldsRequired",
    );

    let unit_commands = [
        call(
            &app,
            "POST",
            &units,
            Some(&owner_token),
            json!({"name":" rust-unit-one ","bedrooms":1,"floor":-1}),
        ),
        call(
            &app,
            "POST",
            &units,
            Some(&owner_token),
            json!({"name":"rust-unit-two","areaSquareMetres":60.5,"isAvailable":false}),
        ),
    ];
    let [unit_one, unit_two] = unit_commands;
    let (unit_one, unit_two) = tokio::join!(unit_one, unit_two);
    assert_eq!(unit_one.0, StatusCode::CREATED);
    assert_eq!(unit_two.0, StatusCode::CREATED);
    assert_eq!(unit_one.1["name"], "rust-unit-one");
    assert_eq!(unit_one.1["isAvailable"], true);
    assert_eq!(unit_two.1["isAvailable"], false);
    assert_eq!(unit_two.1["areaSquareMetres"], 60.5);
    let durable = db
        .query(
            "SELECT \"unitCount\" FROM properties WHERE id = $1",
            &[Parameter::Uuid(id)],
        )
        .await
        .unwrap();
    assert_eq!(durable.rows[0]["unitCount"], Cell::Integer(2));
    let (first_amenity, duplicate) = tokio::join!(
        call(
            &app,
            "POST",
            &amenities,
            Some(&owner_token),
            json!({"code":" Rust-WiFi ","label":"Rust WiFi"})
        ),
        call(
            &app,
            "POST",
            &amenities,
            Some(&owner_token),
            json!({"code":"rust-wifi","label":"Rust wireless"})
        ),
    );
    let mut outcomes = [first_amenity, duplicate];
    outcomes.sort_by_key(|outcome| outcome.0);
    assert_eq!(outcomes[0].0, StatusCode::CREATED);
    assert_eq!(outcomes[0].1["code"], "rust-wifi");
    assert_eq!(outcomes[1].0, StatusCode::CONFLICT);
    assert_eq!(outcomes[1].1["errorKey"], "property.error.amenityExists");
    for (position, photo) in [(5, "rust-later"), (0, "rust-first")] {
        assert_eq!(call(&app, "POST", &photos, Some(&owner_token), json!({"url":format!("https://example.invalid/{photo}.jpg"),"position":position,"caption":photo})).await.0, StatusCode::CREATED);
    }
    let (status, published) = call(&app, "PATCH", &path, Some(&owner_token), json!({"status":"active","description":"rust-published","countryCode":"fr","type":"hotel","ownerId":other,"unitCount":99})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(published["countryCode"], "FR");
    assert_eq!(published["type"], "hotel");
    assert_eq!(published["ownerId"], owner.to_string());
    assert_eq!(published["unitCount"], 2);
    assert_eq!(published["slug"], fixture);
    assert_eq!(
        call(&app, "GET", &path, None, Value::Null).await.1,
        published
    );
    assert_eq!(
        call(&app, "GET", &units, None, Value::Null)
            .await
            .1
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        call(&app, "GET", &amenities, None, Value::Null).await.1[0]["code"],
        "rust-wifi"
    );
    let photos_result = call(&app, "GET", &photos, None, Value::Null).await.1;
    assert_eq!(photos_result[0]["caption"], "rust-first");
    assert_eq!(photos_result[1]["caption"], "rust-later");
    let (_, active) = call(
        &app,
        "GET",
        &format!("/properties?status=archived&type=hotel&city={fixture}&perPage=1"),
        None,
        Value::Null,
    )
    .await;
    assert_eq!(active, json!({"data":[published],"page":1,"perPage":1}));
    let (status, repeated) = call(
        &app,
        "GET",
        &format!("/properties?city={fixture}&page=1row&page=5&perPage=1row&perPage=100"),
        None,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(repeated, active);
    let (status, _) = call(&app, "DELETE", &path, Some(&owner_token), Value::Null).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for path in [&path, &units, &photos, &amenities] {
        assert_error(
            call(&app, "GET", path, Some(&owner_token), Value::Null).await,
            StatusCode::NOT_FOUND,
            "property.error.notFound",
        );
    }
    assert_error(
        call(
            &app,
            "POST",
            &units,
            Some(&owner_token),
            json!({"name":"rust-after-delete"}),
        )
        .await,
        StatusCode::NOT_FOUND,
        "property.error.notFound",
    );
    let rows = db
        .query(
            "SELECT \"deletedAt\" FROM properties WHERE id = $1",
            &[Parameter::Uuid(id)],
        )
        .await
        .unwrap();
    assert!(matches!(rows.rows[0].get("deletedAt"), Some(Cell::Text(_))));
}

fn assert_error(result: (StatusCode, Value), status: StatusCode, key: &str) {
    assert_eq!(result.0, status, "{}", result.1);
    assert_eq!(result.1["errorKey"], key);
}

async fn signup(app: &Router, username: &str) -> (Uuid, String) {
    let (status, reply) = call(
        app,
        "POST",
        "/users",
        None,
        json!({"username":username,"password":Uuid::new_v4().to_string()}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (
        reply["user"]["id"].as_str().unwrap().parse().unwrap(),
        reply["accessToken"].as_str().unwrap().to_owned(),
    )
}

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let (parts, body) = app
        .clone()
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap()
        .into_parts();
    let bytes = to_bytes(body, 1024 * 1024).await.unwrap();
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
    };
    (parts.status, value)
}
