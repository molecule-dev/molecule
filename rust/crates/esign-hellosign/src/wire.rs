use std::collections::BTreeMap;

use chrono::{DateTime, SecondsFormat, Utc};
use hmac::{Hmac, Mac};
use molecule_api::{
    esign::{
        NewRequest, Prefill, RequestStatus, SignatureRequest, Signer, SignerStatus,
        SignerWithStatus, WebhookEvent, WebhookKind,
    },
    http::HttpError,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::Sha256;

#[derive(Deserialize)]
pub(crate) struct Response {
    pub(crate) signature_request: RawRequest,
}

#[derive(Deserialize)]
pub(crate) struct RawRequest {
    pub(crate) signature_request_id: String,
    #[serde(default)]
    is_complete: bool,
    #[serde(default)]
    is_declined: bool,
    #[serde(default)]
    has_error: bool,
    #[serde(default, alias = "is_canceled")]
    is_cancelled: bool,
    #[serde(default)]
    is_expired: bool,
    #[serde(default)]
    signatures: Vec<RawSigner>,
}

#[derive(Deserialize)]
struct RawSigner {
    signature_id: Option<String>,
    signer_email_address: Option<String>,
    signer_name: Option<String>,
    signer_role: Option<String>,
    status_code: Option<String>,
    signed_at: Option<i64>,
}

impl RawSigner {
    fn status(&self) -> SignerStatus {
        match self.status_code.as_deref() {
            Some("signed") => SignerStatus::Signed,
            Some("declined" | "on_hold") => SignerStatus::Declined,
            Some("expired") => SignerStatus::Expired,
            _ => SignerStatus::Pending,
        }
    }

    fn normalize(&self) -> Result<SignerWithStatus, HttpError> {
        let signed_at = self
            .signed_at
            .map(|seconds| {
                DateTime::<Utc>::from_timestamp(seconds, 0)
                    .map(|time| time.to_rfc3339_opts(SecondsFormat::Millis, true))
                    .ok_or(HttpError::InvalidResponse)
            })
            .transpose()?;
        Ok(SignerWithStatus {
            signer: Signer {
                email: self.signer_email_address.clone().unwrap_or_default(),
                name: self.signer_name.clone().unwrap_or_default(),
                role: self.signer_role.clone().filter(|role| !role.is_empty()),
            },
            status: self.status(),
            signed_at,
        })
    }
}

impl RawRequest {
    fn status(&self) -> RequestStatus {
        if self.is_declined {
            RequestStatus::Declined
        } else if self.is_complete {
            RequestStatus::Signed
        } else if self.has_error || self.is_cancelled {
            RequestStatus::Cancelled
        } else if self.is_expired {
            RequestStatus::Expired
        } else {
            RequestStatus::AwaitingSignatures
        }
    }

    pub(crate) fn normalize(self) -> Result<SignatureRequest, HttpError> {
        if super::validate_id(&self.signature_request_id).is_err() {
            return Err(HttpError::InvalidResponse);
        }
        let signers = self
            .signatures
            .iter()
            .map(RawSigner::normalize)
            .collect::<Result<Vec<_>, _>>()?;
        let status = self.status();
        let signed_at = (status == RequestStatus::Signed)
            .then(|| {
                signers
                    .iter()
                    .filter_map(|signer| signer.signed_at.as_deref())
                    .max()
                    .map(str::to_owned)
            })
            .flatten();
        Ok(SignatureRequest {
            id: self.signature_request_id,
            status,
            signers,
            signed_at,
        })
    }
}

#[derive(Serialize)]
struct JsonRequest<'a> {
    title: &'a str,
    subject: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<&'a str>,
    signers: Vec<JsonSigner<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cc_email_addresses: Option<&'a [String]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    file_url: Option<[&'a str; 1]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    template_ids: Option<[&'a str; 1]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    custom_fields: Option<Vec<CustomField<'a>>>,
}

#[derive(Serialize)]
struct JsonSigner<'a> {
    name: &'a str,
    email_address: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    role: Option<String>,
}

#[derive(Serialize)]
struct CustomField<'a> {
    name: &'a str,
    value: &'a Prefill,
}

fn common(input: &NewRequest) -> JsonRequest<'_> {
    JsonRequest {
        title: &input.title,
        subject: &input.title,
        message: input.message.as_deref(),
        cc_email_addresses: input.ccs.as_deref(),
        signers: input
            .signers
            .iter()
            .map(|signer| JsonSigner {
                name: &signer.name,
                email_address: &signer.email,
                role: signer.role.clone().filter(|role| !role.is_empty()),
            })
            .collect(),
        file_url: None,
        template_ids: None,
        custom_fields: None,
    }
}

pub(crate) fn url_request<'a>(input: &'a NewRequest, url: &'a str) -> impl Serialize + 'a {
    JsonRequest {
        file_url: Some([url]),
        ..common(input)
    }
}

pub(crate) fn template_request<'a>(
    input: &'a NewRequest,
    template_id: &'a str,
    prefill: Option<&'a BTreeMap<String, Prefill>>,
) -> impl Serialize + 'a {
    let mut request = common(input);
    request.template_ids = Some([template_id]);
    request.custom_fields = prefill.map(|fields| {
        fields
            .iter()
            .map(|(name, value)| CustomField { name, value })
            .collect()
    });
    for (index, signer) in request.signers.iter_mut().enumerate() {
        signer
            .role
            .get_or_insert_with(|| format!("Signer {}", index + 1));
    }
    request
}

#[derive(Deserialize)]
struct Incoming {
    event: IncomingEvent,
    #[serde(default)]
    signature_request: Option<IncomingRequest>,
}

#[derive(Deserialize)]
struct IncomingEvent {
    event_type: String,
    event_time: Timestamp,
    event_hash: String,
    event_metadata: Option<EventMetadata>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Timestamp {
    Text(String),
    Seconds(u64),
}

#[derive(Deserialize)]
struct IncomingRequest {
    #[serde(default)]
    signature_request_id: String,
}

#[derive(Deserialize)]
struct EventMetadata {
    related_signature_id: Option<String>,
}

pub(crate) struct Callback {
    pub(crate) request_id: String,
    pub(crate) kind: WebhookKind,
    related_signer: Option<String>,
    pub(crate) raw: Value,
}

impl Callback {
    pub(crate) fn verify(payload: Value, key: &[u8]) -> Result<Self, HttpError> {
        let payload = match payload.get("json").and_then(Value::as_str) {
            Some(record) => serde_json::from_str(record).map_err(|_| HttpError::InvalidRequest)?,
            None => payload,
        };
        let parsed: Incoming =
            serde_json::from_value(payload.clone()).map_err(|_| HttpError::InvalidRequest)?;
        let event = parsed.event;
        let timestamp = match event.event_time {
            Timestamp::Text(value) => value,
            Timestamp::Seconds(value) => value.to_string(),
        };
        if timestamp.is_empty()
            || timestamp.len() > 20
            || !timestamp.bytes().all(|byte| byte.is_ascii_digit())
            || event.event_type.is_empty()
            || event.event_type.len() > 128
            || !event
                .event_type
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        {
            return Err(HttpError::InvalidRequest);
        }
        if event.event_hash.is_empty() {
            return Err(HttpError::InvalidRequest);
        }
        let digest: [u8; 32] = hex::decode(event.event_hash)
            .ok()
            .and_then(|bytes| bytes.try_into().ok())
            .ok_or(HttpError::Rejected(401))?;
        let mut expected =
            Hmac::<Sha256>::new_from_slice(key).map_err(|_| HttpError::InvalidConfiguration)?;
        expected.update(timestamp.as_bytes());
        expected.update(event.event_type.as_bytes());
        expected
            .verify_slice(&digest)
            .map_err(|_| HttpError::Rejected(401))?;
        let kind = match event.event_type.as_str() {
            "signature_request_signed" => WebhookKind::SignatureRequestSigned,
            "signature_request_all_signed" => WebhookKind::SignatureRequestAllSigned,
            "signature_request_declined" => WebhookKind::SignatureRequestDeclined,
            "signature_request_canceled" | "signature_request_cancelled" => {
                WebhookKind::SignatureRequestCancelled
            }
            "signature_request_expired" => WebhookKind::SignatureRequestExpired,
            _ => WebhookKind::Unknown,
        };
        let request_id = parsed
            .signature_request
            .map(|request| request.signature_request_id)
            .unwrap_or_default();
        if !(kind == WebhookKind::Unknown && request_id.is_empty()) {
            super::validate_id(&request_id)?;
        }
        Ok(Self {
            kind,
            request_id,
            raw: payload,
            related_signer: event
                .event_metadata
                .and_then(|metadata| metadata.related_signature_id),
        })
    }

    pub(crate) fn normalize(self, canonical: &RawRequest) -> Result<WebhookEvent, HttpError> {
        let signer_status = match self.kind {
            WebhookKind::SignatureRequestSigned => Some(SignerStatus::Signed),
            WebhookKind::SignatureRequestDeclined => Some(SignerStatus::Declined),
            _ => None,
        };
        let matched = signer_status.and_then(|status| {
            canonical.signatures.iter().find(|signer| {
                signer.status() == status
                    && self
                        .related_signer
                        .as_ref()
                        .is_none_or(|id| signer.signature_id.as_ref() == Some(id))
            })
        });
        let confirmed = match self.kind {
            WebhookKind::SignatureRequestSigned => matched.is_some(),
            WebhookKind::SignatureRequestAllSigned => canonical.status() == RequestStatus::Signed,
            WebhookKind::SignatureRequestDeclined => {
                canonical.status() == RequestStatus::Declined && matched.is_some()
            }
            WebhookKind::SignatureRequestCancelled => {
                canonical.status() == RequestStatus::Cancelled
            }
            WebhookKind::SignatureRequestExpired => canonical.status() == RequestStatus::Expired,
            WebhookKind::Unknown => true,
        };
        if !confirmed {
            return Err(HttpError::InvalidResponse);
        }
        Ok(WebhookEvent {
            kind: self.kind,
            signature_request_id: self.request_id,
            raw: self.raw,
            signer_email: matched.and_then(|signer| signer.signer_email_address.clone()),
        })
    }
}
