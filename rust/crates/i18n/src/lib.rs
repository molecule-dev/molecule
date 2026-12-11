//! In-memory translations and CLDR plural selection for the bundled locale catalogs.

mod dates;
mod formats;

pub use dates::{date_interpolation, format_calendar_date};
pub use molecule_api::i18n::{
    CurrencyCode, DateOptions, DateStyle, DateTimeOptions, DateValue, Direction, FormatError,
    ListKind, LocaleConfig, NumberOptions, NumberStyle, NumberUnit, RelativeUnit, TimeStyle,
    UnknownLocale,
};

use std::{
    fmt,
    sync::{Arc, RwLock},
};

use fixed_decimal::{Decimal, SignedRoundingMode, UnsignedRoundingMode};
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
    core_messages: Option<IndexMap<String, Translations>>,
}

impl Locales {
    fn messages(&self, locale: &str) -> Option<&Translations> {
        match &self.core_messages {
            Some(messages) => messages.get(locale),
            None => self.configs.get(locale).map(|config| &config.translations),
        }
    }

    fn messages_mut(&mut self, locale: &str) -> &mut Translations {
        let config = self
            .configs
            .entry(locale.to_owned())
            .or_insert_with(|| empty_locale(locale));
        match &mut self.core_messages {
            Some(messages) => messages.entry(locale.to_owned()).or_default(),
            None => &mut config.translations,
        }
    }
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum ProviderContract {
    CoreFallback,
    SimpleBond,
}

/// Application-scoped locale registry. Request handlers can pass a locale without mutating it.
pub struct Simple {
    state: RwLock<Locales>,
    contract: ProviderContract,
}

impl Default for Simple {
    fn default() -> Self {
        Self::new("en", Vec::new())
    }
}

/// Install the standard application fallback on first access.
pub fn application_provider(registry: &Registry) -> Arc<dyn Translator> {
    registry
        .get(I18N)
        .unwrap_or_else(|| registry.get_or_bond(I18N, Arc::new(Simple::fallback("en"))))
}

/// The selected translator does not implement locale control or formatting.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct LocaleSupportRequired;

impl fmt::Display for LocaleSupportRequired {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("The application's i18n provider does not support locale operations.")
    }
}

impl std::error::Error for LocaleSupportRequired {}

/// Access locale settings or formatting on the selected application provider.
pub fn with_locale_provider<T>(
    registry: &Registry,
    operation: impl FnOnce(&dyn LocaleProvider) -> T,
) -> Result<T, LocaleSupportRequired> {
    let provider = application_provider(registry);
    provider
        .locale_provider()
        .map(operation)
        .ok_or(LocaleSupportRequired)
}

impl Simple {
    /// Create the unbonded core's in-memory provider for an application.
    pub fn fallback(initial_locale: &str) -> Self {
        let config = empty_locale(initial_locale);
        Self {
            state: RwLock::new(Locales {
                default: config.code.clone(),
                configs: IndexMap::from([(config.code.clone(), config)]),
                core_messages: Some(IndexMap::new()),
            }),
            contract: ProviderContract::CoreFallback,
        }
    }

    pub fn new(initial_locale: &str, configs: Vec<LocaleConfig>) -> Self {
        let mut configs = configs
            .into_iter()
            .map(|mut locale| {
                let raw = std::mem::take(&mut locale.translations);
                merge(&mut locale.translations, raw);
                (locale.code.clone(), locale)
            })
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
            .or_insert_with(|| empty_locale(initial_locale));
        Self {
            state: RwLock::new(Locales {
                default: initial_locale.to_owned(),
                configs,
                core_messages: None,
            }),
            contract: ProviderContract::SimpleBond,
        }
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
        let mut state = self.state.write().expect("locale catalog lock poisoned");
        for (locale, config) in catalog {
            let translations = config
                .messages
                .iter()
                .map(|(key, value)| (key.clone(), Translation::Text(value.clone())));
            state.messages_mut(locale).extend(translations);
        }
        true
    }

    pub fn locale(&self) -> String {
        self.state
            .read()
            .expect("locale catalog lock poisoned")
            .default
            .clone()
    }

    pub fn set_locale(&self, locale: &str) -> Result<(), UnknownLocale> {
        let mut state = self.state.write().expect("locale catalog lock poisoned");
        if !state.configs.contains_key(locale) {
            return Err(UnknownLocale(locale.to_owned()));
        }
        state.default = locale.to_owned();
        Ok(())
    }

    pub fn locales(&self) -> Vec<LocaleConfig> {
        self.state
            .read()
            .expect("locale catalog lock poisoned")
            .configs
            .values()
            .cloned()
            .collect()
    }

    pub fn direction(&self) -> Direction {
        let state = self.state.read().expect("locale catalog lock poisoned");
        if self.contract == ProviderContract::CoreFallback {
            let base = state.default.split('-').next().unwrap_or_default();
            return match base {
                "ar" | "he" | "fa" | "ur" | "ps" | "sd" | "yi" => Direction::Rtl,
                _ => Direction::Ltr,
            };
        }
        state
            .configs
            .get(&state.default)
            .and_then(|locale| locale.direction)
            .unwrap_or(Direction::Ltr)
    }

    pub fn add_locale(&self, mut locale: LocaleConfig) {
        let mut state = self.state.write().expect("locale catalog lock poisoned");
        let translations = std::mem::take(&mut locale.translations);
        merge(&mut locale.translations, translations);
        state.configs.insert(locale.code.clone(), locale);
    }

    pub fn add_translations(
        &self,
        locale: &str,
        translations: Translations,
        namespace: Option<&str>,
    ) {
        let mut state = self.state.write().expect("locale catalog lock poisoned");
        let existing = state.messages_mut(locale);
        let translations = match namespace.filter(|namespace| !namespace.is_empty()) {
            Some(namespace) => {
                Translations::from([(namespace.to_owned(), Translation::Namespace(translations))])
            }
            None => translations,
        };
        merge(existing, translations);
    }

    /// Check the requested locale. The simple bond also checks its English fallback.
    pub fn exists(&self, key: &str, locale: Option<&str>) -> bool {
        let state = self.state.read().expect("locale catalog lock poisoned");
        let locale = locale.unwrap_or(&state.default);
        match self.contract {
            ProviderContract::CoreFallback => state
                .messages(locale)
                .is_some_and(|messages| lookup(messages, key).is_some()),
            ProviderContract::SimpleBond => translated(&state, key, locale, None).is_some(),
        }
    }
}

impl Translator for Simple {
    fn translate(
        &self,
        key: &str,
        values: Option<&Values>,
        options: TranslateOptions<'_>,
    ) -> String {
        let state = self.state.read().expect("locale catalog lock poisoned");
        let (locale, count) = match self.contract {
            ProviderContract::CoreFallback => {
                (options.locale.filter(|name| !name.is_empty()), None)
            }
            ProviderContract::SimpleBond => (options.locale, options.count),
        };
        let message = translated(&state, key, locale.unwrap_or(&state.default), count)
            .or(options.default_value)
            .unwrap_or(key);
        match (values, count) {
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

fn empty_locale(code: &str) -> LocaleConfig {
    LocaleConfig {
        code: code.to_owned(),
        name: code.to_owned(),
        ..LocaleConfig::default()
    }
}

fn merge(target: &mut Translations, source: Translations) {
    for (key, value) in source {
        if matches!(key.as_str(), "__proto__" | "constructor" | "prototype") {
            continue;
        }
        if let Translation::Namespace(nested) = value {
            if let Some(Translation::Namespace(existing)) = target.get_mut(&key) {
                merge(existing, nested);
            } else {
                let mut namespace = Translations::new();
                merge(&mut namespace, nested);
                target.insert(key, Translation::Namespace(namespace));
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
        let translations = state.messages(locale)?;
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

/// Cardinal CLDR category matching `@molecule/api-i18n`'s `getPluralForm(count, locale)`.
pub fn get_plural_form(count: f64, locale: &str) -> &'static str {
    plural_category(locale, count)
}

/// Cardinal CLDR category using the default three fractional digits of Intl.PluralRules.
pub fn plural_category(locale: &str, count: f64) -> &'static str {
    let locale = locale
        .parse::<Locale>()
        .unwrap_or_else(|_| "en".parse().expect("fixed locale"));
    let operands = count
        .abs()
        .to_string()
        .parse::<Decimal>()
        .ok()
        .map(|mut count| {
            count.round_with_mode(
                -3,
                SignedRoundingMode::Unsigned(UnsignedRoundingMode::HalfExpand),
            );
            count.trim_end();
            count
        });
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
