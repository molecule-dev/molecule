use std::{
    collections::BTreeMap,
    io::{Cursor, Write},
};

use molecule_api::secrets::SecretValue;
use openssl::{
    cms::{CMSOptions, CmsContentInfo},
    pkey::{Id, PKey},
    stack::Stack,
    x509::X509,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha1::{Digest, Sha1};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

use crate::{Result, WalletError};

pub const PKPASS_CONTENT_TYPE: &str = "application/vnd.apple.pkpass";
const MAX_PASS_BYTES: usize = 25 * 1024 * 1024;
const MAX_ASSETS: usize = 256;

pub type ApplePassAssets = BTreeMap<String, Vec<u8>>;

#[derive(Clone, Copy, Serialize, Deserialize)]
pub enum ApplePassBarcodeFormat {
    #[serde(rename = "PKBarcodeFormatQR")]
    Qr,
    #[serde(rename = "PKBarcodeFormatPDF417")]
    Pdf417,
    #[serde(rename = "PKBarcodeFormatAztec")]
    Aztec,
    #[serde(rename = "PKBarcodeFormatCode128")]
    Code128,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplePassBarcode {
    pub format: ApplePassBarcodeFormat,
    pub message: String,
    pub message_encoding: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alt_text: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ApplePassFieldValue {
    Text(String),
    Number(serde_json::Number),
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplePassField {
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub value: ApplePassFieldValue,
    #[serde(flatten)]
    pub formatting: Map<String, Value>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ApplePassStyleFields {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub header_fields: Option<Vec<ApplePassField>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary_fields: Option<Vec<ApplePassField>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secondary_fields: Option<Vec<ApplePassField>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auxiliary_fields: Option<Vec<ApplePassField>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub back_fields: Option<Vec<ApplePassField>>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApplePassStyle {
    BoardingPass(ApplePassStyleFields),
    Coupon(ApplePassStyleFields),
    EventTicket(ApplePassStyleFields),
    Generic(ApplePassStyleFields),
    StoreCard(ApplePassStyleFields),
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplePassData {
    pub pass_type_identifier: String,
    pub team_identifier: String,
    pub serial_number: String,
    pub organization_name: String,
    pub description: String,
    #[serde(flatten)]
    pub style: ApplePassStyle,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub barcodes: Option<Vec<ApplePassBarcode>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub barcode: Option<ApplePassBarcode>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

pub struct ApplePassCertificates {
    pub signer_cert_pem: String,
    pub signer_key_pem: SecretValue,
    pub wwdr_cert_pem: String,
    pub password: Option<SecretValue>,
}

pub fn create_apple_pass(
    data: &ApplePassData,
    certificates: &ApplePassCertificates,
    assets: &ApplePassAssets,
) -> Result<Vec<u8>> {
    if data.extra.keys().any(|key| {
        matches!(
            key.as_str(),
            "passTypeIdentifier"
                | "teamIdentifier"
                | "serialNumber"
                | "organizationName"
                | "description"
                | "boardingPass"
                | "coupon"
                | "eventTicket"
                | "generic"
                | "storeCard"
                | "barcode"
                | "barcodes"
        )
    }) {
        return Err(WalletError::InvalidPass);
    }
    let mut pass = serde_json::to_value(data).map_err(|_| WalletError::InvalidPass)?;
    pass["formatVersion"] = json!(1);
    let pass = serde_json::to_vec(&pass).map_err(|_| WalletError::InvalidPass)?;
    if assets.len() > MAX_ASSETS || assets.keys().any(|name| !valid_asset(name)) {
        return Err(WalletError::InvalidAsset);
    }
    let size = assets
        .values()
        .fold(pass.len(), |sum, asset| sum.saturating_add(asset.len()));
    if size > MAX_PASS_BYTES {
        return Err(WalletError::InvalidAsset);
    }
    let files = std::iter::once(("pass.json", pass.as_slice())).chain(
        assets
            .iter()
            .map(|(name, bytes)| (name.as_str(), bytes.as_slice())),
    );
    let manifest: BTreeMap<_, _> = files
        .clone()
        .map(|(name, bytes)| (name, hex::encode(Sha1::digest(bytes))))
        .collect();
    let manifest = serde_json::to_vec(&manifest).map_err(|_| WalletError::InvalidPass)?;
    let signature = sign(&manifest, certificates)?;
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    for (name, bytes) in files.chain([
        ("manifest.json", manifest.as_slice()),
        ("signature", signature.as_slice()),
    ]) {
        zip.start_file(name, options)
            .map_err(|_| WalletError::ArchiveFailed)?;
        zip.write_all(bytes)
            .map_err(|_| WalletError::ArchiveFailed)?;
    }
    zip.finish()
        .map(Cursor::into_inner)
        .map_err(|_| WalletError::ArchiveFailed)
}

fn valid_asset(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && !name.chars().any(char::is_control)
        && !name.contains(['\\', ':'])
        && !matches!(name, "pass.json" | "manifest.json" | "signature")
        && name.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

fn sign(manifest: &[u8], certificates: &ApplePassCertificates) -> Result<Vec<u8>> {
    let signer = X509::from_pem(certificates.signer_cert_pem.as_bytes())
        .map_err(|_| WalletError::InvalidSignerCertificate)?;
    let intermediate = X509::from_pem(certificates.wwdr_cert_pem.as_bytes())
        .map_err(|_| WalletError::InvalidIntermediateCertificate)?;
    let pem = certificates.signer_key_pem.expose().as_bytes();
    let key = match &certificates.password {
        Some(password) if password.expose().as_bytes().contains(&0) => {
            return Err(WalletError::InvalidSignerKey);
        }
        Some(password) => PKey::private_key_from_pem_passphrase(pem, password.expose().as_bytes()),
        None => PKey::private_key_from_pem_passphrase(pem, b""),
    }
    .map_err(|_| WalletError::InvalidSignerKey)?;
    let public_key = signer
        .public_key()
        .map_err(|_| WalletError::InvalidSignerCertificate)?;
    if key.id() != Id::RSA || !key.public_eq(&public_key) {
        return Err(WalletError::InvalidSignerKey);
    }
    let mut chain = Stack::new().map_err(|_| WalletError::AppleSigningFailed)?;
    chain
        .push(intermediate)
        .map_err(|_| WalletError::AppleSigningFailed)?;
    CmsContentInfo::sign(
        Some(&signer),
        Some(&key),
        Some(&chain),
        Some(manifest),
        CMSOptions::BINARY | CMSOptions::DETACHED,
    )
    .and_then(|signature| signature.to_der())
    .map_err(|_| WalletError::AppleSigningFailed)
}
