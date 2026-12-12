use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use molecule_api::{
    analytics::{ANALYTICS, Event},
    bond::{Category, Registry},
    database::{DatabaseError, Parameter},
    logger::{Entry, Level, Logger},
};
use serde_json::{Map, Value};
use tokio::sync::broadcast;
use uuid::Uuid;

use super::{
    AccountColumns, AccountId, AccountTimestamp, Store, decode_error, identifier,
    push_subscription, text,
};

pub const DEVICE: Category<dyn DeviceService> = Category::new("device");

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DeviceRevocation {
    Device(Uuid),
    User(Uuid),
}

/// A device whose owner enabled push notifications.
pub struct SubscribedDevice {
    pub id: Uuid,
    pub platform: Option<String>,
    pub subscription: Option<Value>,
}

#[async_trait]
pub trait DeviceService: Send + Sync {
    async fn create_or_update(&self, user_id: Uuid, name: &str) -> Result<Uuid, DatabaseError>;
    async fn update_last_seen(&self, device_id: Uuid) -> Result<(), DatabaseError>;
    async fn exists(&self, device_id: Uuid) -> Result<bool, DatabaseError>;
    async fn delete(&self, device_id: Uuid) -> Result<(), DatabaseError>;
    async fn delete_by_user(&self, user_id: Uuid) -> Result<(), DatabaseError>;
    async fn delete_others_by_user(
        &self,
        user_id: Uuid,
        keep_device: Uuid,
    ) -> Result<(), DatabaseError>;
    async fn subscriptions(&self, user_id: Uuid) -> Result<Vec<SubscribedDevice>, DatabaseError>;

    fn revocations(&self) -> Option<broadcast::Receiver<DeviceRevocation>> {
        None
    }
}

impl Store {
    pub(crate) fn track_device_event(&self, bonds: Option<&Arc<Registry>>, event: Event) {
        let Some(bonds) = bonds
            .cloned()
            .or_else(|| self.analytics_bonds.as_ref()?.upgrade())
        else {
            return;
        };
        let Some(provider) = bonds.get(ANALYTICS) else {
            return;
        };
        let Ok(permit) = self.analytics_permits.clone().try_acquire_owned() else {
            return;
        };
        let logger = bonds.logger();
        tokio::spawn(async move {
            let _permit = permit;
            let tracked = tokio::time::timeout(Duration::from_secs(3), provider.track(event)).await;
            if !matches!(tracked, Ok(Ok(()))) {
                logger.emit(Entry {
                    level: Level::Debug,
                    message: "Device analytics delivery failed",
                    fields: &Map::new(),
                });
            }
        });
    }
}

#[async_trait]
impl DeviceService for Store {
    async fn create_or_update(&self, user_id: Uuid, name: &str) -> Result<Uuid, DatabaseError> {
        let user = AccountId::new(user_id);
        let candidate = Uuid::new_v4();
        let device = AccountId::new(candidate);
        let now = AccountTimestamp::now();
        let id = if self.columns == AccountColumns::PostgresNative {
            let mut tx = self.database.begin().await?;
            self.columns.lock_devices(tx.as_mut(), &user).await?;
            let owner = tx
                .query(
                    "SELECT id FROM users WHERE id = $1",
                    &[self.columns.id(&user)],
                )
                .await?;
            if owner.rows.is_empty() {
                return Err(DatabaseError::new(
                    molecule_api::database::ErrorKind::ForeignKeyViolation,
                    None,
                    None,
                ));
            }
            let id = self
                .legacy_device(tx.as_mut(), &user, &device, name, &now)
                .await?;
            tx.commit().await?;
            id
        } else {
            let result = self.database.query(
                r#"INSERT INTO devices (id, "userId", name, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $4)
                   ON CONFLICT ("userId", name) DO UPDATE SET "updatedAt" = excluded."updatedAt" RETURNING id"#,
                &[self.columns.id(&device), self.columns.id(&user), Parameter::Text(name), self.columns.timestamp(&now)],
            ).await?;
            identifier(result.rows.first().ok_or_else(decode_error)?, "id")?
        };
        if id == candidate {
            self.track_device_event(
                None,
                Event {
                    name: "device.registered".to_owned(),
                    user_id: Some(user.as_str().to_owned()),
                    properties: Some(Map::from_iter([(
                        "deviceId".to_owned(),
                        Value::String(device.as_str().to_owned()),
                    )])),
                    ..Event::default()
                },
            );
        }
        Ok(id)
    }

    async fn update_last_seen(&self, device_id: Uuid) -> Result<(), DatabaseError> {
        self.database
            .query(
                r#"UPDATE devices SET "updatedAt" = $2 WHERE id = $1"#,
                &[
                    self.columns.id(&AccountId::new(device_id)),
                    self.columns.timestamp(&AccountTimestamp::now()),
                ],
            )
            .await?;
        Ok(())
    }

    async fn exists(&self, device_id: Uuid) -> Result<bool, DatabaseError> {
        let result = self
            .database
            .query(
                "SELECT id FROM devices WHERE id = $1",
                &[self.columns.id(&AccountId::new(device_id))],
            )
            .await?;
        Ok(!result.rows.is_empty())
    }

    async fn delete(&self, device_id: Uuid) -> Result<(), DatabaseError> {
        let deleted = self
            .database
            .query(
                "DELETE FROM devices WHERE id = $1 RETURNING id",
                &[self.columns.id(&AccountId::new(device_id))],
            )
            .await?;
        if !deleted.rows.is_empty() {
            self.notify_revoked(DeviceRevocation::Device(device_id));
        }
        Ok(())
    }

    async fn delete_by_user(&self, user_id: Uuid) -> Result<(), DatabaseError> {
        self.database
            .query(
                r#"DELETE FROM devices WHERE "userId" = $1"#,
                &[self.columns.id(&AccountId::new(user_id))],
            )
            .await?;
        self.notify_revoked(DeviceRevocation::User(user_id));
        Ok(())
    }

    async fn delete_others_by_user(
        &self,
        user_id: Uuid,
        keep_device: Uuid,
    ) -> Result<(), DatabaseError> {
        self.database
            .query(
                r#"DELETE FROM devices WHERE "userId" = $1 AND id <> $2"#,
                &[
                    self.columns.id(&AccountId::new(user_id)),
                    self.columns.id(&AccountId::new(keep_device)),
                ],
            )
            .await?;
        self.notify_revoked(DeviceRevocation::User(user_id));
        Ok(())
    }

    async fn subscriptions(&self, user_id: Uuid) -> Result<Vec<SubscribedDevice>, DatabaseError> {
        let result = self.database.query(
            r#"SELECT id, "pushPlatform", "pushSubscription" FROM devices WHERE "userId" = $1 AND "hasPushSubscription" = TRUE"#,
            &[self.columns.id(&AccountId::new(user_id))],
        ).await?;
        result
            .rows
            .iter()
            .map(|row| {
                Ok(SubscribedDevice {
                    id: identifier(row, "id")?,
                    platform: text(row, "pushPlatform"),
                    subscription: push_subscription(row)?,
                })
            })
            .collect()
    }

    fn revocations(&self) -> Option<broadcast::Receiver<DeviceRevocation>> {
        Some(self.revocations.subscribe())
    }
}
