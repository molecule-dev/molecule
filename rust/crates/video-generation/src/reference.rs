use base64::{Engine as _, engine::general_purpose::STANDARD};
use molecule_api::{ai_image_generation::ImageInput, http::HttpError};

const MAX_REFERENCE_BYTES: usize = 40 * 1024 * 1024;

pub(crate) fn pollable(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 2048
        && !id.contains(['?', '#', '\\'])
        && !id.chars().any(char::is_control)
        && id.split('/').all(|segment| {
            let segment = segment.to_ascii_lowercase().replace("%2e", ".");
            !matches!(segment.as_str(), "" | "." | "..")
        })
}

pub(crate) fn image_bytes(input: ImageInput<'_>) -> Result<Vec<u8>, HttpError> {
    let bytes = match input {
        ImageInput::Bytes(bytes) if bytes.len() <= MAX_REFERENCE_BYTES => bytes.to_vec(),
        ImageInput::Base64(value) | ImageInput::Uri(value) => {
            let encoded = value
                .strip_prefix("data:")
                .and_then(|value| value.split_once(";base64,"))
                .map_or(value, |(_, encoded)| encoded);
            if encoded.len() > MAX_REFERENCE_BYTES.div_ceil(3) * 4 {
                return Err(HttpError::InvalidRequest);
            }
            STANDARD
                .decode(encoded)
                .map_err(|_| HttpError::InvalidRequest)?
        }
        _ => return Err(HttpError::InvalidRequest),
    };
    if !(1..=MAX_REFERENCE_BYTES).contains(&bytes.len()) {
        return Err(HttpError::InvalidRequest);
    }
    Ok(bytes)
}

pub(crate) fn image_type(bytes: &[u8]) -> (&'static str, &'static str) {
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        ("image/jpeg", "jpg")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        ("image/webp", "webp")
    } else {
        ("image/png", "png")
    }
}
