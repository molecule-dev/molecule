//! Request-scoped translation and interpolation contracts.

mod types;

pub use types::{
    CurrencyCode, DateOptions, DateStyle, DateTimeOptions, DateValue, Direction, FormatError,
    ListKind, LocaleConfig, NumberOptions, NumberStyle, NumberUnit, RelativeUnit, TimeStyle,
    UnknownLocale,
};

use std::collections::BTreeMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::bond::{AlreadyBonded, Category, Registry};

pub const I18N: Category<dyn Translator> = Category::new("i18n");

pub type Translations = BTreeMap<String, Translation>;
pub type Values = BTreeMap<String, Interpolation>;

/// A leaf string or a nested namespace. Dotted flat keys remain distinct from nested keys.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Translation {
    Text(String),
    Namespace(Translations),
}

/// Values allowed in message placeholders.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Interpolation {
    Text(String),
    Number(f64),
    Boolean(bool),
}

impl Interpolation {
    fn append(&self, output: &mut String) {
        match self {
            Self::Text(value) => output.push_str(value),
            Self::Number(value) if *value == 0.0 => output.push('0'),
            Self::Number(value) if value.is_infinite() => {
                output.push_str(if value.is_sign_negative() {
                    "-Infinity"
                } else {
                    "Infinity"
                });
            }
            Self::Number(value) if value.is_finite() && !(1e-6..1e21).contains(&value.abs()) => {
                let scientific = format!("{value:e}");
                let (mantissa, exponent) = scientific.split_once('e').expect("scientific notation");
                output.push_str(mantissa);
                output.push('e');
                if !exponent.starts_with('-') {
                    output.push('+');
                }
                output.push_str(exponent);
            }
            Self::Number(value) => output.push_str(&value.to_string()),
            Self::Boolean(value) => output.push_str(if *value { "true" } else { "false" }),
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct TranslateOptions<'a> {
    pub default_value: Option<&'a str>,
    pub count: Option<f64>,
    pub locale: Option<&'a str>,
}

pub trait Translator: Send + Sync {
    fn translate(
        &self,
        key: &str,
        values: Option<&Values>,
        options: TranslateOptions<'_>,
    ) -> String;

    fn locale_provider(&self) -> Option<&dyn LocaleProvider> {
        None
    }
}

/// Locale selection, registration, and formatting supported by a full i18n provider.
pub trait LocaleProvider: Send + Sync {
    fn locale(&self) -> String;
    fn set_locale(&self, locale: &str) -> Result<(), UnknownLocale>;
    fn locales(&self) -> Vec<LocaleConfig>;
    fn direction(&self) -> Direction;
    fn add_locale(&self, locale: LocaleConfig);
    fn add_translations(&self, locale: &str, translations: Translations, namespace: Option<&str>);
    fn exists(&self, key: &str, locale: Option<&str>) -> bool;
    fn format_number(&self, value: f64, options: NumberOptions) -> Result<String, FormatError>;
    fn format_date(
        &self,
        value: DateValue<'_>,
        options: DateOptions,
    ) -> Result<String, FormatError>;
    fn format_date_time(
        &self,
        value: DateValue<'_>,
        options: DateTimeOptions,
    ) -> Result<String, FormatError>;
    fn format_relative_time(
        &self,
        timestamp_ms: i64,
        unit: Option<RelativeUnit>,
    ) -> Result<String, FormatError>;
    fn format_list(&self, values: &[&str], kind: ListKind) -> String;
}

/// Register typed locale exports in module order, including the traditional `zhTW` export.
/// An empty export has no messages and does not register a locale.
pub fn register_locale_module<'a>(
    provider: &dyn LocaleProvider,
    exports: impl IntoIterator<Item = (&'a str, Translations)>,
) {
    for (name, translations) in exports {
        if !translations.is_empty() {
            let locale = if name == "zhTW" { "zh-TW" } else { name };
            provider.add_translations(locale, translations, None);
        }
    }
}

pub fn set_provider(
    registry: &Registry,
    provider: Arc<dyn Translator>,
) -> Result<(), AlreadyBonded> {
    registry.register(I18N, provider).map(|_| ())
}

pub fn provider(registry: &Registry) -> Option<Arc<dyn Translator>> {
    registry.get(I18N)
}

pub fn has_provider(registry: &Registry) -> bool {
    registry.is_bonded(I18N)
}

/// Resolve the bonded translation or fall back to the caller's text or the key itself.
pub fn translate(
    registry: &Registry,
    key: &str,
    values: Option<&Values>,
    options: TranslateOptions<'_>,
) -> String {
    if let Some(provider) = provider(registry) {
        return provider.translate(key, values, options);
    }
    let fallback = options.default_value.unwrap_or(key);
    values.map_or_else(
        || fallback.to_owned(),
        |values| interpolate(fallback, values),
    )
}

/// Look for a flat key first, then traverse a nested dotted namespace.
pub fn lookup<'a>(translations: &'a Translations, key: &str) -> Option<&'a str> {
    if let Some(Translation::Text(text)) = translations.get(key) {
        return Some(text);
    }
    let mut parts = key.split('.').peekable();
    let mut namespace = translations;
    while let Some(part) = parts.next() {
        match (namespace.get(part)?, parts.peek().is_some()) {
            (Translation::Text(text), false) => return Some(text),
            (Translation::Namespace(next), true) => namespace = next,
            _ => return None,
        }
    }
    None
}

/// Apply raw template interpolation. Context-specific encoding belongs at the output boundary.
pub fn interpolate(template: &str, values: &Values) -> String {
    interpolate_with_count(template, values, None)
}

/// Apply caller-supplied values and an optional default `count` placeholder.
pub fn interpolate_with_count(template: &str, values: &Values, count: Option<f64>) -> String {
    let mut output = String::with_capacity(template.len());
    let mut remaining = template;
    while let Some((before, after)) = remaining.split_once("{{") {
        output.push_str(before);
        let Some((raw, next)) = after.split_once("}}") else {
            output.push_str("{{");
            output.push_str(after);
            return output;
        };
        let key = raw.trim_matches(|character: char| {
            character == '\u{feff}' || (character.is_whitespace() && character != '\u{0085}')
        });
        if !key.is_empty()
            && key
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        {
            if let Some(value) = values.get(key) {
                value.append(&mut output);
            } else if let Some(count) = count.filter(|_| key == "count") {
                Interpolation::Number(count).append(&mut output);
            } else {
                output.push_str("{{");
                output.push_str(key);
                output.push_str("}}");
            }
            remaining = next;
        } else {
            output.push('{');
            remaining = &remaining[before.len() + 1..];
        }
    }
    output.push_str(remaining);
    output
}
