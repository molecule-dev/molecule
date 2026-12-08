use std::{borrow::Cow, collections::BTreeMap, sync::LazyLock};

use chrono::{DateTime, Local, NaiveDate, TimeZone};
use molecule_api_i18n_simple::{DateStyle, format_calendar_date};
use serde_json::{Map, Value};

pub type Variables = Map<String, Value>;
pub type TypedVariables = BTreeMap<String, Variable>;

pub enum Variable {
    Json(Value),
    Date(NaiveDate),
}

impl From<Value> for Variable {
    fn from(value: Value) -> Self {
        Self::Json(value)
    }
}

impl From<NaiveDate> for Variable {
    fn from(value: NaiveDate) -> Self {
        Self::Date(value)
    }
}

impl<Tz: TimeZone> From<DateTime<Tz>> for Variable {
    fn from(value: DateTime<Tz>) -> Self {
        Self::Date(value.with_timezone(&Local).date_naive())
    }
}

/// Values shown as text before context-specific HTML escaping.
pub trait TemplateValues: Send + Sync {
    fn shown(&self, name: &str) -> Option<Cow<'_, str>>;
}

impl TemplateValues for Variables {
    fn shown(&self, name: &str) -> Option<Cow<'_, str>> {
        self.get(name).map(json_value)
    }
}

impl TemplateValues for TypedVariables {
    fn shown(&self, name: &str) -> Option<Cow<'_, str>> {
        self.get(name).map(|value| match value {
            Variable::Json(value) => json_value(value),
            Variable::Date(value) => Cow::Owned(
                format_calendar_date(&DEFAULT_LOCALE, *value, DateStyle::Numeric)
                    .or_else(|_| format_calendar_date("en-US", *value, DateStyle::Numeric))
                    .unwrap_or_else(|_| value.to_string()),
            ),
        })
    }
}

fn json_value(value: &Value) -> Cow<'_, str> {
    match value {
        Value::Null => Cow::Borrowed(""),
        Value::String(value) => Cow::Borrowed(value),
        Value::Number(value) => Cow::Owned(match value.as_f64() {
            Some(value) => ryu_js::Buffer::new().format(value).to_owned(),
            None => value.to_string(),
        }),
        _ => Cow::Owned(value.to_string()),
    }
}

static DEFAULT_LOCALE: LazyLock<String> = LazyLock::new(|| {
    ["LC_ALL", "LC_TIME", "LANG"]
        .iter()
        .filter_map(|name| std::env::var(name).ok())
        .find(|value| !value.is_empty())
        .map(|value| {
            value
                .split(['.', '@'])
                .next()
                .unwrap_or_default()
                .replace('_', "-")
        })
        .filter(|locale| !matches!(locale.as_str(), "" | "C" | "POSIX"))
        .unwrap_or_else(|| "en-US".to_owned())
});
