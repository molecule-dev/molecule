use std::{path::Path, process::Command, sync::Arc};

use axum::{
    Extension, Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use molecule_api::{
    bond::Registry,
    database::{Cell, Database, Parameter},
    jwt::{Algorithm, JwtProvider, SignOptions, VerifyOptions},
    permissions::{CreateRole, PERMISSIONS, Permission, PermissionsProvider},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_jwt_jsonwebtoken::JsonWebToken;
use molecule_api_permissions_custom::CustomPermissions;
use molecule_api_product::{Dialect, ProductStore, Products, TrustedProductClaims};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_products_support_catalog_variants_and_atomic_soft_delete() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    let test = format!("rust-prod-{}", Uuid::new_v4().simple());
    contract(Arc::new(database), Dialect::Sqlite, &test).await;
}

#[tokio::test]
async fn catalog_route_failures_keep_their_operation_specific_error_keys() {
    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let catalog: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let store = ProductStore::open(Arc::clone(&catalog), Dialect::Sqlite)
        .await
        .unwrap();
    let key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database, &key, AuthConfig::default())
        .await
        .unwrap();
    let app = auth
        .router()
        .merge(Products::new(store, auth, Arc::default()).router());
    let (admin, token) = register(&app, "rust-prod-route-failures").await;
    let app = app.layer(Extension(TrustedProductClaims {
        user: admin,
        is_admin: true,
        ..TrustedProductClaims::default()
    }));
    catalog.close().await;

    let item = format!("/products/{}", Uuid::new_v4());
    let variants = format!("{item}/variants");
    for (method, endpoint, input, key) in [
        ("GET", "/products", Value::Null, "product.error.listFailed"),
        (
            "POST",
            "/products",
            json!({"name":"Rust fixture","price":0}),
            "product.error.createFailed",
        ),
        (
            "GET",
            item.as_str(),
            Value::Null,
            "product.error.readFailed",
        ),
        (
            "PATCH",
            item.as_str(),
            json!({}),
            "product.error.updateFailed",
        ),
        (
            "DELETE",
            item.as_str(),
            Value::Null,
            "product.error.deleteFailed",
        ),
        (
            "GET",
            variants.as_str(),
            Value::Null,
            "product.error.listVariantsFailed",
        ),
        (
            "POST",
            variants.as_str(),
            json!({"name":"Rust fixture"}),
            "product.error.createVariantFailed",
        ),
    ] {
        let (status, output) = call(&app, method, endpoint, Some(&token), input).await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(output["errorKey"], key);
    }
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed test database"]
async fn postgres_products_support_catalog_variants_and_atomic_soft_delete() {
    let endpoint =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("configure product test database");
    assert!(
        endpoint
            .rsplit_once('/')
            .is_some_and(|(_, db)| db.starts_with("rust-"))
    );
    let database = Postgres::open(&endpoint, FailureReporter::default())
        .await
        .expect("open product test database");
    let database: Arc<dyn Database> = Arc::new(database);
    let fixture = format!("rust-prod-{}", Uuid::new_v4().simple());
    let result = {
        let (database, fixture) = (Arc::clone(&database), fixture.clone());
        tokio::spawn(async move { contract(database, Dialect::Postgres, &fixture).await }).await
    };
    let pattern = format!("{fixture}%");
    database
        .query(
            "DELETE FROM products WHERE slug LIKE $1",
            &[Parameter::Text(&pattern)],
        )
        .await
        .unwrap();
    database
        .query(
            "DELETE FROM users WHERE username LIKE $1",
            &[Parameter::Text(&pattern)],
        )
        .await
        .unwrap();
    result.unwrap();
}

#[tokio::test]
#[ignore = "requires the published Express product package and a disposable PostgreSQL database"]
async fn products_share_catalog_and_variants_with_the_published_provider() {
    let modules = std::env::var_os("MOLECULE_TEST_PRODUCT_JS_MODULES").unwrap();
    let address = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").unwrap();
    let endpoint =
        url::Url::parse(&address).expect("configure an isolated PostgreSQL test database");
    assert!(matches!(endpoint.scheme(), "postgres" | "postgresql"));
    assert!(matches!(
        endpoint.host_str(),
        Some("127.0.0.1" | "localhost" | "[::1]")
    ));
    assert!(
        endpoint
            .path()
            .strip_prefix("/rust-")
            .is_some_and(|name| !name.is_empty() && !name.contains('/'))
    );
    assert!(!endpoint.query_pairs().any(|(key, _)| matches!(
        key.to_ascii_lowercase().as_str(),
        "host" | "hostaddr" | "port" | "database" | "dbname" | "service" | "servicefile"
    )));
    let database: Arc<dyn Database> = Arc::new(
        Postgres::open(&address, FailureReporter::default())
            .await
            .unwrap(),
    );
    let key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let store = ProductStore::open(database.clone(), Dialect::Postgres)
        .await
        .unwrap();
    let app = auth
        .router()
        .merge(Products::new(store, auth, Arc::default()).router());
    let prefix = format!("rust-prod-{}", Uuid::new_v4().simple());
    let (owner, owner_token) = register(&app, &format!("{prefix}-operator")).await;
    let (reader, reader_token) = register(&app, &format!("{prefix}-reader")).await;
    let owner_token = Some(owner_token.as_str());
    let reader_token = Some(reader_token.as_str());
    let operator = app.clone().layer(Extension(TrustedProductClaims {
        user: owner,
        is_admin: true,
        ..TrustedProductClaims::default()
    }));
    let root = "/products";
    let payload = json!({"name":format!("{prefix} Product"), "price":1425, "currency":"EUR", "inventory":7, "status":"active"});
    let (status, seeded) = call(&operator, "POST", root, owner_token, payload.clone()).await;
    assert_eq!(status, StatusCode::CREATED);
    let seed_id = seeded["id"].as_str().unwrap().to_owned();
    let product = format!("{root}/{seed_id}");
    let variants = format!("{product}/variants");
    let (status, seeded_variant) = call(
        &operator,
        "POST",
        &variants,
        owner_token,
        json!({"name":"Rust native variant", "price":1050, "inventory":3}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/product-reference.mjs");
    let key = prefix.clone();
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("TZ", "Etc/UTC")
            .env("MOLECULE_TEST_POSTGRESQL_URL", address)
            .arg(fixture)
            .arg(modules)
            .arg(owner.to_string())
            .arg(reader.to_string())
            .arg(seed_id)
            .arg(key)
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    let diagnostics = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success(),
        "published product failed at {}",
        diagnostics
            .lines()
            .find(|line| line.starts_with("rust-product-check-"))
            .unwrap_or("initialization")
    );
    let published: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(published["initial"], json!([200, seeded]));
    assert_eq!(published["initialVariants"], json!([200, [seeded_variant]]));
    let created = format!("{root}/{}", published["created"][1]["id"].as_str().unwrap());
    let removed = format!("{root}/{}", published["removedId"].as_str().unwrap());
    let removed_variants = format!("{removed}/variants");
    let list = "/products?status=active&perPage=100";
    for (field, method, path, actor, body) in [
        ("unauthorized", "POST", root, None, payload.clone()),
        ("forbidden", "POST", root, reader_token, payload),
        (
            "invalidPrice",
            "POST",
            root,
            owner_token,
            json!({"name":format!("{prefix} Product"), "price":-1}),
        ),
        (
            "invalidVariant",
            "POST",
            &variants,
            owner_token,
            json!({"name":""}),
        ),
        ("updated", "GET", &product, None, Value::Null),
        ("variants", "GET", &variants, None, Value::Null),
        ("created", "GET", &created, None, Value::Null),
        ("removed", "GET", &removed, None, Value::Null),
        (
            "removedVariants",
            "GET",
            &removed_variants,
            None,
            Value::Null,
        ),
        ("repeatDelete", "DELETE", &removed, owner_token, Value::Null),
    ] {
        let (status, actual) = call(&operator, method, path, actor, body).await;
        let expected_status = if field == "created" {
            200
        } else {
            published[field][0].as_u64().unwrap()
        };
        assert_eq!(
            u64::from(status.as_u16()),
            expected_status,
            "published product status for {field}"
        );
        assert_eq!(
            actual, published[field][1],
            "published product response for {field}"
        );
    }
    let (status, invalid_update) = call(
        &operator,
        "PATCH",
        &product,
        owner_token,
        json!({"price":-1}),
    )
    .await;
    assert_eq!(
        json!([status.as_u16(), invalid_update]),
        published["invalidUpdate"],
    );
    assert_eq!(
        call(&app, "GET", &product, None, Value::Null).await.1["price"],
        published["updated"][1]["price"],
    );
    let (status, actual) = call(&app, "GET", list, None, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let fixture_records = |list: &Value| -> Vec<Value> {
        list["data"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|entry| {
                entry["slug"]
                    .as_str()
                    .is_some_and(|slug| slug.starts_with(&prefix))
            })
            .cloned()
            .collect()
    };
    let expected_list = &published["list"][1];
    assert_eq!(actual["page"], expected_list["page"]);
    assert_eq!(actual["perPage"], expected_list["perPage"]);
    assert_eq!(fixture_records(&actual), fixture_records(expected_list));
    let pattern = format!("{prefix}%");
    database
        .query(
            "DELETE FROM products WHERE slug LIKE $1",
            &[Parameter::Text(&pattern)],
        )
        .await
        .unwrap();
    database
        .query(
            "DELETE FROM users WHERE username LIKE $1",
            &[Parameter::Text(&pattern)],
        )
        .await
        .unwrap();
    database.close().await;
}

async fn contract(db: Arc<dyn Database>, dialect: Dialect, fixture: &str) {
    let store = ProductStore::open(Arc::clone(&db), dialect).await.unwrap();
    let auth_key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(Arc::clone(&db), &auth_key, AuthConfig::default())
        .await
        .unwrap();
    let registry = Arc::new(Registry::default());
    let permissions = Arc::new(CustomPermissions::default());
    registry
        .register(
            PERMISSIONS,
            Arc::clone(&permissions) as Arc<dyn PermissionsProvider>,
        )
        .unwrap();
    let app = auth
        .router()
        .merge(Products::new(store, auth, registry).router());
    let (admin, admin_token) = register(&app, &format!("{fixture}-a")).await;
    let (_, ordinary) = register(&app, &format!("{fixture}-b")).await;
    let (merchant, merchant_token) = register(&app, &format!("{fixture}-c")).await;
    let role = permissions
        .create_role(CreateRole {
            name: "rust-catalog-operator".to_owned(),
            description: None,
            permissions: vec![Permission {
                action: "manage".to_owned(),
                resource: "product".to_owned(),
                ..Permission::default()
            }],
        })
        .await
        .unwrap();
    permissions
        .assign(&format!("user:{merchant}"), &role.name, None)
        .await
        .unwrap();
    let operator = app.clone().layer(Extension(TrustedProductClaims {
        user: admin,
        permissions: vec!["product:manage".to_owned()],
        ..TrustedProductClaims::default()
    }));

    let name = format!("{fixture} Product");
    let input = json!({
        "name":name, "price":1499.0, "inventory":4.0,
        "imageUrl":"https://catalog.example.test/rust-product.png",
    });
    assert_eq!(
        call(&app, "POST", "/products", None, input.clone()).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        call(
            &operator,
            "POST",
            "/products",
            Some(&ordinary),
            input.clone()
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let (code, response) = call(
        &operator,
        "POST",
        "/products",
        Some(&admin_token),
        json!({"name":name,"price":-1}),
    )
    .await;
    assert_eq!(code, StatusCode::BAD_REQUEST);
    assert_eq!(response["errorKey"], "product.error.invalidPrice");
    for (input, key) in [
        (json!({"name":"  "}), "product.error.nameRequired"),
        (json!({"name":".."}), "product.error.invalidPrice"),
        (json!({"name":"..","price":0}), "product.error.invalidName"),
    ] {
        let (status, response) =
            call(&operator, "POST", "/products", Some(&admin_token), input).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(response["errorKey"], key);
    }

    let signer = JsonWebToken::hmac(Algorithm::HS256, &auth_key).unwrap();
    let mut signed = signer
        .verify(&ordinary, VerifyOptions::default())
        .unwrap()
        .claims;
    signed.remove("exp");
    signed.insert("permissions".to_owned(), json!(["roomType:manage"]));
    let unrelated = signer.sign(signed.clone(), SignOptions::default()).unwrap();
    assert_eq!(
        call(&app, "POST", "/products", Some(&unrelated), input.clone())
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    signed.insert("roles".to_owned(), json!(["admin"]));
    let signed_admin = signer.sign(signed, SignOptions::default()).unwrap();

    let (first, again) = tokio::join!(
        call(
            &operator,
            "POST",
            "/products",
            Some(&admin_token),
            input.clone()
        ),
        call(&app, "POST", "/products", Some(&signed_admin), input),
    );
    assert_eq!(first.0, StatusCode::CREATED);
    assert_eq!(again.0, StatusCode::CREATED);
    let base = format!("{fixture}-product");
    let (product, other) = if first.1["slug"] == base {
        (first.1, again.1)
    } else {
        (again.1, first.1)
    };
    assert_eq!(product["slug"], base);
    assert_eq!(other["slug"], format!("{base}-2"));
    assert_eq!(product["currency"], "USD");
    assert_eq!(product["status"], "draft");
    assert_eq!(product["price"], 1499);
    assert_eq!(product["inventory"], 4);
    assert!(product["deletedAt"].is_null());
    let id: Uuid = product["id"].as_str().unwrap().parse().unwrap();
    let path = format!("/products/{id}");
    let variants = format!("{path}/variants");

    assert_eq!(call(&app, "GET", &path, None, Value::Null).await.1, product);
    let changed_name = "  rust catalog name  ";
    let updated = call(&app, "PATCH", &path, Some(&merchant_token),
        json!({"name":changed_name,"status":"active","inventory":null,"price":1899,"description":"rust catalog product"})).await;
    assert_eq!(updated.0, StatusCode::OK);
    assert_eq!(updated.1["status"], "active");
    assert_eq!(updated.1["price"], 1899);
    assert_eq!(updated.1["name"], changed_name);
    assert!(updated.1["inventory"].is_null());
    assert_eq!(updated.1["slug"], base);
    let (status, list) = call(
        &app,
        "GET",
        "/products?status=active&page=1next&page=2&perPage=100plus&perPage=1",
        None,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list["page"], 1);
    assert_eq!(list["perPage"], 100);
    assert!(
        list["data"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["id"] == product["id"])
    );

    let variant = json!({"name":"rust medium", "sku":"rust-medium", "price":2599,"inventory":2});
    assert_eq!(
        call(
            &operator,
            "POST",
            &variants,
            Some(&ordinary),
            variant.clone()
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let (code, created) = call(
        &operator,
        "POST",
        &variants,
        Some(&admin_token),
        variant.clone(),
    )
    .await;
    assert_eq!(code, StatusCode::CREATED);
    assert_eq!(created["productId"], product["id"]);
    assert_eq!(created["price"], 2599);
    assert_eq!(
        call(&app, "GET", &variants, None, Value::Null).await.1,
        json!([created])
    );
    let (status, response) =
        call(&operator, "POST", &variants, Some(&admin_token), json!({})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(response["errorKey"], "product.error.variantNameRequired");

    let (deleted, in_flight_variant) = tokio::join!(
        call(&operator, "DELETE", &path, Some(&admin_token), Value::Null),
        call(
            &operator,
            "POST",
            &variants,
            Some(&admin_token),
            variant.clone()
        ),
    );
    assert_eq!(deleted.0, StatusCode::NO_CONTENT);
    assert!(matches!(
        in_flight_variant.0,
        StatusCode::CREATED | StatusCode::NOT_FOUND
    ));
    for (method, endpoint) in [
        ("GET", path.as_str()),
        ("GET", variants.as_str()),
        ("DELETE", path.as_str()),
    ] {
        assert_eq!(
            call(&operator, method, endpoint, Some(&admin_token), Value::Null)
                .await
                .0,
            StatusCode::NOT_FOUND
        );
    }
    assert_eq!(
        call(&operator, "POST", &variants, Some(&admin_token), variant)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    let (status, response) =
        call(&operator, "POST", &variants, Some(&admin_token), json!({})).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(response["errorKey"], "product.error.notFound");
    let deleted = db
        .query(
            "SELECT \"deletedAt\" FROM products WHERE id = $1",
            &[Parameter::Uuid(id)],
        )
        .await
        .unwrap();
    assert!(matches!(
        deleted.rows[0].get("deletedAt"),
        Some(Cell::Text(_))
    ));
    let variant_count = db
        .query(
            "SELECT COUNT(*) AS count FROM product_variants WHERE \"productId\" = $1",
            &[Parameter::Uuid(id)],
        )
        .await
        .unwrap();
    let expected = if in_flight_variant.0 == StatusCode::CREATED {
        2
    } else {
        1
    };
    assert_eq!(
        variant_count.rows[0].get("count"),
        Some(&Cell::Integer(expected))
    );
}

async fn register(app: &Router, username: &str) -> (Uuid, String) {
    let (status, body) = call(
        app,
        "POST",
        "/users",
        None,
        json!({
            "username":username, "password":Uuid::new_v4().to_string(),
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (
        body["user"]["id"].as_str().unwrap().parse().unwrap(),
        body["accessToken"].as_str().unwrap().to_owned(),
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
    let response = app
        .clone()
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let (part, body) = response.into_parts();
    let bytes = to_bytes(body, 1024 * 1024).await.unwrap();
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    (part.status, value)
}
