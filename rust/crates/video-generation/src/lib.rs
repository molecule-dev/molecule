//! Provider implementations for asynchronous video jobs.

mod kandinsky;
mod ltx;
mod minimax;
mod reference;

pub use kandinsky::{KANDINSKY_MODEL, Kandinsky, KandinskyConfig};
pub use ltx::{LTX_MODELS, Ltx, LtxConfig};

pub use minimax::{
    DEFAULT_BASE_URL, DEFAULT_DURATION_SECONDS, DEFAULT_MODEL, DEFAULT_RATIO, DEFAULT_RESOLUTION,
    DEFAULT_TIMEOUT, MINIMAX_MODELS, MINIMAX_RATIOS, MINIMAX_RESOLUTIONS, MiniMaxVideo,
    MiniMaxVideoConfig, MiniMaxVideoError, PromptExpansion,
};
