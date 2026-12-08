use std::{fmt, sync::Arc};

use uuid::Uuid;

use crate::{
    bond::{AlreadyBonded, MissingBond, Registry},
    database::DatabaseError,
    i18n::{TranslateOptions, translate},
};

use super::{
    BulkNotification, CreateNotification, NOTIFICATION_CENTER, Notification, NotificationCenter,
    NotificationPage, NotificationQuery, PreferencePatch, Preferences,
};

/// Operations for the notification center bonded into one application.
pub struct NotificationClient<'a>(&'a Registry);

impl<'a> NotificationClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(NOTIFICATION_CENTER);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn NotificationCenter>) -> Result<(), AlreadyBonded> {
        self.0.register(NOTIFICATION_CENTER, provider).map(|_| ())
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(NOTIFICATION_CENTER)
    }

    pub fn provider(&self) -> Result<Arc<dyn NotificationCenter>, NotificationError> {
        self.0.require(NOTIFICATION_CENTER).map_err(|source| NotificationError::NotConfigured {
            message: translate(
                self.0, "notificationCenter.error.noProvider", None, TranslateOptions {
                    default_value: Some(
                        "Notification center provider not configured. Bond one first using bond('notification-center', provider).",
                    ),
                    ..TranslateOptions::default()
                },
            ),
            source,
        })
    }

    pub async fn send(
        &self,
        owner: Uuid,
        message: CreateNotification,
    ) -> Result<Notification, NotificationError> {
        Ok(self.provider()?.send(owner, message).await?)
    }

    pub async fn send_bulk(
        &self,
        entries: Vec<BulkNotification>,
    ) -> Result<Vec<Notification>, NotificationError> {
        Ok(self.provider()?.send_bulk(entries).await?)
    }

    pub async fn get_all(
        &self,
        owner: Uuid,
        query: NotificationQuery,
    ) -> Result<NotificationPage, NotificationError> {
        Ok(self.provider()?.get_all(owner, query).await?)
    }

    pub async fn unread_count(&self, owner: Uuid) -> Result<u64, NotificationError> {
        Ok(self.provider()?.unread_count(owner).await?)
    }

    pub async fn mark_read(&self, owner: Uuid, id: Uuid) -> Result<bool, NotificationError> {
        Ok(self.provider()?.mark_read(owner, id).await?)
    }

    pub async fn mark_all_read(&self, owner: Uuid) -> Result<(), NotificationError> {
        Ok(self.provider()?.mark_all_read(owner).await?)
    }

    pub async fn delete(&self, owner: Uuid, id: Uuid) -> Result<bool, NotificationError> {
        Ok(self.provider()?.delete(owner, id).await?)
    }

    pub async fn get_preferences(&self, owner: Uuid) -> Result<Preferences, NotificationError> {
        Ok(self.provider()?.get_preferences(owner).await?)
    }

    pub async fn set_preferences(
        &self,
        owner: Uuid,
        patch: PreferencePatch,
    ) -> Result<(), NotificationError> {
        Ok(self.provider()?.set_preferences(owner, patch).await?)
    }
}

#[derive(Debug)]
pub enum NotificationError {
    NotConfigured {
        source: MissingBond,
        message: String,
    },
    Database(DatabaseError),
}

impl From<DatabaseError> for NotificationError {
    fn from(error: DatabaseError) -> Self {
        Self::Database(error)
    }
}

impl fmt::Display for NotificationError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotConfigured { message, .. } => formatter.write_str(message),
            Self::Database(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for NotificationError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::NotConfigured { source, .. } => Some(source),
            Self::Database(error) => Some(error),
        }
    }
}
