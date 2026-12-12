use std::{collections::BTreeMap, fmt};

use http::StatusCode;
use serde_json::Number;

use crate::i18n::Interpolation;

/// A value the provider wants to expose in its localized refusal response.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RefusalValue {
    Text(String),
    Number(Number),
}

impl From<RefusalValue> for Interpolation {
    fn from(value: RefusalValue) -> Self {
        match value {
            RefusalValue::Text(text) => Self::Text(text),
            RefusalValue::Number(number) => Self::Number(number.as_f64().unwrap_or(f64::NAN)),
        }
    }
}

/// A provider's decision to reject an upload with a client-facing 4xx response.
#[derive(Clone, Eq, PartialEq)]
pub struct UploadRefusal {
    pub(crate) status: StatusCode,
    pub(crate) error_key: String,
    pub(crate) default_value: String,
    pub(crate) values: BTreeMap<String, RefusalValue>,
}

impl UploadRefusal {
    pub fn new(error_key: impl Into<String>, default_value: impl Into<String>) -> Self {
        Self {
            status: StatusCode::UNSUPPORTED_MEDIA_TYPE,
            error_key: error_key.into(),
            default_value: default_value.into(),
            values: BTreeMap::new(),
        }
    }

    pub fn with_status(mut self, status: StatusCode) -> Result<Self, InvalidRefusalStatus> {
        if !status.is_client_error() {
            return Err(InvalidRefusalStatus(status));
        }
        self.status = status;
        Ok(self)
    }

    pub fn with_value(mut self, name: impl Into<String>, value: RefusalValue) -> Self {
        self.values.insert(name.into(), value);
        self
    }
}

impl fmt::Debug for UploadRefusal {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("UploadRefusal")
            .field("status", &self.status)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct InvalidRefusalStatus(pub StatusCode);

impl fmt::Display for InvalidRefusalStatus {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            formatter,
            "upload refusal requires a 4xx status, received {}",
            self.0.as_u16()
        )
    }
}

impl std::error::Error for InvalidRefusalStatus {}
