use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use async_trait::async_trait;
use http::{HeaderMap, HeaderValue, Method, Request, Response, StatusCode, header};
use molecule_api::{
    bond::Registry,
    http::{
        ApplicationClient, CredentialsMode, HttpClient, HttpError, RequestBody, RequestError,
        RequestOptions, ResponseType, response_json,
    },
};
use serde_json::{Value, json};

#[derive(Default)]
struct CapturingClient {
    captured: Mutex<Vec<CapturedRequest>>,
    response_body: Mutex<Vec<u8>>,
    status: Mutex<StatusCode>,
}

struct CapturedRequest {
    uri: String,
    headers: HeaderMap,
    credentials: Option<CredentialsMode>,
    response_type: Option<ResponseType>,
}

impl CapturingClient {
    fn ok_json(body: &[u8]) -> Arc<Self> {
        Arc::new(Self {
            captured: Mutex::new(Vec::new()),
            response_body: Mutex::new(body.to_vec()),
            status: Mutex::new(StatusCode::OK),
        })
    }
}

#[async_trait]
impl HttpClient for CapturingClient {
    async fn request(
        &self,
        request: Request<Vec<u8>>,
        _timeout: Option<Duration>,
    ) -> Result<Response<Vec<u8>>, HttpError> {
        self.captured.lock().unwrap().push(CapturedRequest {
            uri: request.uri().to_string(),
            headers: request.headers().clone(),
            credentials: request.extensions().get::<CredentialsMode>().copied(),
            response_type: request.extensions().get::<ResponseType>().copied(),
        });
        let status = *self.status.lock().unwrap();
        let body = self.response_body.lock().unwrap().clone();
        Ok(Response::builder().status(status).body(body).unwrap())
    }
}

#[tokio::test]
async fn http_core_bonded_client_allows_relative_urls_and_preserves_caller_content_type() {
    let registry = Registry::default();
    let fallback = CapturingClient::ok_json(br#"{"ok":true}"#);
    let bonded = CapturingClient::ok_json(br#"{"ok":true}"#);
    let app = ApplicationClient::new(&registry, fallback.clone());

    // Without a bonded client, relative URLs without base_url are rejected
    let unbonded_err = app
        .get("/v1/users", RequestOptions::default())
        .await
        .unwrap_err();
    assert!(matches!(
        unbonded_err,
        RequestError::Transport(HttpError::InvalidRequest)
    ));

    // Without a bonded client, ApplicationClient still injects Content-Type for JSON bodies
    let _ = app
        .post(
            "https://api.example.test/items",
            RequestBody::Json(json!({"name": "a"})),
            RequestOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(
        fallback.captured.lock().unwrap()[0]
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("application/json")
    );

    // With a bonded client, relative URLs pass through (with query encoding & fragment stripped)
    // and Content-Type is NOT injected when the caller did not specify one.
    app.set_client(bonded.clone()).unwrap();
    let mut opts = RequestOptions {
        query: vec![("q".to_owned(), "hello world".to_owned())],
        credentials: Some(CredentialsMode::Include),
        response_type: Some(ResponseType::Json),
        ..RequestOptions::default()
    };
    let _ = app
        .post(
            "/v1/items?existing=1#frag",
            RequestBody::Json(json!({"name": "b"})),
            opts,
        )
        .await
        .unwrap();
    {
        let calls = bonded.captured.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].uri, "/v1/items?existing=1&q=hello%20world");
        assert!(calls[0].headers.get(header::CONTENT_TYPE).is_none());
        assert_eq!(calls[0].credentials, Some(CredentialsMode::Include));
        assert_eq!(calls[0].response_type, Some(ResponseType::Json));
    }

    // Explicit caller Content-Type is preserved verbatim
    opts = RequestOptions::default();
    opts.headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/merge-patch+json"),
    );
    let _ = app
        .patch("/v1/items/1", RequestBody::Json(json!({"name": "c"})), opts)
        .await
        .unwrap();
    assert_eq!(
        bonded.captured.lock().unwrap()[1]
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("application/merge-patch+json")
    );

    // Protocol-relative URLs are still rejected even when bonded
    let proto_rel = app
        .request(
            Method::GET,
            "//evil.example.test/leak",
            RequestBody::Empty,
            RequestOptions::default(),
        )
        .await
        .unwrap_err();
    assert!(matches!(
        proto_rel,
        RequestError::Transport(HttpError::InvalidRequest)
    ));
}

#[test]
fn http_core_response_json_and_error_classification_helpers_match_contract() {
    // 204 No Content -> Ok(None)
    let no_content = Response::builder()
        .status(StatusCode::NO_CONTENT)
        .body(b"ignored".to_vec())
        .unwrap();
    assert_eq!(response_json::<Value>(&no_content), Ok(None));

    // Empty body and BOM-only body -> Ok(None)
    let empty = Response::builder()
        .status(StatusCode::OK)
        .body(Vec::new())
        .unwrap();
    assert_eq!(response_json::<Value>(&empty), Ok(None));
    let bom_only = Response::builder()
        .status(StatusCode::OK)
        .body(b"\xef\xbb\xbf".to_vec())
        .unwrap();
    assert_eq!(response_json::<Value>(&bom_only), Ok(None));

    // Literal JSON `null` -> Ok(None)
    let json_null = Response::builder()
        .status(StatusCode::OK)
        .body(b"null".to_vec())
        .unwrap();
    assert_eq!(response_json::<Value>(&json_null), Ok(None));

    // Valid JSON object -> Ok(Some(value))
    let valid = Response::builder()
        .status(StatusCode::OK)
        .body(br#"{"count":3}"#.to_vec())
        .unwrap();
    assert_eq!(
        response_json::<Value>(&valid),
        Ok(Some(json!({"count": 3})))
    );

    // Malformed non-empty JSON -> Err(HttpError::InvalidResponse), NOT Ok(None)!
    let malformed = Response::builder()
        .status(StatusCode::OK)
        .body(b"{not valid json".to_vec())
        .unwrap();
    assert_eq!(
        response_json::<Value>(&malformed),
        Err(HttpError::InvalidResponse)
    );

    // Timeout and cancellation helpers on HttpError & RequestError
    assert!(HttpError::TimedOut.is_timeout());
    assert!(!HttpError::Unavailable.is_timeout());
    assert!(!HttpError::TimedOut.is_cancelled());

    let req_timeout = RequestError::Transport(HttpError::TimedOut);
    assert!(req_timeout.is_timeout());
    assert!(!req_timeout.is_cancelled());

    let req_cancelled = RequestError::Cancelled;
    assert!(req_cancelled.is_cancelled());
    assert!(!req_cancelled.is_timeout());
}
