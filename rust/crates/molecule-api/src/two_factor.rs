//! TOTP enrollment and time-step verification with explicit replay state.

use std::{error::Error, fmt};

use async_trait::async_trait;
use serde::{Serialize, Serializer, ser::SerializeStruct};

use crate::{bond::Category, secrets::SecretValue};

pub const TWO_FACTOR: Category<dyn TwoFactorProvider> = Category::new("two-factor");

pub struct Enrollment<'a> {
    pub username: &'a str,
    pub service: &'a str,
    pub secret: &'a SecretValue,
}

#[derive(Clone, Debug)]
pub struct EnrollmentUrls {
    pub key_url: SecretValue,
    pub qr_image_url: SecretValue,
}

impl Serialize for EnrollmentUrls {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut output = serializer.serialize_struct("EnrollmentUrls", 2)?;
        output.serialize_field("keyUrl", self.key_url.expose())?;
        output.serialize_field("QRImageUrl", self.qr_image_url.expose())?;
        output.end()
    }
}

pub struct Verify<'a> {
    pub secret: &'a SecretValue,
    pub token: &'a str,
    pub after_time_step: Option<u64>,
    pub epoch_tolerance: Option<[u16; 2]>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Rejection {
    Replay,
    Format,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Verification {
    Accepted(u64),
    Rejected(Option<Rejection>),
}

impl Serialize for Verification {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut output = serializer.serialize_struct(
            "Verification",
            if *self == Self::Rejected(None) { 1 } else { 2 },
        )?;
        output.serialize_field("valid", &matches!(self, Self::Accepted(_)))?;
        match self {
            Self::Accepted(step) => output.serialize_field("timeStep", step)?,
            Self::Rejected(Some(reason)) => output.serialize_field("reason", reason)?,
            Self::Rejected(None) => {}
        }
        output.end()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TwoFactorError {
    RandomUnavailable,
    CorruptSecret,
    InvalidTolerance,
    InvalidClock,
    QrUnavailable,
}

impl fmt::Display for TwoFactorError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(match self {
            Self::RandomUnavailable => "Could not generate an enrollment secret.",
            Self::CorruptSecret => "Stored two-factor secret is invalid. Run enrollment again.",
            Self::InvalidTolerance => "Invalid two-factor verification tolerance.",
            Self::InvalidClock => "The two-factor clock is unavailable.",
            Self::QrUnavailable => "Could not render the enrollment QR code.",
        })
    }
}

impl Error for TwoFactorError {}

#[async_trait]
pub trait TwoFactorProvider: Send + Sync {
    fn generate_secret(&self) -> Result<SecretValue, TwoFactorError>;
    async fn get_urls(&self, params: Enrollment<'_>) -> Result<EnrollmentUrls, TwoFactorError>;
    async fn verify(&self, params: Verify<'_>) -> Result<Verification, TwoFactorError>;
}
