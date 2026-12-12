//! Per-user, per-event notification delivery preferences.

use std::collections::BTreeMap;
use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Extension, Json, Router};
use molecule_api::bond::Registry;
use molecule_api::database::{Database, DatabaseError};
use molecule_api::i18n::{TranslateOptions, translate};
use molecule_api::middleware::body::{BodyRejection, JsonBody};
use molecule_api::resource::Error;
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use uuid::Uuid;

mod store;
use store::Store;

/// One channel that can be enabled or disabled for an event type.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Channel {
    Email,
    Push,
    Sms,
    InApp,
}

/// Channel defaults are enabled until the user disables them explicitly.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Toggles {
    pub email: bool,
    pub push: bool,
    pub sms: bool,
    pub in_app: bool,
}

impl Default for Toggles {
    fn default() -> Self {
        Self {
            email: true,
            push: true,
            sms: true,
            in_app: true,
        }
    }
}

impl Toggles {
    /// Return the effective setting for one channel.
    pub fn enabled(&self, channel: Channel) -> bool {
        match channel {
            Channel::Email => self.email,
            Channel::Push => self.push,
            Channel::Sms => self.sms,
            Channel::InApp => self.in_app,
        }
    }

    fn merge(&mut self, patch: &TogglePatch) {
        for (current, update) in [
            (&mut self.email, patch.email),
            (&mut self.push, patch.push),
            (&mut self.sms, patch.sms),
            (&mut self.in_app, patch.in_app),
        ] {
            if let Some(value) = update {
                *current = value;
            }
        }
    }
}

/// A partial update to the channels for one event.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
pub struct TogglePatch {
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub email: Option<bool>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub push: Option<bool>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub sms: Option<bool>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub in_app: Option<bool>,
}

fn present<'de, D: serde::Deserializer<'de>>(value: D) -> Result<Option<bool>, D::Error> {
    Ok(Some(bool::deserialize(value)?))
}

/// Stored settings keyed by event-type slug.
pub type Preferences = BTreeMap<String, Toggles>;
/// Partial channel updates keyed by event-type slug.
pub type Patch = BTreeMap<String, TogglePatch>;

/// Notification preferences datastore and authenticated API routes.
#[derive(Clone)]
pub struct NotificationPreferences {
    auth: Auth,
    store: Arc<Store>,
}

impl NotificationPreferences {
    /// Create the preferences schema and configure owner-scoped access.
    pub async fn new(database: Arc<dyn Database>, auth: Auth) -> Result<Self, DatabaseError> {
        Ok(Self {
            auth,
            store: Arc::new(Store::open(database).await?),
        })
    }

    /// Mount the read and update routes for the current user's preferences.
    pub fn router(&self) -> Router {
        Router::new()
            .route(
                "/me/notification-preferences",
                get(get_preferences).put(update_preferences),
            )
            .route_layer(middleware::from_fn_with_state(
                self.auth.clone(),
                authenticate_resource,
            ))
            .with_state(self.clone())
    }

    /// Load the saved preferences or an empty map for a new user.
    pub async fn get(&self, user: Uuid) -> Result<Preferences, DatabaseError> {
        self.store.get(user).await
    }

    /// Merge updated channel flags without discarding unrelated concurrent changes.
    pub async fn update(&self, user: Uuid, patch: &Patch) -> Result<Preferences, DatabaseError> {
        self.store.update(user, patch).await
    }

    /// Return the effective delivery policy for one event and channel.
    pub async fn is_enabled(
        &self,
        user: Uuid,
        event: &str,
        channel: Channel,
    ) -> Result<bool, DatabaseError> {
        Ok(self
            .get(user)
            .await?
            .get(event)
            .is_none_or(|toggles| toggles.enabled(channel)))
    }
}

async fn get_preferences(
    State(resource): State<NotificationPreferences>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    registry: Option<Extension<Arc<Registry>>>,
) -> Result<Response, Error> {
    let preferences = resource.get(user).await.map_err(|_| {
        preference_error(
            registry.as_deref().map(Arc::as_ref),
            StatusCode::INTERNAL_SERVER_ERROR,
            "notificationsPreferences.error.loadFailed",
            "Failed to load notification preferences",
        )
    })?;
    Ok(Json(json!({ "preferences": preferences })).into_response())
}

async fn update_preferences(
    State(resource): State<NotificationPreferences>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    registry: Option<Extension<Arc<Registry>>>,
    value: Result<JsonBody<Map<String, Value>>, BodyRejection>,
) -> Result<Response, Error> {
    let registry = registry.as_deref().map(Arc::as_ref);
    let invalid = || {
        preference_error(
            registry,
            StatusCode::BAD_REQUEST,
            "notificationsPreferences.error.validationFailed",
            "Invalid notification preferences payload",
        )
    };
    let patch = value
        .map_err(|error| {
            if matches!(error, BodyRejection::TooLarge) {
                return Error::new(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "middleware.error.payloadTooLarge",
                    "The request is too large.",
                );
            }
            invalid()
        })?
        .value;
    let patch = patch
        .into_iter()
        .map(|(key, value)| {
            if key.is_empty() || !value.is_object() {
                return Err(invalid());
            }
            let toggles = serde_json::from_value(value).map_err(|_| invalid())?;
            Ok((key, toggles))
        })
        .collect::<Result<Patch, Error>>()?;
    let preferences = resource.update(user, &patch).await.map_err(|_| {
        preference_error(
            registry,
            StatusCode::INTERNAL_SERVER_ERROR,
            "notificationsPreferences.error.updateFailed",
            "Failed to update notification preferences",
        )
    })?;
    Ok(Json(json!({ "preferences": preferences })).into_response())
}

fn preference_error(
    registry: Option<&Registry>,
    status: StatusCode,
    key: &'static str,
    fallback: &'static str,
) -> Error {
    match registry {
        None => Error::new(status, key, fallback),
        Some(registry) => Error::new(
            status,
            key,
            translate(
                registry,
                key,
                None,
                TranslateOptions {
                    default_value: Some(fallback),
                    ..TranslateOptions::default()
                },
            ),
        ),
    }
}
