//! Provider bonds for image generation and editing.

mod minimax;
mod molecule;
mod openai;
mod stability;
pub mod vllm_omni;

use base64::{
    Engine as _, alphabet,
    engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig},
};
use molecule_api::ai_image_generation::ImageInput;
use molecule_api::http::HttpError;

pub use minimax::{
    MINIMAX_DEFAULT_BASE_URL, MINIMAX_DEFAULT_MODEL, MINIMAX_DEFAULT_TIMEOUT,
    MINIMAX_MAX_REFERENCES, MINIMAX_MODELS, MiniMax, MiniMaxConfig, MiniMaxImageError,
};
pub use molecule::{
    HOSTED_MAX_IMAGES, HOSTED_MAX_PROMPT_CHARS, HOSTED_MODELS, HOSTED_QUALITIES, HOSTED_SIZES,
    Molecule, MoleculeConfig,
};
pub use openai::{OpenAi, OpenAiConfig};
pub use stability::{Stability, StabilityConfig};

const IMAGE_BASE64: GeneralPurpose = GeneralPurpose::new(
    &alphabet::STANDARD,
    GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

fn decode_image(input: ImageInput<'_>, limit: usize) -> Result<Vec<u8>, HttpError> {
    let encoded_limit = limit.div_ceil(3).saturating_mul(4);
    let image = match input {
        ImageInput::Bytes(bytes) if !bytes.is_empty() && bytes.len() <= limit => bytes.to_vec(),
        ImageInput::Base64(value) if !value.is_empty() && value.len() <= encoded_limit => {
            IMAGE_BASE64
                .decode(value)
                .map_err(|_| HttpError::InvalidRequest)?
        }
        _ => return Err(HttpError::InvalidRequest),
    };
    if image.is_empty() || image.len() > limit {
        return Err(HttpError::InvalidRequest);
    }
    Ok(image)
}
