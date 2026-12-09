//! Brave and Molecule-hosted web search adapters.

mod brave;
mod molecule;

pub use brave::{Brave, BraveConfig, BraveError, register_brave_definitions};
pub use molecule::{Molecule, MoleculeConfig};

const MAX_QUERY_CHARS: usize = 400;
