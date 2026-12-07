use std::time::Duration;

use chrono::Utc;
use hmac::{Hmac, Mac};
use http::{HeaderMap, Method, header};
use molecule_api::channel::{Attachment, AttachmentSource, ChannelError, Features, SendResult};
use molecule_api_http::{ServiceClient, ai_transport::secure_endpoint, json, send};
use serde_json::Value;
use sha2::Sha256;
use url::Url;

pub struct GraphOptions {
    pub endpoint: String,
    pub version: String,
    pub timeout: Duration,
}

impl Default for GraphOptions {
    fn default() -> Self {
        Self {
            endpoint: "https://graph.facebook.com".to_owned(),
            version: "v22.0".to_owned(),
            timeout: Duration::from_secs(10),
        }
    }
}

pub(crate) struct Graph {
    client: ServiceClient,
    version: String,
    configured: bool,
    signature: Option<Hmac<Sha256>>,
}

impl Graph {
    pub(crate) fn new(
        token: Option<&str>,
        app_secret: Option<&str>,
        options: GraphOptions,
    ) -> Result<Self, ChannelError> {
        let endpoint = Url::parse(&options.endpoint).map_err(|_| ChannelError::Unavailable)?;
        if !secure_endpoint(&endpoint) || !valid_version(&options.version) {
            return Err(ChannelError::Unavailable);
        }
        let token = token.filter(|value| !value.is_empty());
        let credential = token.map(|value| (header::AUTHORIZATION, format!("Bearer {value}")));
        let client = ServiceClient::new(endpoint.as_str(), credential, options.timeout)
            .map_err(|_| ChannelError::Unavailable)?;
        let signature = app_secret
            .filter(|value| !value.is_empty())
            .map(|value| Hmac::<Sha256>::new_from_slice(value.as_bytes()))
            .transpose()
            .map_err(|_| ChannelError::Unavailable)?;
        Ok(Self {
            client,
            version: options.version,
            configured: token.is_some(),
            signature,
        })
    }

    pub(crate) async fn post(&self, sender: &str, body: Value) -> Result<Value, ChannelError> {
        if !self.configured {
            return Err(ChannelError::Unavailable);
        }
        let request = self
            .client
            .request(Method::POST, &[&self.version, sender, "messages"])
            .map_err(|_| ChannelError::Unavailable)?
            .json(&body);
        let response = send(request).await.map_err(|_| ChannelError::Unavailable)?;
        if !response.status().is_success() {
            return Err(ChannelError::Unavailable);
        }
        json::<Value>(response)
            .await
            .map_err(|_| ChannelError::InvalidPayload)
    }

    pub(crate) fn verify(&self, headers: &HeaderMap, body: &[u8]) -> bool {
        let Some(mut mac) = self.signature.clone() else {
            return false;
        };
        let mut provided = headers.get_all("x-hub-signature-256").iter();
        let Some(signature) = provided
            .next()
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.trim().strip_prefix("sha256="))
        else {
            return false;
        };
        let mut bytes = [0; 32];
        if provided.next().is_some() || hex::decode_to_slice(signature, &mut bytes).is_err() {
            return false;
        }
        mac.update(body);
        mac.verify_slice(&bytes).is_ok()
    }
}

fn valid_version(value: &str) -> bool {
    value
        .strip_prefix('v')
        .and_then(|value| value.split_once('.'))
        .is_some_and(|(major, minor)| major.parse::<u16>().is_ok() && minor.parse::<u16>().is_ok())
}

pub(crate) fn receipt(id: &Value) -> Result<SendResult, ChannelError> {
    let message_id = id
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or(ChannelError::InvalidPayload)?;
    Ok(SendResult {
        message_id: message_id.to_owned(),
        delivered_at: Utc::now(),
    })
}

pub(crate) fn features() -> Features {
    Features {
        text: true,
        buttons: true,
        attachments: true,
        threads: false,
        signed_webhooks: true,
    }
}

pub(crate) fn valid_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 256 && !value.chars().any(char::is_whitespace)
}

pub(crate) fn media_url(attachment: &Attachment) -> Result<&str, ChannelError> {
    match attachment.source.as_ref() {
        Some(AttachmentSource::Url { url }) if safe_media_url(url) => Ok(url),
        _ => Err(ChannelError::Unsupported),
    }
}

pub(crate) fn safe_media_url(url: &str) -> bool {
    Url::parse(url).is_ok_and(|url| {
        matches!(url.scheme(), "https" | "http")
            && url.host().is_some()
            && url.username().is_empty()
            && url.password().is_none()
    })
}

pub(crate) fn mime_class(attachment: &Attachment) -> Option<&'static str> {
    if let Some(content_type) = &attachment.content_type {
        let content_type = content_type.to_ascii_lowercase();
        for class in ["image", "video", "audio"] {
            if content_type
                .split_once('/')
                .is_some_and(|(prefix, _)| prefix == class)
            {
                return Some(if content_type == "image/webp" {
                    "webp"
                } else {
                    class
                });
            }
        }
    }
    let extension = attachment
        .filename
        .as_deref()?
        .rsplit_once('.')?
        .1
        .to_ascii_lowercase();
    match extension.as_str() {
        "png" | "jpg" | "jpeg" | "gif" | "bmp" => Some("image"),
        "webp" => Some("webp"),
        "mp3" | "ogg" | "mp4a" | "m4a" | "wav" | "amr" | "aac" | "flac" => Some("audio"),
        "mp4" | "3gp" | "mov" | "webm" | "avi" | "mkv" => Some("video"),
        _ => None,
    }
}
