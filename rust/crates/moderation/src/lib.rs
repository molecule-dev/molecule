//! OpenAI and Molecule-hosted content classifiers.

mod molecule;
mod openai;

use molecule_api::http::HttpError;
use molecule_api::moderation::Options;

pub use molecule::{
    DEFAULT_SERVICES_URL, MOLECULE_MAX_IMAGE_BYTES, MOLECULE_MAX_TEXT_CHARS, Molecule,
    MoleculeConfig,
};
pub use openai::{OpenAi, OpenAiConfig};

fn choose_mime(mime: Option<&str>) -> Result<&str, HttpError> {
    let mime = mime.unwrap_or("image/jpeg");
    let subtype = mime
        .strip_prefix("image/")
        .ok_or(HttpError::InvalidRequest)?;
    if subtype.is_empty()
        || !subtype
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'-' | b'.'))
    {
        return Err(HttpError::InvalidRequest);
    }
    Ok(mime)
}

fn validate_threshold(options: &Options) -> Result<(), HttpError> {
    if options
        .threshold
        .is_some_and(|threshold| !(0.0..=1.0).contains(&threshold))
    {
        return Err(HttpError::InvalidRequest);
    }
    Ok(())
}
