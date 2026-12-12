use std::sync::Arc;

use axum::{Extension, Router, extract::State, http::StatusCode, routing::post};
use chrono::{DateTime, TimeDelta, Utc};
use molecule_api::{
    analytics::Event,
    bond::Registry,
    database::DatabaseError,
    email::{Address, EmailTransport, Message, Recipients},
    i18n::{Interpolation, Values, interpolate},
    middleware::body::JsonBody,
    password::PasswordError,
};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use url::{Host, Url};

use super::{
    ApiFailure, Inner, ResultResponse, StartupError, check_account_rate_limit, normalized_email,
    response, track_user_event,
};
use crate::store::{ResetCredential, Store};

const RESET_LIFETIME: TimeDelta = TimeDelta::hours(1);

/// Password reset's delivery provider and canonical application origin.
pub struct PasswordResetEmail {
    transport: Arc<dyn EmailTransport>,
    origin: Option<Url>,
    from: String,
}

impl PasswordResetEmail {
    pub fn new(
        transport: Arc<dyn EmailTransport>,
        origin: Option<&str>,
        sender: Option<String>,
    ) -> Result<Self, StartupError> {
        let origin = origin
            .filter(|value| !value.is_empty())
            .map(canonical_origin)
            .transpose()?;
        let from = sender.filter(|value| !value.is_empty()).unwrap_or_else(|| {
            format!(
                "no-reply@{}",
                origin
                    .as_ref()
                    .and_then(Url::host_str)
                    .unwrap_or("localhost")
            )
        });
        Ok(Self {
            transport,
            origin,
            from,
        })
    }

    async fn send(&self, app_name: &str, email: String, token: &str) {
        let url = self.origin.clone().map(|mut url| {
            url.set_path("/reset-password");
            url.query_pairs_mut()
                .append_pair("token", token)
                .append_pair("email", &email);
            url.to_string()
        });
        let text_link = url
            .as_deref()
            .map(|url| render("user.email.passwordResetLink", "url", url))
            .unwrap_or_default();
        let html_link = url
            .as_deref()
            .map(|url| {
                render(
                    "user.email.passwordResetHtmlLink",
                    "url",
                    &url.replace('&', "&amp;"),
                )
            })
            .unwrap_or_default();
        let text = render("user.email.passwordResetText", "token", token);
        let html = render("user.email.passwordResetHtml", "token", token);
        let message = Message {
            from: Address::Plain(self.from.clone()),
            to: Recipients::One(Address::Plain(email)),
            cc: None,
            bcc: None,
            reply_to: None,
            subject: render("user.email.passwordResetSubject", "appName", app_name),
            text: Some(format!("{text}\n\n{text_link}")),
            html: Some(format!("{html}{html_link}")),
            attachments: Vec::new(),
            subject_key: Some("user.email.passwordResetSubject".into()),
            text_key: Some("user.email.passwordResetText".into()),
            html_key: Some("user.email.passwordResetHtml".into()),
        };
        let _ = self.transport.send_mail(message).await;
    }
}

fn render(key: &'static str, name: &str, value: &str) -> String {
    let english = molecule_api_catalogs::locale_catalog("@molecule/api-locales-user")
        .and_then(|catalog| catalog.get("en"))
        .and_then(|locale| locale.messages.get(key))
        .map_or(key, String::as_str);
    let values = Values::from([(name.to_owned(), Interpolation::Text(value.to_owned()))]);
    interpolate(english, &values)
}

fn canonical_origin(value: &str) -> Result<Url, StartupError> {
    let url = Url::parse(value).map_err(|_| StartupError::InvalidPasswordResetOrigin)?;
    let loopback = match url.host() {
        Some(Host::Domain("localhost")) => true,
        Some(Host::Ipv4(address)) => address.is_loopback(),
        Some(Host::Ipv6(address)) => address.is_loopback(),
        _ => false,
    };
    if url.host().is_none()
        || !(url.scheme() == "https" || (url.scheme() == "http" && loopback))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(StartupError::InvalidPasswordResetOrigin);
    }
    Ok(url)
}

pub(super) fn router(delivery: Option<Arc<PasswordResetEmail>>) -> Router<Arc<Inner>> {
    Router::new()
        .route("/users/forgot-password", post(forgot))
        .route("/users/reset-password", post(reset))
        .layer(Extension(delivery))
}

#[derive(Deserialize)]
struct Forgot {
    email: Option<String>,
}

async fn forgot(
    State(state): State<Arc<Inner>>,
    bonds: Option<Extension<Arc<Registry>>>,
    Extension(delivery): Extension<Option<Arc<PasswordResetEmail>>>,
    JsonBody { value, .. }: JsonBody<Forgot>,
) -> ResultResponse {
    let email = value
        .email
        .filter(|value| !value.is_empty())
        .ok_or(ApiFailure(
            StatusCode::BAD_REQUEST,
            "user.error.emailRequired",
            "Email is required.",
        ))?;
    let delivery = delivery.ok_or(ApiFailure(
        StatusCode::NOT_IMPLEMENTED,
        "user.error.passwordResetUnavailable",
        "Password reset is not available.",
    ))?;
    let bonds = bonds.as_ref().map(|Extension(b)| b);
    if let Some(email) = normalized_email(&email) {
        check_account_rate_limit(&state, bonds, &format!("auth:account:{email}"), 10).await?;
        let mut bytes = [0; 32];
        getrandom::fill(&mut bytes).map_err(|_| forgot_failed())?;
        let token = hex::encode(bytes);
        let issued = state
            .store
            .issue_password_reset(&email, &digest(&token))
            .await
            .map_err(|_| forgot_failed())?;
        if issued {
            delivery.send(&state.application_name, email, &token).await;
            track_user_event(
                &state,
                Event {
                    name: "user.password_reset_requested".to_owned(),
                    ..Event::default()
                },
            );
        }
    }
    Ok(response(StatusCode::OK, json!({ "success": true })))
}

#[derive(Deserialize)]
struct Reset {
    token: Option<String>,
    password: Option<String>,
}

async fn reset(
    State(state): State<Arc<Inner>>,
    JsonBody { value, .. }: JsonBody<Reset>,
) -> ResultResponse {
    let token = value
        .token
        .filter(|value| !value.is_empty())
        .ok_or(ApiFailure(
            StatusCode::BAD_REQUEST,
            "user.error.tokenRequired",
            "Token is required.",
        ))?;
    let password = value
        .password
        .filter(|value| !value.is_empty())
        .ok_or(ApiFailure(
            StatusCode::BAD_REQUEST,
            "user.error.newPasswordRequired",
            "New password is required.",
        ))?;
    match password.encode_utf16().count() {
        0..=7 => {
            return Err(ApiFailure(
                StatusCode::BAD_REQUEST,
                "user.error.passwordTooShort",
                "Password must be at least 8 characters",
            )
            .into());
        }
        1025.. => {
            return Err(ApiFailure(
                StatusCode::BAD_REQUEST,
                "user.error.passwordTooLong",
                "Password must be at most 1024 characters",
            )
            .into());
        }
        _ => {}
    }
    let credential = valid_credential(&state.store, &token)
        .await
        .map_err(|_| reset_failed())?
        .ok_or_else(invalid_token)?;
    let user_id = credential.id;
    let password = state
        .passwords
        .hash(password)
        .await
        .map_err(|error| match error {
            PasswordError::TooLong => ApiFailure(
                StatusCode::BAD_REQUEST,
                "user.error.passwordTooLong",
                "Password must be at most 72 UTF-8 bytes.",
            ),
            _ => reset_failed(),
        })?;
    if !state
        .store
        .consume_password_reset(credential, &password)
        .await
        .map_err(|_| reset_failed())?
    {
        return Err(invalid_token().into());
    }
    track_user_event(
        &state,
        Event {
            name: "user.password_reset_completed".to_owned(),
            user_id: Some(user_id.to_string()),
            ..Event::default()
        },
    );
    Ok(response(StatusCode::OK, json!({ "success": true })))
}

pub(super) async fn valid_credential(
    store: &Store,
    value: &str,
) -> Result<Option<ResetCredential>, DatabaseError> {
    Ok(store
        .find_password_reset(&digest(value))
        .await?
        .filter(|credential| {
            DateTime::parse_from_rfc3339(&credential.issued_at).is_ok_and(|issued| {
                let age = Utc::now().signed_duration_since(issued.with_timezone(&Utc));
                (TimeDelta::zero()..=RESET_LIFETIME).contains(&age)
            })
        }))
}

fn digest(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

fn forgot_failed() -> ApiFailure {
    ApiFailure(
        StatusCode::INTERNAL_SERVER_ERROR,
        "user.error.failedToProcessPasswordReset",
        "Failed to process password reset.",
    )
}

fn reset_failed() -> ApiFailure {
    ApiFailure(
        StatusCode::INTERNAL_SERVER_ERROR,
        "user.error.failedToUpdatePassword",
        "Failed to update password.",
    )
}

fn invalid_token() -> ApiFailure {
    ApiFailure(
        StatusCode::UNAUTHORIZED,
        "user.error.invalidToken",
        "Invalid token.",
    )
}
