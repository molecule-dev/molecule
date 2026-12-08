use std::sync::Arc;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{HeaderMap, Request, StatusCode, header},
};
use molecule_api::{
    bond::Registry,
    database::{Database, Parameter},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use molecule_api_workspace::{Dialect, WorkspaceStore, Workspaces};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_workspaces_enforce_membership_and_consume_invites_once() {
    let db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(db), Dialect::Sqlite, "rust-ws-sqlite").await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_workspaces_enforce_membership_and_consume_invites_once() {
    let target = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated workspace database");
    assert!(
        target
            .rsplit_once('/')
            .is_some_and(|(_, db)| db.starts_with("rust-"))
    );
    let db: Arc<dyn Database> = Arc::new(
        Postgres::open(&target, FailureReporter::default())
            .await
            .unwrap(),
    );
    let prefix = format!("rust-ws-{}", Uuid::new_v4().simple());
    let check = {
        let db = db.clone();
        let prefix = prefix.clone();
        tokio::spawn(async move { contract(db, Dialect::Postgres, &prefix).await }).await
    };
    let pattern = format!("{prefix}%");
    db.query(
        "DELETE FROM workspaces WHERE slug LIKE $1",
        &[Parameter::Text(&pattern)],
    )
    .await
    .unwrap();
    db.query(
        "DELETE FROM users WHERE username LIKE $1",
        &[Parameter::Text(&pattern)],
    )
    .await
    .unwrap();
    check.unwrap();
}

struct Actor {
    id: String,
    email: String,
    access: String,
}

struct Context {
    app: Router,
    owner: Actor,
    admin: Actor,
    member: Actor,
    outsider: Actor,
    workspace: String,
}

impl Context {
    fn path(&self, suffix: &str) -> String {
        format!("/workspaces/{}{suffix}", self.workspace)
    }

    async fn invite(&self, issuer: &Actor, receiver: &Actor, role: &str) -> Response {
        request(
            &self.app,
            "POST",
            &self.path("/invites"),
            Some(issuer),
            json!({"email":receiver.email.to_uppercase(),"role":role}),
        )
        .await
    }

    async fn accept(&self, actor: &Actor, invite: &Response) -> Response {
        request(
            &self.app,
            "POST",
            "/workspaces/invites/accept",
            Some(actor),
            json!({"token":invite.body["token"]}),
        )
        .await
    }
}

async fn contract(database: Arc<dyn Database>, dialect: Dialect, prefix: &str) {
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let store = WorkspaceStore::open(database.clone(), dialect)
        .await
        .unwrap();
    let app = auth
        .router()
        .merge(Workspaces::new(store.clone(), auth, Arc::new(Registry::default())).router());
    let owner = signup(&app, &format!("{prefix}-owner")).await;
    let admin = signup(&app, &format!("{prefix}-admin")).await;
    let member = signup(&app, &format!("{prefix}-member")).await;
    let outsider = signup(&app, &format!("{prefix}-outsider")).await;
    request(&app, "GET", "/workspaces", None, Value::Null)
        .await
        .error(StatusCode::UNAUTHORIZED, "resource.error.unauthorized");
    request(
        &app,
        "POST",
        "/workspaces",
        Some(&owner),
        json!({"name":""}),
    )
    .await
    .error(StatusCode::BAD_REQUEST, "workspace.error.validationFailed");
    let created = request(
        &app,
        "POST",
        "/workspaces",
        Some(&owner),
        json!({"name":prefix}),
    )
    .await;
    assert_eq!(created.status, StatusCode::CREATED);
    assert_eq!(created.body["ownerId"], owner.id);
    assert_eq!(created.body["slug"], prefix);
    assert!(
        created.body["createdAt"]
            .as_str()
            .is_some_and(|at| at.ends_with('Z'))
    );
    assert!(created.body["deletedAt"].is_null());
    let duplicate = request(
        &app,
        "POST",
        "/workspaces",
        Some(&owner),
        json!({"name":prefix}),
    )
    .await;
    assert_eq!(duplicate.status, StatusCode::CREATED);
    assert_ne!(duplicate.body["slug"], prefix);
    let list = request(
        &app,
        "GET",
        "/workspaces?limit=1&offset=1",
        Some(&owner),
        Value::Null,
    )
    .await;
    assert_eq!(
        list.body,
        json!({"data":[created.body],"limit":1,"offset":1,"total":2})
    );
    let outsider_list = request(&app, "GET", "/workspaces", Some(&outsider), Value::Null).await;
    assert_eq!(
        outsider_list.body,
        json!({"data":[],"limit":20,"offset":0,"total":0})
    );

    let ctx = Context {
        app,
        owner,
        admin,
        member,
        outsider,
        workspace: created.body["id"].as_str().unwrap().to_owned(),
    };
    let id = ctx.workspace.parse().unwrap();
    let owner = ctx.owner.id.parse().unwrap();
    assert_eq!(
        store
            .membership(id, owner)
            .await
            .unwrap()
            .unwrap()
            .role
            .as_str(),
        "owner"
    );
    let path = ctx.path("");
    request(&ctx.app, "GET", &path, Some(&ctx.outsider), Value::Null)
        .await
        .error(StatusCode::FORBIDDEN, "workspace.error.notAMember");
    request(
        &ctx.app,
        "PATCH",
        &path,
        Some(&ctx.outsider),
        json!({"name":"rust-denied"}),
    )
    .await
    .error(StatusCode::FORBIDDEN, "workspace.error.notAMember");
    invite_contract(&ctx, database.as_ref()).await;
    membership_contract(&ctx).await;

    let removed = request(&ctx.app, "DELETE", &path, Some(&ctx.owner), Value::Null).await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT);
    request(&ctx.app, "GET", &path, Some(&ctx.owner), Value::Null)
        .await
        .error(StatusCode::NOT_FOUND, "workspace.error.notFound");
    assert!(store.membership(id, owner).await.unwrap().is_none());
    assert_eq!(
        request(
            &ctx.app,
            "GET",
            "/workspaces",
            Some(&ctx.owner),
            Value::Null
        )
        .await
        .body["total"],
        1,
    );
}

async fn invite_contract(ctx: &Context, database: &dyn Database) {
    let admin = ctx.invite(&ctx.owner, &ctx.admin, "admin").await;
    assert_eq!(admin.status, StatusCode::CREATED);
    assert_eq!(admin.headers[header::CACHE_CONTROL], "no-store");
    assert!(admin.body["token"].as_str().is_some_and(|token| {
        token.len() == 64 && token.bytes().all(|byte| byte.is_ascii_hexdigit())
    }));
    let duplicate = ctx.invite(&ctx.owner, &ctx.admin, "member").await;
    assert!(
        duplicate.body == admin.body,
        "repeated invite must return the pending record"
    );
    ctx.accept(&ctx.outsider, &admin)
        .await
        .error(StatusCode::BAD_REQUEST, "workspace.error.invalidInvite");
    let pending = request(
        &ctx.app,
        "GET",
        &ctx.path("/invites"),
        Some(&ctx.owner),
        Value::Null,
    )
    .await;
    assert_eq!(pending.headers[header::CACHE_CONTROL], "no-store");
    assert!(
        pending.body == json!({"data":[admin.body]}),
        "pending invite should be listed"
    );
    let (one, two) = tokio::join!(
        ctx.accept(&ctx.admin, &admin),
        ctx.accept(&ctx.admin, &admin)
    );
    assert!(matches!(
        (one.status, two.status),
        (StatusCode::OK, StatusCode::BAD_REQUEST) | (StatusCode::BAD_REQUEST, StatusCode::OK)
    ));
    let membership = if one.status == StatusCode::OK {
        one.body
    } else {
        two.body
    };
    assert_eq!(membership["userId"], ctx.admin.id);
    assert_eq!(membership["role"], "admin");

    ctx.invite(&ctx.admin, &ctx.member, "owner").await.error(
        StatusCode::FORBIDDEN,
        "workspace.error.cannotGrantHigherRole",
    );
    let ignored = ctx.invite(&ctx.owner, &ctx.outsider, "owner").await;
    let hidden = request(
        &ctx.app,
        "GET",
        &ctx.path("/invites"),
        Some(&ctx.admin),
        Value::Null,
    )
    .await;
    assert_eq!(hidden.body, json!({"data":[]}));
    ctx.invite(&ctx.admin, &ctx.outsider, "member").await.error(
        StatusCode::FORBIDDEN,
        "workspace.error.cannotGrantHigherRole",
    );
    let revoke = ctx.path(&format!(
        "/invites/{}",
        ignored.body["id"].as_str().unwrap()
    ));
    request(&ctx.app, "DELETE", &revoke, Some(&ctx.admin), Value::Null)
        .await
        .error(
            StatusCode::FORBIDDEN,
            "workspace.error.cannotGrantHigherRole",
        );
    assert_eq!(
        request(&ctx.app, "DELETE", &revoke, Some(&ctx.owner), Value::Null)
            .await
            .status,
        StatusCode::NO_CONTENT,
    );
    ctx.accept(&ctx.outsider, &ignored)
        .await
        .error(StatusCode::BAD_REQUEST, "workspace.error.invalidInvite");
    let expired = ctx.invite(&ctx.admin, &ctx.outsider, "member").await;
    let past = chrono::DateTime::UNIX_EPOCH;
    database
        .query(
            "UPDATE workspace_invites SET \"expiresAt\" = $1 WHERE id = $2",
            &[
                Parameter::Timestamp(past),
                Parameter::Uuid(expired.body["id"].as_str().unwrap().parse().unwrap()),
            ],
        )
        .await
        .unwrap();
    ctx.accept(&ctx.outsider, &expired)
        .await
        .error(StatusCode::BAD_REQUEST, "workspace.error.invalidInvite");
    let member = ctx.invite(&ctx.admin, &ctx.member, "member").await;
    assert_eq!(member.status, StatusCode::CREATED);
    assert_eq!(
        ctx.accept(&ctx.member, &member).await.body["role"],
        "member"
    );
    let unchanged = ctx.invite(&ctx.owner, &ctx.admin, "member").await;
    assert_eq!(
        ctx.accept(&ctx.admin, &unchanged).await.body["role"],
        "admin"
    );
}

async fn membership_contract(ctx: &Context) {
    let path = ctx.path("");
    let owner_path = ctx.path(&format!("/members/{}", ctx.owner.id));
    let admin_path = ctx.path(&format!("/members/{}", ctx.admin.id));
    let member_path = ctx.path(&format!("/members/{}", ctx.member.id));
    let members = request(
        &ctx.app,
        "GET",
        &ctx.path("/members"),
        Some(&ctx.member),
        Value::Null,
    )
    .await;
    assert_eq!(members.body["data"].as_array().unwrap().len(), 3);
    request(
        &ctx.app,
        "PATCH",
        &path,
        Some(&ctx.member),
        json!({"name":"rust-denied"}),
    )
    .await
    .error(StatusCode::FORBIDDEN, "workspace.error.insufficientRole");
    request(&ctx.app, "DELETE", &path, Some(&ctx.admin), Value::Null)
        .await
        .error(StatusCode::FORBIDDEN, "workspace.error.insufficientRole");
    let change = request(
        &ctx.app,
        "PATCH",
        &path,
        Some(&ctx.admin),
        json!({"name":"rust-workspace-renamed"}),
    )
    .await;
    assert_eq!(change.body["name"], "rust-workspace-renamed");
    request(
        &ctx.app,
        "DELETE",
        &owner_path,
        Some(&ctx.owner),
        Value::Null,
    )
    .await
    .error(StatusCode::CONFLICT, "workspace.error.lastOwner");
    request(
        &ctx.app,
        "PATCH",
        &owner_path,
        Some(&ctx.owner),
        json!({"role":"member"}),
    )
    .await
    .error(StatusCode::CONFLICT, "workspace.error.lastOwner");
    request(
        &ctx.app,
        "PATCH",
        &member_path,
        Some(&ctx.admin),
        json!({"role":"owner"}),
    )
    .await
    .error(
        StatusCode::FORBIDDEN,
        "workspace.error.cannotGrantHigherRole",
    );
    let promoted = request(
        &ctx.app,
        "PATCH",
        &admin_path,
        Some(&ctx.owner),
        json!({"role":"owner"}),
    )
    .await;
    assert_eq!(promoted.body["role"], "owner");
    let (one, two) = tokio::join!(
        request(
            &ctx.app,
            "PATCH",
            &admin_path,
            Some(&ctx.admin),
            json!({"role":"admin"})
        ),
        request(
            &ctx.app,
            "PATCH",
            &owner_path,
            Some(&ctx.owner),
            json!({"role":"admin"})
        ),
    );
    assert!(matches!(
        (one.status, two.status),
        (StatusCode::OK, StatusCode::CONFLICT) | (StatusCode::CONFLICT, StatusCode::OK)
    ));
    if two.status == StatusCode::OK {
        assert_eq!(
            request(
                &ctx.app,
                "PATCH",
                &owner_path,
                Some(&ctx.admin),
                json!({"role":"owner"})
            )
            .await
            .status,
            StatusCode::OK,
        );
    }
    assert_eq!(
        request(
            &ctx.app,
            "DELETE",
            &member_path,
            Some(&ctx.member),
            Value::Null
        )
        .await
        .status,
        StatusCode::NO_CONTENT,
    );
    request(&ctx.app, "GET", &path, Some(&ctx.member), Value::Null)
        .await
        .error(StatusCode::FORBIDDEN, "workspace.error.notAMember");
}

async fn signup(app: &Router, username: &str) -> Actor {
    let email = format!("{username}@example.test");
    let created = request(
        app,
        "POST",
        "/users",
        None,
        json!({"email":email,"username":username,"password":Uuid::new_v4().to_string()}),
    )
    .await;
    assert_eq!(created.status, StatusCode::CREATED);
    Actor {
        id: created.body["user"]["id"].as_str().unwrap().to_owned(),
        email,
        access: created.body["accessToken"].as_str().unwrap().to_owned(),
    }
}

struct Response {
    status: StatusCode,
    headers: HeaderMap,
    body: Value,
}

impl Response {
    #[track_caller]
    fn error(&self, status: StatusCode, key: &str) {
        assert_eq!(self.status, status, "public key: {}", self.body["errorKey"]);
        assert_eq!(self.body["errorKey"], key);
    }
}

async fn request(
    app: &Router,
    method: &str,
    path: &str,
    actor: Option<&Actor>,
    body: Value,
) -> Response {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(actor) = actor {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {}", actor.access));
    }
    let body = if body.is_null() {
        Body::empty()
    } else {
        Body::from(body.to_string())
    };
    let response = app
        .clone()
        .oneshot(builder.body(body).unwrap())
        .await
        .unwrap();
    let (parts, body) = response.into_parts();
    let bytes = to_bytes(body, 128 * 1024).await.unwrap();
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    Response {
        status: parts.status,
        headers: parts.headers,
        body,
    }
}
