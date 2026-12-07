//! Bounded bcrypt jobs for portable `$2b$` password hashes.

use std::sync::Arc;

use async_trait::async_trait;
use bcrypt::HashParts;
use molecule_api::password::{PasswordError, PasswordProvider};
use tokio::sync::Semaphore;

const DEFAULT_COST: u32 = 12;
const MIN_DEFAULT_COST: u32 = 10;
const MIN_COST: u32 = 4;
const MAX_COST: u32 = 16;
const MAX_PASSWORD_BYTES: usize = 72;
const WORKERS: usize = 4;

/// bcrypt hashing runs outside the async executor with a bound on active work.
#[derive(Clone)]
pub struct Bcrypt {
    default_cost: u32,
    workers: Arc<Semaphore>,
}

impl Bcrypt {
    /// Configure an explicit default work factor from four through sixteen rounds.
    pub fn new(default_cost: u32) -> Result<Self, PasswordError> {
        validate_cost(default_cost)?;
        Ok(Self {
            default_cost,
            workers: Arc::new(Semaphore::new(WORKERS)),
        })
    }

    /// Load `SALT_ROUNDS`, clamped to 10–16. Missing or invalid settings use 12.
    pub fn from_environment() -> Self {
        let setting = std::env::var("SALT_ROUNDS").ok();
        Self {
            default_cost: environment_cost(setting.as_deref()),
            workers: Arc::new(Semaphore::new(WORKERS)),
        }
    }
}

impl Default for Bcrypt {
    fn default() -> Self {
        Self {
            default_cost: DEFAULT_COST,
            workers: Arc::new(Semaphore::new(WORKERS)),
        }
    }
}

#[async_trait]
impl PasswordProvider for Bcrypt {
    async fn hash(&self, password: &str, cost: Option<u32>) -> Result<String, PasswordError> {
        let cost = cost.unwrap_or(self.default_cost);
        validate_cost(cost)?;
        if password.len() > MAX_PASSWORD_BYTES {
            return Err(PasswordError::TooLong);
        }
        let permit = Arc::clone(&self.workers)
            .try_acquire_owned()
            .map_err(|_| PasswordError::Busy)?;
        let password = password.to_owned();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            bcrypt::hash(password, cost).map_err(|_| PasswordError::WorkFailed)
        })
        .await
        .map_err(|_| PasswordError::WorkFailed)?
    }

    async fn compare(&self, password: &str, hash: &str) -> Result<bool, PasswordError> {
        if password.len() > MAX_PASSWORD_BYTES {
            return Ok(false);
        }
        if !hash.is_ascii() {
            return Err(PasswordError::InvalidHash);
        }
        let details: HashParts = hash.parse().map_err(|_| PasswordError::InvalidHash)?;
        validate_cost(details.get_cost())?;
        let permit = Arc::clone(&self.workers)
            .try_acquire_owned()
            .map_err(|_| PasswordError::Busy)?;
        let (password, hash) = (password.to_owned(), hash.to_owned());
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            bcrypt::verify(password, &hash).map_err(|_| PasswordError::InvalidHash)
        })
        .await
        .map_err(|_| PasswordError::WorkFailed)?
    }
}

fn validate_cost(cost: u32) -> Result<(), PasswordError> {
    if !(MIN_COST..=MAX_COST).contains(&cost) {
        return Err(PasswordError::InvalidCost);
    }
    Ok(())
}

fn environment_cost(setting: Option<&str>) -> u32 {
    setting
        .and_then(|value| value.trim().parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value != 0.0 && value.fract() == 0.0)
        .map_or(DEFAULT_COST, |value| {
            value.clamp(f64::from(MIN_DEFAULT_COST), f64::from(MAX_COST)) as u32
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_environment_cost_before_work_and_defaults_on_invalid_config() {
        for (setting, expected) in [
            (None, 12),
            (Some("0"), 12),
            (Some("invalid"), 12),
            (Some("9.5"), 12),
            (Some("-2"), 10),
            (Some(" 9 "), 10),
            (Some("11"), 11),
            (Some("32"), 16),
        ] {
            assert_eq!(environment_cost(setting), expected);
        }
    }

    #[tokio::test]
    async fn saturated_workers_reject_excess_work_without_starting_hashing() {
        let provider = Bcrypt::new(4).unwrap();
        let _workers = provider.workers.acquire_many(WORKERS as u32).await.unwrap();
        assert_eq!(
            provider.hash("rust-test-password", None).await,
            Err(PasswordError::Busy)
        );
    }
}
