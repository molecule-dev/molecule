use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use axum::body::{Body, to_bytes};
use axum::extract::Path;
use axum::http::{HeaderMap, Method, Request, Response, StatusCode};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use molecule_api::bond::{Configure, Registry};
use molecule_api::http::{
    HTTP, HttpClient, HttpError, RedirectMode, RequestBody, RequestError, RequestOptions,
    request_url, response_json, response_text,
};
use molecule_api_http::{Fetch, ServiceClient, accepted, application_client, send};
use serde_json::{Value, json};
use tokio::net::TcpListener;

async fn redirect() -> Response<Body> {
    Response::builder()
        .status(StatusCode::TEMPORARY_REDIRECT)
        .header("location", "/service/protected")
        .body(Body::empty())
        .unwrap()
}

async fn redirected_request(request: Request<Body>) -> Json<Value> {
    let (head, body) = request.into_parts();
    Json(json!({
        "method": head.method.as_str(),
        "hasAuthorization": head.headers.contains_key("authorization"),
        "hasCookie": head.headers.contains_key("cookie"),
        "hasProviderKey": head.headers.contains_key("x-api-key"),
        "hasContentType": head.headers.contains_key("content-type"),
        "bodyLength": to_bytes(body, 1024).await.unwrap().len(),
    }))
}

#[tokio::test]
async fn application_redirects_preserve_methods_and_do_not_forward_credentials_across_origins() {
    let foreign = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let foreign_url = format!("http://{}/rust-destination", foreign.local_addr().unwrap());
    let foreign_app = Router::new().route("/rust-destination", any(redirected_request));
    let foreign_server =
        tokio::spawn(async move { axum::serve(foreign, foreign_app).await.unwrap() });
    let local_app =
        Router::new()
            .route("/rust-destination", any(redirected_request))
            .route(
                "/rust-keep",
                post(|| async {
                    (
                        StatusCode::TEMPORARY_REDIRECT,
                        [("location", "./rust-destination#client-only")],
                    )
                }),
            )
            .route(
                "/rust-rewrite",
                post(|| async { (StatusCode::FOUND, [("location", "/rust-destination")]) }),
            )
            .route(
                "/rust-cross",
                get(move || async move {
                    (StatusCode::PERMANENT_REDIRECT, [("location", foreign_url)])
                }),
            )
            .route(
                "/rust-loop",
                get(|| async { (StatusCode::FOUND, [("location", "/rust-loop")]) }),
            );
    let local = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_url = format!("http://{}", local.local_addr().unwrap());
    let local_server = tokio::spawn(async move { axum::serve(local, local_app).await.unwrap() });
    let registry = Registry::default();
    let client = application_client(&registry).unwrap();
    let options = || {
        let mut headers = HeaderMap::new();
        for (name, value) in [
            ("authorization", "Bearer rust-fixture"),
            ("cookie", "rust-fixture=1"),
            ("x-api-key", "rust-fixture-key"),
        ] {
            headers.insert(name, value.parse().unwrap());
        }
        RequestOptions {
            base_url: Some(local_url.clone()),
            headers,
            ..RequestOptions::default()
        }
    };
    let kept = client
        .post(
            "/rust-keep",
            RequestBody::Text("rust-data".into()),
            options(),
        )
        .await
        .unwrap();
    assert_eq!(
        response_json::<Value>(&kept).unwrap(),
        json!({
            "method":"POST", "hasAuthorization":true, "hasCookie":true,
            "hasProviderKey":true, "hasContentType":true, "bodyLength":9,
        })
    );
    assert_eq!(request_url(&kept).unwrap().path(), "/rust-keep");
    let rewritten = client
        .post(
            "/rust-rewrite",
            RequestBody::Text("rust-data".into()),
            options(),
        )
        .await
        .unwrap();
    assert_eq!(
        response_json::<Value>(&rewritten).unwrap(),
        json!({
            "method":"GET", "hasAuthorization":true, "hasCookie":true,
            "hasProviderKey":true, "hasContentType":false, "bodyLength":0,
        })
    );
    let crossed = client.get("/rust-cross", options()).await.unwrap();
    assert_eq!(
        response_json::<Value>(&crossed).unwrap(),
        json!({
            "method":"GET", "hasAuthorization":false, "hasCookie":false,
            "hasProviderKey":false, "hasContentType":false, "bodyLength":0,
        })
    );
    assert!(matches!(
        client.get("/rust-loop", options()).await,
        Err(RequestError::Transport(HttpError::Unavailable))
    ));
    local_server.abort();
    foreign_server.abort();
}

#[tokio::test]
async fn application_redirect_modes_preserve_manual_responses_and_refuse_error_mode() {
    let app = Router::new()
        .route(
            "/rust-redirect",
            get(|| async {
                (
                    StatusCode::FOUND,
                    [("location", "/rust-destination")],
                    Json(json!({"reason": "rust-redirect"})),
                )
            }),
        )
        .route("/rust-destination", get(|| async { "rust-destination" }))
        .route("/rust-locationless", get(|| async { StatusCode::FOUND }));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let registry = Registry::default();
    let client = application_client(&registry).unwrap();
    let options = |redirect| RequestOptions {
        base_url: Some(origin.clone()),
        redirect,
        ..RequestOptions::default()
    };

    let followed = client
        .get("/rust-redirect", options(RedirectMode::Follow))
        .await
        .unwrap();
    assert_eq!(response_text(&followed), "rust-destination");

    let manual = client
        .get("/rust-redirect", options(RedirectMode::Manual))
        .await
        .unwrap_err();
    let response = manual.response().unwrap();
    assert_eq!(response.status(), StatusCode::FOUND);
    assert_eq!(response.headers()["location"], "/rust-destination");
    assert_eq!(request_url(response).unwrap().path(), "/rust-redirect");
    assert_eq!(
        response_json::<Value>(response).unwrap(),
        json!({"reason": "rust-redirect"})
    );

    for path in ["/rust-redirect", "/rust-locationless"] {
        assert!(matches!(
            client.get(path, options(RedirectMode::Error)).await,
            Err(RequestError::Transport(HttpError::Unavailable))
        ));
    }
    server.abort();
}

struct RefusingClient;

#[async_trait]
impl HttpClient for RefusingClient {
    async fn request(
        &self,
        _request: Request<Vec<u8>>,
        _timeout: Option<Duration>,
    ) -> Result<Response<Vec<u8>>, HttpError> {
        Err(HttpError::Rejected(418))
    }
}

#[tokio::test]
async fn application_http_dispatches_all_verbs_with_scoped_fallback_and_cancellation() {
    let app = Router::new()
        .route(
            "/rust-api/echo",
            any(|request: Request<Body>| async {
                let (head, data) = request.into_parts();
                let body = to_bytes(data, 1024).await.unwrap();
                Json(json!({
                    "method": head.method.as_str(),
                    "query": head.uri.query(),
                    "contentTypes": head.headers.get_all("content-type").iter()
                        .map(|value| value.to_str().unwrap()).collect::<Vec<_>>(),
                    "body": String::from_utf8_lossy(&body),
                }))
            }),
        )
        .route("/rust-api/empty", get(|| async { StatusCode::NO_CONTENT }))
        .route("/rust-api/text", get(|| async { "rust-text" }))
        .route(
            "/rust-api/refusal",
            get(|| async {
                (
                    StatusCode::UNPROCESSABLE_ENTITY,
                    [("x-rust-fixture", "refusal")],
                    Json(json!({"error": "rust-private-fixture"})),
                )
            }),
        )
        .route(
            "/rust-api/slow",
            get(|| async { std::future::pending::<()>().await }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/rust-api", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let registry = Registry::default();
    let client = application_client(&registry).unwrap();
    let options = || RequestOptions {
        base_url: Some(endpoint.clone()),
        ..RequestOptions::default()
    };
    assert!(!client.has_client());
    let mut json_options = options();
    json_options
        .query
        .push(("rust name".into(), "rust a/b&é".into()));
    json_options
        .headers
        .insert("content-type", "application/rust+json".parse().unwrap());
    let reply = client
        .post(
            "/echo?existing=1#rust-client-only",
            RequestBody::Json(json!({"value":"rust-data"})),
            json_options,
        )
        .await
        .unwrap();
    assert_eq!(
        request_url(&reply).unwrap().fragment(),
        Some("rust-client-only")
    );
    let reply: Value = response_json(&reply).unwrap();
    assert_eq!(
        reply,
        json!({
            "method": "POST",
            "query": "existing=1&rust%20name=rust%20a%2Fb%26%C3%A9",
            "contentTypes": ["application/rust+json"],
            "body": r#"{"value":"rust-data"}"#,
        })
    );
    let reply = client
        .put("/echo", RequestBody::Json(json!({"value":true})), options())
        .await
        .unwrap();
    let reply: Value = response_json(&reply).unwrap();
    assert_eq!(reply["method"], "PUT");
    assert_eq!(reply["contentTypes"], json!(["application/json"]));
    let reply = client
        .patch("/echo", RequestBody::Text("rust-text".into()), options())
        .await
        .unwrap();
    let reply: Value = response_json(&reply).unwrap();
    assert_eq!(reply["method"], "PATCH");
    assert_eq!(reply["body"], "rust-text");
    let reply = client
        .delete("/echo", RequestBody::Bytes(b"rust-raw".to_vec()), options())
        .await
        .unwrap();
    let reply: Value = response_json(&reply).unwrap();
    assert_eq!(reply["method"], "DELETE");
    assert_eq!(reply["body"], "rust-raw");
    let reply = client.get("/echo", options()).await.unwrap();
    assert_eq!(response_json::<Value>(&reply).unwrap()["method"], "GET");
    for method in [Method::GET, Method::HEAD] {
        assert!(matches!(
            client
                .request(
                    method,
                    "/echo",
                    RequestBody::Text("rust-text".into()),
                    options()
                )
                .await,
            Err(RequestError::Transport(HttpError::InvalidRequest))
        ));
    }
    let reply = client
        .request(Method::OPTIONS, "/echo", RequestBody::Empty, options())
        .await
        .unwrap();
    assert_eq!(response_json::<Value>(&reply).unwrap()["method"], "OPTIONS");
    let reply = client.get("/empty", options()).await.unwrap();
    assert!(response_json::<Value>(&reply).is_none());
    let reply = client.get("/text", options()).await.unwrap();
    assert_eq!(response_text(&reply), "rust-text");
    assert_eq!(request_url(&reply).unwrap().path(), "/rust-api/text");
    assert!(response_json::<Value>(&reply).is_none());
    let empty_base = RequestOptions {
        base_url: Some(String::new()),
        ..RequestOptions::default()
    };
    let reply = client
        .get(&format!("{endpoint}/text"), empty_base)
        .await
        .unwrap();
    assert_eq!(response_text(&reply), "rust-text");
    let refusal = client.get("/refusal", options()).await.unwrap_err();
    assert_eq!(refusal.to_string(), "HTTP 422: Unprocessable Entity");
    assert!(!format!("{refusal:?}").contains("rust-private-fixture"));
    let response = refusal.response().unwrap();
    assert_eq!(request_url(response).unwrap().path(), "/rust-api/refusal");
    assert_eq!(response.headers()["x-rust-fixture"], "refusal");
    assert_eq!(
        response_json::<Value>(response).unwrap()["error"],
        "rust-private-fixture"
    );

    let mut timeout = options();
    timeout.timeout = Some(Duration::from_millis(10));
    assert!(matches!(
        client.get("/slow", timeout).await,
        Err(RequestError::Transport(HttpError::TimedOut))
    ));
    let cancelled = options();
    let signal = cancelled.cancel.clone();
    let (reply, ()) = tokio::join!(client.get("/slow", cancelled), async {
        tokio::time::sleep(Duration::from_millis(10)).await;
        signal.cancel();
    });
    assert!(matches!(reply, Err(RequestError::Cancelled)));

    let fallback = client.client();
    let refused: Arc<dyn HttpClient> = Arc::new(RefusingClient);
    client.set_client(refused.clone()).unwrap();
    assert!(client.has_client());
    assert!(matches!(
        client.get("/echo", options()).await,
        Err(RequestError::Transport(HttpError::Rejected(418)))
    ));
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(client.set_client(Arc::new(RefusingClient)).is_err());
    let former = client.replace_client(fallback.clone()).unwrap();
    assert!(Arc::ptr_eq(&former, &refused));
    assert!(Arc::ptr_eq(&client.client(), &fallback));
    assert_eq!(
        client.get("/echo", options()).await.unwrap().status(),
        StatusCode::OK
    );
    assert!(
        !application_client(&Registry::default())
            .unwrap()
            .has_client()
    );
    server.abort();
}

#[tokio::test]
async fn requests_keep_methods_bytes_status_and_path_segments() {
    let app = Router::new()
        .route(
            "/service/echo",
            post(|bytes: axum::body::Bytes| async move {
                (StatusCode::CREATED, [("x-rust-fixture", "echo")], bytes)
            }),
        )
        .route(
            "/service/items/{id}",
            get(|Path(id): Path<String>| async move { id }),
        )
        .route("/service/redirect", get(redirect))
        .route(
            "/service/protected",
            get(|headers: HeaderMap| async move {
                if headers.contains_key("authorization") {
                    StatusCode::OK
                } else {
                    StatusCode::UNAUTHORIZED
                }
            }),
        )
        .route(
            "/service/slow",
            get(|| async {
                tokio::time::sleep(Duration::from_secs(2)).await;
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/service", listener.local_addr().unwrap());
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let registry = Registry::default();
    registry.bond(
        HTTP,
        std::sync::Arc::new(Fetch::new(Duration::from_secs(5)).unwrap()),
    );
    let client = registry.require(HTTP).unwrap();
    let request = Request::post(format!("{endpoint}/echo"))
        .body(vec![0, 3, 250])
        .unwrap();
    let response = client.request(request, None).await.unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(response.headers()["x-rust-fixture"], "echo");
    assert_eq!(response.body(), &[0, 3, 250]);
    let slow = Request::get(format!("{endpoint}/slow"))
        .body(Vec::new())
        .unwrap();
    assert_eq!(
        client
            .request(slow, Some(Duration::from_millis(10)))
            .await
            .unwrap_err(),
        HttpError::TimedOut
    );

    let service = ServiceClient::new(
        &endpoint,
        Some((http::header::AUTHORIZATION, "Bearer rust-fixture".into())),
        Duration::from_secs(5),
    )
    .unwrap();
    let request = service
        .request(Method::GET, &["items", "rust-a/b?c"])
        .unwrap();
    let response = accepted(send(request).await.unwrap()).unwrap();
    assert_eq!(
        molecule_api_http::body(response).await.unwrap(),
        b"rust-a/b?c"
    );
    let request = service.request(Method::GET, &["redirect"]).unwrap();
    let response = send(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::TEMPORARY_REDIRECT);
    let request = service.request(Method::GET, &["protected"]).unwrap();
    assert_eq!(send(request).await.unwrap().status(), StatusCode::OK);
    assert!(matches!(
        service.request(Method::GET, &[".."]),
        Err(HttpError::InvalidRequest)
    ));
    task.abort();
}
