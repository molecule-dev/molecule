//! Public room inventory catalog with administrator-only mutations.

mod input;
mod routes;
mod store;

pub const POSTGRESQL_SCHEMA_SQL: &str = include_str!("../schema/postgresql.sql");
pub const SQLITE_SCHEMA_SQL: &str = include_str!("../schema/sqlite.sql");

pub use input::{CreateInput, InvalidInput, ListQuery, UpdateInput};
pub use routes::{RoomTypeResource, TrustedRoomTypeClaims};
pub use store::{Dialect, RoomTypeStore, parse_metadata, parse_string_array};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

pub const ROOM_TYPE_PERMISSION_ACTION: &str = "manage";
pub const ROOM_TYPE_PERMISSION_RESOURCE: &str = "roomType";
pub const ROOM_TYPE_ADMIN_PERMISSION: &str = "roomType:manage";

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomType {
    pub id: Uuid,
    pub property_id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub capacity: i32,
    pub base_rate_cents: i32,
    pub currency: String,
    pub amenities: Vec<String>,
    pub photos: Vec<String>,
    pub total_units: i32,
    pub active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Map<String, Value>>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct RoomTypePage {
    pub data: Vec<RoomType>,
    pub total: u64,
    pub page: u32,
    pub limit: u32,
}
