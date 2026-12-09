//! In-memory translations and CLDR plural selection for the bundled locale catalogs.

mod dates;
mod formats;

pub use dates::format_calendar_date;
pub use molecule_api::i18n::{
    CurrencyCode, DateOptions, DateStyle, DateTimeOptions, DateValue, Direction, FormatError,
    ListKind, LocaleConfig, NumberOptions, NumberStyle, RelativeUnit, TimeStyle, UnknownLocale,
};

use std::sync::{Arc, RwLock};

use fixed_decimal::Decimal;
use icu_locale_core::Locale;
use icu_plurals::{PluralCategory, PluralRules};
use indexmap::IndexMap;
use molecule_api::{
    bond::Registry,
    i18n::{
        I18N, LocaleProvider, TranslateOptions, Translation, Translations, Translator, Values,
        interpolate_with_count, lookup,
    },
};
use molecule_api_catalogs::{locale_catalog, locale_packages};

struct Locales {
    default: String,
    configs: IndexMap<String, LocaleConfig>,
}

/// Application-scoped locale registry. Request handlers can pass a locale without mutating it.
pub struct Simple(RwLock<Locales>);

impl Default for Simple {
    fn default() -> Self {
        Self::new("en", Vec::new())
    }
}

/// Install the standard application fallback on first access.
pub fn application_provider(registry: &Registry) -> Arc<dyn Translator> {
    registry
        .get(I18N)
        .unwrap_or_else(|| registry.get_or_bond(I18N, Arc::new(Simple::default())))
}

impl Simple {
    pub fn new(initial_locale: &str, configs: Vec<LocaleConfig>) -> Self {
        let mut configs = configs
            .into_iter()
            .map(|locale| (locale.code.clone(), locale))
            .collect::<IndexMap<_, _>>();
        configs
            .entry("en".to_owned())
            .or_insert_with(|| LocaleConfig {
                code: "en".to_owned(),
                name: "English".to_owned(),
                direction: Some(Direction::Ltr),
                ..LocaleConfig::default()
            });
        configs
            .entry(initial_locale.to_owned())
            .or_insert_with(|| LocaleConfig {
                code: initial_locale.to_owned(),
                name: initial_locale.to_owned(),
                ..LocaleConfig::default()
            });
        Self(RwLock::new(Locales {
            default: initial_locale.to_owned(),
            configs,
        }))
    }

    /// Load every managed Molecule translation bundle in canonical package order.
    pub fn bundled() -> Self {
        let provider = Self::default();
        for package in locale_packages() {
            provider.add_bundle(package);
        }
        provider
    }

    /// Add the translations from one synced package. Returns false for an unknown package.
    pub fn add_bundle(&self, package: &str) -> bool {
        let Some(catalog) = locale_catalog(package) else {
            return false;
        };
        let mut state = self.0.write().expect("locale catalog lock poisoned");
        for (locale, config) in catalog {
            let translations = config
                .messages
                .iter()
                .map(|(key, value)| (key.clone(), Translation::Text(value.clone())));
            let existing = state
                .configs
                .entry(locale.clone())
                .or_insert_with(|| LocaleConfig {
                    code: locale.clone(),
                    name: locale.clone(),
                    ..LocaleConfig::default()
                });
            existing.translations.extend(translations);
        }
        true
    }

    pub fn locale(&self) -> String {
        self.0
            .read()
            .expect("locale catalog lock poisoned")
            .default
            .clone()
    }

    pub fn set_locale(&self, locale: &str) -> Result<(), UnknownLocale> {
        let mut state = self.0.write().expect("locale catalog lock poisoned");
        if !state.configs.contains_key(locale) {
            return Err(UnknownLocale(locale.to_owned()));
        }
        state.default = locale.to_owned();
        Ok(())
    }

    pub fn locales(&self) -> Vec<LocaleConfig> {
        self.0
            .read()
            .expect("locale catalog lock poisoned")
            .configs
            .values()
            .cloned()
            .collect()
    }

    pub fn direction(&self) -> Direction {
        let state = self.0.read().expect("locale catalog lock poisoned");
        state
            .configs
            .get(&state.default)
            .and_then(|locale| locale.direction)
            .unwrap_or(Direction::Ltr)
    }

    pub fn add_locale(&self, mut locale: LocaleConfig) {
        let mut state = self.0.write().expect("locale catalog lock poisoned");
        if let Some(previous) = state.configs.get_mut(&locale.code) {
            let mut translations = std::mem::take(&mut previous.translations);
            merge(&mut translations, std::mem::take(&mut locale.translations));
            locale.translations = translations;
        }
        state.configs.insert(locale.code.clone(), locale);
    }

    pub fn add_translations(
        &self,
        locale: &str,
        translations: Translations,
        namespace: Option<&str>,
    ) {
        let mut state = self.0.write().expect("locale catalog lock poisoned");
        let existing = state
            .configs
            .entry(locale.to_owned())
            .or_insert_with(|| LocaleConfig {
                code: locale.to_owned(),
                name: locale.to_owned(),
                ..LocaleConfig::default()
            });
        let translations = match namespace.filter(|namespace| !namespace.is_empty()) {
            Some(namespace) => {
                Translations::from([(namespace.to_owned(), Translation::Namespace(translations))])
            }
            None => translations,
        };
        merge(&mut existing.translations, translations);
    }

    /// Check the requested locale and the English fallback in the same order as rendering.
    pub fn exists(&self, key: &str, locale: Option<&str>) -> bool {
        let state = self.0.read().expect("locale catalog lock poisoned");
        translated(&state, key, locale.unwrap_or(&state.default), None).is_some()
    }
}

impl Translator for Simple {
    fn translate(
        &self,
        key: &str,
        values: Option<&Values>,
        options: TranslateOptions<'_>,
    ) -> String {
        let state = self.0.read().expect("locale catalog lock poisoned");
        let locale = options.locale.unwrap_or(&state.default);
        let message = translated(&state, key, locale, options.count)
            .or(options.default_value)
            .unwrap_or(key);
        match (values, options.count) {
            (None, None) => message.to_owned(),
            (Some(values), count) => interpolate_with_count(message, values, count),
            (None, count) => interpolate_with_count(message, &Values::new(), count),
        }
    }

    fn locale_provider(&self) -> Option<&dyn LocaleProvider> {
        Some(self)
    }
}

impl LocaleProvider for Simple {
    fn locale(&self) -> String {
        Simple::locale(self)
    }

    fn set_locale(&self, locale: &str) -> Result<(), UnknownLocale> {
        Simple::set_locale(self, locale)
    }

    fn locales(&self) -> Vec<LocaleConfig> {
        Simple::locales(self)
    }

    fn direction(&self) -> Direction {
        Simple::direction(self)
    }

    fn add_locale(&self, locale: LocaleConfig) {
        Simple::add_locale(self, locale);
    }

    fn add_translations(&self, locale: &str, translations: Translations, namespace: Option<&str>) {
        Simple::add_translations(self, locale, translations, namespace);
    }

    fn exists(&self, key: &str, locale: Option<&str>) -> bool {
        Simple::exists(self, key, locale)
    }

    fn format_number(&self, value: f64, options: NumberOptions) -> Result<String, FormatError> {
        Simple::format_number(self, value, options)
    }

    fn format_date(
        &self,
        value: DateValue<'_>,
        options: DateOptions,
    ) -> Result<String, FormatError> {
        Simple::format_date(self, value, options)
    }

    fn format_date_time(
        &self,
        value: DateValue<'_>,
        options: DateTimeOptions,
    ) -> Result<String, FormatError> {
        Simple::format_date_time(self, value, options)
    }

    fn format_relative_time(
        &self,
        timestamp_ms: i64,
        unit: Option<RelativeUnit>,
    ) -> Result<String, FormatError> {
        Simple::format_relative_time(self, timestamp_ms, unit)
    }

    fn format_list(&self, values: &[&str], kind: ListKind) -> String {
        Simple::format_list(self, values, kind)
    }
}

fn merge(target: &mut Translations, source: Translations) {
    for (key, value) in source {
        if let Translation::Namespace(nested) = value {
            if let Some(Translation::Namespace(existing)) = target.get_mut(&key) {
                merge(existing, nested);
            } else {
                target.insert(key, Translation::Namespace(nested));
            }
        } else {
            target.insert(key, value);
        }
    }
}

fn translated<'a>(
    state: &'a Locales,
    key: &str,
    locale: &str,
    count: Option<f64>,
) -> Option<&'a str> {
    let plural = count.map(|count| format!("{key}_{}", plural_category(locale, count)));
    let other = count.map(|_| format!("{key}_other"));
    let find = |locale| {
        let translations = &state.configs.get(locale)?.translations;
        let variant = plural
            .as_deref()
            .and_then(|plural| lookup(translations, plural))
            .filter(|value| !value.is_empty());
        variant
            .or_else(|| {
                other
                    .as_deref()
                    .and_then(|other| lookup(translations, other))
            })
            .or_else(|| lookup(translations, key))
    };
    find(locale).or_else(|| (locale != "en").then(|| find("en")).flatten())
}

/// Cardinal CLDR category using the default three fractional digits of Intl.PluralRules.
pub fn plural_category(locale: &str, count: f64) -> &'static str {
    let locale = locale
        .parse::<Locale>()
        .unwrap_or_else(|_| "en".parse().expect("fixed locale"));
    let decimal = format!("{:.3}", count.abs());
    let decimal = decimal.trim_end_matches('0').trim_end_matches('.');
    let operands = decimal.parse::<Decimal>().ok();
    let rules = PluralRules::try_new_cardinal(locale.into()).ok();
    match operands
        .zip(rules)
        .map_or(PluralCategory::Other, |(operands, rules)| {
            rules.category_for(&operands)
        }) {
        PluralCategory::Zero => "zero",
        PluralCategory::One => "one",
        PluralCategory::Two => "two",
        PluralCategory::Few => "few",
        PluralCategory::Many => "many",
        PluralCategory::Other => "other",
    }
}
