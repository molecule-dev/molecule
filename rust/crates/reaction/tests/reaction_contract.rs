use std::sync::Arc;

use async_trait::async_trait;
use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use molecule_api::bond::Registry;
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier};
use molecule_api::database::{Database, DatabaseError, Parameter};
use molecule_api::resource::{PARENT_ACCESS, ParentAction, ParentContext, ParentPolicy};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_reaction::ReactionResource;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

struct Private {
    owner: Uuid,
    table: Identifier,
}

#[async_trait]
impl ParentPolicy for Private {
    async fn allows(
        &self,
        parent: ParentContext<'_>,
        store: &DataStore<'_>,
    ) -> Result<bool, DatabaseError> {
        if parent.viewer != Some(self.owner) {
            return Ok(false);
        }
        let filters = [Filter {
            column: Identifier::new("id").unwrap(),
            comparison: Comparison::Equal(Parameter::Text(parent.resource_id)),
        }];
        let present = store.find_one(&self.table, &filters).await?.is_some();
        if parent.action == ParentAction::Create {
            assert_eq!(parent.resource_type, "project");
        }
        Ok(present)
    }
}

struct Public;

#[async_trait]
impl ParentPolicy for Public {
    async fn allows(
        &self,
        _parent: ParentContext<'_>,
        _store: &DataStore<'_>,
    ) -> Result<bool, DatabaseError> {
        Ok(true)
    }
}

async fn request(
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
    let reply = app
        .clone()
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let (meta, body) = reply.into_parts();
    let bytes = to_bytes(body, 1024 * 1024).await.unwrap();
    (
        meta.status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn account(app: &Router) -> (Uuid, String) {
    let (status, body) = request(
        app,
        "POST",
        "/users",
        None,
        json!({
            "username": format!("rust-{}", Uuid::new_v4()), "password": Uuid::new_v4().to_string(),
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (
        Uuid::parse_str(body["user"]["id"].as_str().unwrap()).unwrap(),
        body["accessToken"].as_str().unwrap().to_owned(),
    )
}

async fn reaction_contract(database: Arc<dyn Database>) {
    let key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let registry = Arc::new(Registry::default());
    let resource = ReactionResource::new(database.clone(), auth.clone(), registry.clone())
        .await
        .unwrap();
    let app = auth.router().merge(resource.router());
    let (owner, token) = account(&app).await;
    let (stranger, stranger_token) = account(&app).await;
    let token = Some(token.as_str());
    let stranger_token = Some(stranger_token.as_str());
    let parent = format!("rust-{}", Uuid::new_v4());
    let public = format!("/post/{parent}/reactions");
    let private = format!("/project/{parent}/reactions");
    let like = json!({"type":"like"});

    assert_eq!(
        request(&app, "POST", &public, None, like.clone()).await.0,
        StatusCode::UNAUTHORIZED
    );
    for (body, message) in [
        (
            Value::Null,
            ": Invalid input: expected object, received null",
        ),
        (
            json!([]),
            ": Invalid input: expected object, received array",
        ),
        (
            json!({}),
            "type: Invalid input: expected string, received undefined",
        ),
        (
            json!({"type":null}),
            "type: Invalid input: expected string, received null",
        ),
        (
            json!({"type":123}),
            "type: Invalid input: expected string, received number",
        ),
        (
            json!({"type":""}),
            "type: Too small: expected string to have >=1 characters",
        ),
        (
            json!({"type":"💚".repeat(51)}),
            "type: Too big: expected string to have <=50 characters",
        ),
    ] {
        let validation = request(&app, "POST", &public, token, body).await;
        assert_eq!(validation.0, StatusCode::BAD_REQUEST);
        assert_eq!(
            validation.1,
            json!({"error":message,"errorKey":"reaction.error.validationFailed"})
        );
    }
    let unicode = "💚".repeat(50);
    let (status, reaction) = request(
        &app,
        "POST",
        &public,
        token,
        json!({"type":unicode, "unrecognized":"stripped"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(reaction["type"], unicode);
    assert!(reaction.get("unrecognized").is_none());
    assert_eq!(
        request(&app, "DELETE", &public, token, Value::Null).await.0,
        StatusCode::NO_CONTENT,
    );
    let (first, duplicate) = tokio::join!(
        request(&app, "POST", &public, token, like.clone()),
        request(&app, "POST", &public, token, like.clone()),
    );
    assert_eq!(first, duplicate);
    assert_eq!(first.0, StatusCode::CREATED);
    assert_eq!(first.1["resourceType"], "post");
    assert_eq!(first.1["resourceId"], parent);
    assert_eq!(first.1["userId"], owner.to_string());
    assert_eq!(first.1["type"], "like");
    assert!(first.1["createdAt"].as_str().unwrap().ends_with('Z'));
    assert_eq!(
        request(&app, "POST", &public, token, json!({"type":"love"}))
            .await
            .0,
        StatusCode::CREATED
    );
    assert_eq!(
        request(&app, "POST", &public, stranger_token, like.clone())
            .await
            .0,
        StatusCode::CREATED
    );
    assert_eq!(
        request(&app, "GET", &public, None, Value::Null).await.1,
        json!({"total":3,"counts":{"like":2,"love":1},"userReactions":[]})
    );
    let owner_summary = request(&app, "GET", &public, token, Value::Null).await.1;
    assert_eq!(
        owner_summary,
        json!({"total":3,"counts":{"like":2,"love":1},"userReactions":["like","love"]})
    );
    assert_eq!(
        resource
            .store()
            .viewer_reactions("post", &parent, owner)
            .await
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        request(
            &app,
            "DELETE",
            &format!("{public}?type=like"),
            stranger_token,
            Value::Null
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        request(&app, "GET", &public, token, Value::Null).await.1["total"],
        2
    );

    let table = Identifier::new(format!("rust-{}", Uuid::new_v4())).unwrap();
    database
        .query(
            &format!("CREATE TABLE {table} (id TEXT PRIMARY KEY NOT NULL)"),
            &[],
        )
        .await
        .unwrap();
    database
        .query(
            &format!("INSERT INTO {table} (id) VALUES ($1)"),
            &[Parameter::Text(&parent)],
        )
        .await
        .unwrap();
    registry.bond_named(
        PARENT_ACCESS,
        "project",
        Arc::new(Private {
            owner,
            table: table.clone(),
        }) as Arc<dyn ParentPolicy>,
    );
    assert_eq!(
        request(&app, "GET", &public, None, Value::Null).await.0,
        StatusCode::NOT_FOUND
    );
    registry.bond_named(
        PARENT_ACCESS,
        "*",
        Arc::new(Public) as Arc<dyn ParentPolicy>,
    );
    assert_eq!(
        request(&app, "GET", &public, None, Value::Null).await.0,
        StatusCode::OK
    );
    assert_eq!(
        request(&app, "POST", &private, stranger_token, like.clone()).await,
        (
            StatusCode::NOT_FOUND,
            json!({"error":"Not found.","errorKey":"resource.error.notFound"})
        )
    );
    assert_eq!(
        request(&app, "POST", &private, token, like).await.0,
        StatusCode::CREATED
    );
    assert_eq!(
        request(&app, "GET", &private, None, Value::Null).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(&app, "GET", &private, stranger_token, Value::Null)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(&app, "DELETE", &private, stranger_token, Value::Null)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        resource
            .store()
            .reaction_counts("project", &parent, Some(owner))
            .await
            .unwrap()["like"],
        1
    );
    assert_eq!(
        request(&app, "DELETE", &private, token, Value::Null)
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        request(&app, "DELETE", &public, token, Value::Null).await.0,
        StatusCode::NO_CONTENT
    );

    for user in [owner, stranger] {
        database
            .query(
                "DELETE FROM users WHERE id = $1",
                &[Parameter::Text(&user.to_string())],
            )
            .await
            .unwrap();
    }
    database
        .query(&format!("DROP TABLE {table}"), &[])
        .await
        .unwrap();
    database.close().await;
}

#[tokio::test]
async fn sqlite_reaction_policy_counts_and_owner_contract() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    reaction_contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_reaction_policy_counts_and_owner_contract() {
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
    reaction_contract(Arc::new(database)).await;
}
