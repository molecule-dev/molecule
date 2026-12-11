use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Deserializer, Serialize};
use uuid::Uuid;

/// Workspace roles in increasing order of authority.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    #[default]
    Member,
    Admin,
    Owner,
}

impl Role {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Member => "member",
            Self::Admin => "admin",
            Self::Owner => "owner",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub id: Uuid,
    pub owner_id: Uuid,
    pub name: String,
    pub slug: String,
    #[serde(serialize_with = "iso")]
    pub created_at: DateTime<Utc>,
    #[serde(serialize_with = "iso")]
    pub updated_at: DateTime<Utc>,
    #[serde(serialize_with = "optional_iso")]
    pub deleted_at: Option<DateTime<Utc>>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    pub workspace_id: Uuid,
    pub user_id: Uuid,
    pub role: Role,
    #[serde(serialize_with = "iso")]
    pub joined_at: DateTime<Utc>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Invite {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub email: String,
    pub role: Role,
    pub token: String,
    #[serde(serialize_with = "iso")]
    pub expires_at: DateTime<Utc>,
    #[serde(serialize_with = "iso")]
    pub created_at: DateTime<Utc>,
    #[serde(serialize_with = "optional_iso")]
    pub accepted_at: Option<DateTime<Utc>>,
}

#[derive(Deserialize)]
pub(crate) struct NewInvite {
    pub email: String,
    #[serde(default)]
    pub role: Role,
}

impl NewInvite {
    pub fn valid(&self) -> bool {
        let Some((local, domain)) = self.email.split_once('@') else {
            return false;
        };
        self.email.len() <= 255
            && !local.is_empty()
            && !local.starts_with('.')
            && !local.ends_with('.')
            && !local.contains("..")
            && local
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._'+-".contains(&byte))
            && domain.rsplit_once('.').is_some_and(|(labels, tld)| {
                tld.len() >= 2
                    && tld.bytes().all(|byte| byte.is_ascii_alphabetic())
                    && labels.split('.').all(|label| {
                        !label.is_empty()
                            && !label.starts_with('-')
                            && !label.ends_with('-')
                            && label
                                .bytes()
                                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
                    })
            })
    }
}

#[derive(Deserialize)]
pub(crate) struct NewWorkspace {
    pub name: String,
    #[serde(default, deserialize_with = "present")]
    pub slug: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct WorkspacePatch {
    #[serde(default, deserialize_with = "present")]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub slug: Option<String>,
}

pub(crate) fn validate(name: Option<&str>, slug: Option<&str>) -> Option<String> {
    let mut issues = Vec::new();
    for (field, value) in [("name", name), ("slug", slug)] {
        let Some(value) = value else { continue };
        match value.encode_utf16().count() {
            0 => issues.push(format!(
                "{field}: Too small: expected string to have >=1 characters"
            )),
            256.. => issues.push(format!(
                "{field}: Too big: expected string to have <=255 characters"
            )),
            _ => (),
        }
    }
    if slug.is_some_and(|slug| {
        slug.is_empty()
            || !slug
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    }) {
        issues.push("slug: Invalid string: must match pattern /^[a-z0-9-]+$/".into());
    }
    (!issues.is_empty()).then(|| issues.join(", "))
}

fn present<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    input: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(input).map(Some)
}

pub(crate) fn iso<S: serde::Serializer>(at: &DateTime<Utc>, out: S) -> Result<S::Ok, S::Error> {
    out.serialize_str(&at.to_rfc3339_opts(SecondsFormat::Millis, true))
}

pub(crate) fn optional_iso<S: serde::Serializer>(
    at: &Option<DateTime<Utc>>,
    out: S,
) -> Result<S::Ok, S::Error> {
    match at {
        Some(at) => iso(at, out),
        None => out.serialize_none(),
    }
}
