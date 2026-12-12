use molecule_api::{
    data_store::Identifier,
    database::{Parameter, ParameterType},
};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

pub(crate) type Fields<'a> = Vec<(Identifier, Parameter<'a>)>;

/// All supported property lifecycle statuses.
pub const PROPERTY_STATUSES: [PropertyStatus; 4] = [
    PropertyStatus::Draft,
    PropertyStatus::Active,
    PropertyStatus::Inactive,
    PropertyStatus::Archived,
];

/// All supported real-estate property types.
pub const PROPERTY_TYPES: [PropertyType; 8] = [
    PropertyType::Apartment,
    PropertyType::House,
    PropertyType::Condo,
    PropertyType::Townhouse,
    PropertyType::Hotel,
    PropertyType::Commercial,
    PropertyType::Land,
    PropertyType::Other,
];

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PropertyStatus {
    #[default]
    Draft,
    Active,
    Inactive,
    Archived,
}

impl PropertyStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "draft",
            Self::Active => "active",
            Self::Inactive => "inactive",
            Self::Archived => "archived",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PropertyType {
    #[default]
    Apartment,
    House,
    Condo,
    Townhouse,
    Hotel,
    Commercial,
    Land,
    Other,
}

impl PropertyType {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Apartment => "apartment",
            Self::House => "house",
            Self::Condo => "condo",
            Self::Townhouse => "townhouse",
            Self::Hotel => "hotel",
            Self::Commercial => "commercial",
            Self::Land => "land",
            Self::Other => "other",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PropertyFields {
    pub name: Option<String>,
    #[serde(default, deserialize_with = "present")]
    description: Option<Option<String>>,
    #[serde(rename = "type")]
    kind: Option<PropertyType>,
    status: Option<PropertyStatus>,
    address_line1: Option<String>,
    #[serde(default, deserialize_with = "present")]
    address_line2: Option<Option<String>>,
    city: Option<String>,
    #[serde(default, deserialize_with = "present")]
    region: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    postal_code: Option<Option<String>>,
    country_code: Option<String>,
    #[serde(default, deserialize_with = "present")]
    latitude: Option<Option<f64>>,
    #[serde(default, deserialize_with = "present")]
    longitude: Option<Option<f64>>,
    #[serde(default, deserialize_with = "present")]
    cover_image_url: Option<Option<String>>,
}

impl PropertyFields {
    pub fn parse(body: Value, create: bool) -> Result<Self, FieldError> {
        let mut fields: Self =
            serde_json::from_value(body).map_err(|_| FieldError::InvalidPayload)?;
        if create {
            fields.name = Some(required(fields.name.take(), FieldError::Name)?);
            for field in [
                &mut fields.address_line1,
                &mut fields.city,
                &mut fields.country_code,
            ] {
                *field = Some(required(field.take(), FieldError::Address)?);
            }
            fields.kind.get_or_insert_with(PropertyType::default);
            fields.status.get_or_insert_with(PropertyStatus::default);
        }
        fields.country_code = fields
            .country_code
            .take()
            .map(|country| country.to_uppercase());
        Ok(fields)
    }

    pub fn parameters(&self) -> Fields<'_> {
        let values = [
            ("name", text(self.name.as_deref())),
            ("description", patched_text(&self.description)),
            ("type", self.kind.map(|kind| Parameter::Text(kind.as_str()))),
            (
                "status",
                self.status.map(|status| Parameter::Text(status.as_str())),
            ),
            ("addressLine1", text(self.address_line1.as_deref())),
            ("addressLine2", patched_text(&self.address_line2)),
            ("city", text(self.city.as_deref())),
            ("region", patched_text(&self.region)),
            ("postalCode", patched_text(&self.postal_code)),
            ("countryCode", text(self.country_code.as_deref())),
            ("latitude", self.latitude.map(null_float)),
            ("longitude", self.longitude.map(null_float)),
            ("coverImageUrl", patched_text(&self.cover_image_url)),
        ];
        values
            .into_iter()
            .filter_map(|(key, value)| Some((identifier(key), value?)))
            .collect()
    }
}

#[derive(Clone, Copy)]
pub(crate) enum ChildKind {
    Unit,
    Photo,
    Amenity,
}

impl ChildKind {
    pub fn table(self) -> Identifier {
        identifier(match self {
            Self::Unit => "property_units",
            Self::Photo => "property_photos",
            Self::Amenity => "property_amenities",
        })
    }
}

pub(crate) enum ChildFields {
    Unit(Unit),
    Photo(Photo),
    Amenity(Amenity),
}

impl ChildFields {
    pub fn parse(kind: ChildKind, input: Value) -> Result<Self, FieldError> {
        match kind {
            ChildKind::Unit => {
                let mut data: Unit =
                    serde_json::from_value(input).map_err(|_| FieldError::InvalidPayload)?;
                data.name = required(Some(data.name), FieldError::UnitName)?;
                Ok(Self::Unit(data))
            }
            ChildKind::Photo => {
                let mut data: Photo =
                    serde_json::from_value(input).map_err(|_| FieldError::InvalidPayload)?;
                data.url = required(Some(data.url), FieldError::PhotoUrl)?;
                Ok(Self::Photo(data))
            }
            ChildKind::Amenity => {
                let mut data: Amenity =
                    serde_json::from_value(input).map_err(|_| FieldError::InvalidPayload)?;
                data.code = required(Some(data.code), FieldError::Amenity)?.to_lowercase();
                data.label = required(Some(data.label), FieldError::Amenity)?;
                Ok(Self::Amenity(data))
            }
        }
    }

    pub fn parameters(&self) -> Fields<'_> {
        let fields = match self {
            Self::Unit(data) => vec![
                ("name", Parameter::Text(&data.name)),
                ("description", null_text(data.description.as_deref())),
                ("floor", null_integer(data.floor)),
                ("bedrooms", null_integer(data.bedrooms)),
                ("bathrooms", null_integer(data.bathrooms)),
                ("maxOccupancy", null_integer(data.max_occupancy)),
                ("areaSquareMetres", null_float(data.area_square_metres)),
                (
                    "isAvailable",
                    Parameter::Boolean(data.is_available.unwrap_or(true)),
                ),
            ],
            Self::Photo(data) => vec![
                ("url", Parameter::Text(&data.url)),
                ("caption", null_text(data.caption.as_deref())),
                (
                    "position",
                    Parameter::Integer(i64::from(data.position.unwrap_or_default())),
                ),
            ],
            Self::Amenity(data) => vec![
                ("code", Parameter::Text(&data.code)),
                ("label", Parameter::Text(&data.label)),
            ],
        };
        fields
            .into_iter()
            .map(|(key, value)| (identifier(key), value))
            .collect()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Unit {
    #[serde(default)]
    name: String,
    description: Option<String>,
    floor: Option<i32>,
    bedrooms: Option<i32>,
    bathrooms: Option<i32>,
    max_occupancy: Option<i32>,
    area_square_metres: Option<f64>,
    is_available: Option<bool>,
}

#[derive(Deserialize)]
pub(crate) struct Photo {
    #[serde(default)]
    url: String,
    caption: Option<String>,
    position: Option<i32>,
}

#[derive(Deserialize)]
pub(crate) struct Amenity {
    #[serde(default)]
    code: String,
    #[serde(default)]
    label: String,
}

#[derive(Clone, Copy)]
pub(crate) enum FieldError {
    Name,
    InvalidName,
    Address,
    UnitName,
    PhotoUrl,
    Amenity,
    InvalidPayload,
}

impl FieldError {
    pub fn localized(self) -> (&'static str, &'static str) {
        match self {
            Self::Name => ("property.error.nameRequired", "Property name is required"),
            Self::InvalidName => ("property.error.invalidName", "Property name is invalid"),
            Self::Address => (
                "property.error.addressRequired",
                "Address line 1, city, and country code are required",
            ),
            Self::UnitName => ("property.error.unitNameRequired", "Unit name is required"),
            Self::PhotoUrl => ("property.error.photoUrlRequired", "Photo URL is required"),
            Self::Amenity => (
                "property.error.amenityFieldsRequired",
                "Amenity code and label are required",
            ),
            Self::InvalidPayload => ("resource.error.badRequest", "Invalid property input"),
        }
    }
}

fn required(value: Option<String>, error: FieldError) -> Result<String, FieldError> {
    value
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .ok_or(error)
}

fn present<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    decoder: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(decoder).map(Some)
}

fn text(value: Option<&str>) -> Option<Parameter<'_>> {
    value.map(Parameter::Text)
}

fn patched_text(value: &Option<Option<String>>) -> Option<Parameter<'_>> {
    value.as_ref().map(|value| null_text(value.as_deref()))
}

fn null_text(value: Option<&str>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Text), Parameter::Text)
}

fn null_float(value: Option<f64>) -> Parameter<'static> {
    value.map_or(Parameter::Null(ParameterType::Float), Parameter::Float)
}

fn null_integer(value: Option<i32>) -> Parameter<'static> {
    value.map_or(Parameter::Null(ParameterType::Integer), |value| {
        Parameter::Integer(i64::from(value))
    })
}

pub(crate) fn identifier(name: &str) -> Identifier {
    Identifier::new(name).expect("property schema identifiers are valid")
}
