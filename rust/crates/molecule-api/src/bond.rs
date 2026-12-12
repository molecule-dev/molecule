//! An application-scoped registry for replaceable providers.

use std::any::{Any, TypeId};
use std::collections::{BTreeMap, HashMap};
use std::error::Error;
use std::fmt;
use std::marker::PhantomData;
use std::sync::{Arc, RwLock};

use indexmap::{IndexMap, IndexSet};

use crate::{analytics, logger};

/// The identity and Rust interface of a provider category.
///
/// Declare this once in the crate that owns the interface. Use the same
/// category constant when wiring providers and when consuming them.
///
/// ```compile_fail
/// use std::sync::Arc;
/// use molecule_api::bond::{Category, Registry};
/// trait Cache: Send + Sync {}
/// const CACHE: Category<dyn Cache> = Category::new("cache");
/// Registry::default().bond(CACHE, Arc::new("not a cache"));
/// ```
pub struct Category<T: ?Sized> {
    name: &'static str,
    contract: PhantomData<fn() -> T>,
}

impl<T: ?Sized> Copy for Category<T> {}

impl<T: ?Sized> Clone for Category<T> {
    fn clone(&self) -> Self {
        *self
    }
}

impl<T: ?Sized + 'static> Category<T> {
    /// Associate a stable category name with its provider interface.
    pub const fn new(name: &'static str) -> Self {
        Self {
            name,
            contract: PhantomData,
        }
    }

    /// The stable configuration name used to identify this category.
    pub const fn name(self) -> &'static str {
        self.name
    }

    fn key(self) -> CategoryKey {
        CategoryKey {
            name: self.name,
            contract: TypeId::of::<T>(),
        }
    }
}

#[derive(Clone, Copy, Eq, Hash, PartialEq)]
struct CategoryKey {
    name: &'static str,
    contract: TypeId,
}

type ErasedProvider = Box<dyn Any + Send + Sync>;

#[derive(Default)]
struct Providers {
    singleton: Option<ErasedProvider>,
    named: IndexMap<String, ErasedProvider>,
    singleton_auto_promoted: bool,
}

#[derive(Clone, Copy)]
enum NamedDefault {
    None,
    First,
    Unambiguous,
}

pub(crate) enum DefaultProvider<T: ?Sized> {
    Missing,
    Ambiguous,
    Selected(Arc<T>),
}

/// A missing provider required by a consumer or startup validation.
#[derive(Debug, Eq, PartialEq)]
pub struct MissingBond {
    pub category: &'static str,
    pub name: Option<String>,
}

impl fmt::Display for MissingBond {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.name {
            Some(name) => write!(formatter, "no provider bonded for {}:{name}", self.category),
            None => write!(
                formatter,
                "no singleton provider bonded for {}",
                self.category
            ),
        }
    }
}

impl Error for MissingBond {}

/// Shared, thread-safe singleton and named provider bindings.
///
/// The application owns the registry. Readers acquire an owned `Arc`, so a
/// replacement or removal affects future lookups while in-flight work can
/// finish using its existing provider.
#[derive(Default)]
pub struct Registry {
    state: RwLock<RegistryState>,
}

#[derive(Default)]
struct RegistryState {
    providers: HashMap<CategoryKey, Providers>,
    expected: IndexSet<CategoryKey>,
    config: BondConfig,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct BondConfig {
    pub strict: bool,
    pub verbose: bool,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Configure {
    pub strict: Option<bool>,
    pub verbose: Option<bool>,
}

#[derive(Debug, Eq, PartialEq)]
pub struct AlreadyBonded {
    pub category: &'static str,
    pub name: Option<String>,
}

impl fmt::Display for AlreadyBonded {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.name {
            Some(name) => write!(
                formatter,
                "Provider '{}:{name}' is already bonded. Unbond first or disable strict mode.",
                self.category
            ),
            None => write!(
                formatter,
                "Provider '{}' is already bonded. Unbond first or disable strict mode.",
                self.category,
            ),
        }
    }
}

impl Error for AlreadyBonded {}

#[derive(Debug, Default, Eq, PartialEq)]
pub struct UnresolvedBonds {
    pub missing: Vec<&'static str>,
    pub named_only: Vec<&'static str>,
}

impl fmt::Display for UnresolvedBonds {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        if !self.missing.is_empty() {
            write!(
                formatter,
                "Missing required bond providers: {}. Wire them before starting the server.",
                self.missing.join(", "),
            )?;
        }
        if !self.named_only.is_empty() {
            if !self.missing.is_empty() {
                formatter.write_str(" ")?;
            }
            write!(
                formatter,
                "Bond types expected as singletons but bonded ONLY as named providers: {}. Review the expect_bond() call for each category.",
                self.named_only.join(", "),
            )?;
        }
        Ok(())
    }
}

impl Error for UnresolvedBonds {}

impl Registry {
    pub fn configure(&self, update: Configure) -> BondConfig {
        let mut state = self.state.write().expect("bond registry lock poisoned");
        if let Some(strict) = update.strict {
            state.config.strict = strict;
        }
        if let Some(verbose) = update.verbose {
            state.config.verbose = verbose;
        }
        state.config
    }

    pub fn config(&self) -> BondConfig {
        self.state
            .read()
            .expect("bond registry lock poisoned")
            .config
    }

    /// Register a singleton under the current strict-mode rules.
    pub fn register<T: ?Sized + Send + Sync + 'static>(
        &self,
        category: Category<T>,
        provider: Arc<T>,
    ) -> Result<Option<Arc<T>>, AlreadyBonded> {
        let mut state = self.state.write().expect("bond registry lock poisoned");
        let strict = state.config.strict;
        let providers = state.providers.entry(category.key()).or_default();
        if strict && providers.singleton.is_some() {
            return Err(AlreadyBonded {
                category: category.name,
                name: None,
            });
        }
        providers.singleton_auto_promoted = false;
        let previous = providers.singleton.replace(Box::new(provider));
        drop(state);
        Ok(previous.and_then(owned_provider))
    }

    /// Register a named provider under the current strict-mode rules.
    pub fn register_named<T: ?Sized + Send + Sync + 'static>(
        &self,
        category: Category<T>,
        name: impl Into<String>,
        provider: Arc<T>,
    ) -> Result<Option<Arc<T>>, AlreadyBonded> {
        self.register_named_inner(category, name.into(), provider, NamedDefault::None)
    }

    /// Register a named provider and use it as the default if none is set.
    pub fn register_named_and_default<T: ?Sized + Send + Sync + 'static>(
        &self,
        category: Category<T>,
        name: impl Into<String>,
        provider: Arc<T>,
    ) -> Result<Option<Arc<T>>, AlreadyBonded> {
        self.register_named_inner(category, name.into(), provider, NamedDefault::First)
    }

    /// Promote a named provider for startup validation, with default resolution
    /// declining once more than one name is registered.
    pub(crate) fn register_named_and_promote<T: ?Sized + Send + Sync + 'static>(
        &self,
        category: Category<T>,
        name: impl Into<String>,
        provider: Arc<T>,
    ) -> Result<Option<Arc<T>>, AlreadyBonded> {
        self.register_named_inner(category, name.into(), provider, NamedDefault::Unambiguous)
    }

    fn register_named_inner<T: ?Sized + Send + Sync + 'static>(
        &self,
        category: Category<T>,
        name: String,
        provider: Arc<T>,
        default: NamedDefault,
    ) -> Result<Option<Arc<T>>, AlreadyBonded> {
        let mut state = self.state.write().expect("bond registry lock poisoned");
        let strict = state.config.strict;
        let providers = state.providers.entry(category.key()).or_default();
        if strict && providers.named.contains_key(&name) {
            return Err(AlreadyBonded {
                category: category.name,
                name: Some(name),
            });
        }
        if !matches!(default, NamedDefault::None) && providers.singleton.is_none() {
            providers.singleton = Some(Box::new(Arc::clone(&provider)));
            providers.singleton_auto_promoted = matches!(default, NamedDefault::Unambiguous);
        }
        let previous = providers.named.insert(name, Box::new(provider));
        drop(state);
        Ok(previous.and_then(owned_provider))
    }

    /// Declare a singleton requirement for this application.
    pub fn expect_bond<T: ?Sized + Send + Sync + 'static>(&self, category: Category<T>) {
        self.state
            .write()
            .expect("bond registry lock poisoned")
            .expected
            .insert(category.key());
    }

    pub fn unexpect_bond<T: ?Sized + Send + Sync + 'static>(&self, category: Category<T>) {
        self.state
            .write()
            .expect("bond registry lock poisoned")
            .expected
            .shift_remove(&category.key());
    }

    pub fn validate_bonds(&self) -> Result<(), UnresolvedBonds> {
        let state = self.state.read().expect("bond registry lock poisoned");
        let mut issues = UnresolvedBonds::default();
        for category in &state.expected {
            match state.providers.get(category) {
                Some(providers) if providers.singleton.is_some() => {}
                Some(providers) if !providers.named.is_empty() => {
                    issues.named_only.push(category.name)
                }
                _ => issues.missing.push(category.name),
            }
        }
        if issues.missing.is_empty() && issues.named_only.is_empty() {
            Ok(())
        } else {
            Err(issues)
        }
    }

    /// Remove providers while retaining this application's requirements and configuration.
    pub fn reset(&self) {
        let previous = {
            let mut state = self.state.write().expect("bond registry lock poisoned");
            std::mem::take(&mut state.providers)
        };
        drop(previous);
    }

    pub fn logger(self: &Arc<Self>) -> BondedLogger {
        BondedLogger(self.clone())
    }

    pub fn analytics(self: &Arc<Self>) -> BondedAnalytics {
        BondedAnalytics(self.clone())
    }

    /// Explicitly replace a singleton. Use registration to enforce strict mode at startup.
    pub fn bond<T: ?Sized + Send + Sync + 'static>(
        &self,
        category: Category<T>,
        provider: Arc<T>,
    ) -> Option<Arc<T>> {
        let previous = {
            let mut state = self.state.write().expect("bond registry lock poisoned");
            let providers = state.providers.entry(category.key()).or_default();
            providers.singleton_auto_promoted = false;
            providers.singleton.replace(Box::new(provider))
        };
        previous.and_then(owned_provider)
    }

    /// Get a singleton or install the supplied provider under the same registry lock.
    pub fn get_or_bond<T: ?Sized + Send + Sync + 'static>(
        &self,
        category: Category<T>,
        provider: Arc<T>,
    ) -> Arc<T> {
        let mut state = self.state.write().expect("bond registry lock poisoned");
        let singleton = &mut state.providers.entry(category.key()).or_default().singleton;
        if let Some(existing) = singleton
            .as_ref()
            .and_then(|value| value.downcast_ref::<Arc<T>>())
        {
            return existing.clone();
        }
        *singleton = Some(Box::new(Arc::clone(&provider)));
        provider
    }

    /// Explicitly replace a named provider. Use registration to enforce strict mode at startup.
    pub fn bond_named<T: ?Sized + Send + Sync + 'static>(
        &self,
        category: Category<T>,
        name: impl Into<String>,
        provider: Arc<T>,
    ) -> Option<Arc<T>> {
        let name = name.into();
        let previous = self
            .state
            .write()
            .expect("bond registry lock poisoned")
            .providers
            .entry(category.key())
            .or_default()
            .named
            .insert(name, Box::new(provider));
        previous.and_then(owned_provider)
    }

    /// Retrieve the singleton for a category, if one is registered.
    pub fn get<T: ?Sized + Send + Sync + 'static>(&self, category: Category<T>) -> Option<Arc<T>> {
        let state = self.state.read().expect("bond registry lock poisoned");
        let providers = &state.providers;
        providers
            .get(&category.key())?
            .singleton
            .as_ref()?
            .downcast_ref::<Arc<T>>()
            .cloned()
    }

    pub(crate) fn default_or_only_named<T: ?Sized + Send + Sync + 'static>(
        &self,
        category: Category<T>,
    ) -> DefaultProvider<T> {
        let state = self.state.read().expect("bond registry lock poisoned");
        let providers = &state.providers;
        let Some(category) = providers.get(&category.key()) else {
            return DefaultProvider::Missing;
        };
        if let Some(provider) = category
            .singleton
            .as_ref()
            .and_then(|provider| provider.downcast_ref::<Arc<T>>())
        {
            if category.singleton_auto_promoted && category.named.len() > 1 {
                return DefaultProvider::Ambiguous;
            }
            return DefaultProvider::Selected(provider.clone());
        }
        if category.named.len() > 1 {
            return DefaultProvider::Ambiguous;
        }
        category
            .named
            .values()
            .next()
            .and_then(|provider| provider.downcast_ref::<Arc<T>>())
            .map_or(DefaultProvider::Missing, |provider| {
                DefaultProvider::Selected(provider.clone())
            })
    }

    /// Retrieve a provider by its category and name.
    pub fn get_named<T: ?Sized + Send + Sync + 'static>(
        &self,
        category: Category<T>,
        name: &str,
    ) -> Option<Arc<T>> {
        let state = self.state.read().expect("bond registry lock poisoned");
        let providers = &state.providers;
        providers
            .get(&category.key())?
            .named
            .get(name)?
            .downcast_ref::<Arc<T>>()
            .cloned()
    }

    /// Whether a singleton provider is registered.
    pub fn is_bonded<T: ?Sized + Send + Sync + 'static>(&self, category: Category<T>) -> bool {
        self.get(category).is_some()
    }

    /// Whether one named provider is registered.
    pub fn is_named_bonded<T: ?Sized + Send + Sync + 'static>(
        &self,
        category: Category<T>,
        name: &str,
    ) -> bool {
        self.get_named(category, name).is_some()
    }

    /// Find a singleton required by the caller.
    pub fn require<T: ?Sized + Send + Sync + 'static>(
        &self,
        category: Category<T>,
    ) -> Result<Arc<T>, MissingBond> {
        self.get(category).ok_or(MissingBond {
            category: category.name,
            name: None,
        })
    }

    /// Find a named bond required by the caller.
    pub fn require_named<T: ?Sized + Send + Sync + 'static>(
        &self,
        category: Category<T>,
        name: &str,
    ) -> Result<Arc<T>, MissingBond> {
        self.get_named(category, name).ok_or_else(|| MissingBond {
            category: category.name,
            name: Some(name.to_owned()),
        })
    }

    /// Copy the set of named providers at the time of this lookup.
    pub fn named<T: ?Sized + Send + Sync + 'static>(
        &self,
        category: Category<T>,
    ) -> BTreeMap<String, Arc<T>> {
        self.named_in_order(category).into_iter().collect()
    }

    /// Copy named providers in registration order for order-sensitive consumers.
    pub fn named_in_order<T: ?Sized + Send + Sync + 'static>(
        &self,
        category: Category<T>,
    ) -> Vec<(String, Arc<T>)> {
        let state = self.state.read().expect("bond registry lock poisoned");
        let providers = &state.providers;
        let Some(category) = providers.get(&category.key()) else {
            return Vec::new();
        };
        category
            .named
            .iter()
            .filter_map(|(name, provider)| {
                Some((name.clone(), provider.downcast_ref::<Arc<T>>()?.clone()))
            })
            .collect()
    }

    /// Remove and return the singleton for the category.
    pub fn unbond<T: ?Sized + Send + Sync + 'static>(
        &self,
        category: Category<T>,
    ) -> Option<Arc<T>> {
        let previous = {
            let mut state = self.state.write().expect("bond registry lock poisoned");
            let providers = state.providers.get_mut(&category.key())?;
            providers.singleton_auto_promoted = false;
            providers.singleton.take()
        };
        previous.and_then(owned_provider)
    }

    /// Remove and return one named provider.
    pub fn unbond_named<T: ?Sized + Send + Sync + 'static>(
        &self,
        category: Category<T>,
        name: &str,
    ) -> Option<Arc<T>> {
        let previous = self
            .state
            .write()
            .expect("bond registry lock poisoned")
            .providers
            .get_mut(&category.key())?
            .named
            .shift_remove(name);
        previous.and_then(owned_provider)
    }

    /// Remove all providers bonded to a category.
    pub fn clear<T: ?Sized + Send + Sync + 'static>(&self, category: Category<T>) {
        let previous = self
            .state
            .write()
            .expect("bond registry lock poisoned")
            .providers
            .remove(&category.key());
        drop(previous);
    }
}

fn owned_provider<T: ?Sized + Send + Sync + 'static>(provider: ErasedProvider) -> Option<Arc<T>> {
    provider.downcast::<Arc<T>>().ok().map(|provider| *provider)
}

/// Logger handle that resolves the provider and applies the console fallback per event.
pub struct BondedLogger(Arc<Registry>);

impl logger::Logger for BondedLogger {
    fn emit(&self, entry: logger::Entry<'_>) {
        if let Some(provider) = self.0.get(logger::LOGGER) {
            provider.emit(entry);
        } else if entry.level >= logger::Level::from_env() {
            logger::Console.emit(entry);
        }
    }
}

/// Analytics handle that resolves the provider for each event.
pub struct BondedAnalytics(Arc<Registry>);

impl BondedAnalytics {
    pub async fn identify(&self, user: analytics::User) -> Result<(), analytics::AnalyticsError> {
        if let Some(provider) = self.0.get(analytics::ANALYTICS) {
            provider.identify(user).await?;
        }
        Ok(())
    }

    pub async fn track(&self, event: analytics::Event) -> Result<(), analytics::AnalyticsError> {
        if let Some(provider) = self.0.get(analytics::ANALYTICS) {
            provider.track(event).await?;
        }
        Ok(())
    }

    pub async fn page(&self, view: analytics::PageView) -> Result<(), analytics::AnalyticsError> {
        if let Some(provider) = self.0.get(analytics::ANALYTICS) {
            provider.page(view).await?;
        }
        Ok(())
    }
}
