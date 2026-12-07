use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::Path;
use axum::http::{HeaderMap, Method, Request, Response, StatusCode};
use axum::routing::{get, post};
use molecule_api::bond::Registry;
use molecule_api::http::{HTTP, HttpError};
use molecule_api_http::{Fetch, ServiceClient, accepted, send};
use tokio::net::TcpListener;

async fn redirect() -> Response<Body> {
    Response::builder()
        .status(StatusCode::TEMPORARY_REDIRECT)
        .header("location", "/service/protected")
        .body(Body::empty())
        .unwrap()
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
