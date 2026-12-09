use std::sync::Arc;

use axum::{
    Json, Router,
    extract::{OriginalUri, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use molecule_api::{
    bond::Registry,
    external_auth::{EXTERNAL_AUTH, ExternalAuthError, verify_user_token},
    secrets::SecretValue,
};
use molecule_api_external_auth_supabase::{Settings, Supabase};
use serde_json::json;
use tokio::{net::TcpListener, sync::mpsc};

type Call = (String, HeaderMap);

async fn vendor(
    State(observed): State<mpsc::UnboundedSender<Call>>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    let reply = match headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
    {
        Some("Bearer rust-user") => {
            Json(json!({"id":"rust-user-id","email":"rust-user@example.test"})).into_response()
        }
        Some("Bearer rust-user-no-email") => {
            Json(json!({"id":"rust-user-id-2","email":null})).into_response()
        }
        Some("Bearer rust-user-malformed-email") => {
            Json(json!({"id":"rust-user-id-3","email":42})).into_response()
        }
        Some("Bearer rust-error") => {
            (StatusCode::INTERNAL_SERVER_ERROR, "rust-credential-echo").into_response()
        }
        Some("Bearer rust-invalid-json") => {
            (StatusCode::OK, "rust-credential-echo").into_response()
        }
        Some("Bearer rust-empty-identity") => Json(json!({"id":""})).into_response(),
        Some("Bearer rust-service-key" | "Bearer rust-public-key") => {
            Json(json!([])).into_response()
        }
        _ => StatusCode::UNAUTHORIZED.into_response(),
    };
    observed.send((uri.path().to_owned(), headers)).unwrap();
    reply
}

#[tokio::test]
async fn supabase_verifies_only_through_the_bonded_project_and_separates_admin_credentials() {
    let (observed, mut calls) = mpsc::unbounded_channel();
    let router = Router::new()
        .route("/wire/auth/v1/user", get(vendor))
        .route("/wire/rest/v1/profiles", get(vendor))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/wire", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let config = Supabase::new(Settings {
        url: Some(url),
        anon_key: Some(SecretValue::new("rust-public-key")),
        service_role_key: Some(SecretValue::new("")),
    });
    let registry = Registry::default();
    let token = SecretValue::new("rust-user");
    assert!(matches!(
        verify_user_token(&registry, &token).await,
        Err(ExternalAuthError::MissingProvider(_))
    ));
    assert!(!config.has_service_role());
    assert!(matches!(
        config.service_client(),
        Err(ExternalAuthError::MissingConfiguration(
            "SUPABASE_SERVICE_ROLE_KEY"
        ))
    ));
    let provider = Arc::new(config);
    registry.bond(EXTERNAL_AUTH, provider.clone());
    let old_anon = provider.anon_client().unwrap();
    assert!(Arc::ptr_eq(&old_anon, &provider.anon_client().unwrap()));
    assert!(
        verify_user_token(&registry, &SecretValue::new(""))
            .await
            .unwrap()
            .is_none()
    );
    assert!(calls.try_recv().is_err());
    let identity = verify_user_token(&registry, &token).await.unwrap().unwrap();
    assert_eq!(
        serde_json::to_value(identity).unwrap(),
        json!({"userId":"rust-user-id","email":"rust-user@example.test"})
    );
    let (path, headers) = calls.try_recv().unwrap();
    assert_eq!(path, "/wire/auth/v1/user");
    assert_eq!(headers["apikey"], "rust-public-key");
    assert_eq!(headers[header::AUTHORIZATION], "Bearer rust-user");
    let anonymous = verify_user_token(&registry, &SecretValue::new("rust-user-no-email"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::to_value(anonymous).unwrap(),
        json!({"userId":"rust-user-id-2"})
    );
    calls.try_recv().unwrap();
    let malformed_email =
        verify_user_token(&registry, &SecretValue::new("rust-user-malformed-email"))
            .await
            .unwrap()
            .unwrap();
    assert_eq!(
        serde_json::to_value(malformed_email).unwrap(),
        json!({"userId":"rust-user-id-3"})
    );
    calls.try_recv().unwrap();
    for token in [
        "rust-denied",
        "rust-error",
        "rust-invalid-json",
        "rust-empty-identity",
    ] {
        assert!(
            verify_user_token(&registry, &SecretValue::new(token))
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(calls.try_recv().unwrap().1["apikey"], "rust-public-key");
    }
    assert!(
        verify_user_token(&registry, &SecretValue::new("rust-invalid\nheader"))
            .await
            .unwrap()
            .is_none()
    );
    assert!(calls.try_recv().is_err());
    provider.configure(Settings {
        service_role_key: Some(SecretValue::new("rust-service-key")),
        ..Settings::default()
    });
    assert!(provider.has_service_role());
    let new_anon = provider.anon_client().unwrap();
    assert!(!Arc::ptr_eq(&old_anon, &new_anon));
    let path = &["rest", "v1", "profiles"];
    for (client, key) in [
        (new_anon, "rust-public-key"),
        (provider.service_client().unwrap(), "rust-service-key"),
    ] {
        let response = client
            .request(Method::GET, path, None)
            .unwrap()
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let (target, headers) = calls.try_recv().unwrap();
        assert_eq!(target, "/wire/rest/v1/profiles");
        assert_eq!(headers["apikey"], key);
        assert_eq!(headers[header::AUTHORIZATION], format!("Bearer {key}"));
    }
    provider.reset();
    provider.configure(Settings {
        url: Some("http://non-loopback.example.test".to_owned()),
        anon_key: Some(SecretValue::new("rust-public-key")),
        ..Settings::default()
    });
    assert!(matches!(
        verify_user_token(&registry, &token).await,
        Err(ExternalAuthError::Transport(_))
    ));
    assert!(calls.try_recv().is_err());
    server.abort();
}
