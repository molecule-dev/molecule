//! Provider implementations for asynchronous video jobs.

mod minimax;

pub use minimax::{
    MINIMAX_MODELS, MINIMAX_RATIOS, MINIMAX_RESOLUTIONS, MiniMaxVideo, MiniMaxVideoConfig,
    PromptExpansion,
};
