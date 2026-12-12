use std::sync::Arc;

use async_trait::async_trait;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{HeaderMap, Request, StatusCode, header},
};
use chrono::{Duration, Utc};
use molecule_api::{
    bond::Registry,
    database::{Database, Parameter},
    rate_limit::{Limit, Options, RATE_LIMIT},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_rate_limit::Memory;
use molecule_api_resource_share::{
    Grant, Principal, Role, SHARE_ROLES, ShareAccessPolicy, ShareError, ShareRoutes, ShareStore,
    generate_slug, is_expired,
};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

const SHARE: &str = "/resource-shares";
const LINKS: &str = "/resource-share-links";

#[tokio::test]
async fn sqlite_share_policy_scopes_grants_links_and_effective_roles() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing at a rust-prefixed database"]
async fn postgres_share_policy_scopes_grants_links_and_effective_roles() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated share database");
    assert!(
        url.rsplit_once('/')
            .is_some_and(|(_, database)| database.starts_with("rust-"))
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database)).await;
}

struct Policy {
    owner: Uuid,
    member: Uuid,
    resource: String,
}

#[async_trait]
impl ShareAccessPolicy for Policy {
    async fn administers(&self, actor: Uuid, resource_type: &str, resource_id: &str) -> bool {
        actor == self.owner && resource_type == "rust-document" && resource_id == self.resource
    }

    async fn team_ids(&self, actor: Uuid) -> Vec<String> {
        if actor == self.member {
            vec!["rust-team".to_owned()]
        } else {
            Vec::new()
        }
    }
}

async fn contract(database: Arc<dyn Database>) {
    let store = ShareStore::open(database.clone()).await.unwrap();
    let secret = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &secret, AuthConfig::default())
        .await
        .unwrap();
    let registry = Arc::new(Registry::default());
    registry.bond(
        RATE_LIMIT,
        Arc::new(Memory::new(Options {
            limit: Limit {
                max: 4,
                ..Limit::default()
            },
            ..Options::default()
        })),
    );
    let routes = ShareRoutes::new(store.clone(), auth.clone(), registry);
    let default = auth.router().merge(routes.router());
    let (owner, owner_token) = register(&default, "owner").await;
    let (member, member_token) = register(&default, "member").await;
    let (_, other_token) = register(&default, "other").await;
    let resource = format!("rust-shared-{}", Uuid::new_v4().simple());
    let gated = routes.clone().with_access_policy(Arc::new(Policy {
        owner,
        member,
        resource: resource.clone(),
    }));
    let app = auth
        .router()
        .merge(gated.router())
        .merge(gated.management_router());
    let denied = auth.router().merge(routes.management_router());
    let outcome = tokio::spawn(exercise(Fixture {
        app,
        default,
        denied,
        store,
        owner,
        owner_token,
        member,
        member_token,
        other_token,
        resource: resource.clone(),
    }))
    .await;
    for sql in [
        r#"DELETE FROM "resource-shares" WHERE "resourceId" = $1"#,
        r#"DELETE FROM "resource-share-links" WHERE "resourceId" = $1"#,
    ] {
        database
            .query(sql, &[Parameter::Text(&resource)])
            .await
            .unwrap();
    }
    outcome.unwrap();
}

struct Fixture {
    app: Router,
    default: Router,
    denied: Router,
    store: ShareStore,
    owner: Uuid,
    owner_token: String,
    member: Uuid,
    member_token: String,
    other_token: String,
    resource: String,
}

async fn exercise(fixture: Fixture) {
    let Fixture {
        app,
        default,
        denied,
        store,
        owner,
        owner_token,
        member,
        member_token,
        other_token,
        resource,
    } = fixture;
    let owner_token = owner_token.as_str();
    let member_token = member_token.as_str();
    let other_token = other_token.as_str();
    let kind = "rust-document";
    let resource_path = format!("{kind}/{resource}");
    let listing = format!("{SHARE}/{resource_path}");
    let role = format!("{listing}/role");
    let links = format!("{LINKS}/{resource_path}");
    let grant = |principal: &str, id: &str, role: &str, expiry: Value| {
        json!({
            "resourceType":kind,"resourceId":resource,"principalType":principal,"principalId":id,
            "role":role,"expiresAt":expiry,"grantedBy":Uuid::new_v4()
        })
    };

    let direct = grant("user", &member.to_string(), "commenter", Value::Null);
    assert_eq!(
        request(&default, "POST", SHARE, Some(owner_token), direct.clone())
            .await
            .0,
        404
    );
    assert_eq!(
        request(&denied, "POST", SHARE, Some(owner_token), direct.clone())
            .await
            .0,
        403
    );
    assert_eq!(
        request(&default, "GET", &listing, Some(owner_token), Value::Null)
            .await
            .0,
        403
    );
    assert_eq!(
        request(&app, "POST", SHARE, Some(other_token), direct.clone())
            .await
            .0,
        403
    );
    assert_eq!(request(&app, "GET", &role, None, Value::Null).await.0, 401);
    assert!(
        request(&app, "GET", &role, Some(member_token), Value::Null)
            .await
            .1["role"]
            .is_null()
    );
    let (left, right) = tokio::join!(
        request(&app, "POST", SHARE, Some(owner_token), direct.clone()),
        request(&app, "POST", SHARE, Some(owner_token), direct),
    );
    assert_eq!(left.0, 201);
    assert_eq!(right.0, 201);
    assert_eq!(left.1["id"], right.1["id"]);
    assert_eq!(left.1["grantedBy"], owner.to_string());
    assert_eq!(
        request(&app, "GET", &role, Some(member_token), Value::Null)
            .await
            .1["role"],
        "commenter"
    );
    let user_path = format!("{SHARE}/{}", left.1["id"].as_str().unwrap());

    assert_eq!(
        request(
            &app,
            "POST",
            SHARE,
            Some(owner_token),
            grant("public", "*", "viewer", Value::Null)
        )
        .await
        .0,
        201
    );
    let team = request(
        &app,
        "POST",
        SHARE,
        Some(owner_token),
        grant("team", "rust-team", "editor", Value::Null),
    )
    .await;
    assert_eq!(team.0, 201);
    assert_eq!(
        request(&app, "GET", &role, Some(member_token), Value::Null)
            .await
            .1["role"],
        "editor"
    );
    assert_eq!(
        request(&app, "GET", &role, Some(other_token), Value::Null)
            .await
            .1["role"],
        "viewer"
    );
    assert_eq!(store.list_for_user(member).await.unwrap().len(), 1);
    assert!(
        store
            .can_access((kind, &resource), Role::Viewer, None, &[])
            .await
            .unwrap()
    );
    let team_path = format!("{SHARE}/{}", team.1["id"].as_str().unwrap());
    let expired = json!(Utc::now() - Duration::minutes(1));
    assert_eq!(
        request(
            &app,
            "PATCH",
            &team_path,
            Some(owner_token),
            json!({"expiresAt":expired})
        )
        .await
        .0,
        200
    );
    assert_eq!(
        request(&app, "GET", &role, Some(member_token), Value::Null)
            .await
            .1["role"],
        "commenter"
    );
    let cleared = request(
        &app,
        "PATCH",
        &team_path,
        Some(owner_token),
        json!({"expiresAt":null}),
    )
    .await;
    assert_eq!(cleared.0, 200);
    assert!(cleared.1["expiresAt"].is_null());
    assert_eq!(
        request(&app, "DELETE", &user_path, Some(member_token), Value::Null)
            .await
            .0,
        403
    );
    assert_eq!(
        request(&app, "DELETE", &user_path, Some(owner_token), Value::Null)
            .await
            .0,
        204
    );
    assert!(store.list_for_user(member).await.unwrap().is_empty());
    let filtered = request(
        &app,
        "GET",
        &format!("{listing}?principalType=team&limit=1"),
        Some(owner_token),
        Value::Null,
    )
    .await;
    assert_eq!(filtered.1["total"], 1);
    assert_eq!(filtered.1["data"][0]["id"], team.1["id"]);
    let repeated = call(
        &app,
        "GET",
        &format!("{listing}?principalType=team&principalType=public&limit=1row&limit=5"),
        Some(owner_token),
        Value::Null,
    )
    .await;
    assert_eq!(repeated.0, 200);
    assert_eq!(repeated.1[header::CACHE_CONTROL], "no-store");
    assert_eq!(repeated.2["total"], 2);
    assert_eq!(repeated.2["limit"], 1);
    assert_eq!(repeated.2["data"].as_array().unwrap().len(), 1);
    assert_eq!(
        request(
            &app,
            "GET",
            &format!("{listing}?offset=9999999999999999"),
            Some(owner_token),
            Value::Null,
        )
        .await
        .1,
        json!({"data":[],"total":2,"limit":50,"offset":2147483647})
    );
    let own_role = call(&app, "GET", &role, Some(member_token), Value::Null).await;
    assert_eq!(own_role.1[header::CACHE_CONTROL], "no-store");
    assert_eq!(
        request(&app, "GET", &listing, Some(member_token), Value::Null)
            .await
            .0,
        403
    );

    let mint = |expiry: Value| json!({"resourceType":kind,"resourceId":resource,"role":"viewer","expiresAt":expiry});
    assert_eq!(
        request(&app, "POST", LINKS, Some(member_token), mint(Value::Null))
            .await
            .0,
        403
    );
    let (status, active) = request(&app, "POST", LINKS, Some(owner_token), mint(Value::Null)).await;
    assert_eq!(status, 201);
    let slug = active["slug"].as_str().unwrap();
    assert!(
        slug.len() == 32
            && slug
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    );
    let resolution = format!("{LINKS}/resolve/{slug}");
    let resolved = call(&app, "GET", &resolution, None, Value::Null).await;
    assert_eq!(resolved.0, 200);
    assert_eq!(resolved.1[header::CACHE_CONTROL], "no-store");
    assert!(resolved.2["slug"].as_str() == Some(slug));
    assert_eq!(resolved.2["role"], "viewer");
    assert_eq!(
        request(&app, "GET", &links, Some(member_token), Value::Null)
            .await
            .0,
        403
    );
    let listed = call(&app, "GET", &links, Some(owner_token), Value::Null).await;
    assert_eq!(listed.0, 200);
    assert_eq!(listed.1[header::CACHE_CONTROL], "no-store");
    assert_eq!(listed.2, json!({"data":[active]}));

    let old = request(&app, "POST", LINKS, Some(owner_token), mint(expired)).await;
    assert_eq!(old.0, 201);
    let expired_url = format!("{LINKS}/resolve/{}", old.1["slug"].as_str().unwrap());
    assert_eq!(
        request(&app, "GET", &expired_url, None, Value::Null)
            .await
            .0,
        404
    );
    assert_eq!(
        request(
            &app,
            "GET",
            &format!("{LINKS}/resolve/rust-unknown"),
            None,
            Value::Null
        )
        .await
        .0,
        404
    );

    let link_path = format!("{LINKS}/{}", active["id"].as_str().unwrap());
    assert_eq!(
        request(&app, "DELETE", &link_path, Some(member_token), Value::Null)
            .await
            .0,
        403
    );
    let revoked = request(&app, "DELETE", &link_path, Some(owner_token), Value::Null).await;
    assert_eq!(revoked.0, 200);
    assert!(revoked.1["revokedAt"].as_str().is_some());
    let twice = request(&app, "DELETE", &link_path, Some(owner_token), Value::Null).await;
    assert_eq!(twice.1["revokedAt"], revoked.1["revokedAt"]);
    assert_eq!(
        request(&app, "GET", &resolution, None, Value::Null).await.0,
        404
    );
    let throttled = call(&app, "GET", &resolution, None, Value::Null).await;
    assert_eq!(throttled.0, 429);
    assert_eq!(throttled.1[header::CACHE_CONTROL], "no-store");
}

#[tokio::test]
async fn share_management_cache_headers_validation_require_role_and_helpers_match_contract() {
    assert_eq!(
        SHARE_ROLES,
        [Role::Viewer, Role::Commenter, Role::Editor, Role::Owner]
    );
    assert_eq!(Role::Viewer.compare(Role::Editor), std::cmp::Ordering::Less);
    assert!(Role::Editor.satisfies(Role::Commenter));
    assert!(!Role::Viewer.satisfies(Role::Editor));

    let now = Utc::now();
    assert!(!is_expired(None, now));
    assert!(!is_expired(Some(now + Duration::minutes(5)), now));
    assert!(is_expired(Some(now), now));
    assert!(is_expired(Some(now - Duration::seconds(1)), now));

    let slug = generate_slug().unwrap();
    assert_eq!(slug.len(), 32);

    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let store = ShareStore::open(database.clone()).await.unwrap();
    let secret = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database, &secret, AuthConfig::default())
        .await
        .unwrap();
    let registry = Arc::new(Registry::default());
    let routes = ShareRoutes::new(store.clone(), auth.clone(), registry);
    let default = auth.router().merge(routes.router());
    let (owner, owner_token) = register(&default, "owner-hdr").await;
    let (member, _) = register(&default, "member-hdr").await;
    let resource = format!("rust-doc-{}", Uuid::new_v4().simple());
    let gated = routes.with_access_policy(Arc::new(Policy {
        owner,
        member,
        resource: resource.clone(),
    }));
    let app = auth
        .router()
        .merge(gated.router())
        .merge(gated.management_router());

    // Management write responses carry Cache-Control: no-store (matching TS create/update/createLink/revokeLink).
    let created = call(
        &app,
        "POST",
        SHARE,
        Some(&owner_token),
        json!({
            "resourceType": "rust-document",
            "resourceId": resource,
            "principalType": "user",
            "principalId": member.to_string(),
            "role": "commenter"
        }),
    )
    .await;
    assert_eq!(created.0, 201);
    assert_eq!(created.1[header::CACHE_CONTROL], "no-store");

    let share_id = created.2["id"].as_str().unwrap();
    let updated = call(
        &app,
        "PATCH",
        &format!("{SHARE}/{share_id}"),
        Some(&owner_token),
        json!({"role": "editor"}),
    )
    .await;
    assert_eq!(updated.0, 200);
    assert_eq!(updated.1[header::CACHE_CONTROL], "no-store");
    assert_eq!(updated.2["role"], "editor");

    let link = call(
        &app,
        "POST",
        LINKS,
        Some(&owner_token),
        json!({
            "resourceType": "rust-document",
            "resourceId": resource,
            "role": "viewer"
        }),
    )
    .await;
    assert_eq!(link.0, 201);
    assert_eq!(link.1[header::CACHE_CONTROL], "no-store");

    let link_id = link.2["id"].as_str().unwrap();
    let revoked_link = call(
        &app,
        "DELETE",
        &format!("{LINKS}/{link_id}"),
        Some(&owner_token),
        Value::Null,
    )
    .await;
    assert_eq!(revoked_link.0, 200);
    assert_eq!(revoked_link.1[header::CACHE_CONTROL], "no-store");

    // Validation errors: empty resourceId, invalid role, non-Z expiry -> 400 share.error.validationFailed.
    for invalid_payload in [
        json!({"resourceType": "rust-document", "resourceId": "", "principalType": "user", "principalId": "u", "role": "viewer"}),
        json!({"resourceType": "rust-document", "resourceId": resource, "principalType": "user", "principalId": "u", "role": "superadmin"}),
        json!({"resourceType": "rust-document", "resourceId": resource, "principalType": "user", "principalId": "u", "role": "viewer", "expiresAt": "2026-01-01T00:00:00+02:00"}),
    ] {
        let resp = request(&app, "POST", SHARE, Some(&owner_token), invalid_payload).await;
        assert_eq!(resp.0, 400);
        assert_eq!(resp.1["errorKey"], "share.error.validationFailed");
    }

    // require_role succeeds when role >= minimum and returns ShareError::Forbidden otherwise.
    assert_eq!(
        store
            .require_role(
                ("rust-document", &resource),
                Role::Editor,
                Some(member),
                &[]
            )
            .await
            .unwrap(),
        Role::Editor
    );
    assert!(matches!(
        store
            .require_role(("rust-document", &resource), Role::Owner, Some(member), &[])
            .await,
        Err(ShareError::Forbidden)
    ));

    // Direct store revoke by tuple removes access immediately.
    assert!(
        store
            .revoke(
                ("rust-document", &resource),
                Principal::User,
                &member.to_string(),
            )
            .await
            .unwrap()
    );
    assert!(matches!(
        store
            .require_role(
                ("rust-document", &resource),
                Role::Viewer,
                Some(member),
                &[]
            )
            .await,
        Err(ShareError::Forbidden)
    ));
    let regranted = store
        .grant(
            Some(owner),
            Grant {
                resource_type: "rust-document".into(),
                resource_id: resource.clone(),
                principal_type: Principal::User,
                principal_id: member.to_string(),
                role: Role::Viewer,
                expires_at: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(regranted.role, Role::Viewer);
}

async fn register(app: &Router, label: &str) -> (Uuid, String) {
    let name = format!("rust-share-{label}-{}", Uuid::new_v4().simple());
    let (status, response) = request(
        app,
        "POST",
        "/users",
        None,
        json!({"username":name,"password":Uuid::new_v4().to_string()}),
    )
    .await;
    assert_eq!(status, 201);
    (
        response["user"]["id"].as_str().unwrap().parse().unwrap(),
        response["accessToken"].as_str().unwrap().to_owned(),
    )
}

async fn request(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let (status, _, body) = call(app, method, path, token, body).await;
    (status, body)
}

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Value,
) -> (StatusCode, HeaderMap, Value) {
    let mut request = Request::builder().method(method).uri(path);
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let body = if body.is_null() {
        Body::empty()
    } else {
        request = request.header(header::CONTENT_TYPE, "application/json");
        Body::from(body.to_string())
    };
    let response = app
        .clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let (parts, body) = response.into_parts();
    let bytes = to_bytes(body, 1024 * 1024).await.unwrap();
    (
        parts.status,
        parts.headers,
        if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        },
    )
}
