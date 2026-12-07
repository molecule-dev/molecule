//! Stripe Identity verification sessions and signed webhook events.

use std::{collections::BTreeMap, time::Duration};

use async_trait::async_trait;
use chrono::Utc;
use http::{HeaderMap, HeaderValue, Method, header};
use molecule_api::{
    http::HttpError,
    kyc::{
        CreateSession, Event, EventKind, KycError, KycProvider, Session, SessionStatus, Status,
        VerificationType,
    },
    payments::PaymentError,
    secrets::SecretValue,
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, json, send};
use molecule_api_payments_stripe::verify_webhook;
use serde::Deserialize;
use serde_json::{Map, Value};
use url::{Url, form_urlencoded::Serializer};

const SESSION_PATH: &[&str] = &["v1", "identity", "verification_sessions"];
const USER_KEY: &str = "molecule_user_id";
const TYPE_KEY: &str = "molecule_verification_type";

pub struct StripeIdentityConfig {
    pub base_url: String,
    pub api_version: String,
    pub timeout: Duration,
    pub webhook_tolerance: Duration,
}

impl Default for StripeIdentityConfig {
    fn default() -> Self {
        Self {
            base_url: "https://api.stripe.com".to_owned(),
            api_version: "2024-06-20".to_owned(),
            timeout: Duration::from_secs(15),
            webhook_tolerance: Duration::from_secs(300),
        }
    }
}

pub struct StripeIdentity {
    client: Option<ServiceClient>,
    api_version: HeaderValue,
    signing_secret: Option<SecretValue>,
    tolerance: Duration,
}

impl StripeIdentity {
    pub fn new(
        key: Option<SecretValue>,
        signing_secret: Option<SecretValue>,
        config: StripeIdentityConfig,
    ) -> Result<Self, KycError> {
        let url = Url::parse(&config.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        let api_version = HeaderValue::from_str(&config.api_version)
            .map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&url) || config.api_version.is_empty() || config.timeout.is_zero() {
            return Err(HttpError::InvalidConfiguration.into());
        }
        let client = key
            .filter(|value| !value.expose().is_empty())
            .map(|value| {
                ServiceClient::new(
                    url.as_str(),
                    Some((header::AUTHORIZATION, format!("Bearer {}", value.expose()))),
                    config.timeout,
                )
            })
            .transpose()?;
        Ok(Self {
            client,
            api_version,
            signing_secret: signing_secret.filter(|value| !value.expose().is_empty()),
            tolerance: config.webhook_tolerance,
        })
    }

    pub fn from_env() -> Result<Self, KycError> {
        Self::new(
            std::env::var("STRIPE_SECRET_KEY")
                .ok()
                .map(SecretValue::new),
            std::env::var("STRIPE_IDENTITY_WEBHOOK_SECRET")
                .ok()
                .map(SecretValue::new),
            StripeIdentityConfig::default(),
        )
    }

    async fn stripe(
        &self,
        method: Method,
        route: &[&str],
        form: Option<String>,
    ) -> Result<StripeSession, KycError> {
        let client = self
            .client
            .as_ref()
            .ok_or(KycError::MissingCredential("STRIPE_SECRET_KEY"))?;
        let mut path = SESSION_PATH.to_vec();
        path.extend_from_slice(route);
        let mut request = client
            .request(method.clone(), &path)?
            .header(header::ACCEPT, "application/json")
            .header("stripe-version", self.api_version.clone());
        if method == Method::POST {
            request = request.header(header::CONTENT_TYPE, "application/x-www-form-urlencoded");
        }
        if let Some(form) = form {
            request = request.body(form);
        }
        Ok(json(accepted(send(request).await?)?).await?)
    }

    pub fn process_webhook_at(
        &self,
        headers: &HeaderMap,
        payload: &[u8],
        now_unix: i64,
    ) -> Result<Event, KycError> {
        let key = self
            .signing_secret
            .as_ref()
            .ok_or(KycError::MissingCredential(
                "STRIPE_IDENTITY_WEBHOOK_SECRET",
            ))?;
        let signature = headers
            .get("stripe-signature")
            .and_then(|value| value.to_str().ok())
            .ok_or(KycError::InvalidSignature)?;
        let signed = verify_webhook(
            key.expose().as_bytes(),
            payload,
            signature,
            now_unix,
            self.tolerance,
        )
        .map_err(|error| match error {
            PaymentError::ExpiredSignature => KycError::ExpiredSignature,
            PaymentError::InvalidEvent => KycError::InvalidEvent,
            _ => KycError::InvalidSignature,
        })?;
        let kind = match signed.kind.as_str() {
            "identity.verification_session.verified" => EventKind::Verified,
            "identity.verification_session.requires_input" => EventKind::RequiresInput,
            "identity.verification_session.canceled" => EventKind::Canceled,
            _ => return Err(KycError::UnsupportedEvent),
        };
        let row: StripeSession =
            serde_json::from_value(signed.data.object).map_err(|_| KycError::InvalidEvent)?;
        if row.id.is_empty() {
            return Err(KycError::InvalidEvent);
        }
        let type_checked = row.kind();
        let raw: Map<String, Value> =
            serde_json::from_slice(payload).map_err(|_| KycError::InvalidEvent)?;
        let user_id = row
            .metadata
            .as_ref()
            .and_then(|values| values.get(USER_KEY))
            .cloned();
        let (last_error_code, last_error_reason) = row
            .last_error
            .map(|error| (error.code, error.reason))
            .unwrap_or_default();
        Ok(Event {
            kind,
            session_id: row.id,
            user_id,
            verification_type: type_checked,
            metadata: row.metadata,
            last_error_code,
            last_error_reason,
            raw: Some(raw),
        })
    }
}

#[derive(Deserialize)]
struct StripeSession {
    id: String,
    url: Option<String>,
    expires_at: Option<u64>,
    status: Option<String>,
    #[serde(rename = "type")]
    type_name: Option<String>,
    metadata: Option<BTreeMap<String, String>>,
    last_error: Option<LastError>,
}

#[derive(Deserialize)]
struct LastError {
    code: Option<String>,
    reason: Option<String>,
}

impl StripeSession {
    fn kind(&self) -> Option<VerificationType> {
        match self.type_name.as_deref() {
            Some("document") => Some(VerificationType::Document),
            Some("id_number") => Some(VerificationType::IdNumber),
            Some("address") => Some(VerificationType::Address),
            _ => None,
        }
    }

    fn status(self) -> Result<SessionStatus, KycError> {
        if self.id.is_empty() {
            return Err(HttpError::InvalidResponse.into());
        }
        let kind = self.kind();
        let status = match self.status.as_deref() {
            Some("verified") => Status::Verified,
            Some("canceled") => Status::Canceled,
            Some("processing") => Status::Processing,
            Some("requires_input" | "requires_action") => Status::RequiresInput,
            _ => Status::Pending,
        };
        let (last_error_code, last_error_reason) = self
            .last_error
            .map(|error| (error.code, error.reason))
            .unwrap_or_default();
        Ok(SessionStatus {
            session_id: self.id,
            status,
            kind,
            last_error_code,
            last_error_reason,
        })
    }
}

fn verification_type(kind: VerificationType) -> &'static str {
    match kind {
        VerificationType::Document => "document",
        VerificationType::IdNumber => "id_number",
        VerificationType::Address => "address",
    }
}

fn create_form(options: &CreateSession) -> Result<String, KycError> {
    if options.user_id.is_empty() {
        return Err(HttpError::InvalidRequest.into());
    }
    let kind = verification_type(options.kind);
    let mut serializer = Serializer::new(String::new());
    serializer.extend_pairs([
        ("type", kind),
        ("metadata[molecule_user_id]", &options.user_id),
        ("metadata[molecule_verification_type]", kind),
    ]);
    if let Some(return_url) = options.return_url.as_deref().filter(|url| !url.is_empty()) {
        serializer.append_pair("return_url", return_url);
    }
    for (key, value) in &options.metadata {
        if key.contains(['[', ']']) {
            return Err(HttpError::InvalidRequest.into());
        }
        if key != USER_KEY && key != TYPE_KEY {
            serializer.append_pair(&format!("metadata[{key}]"), value);
        }
    }
    Ok(serializer.finish())
}

#[async_trait]
impl KycProvider for StripeIdentity {
    async fn create_session(&self, options: &CreateSession) -> Result<Session, KycError> {
        let row = self
            .stripe(Method::POST, &[], Some(create_form(options)?))
            .await?;
        if row.id.is_empty() {
            return Err(HttpError::InvalidResponse.into());
        }
        let expires_at = row
            .expires_at
            .filter(|value| *value != 0)
            .map(|value| value.checked_mul(1000).ok_or(HttpError::InvalidResponse))
            .transpose()?;
        Ok(Session {
            session_id: row.id,
            url: row.url.map(SecretValue::new),
            expires_at,
        })
    }

    async fn get_status(&self, id: &str) -> Result<SessionStatus, KycError> {
        self.stripe(Method::GET, &[id], None).await?.status()
    }

    async fn cancel_session(&self, id: &str) -> Result<SessionStatus, KycError> {
        match self.stripe(Method::POST, &[id, "cancel"], None).await {
            Ok(raw) => raw.status(),
            Err(original @ KycError::Transport(HttpError::Rejected(400 | 409))) => {
                match self.get_status(id).await {
                    Ok(status) if status.status == Status::Canceled => Ok(status),
                    _ => Err(original),
                }
            }
            Err(error) => Err(error),
        }
    }

    fn process_webhook(&self, headers: &HeaderMap, payload: &[u8]) -> Result<Event, KycError> {
        self.process_webhook_at(headers, payload, Utc::now().timestamp())
    }
}
