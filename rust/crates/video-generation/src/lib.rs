//! Provider implementations for asynchronous video jobs.

mod kandinsky;
mod ltx;
mod minimax;
mod reference;

pub use kandinsky::{
    KANDINSKY_6_DEFAULT_SIZE, KANDINSKY_6_DIMENSION_MULTIPLE, KANDINSKY_6_DISTILL_GUIDANCE_SCALE,
    KANDINSKY_6_DISTILL_STEPS, KANDINSKY_6_FPS, KANDINSKY_6_LITE_DISTILL_MODEL,
    KANDINSKY_DEFAULT_TIMEOUT, KANDINSKY_MODEL, Kandinsky, KandinskyConfig, KandinskyVideoError,
    frames_for_duration, is_kandinsky_distilled, kandinsky_dimension,
};
pub use ltx::{
    LTX_CAMERA_MOTIONS, LTX_DEFAULT_BASE_URL, LTX_DEFAULT_MODEL, LTX_DEFAULT_RESOLUTION,
    LTX_DEFAULT_TIMEOUT, LTX_MODELS, Ltx, LtxConfig, LtxVideoError,
};

pub use minimax::{
    DEFAULT_BASE_URL, DEFAULT_DURATION_SECONDS, DEFAULT_MODEL, DEFAULT_RATIO, DEFAULT_RESOLUTION,
    DEFAULT_TIMEOUT, MINIMAX_MODELS, MINIMAX_RATIOS, MINIMAX_RESOLUTIONS, MiniMaxVideo,
    MiniMaxVideoConfig, MiniMaxVideoError, PromptExpansion,
};
