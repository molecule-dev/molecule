use std::{
    collections::{BTreeMap, BTreeSet},
    num::NonZeroU32,
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    pub id: Uuid,
    pub resource_type: String,
    pub resource_id: String,
    pub version: NonZeroU32,
    pub user_id: Option<Uuid>,
    pub snapshot: Value,
    pub changes: Option<VersionChanges>,
    pub reason: Option<String>,
    pub created_at: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct VersionFieldChange {
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub before: Option<Value>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub after: Option<Value>,
}

pub type VersionChanges = BTreeMap<String, VersionFieldChange>;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateVersion {
    pub resource_type: String,
    pub resource_id: String,
    pub snapshot: Value,
    pub user_id: Option<Uuid>,
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct VersionDiff {
    pub from: Version,
    pub to: Version,
    pub changes: VersionChanges,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct VersionPage {
    pub data: Vec<Version>,
    pub total: u64,
    pub limit: NonZeroU32,
    pub offset: u32,
}

pub fn json_equal(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => left.as_f64() == right.as_f64(),
        (Value::Array(left), Value::Array(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| json_equal(left, right))
        }
        (Value::Object(left), Value::Object(right)) => {
            left.len() == right.len()
                && left.iter().all(|(key, value)| {
                    right.get(key).is_some_and(|right| json_equal(value, right))
                })
        }
        _ => left == right,
    }
}

pub fn diff_snapshots(before: &Value, after: &Value) -> VersionChanges {
    match (before, after) {
        (Value::Null, Value::Object(after)) => after
            .iter()
            .map(|(key, value)| (key.clone(), change(None, Some(value))))
            .collect(),
        (Value::Null, after) => [("$value".into(), change(None, Some(after)))].into(),
        (Value::Object(before), Value::Object(after)) => {
            let keys: BTreeSet<&String> = before.keys().chain(after.keys()).collect();
            keys.into_iter()
                .filter_map(|key| {
                    let old = before.get(key);
                    let new = after.get(key);
                    if old.zip(new).is_some_and(|(old, new)| json_equal(old, new)) {
                        None
                    } else {
                        Some((key.clone(), change(old, new)))
                    }
                })
                .collect()
        }
        (before, after) if json_equal(before, after) => VersionChanges::new(),
        (before, after) => [("$value".into(), change(Some(before), Some(after)))].into(),
    }
}

fn change(before: Option<&Value>, after: Option<&Value>) -> VersionFieldChange {
    VersionFieldChange {
        before: before.cloned(),
        after: after.cloned(),
    }
}

fn present<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(deserializer).map(Some)
}
