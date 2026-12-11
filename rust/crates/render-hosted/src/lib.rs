//! Molecule hosted document and page rendering providers.

mod chromium;
pub mod chromium_pdf;
pub mod chromium_screenshot;
pub mod image;
pub mod pdf;
pub mod programmatic_pdf;
mod raster;
pub mod screenshot;

use base64::{Engine, engine::general_purpose::STANDARD};
use molecule_api::http::{HttpError, ServiceError};

const MISSING_KEY: &str = "hostedServices.error.tokenInvalid";

fn invalid_input() -> ServiceError {
    ServiceError::refused(400, Some("hostedServices.error.invalidInput"))
}

fn input_too_large() -> ServiceError {
    ServiceError::refused(413, Some("hostedServices.error.inputTooLarge"))
}

fn decode(encoded: &str, declared_size: usize, max_bytes: usize) -> Result<Vec<u8>, ServiceError> {
    if declared_size == 0 || declared_size > max_bytes || encoded.len() > base64_bound(max_bytes) {
        return Err(HttpError::InvalidResponse.into());
    }
    let bytes = STANDARD
        .decode(encoded)
        .map_err(|_| HttpError::InvalidResponse)?;
    if bytes.len() != declared_size {
        return Err(HttpError::InvalidResponse.into());
    }
    Ok(bytes)
}

const fn base64_bound(bytes: usize) -> usize {
    bytes.div_ceil(3) * 4
}
