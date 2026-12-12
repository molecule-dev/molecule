use std::sync::Arc;

use molecule_api::password::{PasswordError, PasswordProvider};
use uuid::Uuid;

pub(crate) struct Passwords {
    provider: Arc<dyn PasswordProvider>,
    placeholder: String,
}

impl Passwords {
    pub(crate) async fn new(provider: Arc<dyn PasswordProvider>) -> Result<Self, PasswordError> {
        let password = Uuid::new_v4().to_string();
        let placeholder = provider.hash(&password, None).await?;
        Ok(Self {
            provider,
            placeholder,
        })
    }

    pub(crate) async fn hash(&self, password: String) -> Result<String, PasswordError> {
        self.provider.hash(&password, None).await
    }

    pub(crate) async fn verify(
        &self,
        password: String,
        hash: Option<&str>,
    ) -> Result<bool, PasswordError> {
        let hash = hash.filter(|hash| !hash.is_empty());
        let matched = self
            .provider
            .compare(&password, hash.unwrap_or(&self.placeholder))
            .await?;
        Ok(hash.is_some() && matched)
    }
}
