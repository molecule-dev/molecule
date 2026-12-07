//! Embedding stores for local memory and ChromaDB.

mod chroma;
mod memory;

pub use chroma::{Chroma, ChromaOptions};
pub use memory::Memory;

type Result<T> = std::result::Result<T, molecule_api::vector::VectorError>;
