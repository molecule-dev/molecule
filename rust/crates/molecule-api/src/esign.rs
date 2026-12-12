//! Provider-neutral signature requests, document variants, and authentic callbacks.

use std::{collections::BTreeMap, sync::Arc};

use async_trait::async_trait;
use http::HeaderMap;
use serde::{Deserialize, Serialize};
use serde_json::{Number, Value};

use crate::{
    bond::{Category, Registry},
    http::HttpError,
};

pub const ESIGN: Category<dyn EsignProvider> = Category::new("esign");

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SignerStatus {
    Pending,
    Signed,
    Declined,
    Expired,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RequestStatus {
    AwaitingSignatures,
    Signed,
    Declined,
    Cancelled,
    Expired,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Signer {
    pub name: String,
    pub email: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignerWithStatus {
    #[serde(flatten)]
    pub signer: Signer,
    pub status: SignerStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signed_at: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Prefill {
    Text(String),
    Number(Number),
    Boolean(bool),
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Document {
    Bytes(Vec<u8>),
    Url {
        url: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        filename: Option<String>,
    },
    Template {
        #[serde(rename = "templateId")]
        template_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        prefill: Option<BTreeMap<String, Prefill>>,
    },
}

#[derive(Clone, Deserialize, Serialize)]
pub struct NewRequest {
    pub title: String,
    pub signers: Vec<Signer>,
    pub document: Document,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ccs: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureRequest {
    pub id: String,
    pub status: RequestStatus,
    pub signers: Vec<SignerWithStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signed_at: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WebhookKind {
    SignatureRequestSigned,
    SignatureRequestAllSigned,
    SignatureRequestDeclined,
    SignatureRequestCancelled,
    SignatureRequestExpired,
    Unknown,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookEvent {
    #[serde(rename = "type")]
    pub kind: WebhookKind,
    pub signature_request_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signer_email: Option<String>,
    /// The provider's original payload, for diagnostics only.
    pub raw: Value,
}

#[async_trait]
pub trait EsignProvider: Send + Sync {
    async fn create_signature_request(
        &self,
        input: NewRequest,
    ) -> Result<SignatureRequest, HttpError>;
    async fn get_signature_request(&self, id: &str) -> Result<SignatureRequest, HttpError>;
    async fn cancel_signature_request(&self, id: &str) -> Result<(), HttpError>;
    async fn get_signed_document(&self, id: &str) -> Result<Vec<u8>, HttpError>;
    async fn process_webhook(
        &self,
        headers: &HeaderMap,
        payload: Value,
    ) -> Result<WebhookEvent, HttpError>;
}

pub async fn create_signature_request(
    bonds: &Registry,
    input: NewRequest,
) -> Result<SignatureRequest, HttpError> {
    provider(bonds)?.create_signature_request(input).await
}

pub async fn get_signature_request(
    bonds: &Registry,
    id: &str,
) -> Result<SignatureRequest, HttpError> {
    provider(bonds)?.get_signature_request(id).await
}

pub async fn cancel_signature_request(bonds: &Registry, id: &str) -> Result<(), HttpError> {
    provider(bonds)?.cancel_signature_request(id).await
}

pub async fn get_signed_document(bonds: &Registry, id: &str) -> Result<Vec<u8>, HttpError> {
    provider(bonds)?.get_signed_document(id).await
}

pub async fn process_webhook(
    bonds: &Registry,
    headers: &HeaderMap,
    payload: Value,
) -> Result<WebhookEvent, HttpError> {
    provider(bonds)?.process_webhook(headers, payload).await
}

fn provider(bonds: &Registry) -> Result<Arc<dyn EsignProvider>, HttpError> {
    bonds.get(ESIGN).ok_or(HttpError::InvalidConfiguration)
}
