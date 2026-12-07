//! RFC 4226/6238 TOTP provider with the Molecule two-factor contract.

use std::time::{SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use molecule_api::{
    secrets::SecretValue,
    two_factor::{
        Enrollment, EnrollmentUrls, Rejection, TwoFactorError, TwoFactorProvider, Verification,
        Verify,
    },
};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use totp_rs::{Algorithm, Secret, TOTP};

const PERIOD: u64 = 30;
const MAX_TOLERANCE_SECONDS: u64 = (50 - 1) * PERIOD;
const COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

#[derive(Clone, Copy, Debug, Default)]
pub struct Totp;

impl Totp {
    /// Verify at an epoch sample using the reference provider's asymmetric
    /// tolerance window. Persist the accepted step atomically before granting access.
    pub fn verify_at(
        params: Verify<'_>,
        epoch_seconds: u64,
    ) -> Result<Verification, TwoFactorError> {
        let token: String = params
            .token
            .chars()
            .filter(|value| {
                !(*value == '\u{feff}' || (value.is_whitespace() && *value != '\u{0085}'))
            })
            .collect();
        if token.len() != 6 || !token.bytes().all(|value| value.is_ascii_digit()) {
            return Ok(Verification::Rejected(Some(Rejection::Format)));
        }
        let [past, future] = params.epoch_tolerance.unwrap_or([60, 30]).map(u64::from);
        if past + future > MAX_TOLERANCE_SECONDS {
            return Err(TwoFactorError::InvalidTolerance);
        }
        let totp = authenticator(params.secret)?;
        let first = epoch_seconds.saturating_sub(past) / PERIOD;
        let last = epoch_seconds.saturating_add(future) / PERIOD;
        let mut replayed = false;
        for step in first..=last {
            if totp.check(&token, step * PERIOD) {
                if params
                    .after_time_step
                    .is_none_or(|previous| step > previous)
                {
                    return Ok(Verification::Accepted(step));
                }
                replayed = true;
            }
        }
        Ok(Verification::Rejected(
            replayed.then_some(Rejection::Replay),
        ))
    }
}

fn authenticator(secret: &SecretValue) -> Result<TOTP, TwoFactorError> {
    let encoded = secret.expose().to_ascii_uppercase();
    let bytes = Secret::Encoded(encoded.trim_end_matches('=').to_owned())
        .to_bytes()
        .map_err(|_| TwoFactorError::CorruptSecret)?;
    if bytes.len() > 64 {
        return Err(TwoFactorError::CorruptSecret);
    }
    TOTP::new(Algorithm::SHA1, 6, 0, PERIOD, bytes, None, String::new())
        .map_err(|_| TwoFactorError::CorruptSecret)
}

fn encode(value: &str) -> String {
    utf8_percent_encode(value, COMPONENT).to_string()
}

#[async_trait]
impl TwoFactorProvider for Totp {
    fn generate_secret(&self) -> Result<SecretValue, TwoFactorError> {
        let mut bytes = vec![0_u8; 20];
        getrandom::fill(&mut bytes).map_err(|_| TwoFactorError::RandomUnavailable)?;
        Ok(SecretValue::new(
            Secret::Raw(bytes).to_encoded().to_string(),
        ))
    }

    async fn get_urls(&self, params: Enrollment<'_>) -> Result<EnrollmentUrls, TwoFactorError> {
        authenticator(params.secret)?;
        let label = if params.service.is_empty() {
            params.username.to_owned()
        } else {
            format!("{}:{}", params.service, params.username)
        };
        let label = label.split(':').map(encode).collect::<Vec<_>>().join(":");
        let mut uri = format!(
            "otpauth://totp/{label}?secret={}",
            encode(params.secret.expose())
        );
        if !params.service.is_empty() {
            uri.push_str("&issuer=");
            uri.push_str(&encode(params.service));
        }
        let image =
            qrcodegen_image::draw_base64(&uri).map_err(|_| TwoFactorError::QrUnavailable)?;
        Ok(EnrollmentUrls {
            key_url: SecretValue::new(uri),
            qr_image_url: SecretValue::new(format!("data:image/png;base64,{image}")),
        })
    }

    async fn verify(&self, params: Verify<'_>) -> Result<Verification, TwoFactorError> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| TwoFactorError::InvalidClock)?;
        Self::verify_at(params, now.as_secs())
    }
}
