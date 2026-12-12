use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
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

pub(crate) struct NewInvite {
    pub email: String,
    pub role: Role,
}

impl NewInvite {
    pub fn parse(value: &Value) -> Result<Self, String> {
        let mut input = Input::object(value)?;
        let email = input.text("email", true);
        if let Some(email) = email {
            if !valid_email(email) {
                input.issues.push("email: Invalid email address".into());
            }
            input.length("email", email, 0, 255);
        }
        let role = input.role(Some(Role::Member));
        input.finish(|| Self {
            email: email.expect("validated email").to_owned(),
            role: role.expect("validated role"),
        })
    }
}

pub(crate) struct NewWorkspace {
    pub name: String,
    pub slug: Option<String>,
}

impl NewWorkspace {
    pub fn parse(value: &Value) -> Result<Self, String> {
        let mut input = Input::object(value)?;
        let name = input.workspace_name(true);
        let slug = input.workspace_slug();
        input.finish(|| Self {
            name: name.expect("validated workspace name").to_owned(),
            slug: slug.map(str::to_owned),
        })
    }
}

pub(crate) struct WorkspacePatch {
    pub name: Option<String>,
    pub slug: Option<String>,
}

impl WorkspacePatch {
    pub fn parse(value: &Value) -> Result<Self, String> {
        let mut input = Input::object(value)?;
        let name = input.workspace_name(false);
        let slug = input.workspace_slug();
        input.finish(|| Self {
            name: name.map(str::to_owned),
            slug: slug.map(str::to_owned),
        })
    }
}

pub(crate) fn parse_role(value: &Value) -> Result<Role, String> {
    let mut input = Input::object(value)?;
    let role = input.role(None);
    input.finish(|| role.expect("validated role"))
}

pub(crate) fn parse_token(value: &Value) -> Option<&str> {
    value
        .get("token")
        .and_then(Value::as_str)
        .filter(|token| (1..=128).contains(&token.encode_utf16().count()))
}

struct Input<'a> {
    fields: &'a Map<String, Value>,
    issues: Vec<String>,
}

impl<'a> Input<'a> {
    fn object(value: &'a Value) -> Result<Self, String> {
        let fields = value.as_object().ok_or_else(|| {
            format!(
                ": Invalid input: expected object, received {}",
                kind(Some(value))
            )
        })?;
        Ok(Self {
            fields,
            issues: Vec::new(),
        })
    }

    fn text(&mut self, name: &str, required: bool) -> Option<&'a str> {
        let value = self.fields.get(name);
        let text = value.and_then(Value::as_str);
        if text.is_none() && (required || value.is_some()) {
            self.issues.push(format!(
                "{name}: Invalid input: expected string, received {}",
                kind(value)
            ));
        }
        text
    }

    fn length(&mut self, name: &str, value: &str, min: usize, max: usize) {
        let size = value.encode_utf16().count();
        if size < min {
            self.issues.push(format!(
                "{name}: Too small: expected string to have >={min} characters"
            ));
        } else if size > max {
            self.issues.push(format!(
                "{name}: Too big: expected string to have <={max} characters"
            ));
        }
    }

    fn workspace_name(&mut self, required: bool) -> Option<&'a str> {
        let name = self.text("name", required)?;
        self.length("name", name, 1, 255);
        Some(name)
    }

    fn workspace_slug(&mut self) -> Option<&'a str> {
        let slug = self.text("slug", false)?;
        self.length("slug", slug, 1, 255);
        if slug.is_empty()
            || !slug
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        {
            self.issues
                .push("slug: Invalid string: must match pattern /^[a-z0-9-]+$/".into());
        }
        Some(slug)
    }

    fn role(&mut self, default: Option<Role>) -> Option<Role> {
        let role = match self.fields.get("role") {
            None => default,
            Some(value) => match value.as_str() {
                Some("member") => Some(Role::Member),
                Some("admin") => Some(Role::Admin),
                Some("owner") => Some(Role::Owner),
                _ => None,
            },
        };
        if role.is_none() {
            self.issues
                .push(r#"role: Invalid option: expected one of "member"|"admin"|"owner""#.into());
        }
        role
    }

    fn finish<T>(self, output: impl FnOnce() -> T) -> Result<T, String> {
        if self.issues.is_empty() {
            Ok(output())
        } else {
            Err(self.issues.join(", "))
        }
    }
}

fn kind(value: Option<&Value>) -> &'static str {
    match value {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}

fn valid_email(email: &str) -> bool {
    let Some((local, domain)) = email.split_once('@') else {
        return false;
    };
    local
        .as_bytes()
        .last()
        .is_some_and(|byte| byte.is_ascii_alphanumeric() || b"_+-".contains(byte))
        && local.split('.').all(|segment| {
            !segment.is_empty()
                && segment
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"_'+-".contains(&byte))
        })
        && domain.rsplit_once('.').is_some_and(|(labels, tld)| {
            tld.len() >= 2
                && tld.bytes().all(|byte| byte.is_ascii_alphabetic())
                && labels.split('.').all(|label| {
                    label
                        .as_bytes()
                        .first()
                        .is_some_and(u8::is_ascii_alphanumeric)
                        && label
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
                })
        })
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
