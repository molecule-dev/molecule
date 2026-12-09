//! Task CRUD, hierarchy, ordering and completion.

mod routes;
mod store;
mod validation;

use std::num::NonZeroU32;

use chrono::NaiveDate;
use serde::{Deserialize, Deserializer, Serialize};
use uuid::Uuid;

pub use routes::Tasks;
pub use store::TaskStore;

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(try_from = "u8", into = "u8")]
pub enum Priority {
    One,
    Two,
    Three,
    Four,
}

impl TryFrom<u8> for Priority {
    type Error = &'static str;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            1 => Ok(Self::One),
            2 => Ok(Self::Two),
            3 => Ok(Self::Three),
            4 => Ok(Self::Four),
            _ => Err("Invalid task priority"),
        }
    }
}

impl From<Priority> for u8 {
    fn from(value: Priority) -> Self {
        match value {
            Priority::One => 1,
            Priority::Two => 2,
            Priority::Three => 3,
            Priority::Four => 4,
        }
    }
}

#[derive(Clone, Copy, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Recurrence {
    Daily,
    Weekly,
    Monthly,
    Yearly,
}

#[derive(Serialize)]
pub struct Task {
    pub id: Uuid,
    pub title: String,
    pub description: Option<String>,
    pub priority: Priority,
    pub due_date: Option<NaiveDate>,
    pub due_time: Option<String>,
    pub parent_id: Option<Uuid>,
    pub recurrence_rule: Option<String>,
    pub recurring: Option<Recurrence>,
    pub completed: bool,
    pub completed_at: Option<String>,
    pub position: f64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Default, Deserialize)]
pub struct Details {
    #[serde(default, deserialize_with = "present")]
    pub parent_id: Option<Option<Uuid>>,
    #[serde(default, deserialize_with = "non_null")]
    pub priority: Option<Priority>,
    #[serde(default, deserialize_with = "present")]
    pub due_date: Option<Option<NaiveDate>>,
    #[serde(default, deserialize_with = "present")]
    pub due_time: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub recurrence_rule: Option<Option<String>>,
    #[serde(default, deserialize_with = "non_null")]
    pub position: Option<f64>,
}

#[derive(Deserialize)]
pub struct CreateTask {
    pub title: String,
    #[serde(default, deserialize_with = "non_null")]
    pub description: Option<String>,
    #[serde(flatten)]
    pub details: Details,
}

#[derive(Default, Deserialize)]
pub struct TaskPatch {
    #[serde(default, deserialize_with = "non_null")]
    pub title: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub description: Option<Option<String>>,
    #[serde(flatten)]
    pub details: Details,
    #[serde(default, deserialize_with = "non_null")]
    pub is_completed: Option<bool>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DateFilter {
    Today,
    Upcoming,
}

#[derive(Default)]
pub struct ListTasks {
    pub parent_id: Option<Option<Uuid>>,
    pub completed: Option<bool>,
    pub due_date: Option<NaiveDate>,
    pub filter: Option<DateFilter>,
    pub limit: Option<NonZeroU32>,
    pub offset: u32,
}

#[derive(Deserialize)]
pub struct Position {
    pub id: Uuid,
    pub position: f64,
}

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    input: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(input).map(Some)
}

fn non_null<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    input: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(input).map(Some)
}
