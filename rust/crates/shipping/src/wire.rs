use chrono::{DateTime, NaiveDate, NaiveDateTime, Utc};
use molecule_api::{
    http::HttpError,
    shipping::{ShippingAddress, ShippingError},
};
use serde::{Deserialize, Serialize};

#[derive(Serialize)]
pub(super) struct Address<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    company: Option<&'a str>,
    street1: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    street2: Option<&'a str>,
    city: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<&'a str>,
    zip: &'a str,
    country: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    phone: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<&'a str>,
}

impl<'a> From<&'a ShippingAddress> for Address<'a> {
    fn from(address: &'a ShippingAddress) -> Self {
        Self {
            name: address.name.as_deref(),
            company: address.company.as_deref(),
            street1: &address.street1,
            street2: address.street2.as_deref(),
            city: &address.city,
            state: address.state.as_deref(),
            zip: &address.postal_code,
            country: &address.country,
            phone: address.phone.as_deref(),
            email: address.email.as_deref(),
        }
    }
}

#[derive(Deserialize)]
pub(super) struct Location {
    city: Option<String>,
    state: Option<String>,
    country: Option<String>,
}

pub(super) fn date(value: Option<&str>) -> Result<Option<DateTime<Utc>>, ShippingError> {
    let Some(value) = value.filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if let Ok(date) = DateTime::parse_from_rfc3339(value) {
        return Ok(Some(date.to_utc()));
    }
    if let Ok(date) = DateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f%z") {
        return Ok(Some(date.to_utc()));
    }
    if let Ok(date) = NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f")
        .or_else(|_| NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S%.f"))
    {
        return Ok(Some(date.and_utc()));
    }
    NaiveDate::parse_from_str(value, "%Y-%m-%d")
        .ok()
        .and_then(|date| date.and_hms_opt(0, 0, 0))
        .map(|date| Some(date.and_utc()))
        .ok_or_else(|| HttpError::InvalidResponse.into())
}

impl Location {
    pub(super) fn into_label(self) -> Option<String> {
        let parts = [self.city, self.state, self.country]
            .into_iter()
            .flatten()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>();
        (!parts.is_empty()).then(|| parts.join(", "))
    }
}
