use axum::http::{HeaderMap, HeaderValue, header};
use base64::Engine;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use hmac::{Hmac, Mac};
use molecule_api::middleware::cookies::CookieParser;
use serde_json::json;
use sha2::Sha256;

#[test]
fn parses_rotated_signatures_json_and_malformed_wire_values() {
    let old = b"previous cookie test key";
    let current = b"current cookie test key";
    let payload = r#"j:{"id":9}"#;
    let mut mac = Hmac::<Sha256>::new_from_slice(old).unwrap();
    mac.update(payload.as_bytes());
    let signature = STANDARD_NO_PAD.encode(mac.finalize().into_bytes());
    let mut headers = HeaderMap::new();
    headers.append(header::COOKIE, HeaderValue::from_str(&format!(
        "signed=s:{payload}.{signature}; signed=second; tampered=s:changed.{signature}; encoded=foo%2C%ZZ%20; falsy=j:false"
    )).unwrap());
    let parser = CookieParser::with_signing_keys(vec![current.to_vec(), old.to_vec()]).unwrap();
    let cookies = parser.parse(&headers);
    assert!(cookies.get("signed").is_none());
    assert!(cookies.get("tampered").is_none());
    assert_eq!(cookies.get_signed("signed"), Some(&json!({"id": 9})));
    assert_eq!(cookies.get_signed("tampered"), Some(&json!(false)));
    assert_eq!(cookies.get("encoded"), Some(&json!("foo%2C%ZZ%20")));
    assert_eq!(cookies.get("falsy"), Some(&json!("j:false")));
    assert!(CookieParser::with_signing_keys(vec![Vec::new()]).is_err());
}

#[test]
fn custom_decoder_and_repeat_headers_use_the_first_value() {
    let parser = CookieParser::default()
        .with_decoder(|value| value.strip_prefix("custom:").map(str::to_owned));
    let mut headers = HeaderMap::new();
    headers.append(
        header::COOKIE,
        HeaderValue::from_static("first=custom:value; raw=%40"),
    );
    headers.append(
        header::COOKIE,
        HeaderValue::from_static("first=other; second=custom:j:9"),
    );
    let cookies = parser.parse(&headers);
    assert_eq!(cookies.get("first"), Some(&json!("value")));
    assert_eq!(cookies.get("second"), Some(&json!(9)));
    assert_eq!(cookies.get("raw"), Some(&json!("%40")));
}

#[tokio::test]
async fn axum_cookie_factory_binds_custom_decoding_and_rejects_empty_keys() {
    use std::sync::Arc;

    use axum::{
        Extension, Json, Router,
        body::{Body, to_bytes},
        http::{Request, header},
        routing::get,
    };
    use molecule_api::{
        bond::Registry,
        middleware::cookies::{
            AxumCookieParser, COOKIE_PARSER, COOKIE_PARSER_FACTORY, CookieOptions, Cookies,
        },
        secrets::SecretValue,
    };
    use serde_json::{Value, json};
    use tower::ServiceExt;

    let registry = Arc::new(Registry::default());
    assert!(registry.get(COOKIE_PARSER).is_none());
    registry.bond(COOKIE_PARSER_FACTORY, Arc::new(AxumCookieParser));
    let factory = registry.require(COOKIE_PARSER_FACTORY).unwrap();
    assert!(
        factory
            .create(CookieOptions {
                signing_keys: Some(vec![]),
                ..CookieOptions::default()
            })
            .is_err()
    );
    let parser = factory
        .create(CookieOptions {
            signing_keys: Some(vec![SecretValue::new("rust-cookie-key")]),
            decoder: Some(Arc::new(|value| {
                value.strip_prefix("rust-encoded:").map(str::to_owned)
            })),
        })
        .unwrap();
    registry.bond(COOKIE_PARSER, Arc::new(parser));
    let router = Router::new()
        .route(
            "/",
            get(|cookies: Cookies| async move {
                Json(json!({"value":cookies.get("fixture"),"signed":cookies.get_signed("sig")}))
            }),
        )
        .layer(Extension(registry));
    let request = Request::get("/")
        .header(
            header::COOKIE,
            "fixture=rust-encoded:rust-content; sig=s:rust-wrong.bad",
        )
        .body(Body::empty())
        .unwrap();
    let response = router.oneshot(request).await.unwrap();
    let result: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 1024).await.unwrap()).unwrap();
    assert_eq!(result, json!({"value":"rust-content","signed":false}));
}
