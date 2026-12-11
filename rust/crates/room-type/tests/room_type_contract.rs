use std::sync::Arc;

use axum::{
    Extension, Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use chrono::DateTime;
use molecule_api::{
    bond::Registry,
    database::{Cell, Database, Parameter},
    jwt::{Algorithm, JwtProvider, SignOptions, VerifyOptions},
    permissions::{CreateRole, PERMISSIONS, Permission, PermissionsProvider},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_jwt_jsonwebtoken::JsonWebToken;
use molecule_api_permissions_custom::CustomPermissions;
use molecule_api_room_type::{
    Dialect, ROOM_TYPE_PERMISSION_ACTION, ROOM_TYPE_PERMISSION_RESOURCE, RoomTypeResource,
    RoomTypeStore, TrustedRoomTypeClaims,
};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_room_type_catalog_enforces_admin_inventory_and_public_listing() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    let fixture = format!("rust-room-type-{}", Uuid::new_v4().simple());
    contract(Arc::new(database), Dialect::Sqlite, &fixture).await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_room_type_catalog_enforces_admin_inventory_and_public_listing() {
    let endpoint = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure isolated room-type test database");
    assert!(
        endpoint
            .rsplit_once('/')
            .is_some_and(|(_, db)| db.starts_with("rust-"))
    );
    let database = Postgres::open(&endpoint, FailureReporter::default())
        .await
        .expect("open room-type test database");
    let database: Arc<dyn Database> = Arc::new(database);
    let fixture = format!("rust-room-type-{}", Uuid::new_v4().simple());
    let result = {
        let database = Arc::clone(&database);
        let fixture = fixture.clone();
        tokio::spawn(async move { contract(database, Dialect::Postgres, &fixture).await }).await
    };
    let prefix = format!("{fixture}%");
    database
        .query(
            "DELETE FROM room_types WHERE \"propertyId\" LIKE $1",
            &[Parameter::Text(&prefix)],
        )
        .await
        .unwrap();
    database
        .query(
            "DELETE FROM users WHERE username LIKE $1",
            &[Parameter::Text(&prefix)],
        )
        .await
        .unwrap();
    result.unwrap();
}

async fn contract(database: Arc<dyn Database>, dialect: Dialect, fixture: &str) {
    let secret = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::new(Arc::clone(&database), &secret, AuthConfig::default())
        .await
        .unwrap();
    let rooms = RoomTypeStore::open(Arc::clone(&database), dialect)
        .await
        .unwrap();
    let registry = Arc::new(Registry::default());
    let resource = RoomTypeResource::new(rooms, auth.clone(), Arc::clone(&registry));
    let app = auth.router().merge(resource.router());
    let (admin, admin_token) = signup(&app, &format!("{fixture}-admin")).await;
    let (delegate, delegate_token) = signup(&app, &format!("{fixture}-delegate")).await;
    let (_, stranger_token) = signup(&app, &format!("{fixture}-stranger")).await;
    let signer = JsonWebToken::hmac(Algorithm::HS256, &secret).unwrap();
    let mut signed = signer
        .verify(&admin_token, VerifyOptions::default())
        .unwrap()
        .claims;
    signed.remove("exp");
    signed.insert("permissions".to_owned(), json!(["roomType:manage"]));
    let signed_admin = signer.sign(signed, SignOptions::default()).unwrap();
    let admin_app = app.clone().layer(Extension(TrustedRoomTypeClaims {
        user: admin,
        permissions: vec!["roomType:manage".to_owned()],
        ..TrustedRoomTypeClaims::default()
    }));
    let payload = json!({"propertyId":fixture,"name":"rust room type","description":"rust fixture","capacity":4,
        "baseRateCents": 10000,"currency":"USD","amenities":["rust-parking",15,"rust-wifi"],"photos":["https://example.invalid/rust-room.jpg"],
        "totalUnits":5,"metadata":{"fixture":"rust-synthetic"}});
    let (status, result) = call(&admin_app, "POST", "/room-types", None, payload.clone()).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(result["errorKey"], "roomType.error.unauthorized");
    let (status, result) = call(
        &admin_app,
        "POST",
        "/room-types",
        Some(&stranger_token),
        payload.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(result["errorKey"], "roomType.error.forbidden");
    for (field, invalid, key) in [
        ("propertyId", json!(""), "roomType.error.fieldsRequired"),
        ("capacity", json!(0), "roomType.error.invalidCapacity"),
        ("baseRateCents", json!(-1), "roomType.error.invalidRate"),
        ("totalUnits", json!(-1), "roomType.error.invalidTotalUnits"),
    ] {
        let mut bad = payload.clone();
        bad[field] = invalid;
        let (status, result) =
            call(&admin_app, "POST", "/room-types", Some(&admin_token), bad).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(
            result,
            json!({"error":"Invalid room-type payload", "errorKey":key})
        );
    }
    let (status, first) = call(
        &app,
        "POST",
        "/room-types",
        Some(&signed_admin),
        payload.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{first}");
    assert_eq!(first["propertyId"], fixture);
    assert_eq!(first["capacity"], 4);
    assert_eq!(first["active"], true);
    assert_eq!(first["amenities"], json!(["rust-parking", "rust-wifi"]));
    let room_id = first["id"].as_str().unwrap().parse().unwrap();
    assert_eq!(
        stored_collections(database.as_ref(), room_id).await,
        (payload["amenities"].clone(), payload["photos"].clone())
    );
    assert_eq!(first["metadata"], json!({"fixture":"rust-synthetic"}));
    assert!(DateTime::parse_from_rfc3339(first["createdAt"].as_str().unwrap()).is_ok());
    assert_eq!(first["createdAt"], first["updatedAt"]);
    let path = format!("/room-types/{}", first["id"].as_str().unwrap());
    assert_eq!(
        call(&app, "GET", &path, None, Value::Null).await,
        (StatusCode::OK, first.clone())
    );

    let permissions = Arc::new(CustomPermissions::new(false));
    let role = permissions
        .create_role(CreateRole {
            name: "rust-room-fixture-manager".to_owned(),
            description: None,
            permissions: vec![Permission {
                id: String::new(),
                action: ROOM_TYPE_PERMISSION_ACTION.to_owned(),
                resource: ROOM_TYPE_PERMISSION_RESOURCE.to_owned(),
                conditions: None,
            }],
        })
        .await
        .unwrap();
    permissions
        .assign(&format!("user:{delegate}"), &role.name, None)
        .await
        .unwrap();
    registry.bond(PERMISSIONS, permissions);
    let mut second_payload = payload;
    second_payload["capacity"] = json!(8);
    second_payload["active"] = json!(false);
    let (status, second) = call(
        &app,
        "POST",
        "/room-types",
        Some(&delegate_token),
        second_payload,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(second["active"], false);
    let second_path = format!("/room-types/{}", second["id"].as_str().unwrap());
    assert_eq!(
        call(&app, "GET", &second_path, None, Value::Null).await.0,
        StatusCode::OK
    );

    let list = format!("/room-types?propertyId={fixture}");
    let (status, result) = call(
        &app,
        "GET",
        &format!("{list}&activeOnly=false&limit=1x&page=2"),
        None,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(result["data"], json!([first.clone()]));
    assert_eq!(result["total"], 2);
    assert_eq!(result["page"], 2);
    assert_eq!(result["limit"], 1);
    let (_, result) = call(
        &app,
        "GET",
        &format!("{list}&activeOnly=&minCapacity=5"),
        None,
        Value::Null,
    )
    .await;
    assert_eq!(result["total"], 0);
    let (_, result) = call(
        &app,
        "GET",
        &format!("{list}&minCapacity=5x"),
        None,
        Value::Null,
    )
    .await;
    assert_eq!(result["data"], json!([second]));

    let (status, result) = call(
        &app,
        "GET",
        &format!("{list}&activeOnly=true&activeOnly=true&minCapacity=5&minCapacity=9&page=1&page=2&limit=12&limit=1"),
        None,
        Value::Null,
    ).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(result["data"], json!([second]));
    assert_eq!(result["total"], 1);
    assert_eq!(result["page"], 1);
    assert_eq!(result["limit"], 12);

    for (suffix, limit) in [("&limit=0&page=-2", 20), ("&limit=999&page=1", 100)] {
        let (status, result) =
            call(&app, "GET", &format!("{list}{suffix}"), None, Value::Null).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            result,
            json!({"data":[second, first], "total":2, "page":1, "limit":limit})
        );
    }

    for (field, message, key, value) in [
        (
            "capacity",
            "capacity must be a positive number",
            "roomType.error.invalidCapacity",
            0,
        ),
        (
            "baseRateCents",
            "baseRateCents must be a non-negative number",
            "roomType.error.invalidRate",
            -1,
        ),
        (
            "totalUnits",
            "totalUnits must be a non-negative number",
            "roomType.error.invalidTotalUnits",
            -1,
        ),
    ] {
        let (status, result) = call(
            &app,
            "PATCH",
            &path,
            Some(&delegate_token),
            json!({(field):value}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(result, json!({"error":message, "errorKey":key}));
    }
    assert_eq!(
        call(&app, "GET", &path, None, Value::Null).await,
        (StatusCode::OK, first)
    );

    let (status, result) = call(
        &app,
        "GET",
        "/room-types?propertyId=rust-absent-one&propertyId=rust-absent-two",
        None,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(result["total"].as_u64().is_some_and(|total| total >= 2));

    let (status, result) = call(&app, "PATCH", &path, Some(&delegate_token), json!({"totalUnits": 8,"active": false,"description": null,"metadata": null,"propertyId":"rust-outside"})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(result["totalUnits"], 8);
    assert_eq!(result["active"], false);
    assert_eq!(result["propertyId"], fixture);
    assert!(result.get("description").is_none());
    assert!(result.get("metadata").is_none());
    let collections = json!({"amenities": ["rust-sauna", 42], "photos": null});
    let (status, result) = call(
        &app,
        "PATCH",
        &path,
        Some(&delegate_token),
        collections.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(result["amenities"], json!(["rust-sauna"]));
    assert_eq!(result["photos"], json!([]));
    assert_eq!(
        stored_collections(database.as_ref(), room_id).await,
        (collections["amenities"].clone(), Value::Null)
    );
    let (status, result) = call(
        &app,
        "PATCH",
        &path,
        Some(&delegate_token),
        json!({"baseRateCents": -1}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(result["errorKey"], "roomType.error.invalidRate");
    assert_eq!(
        call(
            &admin_app,
            "DELETE",
            &path,
            Some(&stranger_token),
            Value::Null
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call(&admin_app, "DELETE", &path, Some(&admin_token), Value::Null).await,
        (StatusCode::NO_CONTENT, Value::Null)
    );
    let (status, result) = call(&app, "GET", &path, None, Value::Null).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(result["errorKey"], "roomType.error.notFound");
    assert_eq!(
        call(
            &app,
            "DELETE",
            &second_path,
            Some(&delegate_token),
            Value::Null
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
}

async fn stored_collections(database: &dyn Database, id: Uuid) -> (Value, Value) {
    let raw = database
        .query(
            "SELECT CAST(amenities AS TEXT) AS amenities, CAST(photos AS TEXT) AS photos FROM room_types WHERE id = $1",
            &[Parameter::Uuid(id)],
        )
        .await
        .unwrap();
    let [row] = raw.rows.as_slice() else {
        panic!("one room type must be stored")
    };
    let collection = |column| {
        let Cell::Text(value) = &row[column] else {
            panic!("room-type collection must be JSON")
        };
        serde_json::from_str(value).unwrap()
    };
    (collection("amenities"), collection("photos"))
}

async fn signup(app: &Router, username: &str) -> (Uuid, String) {
    let (status, result) = call(
        app,
        "POST",
        "/users",
        None,
        json!({"username": username, "password": Uuid::new_v4().to_string()}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (
        result["user"]["id"].as_str().unwrap().parse().unwrap(),
        result["accessToken"].as_str().unwrap().to_owned(),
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
        .header(header::CONTENT_TYPE, "application/json")
        .header("x-is-admin", "true");
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let (parts, body) = app
        .clone()
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap()
        .into_parts();
    let body = to_bytes(body, 1024 * 1024).await.unwrap();
    let value = if body.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&body).unwrap()
    };
    (parts.status, value)
}
