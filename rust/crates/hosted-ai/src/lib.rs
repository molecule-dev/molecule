//! Typed speech and translation clients for the Molecule hosted services gateway.

mod speech;
mod translation;

pub use molecule_api_http::hosted_services::{GatewayConfig, ServiceError};
pub use speech::{MAX_SYNTHESIS_CHARS, MAX_TRANSCRIPTION_BYTES, Speech, SpeechConfig};
pub use translation::Translation;

use molecule_api_http::hosted_services::HostedClient as Gateway;
