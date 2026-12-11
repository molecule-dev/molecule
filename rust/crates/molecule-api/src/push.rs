//! Push notifications, delivery options, and application-server credentials.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;

use async_trait::async_trait;
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::bond::{AlreadyBonded, Category, MissingBond, Registry};

pub const PUSH: Category<dyn PushProvider> = Category::new("push-notifications");
pub const NATIVE_PUSH: Category<dyn NativePushProvider> = Category::new("push-notifications");

#[derive(Clone, Deserialize, Serialize)]
pub struct Subscription {
    pub endpoint: String,
    pub keys: SubscriptionKeys,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct SubscriptionKeys {
    pub p256dh: String,
    pub auth: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Notification {
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<NotificationOptions>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub badge: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Map<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actions: Option<Vec<Action>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub require_interaction: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub silent: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Action {
    pub action: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Urgency {
    VeryLow,
    Low,
    Normal,
    High,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct SendOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ttl: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub urgency: Option<Urgency>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendResult {
    pub status_code: u16,
    pub headers: BTreeMap<String, String>,
    pub body: String,
}

pub struct BatchEntry<'a> {
    pub subscription: &'a Subscription,
    pub outcome: Result<SendResult, PushError>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VapidConfig {
    pub email: String,
    pub public_key: String,
    pub private_key: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VapidKeys {
    pub public_key: String,
    pub private_key: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PushError {
    InvalidInput,
    Unavailable,
    Unsupported,
    Rejected(u16),
}

impl PushError {
    pub fn subscription_gone(self) -> bool {
        matches!(self, Self::Rejected(404 | 410))
    }
}

impl fmt::Display for PushError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidInput => formatter.write_str("invalid push notification input"),
            Self::Unavailable => formatter.write_str("push provider unavailable"),
            Self::Unsupported => formatter.write_str("push provider operation unsupported"),
            Self::Rejected(status) => {
                write!(formatter, "push service rejected notification ({status})")
            }
        }
    }
}

impl std::error::Error for PushError {}

#[derive(Debug)]
pub enum PushClientError {
    MissingProvider(MissingBond),
    Provider(PushError),
}

impl PushClientError {
    /// Return whether the push service reported that the subscription or device token is gone (404/410).
    pub fn subscription_gone(&self) -> bool {
        matches!(self, Self::Provider(error) if error.subscription_gone())
    }

    /// Return the HTTP status code when the push service rejected the delivery.
    pub fn status_code(&self) -> Option<u16> {
        match self {
            Self::Provider(PushError::Rejected(status)) => Some(*status),
            _ => None,
        }
    }
}

impl fmt::Display for PushClientError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProvider(missing) => match missing.name.as_deref() {
                Some(platform) => write!(
                    formatter,
                    "No native push notification provider bonded for platform '{platform}'. Call setNativeProvider('{platform}', provider) (e.g. @molecule/api-push-notifications-fcm)."
                ),
                None => formatter.write_str(
                    "No push notification provider bonded. Call setProvider() with a PushNotificationProvider implementation (e.g. @molecule/api-push-notifications-web-push).",
                ),
            },
            Self::Provider(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for PushClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::MissingProvider(source) => Some(source),
            Self::Provider(error) => Some(error),
        }
    }
}

/// Notification operations delegate to one application's optional push provider.
pub struct PushClient<'a>(&'a Registry);

impl<'a> PushClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn PushProvider>) -> Result<(), AlreadyBonded> {
        self.0.register(PUSH, provider).map(|_| ())
    }

    pub fn provider(&self) -> Option<Arc<dyn PushProvider>> {
        self.0.get(PUSH)
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(PUSH)
    }

    pub fn require_provider(&self) -> Result<Arc<dyn PushProvider>, PushClientError> {
        self.0
            .require(PUSH)
            .map_err(PushClientError::MissingProvider)
    }

    pub fn configure(&self, config: Option<VapidConfig>) -> Result<(), PushClientError> {
        self.require_provider()?
            .configure(config)
            .map_err(PushClientError::Provider)
    }

    pub fn generate_vapid_keys(&self) -> Result<VapidKeys, PushClientError> {
        self.require_provider()?
            .generate_vapid_keys()
            .map_err(PushClientError::Provider)
    }

    pub fn public_key(&self) -> Result<Option<String>, PushClientError> {
        Ok(self.require_provider()?.public_key())
    }

    pub async fn fetch_public_key(&self) -> Result<Option<String>, PushClientError> {
        self.require_provider()?
            .fetch_public_key()
            .await
            .map_err(PushClientError::Provider)
    }

    pub async fn send(
        &self,
        subscription: &Subscription,
        notification: &Notification,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, PushClientError> {
        self.require_provider()?
            .send(subscription, notification, options)
            .await
            .map_err(PushClientError::Provider)
    }

    pub async fn send_many<'s>(
        &self,
        subscriptions: &'s [Subscription],
        notification: &Notification,
        options: Option<&SendOptions>,
    ) -> Result<Vec<BatchEntry<'s>>, PushClientError> {
        Ok(self
            .require_provider()?
            .send_many(subscriptions, notification, options)
            .await)
    }

    pub fn set_native_provider(
        &self,
        platform: NativePushPlatform,
        provider: Arc<dyn NativePushProvider>,
    ) -> Result<(), AlreadyBonded> {
        set_native_provider(self.0, platform, provider)
    }

    pub fn get_native_provider(
        &self,
        platform: NativePushPlatform,
    ) -> Option<Arc<dyn NativePushProvider>> {
        get_native_provider(self.0, platform)
    }

    pub fn has_native_provider(&self, platform: NativePushPlatform) -> bool {
        has_native_provider(self.0, platform)
    }

    pub fn require_native_provider(
        &self,
        platform: NativePushPlatform,
    ) -> Result<Arc<dyn NativePushProvider>, PushClientError> {
        require_native_provider(self.0, platform)
    }

    pub async fn send_to_device(
        &self,
        target: &DevicePushTarget,
        notification: &Notification,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, PushClientError> {
        send_to_device(self.0, target, notification, options).await
    }

    pub async fn send_to_devices(
        &self,
        targets: &[DevicePushTarget],
        notification: &Notification,
        options: Option<&SendOptions>,
    ) -> Vec<DeviceSendManyResult> {
        send_to_devices(self.0, targets, notification, options).await
    }
}

#[async_trait]
pub trait PushProvider: Send + Sync {
    fn configure(&self, config: Option<VapidConfig>) -> Result<(), PushError>;
    fn generate_vapid_keys(&self) -> Result<VapidKeys, PushError>;
    fn public_key(&self) -> Option<String>;
    async fn send(
        &self,
        subscription: &Subscription,
        notification: &Notification,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, PushError>;

    async fn fetch_public_key(&self) -> Result<Option<String>, PushError> {
        Ok(self.public_key())
    }

    async fn send_many<'a>(
        &self,
        subscriptions: &'a [Subscription],
        notification: &Notification,
        options: Option<&SendOptions>,
    ) -> Vec<BatchEntry<'a>> {
        let mut results = Vec::with_capacity(subscriptions.len());
        for subscription in subscriptions {
            results.push(BatchEntry {
                subscription,
                outcome: self.send(subscription, notification, options).await,
            });
        }
        results
    }
}

/// Native mobile push delivery platform supported alongside Web Push.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum NativePushPlatform {
    Fcm,
    Apn,
}

impl NativePushPlatform {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Fcm => "fcm",
            Self::Apn => "apn",
        }
    }
}

impl fmt::Display for NativePushPlatform {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

/// Any push delivery platform stored on a user device row.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DevicePushPlatform {
    Web,
    Fcm,
    Apn,
}

impl DevicePushPlatform {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Web => "web",
            Self::Fcm => "fcm",
            Self::Apn => "apn",
        }
    }

    pub const fn as_native(self) -> Option<NativePushPlatform> {
        match self {
            Self::Web => None,
            Self::Fcm => Some(NativePushPlatform::Fcm),
            Self::Apn => Some(NativePushPlatform::Apn),
        }
    }
}

impl fmt::Display for DevicePushPlatform {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

/// Native push subscription shape stored by device resources.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePushSubscription {
    pub registration_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registration_type: Option<String>,
}

/// A device push target spanning Web Push, FCM, and APNs rows.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevicePushTarget {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub push_platform: Option<String>,
    pub push_subscription: Value,
}

/// Result entry when sending to multiple native device tokens.
#[derive(Debug)]
pub struct NativeSendManyResult {
    pub token: String,
    pub outcome: Result<SendResult, PushError>,
}

impl NativeSendManyResult {
    pub fn result(&self) -> Option<&SendResult> {
        self.outcome.as_ref().ok()
    }

    pub fn error(&self) -> Option<PushError> {
        self.outcome.as_ref().err().copied()
    }

    pub fn subscription_gone(&self) -> bool {
        self.outcome
            .as_ref()
            .is_err_and(|error| error.subscription_gone())
    }
}

/// Result entry returned by `send_to_devices()` for a mixed web + native device fan-out.
#[derive(Debug)]
pub struct DeviceSendManyResult {
    pub target: DevicePushTarget,
    pub platform: DevicePushPlatform,
    pub outcome: Result<SendResult, PushClientError>,
}

impl DeviceSendManyResult {
    pub fn result(&self) -> Option<&SendResult> {
        self.outcome.as_ref().ok()
    }

    pub fn error(&self) -> Option<&PushClientError> {
        self.outcome.as_ref().err()
    }

    pub fn subscription_gone(&self) -> bool {
        self.outcome
            .as_ref()
            .is_err_and(PushClientError::subscription_gone)
    }
}

/// Provider interface for native mobile push delivery (`fcm` or `apn`).
#[async_trait]
pub trait NativePushProvider: Send + Sync {
    fn platform(&self) -> NativePushPlatform;

    async fn send(
        &self,
        token: &str,
        notification: &Notification,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, PushError>;

    async fn send_many(
        &self,
        tokens: &[String],
        notification: &Notification,
        options: Option<&SendOptions>,
    ) -> Vec<NativeSendManyResult> {
        let mut results = Vec::with_capacity(tokens.len());
        for token in tokens {
            results.push(NativeSendManyResult {
                token: token.clone(),
                outcome: self.send(token, notification, options).await,
            });
        }
        results
    }
}

/// Register a native mobile push provider for the given platform (`fcm` or `apn`).
pub fn set_native_provider(
    registry: &Registry,
    platform: NativePushPlatform,
    provider: Arc<dyn NativePushProvider>,
) -> Result<(), AlreadyBonded> {
    registry
        .register_named(NATIVE_PUSH, platform.as_str(), provider)
        .map(|_| ())
}

/// Retrieve the bonded native push provider for a platform, or `None` if unconfigured.
pub fn get_native_provider(
    registry: &Registry,
    platform: NativePushPlatform,
) -> Option<Arc<dyn NativePushProvider>> {
    registry.get_named(NATIVE_PUSH, platform.as_str())
}

/// Return whether a native push provider is bonded for the given platform.
pub fn has_native_provider(registry: &Registry, platform: NativePushPlatform) -> bool {
    registry.is_named_bonded(NATIVE_PUSH, platform.as_str())
}

/// Retrieve the bonded native push provider for a platform, returning an actionable error if missing.
pub fn require_native_provider(
    registry: &Registry,
    platform: NativePushPlatform,
) -> Result<Arc<dyn NativePushProvider>, PushClientError> {
    registry
        .require_named(NATIVE_PUSH, platform.as_str())
        .map_err(PushClientError::MissingProvider)
}

fn parse_web_push_subscription(value: &Value) -> Option<Subscription> {
    let map = value.as_object()?;
    let endpoint = map.get("endpoint")?.as_str()?;
    if endpoint.is_empty() {
        return None;
    }
    let keys = map.get("keys")?.as_object()?;
    let p256dh = keys.get("p256dh")?.as_str()?;
    let auth = keys.get("auth")?.as_str()?;
    Some(Subscription {
        endpoint: endpoint.to_owned(),
        keys: SubscriptionKeys {
            p256dh: p256dh.to_owned(),
            auth: auth.to_owned(),
        },
    })
}

/// Extract a native push device token from a stored `push_subscription` JSON value.
///
/// Supports `{ "registrationId": "..." }`, `{ "token": "..." }`, or a raw string.
pub fn extract_native_token(subscription: &Value) -> Option<String> {
    if let Some(raw) = subscription.as_str() {
        let trimmed = raw.trim();
        return (!trimmed.is_empty()).then(|| trimmed.to_owned());
    }
    let map = subscription.as_object()?;
    if let Some(id) = map.get("registrationId").and_then(Value::as_str) {
        let trimmed = id.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }
    if let Some(token) = map.get("token").and_then(Value::as_str) {
        let trimmed = token.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }
    None
}

/// Resolve the push delivery platform (`web`, `fcm`, or `apn`) for a device target.
pub fn resolve_device_platform(target: &DevicePushTarget) -> DevicePushPlatform {
    if let Some(explicit) = target.push_platform.as_deref() {
        if explicit.eq_ignore_ascii_case("web") {
            return DevicePushPlatform::Web;
        }
        if explicit.eq_ignore_ascii_case("fcm") {
            return DevicePushPlatform::Fcm;
        }
        if explicit.eq_ignore_ascii_case("apn") {
            return DevicePushPlatform::Apn;
        }
    }
    if parse_web_push_subscription(&target.push_subscription).is_some() {
        return DevicePushPlatform::Web;
    }
    if let Some(map) = target.push_subscription.as_object() {
        if map
            .get("registrationType")
            .and_then(Value::as_str)
            .is_some_and(|kind| kind.eq_ignore_ascii_case("FCM"))
        {
            return DevicePushPlatform::Fcm;
        }
        if map.get("registrationId").and_then(Value::as_str).is_some() {
            return DevicePushPlatform::Apn;
        }
    }
    DevicePushPlatform::Web
}

/// Send a push notification to a single device target, routing across Web Push and native providers.
pub async fn send_to_device(
    registry: &Registry,
    target: &DevicePushTarget,
    notification: &Notification,
    options: Option<&SendOptions>,
) -> Result<SendResult, PushClientError> {
    let platform = resolve_device_platform(target);
    match platform.as_native() {
        None => {
            let subscription = parse_web_push_subscription(&target.push_subscription)
                .ok_or(PushClientError::Provider(PushError::InvalidInput))?;
            PushClient::new(registry)
                .send(&subscription, notification, options)
                .await
        }
        Some(native) => {
            let token = extract_native_token(&target.push_subscription)
                .ok_or(PushClientError::Provider(PushError::InvalidInput))?;
            require_native_provider(registry, native)?
                .send(&token, notification, options)
                .await
                .map_err(PushClientError::Provider)
        }
    }
}

/// Send a push notification to a mixed list of Web, FCM, and APNs device targets in parallel.
pub async fn send_to_devices(
    registry: &Registry,
    targets: &[DevicePushTarget],
    notification: &Notification,
    options: Option<&SendOptions>,
) -> Vec<DeviceSendManyResult> {
    let futures = targets.iter().map(|target| async move {
        let platform = resolve_device_platform(target);
        let outcome = send_to_device(registry, target, notification, options).await;
        DeviceSendManyResult {
            target: target.clone(),
            platform,
            outcome,
        }
    });
    join_all(futures).await
}
