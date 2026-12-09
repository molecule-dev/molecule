use async_trait::async_trait;
use axum::{
    Json, Router,
    body::{Body, to_bytes},
    http::{HeaderValue, Request, StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use molecule_api::resource::{HandlerFuture, RequestMapping, WireMapping, adapt_handler};
use serde::Deserialize;
use serde_json::{Value, json};
use tower::ServiceExt;

#[derive(Clone, Deserialize)]
struct Input {
    path: String,
    payload: String,
}

struct Envelope;

#[async_trait]
impl WireMapping<Input, &'static str> for Envelope {
    async fn map_request(&self, request: &Input) -> Result<RequestMapping<Input>, &'static str> {
        match request.payload.as_str() {
            "rust-preflight" => Ok(RequestMapping::Respond(
                (
                    StatusCode::PRECONDITION_FAILED,
                    Json(json!({"error":"preflight"})),
                )
                    .into_response(),
            )),
            "rust-before-error" => Err("request mapping failure"),
            "rust-unchanged" => Ok(RequestMapping::Keep),
            _ => Ok(RequestMapping::Replace(Input {
                payload: request.payload.to_ascii_uppercase(),
                ..request.clone()
            })),
        }
    }

    async fn map_response(
        &self,
        mut response: Response,
        request: &Input,
    ) -> Result<Response, &'static str> {
        if request.payload == "RUST-MAPPING-ERROR" {
            return Err("response mapping failure");
        }
        response.headers_mut().insert(
            "x-rust-extracted-value",
            HeaderValue::from_str(&request.payload).unwrap(),
        );
        Ok(response)
    }
}

fn resource(input: &Input) -> HandlerFuture<'_, Result<Option<Response>, &'static str>> {
    Box::pin(async move {
        if input.path == "rust-fallthrough" {
            return Ok(None);
        }
        if input.path == "rust-handler-error" {
            return Err("handler failure");
        }
        let mut response = if input.path == "rust-private" {
            (StatusCode::FORBIDDEN, Json(json!({"error":"forbidden"}))).into_response()
        } else {
            (StatusCode::CREATED, Json(json!({"value":input.payload}))).into_response()
        };
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        Ok(Some(response))
    })
}

#[tokio::test]
async fn resource_mappings_keep_original_inputs_and_transform_early_and_http_error_responses() {
    let app = Router::new().route(
        "/rust-adapted",
        post(|Json(input): Json<Input>| async move {
            match adapt_handler(&input, resource, Some(&Envelope)).await {
                Ok(Some(response)) => response,
                Ok(None) => StatusCode::NOT_FOUND.into_response(),
                Err(error) => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({"error":error})),
                )
                    .into_response(),
            }
        }),
    );
    let cases = [
        (
            "rust-public",
            "rust-adapted",
            StatusCode::CREATED,
            Some("RUST-ADAPTED"),
            true,
            json!({"value":"RUST-ADAPTED"}),
        ),
        (
            "rust-public",
            "rust-unchanged",
            StatusCode::CREATED,
            Some("rust-unchanged"),
            true,
            json!({"value":"rust-unchanged"}),
        ),
        (
            "rust-private",
            "rust-preserved",
            StatusCode::FORBIDDEN,
            Some("RUST-PRESERVED"),
            true,
            json!({"error":"forbidden"}),
        ),
        (
            "rust-handler-error",
            "rust-preflight",
            StatusCode::PRECONDITION_FAILED,
            Some("rust-preflight"),
            false,
            json!({"error":"preflight"}),
        ),
        (
            "rust-fallthrough",
            "rust-fallback",
            StatusCode::NOT_FOUND,
            None,
            false,
            Value::Null,
        ),
        (
            "rust-public",
            "rust-before-error",
            StatusCode::INTERNAL_SERVER_ERROR,
            None,
            false,
            json!({"error":"request mapping failure"}),
        ),
        (
            "rust-handler-error",
            "rust-input",
            StatusCode::INTERNAL_SERVER_ERROR,
            None,
            false,
            json!({"error":"handler failure"}),
        ),
        (
            "rust-public",
            "rust-mapping-error",
            StatusCode::INTERNAL_SERVER_ERROR,
            None,
            false,
            json!({"error":"response mapping failure"}),
        ),
    ];
    for (path, payload, status, forwarded, cache_control, body) in cases {
        let request = Request::post("/rust-adapted")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({"path":path,"payload":payload}).to_string(),
            ))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), status);
        assert_eq!(
            response
                .headers()
                .get("x-rust-extracted-value")
                .map(|value| value.to_str().unwrap()),
            forwarded
        );
        assert_eq!(
            response.headers().contains_key(header::CACHE_CONTROL),
            cache_control
        );
        let received = to_bytes(response.into_body(), 1000).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&received).unwrap_or(Value::Null),
            body
        );
    }

    let request = Input {
        path: "rust-public".to_owned(),
        payload: "rust-direct".to_owned(),
    };
    let response = adapt_handler(&request, resource, None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    assert!(!response.headers().contains_key("x-rust-extracted-value"));
    assert_eq!(request.payload, "rust-direct");
}
