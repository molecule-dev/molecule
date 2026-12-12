use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use molecule_api::config::parse_number;
use molecule_api::middleware::validation::{
    FieldError, IdParamSchema, PaginationSchema, Schema, SearchSchema, SerdeSchema, ValidatedBody,
    ValidatedParams, ValidatedQuery, ValidatedRequest, ValidationIssue, ValidationOptions,
    coerce_numeric_text, error, paginated, success,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tower::ServiceExt;

#[test]
fn numeric_coercion_rounds_radix_inputs_once_like_javascript() {
    for (raw, expected) in [
        ("0x10000000000000801", 0x43f0_0000_0000_0001),
        ("0x10000000000000800", 0x43f0_0000_0000_0000),
        ("0x10000000000001800", 0x43f0_0000_0000_0002),
        ("0x2000000000000100001", 0x4480_0000_0000_0001),
        ("0o10000000000000000040000001", 0x44a0_0000_0000_0001),
        (
            &format!("0b1{}1{}1", "0".repeat(52), "0".repeat(14)),
            0x4430_0000_0000_0001,
        ),
        (&format!("0x{}", "f".repeat(256)), f64::INFINITY.to_bits()),
        (&format!("0b1{}", "0".repeat(1024)), f64::INFINITY.to_bits()),
        (
            &format!("\u{feff}0x{}3", "0".repeat(1024)),
            3.0_f64.to_bits(),
        ),
    ] {
        assert_eq!(coerce_numeric_text(raw).to_bits(), expected, "{raw}");
        assert_eq!(parse_number(raw).map(f64::to_bits), Some(expected), "{raw}");
    }
    for raw in [
        "0x",
        "0x+ff",
        "-0b1",
        "0o8",
        &format!("0b1{}X", "0".repeat(1024)),
    ] {
        assert!(coerce_numeric_text(raw).is_nan(), "{raw}");
        assert!(parse_number(raw).is_none(), "{raw}");
    }
}

async fn decoded(response: Response) -> (StatusCode, Value) {
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

#[derive(Deserialize, Serialize)]
struct Edit {
    name: String,
    #[serde(default)]
    active: bool,
}

struct NonEmptyEdit;

impl Schema for NonEmptyEdit {
    type Output = Edit;

    fn parse(input: Value) -> Result<Self::Output, Vec<ValidationIssue>> {
        let edit = SerdeSchema::parse(input)?;
        let edit: Edit = edit;
        if edit.name.is_empty() {
            return Err(vec![ValidationIssue::new(
                "name",
                "Name is required",
                "too_small",
            )]);
        }
        Ok(edit)
    }
}

#[tokio::test]
async fn body_schema_strips_unknown_fields_and_preserves_custom_failure_shape() {
    let invoked = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&invoked);
    let app = Router::new()
        .route(
            "/api/people",
            post(move |ValidatedBody::<NonEmptyEdit>(edit)| async move {
                count.fetch_add(1, Ordering::SeqCst);
                Json(success(edit))
            }),
        )
        .layer(Extension(ValidationOptions {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            body: Some(Arc::new(|issues| {
                let fields = issues
                    .into_iter()
                    .map(|issue| (issue.field, json!([issue.message])))
                    .collect::<serde_json::Map<_, _>>();
                json!({"errors": fields})
            })),
        }));
    let send = |body: &'static str| {
        Request::post("/api/people")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body))
            .unwrap()
    };
    let rejection = decoded(
        app.clone()
            .oneshot(send(r#"{"name":"","role":"admin"}"#))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        rejection,
        (
            StatusCode::UNPROCESSABLE_ENTITY,
            json!({"errors":{"name":["Name is required"]}})
        )
    );
    assert_eq!(invoked.load(Ordering::SeqCst), 0);
    let success = decoded(
        app.oneshot(send(
            r#"{"name":"rust-person","role":"admin","owner_id":"wrong-owner"}"#,
        ))
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(
        success,
        (
            StatusCode::OK,
            json!({"data":{"name":"rust-person","active":false}})
        )
    );
    assert_eq!(invoked.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn query_and_path_schemas_coerce_inputs_and_report_field_errors() {
    let app = Router::new().route(
        "/items/{id}",
        get(|ValidatedParams::<IdParamSchema>(id), ValidatedQuery::<SearchSchema>(query)| async move {
            Json(json!({"id":id,"query":query,"page":paginated(vec!["first"], 10, &query.pagination)}))
        }),
    );
    let id = "3c7304d5-936e-4d87-8d85-a58fefead049";
    let request = |path: String| Request::get(path).body(Body::empty()).unwrap();
    let found = decoded(
        app.clone()
            .oneshot(request(format!(
                "/items/{id}?page=2&perPage=3&q=rust+item&order=asc&privileged=true"
            )))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        found,
        (
            StatusCode::OK,
            json!({
                "id":id, "query":{"page":2,"perPage":3,"order":"asc","q":"rust item"},
                "page":{"data":["first"],"pagination":{"page":2,"perPage":3,"total":10,"totalPages":4,"hasMore":true}}
            })
        )
    );
    let (status, bad) = decoded(
        app.clone()
            .oneshot(request(format!(
                "/items/{id}?page=0&perPage=101&order=none&q=a&q=b"
            )))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(bad["error"], "Validation failed");
    assert_eq!(
        bad["errors"]
            .as_array()
            .unwrap()
            .iter()
            .map(|issue| (
                issue["field"].as_str().unwrap(),
                issue["code"].as_str().unwrap()
            ))
            .collect::<Vec<_>>(),
        vec![
            ("page", "too_small"),
            ("perPage", "too_big"),
            ("order", "invalid_value"),
            ("q", "invalid_type")
        ]
    );
    let (status, bad) = decoded(
        app.oneshot(request("/items/broken".to_owned()))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        bad["errors"][0],
        json!({"field":"id","message":"Invalid UUID","code":"invalid_format"})
    );
}

#[test]
fn response_helpers_match_the_documented_envelopes() {
    let query = PaginationSchema::parse(json!({})).unwrap();
    assert_eq!(
        serde_json::to_value(paginated(Vec::<String>::new(), 0, &query)).unwrap(),
        json!({
            "data":[],"pagination":{"page":1,"perPage":20,"total":0,"totalPages":0,"hasMore":false}
        })
    );
    assert_eq!(
        serde_json::to_value(error("bad", None)).unwrap(),
        json!({"error":"bad"})
    );
    assert_eq!(
        serde_json::to_value(error(
            "bad",
            Some(vec![FieldError {
                field: "name".to_owned(),
                message: "missing".to_owned()
            }])
        ))
        .unwrap(),
        json!({"error":"bad","errors":[{"field":"name","message":"missing"}]})
    );
}

#[test]
fn query_coercion_and_field_issues_match_zod_public_schemas() {
    let query = SearchSchema::parse(
        json!({"page":"\u{feff}0x10", "perPage":["0b11"],"q":"rust test","other":3}),
    )
    .unwrap();
    assert_eq!(
        serde_json::to_value(query).unwrap(),
        json!({"page":16,"perPage":3,"order":"desc","q":"rust test"})
    );
    let issues = PaginationSchema::parse(
        json!({"page":"9007199254740992","perPage":"50000000000000000","sort":null}),
    )
    .unwrap_err();
    assert_eq!(
        serde_json::to_value(issues).unwrap(),
        json!([
            {"field":"page","message":"Too big: expected int to be <=9007199254740991","code":"too_big"},
            {"field":"perPage","message":"Too big: expected int to be <=9007199254740991","code":"too_big"},
            {"field":"perPage","message":"Too big: expected number to be <=100","code":"too_big"},
            {"field":"sort","message":"Invalid input: expected string, received null","code":"invalid_type"},
        ])
    );
    let issues =
        PaginationSchema::parse(json!({"page":"bad","perPage":"1.25","order":false})).unwrap_err();
    assert_eq!(
        serde_json::to_value(issues).unwrap(),
        json!([
            {"field":"page","message":"Invalid input: expected number, received NaN","code":"invalid_type"},
            {"field":"perPage","message":"Invalid input: expected int, received number","code":"invalid_type"},
            {"field":"order","message":"Invalid option: expected one of \"asc\"|\"desc\"","code":"invalid_value"},
        ])
    );
    let issues = PaginationSchema::parse(json!({"page":null,"perPage":false})).unwrap_err();
    assert!(
        issues.iter().all(|issue| issue.code == "too_small"
            && issue.message == "Too small: expected number to be >0")
    );
    assert_eq!(
        IdParamSchema::parse(json!({})).unwrap_err(),
        [ValidationIssue::new(
            "id",
            "Invalid input: expected string, received undefined",
            "invalid_type"
        )]
    );
    assert_eq!(
        SearchSchema::parse(json!([])).unwrap_err(),
        [ValidationIssue::new(
            "",
            "Invalid input: expected object, received array",
            "invalid_type"
        )]
    );
}

#[tokio::test]
async fn combined_validation_checks_body_path_and_query_in_contract_order() {
    let app = Router::new().route(
        "/items/{id}",
        post(
            |request: ValidatedRequest<NonEmptyEdit, IdParamSchema, PaginationSchema>| async move {
                Json(
                    json!({"body": request.body, "params": request.params, "query": request.query}),
                )
            },
        ),
    );
    let id = "3c7304d5-936e-4d87-8d85-a58fefead049";
    for (path, body, field) in [
        ("/items/broken?page=0".to_owned(), r#"{"name":""}"#, "name"),
        (
            "/items/broken?page=0".to_owned(),
            r#"{"name":"rust-ok"}"#,
            "id",
        ),
        (
            format!("/items/{id}?page=0"),
            r#"{"name":"rust-ok"}"#,
            "page",
        ),
    ] {
        let response = app
            .clone()
            .oneshot(
                Request::post(path)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap();
        let (status, envelope) = decoded(response).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(envelope["errors"][0]["field"], field);
    }
    let request = Request::post(format!("/items/{id}?perPage=7"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(r#"{"name":"rust-ok","private":"discarded"}"#))
        .unwrap();
    let (status, envelope) = decoded(app.oneshot(request).await.unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        envelope,
        json!({"body":{"name":"rust-ok","active":false},"params":id,"query":{"page":1,"perPage":7,"order":"desc"}})
    );
}
