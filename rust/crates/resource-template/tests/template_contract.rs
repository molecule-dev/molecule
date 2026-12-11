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
use molecule_api_resource_template::{
    Dialect, Scalar, TemplateRoutes, TemplateStore, VariableValues, substitute_string,
};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

const ROOT: &str = "/resource-templates";

#[tokio::test]
async fn sqlite_templates_isolate_visibility_and_version_changes() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database), Dialect::Sqlite).await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing at a rust-prefixed database"]
async fn postgres_templates_isolate_visibility_and_version_changes() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated template database");
    assert!(
        url.rsplit_once('/')
            .is_some_and(|(_, database)| database.starts_with("rust-"))
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    let database = Arc::new(database);
    contract(database.clone(), Dialect::Postgres).await;

    // Published providers omit generated columns when they create a template.
    let resource = format!("rust-template-defaults-{}", Uuid::new_v4().simple());
    let mut transaction = database.begin().await.unwrap();
    let result = transaction
        .query(
            r#"INSERT INTO "resource-templates" ("resourceType", slug, name, snapshot)
           VALUES ($1, 'rust-generated-columns', 'Rust template fixture', '{}'::jsonb)
           RETURNING id, "createdAt" = "updatedAt" AS timestamps_match"#,
            &[Parameter::Text(&resource)],
        )
        .await
        .unwrap();
    let [row] = result.rows.as_slice() else {
        panic!("expected one generated template")
    };
    assert!(matches!(row.get("id"), Some(Cell::Text(id)) if Uuid::parse_str(id).is_ok()));
    assert!(matches!(
        row.get("timestamps_match"),
        Some(Cell::Boolean(true))
    ));
    transaction.rollback().await.unwrap();
}

#[test]
fn substitution_preserves_unknown_tokens_and_bounds_expansion() {
    let variables = VariableValues::from([
        ("name".to_owned(), Scalar::Text("Rust {{next}}".to_owned())),
        ("blank".to_owned(), Scalar::Null),
        (
            "small".to_owned(),
            Scalar::Number(serde_json::Number::from_f64(1e-7).unwrap()),
        ),
        (
            "large".to_owned(),
            Scalar::Number(serde_json::Number::from_f64(1e21).unwrap()),
        ),
        (
            "count".to_owned(),
            Scalar::Number(serde_json::Number::from_f64(3.0).unwrap()),
        ),
    ]);
    let (text, missing) = substitute_string(
        "{{ name }} {{blank}} {{count}} {{ unknown }} {{unknown}}",
        &variables,
    )
    .unwrap();
    assert_eq!(text, "Rust {{next}}  3 {{ unknown }} {{unknown}}");
    assert_eq!(missing, ["unknown"]);
    let (text, missing) = substitute_string(
        "{{\u{feff}name}} {{\u{85}name}} {{small}} {{large}}",
        &variables,
    )
    .unwrap();
    assert_eq!(text, "Rust {{next}} {{\u{85}name}} 1e-7 1e+21");
    assert!(missing.is_empty());
    let wide = VariableValues::from([("wide".to_owned(), Scalar::Text("w".repeat(1024 * 1024)))]);
    assert!(substitute_string("{{wide}}{{wide}}{{wide}}", &wide).is_err());
}

async fn contract(database: Arc<dyn Database>, dialect: Dialect) {
    let store = TemplateStore::open(database.clone(), dialect)
        .await
        .unwrap();
    let secret = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &secret, AuthConfig::default())
        .await
        .unwrap();
    let app = auth
        .router()
        .merge(TemplateRoutes::new(store.clone(), auth, Arc::new(Registry::default())).router());
    let resource = format!("rust-template-{}", Uuid::new_v4().simple());
    let outcome = tokio::spawn(exercise(app, store, resource.clone())).await;
    database
        .query(
            r#"DELETE FROM "resource-templates" WHERE "resourceType" = $1"#,
            &[Parameter::Text(&resource)],
        )
        .await
        .unwrap();
    outcome.unwrap();
}

async fn exercise(app: Router, store: TemplateStore, resource: String) {
    let (owner, token) = register(&app, "owner").await;
    let (_, other) = register(&app, "other").await;
    let token = token.as_str();
    let other = other.as_str();
    assert_eq!(call(&app, "GET", ROOT, None, Value::Null).await.0, 401);
    let bad = call(
        &app,
        "POST",
        ROOT,
        Some(token),
        json!({"resourceType":resource,"name":"Rust","slug":"Unacceptable","snapshot":null}),
    )
    .await;
    assert_eq!(bad.0, 400);
    assert_eq!(bad.1["errorKey"], "template.error.validationFailed");

    let payload = json!({
        "resourceType":resource,"slug":"rust-private","name":"Rust private","createdBy":Uuid::new_v4(),
        "description":"Initial", "snapshot":{"value":"Hello {{label}} {{missing}} {{missing}}","array":[false,3,"{{optional}}"]},
        "variables":[{"name":"label","defaultValue":"Rust"},
                     {"name":"optional","defaultValue":null},
                     {"name":"required","required":true}],
        "tags":["rust-blue","rust-private","rust,compound"]
    });
    let (status, private) = call(&app, "POST", ROOT, Some(token), payload.clone()).await;
    assert_eq!(status, 201, "{private}");
    assert_eq!(private["createdBy"], owner.to_string());
    assert_eq!(private["version"], 1);
    assert!(private["variables"][1]["defaultValue"].is_null());
    assert_eq!(call(&app, "POST", ROOT, Some(token), payload).await.0, 409);
    let id = private["id"].as_str().unwrap();
    assert_eq!(
        store
            .read_by_slug(&resource, "rust-private")
            .await
            .unwrap()
            .unwrap()
            .id
            .to_string(),
        id
    );
    let path = format!("{ROOT}/{id}");
    let instantiate = format!("{path}/instantiate");
    assert_eq!(
        call(&app, "GET", &path, Some(other), Value::Null).await.0,
        404
    );
    assert_eq!(
        call(&app, "POST", &instantiate, Some(other), Value::Null)
            .await
            .0,
        404
    );
    assert_eq!(
        call(
            &app,
            "PATCH",
            &path,
            Some(other),
            json!({"name":"Rust forbidden"})
        )
        .await
        .0,
        403
    );
    let rendered = call(&app, "POST", &instantiate, Some(token), Value::Null).await;
    assert_eq!(rendered.0, 200, "{}", rendered.1);
    assert_eq!(
        rendered.1["payload"],
        json!({"value":"Hello Rust {{missing}} {{missing}}","array":[false,3,""]})
    );
    assert_eq!(
        rendered.1["missingVariables"],
        json!(["missing", "required"])
    );
    assert_eq!(
        rendered.1["resolvedVariables"],
        json!({"label":"Rust","optional":null})
    );
    let invalid = call(
        &app,
        "POST",
        &instantiate,
        Some(token),
        json!({"variables":{"label":[]}}),
    )
    .await;
    assert_eq!(invalid.1["errorKey"], "template.error.validationFailed");

    let (status, public) = call(&app, "POST", ROOT, Some(token),
        json!({"resourceType":resource,"slug":"rust-public","name":"Rust public","snapshot":"{{exported}}","isPublic":true,"tags":["rust-blue"]})).await;
    assert_eq!(status, 201, "{public}");
    let public_path = format!("{ROOT}/{}", public["id"].as_str().unwrap());
    let public_list =
        format!("{ROOT}?resourceType={resource}&createdBy={owner}&tags=rust-blue&tags=rust-other");
    let result = call(&app, "GET", &public_list, Some(other), Value::Null).await;
    assert_eq!(result.0, 200, "{}", result.1);
    assert_eq!(result.1["total"], 1);
    assert_eq!(result.1["data"][0]["id"], public["id"]);
    let mine = call(&app, "GET", &public_list, Some(token), Value::Null).await;
    assert_eq!(mine.1["total"], 2);
    let query_path = format!("{ROOT}?resourceType={resource}");
    for (query, total, limit, offset) in [
        ("tags=rust%2Ccompound&tags=rust-other", 1, 50, 0),
        ("tags=rust%2Ccompound", 0, 50, 0),
        ("tags=%EF%BB%BFrust-blue", 2, 50, 0),
        ("publicOnly=true&publicOnly=1", 2, 50, 0),
        (
            "publicOnly=1&limit=2tail&limit=4&offset=1&offset=0",
            1,
            2,
            1,
        ),
    ] {
        let response = call(
            &app,
            "GET",
            &format!("{query_path}&{query}"),
            Some(token),
            Value::Null,
        )
        .await;
        assert_eq!(response.0, 200);
        assert_eq!(response.1["total"], total);
        assert_eq!(response.1["limit"], limit);
        assert_eq!(response.1["offset"], offset);
    }
    let past = call(
        &app,
        "GET",
        &format!("{public_list}&offset=99&limit=999"),
        Some(other),
        Value::Null,
    )
    .await;
    assert_eq!(past.1["total"], 1);
    assert_eq!(past.1["limit"], 500);
    assert_eq!(past.1["data"], json!([]));
    let public_render = format!("{public_path}/instantiate");
    let result = call(
        &app,
        "POST",
        &public_render,
        Some(other),
        json!({"variables":{"exported":false}}),
    )
    .await;
    assert_eq!(result.1["payload"], "false");

    let (x, y) = tokio::join!(
        call(
            &app,
            "PATCH",
            &path,
            Some(token),
            json!({"description":null})
        ),
        call(
            &app,
            "PATCH",
            &path,
            Some(token),
            json!({"name":"Rust renamed"})
        ),
    );
    assert_eq!(x.0, 200, "{}", x.1);
    assert_eq!(y.0, 200, "{}", y.1);
    let (status, saved) = call(&app, "PATCH", &path, Some(token), json!({})).await;
    assert_eq!(status, 200, "{saved}");
    assert_eq!(saved["version"], 3);
    assert_eq!(saved["name"], "Rust renamed");
    assert_eq!(saved["description"], Value::Null);
    let cleared = call(&app, "PATCH", &path, Some(token), json!({"snapshot":null})).await;
    assert_eq!(cleared.0, 200, "{}", cleared.1);
    assert_eq!(cleared.1["snapshot"], Value::Null);
    assert_eq!(
        call(&app, "DELETE", &path, Some(other), Value::Null)
            .await
            .0,
        403
    );
    assert_eq!(
        call(&app, "DELETE", &path, Some(token), Value::Null)
            .await
            .0,
        204
    );
    assert_eq!(
        call(&app, "GET", &path, Some(token), Value::Null).await.0,
        404
    );
}
async fn register(app: &Router, label: &str) -> (Uuid, String) {
    let name = format!("rust-template-{label}-{}", Uuid::new_v4().simple());
    let (status, response) = call(
        app,
        "POST",
        "/users",
        None,
        json!({"username":name,"password":Uuid::new_v4().to_string()}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (
        response["user"]["id"].as_str().unwrap().parse().unwrap(),
        response["accessToken"].as_str().unwrap().into(),
    )
}

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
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
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        },
    )
}
