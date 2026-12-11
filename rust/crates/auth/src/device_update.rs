use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum PushPlatform {
    Fcm,
    Apn,
    Web,
}

impl PushPlatform {
    pub(crate) const fn name(&self) -> &'static str {
        match self {
            Self::Fcm => "fcm",
            Self::Apn => "apn",
            Self::Web => "web",
        }
    }
}

#[derive(Deserialize, Serialize)]
pub(crate) enum RegistrationType {
    #[serde(rename = "FCM")]
    Fcm,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct WebPushKeys {
    p256dh: String,
    auth: String,
}

#[derive(Deserialize, Serialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub(crate) enum PushSubscription {
    Firebase {
        registration_id: String,
        registration_type: RegistrationType,
    },
    Apple {
        registration_id: String,
    },
    Web {
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        endpoint: Option<String>,
        #[serde(
            default,
            deserialize_with = "web_push_keys",
            skip_serializing_if = "Option::is_none"
        )]
        keys: Option<WebPushKeys>,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeviceUpdate {
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub(crate) name: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub(crate) push_platform: Option<PushPlatform>,
    #[serde(
        default,
        deserialize_with = "subscription",
        skip_serializing_if = "Option::is_none"
    )]
    pub(crate) push_subscription: Option<Option<PushSubscription>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub(crate) has_push_subscription: Option<bool>,
}

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

fn web_push_keys<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<WebPushKeys>, D::Error> {
    let keys = Map::deserialize(deserializer)?;
    serde_json::from_value(Value::Object(keys))
        .map(Some)
        .map_err(serde::de::Error::custom)
}

fn subscription<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<PushSubscription>>, D::Error> {
    match Value::deserialize(deserializer)? {
        Value::Null => Ok(Some(None)),
        candidate @ Value::Object(_) => serde_json::from_value(candidate)
            .map(|subscription| Some(Some(subscription)))
            .map_err(serde::de::Error::custom),
        _ => Err(serde::de::Error::custom(
            "expected a push subscription object or null",
        )),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdatedDevice {
    pub(crate) updated_at: String,
    #[serde(flatten)]
    pub(crate) fields: DeviceUpdate,
}
