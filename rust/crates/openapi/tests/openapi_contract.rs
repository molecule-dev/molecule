use axum::{
    body::{Body, to_bytes},
    http::{Method, Request, StatusCode, header},
};
use molecule_api_openapi::{
    BuildError, Builder, HandlerOptions, HttpMethod, Info, JsonSchema, ResponseSpec, Route, Spec,
    normalize_path, resolve_ref, router,
};
use serde::Serialize;
use serde_json::{Value, json};
use tower::ServiceExt;

#[derive(JsonSchema, Serialize)]
struct Owner {
    /// Stable identifier assigned by the API.
    id: String,
}

#[derive(JsonSchema, Serialize)]
struct Filter {
    limit: Option<u32>,
    /// Search by one configured group.
    group: String,
}

#[derive(JsonSchema, Serialize)]
struct Publication {
    label: String,
    owner: Owner,
}

fn spec() -> Spec {
    Spec {
        info: Info {
            title: "Rust fixture API".to_owned(),
            version: "1.0.0".to_owned(),
            ..Info::default()
        },
        ..Spec::default()
    }
}

#[test]
fn openapi_draft_31_routes_resolve_generated_component_references() {
    let mut builder = Builder::new(spec()).expect("API metadata");
    let mut endpoint = Route::new(HttpMethod::Post, "/rust-publications/:id");
    endpoint.operation.operation_id = Some("rustCreatePublication".to_owned());
    endpoint.operation.tags = vec!["publications".to_owned()];
    endpoint.operation.security = Some(Vec::new());
    endpoint.request.params = Some(builder.parameter_object::<Owner>());
    endpoint.request.query = Some(builder.parameter_object::<Filter>());
    endpoint.request.body = Some(builder.schema::<Publication>());
    endpoint.request.body_description = Some("One publication".to_owned());
    endpoint.operation.responses.insert(
        "201".to_owned(),
        ResponseSpec::media(
            "Created",
            "application/json",
            builder.schema::<Publication>(),
        ),
    );
    builder.add(endpoint).expect("POST operation");
    builder
        .add(Route::new(HttpMethod::Get, "/rust-publications/{id}"))
        .expect("GET operation on same path");
    let doc = serde_json::to_value(builder.build().expect("valid document"))
        .expect("portable OpenAPI JSON");
    assert_eq!(doc["openapi"], "3.1.0");
    assert_eq!(doc["info"]["title"], "Rust fixture API");
    assert_eq!(doc["components"]["securitySchemes"], json!({}));
    let operations = &doc["paths"]["/rust-publications/{id}"];
    assert_eq!(
        operations["get"]["responses"],
        json!({"200":{"description":"OK"}})
    );
    let post = &operations["post"];
    assert_eq!(post["operationId"], "rustCreatePublication");
    assert_eq!(post["security"], json!([]));
    let parameters = post["parameters"].as_array().expect("operation parameters");
    assert!(
        parameters.iter().any(|param| param["name"] == "id"
            && param["in"] == "path"
            && param["required"] == true)
    );
    assert!(parameters.iter().any(|param| param["name"] == "limit"
        && param["in"] == "query"
        && param["required"] == false));
    assert!(parameters.iter().any(|param| param["name"] == "group"
        && param["required"] == true
        && param["description"] == "Search by one configured group."));
    let reference = post["requestBody"]["content"]["application/json"]["schema"]["$ref"]
        .as_str()
        .expect("publication component reference");
    let publication = resolve_ref(&doc, reference).expect("local publication component");
    let nested = publication["properties"]["owner"]["$ref"]
        .as_str()
        .expect("owner component reference");
    let owner = resolve_ref(&doc, nested).expect("local owner component");
    assert_eq!(owner["properties"]["id"]["type"], "string");
    assert!(resolve_ref(&doc, "https://example.invalid/schema").is_none());
    assert_eq!(
        resolve_ref(&json!({"a/b":{"t~u":1}}), "#/a~1b/t~0u"),
        Some(&json!(1))
    );
    assert_eq!(
        normalize_path("/rust/:first-:second"),
        "/rust/{first}-{second}"
    );
    let runtime = Publication {
        label: "rust-fixture".to_owned(),
        owner: Owner {
            id: "rust-id".to_owned(),
        },
    };
    assert_eq!(
        serde_json::to_value(runtime).expect("typed route payload")["owner"]["id"],
        "rust-id"
    );
    let filter = Filter {
        limit: None,
        group: "rust-group".to_owned(),
    };
    assert_eq!(
        serde_json::to_value(filter).expect("typed filter")["group"],
        "rust-group"
    );
}

#[test]
fn openapi_rejects_invalid_route_metadata_and_duplicate_operations() {
    assert!(matches!(
        Builder::new(Spec::default()),
        Err(BuildError::MissingInfo)
    ));
    let mut builder = Builder::new(spec()).expect("API metadata");
    assert!(matches!(
        builder.add(Route::new(HttpMethod::Get, "https://example.invalid/path")),
        Err(BuildError::InvalidPath)
    ));
    builder
        .add(Route::new(HttpMethod::Get, "/rust/:id"))
        .expect("route");
    assert!(matches!(
        builder.add(Route::new(HttpMethod::Get, "/rust/{id}")),
        Err(BuildError::DuplicateOperation)
    ));
    let mut invalid = Route::new(HttpMethod::Put, "/rust/{id}");
    invalid
        .operation
        .responses
        .insert("999".to_owned(), ResponseSpec::status("Invalid"));
    assert!(matches!(
        builder.add(invalid),
        Err(BuildError::InvalidResponse)
    ));
}

#[tokio::test]
async fn axum_serves_openapi_json_get_head_and_method_refusal() {
    let document = Builder::new(spec())
        .expect("builder")
        .build()
        .expect("document");
    let app = router(
        "/openapi.json",
        &document,
        HandlerOptions {
            pretty: true,
            ..HandlerOptions::default()
        },
    )
    .expect("Axum docs route");
    let mut length = None;
    for method in [Method::GET, Method::HEAD, Method::POST] {
        let request = Request::builder()
            .method(method.clone())
            .uri("/openapi.json")
            .body(Body::empty())
            .expect("request");
        let response = app.clone().oneshot(request).await.expect("response");
        match method {
            Method::GET => {
                assert_eq!(response.status(), StatusCode::OK);
                assert_eq!(
                    response.headers()[header::CONTENT_TYPE],
                    "application/json; charset=utf-8"
                );
                length = Some(response.headers()[header::CONTENT_LENGTH].clone());
                let bytes = to_bytes(response.into_body(), 16384)
                    .await
                    .expect("document bytes");
                assert!(bytes.starts_with(b"{\n"));
                let body: Value = serde_json::from_slice(&bytes).expect("document JSON");
                assert_eq!(body["openapi"], "3.1.0");
            }
            Method::HEAD => {
                assert_eq!(response.status(), StatusCode::OK);
                assert_eq!(
                    response.headers().get(header::CONTENT_LENGTH),
                    length.as_ref()
                );
                assert!(
                    to_bytes(response.into_body(), 0)
                        .await
                        .expect("empty HEAD response")
                        .is_empty()
                );
            }
            Method::POST => {
                assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
                assert_eq!(response.headers()[header::ALLOW], "GET, HEAD");
            }
            _ => unreachable!(),
        }
    }
}
