use std::{
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

use axum::http::{HeaderMap, HeaderValue, header};
use base64::Engine;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use hmac::{Hmac, Mac};
use molecule_api::middleware::cookies::CookieParser;
use serde_json::json;

#[test]
fn hono_webcrypto_and_rust_verify_cookie_signatures_across_key_rotation() {
    let value = "j:{\"name\":\"rust-雪.part\"}";
    let current = "rust-cookie-current-fixture";
    let previous = "rust-cookie-previous-fixture";
    let parser = CookieParser::with_signing_keys(vec![current.into(), previous.into()]).unwrap();
    let signed = parser.sign(value).unwrap();
    assert!(CookieParser::default().sign(value).is_err());
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/hono-cookie-fixture.mjs");
    let mut child = Command::new("node")
        .arg(file)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(
            json!({"value":value,"rust":signed,"current":current,"previous":previous})
                .to_string()
                .as_bytes(),
        )
        .unwrap();
    let result = child.wait_with_output().unwrap();
    assert!(result.status.success());
    let result: serde_json::Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(result["accepted"], true);
    assert_eq!(result["acceptedByPrevious"], false);
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        result["header"].as_str().unwrap().parse().unwrap(),
    );
    let cookies = parser.parse(&headers);
    assert_eq!(
        cookies.get_signed("old"),
        Some(&json!({"name":"rust-雪.part"}))
    );
    assert_eq!(cookies.get_signed("invalid"), Some(&json!(false)));
    for name in ["current", "old", "invalid"] {
        assert_eq!(cookies.get_signed(name), Some(&result["signed"][name]));
        assert!(cookies.get(name).is_none());
    }
    for name in ["first", "data", "falsy"] {
        assert_eq!(cookies.get(name), Some(&result["plain"][name]));
    }
    let current_only = CookieParser::with_signing_keys(vec![current.into()]).unwrap();
    assert_eq!(
        current_only.parse(&headers).get_signed("old"),
        Some(&json!(false))
    );
}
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
            AxumCookieParser, COOKIE_PARSER, COOKIE_PARSER_FACTORY, CookieOptions,
            CookieParserError, Cookies, create_cookie_parser,
        },
        secrets::SecretValue,
    };
    use serde_json::{Value, json};
    use tower::ServiceExt;

    let registry = Arc::new(Registry::default());
    assert!(registry.get(COOKIE_PARSER).is_none());
    assert!(matches!(
        create_cookie_parser(&registry, CookieOptions::default()),
        Err(CookieParserError::MissingFactory(_))
    ));
    registry.bond(COOKIE_PARSER_FACTORY, Arc::new(AxumCookieParser));
    assert!(matches!(
        create_cookie_parser(
            &registry,
            CookieOptions {
                signing_keys: Some(vec![]),
                ..CookieOptions::default()
            }
        ),
        Err(CookieParserError::InvalidSigningKeys(_))
    ));
    let parser = create_cookie_parser(
        &registry,
        CookieOptions {
            signing_keys: Some(vec![SecretValue::new("rust-cookie-key")]),
            decoder: Some(Arc::new(|value| {
                value.strip_prefix("rust-encoded:").map(str::to_owned)
            })),
        },
    )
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
