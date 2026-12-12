//! S3-compatible object store abstraction and pure-Rust SigV4 client for Fly sandbox templates.

use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use http::{Method, StatusCode, header};
use molecule_api::{code_sandbox::SandboxError, http::HttpError, secrets::SecretValue};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, body, send};
use url::Url;

use crate::utilities::{hex_lower, hmac_sha256, sha256_hex};

/// Default key prefix for template objects in object storage.
pub const DEFAULT_TEMPLATE_PREFIX: &str = "molecule-sandbox-templates";

/// Default AWS/Tigris signing region when none is explicitly configured.
pub const DEFAULT_TEMPLATE_REGION: &str = "auto";

/// AWS SigV4 maximum presigned URL expiration (7 days).
pub const MAX_PRESIGN_EXPIRY_SECONDS: u64 = 7 * 24 * 60 * 60;

/// Metadata for one stored object.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StoredObject {
    pub key: String,
    pub size: u64,
    pub last_modified: Option<DateTime<Utc>>,
}

/// Abstract S3-compatible object store consumed by Fly templates and direct archive staging.
#[async_trait]
pub trait ObjectStore: Send + Sync {
    fn describe(&self) -> String;
    fn bucket(&self) -> &str;
    fn prefix(&self) -> &str;

    async fn list(&self, prefix: &str) -> Result<Vec<StoredObject>, SandboxError>;
    async fn head(&self, key: &str) -> Result<Option<StoredObject>, SandboxError>;
    async fn get_text(&self, key: &str) -> Result<Option<String>, SandboxError>;
    async fn put_text(&self, key: &str, body: &str, content_type: &str)
    -> Result<(), SandboxError>;
    async fn put_bytes(
        &self,
        key: &str,
        body: Vec<u8>,
        content_type: &str,
    ) -> Result<(), SandboxError>;
    async fn remove(&self, keys: &[String]) -> Result<(), SandboxError>;
    async fn presign_put(&self, key: &str, expires_in_seconds: u64)
    -> Result<String, SandboxError>;
    async fn presign_get(&self, key: &str, expires_in_seconds: u64)
    -> Result<String, SandboxError>;
}

/// Connection settings for [`S3ObjectStore`].
#[derive(Clone, Debug)]
pub struct S3StoreConfig {
    pub bucket: String,
    pub endpoint: Option<String>,
    pub region: String,
    pub access_key_id: String,
    pub secret_access_key: SecretValue,
    pub session_token: Option<SecretValue>,
    pub force_path_style: bool,
    pub prefix: String,
    pub timeout: Duration,
}

impl S3StoreConfig {
    /// Resolve template storage configuration from standard `SANDBOX_TEMPLATE_*` and
    /// Fly Tigris / AWS (`BUCKET_NAME`, `AWS_*`) environment variables.
    pub fn from_env() -> Option<Self> {
        fn first_env(names: &[&str]) -> Option<String> {
            names.iter().find_map(|name| {
                std::env::var(name)
                    .ok()
                    .map(|v| v.trim().to_owned())
                    .filter(|v| !v.is_empty())
            })
        }
        let bucket = first_env(&["SANDBOX_TEMPLATE_BUCKET", "BUCKET_NAME"])?;
        let access_key_id = first_env(&["SANDBOX_TEMPLATE_ACCESS_KEY_ID", "AWS_ACCESS_KEY_ID"])?;
        let secret = first_env(&[
            "SANDBOX_TEMPLATE_SECRET_ACCESS_KEY",
            "AWS_SECRET_ACCESS_KEY",
        ])?;
        let endpoint = first_env(&["SANDBOX_TEMPLATE_ENDPOINT", "AWS_ENDPOINT_URL_S3"]);
        let region = first_env(&["SANDBOX_TEMPLATE_REGION", "AWS_REGION"])
            .unwrap_or_else(|| DEFAULT_TEMPLATE_REGION.to_owned());
        let session_token = first_env(&["SANDBOX_TEMPLATE_SESSION_TOKEN", "AWS_SESSION_TOKEN"])
            .map(SecretValue::new);
        let force_path_style = first_env(&["SANDBOX_TEMPLATE_FORCE_PATH_STYLE"])
            .is_some_and(|v| v.eq_ignore_ascii_case("true"));
        let prefix = first_env(&["SANDBOX_TEMPLATE_PREFIX"])
            .unwrap_or_else(|| DEFAULT_TEMPLATE_PREFIX.to_owned())
            .trim_end_matches('/')
            .to_owned();
        Some(Self {
            bucket,
            endpoint,
            region,
            access_key_id,
            secret_access_key: SecretValue::new(secret),
            session_token,
            force_path_style,
            prefix,
            timeout: Duration::from_secs(30),
        })
    }
}

/// Pure-Rust AWS SigV4 S3-compatible object store (AWS S3, Tigris, R2, MinIO).
pub struct S3ObjectStore {
    client: ServiceClient,
    base_url: Url,
    bucket: String,
    region: String,
    access_key_id: String,
    secret_access_key: SecretValue,
    session_token: Option<SecretValue>,
    force_path_style: bool,
    prefix: String,
    describe: String,
}

impl S3ObjectStore {
    pub fn new(config: S3StoreConfig) -> Result<Self, SandboxError> {
        let bucket = config.bucket.trim().to_owned();
        let access_key_id = config.access_key_id.trim().to_owned();
        if bucket.is_empty()
            || access_key_id.is_empty()
            || config.secret_access_key.expose().trim().is_empty()
            || config.timeout.is_zero()
        {
            return Err(SandboxError::InvalidConfiguration);
        }
        let region = if config.region.trim().is_empty() {
            DEFAULT_TEMPLATE_REGION.to_owned()
        } else {
            config.region.trim().to_owned()
        };
        let raw_endpoint = config
            .endpoint
            .as_deref()
            .map(str::trim)
            .filter(|e| !e.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("https://s3.{region}.amazonaws.com"));
        let parsed = Url::parse(&raw_endpoint).map_err(|_| SandboxError::InvalidConfiguration)?;
        if !secure_endpoint(&parsed) {
            return Err(SandboxError::InvalidConfiguration);
        }
        let prefix = config.prefix.trim_matches('/').to_owned();
        let describe = format!("s3://{bucket}/{prefix} at {raw_endpoint}");
        let base_url = if config.force_path_style {
            parsed
        } else {
            let mut virtual_host = parsed.clone();
            let host = virtual_host
                .host_str()
                .ok_or(SandboxError::InvalidConfiguration)?
                .to_owned();
            let is_ip = host.parse::<std::net::IpAddr>().is_ok() || host == "localhost";
            if !is_ip {
                virtual_host
                    .set_host(Some(&format!("{bucket}.{host}")))
                    .map_err(|_| SandboxError::InvalidConfiguration)?;
            }
            virtual_host
        };
        let force_path_style = config.force_path_style
            || base_url
                .host_str()
                .is_some_and(|h| h == "localhost" || h.parse::<std::net::IpAddr>().is_ok());
        let client = ServiceClient::new(base_url.as_str(), None, config.timeout)?;
        Ok(Self {
            client,
            base_url,
            bucket,
            region,
            access_key_id,
            secret_access_key: config.secret_access_key,
            session_token: config.session_token,
            force_path_style,
            prefix,
            describe,
        })
    }

    fn host_header(&self) -> String {
        let host = self.base_url.host_str().unwrap_or_default();
        match self.base_url.port() {
            Some(port) => format!("{host}:{port}"),
            None => host.to_owned(),
        }
    }

    fn object_segments<'a>(&'a self, key: &'a str) -> Vec<&'a str> {
        let mut segs = Vec::new();
        if self.force_path_style {
            segs.push(self.bucket.as_str());
        }
        for part in key.split('/').filter(|s| !s.is_empty()) {
            segs.push(part);
        }
        segs
    }

    fn canonical_uri(&self, segments: &[&str]) -> String {
        if segments.is_empty() {
            return "/".to_owned();
        }
        let mut out = String::new();
        for seg in segments {
            out.push('/');
            out.push_str(&aws_uri_encode(seg));
        }
        out
    }

    fn signing_key(&self, date_stamp: &str) -> [u8; 32] {
        let k_secret = format!("AWS4{}", self.secret_access_key.expose());
        let k_date = hmac_sha256(k_secret.as_bytes(), date_stamp.as_bytes());
        let k_region = hmac_sha256(&k_date, self.region.as_bytes());
        let k_service = hmac_sha256(&k_region, b"s3");
        hmac_sha256(&k_service, b"aws4_request")
    }

    async fn signed_request(
        &self,
        method: Method,
        segments: &[&str],
        query: &[(&str, &str)],
        content_type: Option<&str>,
        payload: Vec<u8>,
    ) -> Result<molecule_api_http::Incoming, SandboxError> {
        let now = Utc::now();
        let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let date_stamp = now.format("%Y%m%d").to_string();
        let payload_hash = sha256_hex(&payload);
        let host = self.host_header();

        let mut canonical_query_pairs: Vec<(String, String)> = query
            .iter()
            .map(|(k, v)| (aws_uri_encode(k), aws_uri_encode(v)))
            .collect();
        canonical_query_pairs.sort();
        let canonical_query = canonical_query_pairs
            .iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join("&");

        let mut signed_headers_vec = vec![
            ("host".to_owned(), host.clone()),
            ("x-amz-content-sha256".to_owned(), payload_hash.clone()),
            ("x-amz-date".to_owned(), amz_date.clone()),
        ];
        if let Some(ref token) = self.session_token {
            signed_headers_vec.push(("x-amz-security-token".to_owned(), token.expose().to_owned()));
        }
        signed_headers_vec.sort_by(|a, b| a.0.cmp(&b.0));

        let canonical_headers = signed_headers_vec
            .iter()
            .map(|(k, v)| format!("{k}:{v}\n"))
            .collect::<String>();
        let signed_headers = signed_headers_vec
            .iter()
            .map(|(k, _)| k.as_str())
            .collect::<Vec<_>>()
            .join(";");

        let canonical_uri = self.canonical_uri(segments);
        let canonical_request = format!(
            "{}\n{}\n{}\n{}\n{}\n{}",
            method.as_str(),
            canonical_uri,
            canonical_query,
            canonical_headers,
            signed_headers,
            payload_hash
        );
        let scope = format!("{date_stamp}/{}/s3/aws4_request", self.region);
        let string_to_sign = format!(
            "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
            sha256_hex(canonical_request.as_bytes())
        );
        let sig = hex_lower(&hmac_sha256(
            &self.signing_key(&date_stamp),
            string_to_sign.as_bytes(),
        ));
        let auth = format!(
            "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={sig}",
            self.access_key_id
        );

        let mut req = if segments.is_empty() {
            self.client.request_endpoint(method)
        } else {
            self.client.request(method, segments)?
        };
        if !query.is_empty() {
            req = req.query(query);
        }
        req = req
            .header(header::AUTHORIZATION, auth)
            .header("x-amz-date", amz_date)
            .header("x-amz-content-sha256", payload_hash);
        if let Some(ref token) = self.session_token {
            req = req.header("x-amz-security-token", token.expose());
        }
        if let Some(ct) = content_type {
            req = req.header(header::CONTENT_TYPE, ct);
        }
        if !payload.is_empty() {
            req = req.body(payload);
        }
        Ok(send(req).await?)
    }

    fn presign(
        &self,
        method: &str,
        key: &str,
        expires_in_seconds: u64,
    ) -> Result<String, SandboxError> {
        let expiry = expires_in_seconds.clamp(1, MAX_PRESIGN_EXPIRY_SECONDS);
        let now = Utc::now();
        let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let date_stamp = now.format("%Y%m%d").to_string();
        let scope = format!("{date_stamp}/{}/s3/aws4_request", self.region);
        let credential = format!("{}/{scope}", self.access_key_id);
        let host = self.host_header();

        let segments = self.object_segments(key);
        let canonical_uri = self.canonical_uri(&segments);

        let mut params = vec![
            ("X-Amz-Algorithm".to_owned(), "AWS4-HMAC-SHA256".to_owned()),
            ("X-Amz-Credential".to_owned(), credential),
            ("X-Amz-Date".to_owned(), amz_date.clone()),
            ("X-Amz-Expires".to_owned(), expiry.to_string()),
            ("X-Amz-SignedHeaders".to_owned(), "host".to_owned()),
        ];
        if let Some(ref token) = self.session_token {
            params.push(("X-Amz-Security-Token".to_owned(), token.expose().to_owned()));
        }
        let mut encoded_pairs: Vec<(String, String)> = params
            .iter()
            .map(|(k, v)| (aws_uri_encode(k), aws_uri_encode(v)))
            .collect();
        encoded_pairs.sort();
        let canonical_query = encoded_pairs
            .iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join("&");

        let canonical_request = format!(
            "{method}\n{canonical_uri}\n{canonical_query}\nhost:{host}\n\nhost\nUNSIGNED-PAYLOAD"
        );
        let string_to_sign = format!(
            "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
            sha256_hex(canonical_request.as_bytes())
        );
        let sig = hex_lower(&hmac_sha256(
            &self.signing_key(&date_stamp),
            string_to_sign.as_bytes(),
        ));

        let scheme = self.base_url.scheme();
        Ok(format!(
            "{scheme}://{host}{canonical_uri}?{canonical_query}&X-Amz-Signature={sig}"
        ))
    }
}

#[async_trait]
impl ObjectStore for S3ObjectStore {
    fn describe(&self) -> String {
        self.describe.clone()
    }

    fn bucket(&self) -> &str {
        &self.bucket
    }

    fn prefix(&self) -> &str {
        &self.prefix
    }

    async fn list(&self, prefix: &str) -> Result<Vec<StoredObject>, SandboxError> {
        let mut objects = Vec::new();
        let mut token: Option<String> = None;
        let bucket_segs = if self.force_path_style {
            vec![self.bucket.as_str()]
        } else {
            Vec::new()
        };
        loop {
            let mut query: Vec<(&str, &str)> = vec![("list-type", "2"), ("prefix", prefix)];
            if let Some(ref ct) = token {
                query.push(("continuation-token", ct.as_str()));
            }
            let resp = self
                .signed_request(Method::GET, &bucket_segs, &query, None, Vec::new())
                .await?;
            let raw = body(accepted(resp)?).await?;
            let xml = std::str::from_utf8(&raw)
                .map_err(|_| SandboxError::Transport(HttpError::InvalidResponse))?;
            for block in xml_blocks(xml, "Contents") {
                let Some(key) = xml_tag_text(block, "Key").map(xml_unescape) else {
                    continue;
                };
                let size = xml_tag_text(block, "Size")
                    .and_then(|s| s.parse::<u64>().ok())
                    .unwrap_or(0);
                let last_modified =
                    xml_tag_text(block, "LastModified").and_then(|ts| ts.parse().ok());
                objects.push(StoredObject {
                    key,
                    size,
                    last_modified,
                });
            }
            let truncated =
                xml_tag_text(xml, "IsTruncated").is_some_and(|v| v.eq_ignore_ascii_case("true"));
            token = if truncated {
                xml_tag_text(xml, "NextContinuationToken")
                    .map(xml_unescape)
                    .filter(|t| !t.is_empty())
            } else {
                None
            };
            if token.is_none() {
                return Ok(objects);
            }
        }
    }

    async fn head(&self, key: &str) -> Result<Option<StoredObject>, SandboxError> {
        let segs = self.object_segments(key);
        let resp = self
            .signed_request(Method::HEAD, &segs, &[], None, Vec::new())
            .await?;
        if resp.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let resp = accepted(resp)?;
        let size = resp
            .headers()
            .get(header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(0);
        let last_modified = resp
            .headers()
            .get(header::LAST_MODIFIED)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| DateTime::parse_from_rfc2822(v).ok())
            .map(|dt| dt.with_timezone(&Utc));
        Ok(Some(StoredObject {
            key: key.to_owned(),
            size,
            last_modified,
        }))
    }

    async fn get_text(&self, key: &str) -> Result<Option<String>, SandboxError> {
        let segs = self.object_segments(key);
        let resp = self
            .signed_request(Method::GET, &segs, &[], None, Vec::new())
            .await?;
        if resp.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let bytes = body(accepted(resp)?).await?;
        Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
    }

    async fn put_text(
        &self,
        key: &str,
        body_text: &str,
        content_type: &str,
    ) -> Result<(), SandboxError> {
        self.put_bytes(key, body_text.as_bytes().to_vec(), content_type)
            .await
    }

    async fn put_bytes(
        &self,
        key: &str,
        payload: Vec<u8>,
        content_type: &str,
    ) -> Result<(), SandboxError> {
        let segs = self.object_segments(key);
        let resp = self
            .signed_request(Method::PUT, &segs, &[], Some(content_type), payload)
            .await?;
        accepted(resp)?;
        Ok(())
    }

    async fn remove(&self, keys: &[String]) -> Result<(), SandboxError> {
        for key in keys {
            if key.is_empty() {
                continue;
            }
            let segs = self.object_segments(key);
            let resp = self
                .signed_request(Method::DELETE, &segs, &[], None, Vec::new())
                .await?;
            if resp.status() != StatusCode::NOT_FOUND {
                accepted(resp)?;
            }
        }
        Ok(())
    }

    async fn presign_put(
        &self,
        key: &str,
        expires_in_seconds: u64,
    ) -> Result<String, SandboxError> {
        self.presign("PUT", key, expires_in_seconds)
    }

    async fn presign_get(
        &self,
        key: &str,
        expires_in_seconds: u64,
    ) -> Result<String, SandboxError> {
        self.presign("GET", key, expires_in_seconds)
    }
}

fn aws_uri_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            use std::fmt::Write;
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

fn xml_blocks<'a>(xml: &'a str, tag: &str) -> Vec<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(start) = rest.find(&open) {
        let after_open = &rest[start + open.len()..];
        let Some(end) = after_open.find(&close) else {
            break;
        };
        out.push(&after_open[..end]);
        rest = &after_open[end + close.len()..];
    }
    out
}

fn xml_tag_text<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&close)? + start;
    Some(&xml[start..end])
}

fn xml_unescape(raw: &str) -> String {
    raw.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}
