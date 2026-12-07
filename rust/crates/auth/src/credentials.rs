use std::fmt;
use std::sync::Arc;

use tokio::sync::Semaphore;
use uuid::Uuid;

#[derive(Debug)]
pub(crate) struct PasswordError;

impl fmt::Display for PasswordError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("password operation failed")
    }
}

impl std::error::Error for PasswordError {}

#[derive(Clone)]
pub(crate) struct Passwords {
    cost: u32,
    placeholder: String,
    workers: Arc<Semaphore>,
}

impl Passwords {
    pub(crate) async fn new(cost: u32) -> Result<Self, PasswordError> {
        let password = Uuid::new_v4().to_string();
        let placeholder = tokio::task::spawn_blocking(move || bcrypt::hash(password, cost))
            .await
            .map_err(|_| PasswordError)?
            .map_err(|_| PasswordError)?;
        Ok(Self {
            cost,
            placeholder,
            workers: Arc::new(Semaphore::new(4)),
        })
    }

    pub(crate) async fn hash(&self, password: String) -> Result<String, PasswordError> {
        let permit = Arc::clone(&self.workers)
            .try_acquire_owned()
            .map_err(|_| PasswordError)?;
        let cost = self.cost;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            bcrypt::non_truncating_hash(password, cost)
        })
        .await
        .map_err(|_| PasswordError)?
        .map_err(|_| PasswordError)
    }

    pub(crate) async fn verify(
        &self,
        password: String,
        hash: Option<&str>,
    ) -> Result<bool, PasswordError> {
        let permit = Arc::clone(&self.workers)
            .try_acquire_owned()
            .map_err(|_| PasswordError)?;
        let has_password = hash.is_some();
        let hash = hash.unwrap_or(&self.placeholder).to_owned();
        if password.len() > 72 {
            return Ok(false);
        }
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            bcrypt::non_truncating_verify(password, &hash).map(|verified| has_password && verified)
        })
        .await
        .map_err(|_| PasswordError)?
        .map_err(|_| PasswordError)
    }
}
