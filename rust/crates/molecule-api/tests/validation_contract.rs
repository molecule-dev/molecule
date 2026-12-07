use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use molecule_api::middleware::validation::{
    FieldError, IdParamSchema, PaginationSchema, Schema, SearchSchema, SerdeSchema, ValidatedBody,
    ValidatedParams, ValidatedQuery, ValidationIssue, ValidationOptions, error, paginated, success,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tower::ServiceExt;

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
