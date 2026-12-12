use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use molecule_api::{
    bond::Registry,
    database::{Cell, Database, Parameter, SqlDialect},
    i18n::{I18N, TranslateOptions, Translator, Values},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_feature_flag_resource::{FeatureFlagResource, FeatureFlags, Flag, Rule};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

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

async fn validation_contract(app: &Router, token: Option<&str>, path: &str, rules: &str) {
    let issue = |field, code, message| json!({"field":field,"code":code,"message":message});
    let cases = [
        (
            "POST",
            "/flags",
            json!({
                "project_id":"bad","key":"","name":7,"description":null,"flag_type":"text",
                "rollout_percentage":100.5,"is_enabled":"x","environment":""
            }),
            vec![
                issue("project_id", "invalid_format", "Invalid UUID"),
                issue(
                    "key",
                    "too_small",
                    "Too small: expected string to have >=1 characters",
                ),
                issue(
                    "key",
                    "invalid_format",
                    "Invalid string: must match pattern /^[a-zA-Z0-9_.-]+$/",
                ),
                issue(
                    "name",
                    "invalid_type",
                    "Invalid input: expected string, received number",
                ),
                issue(
                    "description",
                    "invalid_type",
                    "Invalid input: expected string, received null",
                ),
                issue(
                    "flag_type",
                    "invalid_value",
                    "Invalid option: expected one of \"boolean\"|\"multivariate\"|\"string\"|\"number\"",
                ),
                issue(
                    "rollout_percentage",
                    "invalid_type",
                    "Invalid input: expected int, received number",
                ),
                issue(
                    "is_enabled",
                    "invalid_type",
                    "Invalid input: expected boolean, received string",
                ),
                issue(
                    "environment",
                    "too_small",
                    "Too small: expected string to have >=1 characters",
                ),
            ],
        ),
        (
            "PUT",
            path,
            json!({"name":null,"rollout_percentage":-1,"state":"paused"}),
            vec![
                issue(
                    "name",
                    "invalid_type",
                    "Invalid input: expected string, received null",
                ),
                issue(
                    "rollout_percentage",
                    "too_small",
                    "Too small: expected number to be >=0",
                ),
                issue(
                    "state",
                    "invalid_value",
                    "Invalid option: expected one of \"on\"|\"off\"|\"killed\"|\"scheduled\"",
                ),
            ],
        ),
        (
            "GET",
            "/flags?page=1&page=2&limit=201&project_id=bad&project_id=bad&environment=&state=pause",
            Value::Null,
            vec![
                issue(
                    "page",
                    "invalid_type",
                    "Invalid input: expected number, received NaN",
                ),
                issue("limit", "too_big", "Too big: expected number to be <=200"),
                issue(
                    "project_id",
                    "invalid_type",
                    "Invalid input: expected string, received array",
                ),
                issue(
                    "environment",
                    "too_small",
                    "Too small: expected string to have >=1 characters",
                ),
                issue(
                    "state",
                    "invalid_value",
                    "Invalid option: expected one of \"on\"|\"off\"|\"killed\"|\"scheduled\"",
                ),
            ],
        ),
        (
            "POST",
            rules,
            json!({"attribute":"","operator":8,"priority":10001,"description":null}),
            vec![
                issue(
                    "attribute",
                    "too_small",
                    "Too small: expected string to have >=1 characters",
                ),
                issue(
                    "operator",
                    "invalid_type",
                    "Invalid input: expected string, received number",
                ),
                issue(
                    "priority",
                    "too_big",
                    "Too big: expected number to be <=10000",
                ),
                issue(
                    "description",
                    "invalid_type",
                    "Invalid input: expected string, received null",
                ),
            ],
        ),
    ];
    for (method, route, body, errors) in cases {
        assert_eq!(
            request(app, method, route, token, body).await,
            (
                StatusCode::BAD_REQUEST,
                json!({"error":"Validation failed","errors":errors})
            )
        );
    }
}

struct TestTranslations;

impl Translator for TestTranslations {
    fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
        format!("rust-test-locale {key}")
    }
}

async fn flag_resource_contract(database: Arc<dyn Database>) {
    let key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let registry = Arc::new(Registry::default());
    let resource =
        FeatureFlagResource::with_registry(database.clone(), auth.clone(), registry.clone())
            .await
            .unwrap();
    let app = auth.router().nest("/flags", resource.router());
    let (owner, token) = account(&app).await;
    let (stranger, stranger_token) = account(&app).await;
    let token = Some(token.as_str());
    let stranger_token = Some(stranger_token.as_str());
    let name = format!("rust-{}", Uuid::new_v4());
    let display_name = format!("rust-{}", "💚".repeat(250));
    let flag = json!({"key":name,"name":display_name,"user_id":stranger});

    assert_eq!(
        request(&app, "POST", "/flags", None, flag.clone()).await,
        (StatusCode::UNAUTHORIZED, json!({"error":"Unauthorized."}))
    );
    let (status, invalid) = request(
        &app,
        "POST",
        "/flags",
        token,
        json!({"key":"space not allowed","name":"Rust feature flag"}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(invalid["errors"][0]["field"], "key");
    assert_eq!(
        request(
            &app,
            "POST",
            "/flags",
            token,
            json!({"key":name,"name":format!("{display_name}💚")}),
        )
        .await,
        (
            StatusCode::BAD_REQUEST,
            json!({"error":"Validation failed","errors":[{
                "field":"name","code":"too_big","message":"Too big: expected string to have <=255 characters"
            }]})
        )
    );
    let (status, created) = request(&app, "POST", "/flags", token, flag.clone()).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(created["name"], display_name);
    assert_eq!(created["user_id"], owner.to_string());
    assert_eq!(created["project_id"], Value::Null);
    assert_eq!(created["description"], Value::Null);
    assert_eq!(created["flag_type"], "boolean");
    assert_eq!(created["rollout_percentage"], 0);
    assert_eq!(created["default_value"], false);
    assert_eq!(created["is_enabled"], false);
    assert_eq!(created["environment"], "production");
    assert_eq!(created["state"], "off");
    assert_eq!(created["stale_days"], 30);
    assert!(created["created_at"].as_str().unwrap().ends_with('Z'));
    let id = Uuid::parse_str(created["id"].as_str().unwrap()).unwrap();
    let path = format!("/flags/{id}");
    let rules = format!("{path}/rules");
    validation_contract(&app, token, &path, &rules).await;
    let (status, _) = request(&app, "POST", "/flags", token, flag.clone()).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    let (status, outsider_flag) = request(&app, "POST", "/flags", stranger_token, flag).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(outsider_flag["user_id"], stranger.to_string());
    let project = Uuid::new_v4();
    let scoped = request(&app, "POST", "/flags", token, json!({"key":name,"name":"Rust project flag","project_id":project,"flag_type":"number","default_value":17.5})).await;
    assert_eq!(scoped.0, StatusCode::CREATED);
    assert_eq!(scoped.1["default_value"], 17.5);
    let filtered = request(
        &app,
        "GET",
        &format!("/flags?project_id={project}&limit=0x1&page=0b1"),
        token,
        Value::Null,
    )
    .await;
    assert_eq!(
        filtered,
        (
            StatusCode::OK,
            json!({"data":[scoped.1],"total":1,"page":1,"limit":1})
        )
    );
    for (limit, code, message) in [
        ("201", "too_big", "Too big: expected number to be <=200"),
        ("0", "too_small", "Too small: expected number to be >=1"),
        (
            "1.5",
            "invalid_type",
            "Invalid input: expected int, received number",
        ),
        (
            "x",
            "invalid_type",
            "Invalid input: expected number, received NaN",
        ),
        (
            "Infinity",
            "invalid_type",
            "Invalid input: expected number, received Infinity",
        ),
    ] {
        assert_eq!(
            request(
                &app,
                "GET",
                &format!("/flags?limit={limit}"),
                token,
                Value::Null
            )
            .await,
            (
                StatusCode::BAD_REQUEST,
                json!({"error":"Validation failed","errors":[{"field":"limit","code":code,"message":message}]})
            )
        );
    }

    let missing = (StatusCode::NOT_FOUND, json!({"error":"Flag not found"}));
    assert_eq!(
        request(&app, "GET", &path, stranger_token, Value::Null).await,
        missing
    );
    assert_eq!(
        request(
            &app,
            "PUT",
            &path,
            stranger_token,
            json!({"state":"killed"})
        )
        .await,
        missing
    );
    assert_eq!(
        request(&app, "DELETE", &path, stranger_token, Value::Null).await,
        missing
    );
    assert_eq!(
        request(&app, "GET", &rules, stranger_token, Value::Null).await,
        missing
    );
    assert_eq!(
        request(
            &app,
            "POST",
            &rules,
            stranger_token,
            json!({"attribute":"plan","operator":"eq"})
        )
        .await,
        missing
    );
    let patch = json!({"state":"on","is_enabled":true,"default_value":null,"rollout_percentage":80.0,"user_id":stranger,"name":"Rust updated name"});
    let (status, updated) = request(&app, "PUT", &path, token, patch).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["user_id"], owner.to_string());
    assert_eq!(updated["state"], "on");
    assert_eq!(updated["is_enabled"], true);
    assert_eq!(updated["rollout_percentage"], 80);
    assert_eq!(updated["default_value"], Value::Null);
    assert_eq!(updated["updated_at"], created["updated_at"]);
    assert_eq!(
        request(&app, "GET", &path, token, Value::Null).await.1,
        updated
    );
    database
        .query(
            "UPDATE feature_flags SET created_at = '2026-01-01 12:34:56' WHERE id = $1",
            &[Parameter::Uuid(id)],
        )
        .await
        .unwrap();
    let (_, existing) = request(&app, "GET", &path, token, Value::Null).await;
    assert_eq!(existing["created_at"], "2026-01-01T12:34:56.000Z");

    let a = request(&app, "POST", &rules, token, json!({"attribute":"plan","operator":"eq","value":"rust-paid","serve_value":{"enabled":true}})).await;
    let b = request(
        &app,
        "POST",
        &rules,
        token,
        json!({"attribute":"rank","operator":"gt","value":17.5,"priority":9}),
    )
    .await;
    assert_eq!(a.0, StatusCode::CREATED);
    assert_eq!(b.0, StatusCode::CREATED);
    assert_eq!(a.1["flag_id"], id.to_string());
    assert_eq!(a.1["priority"], 100);
    assert_eq!(b.1["value"], 17.5);
    assert_eq!(
        request(&app, "GET", &rules, token, Value::Null).await.1,
        json!([b.1, a.1])
    );
    let rule_id = a.1["id"].as_str().unwrap();
    let wrong = scoped.1["id"].as_str().unwrap();
    assert_eq!(
        request(
            &app,
            "DELETE",
            &format!("/flags/{wrong}/rules/{rule_id}"),
            token,
            Value::Null
        )
        .await,
        (StatusCode::NOT_FOUND, json!({"error":"Rule not found"}))
    );
    assert_eq!(
        request(
            &app,
            "DELETE",
            &format!("{rules}/{rule_id}"),
            token,
            Value::Null
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        request(&app, "DELETE", &path, token, Value::Null).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        request(&app, "GET", &path, token, Value::Null).await,
        missing
    );
    let leftovers = database
        .query(
            "SELECT COUNT(*) AS count FROM feature_flag_targeting_rules WHERE flag_id = $1",
            &[Parameter::Uuid(id)],
        )
        .await
        .unwrap();
    assert_eq!(leftovers.rows[0]["count"], Cell::Integer(0));
    registry.bond(I18N, Arc::new(TestTranslations));
    let invalid_flag = "/flags/rust-invalid-id";
    let missing_rule = format!("{rules}/{}", Uuid::new_v4());
    for (method, route, token, status, key) in [
        (
            "GET",
            "/flags",
            None,
            StatusCode::UNAUTHORIZED,
            "resource.error.unauthorized",
        ),
        (
            "GET",
            invalid_flag,
            token,
            StatusCode::NOT_FOUND,
            "flag.notFound",
        ),
        (
            "GET",
            path.as_str(),
            stranger_token,
            StatusCode::NOT_FOUND,
            "flag.notFound",
        ),
        (
            "DELETE",
            missing_rule.as_str(),
            token,
            StatusCode::NOT_FOUND,
            "rule.notFound",
        ),
    ] {
        assert_eq!(
            request(&app, method, route, token, Value::Null).await,
            (status, json!({"error":format!("rust-test-locale {key}")}))
        );
    }
    for user in [owner, stranger] {
        database
            .query(
                "DELETE FROM feature_flags WHERE user_id = $1",
                &[Parameter::Uuid(user)],
            )
            .await
            .unwrap();
        database
            .query(
                "DELETE FROM users WHERE id = $1",
                &[Parameter::Text(&user.to_string())],
            )
            .await
            .unwrap();
    }
    schema_defaults_contract(&database).await;
    database.close().await;
}

async fn schema_defaults_contract(database: &Arc<dyn Database>) {
    // A second application starting against the same store can install it again.
    let (left, right) = tokio::join!(
        FeatureFlags::open(database.clone()),
        FeatureFlags::open(database.clone()),
    );
    let store = left.unwrap();
    right.unwrap();
    let owner = Uuid::new_v4();
    let key = format!("rust-{}", Uuid::new_v4());
    let flag = database
        .query(
            "INSERT INTO feature_flags (user_id, key, name) VALUES ($1, $2, $2) RETURNING id",
            &[Parameter::Uuid(owner), Parameter::Text(&key)],
        )
        .await
        .unwrap();
    let Cell::Text(id) = &flag.rows[0]["id"] else {
        panic!("generated flag ID is a UUID string");
    };
    let id = Uuid::parse_str(id).unwrap();
    assert_eq!(id.get_version_num(), 4);
    let flag = store.get(owner, id).await.unwrap().unwrap();
    let value = serde_json::to_value(&flag).unwrap();
    assert_eq!(value["state"], "off");
    assert_eq!(value["flag_type"], "boolean");
    assert_eq!(value["environment"], "production");
    assert_eq!(value["rollout_percentage"], 0);
    assert_eq!(value["is_enabled"], false);
    assert_eq!(value["stale_days"], 30);
    let Flag {
        created_at,
        updated_at,
        ..
    } = flag;
    assert_eq!(created_at, updated_at);
    assert!(created_at.ends_with('Z'));
    database
        .query(
            "INSERT INTO feature_flag_targeting_rules (flag_id, attribute, operator) \
             VALUES ($1, 'rust-plan', 'eq')",
            &[Parameter::Uuid(id)],
        )
        .await
        .unwrap();
    let rules = store.list_rules(owner, id).await.unwrap().unwrap();
    let [
        Rule {
            id: rule_id,
            priority,
            created_at,
            ..
        },
    ] = rules.as_slice()
    else {
        panic!("one rule produced by the shared schema");
    };
    assert_eq!(rule_id.get_version_num(), 4);
    assert_eq!(*priority, 100);
    assert!(created_at.ends_with('Z'));
    if database.sql_dialect() == SqlDialect::Sqlite {
        database
            .query(
                "UPDATE feature_flags SET default_value = $1 WHERE id = $2",
                &[Parameter::Text("rust-legacy-flag"), Parameter::Uuid(id)],
            )
            .await
            .unwrap();
        database
            .query(
                "UPDATE feature_flag_targeting_rules SET value = $1, serve_value = $2 WHERE id = $3",
                &[
                    Parameter::Text("rust-legacy-rule"),
                    Parameter::Text(r#"{"enabled":true}"#),
                    Parameter::Uuid(*rule_id),
                ],
            )
            .await
            .unwrap();
        let flag = store.get(owner, id).await.unwrap().unwrap();
        assert_eq!(flag.default_value, json!("rust-legacy-flag"));
        let rules = store.list_rules(owner, id).await.unwrap().unwrap();
        assert_eq!(rules[0].value, json!("rust-legacy-rule"));
        assert_eq!(rules[0].serve_value, json!({"enabled":true}));
    }
    assert!(store.delete(owner, id).await.unwrap());
}

#[tokio::test]
async fn sqlite_flag_resource_owner_rules_and_wire_contract() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    flag_resource_contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_flag_resource_owner_rules_and_wire_contract() {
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
    flag_resource_contract(Arc::new(database)).await;
}

#[tokio::test]
async fn sqlite_flag_resource_filters_pagination_noop_patch_and_rule_idor() {
    use molecule_api_feature_flag_resource::{FLAG_STATES, FLAG_TYPES, FlagState, FlagType};

    assert_eq!(
        FLAG_TYPES.map(FlagType::as_str),
        ["boolean", "multivariate", "string", "number"]
    );
    assert_eq!(
        FLAG_STATES.map(FlagState::as_str),
        ["on", "off", "killed", "scheduled"]
    );

    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let resource = FeatureFlagResource::new(database.clone(), auth.clone())
        .await
        .unwrap();
    let app = auth.router().nest("/flags", resource.router());
    let (_, owner_token) = account(&app).await;
    let (_, stranger_token) = account(&app).await;
    let owner_token = Some(owner_token.as_str());
    let stranger_token = Some(stranger_token.as_str());

    // Create flags across environments, types, and non-boolean default values (0, "", object).
    let (s1, f1) = request(
        &app,
        "POST",
        "/flags",
        owner_token,
        json!({
            "key": "flag.alpha",
            "name": "Alpha",
            "description": "staging multi",
            "flag_type": "multivariate",
            "default_value": "control",
            "rollout_percentage": 25,
            "is_enabled": true,
            "environment": "staging",
            "stale_days": 7
        }),
    )
    .await;
    assert_eq!(s1, StatusCode::CREATED);
    assert_eq!(f1["flag_type"], "multivariate");
    assert_eq!(f1["default_value"], "control");
    assert_eq!(f1["rollout_percentage"], 25);
    assert_eq!(f1["is_enabled"], true);
    assert_eq!(f1["environment"], "staging");
    assert_eq!(f1["stale_days"], 7);
    assert_eq!(f1["state"], "off");

    let (s2, f2) = request(
        &app,
        "POST",
        "/flags",
        owner_token,
        json!({
            "key": "flag-zero",
            "name": "Zero",
            "flag_type": "number",
            "default_value": 0,
            "environment": "production",
            "stale_days": 0
        }),
    )
    .await;
    assert_eq!(s2, StatusCode::CREATED);
    assert_eq!(f2["default_value"], 0);
    assert_eq!(f2["stale_days"], 0);

    let (s3, f3) = request(
        &app,
        "POST",
        "/flags",
        owner_token,
        json!({
            "key": "flag_empty_str",
            "name": "Empty Default",
            "flag_type": "string",
            "default_value": "",
            "environment": "staging"
        }),
    )
    .await;
    assert_eq!(s3, StatusCode::CREATED);
    assert_eq!(f3["default_value"], "");

    // Transition f1 to state="on" and verify environment + state filters and pagination.
    let f1_id = f1["id"].as_str().unwrap();
    let (st, f1_on) = request(
        &app,
        "PUT",
        &format!("/flags/{f1_id}"),
        owner_token,
        json!({"state": "on"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(f1_on["state"], "on");

    // Empty patch is a no-op returning the current flag for owner, 404 for stranger.
    let (st_noop, noop_body) = request(
        &app,
        "PUT",
        &format!("/flags/{f1_id}"),
        owner_token,
        json!({}),
    )
    .await;
    assert_eq!(st_noop, StatusCode::OK);
    assert_eq!(noop_body, f1_on);
    assert_eq!(
        request(
            &app,
            "PUT",
            &format!("/flags/{f1_id}"),
            stranger_token,
            json!({}),
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );

    // Filter by environment=staging (2 flags), environment=staging&state=on (1 flag), and paginate page=2&limit=1.
    let (st_env, env_page) = request(
        &app,
        "GET",
        "/flags?environment=staging",
        owner_token,
        Value::Null,
    )
    .await;
    assert_eq!(st_env, StatusCode::OK);
    assert_eq!(env_page["total"], 2);
    assert_eq!(env_page["data"].as_array().unwrap().len(), 2);

    let (st_both, both_page) = request(
        &app,
        "GET",
        "/flags?environment=staging&state=on",
        owner_token,
        Value::Null,
    )
    .await;
    assert_eq!(st_both, StatusCode::OK);
    assert_eq!(both_page["total"], 1);
    assert_eq!(both_page["data"][0]["id"], f1_id);

    let (st_p2, page2) = request(
        &app,
        "GET",
        "/flags?page=2&limit=1",
        owner_token,
        Value::Null,
    )
    .await;
    assert_eq!(st_p2, StatusCode::OK);
    assert_eq!(page2["total"], 3);
    assert_eq!(page2["page"], 2);
    assert_eq!(page2["limit"], 1);
    assert_eq!(page2["data"].as_array().unwrap().len(), 1);

    // Targeting rules: default null value/serve_value, priority bounds (0 and 10000), description, and cross-user delete IDOR.
    let (sr1, r1) = request(
        &app,
        "POST",
        &format!("/flags/{f1_id}/rules"),
        owner_token,
        json!({"attribute": "email", "operator": "contains"}),
    )
    .await;
    assert_eq!(sr1, StatusCode::CREATED);
    assert_eq!(r1["priority"], 100);
    assert_eq!(r1["value"], Value::Null);
    assert_eq!(r1["serve_value"], Value::Null);
    assert_eq!(r1["description"], Value::Null);

    let (sr2, r2) = request(
        &app,
        "POST",
        &format!("/flags/{f1_id}/rules"),
        owner_token,
        json!({
            "attribute": "plan",
            "operator": "equals",
            "value": "pro",
            "serve_value": true,
            "priority": 0,
            "description": "highest precedence"
        }),
    )
    .await;
    assert_eq!(sr2, StatusCode::CREATED);
    assert_eq!(r2["priority"], 0);
    assert_eq!(r2["description"], "highest precedence");

    let (sr3, r3) = request(
        &app,
        "POST",
        &format!("/flags/{f1_id}/rules"),
        owner_token,
        json!({"attribute": "tier", "operator": "eq", "priority": 10000}),
    )
    .await;
    assert_eq!(sr3, StatusCode::CREATED);
    assert_eq!(r3["priority"], 10000);

    let (_, ordered_rules) = request(
        &app,
        "GET",
        &format!("/flags/{f1_id}/rules"),
        owner_token,
        Value::Null,
    )
    .await;
    assert_eq!(ordered_rules, json!([r2, r1, r3]));

    // Cross-user attempt to delete owner's rule returns 404 and leaves the rule intact.
    let r2_id = r2["id"].as_str().unwrap();
    assert_eq!(
        request(
            &app,
            "DELETE",
            &format!("/flags/{f1_id}/rules/{r2_id}"),
            stranger_token,
            Value::Null,
        )
        .await,
        (StatusCode::NOT_FOUND, json!({"error": "Rule not found"}))
    );
    let (_, still_there) = request(
        &app,
        "GET",
        &format!("/flags/{f1_id}/rules"),
        owner_token,
        Value::Null,
    )
    .await;
    assert_eq!(still_there.as_array().unwrap().len(), 3);

    database.close().await;
}
