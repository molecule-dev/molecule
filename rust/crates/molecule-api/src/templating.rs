//! Named template providers with typed rendering options and opaque compiled templates.

use std::{any::Any, collections::BTreeMap, fmt, sync::Arc};

use serde_json::{Map, Value};

use crate::bond::{Category, MissingBond, Registry};

pub const TEMPLATING: Category<dyn TemplateProvider> = Category::new("templating");

pub type TemplateData = Map<String, Value>;
pub type TemplateHelper = Arc<dyn Fn(&[Value]) -> String + Send + Sync>;

#[derive(Clone, Default)]
pub struct RenderOptions {
    pub escape: Option<bool>,
    pub helpers: BTreeMap<String, TemplateHelper>,
    pub partials: BTreeMap<String, String>,
}

pub struct CompiledTemplate {
    id: String,
    source: String,
    state: Box<dyn Any + Send + Sync>,
}

impl CompiledTemplate {
    pub fn new(
        id: impl Into<String>,
        source: impl Into<String>,
        state: impl Any + Send + Sync,
    ) -> Self {
        Self {
            id: id.into(),
            source: source.into(),
            state: Box::new(state),
        }
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn source(&self) -> &str {
        &self.source
    }

    pub fn state<T: Any + Send + Sync>(&self) -> Option<&T> {
        self.state.downcast_ref()
    }
}

impl fmt::Debug for CompiledTemplate {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.debug_struct("CompiledTemplate")
            .field("id", &self.id)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TemplateError {
    Invalid,
    Unavailable,
    MismatchedProvider,
    TooLarge,
}

impl fmt::Display for TemplateError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid => out.write_str("Template is invalid"),
            Self::Unavailable => out.write_str("Template rendering failed"),
            Self::MismatchedProvider => {
                out.write_str("Compiled template belongs to another provider")
            }
            Self::TooLarge => out.write_str("Template exceeds the size limit"),
        }
    }
}

impl std::error::Error for TemplateError {}

pub type Result<T> = std::result::Result<T, TemplateError>;

pub trait TemplateProvider: Send + Sync {
    fn render(&self, source: &str, data: &TemplateData, options: &RenderOptions) -> Result<String>;
    fn compile(&self, source: &str) -> Result<CompiledTemplate>;
    fn render_compiled(&self, template: &CompiledTemplate, data: &TemplateData) -> Result<String>;
    fn register_helper(&self, name: &str, helper: TemplateHelper) -> Result<()>;
    fn register_partial(&self, name: &str, source: &str) -> Result<()>;
}

pub fn provider(
    registry: &Registry,
) -> std::result::Result<Arc<dyn TemplateProvider>, MissingBond> {
    registry.require(TEMPLATING)
}
