use std::sync::Arc;

use async_trait::async_trait;
use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::State,
    http::{HeaderName, Request, StatusCode, request::Parts},
    middleware::from_fn_with_state,
    routing::get,
};
use molecule_api::bond::{Configure, Registry};
use molecule_api::i18n::{I18N, TranslateOptions, Translator, Values};
use molecule_api_multi_tenancy::{
    AccessError, Config, CreateTenant, TenancyClient, TenancyError, TenancyProvider, Tenant,
    TenantStatus, create_tenant, delete_tenant, get_provider, get_tenant, has_provider,
    list_tenants, run_with_tenant,
    schema::{
        AuthorizationUnavailable, AuthorizedTenantResolver, SchemaConfig, SchemaProvider,
        VerifiedTenant,
    },
    scoped_request, set_provider, set_tenant,
};
use serde_json::{Value, json};
use tower::ServiceExt;

struct Localized;

impl Translator for Localized {
    fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
        format!("rust-{key}")
    }
}

#[tokio::test]
async fn tenancy_core_scopes_routes_and_localizes_missing_provider_in_each_application() {
    let registry = Registry::default();
    let client = TenancyClient::new(&registry);
    assert!(!client.has_provider());
    assert!(registry.validate_bonds().is_err());
    assert_eq!(
        client.provider().err().unwrap().to_string(),
        "Multi-tenancy provider not configured. Bond one first using bond('multi-tenancy', provider)."
    );
    registry.bond(I18N, Arc::new(Localized));
    assert_eq!(
        client.provider().err().unwrap().to_string(),
        "rust-multiTenancy.error.noProvider"
    );
    let provider: Arc<dyn TenancyProvider> = Arc::new(SchemaProvider::default());
    client.set_provider(provider.clone()).unwrap();
    assert!(Arc::ptr_eq(&client.provider().unwrap(), &provider));
    assert!(client.has_provider());
    assert!(registry.validate_bonds().is_ok());
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(client.set_provider(provider.clone()).is_err());
    assert!(!TenancyClient::new(&Registry::default()).has_provider());

    let tenant = client.create(input("rust-tenant-core")).await.unwrap();
    assert_eq!(
        client.list().await.unwrap().as_slice(),
        std::slice::from_ref(&tenant)
    );
    assert_eq!(client.tenant().unwrap(), None);
    run_with_tenant(tenant.id.clone(), async {
        assert_eq!(
            client.tenant().unwrap().as_deref(),
            Some(tenant.id.as_str())
        );
        client.set_tenant("rust-context".into()).unwrap();
        assert_eq!(client.tenant().unwrap().as_deref(), Some("rust-context"));
    })
    .await;
    let app = client
        .scoped_router(
            Router::new()
                .route("/", get(show_scope))
                .with_state(provider),
        )
        .unwrap();
    assert_eq!(
        call(
            &app,
            Some(("x-tenant-id", &tenant.id)),
            Some(VerifiedTenant(tenant.id.clone()))
        )
        .await,
        (StatusCode::OK, json!(tenant.id))
    );
    assert_eq!(client.tenant().unwrap(), None);
    client.delete(&tenant.id).await.unwrap();
    assert!(client.list().await.unwrap().is_empty());

    let config = json!({"defaultTenantId":"rust-public","strictMode":true});
    assert_eq!(
        serde_json::to_value(serde_json::from_value::<Config>(config.clone()).unwrap()).unwrap(),
        config
    );
    assert!(
        serde_json::from_value::<Config>(json!({}))
            .unwrap()
            .strict_mode
    );
    let tenant = json!({"id":"rust-known","name":"Rust Tenant","status":"active","metadata":{"plan":"free"},
        "createdAt":"2026-12-01T00:00:00.000Z","updatedAt":"2026-12-08T07:30:00.120Z"});
    assert_eq!(
        serde_json::to_value(serde_json::from_value::<Tenant>(tenant.clone()).unwrap()).unwrap(),
        tenant
    );
}

#[tokio::test]
async fn tenancy_bond_delegates_lifecycle_and_isolates_nested_scopes() {
    let registry = Registry::default();
    assert!(!has_provider(&registry));
    assert!(get_tenant(&registry).is_err());
    assert!(matches!(
        set_tenant(&registry, "rust-outside".into()),
        Err(AccessError::Missing(_))
    ));
    assert!(matches!(
        list_tenants(&registry).await,
        Err(AccessError::Missing(_))
    ));
    let concrete = Arc::new(SchemaProvider::default());
    let provider: Arc<dyn TenancyProvider> = concrete.clone();
    set_provider(&registry, provider.clone());
    assert!(Arc::ptr_eq(&get_provider(&registry).unwrap(), &provider));
    assert!(has_provider(&registry));
    assert_eq!(get_tenant(&registry).unwrap(), None);
    assert!(matches!(
        set_tenant(&registry, "rust-outside".into()),
        Err(AccessError::Tenancy(TenancyError::OutsideScope))
    ));
    assert!(list_tenants(&registry).await.unwrap().is_empty());

    let mut tenant = input("rust-primary");
    tenant.metadata = Some(serde_json::from_value(json!({"plan":"starter"})).unwrap());
    let first = create_tenant(&registry, tenant).await.unwrap();
    let second = create_tenant(&registry, input("rust-other")).await.unwrap();
    assert_ne!(first.id, second.id);
    assert_eq!(first.status, TenantStatus::Active);
    assert_eq!(first.created_at, first.updated_at);
    assert_eq!(json!(first.metadata), json!({"plan":"starter"}));
    assert_eq!(
        list_tenants(&registry).await.unwrap(),
        [first.clone(), second.clone()]
    );
    run_with_tenant(first.id.clone(), async {
        run_with_tenant(second.id.clone(), async {
            assert_eq!(get_tenant(&registry).unwrap(), Some(second.id.clone()));
            set_tenant(&registry, "rust-temporary".into()).unwrap();
            assert_eq!(
                get_tenant(&registry).unwrap().as_deref(),
                Some("rust-temporary")
            );
            assert_eq!(
                tokio::spawn(async move { provider.get_tenant() })
                    .await
                    .unwrap(),
                None
            );
        })
        .await;
        assert_eq!(get_tenant(&registry).unwrap(), Some(first.id.clone()));
        delete_tenant(&registry, &second.id).await.unwrap();
        assert_eq!(get_tenant(&registry).unwrap(), Some(first.id.clone()));
        delete_tenant(&registry, &first.id).await.unwrap();
        assert_eq!(get_tenant(&registry).unwrap(), None);
    })
    .await;
    assert_eq!(concrete.get_tenant(), None);
    assert!(matches!(
        delete_tenant(&registry, &first.id).await,
        Err(AccessError::Tenancy(TenancyError::NotFound(id))) if id == first.id
    ));
    assert!(list_tenants(&registry).await.unwrap().is_empty());
}

#[tokio::test]
async fn schema_middleware_authorizes_before_lookup_and_keeps_concurrent_requests_isolated() {
    let closed = Arc::new(SchemaProvider::default());
    assert_eq!(
        call::<Membership>(&app(closed.clone()), None, None).await,
        (
            StatusCode::BAD_REQUEST,
            json!({"error":"Missing required header: x-tenant-id"})
        )
    );
    let first = closed.create_tenant(input("rust-tenant-a")).await.unwrap();
    assert_eq!(
        call::<Membership>(&app(closed.clone()), Some(("x-tenant-id", &first.id)), None).await,
        (
            StatusCode::FORBIDDEN,
            json!({"error":"Tenant header 'x-tenant-id' cannot be honored: no tenant authorization is configured."})
        )
    );
    assert_eq!(
        call(
            &app(closed.clone()),
            Some(("x-tenant-id", &first.id)),
            Some(VerifiedTenant(first.id.clone()))
        )
        .await,
        (StatusCode::OK, json!(first.id))
    );
    assert_eq!(closed.get_tenant(), None);

    let checked = Arc::new(SchemaProvider::new(SchemaConfig {
        tenant_header: HeaderName::from_static("x-company-id"),
        default_tenant_id: Some("rust-public".into()),
        authorized_tenants: Some(Arc::new(Resolve)),
    }));
    let first = checked.create_tenant(input("rust-tenant-b")).await.unwrap();
    let second = checked.create_tenant(input("rust-tenant-c")).await.unwrap();
    let app = app(checked.clone());
    assert_eq!(
        call::<Membership>(&app, None, None).await,
        (StatusCode::OK, json!("rust-public"))
    );
    let (left, right) = tokio::join!(
        call(
            &app,
            Some(("x-company-id", &first.id)),
            Some(Membership::Allows(first.id.clone()))
        ),
        call(
            &app,
            Some(("x-company-id", &second.id)),
            Some(Membership::Allows(second.id.clone()))
        ),
    );
    assert_eq!(left, (StatusCode::OK, json!(first.id)));
    assert_eq!(right, (StatusCode::OK, json!(second.id)));
    assert_eq!(checked.get_tenant(), None);
    assert_rejected(
        &app,
        &second.id,
        None,
        StatusCode::FORBIDDEN,
        "Not authorized for tenant",
    )
    .await;
    assert_rejected(
        &app,
        "rust-unknown",
        None,
        StatusCode::FORBIDDEN,
        "Not authorized for tenant",
    )
    .await;
    assert_rejected(
        &app,
        "rust-unknown",
        Some(Membership::Allows("rust-unknown".into())),
        StatusCode::NOT_FOUND,
        "Tenant not found",
    )
    .await;
    let failed = call(
        &app,
        Some(("x-company-id", &first.id)),
        Some(Membership::Failed),
    )
    .await;
    assert_eq!(
        failed,
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error":"Tenant authorization failed"})
        )
    );
    checked
        .set_status(&first.id, TenantStatus::Suspended)
        .unwrap();
    assert_rejected(
        &app,
        &first.id,
        Some(Membership::Allows(first.id.clone())),
        StatusCode::FORBIDDEN,
        "Tenant is not active",
    )
    .await;
    assert_eq!(checked.get_tenant(), None);
}

async fn assert_rejected(
    app: &Router,
    id: &str,
    membership: Option<Membership>,
    status: StatusCode,
    message: &str,
) {
    assert_eq!(
        call(app, Some(("x-company-id", id)), membership).await,
        (status, json!({"error":format!("{message}: {id}")}))
    );
}

fn input(name: &str) -> CreateTenant {
    CreateTenant {
        name: name.into(),
        metadata: None,
    }
}

#[derive(Clone)]
enum Membership {
    Allows(String),
    Failed,
}

struct Resolve;

#[async_trait]
impl AuthorizedTenantResolver for Resolve {
    async fn authorized_tenants(
        &self,
        request: &Parts,
    ) -> Result<Vec<String>, AuthorizationUnavailable> {
        tokio::task::yield_now().await;
        match request.extensions.get::<Membership>() {
            Some(Membership::Allows(id)) => Ok(vec![id.clone()]),
            Some(Membership::Failed) => Err(AuthorizationUnavailable),
            None => Ok(Vec::new()),
        }
    }
}

fn app(provider: Arc<dyn TenancyProvider>) -> Router {
    Router::new()
        .route("/", get(show_scope))
        .route_layer(from_fn_with_state(provider.clone(), scoped_request))
        .with_state(provider)
}

async fn show_scope(State(provider): State<Arc<dyn TenancyProvider>>) -> Json<Value> {
    let before = provider.get_tenant();
    tokio::task::yield_now().await;
    let after = provider.get_tenant();
    assert_eq!(before, after);
    Json(json!(after))
}

async fn call<Principal: Clone + Send + Sync + 'static>(
    app: &Router,
    header: Option<(&str, &str)>,
    principal: Option<Principal>,
) -> (StatusCode, Value) {
    let mut request = Request::builder();
    if let Some((name, id)) = header {
        request = request.header(name, id);
    }
    let mut request = request.body(Body::empty()).unwrap();
    if let Some(principal) = principal {
        request.extensions_mut().insert(principal);
    }
    let response = app.clone().oneshot(request).await.unwrap();
    let (head, body) = response.into_parts();
    let body = to_bytes(body, 1024).await.unwrap();
    (head.status, serde_json::from_slice(&body).unwrap())
}

#[tokio::test]
async fn schema_middleware_unauthorized_opt_in_statuses_header_edges_and_isolation() {
    use axum::http::HeaderValue;
    use molecule_api_multi_tenancy::scoped_router;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    // AuthorizationUnavailable implements Display + std::error::Error.
    let auth_err: &dyn std::error::Error = &AuthorizationUnavailable;
    assert_eq!(auth_err.to_string(), "Tenant authorization failed");

    // OutsideScope Display carries request-scope guidance.
    assert!(
        TenancyError::OutsideScope
            .to_string()
            .contains("request-scoped")
    );

    // Explicit allow_unauthorized_tenant_header opt-in honors raw header, still checks existence & Active status.
    let open = Arc::new(SchemaProvider::default().with_unauthorized_header_allowed(true));
    let active = open.create_tenant(input("rust-open-active")).await.unwrap();
    let pending = open
        .create_tenant(input("rust-open-pending"))
        .await
        .unwrap();
    let deleted = open
        .create_tenant(input("rust-open-deleted"))
        .await
        .unwrap();
    open.set_status(&pending.id, TenantStatus::Pending).unwrap();
    open.set_status(&deleted.id, TenantStatus::Deleted).unwrap();
    assert!(matches!(
        open.set_status("missing-tenant", TenantStatus::Suspended),
        Err(TenancyError::NotFound(id)) if id == "missing-tenant"
    ));

    // Tenant with metadata: None omits "metadata" from serialized JSON.
    assert!(
        serde_json::to_value(&active)
            .unwrap()
            .get("metadata")
            .is_none()
    );

    // Free-function scoped_router wires the bonded provider.
    let registry = Registry::default();
    set_provider(&registry, open.clone());
    let router = scoped_router(
        &registry,
        Router::new()
            .route("/", get(show_scope))
            .with_state(open.clone() as Arc<dyn TenancyProvider>),
    )
    .unwrap();

    // Real loopback TCP check against axum::serve.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let serve_router = router.clone();
    let server = tokio::spawn(async move { axum::serve(listener, serve_router).await.unwrap() });
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    let raw_req = format!(
        "GET / HTTP/1.1\r\nHost: {addr}\r\nX-Tenant-Id: {}\r\nConnection: close\r\n\r\n",
        active.id
    );
    stream.write_all(raw_req.as_bytes()).await.unwrap();
    let mut raw_resp = String::new();
    stream.read_to_string(&mut raw_resp).await.unwrap();
    assert!(raw_resp.starts_with("HTTP/1.1 200 OK"));
    assert!(raw_resp.contains(&format!("\"{}\"", active.id)));
    server.abort();

    // Non-active statuses (Pending and Deleted) rejected with 403; unknown rejected with 404.
    for (id, status, expected_msg) in [
        (
            pending.id.as_str(),
            StatusCode::FORBIDDEN,
            format!("Tenant is not active: {}", pending.id),
        ),
        (
            deleted.id.as_str(),
            StatusCode::FORBIDDEN,
            format!("Tenant is not active: {}", deleted.id),
        ),
        (
            "no-such-tenant",
            StatusCode::NOT_FOUND,
            "Tenant not found: no-such-tenant".to_owned(),
        ),
    ] {
        assert_eq!(
            call::<VerifiedTenant>(&router, Some(("x-tenant-id", id)), None).await,
            (status, json!({"error": expected_msg}))
        );
    }

    // Duplicate headers: first value wins.
    let dup_req = Request::builder()
        .header("x-tenant-id", &active.id)
        .header("x-tenant-id", &pending.id)
        .body(Body::empty())
        .unwrap();
    let dup_resp = router.clone().oneshot(dup_req).await.unwrap();
    assert_eq!(dup_resp.status(), StatusCode::OK);

    // Non-UTF8 header -> 400 Invalid tenant header.
    let bad_utf8 = Request::builder()
        .header("x-tenant-id", HeaderValue::from_bytes(b"\xff\xfe").unwrap())
        .body(Body::empty())
        .unwrap();
    let bad_resp = router.clone().oneshot(bad_utf8).await.unwrap();
    assert_eq!(bad_resp.status(), StatusCode::BAD_REQUEST);
    let bad_body: Value =
        serde_json::from_slice(&to_bytes(bad_resp.into_body(), 1024).await.unwrap()).unwrap();
    assert_eq!(
        bad_body,
        json!({"error": "Invalid tenant header: x-tenant-id"})
    );

    // Empty header with empty default_tenant_id returns 400; with non-empty default falls back.
    let empty_default = Arc::new(SchemaProvider::new(SchemaConfig {
        default_tenant_id: Some(String::new()),
        ..SchemaConfig::default()
    }));
    assert_eq!(
        call::<VerifiedTenant>(&app(empty_default), Some(("x-tenant-id", "")), None).await,
        (
            StatusCode::BAD_REQUEST,
            json!({"error": "Missing required header: x-tenant-id"})
        )
    );
    let with_default = Arc::new(SchemaProvider::new(SchemaConfig {
        default_tenant_id: Some("fallback-tenant".into()),
        ..SchemaConfig::default()
    }));
    assert_eq!(
        call::<VerifiedTenant>(&app(with_default), Some(("x-tenant-id", "")), None).await,
        (StatusCode::OK, json!("fallback-tenant"))
    );

    // VerifiedTenant mismatch rejected with 403; second SchemaProvider catalog is isolated.
    let strict = Arc::new(SchemaProvider::default());
    let tenant = strict.create_tenant(input("rust-strict")).await.unwrap();
    assert_eq!(
        call(
            &app(strict.clone()),
            Some(("x-tenant-id", &tenant.id)),
            Some(VerifiedTenant("other-tenant".into()))
        )
        .await,
        (
            StatusCode::FORBIDDEN,
            json!({"error": format!("Not authorized for tenant: {}", tenant.id)})
        )
    );
    assert!(
        open.list_tenants()
            .await
            .unwrap()
            .iter()
            .all(|t| t.id != tenant.id)
    );
}
