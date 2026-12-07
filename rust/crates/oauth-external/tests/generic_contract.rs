use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::{Engine, engine::general_purpose::STANDARD};
use molecule_api::bond::Registry;
use molecule_api::http::HttpError;
use molecule_api::oauth_client::{
    AuthorizeOptions, Config, ExchangeOptions, HttpMethod, OAUTH_CLIENT, RequestBody,
    RequestOptions, ResponseBody,
};
use molecule_api::secrets::SecretValue;
use molecule_api_oauth_external::client::{ClientAuthentication, GenericOAuth, GenericOptions};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use url::Url;

async fn token(headers: HeaderMap, body: String) -> Response {
    assert_eq!(
        headers[header::CONTENT_TYPE],
        "application/x-www-form-urlencoded"
    );
    let body = form(&body);
    check_client(&headers, &body);
    match body["grant_type"].as_str() {
        "authorization_code" if body["code"] == "rust-rejected" => Json(json!({"error":"bad_verification_code","error_description":"a deliberately private value"})).into_response(),
        "authorization_code" => {
            assert_eq!(body["code"], "rust-code&+");
            assert_eq!(body["code_verifier"], "rust-verifier");
            assert_eq!(body["redirect_uri"], "https://rust-app.example/oauth");
            assert_eq!(body["audience"], "rust-audience");
            ([(header::CONTENT_TYPE,"application/x-www-form-urlencoded")],"access_token=rust-access&refresh_token=rust-refresh&expires_in=300&scope=read+write").into_response()
        }
        "refresh_token" => {
            assert_eq!(body["refresh_token"], "rust-refresh");
            Json(json!({"access_token":"rust-new","expires_in":120,"token_type":"Bearer"})).into_response()
        }
        _ => StatusCode::NOT_IMPLEMENTED.into_response(),
    }
}

async fn revoke(
    State(revocations): State<Arc<AtomicUsize>>,
    headers: HeaderMap,
    body: String,
) -> StatusCode {
    let body = form(&body);
    check_client(&headers, &body);
    assert_eq!(body["token"], "rust-new");
    revocations.fetch_add(1, Ordering::SeqCst);
    StatusCode::NO_CONTENT
}

async fn resource(headers: HeaderMap, Json(data): Json<Value>) -> Json<Value> {
    assert_eq!(headers[header::AUTHORIZATION], "Bearer rust-new");
    assert_eq!(headers["x-rust-fixture"], "present");
    Json(data)
}

async fn plain(headers: HeaderMap) -> &'static str {
    assert_eq!(headers[header::AUTHORIZATION], "Bearer rust-new");
    "rust-text"
}

fn form(body: &str) -> BTreeMap<String, String> {
    url::form_urlencoded::parse(body.as_bytes())
        .into_owned()
        .collect()
}

fn check_client(headers: &HeaderMap, body: &BTreeMap<String, String>) {
    assert!(matches!(
        headers[header::USER_AGENT].to_str().unwrap(),
        "molecule-oauth-client/1.0" | "rust-client-test"
    ));
    if let Some(auth) = headers.get(header::AUTHORIZATION) {
        let encoded = auth.to_str().unwrap().strip_prefix("Basic ").unwrap();
        assert_eq!(
            STANDARD.decode(encoded).unwrap(),
            b"rust-client:rust-secret:"
        );
        assert!(!body.contains_key("client_id"));
        assert!(!body.contains_key("client_secret"));
    } else {
        assert_eq!(body["client_id"], "rust-client");
        assert_eq!(body["client_secret"], "rust-secret:");
    }
}

#[tokio::test]
async fn generic_oauth_exchanges_form_and_json_tokens_and_revokes_using_both_auth_methods() {
    let revocations = Arc::new(AtomicUsize::new(0));
    let router = Router::new()
        .route("/token", post(token))
        .route("/revoke", post(revoke))
        .route("/json", post(resource))
        .route("/text", get(plain))
        .with_state(revocations.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let config = Config {
        id: "rust-example".to_owned(),
        client_id: "rust-client".to_owned(),
        client_secret: SecretValue::new("rust-secret:"),
        authorization_url: base.join("authorize?preserve=1&client_id=bad").unwrap(),
        token_url: base.join("token").unwrap(),
        revocation_url: Some(base.join("revoke").unwrap()),
        redirect_uri: Url::parse("https://rust-app.example/oauth").unwrap(),
        scopes: vec!["read".to_owned(), "write".to_owned()],
        scope_delimiter: Some(",".to_owned()),
    };
    for auth in [ClientAuthentication::Body, ClientAuthentication::Basic] {
        let registry = Registry::default();
        assert!(registry.get(OAUTH_CLIENT).is_none());
        let client = Arc::new(
            GenericOAuth::new(GenericOptions {
                authentication: auth,
                user_agent: "rust-client-test".parse().unwrap(),
                ..GenericOptions::default()
            })
            .unwrap(),
        );
        registry.bond(OAUTH_CLIENT, client);
        let client = registry.require(OAUTH_CLIENT).unwrap();
        let url = client
            .authorize_url(
                &config,
                AuthorizeOptions {
                    state: Some("rust-state".to_owned()),
                    code_challenge: Some("rust-challenge".to_owned()),
                    additional_params: BTreeMap::from([(
                        "prompt".to_owned(),
                        "consent".to_owned(),
                    )]),
                    ..AuthorizeOptions::default()
                },
            )
            .unwrap();
        let query = url.query_pairs().into_owned().collect::<BTreeMap<_, _>>();
        assert_eq!(query["client_id"], "rust-client");
        assert_eq!(query["scope"], "read,write");
        assert_eq!(query["code_challenge_method"], "S256");
        assert_eq!(query["prompt"], "consent");
        assert_eq!(query["preserve"], "1");
        assert!(!query.contains_key("client_secret"));
        assert!(matches!(
            client.authorize_url(
                &config,
                AuthorizeOptions {
                    additional_params: BTreeMap::from([(
                        "redirect_uri".to_owned(),
                        "https://other.example/".to_owned()
                    )]),
                    ..AuthorizeOptions::default()
                }
            ),
            Err(HttpError::InvalidRequest)
        ));
        let tokens = client
            .get_token(
                &config,
                &SecretValue::new("rust-code&+"),
                ExchangeOptions {
                    code_verifier: Some(SecretValue::new("rust-verifier")),
                    additional_params: BTreeMap::from([(
                        "audience".to_owned(),
                        "rust-audience".to_owned(),
                    )]),
                },
            )
            .await
            .unwrap();
        assert_eq!(tokens.expires_in, Some(300));
        assert!(tokens.expires_at.is_some());
        assert_eq!(tokens.scope.as_deref(), Some("read write"));
        assert!(!format!("{tokens:?}").contains("rust-access"));
        let latest = client
            .refresh_token(&config, &tokens.refresh_token.unwrap())
            .await
            .unwrap();
        assert_eq!(latest.expires_in, Some(120));
        let mut options = RequestOptions {
            method: HttpMethod::Post,
            body: Some(RequestBody::Json(json!({"hello":"rust-resource"}))),
            ..RequestOptions::default()
        };
        options
            .headers
            .insert("x-rust-fixture", "present".parse().unwrap());
        assert!(
            matches!(client.request(&latest,&base.join("json").unwrap(),options).await,Ok(ResponseBody::Json(body)) if body==json!({"hello":"rust-resource"}))
        );
        assert!(
            matches!(client.request(&latest,&base.join("text").unwrap(),RequestOptions::default()).await,Ok(ResponseBody::Text(body)) if body=="rust-text")
        );
        let mut conflicting = RequestOptions::default();
        conflicting
            .headers
            .insert(header::AUTHORIZATION, "Basic rejected".parse().unwrap());
        assert!(matches!(
            client
                .request(&latest, &base.join("text").unwrap(), conflicting)
                .await,
            Err(HttpError::InvalidRequest)
        ));
        assert!(matches!(
            client
                .get_token(
                    &config,
                    &SecretValue::new("rust-rejected"),
                    ExchangeOptions::default()
                )
                .await,
            Err(HttpError::Rejected(200))
        ));
        client
            .revoke_token(&config, &latest.access_token)
            .await
            .unwrap();
    }
    assert_eq!(revocations.load(Ordering::SeqCst), 2);
    task.abort();
}
