use std::{
    fmt,
    num::NonZeroUsize,
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, Instant},
};

use async_trait::async_trait;
use chrono::{DateTime, NaiveDate, NaiveDateTime, Utc};
use hashlink::LinkedHashMap;
use molecule_api::{
    bond::{AlreadyBonded, MissingBond, Registry},
    data_store::{DataStore, Identifier},
    database::{Cell, DATABASE, Database, DatabaseError, ErrorKind, Parameter},
    entitlements::{PLAN_CACHE_INVALIDATOR, PlanCacheInvalidator},
};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct StoredPlan {
    pub key: Option<String>,
    pub expires_at: Option<DateTime<Utc>>,
    pub anonymous: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PlanState {
    pub key: Option<String>,
    pub expires_at: Option<DateTime<Utc>>,
}

#[async_trait]
pub trait PlanReader: Send + Sync {
    async fn stored_plan(&self, user_id: &str) -> Result<Option<StoredPlan>, DatabaseError>;
}

pub struct DatabasePlanReader(Arc<dyn Database>);

impl DatabasePlanReader {
    pub fn new(database: Arc<dyn Database>) -> Self {
        Self(database)
    }

    pub fn from_registry(bonds: &Registry) -> Result<Self, MissingBond> {
        bonds.require(DATABASE).map(Self::new)
    }
}

#[async_trait]
impl PlanReader for DatabasePlanReader {
    async fn stored_plan(&self, user_id: &str) -> Result<Option<StoredPlan>, DatabaseError> {
        let data = DataStore::new(self.0.clone());
        let users = Identifier::new("users")?;
        let Some(mut row) = data.find_by_id(&users, Parameter::Text(user_id)).await? else {
            return Ok(None);
        };
        let anonymous = matches!(
            row.remove("isAnonymous"),
            Some(Cell::Boolean(true) | Cell::Integer(1))
        );
        let key = match row.remove("planKey") {
            None | Some(Cell::Null) => None,
            Some(Cell::Text(key)) => Some(key),
            _ => return Err(decode_error()),
        };
        let expires_at = match row.remove("planExpiresAt") {
            None | Some(Cell::Null) => None,
            Some(Cell::Text(raw)) => Some(parse_plan_expiry(&raw).ok_or_else(decode_error)?),
            _ => return Err(decode_error()),
        };
        Ok(Some(StoredPlan {
            key,
            expires_at,
            anonymous,
        }))
    }
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}

fn parse_plan_expiry(raw: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|date| date.with_timezone(&Utc))
        .or_else(|| {
            NaiveDateTime::parse_from_str(raw, "%Y-%m-%d %H:%M:%S%.f")
                .ok()
                .map(|date| date.and_utc())
        })
        .or_else(|| {
            NaiveDate::parse_from_str(raw, "%Y-%m-%d")
                .ok()?
                .and_hms_opt(0, 0, 0)
                .map(|date| date.and_utc())
        })
}

pub type PlanResolver =
    Arc<dyn Fn(Option<&str>, Option<DateTime<Utc>>, &str) -> Option<String> + Send + Sync>;

#[derive(Clone)]
pub struct CacheOptions {
    pub ttl: Duration,
    pub max_entries: NonZeroUsize,
    pub resolver: Option<PlanResolver>,
}

/// Adjust selected options without dropping currently cached plan states.
#[derive(Clone, Default)]
pub struct CacheUpdate {
    pub ttl: Option<Duration>,
    pub max_entries: Option<NonZeroUsize>,
    pub resolver: ResolverUpdate,
}

/// Leave the app resolver in place, reset to the default, or install a new resolver.
#[derive(Clone, Default)]
pub enum ResolverUpdate {
    #[default]
    Keep,
    Clear,
    Set(PlanResolver),
}

impl Default for CacheOptions {
    fn default() -> Self {
        Self {
            ttl: Duration::from_secs(300),
            max_entries: NonZeroUsize::new(50_000).expect("positive default cache capacity"),
            resolver: None,
        }
    }
}

#[derive(Debug)]
pub enum CacheError {
    Database(DatabaseError),
    ConcurrentChange,
}

impl fmt::Display for CacheError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Database(error) => error.fmt(out),
            Self::ConcurrentChange => out.write_str("Plan cache was invalidated during lookup"),
        }
    }
}

impl std::error::Error for CacheError {}

struct Entry {
    value: PlanState,
    deadline: Instant,
    paid_expiry: Option<DateTime<Utc>>,
}

impl Entry {
    fn valid_at(&self, wall: DateTime<Utc>, monotonic: Instant) -> bool {
        monotonic < self.deadline && self.paid_expiry.is_none_or(|expiry| wall < expiry)
    }
}

struct State {
    entries: LinkedHashMap<String, Entry>,
    epoch: u64,
    options: CacheOptions,
}

pub struct PlanCache {
    reader: Arc<dyn PlanReader>,
    state: Mutex<State>,
}

impl PlanCache {
    pub fn new(reader: Arc<dyn PlanReader>, options: CacheOptions) -> Self {
        Self {
            reader,
            state: Mutex::new(State {
                entries: LinkedHashMap::new(),
                epoch: 0,
                options,
            }),
        }
    }

    pub fn register_invalidator(self: &Arc<Self>, bonds: &Registry) -> Result<(), AlreadyBonded> {
        bonds
            .register(PLAN_CACHE_INVALIDATOR, self.clone())
            .map(|_| ())
    }

    pub fn configure(&self, options: CacheOptions) {
        let mut state = self.state();
        state.options = options;
        state.epoch = state.epoch.wrapping_add(1);
    }

    pub fn reconfigure(&self, update: CacheUpdate) {
        let CacheUpdate {
            ttl,
            max_entries,
            resolver,
        } = update;
        if matches!(
            (ttl, max_entries, &resolver),
            (None, None, ResolverUpdate::Keep)
        ) {
            return;
        }
        let mut state = self.state();
        if let Some(ttl) = ttl {
            state.options.ttl = ttl;
        }
        if let Some(max_entries) = max_entries {
            state.options.max_entries = max_entries;
        }
        match resolver {
            ResolverUpdate::Keep => {}
            ResolverUpdate::Clear => state.options.resolver = None,
            ResolverUpdate::Set(resolver) => state.options.resolver = Some(resolver),
        }
        state.epoch = state.epoch.wrapping_add(1);
    }

    pub fn clear(&self) {
        let mut state = self.state();
        state.entries.clear();
        state.epoch = state.epoch.wrapping_add(1);
    }

    pub fn invalidate(&self, user_id: &str) {
        let mut state = self.state();
        state.entries.remove(user_id);
        state.epoch = state.epoch.wrapping_add(1);
    }

    pub fn len(&self) -> usize {
        self.state().entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.state().entries.is_empty()
    }

    pub fn sweep(&self) {
        let now = Utc::now();
        let monotonic = Instant::now();
        self.state()
            .entries
            .retain(|_, entry| entry.valid_at(now, monotonic));
    }

    pub async fn get_key(&self, user_id: &str) -> Result<Option<String>, CacheError> {
        Ok(self.get_state(user_id).await?.key)
    }

    pub async fn get_state(&self, user_id: &str) -> Result<PlanState, CacheError> {
        for _ in 0..4 {
            let (epoch, options) = {
                let state = self.state();
                if let Some(entry) = state
                    .entries
                    .get(user_id)
                    .filter(|entry| entry.valid_at(Utc::now(), Instant::now()))
                {
                    return Ok(entry.value.clone());
                }
                (state.epoch, state.options.clone())
            };
            let stored = self
                .reader
                .stored_plan(user_id)
                .await
                .map_err(CacheError::Database)?
                .unwrap_or_default();
            let now = Utc::now();
            let started = Instant::now();
            let value = effective_plan(stored, now, options.resolver.as_ref(), user_id);
            let mut state = self.state();
            if state.epoch != epoch {
                continue;
            }
            if let Some(entry) = state
                .entries
                .get(user_id)
                .filter(|entry| entry.valid_at(now, started))
            {
                return Ok(entry.value.clone());
            }
            state.entries.remove(user_id);
            if let Some(deadline) = started
                .checked_add(options.ttl)
                .filter(|deadline| *deadline > started)
            {
                while state.entries.len() >= options.max_entries.get() {
                    state.entries.pop_front();
                }
                let paid_expiry = value.expires_at.filter(|expiry| {
                    *expiry > now && value.key.as_deref().is_some_and(|key| key != "anonymous")
                });
                state.entries.insert(
                    user_id.to_owned(),
                    Entry {
                        value: value.clone(),
                        deadline,
                        paid_expiry,
                    },
                );
            }
            return Ok(value);
        }
        Err(CacheError::ConcurrentChange)
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .expect("cache lock is not held while calling application code")
    }
}

impl PlanCacheInvalidator for PlanCache {
    fn invalidate(&self, user_id: &str) {
        PlanCache::invalidate(self, user_id);
    }
}

fn effective_plan(
    stored: StoredPlan,
    now: DateTime<Utc>,
    resolver: Option<&PlanResolver>,
    user: &str,
) -> PlanState {
    let key = if stored.anonymous {
        Some("anonymous".to_owned())
    } else {
        let stored_key = stored
            .key
            .filter(|_| stored.expires_at.is_none_or(|expiry| expiry > now));
        resolver.map_or_else(
            || stored_key.clone(),
            |resolve| resolve(stored_key.as_deref(), stored.expires_at, user),
        )
    };
    PlanState {
        key,
        expires_at: stored.expires_at,
    }
}

#[cfg(test)]
mod tests {
    use chrono::TimeDelta;

    use super::{Entry, Instant, PlanState, Utc};

    #[test]
    fn warmed_paid_entitlement_expires_even_when_cache_ttl_is_still_valid() {
        let wall = Utc::now();
        let monotonic = Instant::now();
        let expires_at = wall + TimeDelta::seconds(5);
        let entry = Entry {
            value: PlanState {
                key: Some("pro".to_owned()),
                expires_at: Some(expires_at),
            },
            deadline: monotonic + std::time::Duration::from_secs(300),
            paid_expiry: Some(expires_at),
        };
        assert!(entry.valid_at(wall, monotonic));
        assert!(!entry.valid_at(expires_at, monotonic));
    }
}
