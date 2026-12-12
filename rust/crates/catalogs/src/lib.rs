//! Read-only catalogs generated from canonical TypeScript package data.

pub mod models;

use std::collections::BTreeMap;
use std::sync::{LazyLock, OnceLock};

use include_dir::{Dir, File, include_dir};
use indexmap::IndexMap;
use serde::Deserialize;
use serde_json::Value;

static LOCALE_DATA: Dir = include_dir!("$CARGO_MANIFEST_DIR/data/locales");

/// The exact message strings keyed by their translation IDs.
pub type Messages = BTreeMap<String, String>;

/// A dictionary contributed by one locale package for one locale.
#[derive(Debug, Deserialize)]
pub struct Locale {
    /// TypeScript export identifier, such as `zhTW`.
    pub export: String,
    /// The package's translations for this language tag.
    pub messages: Messages,
}

/// Locale dictionaries keyed by exported language tag, such as `zh-TW`.
pub type LocaleCatalog = BTreeMap<String, Locale>;

struct EmbeddedLocale {
    file: &'static File<'static>,
    catalog: OnceLock<LocaleCatalog>,
}

static LOCALES: LazyLock<BTreeMap<String, EmbeddedLocale>> = LazyLock::new(|| {
    LOCALE_DATA
        .files()
        .map(|file| {
            let name = file
                .path()
                .file_stem()
                .and_then(|name| name.to_str())
                .expect("synced locale catalogs must have UTF-8 filenames");
            let locale = EmbeddedLocale {
                file,
                catalog: OnceLock::new(),
            };
            (format!("@molecule/api-locales-{name}"), locale)
        })
        .collect()
});

/// Read the exact dictionaries exported by an `@molecule/api-locales-*` package.
pub fn locale_catalog(package: &str) -> Option<&'static LocaleCatalog> {
    let entry = LOCALES.get(package)?;
    Some(entry.catalog.get_or_init(|| {
        serde_json::from_slice(entry.file.contents())
            .expect("synced locale catalog must contain translation dictionaries")
    }))
}

/// Iterate through the API locale package names in canonical order.
pub fn locale_packages() -> impl ExactSizeIterator<Item = &'static str> {
    LOCALES.keys().map(String::as_str)
}

static AI_MODELS: LazyLock<Vec<Value>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../data/ai-models.json"))
        .expect("synced AI model catalog must contain a definitions array")
});

/// The bundled definitions used by the upstream AI model resource.
pub fn ai_models() -> &'static [Value] {
    &AI_MODELS
}

/// Upstream email defaults and their translation keys.
#[derive(Debug, Deserialize)]
pub struct EmailDefaults {
    pub keys: BTreeMap<String, String>,
    pub templates: IndexMap<String, Value>,
}

static EMAIL_DEFAULTS: LazyLock<EmailDefaults> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../data/email-templates.json"))
        .expect("synced email template catalog must contain keys and templates")
});

/// The bundled English defaults and translation keys for transactional email.
pub fn email_defaults() -> &'static EmailDefaults {
    &EMAIL_DEFAULTS
}
