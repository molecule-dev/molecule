//! Embedding stores for local memory, ChromaDB, PostgreSQL pgvector, and Pinecone.

mod chroma;
mod memory;
mod pgvector;
pub mod pinecone;

pub use chroma::{Chroma, ChromaOptions};
pub use memory::Memory;
pub use pgvector::{Pgvector, PgvectorOptions};

type Result<T> = std::result::Result<T, molecule_api::vector::VectorError>;
