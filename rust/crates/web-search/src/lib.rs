//! Brave and Molecule-hosted web search adapters.

mod brave;
mod molecule;

pub use brave::{Brave, BraveConfig, BraveError, register_brave_definitions};
pub use molecule::{
    DEFAULT_SERVICES_URL, MOLECULE_MAX_COUNT, MOLECULE_MAX_QUERY_CHARS, Molecule, MoleculeConfig,
};

const MAX_QUERY_CHARS: usize = 400;
