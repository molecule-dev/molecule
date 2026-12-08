use axum::{
    body::{Body, to_bytes},
    http::{Method, Request, StatusCode, header},
};
use molecule_api_openapi::{
    BuildError, Builder, HandlerOptions, HttpMethod, Info, JsonSchema, Operation, RequestPayload,
    RequestSource, RequestValidator, ResponseSpec, Route, Schema, Section, Spec, normalize_path,
    resolve_ref, router, serde_source,
};
use serde::{Deserialize, Deserializer, Serialize};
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

#[test]
fn openapi_compiled_validation_uses_local_refs_and_checks_all_sections() {
    let mut builder = Builder::new(spec()).expect("document");
    let mut route = Route::new(HttpMethod::Post, "/rust-owners/{id}");
    route.request.params = Some(builder.parameter_object::<Owner>());
    route.request.query = Some(builder.parameter_object::<Filter>());
    route.request.headers = Some(Schema::try_from(json!({
        "type":"object","properties":{"X-Rust-Request":{"type":"string","minLength":2}}, "required":["X-Rust-Request"]
    })).expect("header schema"));
    route.request.body = Some(builder.schema::<Publication>());
    builder.add(route).expect("registered route");
    let doc = builder.build().expect("OpenAPI document");
    let operation = &doc.spec().paths["/rust-owners/{id}"].operations[&HttpMethod::Post];
    let validator = RequestValidator::new(&doc, operation).expect("compile local definitions");
    let invalid = RequestPayload {
        params: Some(serde_json::from_value(json!({})).expect("missing params object")),
        query: Some(serde_json::from_value(json!({"limit":"rust-opaque"})).expect("fixture query")),
        headers: Some(
            serde_json::from_value(json!({"X-Rust-Request":"ok","x-rust-request":"duplicate"}))
                .expect("duplicate headers"),
        ),
        body: Some(json!({"label":"rust-fixture","owner":{}})),
    };
    let errors = validator
        .validate(invalid)
        .expect_err("validation rejects invalid inputs");
    assert!(errors.iter().any(|issue| issue.section == Section::Params
        && issue.path == "id"
        && issue.code == "invalid_type"));
    assert!(errors.iter().any(|issue| issue.section == Section::Query
        && issue.path == "limit"
        && issue.code == "invalid_type"));
    assert!(
        errors
            .iter()
            .any(|issue| issue.section == Section::Headers
                && issue.message == "duplicate HTTP header")
    );
    assert!(
        errors
            .iter()
            .any(|issue| issue.section == Section::Body && issue.path == "owner.id")
    );
    assert!(
        !serde_json::to_string(&errors)
            .expect("error envelope")
            .contains("rust-opaque")
    );
    let good = RequestPayload {
        params: Some(serde_json::from_value(json!({"id":"rust-entry"})).expect("params")),
        query: Some(
            serde_json::from_value(json!({"group":"rust-fixture","limit":8})).expect("query"),
        ),
        headers: Some(
            serde_json::from_value(json!({"X-Rust-Request":"rust-header"})).expect("headers"),
        ),
        body: Some(json!({"label":"rust-fixture","owner":{"id":"rust-owner"}})),
    };
    let validated = validator
        .validate(good)
        .expect("accepted Rust schema input");
    assert_eq!(
        validated.headers.expect("canonical headers")["x-rust-request"],
        "rust-header"
    );
}

#[test]
fn openapi_validation_refuses_external_schema_resolution() {
    let mut builder = Builder::new(spec()).expect("document");
    let mut route = Route::new(HttpMethod::Post, "/rust-external-ref");
    route.request.body = Some(
        Schema::try_from(json!({"$ref":"https://example.invalid/rust-not-fetched"}))
            .expect("external reference shape"),
    );
    builder.add(route).expect("documented route");
    let doc = builder.build().expect("OpenAPI document");
    let operation = &doc.spec().paths["/rust-external-ref"].operations[&HttpMethod::Post];
    assert!(matches!(
        RequestValidator::new(&doc, operation),
        Err(BuildError::InvalidSchema)
    ));
}

#[derive(Deserialize, JsonSchema, Serialize)]
struct QueryPage {
    #[serde(default = "default_page", deserialize_with = "query_page")]
    #[schemars(with = "u32", range(min = 1))]
    page: u32,
}

fn default_page() -> u32 {
    1
}

fn query_page<'de, D: Deserializer<'de>>(input: D) -> Result<u32, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Input {
        Number(u32),
        Text(String),
    }
    match Input::deserialize(input)? {
        Input::Number(value) => Ok(value),
        Input::Text(value) => value.parse().map_err(serde::de::Error::custom),
    }
}

#[test]
fn openapi_operation_preserves_typed_request_defaults_and_published_schema_constraints() {
    let mut builder = Builder::new(spec()).unwrap();
    let mut route = Route::new(HttpMethod::Get, "/rust-source");
    route.request.query = Some(builder.parameter_object::<QueryPage>());
    route.operation.source = RequestSource {
        query: Some(serde_source::<QueryPage>),
        ..RequestSource::default()
    };
    builder.add(route).unwrap();
    let document = builder.build().unwrap();
    let operation = &document.spec().paths["/rust-source"].operations[&HttpMethod::Get];
    let validator = RequestValidator::new(&document, operation).unwrap();
    for (query, expected) in [(json!({}), 1), (json!({"page": "7", "private": true}), 7)] {
        let valid = validator
            .validate(RequestPayload {
                query: Some(serde_json::from_value(query).unwrap()),
                ..RequestPayload::default()
            })
            .unwrap();
        assert_eq!(
            valid.query.unwrap(),
            serde_json::from_value::<serde_json::Map<String, Value>>(json!({"page":expected}))
                .unwrap()
        );
    }
    for value in ["rust-private-input", "0"] {
        let invalid = validator
            .validate(RequestPayload {
                query: Some(serde_json::from_value(json!({"page":value})).unwrap()),
                ..RequestPayload::default()
            })
            .unwrap_err();
        assert_eq!(invalid[0].section, Section::Query);
        assert_eq!(invalid[0].path, "page");
        assert!(!invalid[0].message.contains("rust-private-input"));
    }
    let wire = serde_json::to_value(document).unwrap();
    assert!(wire["paths"]["/rust-source"]["get"].get("source").is_none());
}

#[test]
fn openapi_document_sets_a_preconverted_operation_and_keeps_other_methods() {
    let mut builder = Builder::new(spec()).unwrap();
    builder
        .add(Route::new(HttpMethod::Get, "/rust/:id"))
        .unwrap();
    let mut doc = builder.build().unwrap();
    assert!(
        doc.set_operation("/rust/:id", HttpMethod::Patch, Operation::default())
            .unwrap()
            .is_none()
    );
    let old = doc
        .set_operation(
            "/rust/{id}",
            HttpMethod::Patch,
            Operation {
                summary: Some("Change the record".into()),
                ..Operation::default()
            },
        )
        .unwrap();
    assert_eq!(old.unwrap().responses["200"].description, "OK");
    let methods = &doc.spec().paths["/rust/{id}"].operations;
    assert_eq!(
        methods[&HttpMethod::Patch].summary.as_deref(),
        Some("Change the record")
    );
    assert!(methods.contains_key(&HttpMethod::Get));
}

#[test]
fn openapi_source_retains_object_rules_and_accepts_parameterized_content_types() {
    let mut builder = Builder::new(spec()).unwrap();
    let mut route = Route::new(HttpMethod::Post, "/rust-schema");
    route.request.query = Some(
        Schema::try_from(json!({
            "type":"object", "additionalProperties":false,
            "properties":{"search":{"type":"string"}},
        }))
        .unwrap(),
    );
    route.request.headers = Some(
        Schema::try_from(json!({
            "type":"object", "additionalProperties":false,
            "properties":{"X-Rust-Request":{"type":"string"}}, "required":["X-Rust-Request"],
        }))
        .unwrap(),
    );
    route.request.body = Some(Schema::try_from(json!({"type":"string"})).unwrap());
    route.request.body_content_type = Some("application/vnd.rust+json".into());
    builder.add(route).unwrap();
    let doc = builder.build().unwrap();
    let operation = &doc.spec().paths["/rust-schema"].operations[&HttpMethod::Post];
    let validator = RequestValidator::for_content_type(
        &doc,
        operation,
        Some("Application/vnd.rust+json; charset=UTF-8"),
    )
    .unwrap();
    let mut input = RequestPayload {
        headers: Some(serde_json::from_value(json!({"x-rust-request":"fixture"})).unwrap()),
        query: Some(serde_json::from_value(json!({"search":"rust"})).unwrap()),
        body: Some(json!("rust-fixture")),
        ..RequestPayload::default()
    };
    assert!(validator.validate(input.clone()).is_ok());
    input
        .query
        .as_mut()
        .unwrap()
        .insert("extra".into(), Value::Bool(true));
    let issues = validator.validate(input).unwrap_err();
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].section, Section::Query);
    assert_eq!(issues[0].code, "unrecognized_keys");
}
