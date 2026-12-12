//! Named template providers with typed rendering options and opaque compiled templates.

use std::{any::Any, collections::BTreeMap, fmt, path::PathBuf, sync::Arc};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{
    bond::{Category, MissingBond, Registry},
    i18n::{TranslateOptions, translate},
};

pub const TEMPLATING: Category<dyn TemplateProvider> = Category::new("templating");

pub type TemplateData = Map<String, Value>;
pub type TemplateHelper = Arc<dyn Fn(&[Value]) -> String + Send + Sync>;

#[derive(Clone, Default)]
pub struct RenderOptions {
    pub escape: Option<bool>,
    pub helpers: BTreeMap<String, TemplateHelper>,
    pub partials: BTreeMap<String, String>,
}

/// Shared configuration keys for applications that load templates from disk.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub escape: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub template_dir: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_extension: Option<String>,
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

#[derive(Debug)]
pub enum TemplateClientError {
    MissingProvider {
        message: String,
        source: MissingBond,
    },
    Provider(TemplateError),
}

impl fmt::Display for TemplateClientError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProvider { message, .. } => formatter.write_str(message),
            Self::Provider(error) => fmt::Display::fmt(error, formatter),
        }
    }
}

impl std::error::Error for TemplateClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::MissingProvider { source, .. } => Some(source),
            Self::Provider(error) => Some(error),
        }
    }
}

/// Template operations use the active provider from one application's registry.
pub struct TemplateClient<'a>(&'a Registry);

impl<'a> TemplateClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn TemplateProvider>) {
        self.0.bond(TEMPLATING, provider);
    }

    pub fn has_provider(&self) -> bool {
        self.0.get(TEMPLATING).is_some()
    }

    pub fn provider(&self) -> std::result::Result<Arc<dyn TemplateProvider>, TemplateClientError> {
        provider(self.0).map_err(|source| TemplateClientError::MissingProvider {
            message: translate(
                self.0,
                "templating.error.noProvider",
                None,
                TranslateOptions {
                    default_value: Some(
                        "Template provider not configured. Call setProvider() first.",
                    ),
                    ..TranslateOptions::default()
                },
            ),
            source,
        })
    }

    pub fn render(
        &self,
        source: &str,
        data: &TemplateData,
        options: &RenderOptions,
    ) -> std::result::Result<String, TemplateClientError> {
        self.provider()?
            .render(source, data, options)
            .map_err(TemplateClientError::Provider)
    }

    pub fn compile(
        &self,
        source: &str,
    ) -> std::result::Result<CompiledTemplate, TemplateClientError> {
        self.provider()?
            .compile(source)
            .map_err(TemplateClientError::Provider)
    }

    pub fn render_compiled(
        &self,
        template: &CompiledTemplate,
        data: &TemplateData,
    ) -> std::result::Result<String, TemplateClientError> {
        self.provider()?
            .render_compiled(template, data)
            .map_err(TemplateClientError::Provider)
    }

    pub fn register_helper(
        &self,
        name: &str,
        helper: TemplateHelper,
    ) -> std::result::Result<(), TemplateClientError> {
        self.provider()?
            .register_helper(name, helper)
            .map_err(TemplateClientError::Provider)
    }

    pub fn register_partial(
        &self,
        name: &str,
        source: &str,
    ) -> std::result::Result<(), TemplateClientError> {
        self.provider()?
            .register_partial(name, source)
            .map_err(TemplateClientError::Provider)
    }
}
