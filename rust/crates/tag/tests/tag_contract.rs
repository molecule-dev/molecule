use std::sync::Arc;

use async_trait::async_trait;
use axum::{
    Extension, Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use molecule_api::{
    bond::Registry,
    database::{Cell, Database, Parameter},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use molecule_api_tag::{Dialect, OWNERSHIP, TagOwnership, TagResource, TagStore, TrustedTagClaims};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_tag_routes_cover_admin_taxonomy_and_owner_associations() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    let fixture = format!("rust-tag-{}", Uuid::new_v4().simple());
    contract(Arc::new(database), Dialect::Sqlite, &fixture).await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed test database"]
async fn postgres_tag_routes_cover_admin_taxonomy_and_owner_associations() {
    let endpoint =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("configure tag test database");
    assert!(
        endpoint
            .rsplit_once('/')
            .is_some_and(|(_, db)| db.starts_with("rust-"))
    );
    let database = Postgres::open(&endpoint, FailureReporter::default())
        .await
        .expect("open tag test database");
    let database: Arc<dyn Database> = Arc::new(database);
    let fixture = format!("rust-tag-{}", Uuid::new_v4().simple());
    let result = {
        let database = Arc::clone(&database);
        let fixture = fixture.clone();
        tokio::spawn(async move { contract(database, Dialect::Postgres, &fixture).await }).await
    };
    let marker = format!("{fixture}%");
    database
        .query(
            "DELETE FROM tags WHERE slug LIKE $1",
            &[Parameter::Text(&marker)],
        )
        .await
        .unwrap();
    database
        .query(
            "DELETE FROM users WHERE username LIKE $1",
            &[Parameter::Text(&marker)],
        )
        .await
        .unwrap();
    result.unwrap();
}

async fn contract(database: Arc<dyn Database>, dialect: Dialect, fixture: &str) {
    let store = TagStore::open(Arc::clone(&database), dialect)
        .await
        .unwrap();
    let session_key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(Arc::clone(&database), &session_key, AuthConfig::default())
        .await
        .unwrap();
    let registry = Arc::new(Registry::default());
    let tags = TagResource::new(store, auth.clone(), Arc::clone(&registry));
    let app = auth.router().merge(tags.router());
    let (admin, admin_token) = register(&app, &format!("{fixture}-a")).await;
    let (owner, owner_token) = register(&app, &format!("{fixture}-o")).await;
    let admin_app = app.clone().layer(Extension(TrustedTagClaims {
        user: admin,
        permissions: vec!["tag:manage".to_owned()],
        ..TrustedTagClaims::default()
    }));
    let name = format!("{fixture} display");
    let tag_input = json!({
        "name": format!("\u{FEFF}{name}\u{FEFF}"),
        "color": "#123abc",
        "description": "rust fixture",
    });
    assert_eq!(
        call(&app, "POST", "/tags", None, tag_input.clone()).await.0,
        StatusCode::UNAUTHORIZED
    );
    let (forbidden, body) = call(
        &admin_app,
        "POST",
        "/tags",
        Some(&owner_token),
        tag_input.clone(),
    )
    .await;
    assert_eq!(forbidden, StatusCode::FORBIDDEN);
    assert_eq!(body["errorKey"], "tag.error.forbidden");
    let (name_status, name_error) = call(
        &admin_app,
        "POST",
        "/tags",
        Some(&admin_token),
        json!({"name":" \u{FEFF}\t"}),
    )
    .await;
    assert_eq!(name_status, StatusCode::BAD_REQUEST);
    assert_eq!(name_error["errorKey"], "tag.error.nameRequired");

    let (a, b) = tokio::join!(
        call(
            &admin_app,
            "POST",
            "/tags",
            Some(&admin_token),
            tag_input.clone()
        ),
        call(&admin_app, "POST", "/tags", Some(&admin_token), tag_input),
    );
    assert_eq!(a.0, StatusCode::CREATED);
    assert_eq!(b.0, StatusCode::CREATED);
    let base = format!("{fixture}-display");
    let numbered = format!("{base}-2");
    let (tag, other) = if a.1["slug"] == base {
        (a.1, b.1)
    } else {
        (b.1, a.1)
    };
    assert_eq!(tag["slug"], base);
    assert_eq!(other["slug"], numbered);
    assert_eq!(tag["name"], name);
    assert_eq!(other["name"], name);
    let tag_id: Uuid = tag["id"].as_str().unwrap().parse().unwrap();
    let tag_path = format!("/tags/{tag_id}");
    assert_eq!(call(&app, "GET", &tag_path, None, Value::Null).await.1, tag);
    let (_, list) = call(&app, "GET", "/tags", None, Value::Null).await;
    assert!(list.as_array().unwrap().contains(&tag));
    assert!(list.as_array().unwrap().contains(&other));

    let patch = json!({"description":null,"name":format!("{fixture} renamed")});
    assert_eq!(
        call(
            &admin_app,
            "PATCH",
            &tag_path,
            Some(&owner_token),
            patch.clone()
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let (updated, record) = call(&admin_app, "PATCH", &tag_path, Some(&admin_token), patch).await;
    assert_eq!(updated, StatusCode::OK);
    assert!(record["description"].is_null());
    assert_eq!(record["color"], "#123abc");
    assert_eq!(record["slug"], base);
    let (status, record) = call(
        &admin_app,
        "PATCH",
        &tag_path,
        Some(&admin_token),
        json!({"name": "  "}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(record["name"], "  ");
    assert_eq!(record["slug"], base);
    let (status, invalid) = call(
        &admin_app,
        "PATCH",
        &tag_path,
        Some(&admin_token),
        json!({"name": null}),
    )
    .await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(invalid["errorKey"], "tag.error.updateFailed");
    let (_, persisted) = call(&app, "GET", &tag_path, None, Value::Null).await;
    assert_eq!(persisted["name"], "  ");

    let resource = Uuid::new_v4();
    let association = format!("/rust-projects/{resource}/tags");
    let association_input = json!({"tagId":tag_id});
    assert_eq!(
        call(
            &app,
            "POST",
            &association,
            Some(&owner_token),
            association_input.clone()
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    registry.bond_named(
        OWNERSHIP,
        "rust-projects",
        Arc::new(Owner {
            resource,
            user: owner,
        }),
    );
    let (denied, denial) = call(
        &admin_app,
        "POST",
        &association,
        Some(&admin_token),
        association_input.clone(),
    )
    .await;
    assert_eq!(denied, StatusCode::NOT_FOUND);
    assert_eq!(denial["errorKey"], "tag.error.notFound");
    assert_eq!(
        call(&app, "POST", &association, None, association_input.clone())
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );

    let (link, duplicate) = tokio::join!(
        call(
            &app,
            "POST",
            &association,
            Some(&owner_token),
            association_input.clone()
        ),
        call(
            &app,
            "POST",
            &association,
            Some(&owner_token),
            association_input.clone()
        ),
    );
    let statuses = [link.0, duplicate.0];
    assert!(statuses.contains(&StatusCode::CREATED));
    assert!(statuses.contains(&StatusCode::OK));
    assert_eq!(link.1, duplicate.1);
    assert_eq!(link.1["resourceType"], "rust-projects");
    assert_eq!(link.1["resourceId"], resource.to_string());

    let slug_path = format!("/tags/{base}/resources");
    let (_, listing) = call(&app, "GET", &slug_path, None, Value::Null).await;
    assert_eq!(
        listing["resources"],
        json!([{
            "resourceId":resource,
            "resourceType":"rust-projects",
            "taggedAt":link.1["createdAt"],
        }])
    );
    let (_, filtered) = call(
        &app,
        "GET",
        &format!("{slug_path}?resourceType=rust-other"),
        None,
        Value::Null,
    )
    .await;
    assert_eq!(filtered["resources"], json!([]));
    let empty_filter = call(
        &app,
        "GET",
        &format!("{slug_path}?resourceType="),
        None,
        Value::Null,
    )
    .await;
    assert_eq!(empty_filter, (StatusCode::OK, listing));
    let (popular, ranking) = call(&app, "GET", "/tags/popular", None, Value::Null).await;
    assert_eq!(popular, StatusCode::OK);
    assert_eq!(
        ranking
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == tag_id.to_string())
            .unwrap()["count"],
        1
    );
    let (_, single) = call(&app, "GET", "/tags/popular?limit=0x1", None, Value::Null).await;
    assert_eq!(single.as_array().unwrap().len(), 1);
    assert_eq!(
        call(
            &app,
            "GET",
            "/tags/popular?limit=1&limit=2",
            None,
            Value::Null
        )
        .await,
        (StatusCode::OK, ranking)
    );
    assert_eq!(
        call(&app, "GET", "/tags/popular?limit=1.5", None, Value::Null).await,
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error":"Failed to fetch popular tags","errorKey":"tag.error.popularFailed"})
        )
    );

    let member_path = format!("{association}/{tag_id}");
    assert_eq!(
        call(
            &app,
            "DELETE",
            &member_path,
            Some(&admin_token),
            Value::Null
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        call(
            &app,
            "DELETE",
            &member_path,
            Some(&owner_token),
            Value::Null
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    let (missing, error) = call(
        &app,
        "DELETE",
        &member_path,
        Some(&owner_token),
        Value::Null,
    )
    .await;
    assert_eq!(missing, StatusCode::NOT_FOUND);
    assert_eq!(error["errorKey"], "tag.error.associationNotFound");
    assert_eq!(
        call(
            &app,
            "POST",
            &association,
            Some(&owner_token),
            association_input
        )
        .await
        .0,
        StatusCode::CREATED
    );

    assert_eq!(
        call(&app, "DELETE", &tag_path, Some(&owner_token), Value::Null)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call(
            &admin_app,
            "DELETE",
            &tag_path,
            Some(&admin_token),
            Value::Null
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        call(&app, "GET", &slug_path, None, Value::Null).await.0,
        StatusCode::NOT_FOUND
    );
    let persisted = database
        .query(
            "SELECT count(*) AS count FROM resource_tags WHERE \"tagId\" = $1",
            &[Parameter::Uuid(tag_id)],
        )
        .await
        .unwrap();
    assert_eq!(persisted.rows[0].get("count"), Some(&Cell::Integer(0)));
}

struct Owner {
    resource: Uuid,
    user: Uuid,
}

#[async_trait]
impl TagOwnership for Owner {
    async fn can_write(&self, resource: Uuid, user: Uuid) -> bool {
        resource == self.resource && user == self.user
    }
}

async fn register(app: &Router, username: &str) -> (Uuid, String) {
    let (status, reply) = call(
        app,
        "POST",
        "/users",
        None,
        json!({
            "username": username,
            "password": Uuid::new_v4().to_string(),
        }),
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
        .header(header::CONTENT_TYPE, "application/json")
        .header("x-is-admin", "true");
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
