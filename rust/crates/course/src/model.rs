use std::{fmt, num::NonZeroU32};

use molecule_api::data_store::Page;
use molecule_api::database::DatabaseError;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CourseStatus {
    #[default]
    Draft,
    Published,
    Archived,
}

impl CourseStatus {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "draft",
            Self::Published => "published",
            Self::Archived => "archived",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EnrollmentRole {
    Student,
    Instructor,
    Ta,
    Observer,
}

impl EnrollmentRole {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Student => "student",
            Self::Instructor => "instructor",
            Self::Ta => "ta",
            Self::Observer => "observer",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EnrollmentStatus {
    #[default]
    Active,
    Invited,
    Completed,
    Dropped,
}

impl EnrollmentStatus {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Invited => "invited",
            Self::Completed => "completed",
            Self::Dropped => "dropped",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ModuleItemKind {
    Video,
    Reading,
    Quiz,
    Assignment,
}

impl ModuleItemKind {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Video => "video",
            Self::Reading => "reading",
            Self::Quiz => "quiz",
            Self::Assignment => "assignment",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Course {
    pub id: Uuid,
    pub org_id: Uuid,
    pub title: String,
    pub description: Option<String>,
    pub slug: Option<String>,
    pub status: CourseStatus,
    pub created_by: Uuid,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Module {
    pub id: Uuid,
    pub course_id: Uuid,
    pub title: String,
    pub sort_order: i32,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct ModuleItem {
    pub id: Uuid,
    pub module_id: Uuid,
    pub kind: ModuleItemKind,
    pub payload: Value,
    pub sort_order: i32,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Enrollment {
    pub id: Uuid,
    pub user_id: Uuid,
    pub course_id: Uuid,
    pub role: EnrollmentRole,
    pub status: EnrollmentStatus,
    pub enrolled_at: String,
    pub updated_at: String,
}

#[derive(Clone, Deserialize)]
pub struct CreateCourse {
    pub org_id: Uuid,
    pub title: String,
    pub created_by: Uuid,
    pub description: Option<String>,
    pub slug: Option<String>,
    #[serde(default)]
    pub status: CourseStatus,
}

#[derive(Clone, Default, Deserialize)]
pub struct UpdateCourse {
    pub title: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub description: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub slug: Option<Option<String>>,
    pub status: Option<CourseStatus>,
}

#[derive(Clone, Deserialize)]
pub struct CreateModule {
    pub course_id: Uuid,
    pub title: String,
    pub sort_order: i32,
}

#[derive(Clone, Default, Deserialize)]
pub struct UpdateModule {
    pub title: Option<String>,
    pub sort_order: Option<i32>,
}

#[derive(Clone, Deserialize)]
pub struct CreateModuleItem {
    pub module_id: Uuid,
    pub kind: ModuleItemKind,
    pub payload: Value,
    pub sort_order: i32,
}

#[derive(Clone, Default, Deserialize)]
pub struct UpdateModuleItem {
    pub kind: Option<ModuleItemKind>,
    #[serde(default, deserialize_with = "present")]
    pub payload: Option<Value>,
    pub sort_order: Option<i32>,
}

#[derive(Clone, Deserialize)]
pub struct CreateEnrollment {
    pub user_id: Uuid,
    pub course_id: Uuid,
    pub role: EnrollmentRole,
    #[serde(default)]
    pub status: EnrollmentStatus,
}

#[derive(Clone, Default, Deserialize)]
pub struct UpdateEnrollment {
    pub role: Option<EnrollmentRole>,
    pub status: Option<EnrollmentStatus>,
}

#[derive(Clone, Copy)]
pub struct ListCourses {
    pub page: Page,
    pub status: Option<CourseStatus>,
}

impl Default for ListCourses {
    fn default() -> Self {
        Self {
            page: Page {
                limit: NonZeroU32::new(20).expect("page limit is nonzero"),
                offset: 0,
            },
            status: None,
        }
    }
}

#[derive(Clone, Copy, Default)]
pub struct ListEnrollments {
    pub role: Option<EnrollmentRole>,
    pub status: Option<EnrollmentStatus>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct CoursePage {
    pub data: Vec<Course>,
    pub total: u64,
    pub limit: NonZeroU32,
    pub offset: u32,
}

fn present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

#[derive(Debug)]
pub enum CourseError {
    NotFound { course_id: Uuid },
    NotStaff { course_id: Uuid, user_id: Uuid },
    NotEnrolled { course_id: Uuid, user_id: Uuid },
    Database(DatabaseError),
}

impl CourseError {
    pub const fn error_key(&self) -> &'static str {
        match self {
            Self::NotFound { .. } => "resourceCourse.error.courseNotFound",
            Self::NotStaff { .. } => "resourceCourse.error.notCourseStaff",
            Self::NotEnrolled { .. } => "resourceCourse.error.notEnrolled",
            Self::Database(_) => "resourceCourse.error.database",
        }
    }
}

impl fmt::Display for CourseError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.error_key())
    }
}

impl std::error::Error for CourseError {}

impl From<DatabaseError> for CourseError {
    fn from(error: DatabaseError) -> Self {
        Self::Database(error)
    }
}
