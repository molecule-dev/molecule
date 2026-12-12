use chrono::{DateTime, Utc};
use serde::{Deserialize, Deserializer, Serialize, de::Error};
use uuid::Uuid;

/// Available roles ordered from least to most privileged, matching `SHARE_ROLES`.
pub const SHARE_ROLES: [Role; 4] = [Role::Viewer, Role::Commenter, Role::Editor, Role::Owner];

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Viewer,
    Commenter,
    Editor,
    Owner,
}

impl Role {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Viewer => "viewer",
            Self::Commenter => "commenter",
            Self::Editor => "editor",
            Self::Owner => "owner",
        }
    }

    pub fn compare(self, other: Self) -> std::cmp::Ordering {
        self.cmp(&other)
    }

    pub fn satisfies(self, minimum: Self) -> bool {
        self >= minimum
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Principal {
    User,
    Team,
    Public,
}

impl Principal {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Team => "team",
            Self::Public => "public",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Share {
    pub id: Uuid,
    pub resource_type: String,
    pub resource_id: String,
    pub principal_type: Principal,
    pub principal_id: String,
    pub role: Role,
    pub granted_by: Option<Uuid>,
    #[serde(with = "optional_time")]
    pub expires_at: Option<DateTime<Utc>>,
    #[serde(with = "time")]
    pub created_at: DateTime<Utc>,
    #[serde(with = "time")]
    pub updated_at: DateTime<Utc>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    pub id: Uuid,
    pub resource_type: String,
    pub resource_id: String,
    pub slug: String,
    pub role: Role,
    pub created_by: Option<Uuid>,
    #[serde(with = "optional_time")]
    pub expires_at: Option<DateTime<Utc>>,
    #[serde(with = "optional_time")]
    pub revoked_at: Option<DateTime<Utc>>,
    #[serde(with = "time")]
    pub created_at: DateTime<Utc>,
    #[serde(with = "time")]
    pub updated_at: DateTime<Utc>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Grant {
    pub resource_type: String,
    pub resource_id: String,
    pub principal_type: Principal,
    pub principal_id: String,
    pub role: Role,
    #[serde(default, deserialize_with = "wire_expiry")]
    pub expires_at: Option<DateTime<Utc>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkInput {
    pub resource_type: String,
    pub resource_id: String,
    pub role: Role,
    #[serde(default, deserialize_with = "wire_expiry")]
    pub expires_at: Option<DateTime<Utc>>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Update {
    #[serde(default, deserialize_with = "present_role")]
    pub role: Option<Role>,
    #[serde(default, deserialize_with = "present_expiry")]
    pub expires_at: Option<Option<DateTime<Utc>>>,
}

fn wire_expiry<'de, D: Deserializer<'de>>(decoder: D) -> Result<Option<DateTime<Utc>>, D::Error> {
    Option::<String>::deserialize(decoder)?
        .map(|text| {
            if !text.ends_with('Z') {
                return Err(D::Error::custom("expected an ISO 8601 UTC timestamp"));
            }
            text.parse()
                .map_err(|_| D::Error::custom("expected an ISO 8601 UTC timestamp"))
        })
        .transpose()
}

fn present_role<'de, D: Deserializer<'de>>(decoder: D) -> Result<Option<Role>, D::Error> {
    Role::deserialize(decoder).map(Some)
}

fn present_expiry<'de, D: Deserializer<'de>>(
    decoder: D,
) -> Result<Option<Option<DateTime<Utc>>>, D::Error> {
    wire_expiry(decoder).map(Some)
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareQuery {
    pub principal_type: Option<String>,
    pub limit: Option<String>,
    pub offset: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct Paginated<T> {
    pub data: Vec<T>,
    pub total: u64,
    pub limit: u32,
    pub offset: u32,
}

mod time {
    use chrono::{DateTime, SecondsFormat, Utc};
    use serde::Deserialize;
    use serde::{Serialize, Serializer};

    pub fn serialize<S: Serializer>(value: &DateTime<Utc>, encoder: S) -> Result<S::Ok, S::Error> {
        value
            .to_rfc3339_opts(SecondsFormat::Millis, true)
            .serialize(encoder)
    }

    pub fn deserialize<'de, D: serde::Deserializer<'de>>(
        decoder: D,
    ) -> Result<DateTime<Utc>, D::Error> {
        DateTime::<Utc>::deserialize(decoder)
    }
}

mod optional_time {
    use chrono::{DateTime, SecondsFormat, Utc};
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub fn serialize<S: Serializer>(
        value: &Option<DateTime<Utc>>,
        encoder: S,
    ) -> Result<S::Ok, S::Error> {
        value
            .map(|time| time.to_rfc3339_opts(SecondsFormat::Millis, true))
            .serialize(encoder)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(
        decoder: D,
    ) -> Result<Option<DateTime<Utc>>, D::Error> {
        Option::<DateTime<Utc>>::deserialize(decoder)
    }
}
