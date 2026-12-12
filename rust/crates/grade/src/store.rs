use std::{fmt, sync::Arc};

use chrono::Utc;
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier, Order, Page};
use molecule_api::database::{
    Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, SqlDialect,
    Transaction, with_transaction,
};
use serde_json::Value;
use uuid::Uuid;

use crate::{
    CourseAverage, Gpa, Grade, GradeScale, PostGrade, Transcript, UpdateGrade, aggregate,
    resolve_letter, to_percent,
};

const CREATE: &str = r#"CREATE TABLE IF NOT EXISTS grades (
    id UUID PRIMARY KEY NOT NULL, "enrollmentId" UUID NOT NULL, "assignmentId" UUID NOT NULL,
    "userId" UUID NOT NULL, "courseId" UUID NOT NULL, "scorePoints" DOUBLE PRECISION NOT NULL,
    "maxPoints" DOUBLE PRECISION NOT NULL CHECK ("maxPoints" > 0), letter VARCHAR(8), comment TEXT,
    "postedAt" TIMESTAMPTZ NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL,
    UNIQUE ("enrollmentId", "assignmentId"), CHECK ("scorePoints" BETWEEN 0 AND "maxPoints")
)"#;

#[derive(Clone, Copy, Default)]
pub struct GradeFilter {
    pub enrollment_id: Option<Uuid>,
    pub assignment_id: Option<Uuid>,
    pub user_id: Option<Uuid>,
    pub course_id: Option<Uuid>,
}

impl GradeFilter {
    fn clauses(self) -> Vec<Filter<'static>> {
        [
            ("enrollmentId", self.enrollment_id),
            ("assignmentId", self.assignment_id),
            ("userId", self.user_id),
            ("courseId", self.course_id),
        ]
        .into_iter()
        .filter_map(|(key, id)| {
            id.map(|id| Filter {
                column: column(key),
                comparison: Comparison::Equal(Parameter::Uuid(id)),
            })
        })
        .collect()
    }
}

#[derive(Debug)]
pub enum GradeError {
    ForeignKeysRequired,
    ScoreNumeric,
    MaxPointsPositive,
    ScoreOutOfRange,
    InvalidEnrollment,
    Duplicate,
    NotFound,
    Database(DatabaseError),
}

impl fmt::Display for GradeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::ForeignKeysRequired => "foreign keys are required",
            Self::ScoreNumeric => "scorePoints and maxPoints must be numbers",
            Self::MaxPointsPositive => "maxPoints must be greater than zero",
            Self::ScoreOutOfRange => "scorePoints must be between 0 and maxPoints",
            Self::InvalidEnrollment => {
                "Enrollment is already associated with a different student or course"
            }
            Self::Duplicate => "This assignment already has a grade for the enrollment",
            Self::NotFound => "Grade not found",
            Self::Database(_) => "grade storage operation failed",
        })
    }
}

impl std::error::Error for GradeError {}

impl From<DatabaseError> for GradeError {
    fn from(error: DatabaseError) -> Self {
        Self::Database(error)
    }
}

pub struct Grades {
    database: Arc<dyn Database>,
    data: DataStore<'static>,
}

impl Grades {
    pub async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        with_transaction(database.as_ref(), |transaction| {
            Box::pin(async move {
                transaction.query(CREATE, &[]).await?;
                for key in ["userId", "courseId", "assignmentId"] {
                    let index = column(&format!("idx_grades_{key}"));
                    let field = column(key);
                    transaction
                        .query(
                            &format!("CREATE INDEX IF NOT EXISTS {index} ON grades ({field})"),
                            &[],
                        )
                        .await?;
                }
                Ok(())
            })
        })
        .await?;
        Ok(Self {
            database: database.clone(),
            data: DataStore::new(database),
        })
    }

    pub async fn create(&self, input: PostGrade) -> Result<Grade, GradeError> {
        let (Some(enrollment), Some(assignment), Some(user), Some(course)) = (
            input.enrollment_id,
            input.assignment_id,
            input.user_id,
            input.course_id,
        ) else {
            return Err(GradeError::ForeignKeysRequired);
        };
        let (score, max) = checked_points(input.score_points, input.max_points)?;
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                lock_enrollment(transaction, enrollment).await?;
                let has_conflict = !transaction
                    .query(
                        r#"SELECT id FROM grades WHERE "enrollmentId" = $1
                            AND ("userId" <> $2 OR "courseId" <> $3) LIMIT 1"#,
                        &[
                            Parameter::Uuid(enrollment),
                            Parameter::Uuid(user),
                            Parameter::Uuid(course),
                        ],
                    )
                    .await?
                    .rows
                    .is_empty();
                if has_conflict {
                    return Err(GradeError::InvalidEnrollment);
                }
                let data = DataStore::in_transaction(transaction);
                let table = column("grades");
                let filters = GradeFilter {
                    enrollment_id: Some(enrollment),
                    assignment_id: Some(assignment),
                    ..GradeFilter::default()
                };
                if data.find_one(&table, &filters.clauses()).await?.is_some() {
                    return Err(GradeError::Duplicate);
                }
                let now = Parameter::Timestamp(Utc::now());
                let letter = input.scale.as_ref().and_then(|scale| {
                    to_percent(score, max).and_then(|percent| resolve_letter(percent, scale))
                });
                let values = [
                    (column("id"), Parameter::Uuid(Uuid::new_v4())),
                    (column("enrollmentId"), Parameter::Uuid(enrollment)),
                    (column("assignmentId"), Parameter::Uuid(assignment)),
                    (column("userId"), Parameter::Uuid(user)),
                    (column("courseId"), Parameter::Uuid(course)),
                    (column("scorePoints"), Parameter::Float(score)),
                    (column("maxPoints"), Parameter::Float(max)),
                    (column("letter"), nullable(letter)),
                    (column("comment"), nullable(input.comment.as_deref())),
                    (column("postedAt"), now),
                    (column("createdAt"), now),
                    (column("updatedAt"), now),
                ];
                decode(
                    data.create(&table, &values, &[])
                        .await?
                        .ok_or_else(corrupt)?,
                )
                .map_err(Into::into)
            })
        })
        .await
    }

    pub async fn get(&self, id: Uuid) -> Result<Option<Grade>, DatabaseError> {
        self.data
            .find_by_id(&column("grades"), Parameter::Uuid(id))
            .await?
            .map(decode)
            .transpose()
    }

    pub async fn update(&self, id: Uuid, input: UpdateGrade) -> Result<Grade, GradeError> {
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let previous = transaction
                    .query(
                        r#"UPDATE grades SET "updatedAt" = "updatedAt" WHERE id = $1 RETURNING *"#,
                        &[Parameter::Uuid(id)],
                    )
                    .await?
                    .rows
                    .into_iter()
                    .next()
                    .ok_or(GradeError::NotFound)?;
                let current = decode(previous)?;
                let (score, max) = checked_points(
                    input.score_points.or(Some(current.score_points)),
                    input.max_points.or(Some(current.max_points)),
                )?;
                let mut fields = vec![(column("updatedAt"), Parameter::Timestamp(Utc::now()))];
                if input.score_points.is_some() {
                    fields.push((column("scorePoints"), Parameter::Float(score)));
                }
                if input.max_points.is_some() {
                    fields.push((column("maxPoints"), Parameter::Float(max)));
                }
                if let Some(value) = input.comment.as_ref() {
                    fields.push((column("comment"), nullable(value.as_deref())));
                }
                if let Some(scale) = input.scale.as_ref() {
                    let letter =
                        to_percent(score, max).and_then(|percent| resolve_letter(percent, scale));
                    fields.push((column("letter"), nullable(letter)));
                }
                let row = DataStore::in_transaction(transaction)
                    .update_by_id(&column("grades"), Parameter::Uuid(id), &fields)
                    .await?
                    .ok_or(GradeError::NotFound)?;
                decode(row).map_err(Into::into)
            })
        })
        .await
    }

    pub async fn delete(&self, id: Uuid) -> Result<bool, DatabaseError> {
        Ok(self
            .data
            .delete_by_id(&column("grades"), Parameter::Uuid(id))
            .await?
            .is_some())
    }

    pub async fn list(
        &self,
        filters: GradeFilter,
        page: Page,
    ) -> Result<Vec<Grade>, DatabaseError> {
        decode_rows(
            self.data
                .find_many(
                    &column("grades"),
                    &filters.clauses(),
                    &posted_order(true),
                    page,
                )
                .await?,
        )
    }

    pub async fn course_average(
        &self,
        enrollment: Uuid,
        scale: Option<&GradeScale>,
    ) -> Result<Option<CourseAverage>, DatabaseError> {
        let grades = self
            .all(GradeFilter {
                enrollment_id: Some(enrollment),
                ..GradeFilter::default()
            })
            .await?;
        Ok(aggregate::average(&grades, scale))
    }

    pub(crate) async fn eligible_average(
        &self,
        enrollment: Uuid,
        viewer: Uuid,
        admin: bool,
        scale: Option<&GradeScale>,
    ) -> Result<Option<CourseAverage>, AverageError> {
        let mut grades = self
            .all(GradeFilter {
                enrollment_id: Some(enrollment),
                ..GradeFilter::default()
            })
            .await
            .map_err(|_| AverageError::Database)?;
        if !admin && !grades.is_empty() {
            grades.retain(|row| row.user_id == viewer);
            if grades.is_empty() {
                return Err(AverageError::Forbidden);
            }
        }
        Ok(aggregate::average(&grades, scale))
    }

    pub async fn gpa(&self, user: Uuid, scale: &GradeScale) -> Result<Option<Gpa>, DatabaseError> {
        let grades = self
            .all(GradeFilter {
                user_id: Some(user),
                ..GradeFilter::default()
            })
            .await?;
        Ok(aggregate::grade_point_average(&grades, scale))
    }

    pub async fn transcript(
        &self,
        user: Uuid,
        scale: Option<&GradeScale>,
    ) -> Result<Option<Transcript>, DatabaseError> {
        let grades = self
            .all(GradeFilter {
                user_id: Some(user),
                ..GradeFilter::default()
            })
            .await?;
        Ok(aggregate::transcript(&grades, scale).map(|(transcript, _)| transcript))
    }

    async fn all(&self, filters: GradeFilter) -> Result<Vec<Grade>, DatabaseError> {
        decode_rows(
            self.data
                .find_all(&column("grades"), &filters.clauses(), &posted_order(false))
                .await?,
        )
    }
}

async fn lock_enrollment(
    transaction: &mut dyn Transaction,
    enrollment: Uuid,
) -> Result<(), DatabaseError> {
    if transaction.sql_dialect() == SqlDialect::Postgres {
        let key = format!("molecule-grade-enrollment:{enrollment}");
        transaction
            .query(
                "SELECT 1 FROM pg_advisory_xact_lock(hashtextextended($1, 0))",
                &[Parameter::Text(&key)],
            )
            .await?;
    } else {
        transaction
            .query(
                r#"UPDATE grades SET "updatedAt" = "updatedAt" WHERE 0"#,
                &[],
            )
            .await?;
    }
    Ok(())
}

pub(crate) enum AverageError {
    Forbidden,
    Database,
}

fn posted_order(descending: bool) -> [Order; 2] {
    [
        Order {
            column: column("postedAt"),
            descending,
        },
        Order {
            column: column("id"),
            descending,
        },
    ]
}

fn checked_points(score: Option<f64>, max: Option<f64>) -> Result<(f64, f64), GradeError> {
    let (Some(score), Some(max)) = (
        score.filter(|score| score.is_finite()),
        max.filter(|max| max.is_finite()),
    ) else {
        return Err(GradeError::ScoreNumeric);
    };
    if max <= 0.0 {
        return Err(GradeError::MaxPointsPositive);
    }
    if !(0.0..=max).contains(&score) {
        return Err(GradeError::ScoreOutOfRange);
    }
    Ok((score, max))
}

fn column(key: &str) -> Identifier {
    Identifier::new(key).expect("fixed grade table or column identifier")
}

fn nullable(value: Option<&str>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Text), Parameter::Text)
}

fn corrupt() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}

fn decode_rows(rows: Vec<Row>) -> Result<Vec<Grade>, DatabaseError> {
    rows.into_iter().map(decode).collect()
}

fn decode(row: Row) -> Result<Grade, DatabaseError> {
    let object = row
        .into_iter()
        .map(|(key, value)| {
            let value = match value {
                Cell::Text(value) => Value::String(value),
                Cell::Null => Value::Null,
                Cell::Integer(value) => Value::from(value),
                Cell::Float(value) if value.is_finite() => Value::from(value),
                _ => return Err(corrupt()),
            };
            Ok((key, value))
        })
        .collect::<Result<serde_json::Map<_, _>, _>>()?;
    serde_json::from_value(Value::Object(object)).map_err(|_| corrupt())
}
