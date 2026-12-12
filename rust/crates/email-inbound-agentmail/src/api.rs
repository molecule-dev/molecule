use std::collections::BTreeMap;
use std::net::{IpAddr, SocketAddr};
use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::{DateTime, Utc};
use http::{HeaderName, HeaderValue, header};
use molecule_api::{
    email_inbound::{Attachment, InboundEmail, InboundError, Reply, ReplyResult, Result},
    secrets::SecretValue,
    uptime::{is_public_address, validate_url},
};
use reqwest::{Client, Method, Response, redirect};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Map, Value};
use url::{Host, Url};

const API_TIMEOUT: Duration = Duration::from_secs(15);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_API_BYTES: usize = 8 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES: usize = 32 * 1024 * 1024;

pub(crate) struct AgentApi {
    client: Client,
    key: Option<SecretValue>,
    base_url: Url,
    trusted_download_sockets: Vec<SocketAddr>,
}

impl AgentApi {
    pub(crate) fn new(
        key: Option<SecretValue>,
        base_url: &str,
        trusted_download_sockets: Vec<SocketAddr>,
    ) -> Result<Self> {
        let base_url =
            Url::parse(base_url.trim_end_matches('/')).map_err(|_| InboundError::NotConfigured)?;
        validate_url(&base_url).map_err(|_| InboundError::NotConfigured)?;
        if base_url.query().is_some() || base_url.fragment().is_some() {
            return Err(InboundError::NotConfigured);
        }
        let client = Client::builder()
            .redirect(redirect::Policy::none())
            .timeout(API_TIMEOUT)
            .build()
            .map_err(|_| InboundError::NotConfigured)?;
        Ok(Self {
            client,
            key,
            base_url,
            trusted_download_sockets,
        })
    }

    pub(crate) async fn message(&self, inbox: &str, message: &str) -> Result<Map<String, Value>> {
        self.request::<_, ()>(Method::GET, inbox, message, &[], None)
            .await
    }

    pub(crate) async fn attachments(
        &self,
        inbox: &str,
        message: &str,
        metadata: Option<&Value>,
    ) -> Result<Vec<Attachment>> {
        let mut attachments = Vec::new();
        let mut remaining_bytes = MAX_ATTACHMENT_BYTES;
        for fields in metadata
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_object)
        {
            let Some(id) = super::field(fields, "attachment_id").filter(|id| !id.is_empty()) else {
                continue;
            };
            let download: Download = self
                .request::<_, ()>(Method::GET, inbox, message, &["attachments", id], None)
                .await?;
            let bytes = tokio::time::timeout(
                DOWNLOAD_TIMEOUT,
                self.download(&download.download_url, remaining_bytes),
            )
            .await
            .map_err(|_| InboundError::UpstreamUnavailable)??;
            remaining_bytes -= bytes.len();
            attachments.push(Attachment {
                name: nonempty_metadata(fields, "filename")
                    .unwrap_or(id)
                    .to_owned(),
                content_type: nonempty_metadata(fields, "content_type")
                    .unwrap_or("application/octet-stream")
                    .to_owned(),
                content_base64: STANDARD.encode(bytes),
                size_bytes: fields.get("size").and_then(Value::as_u64),
                content_id: nonempty_metadata(fields, "content_id").map(str::to_owned),
            });
        }
        Ok(attachments)
    }

    pub(crate) async fn reply(
        &self,
        inbox: &str,
        email: &InboundEmail,
        reply: Reply,
    ) -> Result<ReplyResult> {
        if matches!(email.id.as_str(), "" | "." | "..") {
            return Err(InboundError::InvalidReply);
        }
        for (name, value) in reply.headers.iter().flatten() {
            HeaderName::from_bytes(name.as_bytes()).map_err(|_| InboundError::InvalidReply)?;
            HeaderValue::from_str(value).map_err(|_| InboundError::InvalidReply)?;
        }
        let request = ReplyRequest {
            to: (!email.from.is_empty()).then_some(email.from.as_str()),
            text: reply.text_body,
            html: reply.html_body,
            headers: reply.headers.filter(|headers| !headers.is_empty()),
            attachments: reply
                .attachments
                .into_iter()
                .flatten()
                .map(ReplyAttachment::from)
                .collect(),
        };
        let ReplyResponse { message_id } = self
            .request(Method::POST, inbox, &email.id, &["reply"], Some(&request))
            .await?;
        if message_id.is_empty() {
            return Err(InboundError::UpstreamUnavailable);
        }
        Ok(ReplyResult { id: message_id })
    }

    async fn request<T: DeserializeOwned, B: Serialize>(
        &self,
        method: Method,
        inbox: &str,
        message: &str,
        extension: &[&str],
        body: Option<&B>,
    ) -> Result<T> {
        let key = self
            .key
            .as_ref()
            .map(SecretValue::expose)
            .filter(|key| !key.is_empty())
            .ok_or(InboundError::NotConfigured)?;
        let mut url = self.base_url.clone();
        {
            let mut path = url
                .path_segments_mut()
                .map_err(|_| InboundError::NotConfigured)?;
            path.pop_if_empty();
            for segment in ["v0", "inboxes", inbox, "messages", message]
                .into_iter()
                .chain(extension.iter().copied())
            {
                if matches!(segment, "" | "." | "..") {
                    return Err(InboundError::InvalidPayload);
                }
                path.push(segment);
            }
        }
        let mut request = self
            .client
            .request(method, url)
            .bearer_auth(key)
            .header(header::ACCEPT, "application/json");
        if let Some(body) = body {
            request = request.json(body);
        }
        let response = request
            .send()
            .await
            .map_err(|_| InboundError::UpstreamUnavailable)?;
        let bytes = response_bytes(response, MAX_API_BYTES).await?;
        serde_json::from_slice(&bytes).map_err(|_| InboundError::UpstreamUnavailable)
    }

    async fn download(&self, raw_url: &str, max_bytes: usize) -> Result<Vec<u8>> {
        let target = Url::parse(raw_url).map_err(|_| InboundError::UpstreamUnavailable)?;
        validate_url(&target).map_err(|_| InboundError::UpstreamUnavailable)?;
        let port = target
            .port_or_known_default()
            .ok_or(InboundError::UpstreamUnavailable)?;
        let host = target.host().ok_or(InboundError::UpstreamUnavailable)?;
        let addresses = match host {
            Host::Ipv4(ip) => vec![SocketAddr::new(IpAddr::V4(ip), port)],
            Host::Ipv6(ip) => vec![SocketAddr::new(IpAddr::V6(ip), port)],
            Host::Domain(name) => tokio::net::lookup_host((name, port))
                .await
                .map_err(|_| InboundError::UpstreamUnavailable)?
                .collect(),
        };
        if addresses.is_empty()
            || addresses.iter().any(|address| {
                !self.trusted_download_sockets.contains(address)
                    && (target.scheme() != "https" || !is_public_address(address.ip()))
            })
        {
            return Err(InboundError::UpstreamUnavailable);
        }
        let mut builder = Client::builder()
            .no_proxy()
            .redirect(redirect::Policy::none());
        if let Host::Domain(name) = host {
            builder = builder.resolve_to_addrs(name, &addresses);
        }
        let response = builder
            .build()
            .map_err(|_| InboundError::UpstreamUnavailable)?
            .get(target)
            .send()
            .await
            .map_err(|_| InboundError::UpstreamUnavailable)?;
        response_bytes(response, max_bytes).await
    }
}

async fn response_bytes(mut response: Response, max: usize) -> Result<Vec<u8>> {
    let status = response.status();
    if !status.is_success() {
        let delay = response
            .headers()
            .get(header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .and_then(retry_after);
        return Err(InboundError::UpstreamStatus {
            status: status.as_u16(),
            retry_after_seconds: delay,
        });
    }
    if response
        .content_length()
        .is_some_and(|length| length > max as u64)
    {
        return Err(InboundError::TooLarge);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| InboundError::UpstreamUnavailable)?
    {
        if chunk.len() > max - bytes.len() {
            return Err(InboundError::TooLarge);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn nonempty_metadata<'a>(fields: &'a Map<String, Value>, name: &str) -> Option<&'a str> {
    super::field(fields, name).filter(|value| !value.is_empty())
}

fn retry_after(value: &str) -> Option<u64> {
    let value = value.trim();
    value.parse().ok().or_else(|| {
        let deadline = DateTime::parse_from_rfc2822(value)
            .ok()?
            .with_timezone(&Utc);
        let millis = (deadline - Utc::now()).num_milliseconds().max(0);
        u64::try_from(millis.saturating_add(999) / 1000).ok()
    })
}

#[derive(Deserialize)]
struct Download {
    download_url: String,
}

#[derive(Deserialize)]
struct ReplyResponse {
    message_id: String,
}

#[derive(Serialize)]
struct ReplyRequest<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    to: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    html: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    headers: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    attachments: Vec<ReplyAttachment>,
}

#[derive(Serialize)]
struct ReplyAttachment {
    filename: String,
    content_type: String,
    content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    content_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content_disposition: Option<&'static str>,
}

impl From<Attachment> for ReplyAttachment {
    fn from(attachment: Attachment) -> Self {
        Self {
            filename: attachment.name,
            content_type: attachment.content_type,
            content: attachment.content_base64,
            content_disposition: attachment.content_id.as_ref().map(|_| "inline"),
            content_id: attachment.content_id,
        }
    }
}
