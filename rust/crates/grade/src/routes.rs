use std::{num::NonZeroU32, sync::Arc};

use axum::{
    Extension, Json, Router,
    extract::{Path, Query, State},
    http::StatusCode,
    middleware,
    routing::{get, post},
};
use molecule_api::{
    bond::Registry,
    data_store::Page,
    i18n::{TranslateOptions, translate},
    middleware::body::{BodyRejection, JsonBody},
    resource::Error,
};
use molecule_api_auth::{
    Auth, ResourceUser, VerifiedResourceClaims, authenticate_resource, can_manage_resource,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::store::AverageError;
use crate::{
    CourseAverage, Gpa, Grade, GradeError, GradeFilter, GradeScale, Grades, PostGrade, Transcript,
    UpdateGrade,
};

/// Permission action checked against `@molecule/api-permissions` for grade administration.
pub const GRADE_PERMISSION_ACTION: &str = "manage";

/// Permission resource checked against `@molecule/api-permissions` for grade administration.
pub const GRADE_PERMISSION_RESOURCE: &str = "grade";

/// Session-claim permission string (`"grade:manage"`) granting grade administration.
pub const GRADE_ADMIN_PERMISSION: &str = "grade:manage";

/// Claims installed by trusted application authentication middleware.
#[derive(Clone)]
pub struct TrustedGradeClaims {
    pub user: Uuid,
    pub is_admin: bool,
    pub role: Option<String>,
    pub roles: Vec<String>,
    pub permissions: Vec<String>,
}

#[derive(Clone)]
pub struct GradeRoutes {
    store: Arc<Grades>,
    auth: Auth,
    registry: Arc<Registry>,
}

type Claims = (
    Option<Extension<TrustedGradeClaims>>,
    Option<Extension<VerifiedResourceClaims>>,
);

impl GradeRoutes {
    pub fn new(store: Grades, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            store: Arc::new(store),
            auth,
            registry,
        }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/grades", post(create).get(list))
            .route("/grades/{id}", get(read).patch(update).delete(remove))
            .route(
                "/enrollments/{enrollmentId}/grade-average",
                get(course_average),
            )
            .route("/users/{userId}/gpa", get(gpa))
            .route("/users/{userId}/transcript", get(transcript))
            .route_layer(middleware::from_fn_with_state(
                self.auth.clone(),
                authenticate_resource,
            ))
            .with_state(self.clone())
    }

    async fn admin(&self, user: Uuid, (claims, signed): Claims) -> bool {
        let granted = claims.is_some_and(|Extension(claims)| {
            claims.user == user
                && (claims.is_admin
                    || claims.role.as_deref() == Some("admin")
                    || claims.roles.iter().any(|role| role == "admin")
                    || claims
                        .permissions
                        .iter()
                        .any(|claim| matches!(claim.as_str(), "admin" | "grade:manage")))
        });
        granted
            || signed.is_some_and(|Extension(claims)| claims.grants_admin(user, "grade:manage"))
            || can_manage_resource(&self.registry, user, "grade").await
    }

    async fn require_admin(&self, user: Uuid, claims: Claims) -> Result<(), Error> {
        if self.admin(user, claims).await {
            Ok(())
        } else {
            Err(self.forbidden())
        }
    }

    fn error(&self, status: StatusCode, key: &'static str, fallback: &'static str) -> Error {
        Error::new(
            status,
            key,
            translate(
                &self.registry,
                key,
                None,
                TranslateOptions {
                    default_value: Some(fallback),
                    ..TranslateOptions::default()
                },
            ),
        )
    }

    fn forbidden(&self) -> Error {
        self.error(
            StatusCode::FORBIDDEN,
            "grade.error.forbidden",
            "Access denied",
        )
    }

    fn missing(&self) -> Error {
        self.error(
            StatusCode::NOT_FOUND,
            "grade.error.notFound",
            "Grade not found",
        )
    }

    fn no_grades(&self) -> Error {
        self.error(
            StatusCode::NOT_FOUND,
            "grade.error.noGrades",
            "No grades found",
        )
    }

    fn failed(&self, key: &'static str, fallback: &'static str) -> Error {
        self.error(StatusCode::INTERNAL_SERVER_ERROR, key, fallback)
    }

    fn write_error(&self, error: GradeError, key: &'static str, fallback: &'static str) -> Error {
        let (key, label) = match error {
            GradeError::NotFound => return self.missing(),
            GradeError::Database(_) => return self.failed(key, fallback),
            GradeError::Duplicate => {
                return self.error(
                    StatusCode::CONFLICT,
                    "grade.error.duplicate",
                    "This assignment already has a grade for the enrollment",
                );
            }
            GradeError::InvalidEnrollment => (
                "grade.error.invalidEnrollment",
                "Enrollment is already associated with a different student or course",
            ),
            GradeError::ForeignKeysRequired => (
                "grade.error.foreignKeysRequired",
                "enrollmentId, assignmentId, userId, and courseId are required",
            ),
            GradeError::ScoreNumeric => (
                "grade.error.scoreNumeric",
                "scorePoints and maxPoints must be numbers",
            ),
            GradeError::MaxPointsPositive => (
                "grade.error.maxPointsPositive",
                "maxPoints must be greater than zero",
            ),
            GradeError::ScoreOutOfRange => (
                "grade.error.scoreOutOfRange",
                "scorePoints must be between 0 and maxPoints",
            ),
        };
        self.error(StatusCode::BAD_REQUEST, key, label)
    }

    fn body<T: serde::de::DeserializeOwned>(
        &self,
        body: Result<JsonBody<Value>, BodyRejection>,
    ) -> Result<T, Error> {
        let invalid = || {
            self.error(
                StatusCode::BAD_REQUEST,
                "grade.error.scoreNumeric",
                "scorePoints and maxPoints must be numbers",
            )
        };
        let value = body
            .map_err(|error| match error {
                BodyRejection::TooLarge => self.error(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "middleware.error.payloadTooLarge",
                    "The request is too large.",
                ),
                _ => invalid(),
            })?
            .value;
        serde_json::from_value(value).map_err(|_| invalid())
    }

    fn post_body(&self, body: Result<JsonBody<Value>, BodyRejection>) -> Result<PostGrade, Error> {
        let mut value = body
            .map_err(|error| match error {
                BodyRejection::TooLarge => self.error(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "middleware.error.payloadTooLarge",
                    "The request is too large.",
                ),
                _ => self.error(
                    StatusCode::BAD_REQUEST,
                    "grade.error.scoreNumeric",
                    "scorePoints and maxPoints must be numbers",
                ),
            })?
            .value;
        if let Some(object) = value.as_object_mut() {
            for field in ["enrollmentId", "assignmentId", "userId", "courseId"] {
                if let Some(raw) = object.get(field) {
                    if let Some(text) = raw.as_str() {
                        let trimmed = text.trim();
                        if trimmed.is_empty() {
                            object.insert(field.to_owned(), Value::Null);
                        } else if trimmed.len() != text.len() {
                            object.insert(field.to_owned(), Value::String(trimmed.to_owned()));
                        }
                    } else if !raw.is_null() {
                        return Err(self.error(
                            StatusCode::BAD_REQUEST,
                            "grade.error.foreignKeysRequired",
                            "enrollmentId, assignmentId, userId, and courseId are required",
                        ));
                    }
                }
            }
        }
        serde_json::from_value(value).map_err(|_| {
            self.error(
                StatusCode::BAD_REQUEST,
                "grade.error.scoreNumeric",
                "scorePoints and maxPoints must be numbers",
            )
        })
    }
}

async fn create(
    State(app): State<GradeRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    claims: Claims,
    body: Result<JsonBody<Value>, BodyRejection>,
) -> Result<(StatusCode, Json<Grade>), Error> {
    app.require_admin(user, claims).await?;
    let input = app.post_body(body)?;
    let result = app.store.create(input).await.map_err(|error| {
        app.write_error(error, "grade.error.createFailed", "Failed to create grade")
    })?;
    Ok((StatusCode::CREATED, Json(result)))
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct ListQuery {
    enrollment_id: Option<Uuid>,
    assignment_id: Option<Uuid>,
    user_id: Option<Uuid>,
    course_id: Option<Uuid>,
    page: Option<String>,
    per_page: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GradePage {
    data: Vec<Grade>,
    page: NonZeroU32,
    per_page: NonZeroU32,
}

async fn list(
    State(app): State<GradeRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    claims: Claims,
    Query(query): Query<ListQuery>,
) -> Result<Json<GradePage>, Error> {
    let admin = app.admin(user, claims).await;
    let filters = GradeFilter {
        enrollment_id: query.enrollment_id,
        assignment_id: query.assignment_id,
        user_id: if admin { query.user_id } else { Some(user) },
        course_id: query.course_id,
    };
    let page = Page::from_query(
        query.page.as_deref(),
        None,
        NonZeroU32::MIN,
        NonZeroU32::MAX,
    )
    .limit;
    let per_page = Page::from_query(
        query.per_page.as_deref(),
        None,
        NonZeroU32::new(20).unwrap(),
        NonZeroU32::new(100).unwrap(),
    )
    .limit;
    let window = Page {
        limit: per_page,
        offset: (page.get() - 1).saturating_mul(per_page.get()),
    };
    let data = app
        .store
        .list(filters, window)
        .await
        .map_err(|_| app.failed("grade.error.listFailed", "Failed to list grades"))?;
    Ok(Json(GradePage {
        data,
        page,
        per_page,
    }))
}

async fn read(
    State(app): State<GradeRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    claims: Claims,
    Path(id): Path<Uuid>,
) -> Result<Json<Grade>, Error> {
    let grade = app
        .store
        .get(id)
        .await
        .map_err(|_| app.failed("grade.error.readFailed", "Failed to read grade"))?
        .ok_or_else(|| app.missing())?;
    if grade.user_id != user {
        app.require_admin(user, claims).await?;
    }
    Ok(Json(grade))
}

async fn update(
    State(app): State<GradeRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    claims: Claims,
    Path(id): Path<Uuid>,
    body: Result<JsonBody<Value>, BodyRejection>,
) -> Result<Json<Grade>, Error> {
    app.require_admin(user, claims).await?;
    let input: UpdateGrade = app.body(body)?;
    let result = app.store.update(id, input).await.map_err(|error| {
        app.write_error(error, "grade.error.updateFailed", "Failed to update grade")
    })?;
    Ok(Json(result))
}

async fn remove(
    State(app): State<GradeRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    claims: Claims,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, Error> {
    app.require_admin(user, claims).await?;
    let deleted = app
        .store
        .delete(id)
        .await
        .map_err(|_| app.failed("grade.error.deleteFailed", "Failed to delete grade"))?;
    if !deleted {
        return Err(app.missing());
    }
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct ScaleQuery {
    scale: Option<String>,
}

impl ScaleQuery {
    fn scale(&self) -> Option<GradeScale> {
        (self.scale.as_deref() != Some("raw")).then(GradeScale::default)
    }
}

async fn course_average(
    State(app): State<GradeRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    claims: Claims,
    Path(enrollment): Path<Uuid>,
    Query(query): Query<ScaleQuery>,
) -> Result<Json<CourseAverage>, Error> {
    let admin = app.admin(user, claims).await;
    let scale = query.scale();
    let average = app
        .store
        .eligible_average(enrollment, user, admin, scale.as_ref())
        .await
        .map_err(|error| match error {
            AverageError::Forbidden => app.forbidden(),
            AverageError::Database => app.failed(
                "grade.error.courseAverageFailed",
                "Failed to compute course average",
            ),
        })?
        .ok_or_else(|| app.no_grades())?;
    Ok(Json(average))
}

async fn gpa(
    State(app): State<GradeRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    claims: Claims,
    Path(student): Path<Uuid>,
) -> Result<Json<Gpa>, Error> {
    if student != user {
        app.require_admin(user, claims).await?;
    }
    let grade = app
        .store
        .gpa(student, &GradeScale::default())
        .await
        .map_err(|_| app.failed("grade.error.gpaFailed", "Failed to compute GPA"))?
        .ok_or_else(|| app.no_grades())?;
    Ok(Json(grade))
}

async fn transcript(
    State(app): State<GradeRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    claims: Claims,
    Path(student): Path<Uuid>,
    Query(query): Query<ScaleQuery>,
) -> Result<Json<Transcript>, Error> {
    if student != user {
        app.require_admin(user, claims).await?;
    }
    let scale = query.scale();
    let transcript = app
        .store
        .transcript(student, scale.as_ref())
        .await
        .map_err(|_| app.failed("grade.error.transcriptFailed", "Failed to build transcript"))?
        .ok_or_else(|| app.no_grades())?;
    Ok(Json(transcript))
}
