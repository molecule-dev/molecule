use std::sync::Arc;

use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier, Order};
use molecule_api::database::{
    Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, with_transaction,
};
use serde::de::DeserializeOwned;
use serde_json::Value;
use uuid::Uuid;

use crate::model::*;

pub const COURSES_TABLE: &str = "courses";
pub const COURSE_MODULES_TABLE: &str = "course_modules";
pub const COURSE_MODULE_ITEMS_TABLE: &str = "course_module_items";
pub const COURSE_ENROLLMENTS_TABLE: &str = "course_enrollments";

const SCHEMA: &[&str] = &[
    "CREATE TABLE IF NOT EXISTS courses (
        id UUID PRIMARY KEY NOT NULL, org_id UUID NOT NULL, title TEXT NOT NULL, description TEXT, slug TEXT,
        status TEXT NOT NULL CHECK (status IN ('draft','published','archived')),
        created_by UUID NOT NULL, created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL
    )",
    "CREATE UNIQUE INDEX IF NOT EXISTS courses_org_slug_idx ON courses (org_id, slug) WHERE slug IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS courses_org_status_idx ON courses (org_id, status)",
    "CREATE TABLE IF NOT EXISTS course_modules (
        id UUID PRIMARY KEY NOT NULL, course_id UUID NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        title TEXT NOT NULL, sort_order INTEGER NOT NULL, created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
    )",
    "CREATE INDEX IF NOT EXISTS course_modules_course_idx ON course_modules (course_id, sort_order)",
    "CREATE TABLE IF NOT EXISTS course_module_items (
        id UUID PRIMARY KEY NOT NULL, module_id UUID NOT NULL REFERENCES course_modules(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('video','reading','quiz','assignment')),
        payload JSONB NOT NULL, sort_order INTEGER NOT NULL, created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
    )",
    "CREATE INDEX IF NOT EXISTS course_module_items_module_idx ON course_module_items (module_id, sort_order)",
    "CREATE TABLE IF NOT EXISTS course_enrollments (
        id UUID PRIMARY KEY NOT NULL, user_id UUID NOT NULL, course_id UUID NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('student','instructor','ta','observer')),
        status TEXT NOT NULL CHECK (status IN ('active','invited','completed','dropped')),
        enrolled_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL
    )",
    "CREATE UNIQUE INDEX IF NOT EXISTS course_enrollments_user_course_idx ON course_enrollments (user_id, course_id)",
    "CREATE INDEX IF NOT EXISTS course_enrollments_course_role_idx ON course_enrollments (course_id, role, status)",
];

pub struct Courses {
    data: DataStore<'static>,
}

impl Courses {
    /// Initialize the storage tables and constraints before accepting requests.
    pub async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        with_transaction(database.as_ref(), |transaction| {
            Box::pin(async move {
                for statement in SCHEMA {
                    transaction.query(statement, &[]).await?;
                }
                Ok(())
            })
        })
        .await?;
        Ok(Self {
            data: DataStore::new(database),
        })
    }

    pub async fn create_course(&self, input: CreateCourse) -> Result<Course, DatabaseError> {
        self.insert(
            COURSES_TABLE,
            "created_at",
            &[
                (column("org_id"), Parameter::Uuid(input.org_id)),
                (column("title"), Parameter::Text(&input.title)),
                (
                    column("description"),
                    nullable_text(input.description.as_deref()),
                ),
                (column("slug"), nullable_text(input.slug.as_deref())),
                (column("status"), Parameter::Text(input.status.as_str())),
                (column("created_by"), Parameter::Uuid(input.created_by)),
            ],
        )
        .await
    }

    pub async fn get_course(&self, id: Uuid) -> Result<Option<Course>, DatabaseError> {
        self.get(COURSES_TABLE, id).await
    }

    pub async fn require_course(&self, course_id: Uuid) -> Result<Course, CourseError> {
        self.get_course(course_id)
            .await?
            .ok_or(CourseError::NotFound { course_id })
    }

    pub async fn update_course(
        &self,
        id: Uuid,
        input: UpdateCourse,
    ) -> Result<Option<Course>, DatabaseError> {
        let mut changes = Vec::new();
        if let Some(value) = input.title.as_deref() {
            changes.push((column("title"), Parameter::Text(value)));
        }
        if let Some(value) = input.description.as_ref() {
            changes.push((column("description"), nullable_text(value.as_deref())));
        }
        if let Some(value) = input.slug.as_ref() {
            changes.push((column("slug"), nullable_text(value.as_deref())));
        }
        if let Some(value) = input.status {
            changes.push((column("status"), Parameter::Text(value.as_str())));
        }
        self.update(COURSES_TABLE, id, changes).await
    }

    pub async fn delete_course(&self, id: Uuid) -> Result<bool, DatabaseError> {
        self.delete(COURSES_TABLE, id).await
    }

    pub async fn list_courses(
        &self,
        org_id: Uuid,
        options: ListCourses,
    ) -> Result<CoursePage, DatabaseError> {
        let mut filters = vec![equal("org_id", Parameter::Uuid(org_id))];
        if let Some(status) = options.status {
            filters.push(equal("status", Parameter::Text(status.as_str())));
        }
        let order = [order("created_at", true), order("id", true)];
        let (rows, total) = self
            .data
            .find_many_with_count(&column(COURSES_TABLE), &filters, &order, options.page)
            .await?;
        Ok(CoursePage {
            data: decode_rows(rows)?,
            total,
            limit: options.page.limit,
            offset: options.page.offset,
        })
    }

    pub async fn create_module(&self, input: CreateModule) -> Result<Module, DatabaseError> {
        self.insert(
            COURSE_MODULES_TABLE,
            "created_at",
            &[
                (column("course_id"), Parameter::Uuid(input.course_id)),
                (column("title"), Parameter::Text(&input.title)),
                (
                    column("sort_order"),
                    Parameter::Integer(i64::from(input.sort_order)),
                ),
            ],
        )
        .await
    }

    pub async fn get_module(&self, id: Uuid) -> Result<Option<Module>, DatabaseError> {
        self.get(COURSE_MODULES_TABLE, id).await
    }

    pub async fn update_module(
        &self,
        id: Uuid,
        input: UpdateModule,
    ) -> Result<Option<Module>, DatabaseError> {
        let mut changes = Vec::new();
        if let Some(value) = input.title.as_deref() {
            changes.push((column("title"), Parameter::Text(value)));
        }
        if let Some(value) = input.sort_order {
            changes.push((column("sort_order"), Parameter::Integer(i64::from(value))));
        }
        self.update(COURSE_MODULES_TABLE, id, changes).await
    }

    pub async fn delete_module(&self, id: Uuid) -> Result<bool, DatabaseError> {
        self.delete(COURSE_MODULES_TABLE, id).await
    }

    pub async fn list_modules(&self, course_id: Uuid) -> Result<Vec<Module>, DatabaseError> {
        self.list(
            COURSE_MODULES_TABLE,
            &[equal("course_id", Parameter::Uuid(course_id))],
            "sort_order",
        )
        .await
    }

    pub async fn create_module_item(
        &self,
        input: CreateModuleItem,
    ) -> Result<ModuleItem, DatabaseError> {
        self.insert(
            COURSE_MODULE_ITEMS_TABLE,
            "created_at",
            &[
                (column("module_id"), Parameter::Uuid(input.module_id)),
                (column("kind"), Parameter::Text(input.kind.as_str())),
                (column("payload"), Parameter::Json(&input.payload)),
                (
                    column("sort_order"),
                    Parameter::Integer(i64::from(input.sort_order)),
                ),
            ],
        )
        .await
    }

    pub async fn get_module_item(&self, id: Uuid) -> Result<Option<ModuleItem>, DatabaseError> {
        self.get(COURSE_MODULE_ITEMS_TABLE, id).await
    }

    pub async fn update_module_item(
        &self,
        id: Uuid,
        input: UpdateModuleItem,
    ) -> Result<Option<ModuleItem>, DatabaseError> {
        let mut changes = Vec::new();
        if let Some(value) = input.kind {
            changes.push((column("kind"), Parameter::Text(value.as_str())));
        }
        if let Some(value) = input.payload.as_ref() {
            changes.push((column("payload"), Parameter::Json(value)));
        }
        if let Some(value) = input.sort_order {
            changes.push((column("sort_order"), Parameter::Integer(i64::from(value))));
        }
        self.update(COURSE_MODULE_ITEMS_TABLE, id, changes).await
    }

    pub async fn delete_module_item(&self, id: Uuid) -> Result<bool, DatabaseError> {
        self.delete(COURSE_MODULE_ITEMS_TABLE, id).await
    }

    pub async fn list_module_items(
        &self,
        module_id: Uuid,
    ) -> Result<Vec<ModuleItem>, DatabaseError> {
        self.list(
            COURSE_MODULE_ITEMS_TABLE,
            &[equal("module_id", Parameter::Uuid(module_id))],
            "sort_order",
        )
        .await
    }

    pub async fn create_enrollment(
        &self,
        input: CreateEnrollment,
    ) -> Result<Enrollment, DatabaseError> {
        let now = Parameter::Timestamp(Utc::now());
        let values = [
            (column("id"), Parameter::Uuid(Uuid::new_v4())),
            (column("course_id"), Parameter::Uuid(input.course_id)),
            (column("user_id"), Parameter::Uuid(input.user_id)),
            (column("role"), Parameter::Text(input.role.as_str())),
            (column("status"), Parameter::Text(input.status.as_str())),
            (column("enrolled_at"), now),
            (column("updated_at"), now),
        ];
        let keys = [column("user_id"), column("course_id")];
        match self
            .data
            .create(&column(COURSE_ENROLLMENTS_TABLE), &values, &keys)
            .await?
        {
            Some(row) => decode(row),
            None => self
                .get_enrollment(input.user_id, input.course_id)
                .await?
                .ok_or_else(missing_row),
        }
    }

    pub async fn get_enrollment(
        &self,
        user_id: Uuid,
        course_id: Uuid,
    ) -> Result<Option<Enrollment>, DatabaseError> {
        let filters = [
            equal("user_id", Parameter::Uuid(user_id)),
            equal("course_id", Parameter::Uuid(course_id)),
        ];
        self.data
            .find_one(&column(COURSE_ENROLLMENTS_TABLE), &filters)
            .await?
            .map(decode)
            .transpose()
    }

    pub async fn update_enrollment(
        &self,
        id: Uuid,
        input: UpdateEnrollment,
    ) -> Result<Option<Enrollment>, DatabaseError> {
        let mut changes = Vec::new();
        if let Some(value) = input.role {
            changes.push((column("role"), Parameter::Text(value.as_str())));
        }
        if let Some(value) = input.status {
            changes.push((column("status"), Parameter::Text(value.as_str())));
        }
        self.update(COURSE_ENROLLMENTS_TABLE, id, changes).await
    }

    pub async fn delete_enrollment(&self, id: Uuid) -> Result<bool, DatabaseError> {
        self.delete(COURSE_ENROLLMENTS_TABLE, id).await
    }

    pub async fn list_enrollments(
        &self,
        course_id: Uuid,
        options: ListEnrollments,
    ) -> Result<Vec<Enrollment>, DatabaseError> {
        let mut filters = vec![equal("course_id", Parameter::Uuid(course_id))];
        if let Some(role) = options.role {
            filters.push(equal("role", Parameter::Text(role.as_str())));
        }
        if let Some(status) = options.status {
            filters.push(equal("status", Parameter::Text(status.as_str())));
        }
        self.list(COURSE_ENROLLMENTS_TABLE, &filters, "enrolled_at")
            .await
    }

    pub async fn is_course_staff(
        &self,
        user_id: Uuid,
        course_id: Uuid,
    ) -> Result<bool, DatabaseError> {
        match self.get_course(course_id).await? {
            Some(course) => self.staff(user_id, &course).await,
            None => Ok(false),
        }
    }

    pub async fn is_enrolled(&self, user_id: Uuid, course_id: Uuid) -> Result<bool, DatabaseError> {
        Ok(self
            .get_enrollment(user_id, course_id)
            .await?
            .is_some_and(|record| record.status == EnrollmentStatus::Active))
    }

    pub async fn assert_course_staff(
        &self,
        user_id: Uuid,
        course_id: Uuid,
    ) -> Result<(), CourseError> {
        let course = self.require_course(course_id).await?;
        if self.staff(user_id, &course).await? {
            Ok(())
        } else {
            Err(CourseError::NotStaff { course_id, user_id })
        }
    }

    pub async fn assert_enrolled(&self, user_id: Uuid, course_id: Uuid) -> Result<(), CourseError> {
        self.require_course(course_id).await?;
        if self.is_enrolled(user_id, course_id).await? {
            Ok(())
        } else {
            Err(CourseError::NotEnrolled { course_id, user_id })
        }
    }

    async fn staff(&self, user_id: Uuid, course: &Course) -> Result<bool, DatabaseError> {
        if course.created_by == user_id {
            return Ok(true);
        }
        Ok(self
            .get_enrollment(user_id, course.id)
            .await?
            .is_some_and(|record| {
                record.status == EnrollmentStatus::Active
                    && matches!(record.role, EnrollmentRole::Instructor | EnrollmentRole::Ta)
            }))
    }

    async fn insert<T: DeserializeOwned>(
        &self,
        table: &str,
        created: &str,
        fields: &[(Identifier, Parameter<'_>)],
    ) -> Result<T, DatabaseError> {
        let now = Parameter::Timestamp(Utc::now());
        let mut values = vec![
            (column("id"), Parameter::Uuid(Uuid::new_v4())),
            (column(created), now),
            (column("updated_at"), now),
        ];
        values.extend_from_slice(fields);
        decode(
            self.data
                .create(&column(table), &values, &[])
                .await?
                .ok_or_else(missing_row)?,
        )
    }

    async fn get<T: DeserializeOwned>(
        &self,
        table: &str,
        id: Uuid,
    ) -> Result<Option<T>, DatabaseError> {
        self.data
            .find_by_id(&column(table), Parameter::Uuid(id))
            .await?
            .map(decode)
            .transpose()
    }

    async fn update<T: DeserializeOwned>(
        &self,
        table: &str,
        id: Uuid,
        mut changes: Vec<(Identifier, Parameter<'_>)>,
    ) -> Result<Option<T>, DatabaseError> {
        if !changes.is_empty() {
            changes.push((column("updated_at"), Parameter::Timestamp(Utc::now())));
        }
        self.data
            .update_by_id(&column(table), Parameter::Uuid(id), &changes)
            .await?
            .map(decode)
            .transpose()
    }

    async fn delete(&self, table: &str, id: Uuid) -> Result<bool, DatabaseError> {
        Ok(self
            .data
            .delete_by_id(&column(table), Parameter::Uuid(id))
            .await?
            .is_some())
    }

    async fn list<T: DeserializeOwned>(
        &self,
        table: &str,
        filters: &[Filter<'_>],
        sort: &str,
    ) -> Result<Vec<T>, DatabaseError> {
        let order = [order(sort, false), order("id", false)];
        decode_rows(self.data.find_all(&column(table), filters, &order).await?)
    }
}

fn column(name: &str) -> Identifier {
    Identifier::new(name).expect("fixed course table or column identifier")
}

fn order(name: &str, descending: bool) -> Order {
    Order {
        column: column(name),
        descending,
    }
}

fn equal<'a>(name: &str, parameter: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: column(name),
        comparison: Comparison::Equal(parameter),
    }
}

fn nullable_text(value: Option<&str>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Text), Parameter::Text)
}

fn missing_row() -> DatabaseError {
    DatabaseError::new(ErrorKind::Query, None, None)
}

fn decode_rows<T: DeserializeOwned>(rows: Vec<Row>) -> Result<Vec<T>, DatabaseError> {
    rows.into_iter().map(decode).collect()
}

fn decode<T: DeserializeOwned>(row: Row) -> Result<T, DatabaseError> {
    let invalid = || DatabaseError::new(ErrorKind::Decode, None, None);
    let data = row
        .into_iter()
        .map(|(key, value)| {
            let value = match (key.as_str(), value) {
                ("payload", Cell::Text(json)) => {
                    serde_json::from_str(&json).map_err(|_| invalid())?
                }
                ("created_at" | "updated_at" | "enrolled_at", Cell::Text(timestamp)) => {
                    let timestamp =
                        DateTime::parse_from_rfc3339(&timestamp).map_err(|_| invalid())?;
                    Value::String(
                        timestamp
                            .to_utc()
                            .to_rfc3339_opts(SecondsFormat::Millis, true),
                    )
                }
                (_, Cell::Json(value)) => value,
                (_, Cell::Text(value)) => Value::String(value),
                (_, Cell::Integer(value)) => Value::from(value),
                (_, Cell::Null) => Value::Null,
                _ => return Err(invalid()),
            };
            Ok((key, value))
        })
        .collect::<Result<serde_json::Map<_, _>, _>>()?;
    serde_json::from_value(Value::Object(data)).map_err(|_| invalid())
}
