use std::sync::Arc;

use async_trait::async_trait;
use http::{HeaderValue, Response, StatusCode, header};
use percent_encoding::percent_decode_str;
use serde_json::json;
use url::{Host, Url};

use crate::{
    ApplePassAssets, ApplePassCertificates, ApplePassData, GoogleWalletClass, GoogleWalletObject,
    GoogleWalletPassType, GoogleWalletServiceAccount, PKPASS_CONTENT_TYPE, Result, WalletError,
    create_apple_pass, create_google_wallet_jwt,
};

const GOOGLE_PREFIX: &str = "https://pay.google.com/gp/v/save/";
pub type PassFileName = Arc<dyn Fn(&str) -> String + Send + Sync>;

pub struct ApplePassIssue {
    pub data: ApplePassData,
    pub certificates: ApplePassCertificates,
    pub assets: ApplePassAssets,
}

pub struct GooglePassIssue {
    pub class: GoogleWalletClass,
    pub object: GoogleWalletObject,
    pub service_account: GoogleWalletServiceAccount,
    pub origins: Option<Vec<String>>,
    pub pass_type: GoogleWalletPassType,
}

#[async_trait]
pub trait ApplePassResolver: Send + Sync {
    async fn resolve(&self, pass_id: &str) -> Result<Option<ApplePassIssue>>;
}

#[async_trait]
pub trait GooglePassResolver: Send + Sync {
    async fn resolve(&self, pass_id: &str) -> Result<Option<GooglePassIssue>>;
}

pub struct ApplePassHandler {
    resolver: Arc<dyn ApplePassResolver>,
    file_name: Option<PassFileName>,
}

impl ApplePassHandler {
    pub fn new(resolver: Arc<dyn ApplePassResolver>, file_name: Option<PassFileName>) -> Self {
        Self {
            resolver,
            file_name,
        }
    }

    /// The resolver is responsible for scoping issuance to the authenticated caller.
    pub async fn handle(&self, encoded_pass_id: Option<&str>) -> Result<Response<Vec<u8>>> {
        let Some(id) = decode_pass_id(encoded_pass_id) else {
            return Ok(missing_id());
        };
        let Some(issue) = self.resolver.resolve(&id).await? else {
            return Ok(not_found());
        };
        let file = self
            .file_name
            .as_ref()
            .map_or_else(|| format!("{id}.pkpass"), |name| name(&id));
        let file = file.replace(
            |character: char| matches!(character, '/' | '\\' | '"') || character.is_ascii_control(),
            "_",
        );
        let disposition = HeaderValue::from_str(&format!("attachment; filename=\"{file}\""))
            .map_err(|_| WalletError::InvalidDelivery)?;
        let bytes = tokio::task::spawn_blocking(move || {
            create_apple_pass(&issue.data, &issue.certificates, &issue.assets)
        })
        .await
        .map_err(|_| WalletError::AppleSigningFailed)??;
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, PKPASS_CONTENT_TYPE)
            .header(header::CONTENT_LENGTH, bytes.len())
            .header(header::CONTENT_DISPOSITION, disposition)
            .body(bytes)
            .map_err(|_| WalletError::InvalidDelivery)
    }
}

pub struct GooglePassHandler {
    resolver: Arc<dyn GooglePassResolver>,
    save_url_prefix: String,
}

impl GooglePassHandler {
    pub fn new(resolver: Arc<dyn GooglePassResolver>) -> Self {
        Self {
            resolver,
            save_url_prefix: GOOGLE_PREFIX.into(),
        }
    }

    pub fn with_save_url_prefix(mut self, prefix: &str) -> Result<Self> {
        let url = Url::parse(prefix).map_err(|_| WalletError::InvalidDelivery)?;
        let local = match url.host() {
            Some(Host::Domain(name)) => name == "localhost",
            Some(Host::Ipv4(ip)) => ip.is_loopback(),
            Some(Host::Ipv6(ip)) => ip.is_loopback(),
            None => false,
        };
        if !(url.scheme() == "https" || (url.scheme() == "http" && local))
            || url.host().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
            || url.query().is_some()
        {
            return Err(WalletError::InvalidDelivery);
        }
        self.save_url_prefix = url.into();
        Ok(self)
    }

    /// The resolver is responsible for scoping issuance to the authenticated caller.
    pub async fn handle(&self, encoded_pass_id: Option<&str>) -> Result<Response<Vec<u8>>> {
        let Some(id) = decode_pass_id(encoded_pass_id) else {
            return Ok(missing_id());
        };
        let Some(issue) = self.resolver.resolve(&id).await? else {
            return Ok(not_found());
        };
        let jwt = tokio::task::spawn_blocking(move || {
            create_google_wallet_jwt(
                &issue.class,
                &issue.object,
                &issue.service_account,
                issue.origins.as_deref(),
                issue.pass_type,
            )
        })
        .await
        .map_err(|_| WalletError::GoogleSigningFailed)??;
        let mut response = Response::new(Vec::new());
        *response.status_mut() = StatusCode::FOUND;
        let mut location = HeaderValue::from_str(&format!("{}{jwt}", self.save_url_prefix))
            .map_err(|_| WalletError::InvalidDelivery)?;
        location.set_sensitive(true);
        response.headers_mut().insert(header::LOCATION, location);
        Ok(response)
    }
}

fn decode_pass_id(name: Option<&str>) -> Option<String> {
    let name = name.filter(|name| !name.is_empty())?;
    let valid = name.as_bytes().iter().enumerate().all(|(index, byte)| {
        *byte != b'%'
            || name
                .as_bytes()
                .get(index + 1..index + 3)
                .is_some_and(|digits| digits.iter().all(u8::is_ascii_hexdigit))
    });
    Some(if valid {
        percent_decode_str(name)
            .decode_utf8()
            .map_or_else(|_| name.to_owned(), |name| name.into_owned())
    } else {
        name.to_owned()
    })
}

fn missing_id() -> Response<Vec<u8>> {
    json_error(StatusCode::BAD_REQUEST, "Missing path parameter `:passId`.")
}

fn not_found() -> Response<Vec<u8>> {
    json_error(StatusCode::NOT_FOUND, "Pass not found.")
}

fn json_error(status: StatusCode, error: &'static str) -> Response<Vec<u8>> {
    let mut response = Response::new(json!({"error":error}).to_string().into_bytes());
    *response.status_mut() = status;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    response
}
