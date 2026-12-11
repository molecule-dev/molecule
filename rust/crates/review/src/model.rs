use std::{collections::BTreeMap, num::NonZeroU32};

use serde::Serialize;
use serde_json::{Map, Value};
use uuid::Uuid;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(transparent)]
pub struct Rating(u8);

impl Rating {
    pub fn new(value: u8) -> Option<Self> {
        (1..=5).contains(&value).then_some(Self(value))
    }

    pub const fn value(self) -> u8 {
        self.0
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    pub id: Uuid,
    pub resource_type: String,
    pub resource_id: String,
    pub user_id: Uuid,
    pub rating: Rating,
    pub title: String,
    pub body: String,
    pub helpful: u64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize)]
pub struct RatingStats {
    pub average: f64,
    pub count: u64,
    pub distribution: BTreeMap<u8, u64>,
}

#[derive(Debug, Serialize)]
pub struct ReviewPage {
    pub data: Vec<Review>,
    pub total: u64,
    pub limit: NonZeroU32,
    pub offset: u32,
}

#[derive(Clone, Copy, Debug, Default)]
pub enum Sort {
    Rating,
    Helpful,
    #[default]
    Created,
}

impl Sort {
    pub(crate) const fn column(self) -> &'static str {
        match self {
            Self::Rating => "rating",
            Self::Helpful => "helpful",
            Self::Created => "createdAt",
        }
    }
}

pub struct ReviewQuery {
    pub limit: NonZeroU32,
    pub offset: u32,
    pub sort: Sort,
    pub ascending: bool,
}

impl Default for ReviewQuery {
    fn default() -> Self {
        Self {
            limit: NonZeroU32::new(20).unwrap(),
            offset: 0,
            sort: Sort::Created,
            ascending: false,
        }
    }
}

pub struct ReviewInput {
    pub(crate) rating: Rating,
    pub(crate) title: String,
    pub(crate) body: String,
}

#[derive(Default)]
pub struct ReviewPatch {
    pub(crate) rating: Option<Rating>,
    pub(crate) title: Option<String>,
    pub(crate) body: Option<String>,
}

impl ReviewInput {
    pub fn new(
        rating: Rating,
        title: impl Into<String>,
        body: impl Into<String>,
    ) -> Result<Self, String> {
        let title = title.into();
        let body = body.into();
        let mut errors = Vec::new();
        if title.is_empty() {
            errors.push("title: Too small: expected string to have >=1 characters".to_owned());
        } else if title.encode_utf16().count() > 200 {
            errors.push("title: Too big: expected string to have <=200 characters".to_owned());
        }
        if body.is_empty() {
            errors.push("body: Too small: expected string to have >=1 characters".to_owned());
        } else if body.encode_utf16().count() > 10_000 {
            errors.push("body: Too big: expected string to have <=10000 characters".to_owned());
        }
        if !errors.is_empty() {
            return Err(errors.join(", "));
        }
        Ok(Self {
            rating,
            title,
            body,
        })
    }

    pub fn validate(value: &Value) -> Result<Self, String> {
        let validated = validate_values(value, true)?;
        Ok(Self {
            rating: validated.rating.expect("validated required rating"),
            title: validated.title.expect("validated required title"),
            body: validated.body.expect("validated required body"),
        })
    }
}

impl ReviewPatch {
    pub fn new(
        rating: Option<Rating>,
        title: Option<String>,
        body: Option<String>,
    ) -> Result<Self, String> {
        let mut errors = Vec::new();
        if let Some(ref title) = title {
            if title.is_empty() {
                errors.push("title: Too small: expected string to have >=1 characters".to_owned());
            } else if title.encode_utf16().count() > 200 {
                errors.push("title: Too big: expected string to have <=200 characters".to_owned());
            }
        }
        if let Some(ref body) = body {
            if body.is_empty() {
                errors.push("body: Too small: expected string to have >=1 characters".to_owned());
            } else if body.encode_utf16().count() > 10_000 {
                errors.push("body: Too big: expected string to have <=10000 characters".to_owned());
            }
        }
        if !errors.is_empty() {
            return Err(errors.join(", "));
        }
        Ok(Self {
            rating,
            title,
            body,
        })
    }

    pub fn validate(value: &Value) -> Result<Self, String> {
        validate_values(value, false)
    }
}

fn validate_values(value: &Value, required: bool) -> Result<ReviewPatch, String> {
    let Some(fields) = value.as_object() else {
        return Err(format!(
            ": Invalid input: expected object, received {}",
            received(value)
        ));
    };
    let mut errors = Vec::new();
    let rating = validate_rating(fields, required, &mut errors);
    let title = validate_text(fields, "title", 200, required, &mut errors);
    let body = validate_text(fields, "body", 10_000, required, &mut errors);
    if !errors.is_empty() {
        return Err(errors.join(", "));
    }
    Ok(ReviewPatch {
        rating,
        title,
        body,
    })
}

fn validate_rating(
    fields: &Map<String, Value>,
    required: bool,
    errors: &mut Vec<String>,
) -> Option<Rating> {
    let field = fields.get("rating");
    let message = match field {
        None if !required => return None,
        Some(Value::Number(value)) => {
            let value = value.as_f64()?;
            if value.fract() != 0.0 {
                "Invalid input: expected int, received number".to_owned()
            } else if value < 1.0 {
                "Too small: expected number to be >=1".to_owned()
            } else if value > 5.0 {
                "Too big: expected number to be <=5".to_owned()
            } else {
                let rating = (1..=5).find(|candidate| f64::from(*candidate) == value);
                return rating.and_then(Rating::new);
            }
        }
        value => format!(
            "Invalid input: expected number, received {}",
            value.map(received).unwrap_or("undefined")
        ),
    };
    errors.push(format!("rating: {message}"));
    None
}

fn validate_text(
    fields: &Map<String, Value>,
    name: &str,
    max: usize,
    required: bool,
    errors: &mut Vec<String>,
) -> Option<String> {
    let message = match fields.get(name) {
        None if !required => return None,
        Some(Value::String(value)) if value.is_empty() => {
            "Too small: expected string to have >=1 characters".to_owned()
        }
        Some(Value::String(value)) if value.encode_utf16().count() > max => {
            format!("Too big: expected string to have <={max} characters")
        }
        Some(Value::String(value)) => return Some(value.to_owned()),
        value => format!(
            "Invalid input: expected string, received {}",
            value.map(received).unwrap_or("undefined")
        ),
    };
    errors.push(format!("{name}: {message}"));
    None
}

fn received(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}
