//! An application-scoped registry for replaceable providers.

use std::any::{Any, TypeId};
use std::collections::{BTreeMap, HashMap};
use std::error::Error;
use std::fmt;
use std::marker::PhantomData;
use std::sync::{Arc, RwLock};

use indexmap::IndexMap;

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
    providers: RwLock<HashMap<CategoryKey, Providers>>,
}

impl Registry {
    /// Install or replace a singleton and return the previous provider.
    pub fn bond<T: ?Sized + Send + Sync + 'static>(
        &self,
        category: Category<T>,
        provider: Arc<T>,
    ) -> Option<Arc<T>> {
        let previous = self
            .providers
            .write()
            .expect("bond registry lock poisoned")
            .entry(category.key())
            .or_default()
            .singleton
            .replace(Box::new(provider));
        previous.and_then(owned_provider)
    }

    /// Get a singleton or install the supplied provider under the same registry lock.
    pub fn get_or_bond<T: ?Sized + Send + Sync + 'static>(
        &self,
        category: Category<T>,
        provider: Arc<T>,
    ) -> Arc<T> {
        let mut providers = self.providers.write().expect("bond registry lock poisoned");
        let singleton = &mut providers.entry(category.key()).or_default().singleton;
        if let Some(existing) = singleton
            .as_ref()
            .and_then(|value| value.downcast_ref::<Arc<T>>())
        {
            return existing.clone();
        }
        *singleton = Some(Box::new(Arc::clone(&provider)));
        provider
    }

    /// Install or replace one named provider and return the previous provider.
    pub fn bond_named<T: ?Sized + Send + Sync + 'static>(
        &self,
        category: Category<T>,
        name: impl Into<String>,
        provider: Arc<T>,
    ) -> Option<Arc<T>> {
        let name = name.into();
        let previous = self
            .providers
            .write()
            .expect("bond registry lock poisoned")
            .entry(category.key())
            .or_default()
            .named
            .insert(name, Box::new(provider));
        previous.and_then(owned_provider)
    }

    /// Retrieve the singleton for a category, if one is registered.
    pub fn get<T: ?Sized + Send + Sync + 'static>(&self, category: Category<T>) -> Option<Arc<T>> {
        let providers = self.providers.read().expect("bond registry lock poisoned");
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
        let providers = self.providers.read().expect("bond registry lock poisoned");
        let Some(category) = providers.get(&category.key()) else {
            return DefaultProvider::Missing;
        };
        if let Some(provider) = category
            .singleton
            .as_ref()
            .and_then(|provider| provider.downcast_ref::<Arc<T>>())
        {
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
        let providers = self.providers.read().expect("bond registry lock poisoned");
        providers
            .get(&category.key())?
            .named
            .get(name)?
            .downcast_ref::<Arc<T>>()
            .cloned()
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
        let providers = self.providers.read().expect("bond registry lock poisoned");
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
        let previous = self
            .providers
            .write()
            .expect("bond registry lock poisoned")
            .get_mut(&category.key())?
            .singleton
            .take();
        previous.and_then(owned_provider)
    }

    /// Remove and return one named provider.
    pub fn unbond_named<T: ?Sized + Send + Sync + 'static>(
        &self,
        category: Category<T>,
        name: &str,
    ) -> Option<Arc<T>> {
        let previous = self
            .providers
            .write()
            .expect("bond registry lock poisoned")
            .get_mut(&category.key())?
            .named
            .shift_remove(name);
        previous.and_then(owned_provider)
    }

    /// Remove all providers bonded to a category.
    pub fn clear<T: ?Sized + Send + Sync + 'static>(&self, category: Category<T>) {
        let previous = self
            .providers
            .write()
            .expect("bond registry lock poisoned")
            .remove(&category.key());
        drop(previous);
    }
}

fn owned_provider<T: ?Sized + Send + Sync + 'static>(provider: ErasedProvider) -> Option<Arc<T>> {
    provider.downcast::<Arc<T>>().ok().map(|provider| *provider)
}
