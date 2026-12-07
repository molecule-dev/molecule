use axum::extract::{Path, Query, Request, State};
use axum::http::{StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Extension, Json, Router};
use chrono::Utc;
use molecule_api::{
    i18n::{TranslateOptions, translate},
    middleware::validation::{
        IdParamSchema, Schema, SerdeSchema, ValidatedBody, ValidatedParams, ValidationIssue,
    },
};
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    CreateEntry, Details, ExportFormat, JournalError, JournalStore, UpdateEntry, format_export,
};

pub struct JournalEntries {
    auth: Auth,
    store: JournalStore,
}

impl JournalEntries {
    pub fn new(store: JournalStore, auth: Auth) -> Self {
        Self { auth, store }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/entries", get(list).post(create))
            .route("/entries/{id}", get(read).put(update).delete(remove))
            .route("/streak", get(streak))
            .route("/export/{format}", get(export))
            .route_layer(middleware::from_fn_with_state(
                (self.auth.clone(), self.store.clone()),
                authorize,
            ))
            .with_state(self.store.clone())
    }
}

async fn authorize(
    State((auth, store)): State<(Auth, JournalStore)>,
    request: Request,
    next: Next,
) -> Response {
    match authenticate_resource(State(auth), request, next).await {
        Ok(response) => response,
        Err(error) => {
            let response = error.into_response();
            if response.status() == StatusCode::UNAUTHORIZED {
                error_response(
                    &store,
                    StatusCode::UNAUTHORIZED,
                    "auth.unauthorized",
                    "Unauthorized",
                )
            } else {
                response
            }
        }
    }
}

fn error_response(store: &JournalStore, status: StatusCode, key: &str, fallback: &str) -> Response {
    let error = translate(
        store.registry(),
        key,
        None,
        TranslateOptions {
            default_value: Some(fallback),
            ..TranslateOptions::default()
        },
    );
    (status, Json(json!({"error":error}))).into_response()
}

fn not_found(store: &JournalStore) -> Response {
    error_response(
        store,
        StatusCode::NOT_FOUND,
        "journal.notFound",
        "Journal entry not found",
    )
}

fn internal(store: &JournalStore) -> Response {
    error_response(
        store,
        StatusCode::INTERNAL_SERVER_ERROR,
        "errors.internalServer",
        "Internal server error",
    )
}

fn failure(store: &JournalStore, error: JournalError) -> Response {
    if matches!(error, JournalError::InvalidWrittenAt) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":"Validation failed","errors":[
                ValidationIssue::new("written_at", "Invalid timestamp", "invalid_format")
            ]})),
        )
            .into_response();
    }
    internal(store)
}

struct CreateSchema;
struct UpdateSchema;

impl Schema for CreateSchema {
    type Output = CreateEntry;

    fn parse(value: Value) -> Result<Self::Output, Vec<ValidationIssue>> {
        let input: CreateEntry = SerdeSchema::parse(value)?;
        validate(&input.details, Some(&input.body))?;
        Ok(input)
    }
}

impl Schema for UpdateSchema {
    type Output = UpdateEntry;

    fn parse(value: Value) -> Result<Self::Output, Vec<ValidationIssue>> {
        let input: UpdateEntry = SerdeSchema::parse(value)?;
        validate(&input.details, input.body.as_deref())?;
        Ok(input)
    }
}

fn validate(details: &Details, body: Option<&str>) -> Result<(), Vec<ValidationIssue>> {
    let mut issues = Vec::new();
    if let Some(title) = &details.title {
        bounded_text(&mut issues, "title", title, 0, 240);
    }
    if let Some(body) = body {
        bounded_text(&mut issues, "body", body, 1, 50_000);
    }
    if let Some(tags) = &details.tags {
        for (index, tag) in tags.iter().enumerate() {
            bounded_text(&mut issues, &format!("tags.{index}"), tag, 1, 64);
        }
        if tags.len() > 50 {
            issues.push(ValidationIssue::new(
                "tags",
                "Too big: expected array to have <=50 items",
                "too_big",
            ));
        }
    }
    if issues.is_empty() {
        Ok(())
    } else {
        Err(issues)
    }
}

fn bounded_text(
    issues: &mut Vec<ValidationIssue>,
    field: &str,
    text: &str,
    min: usize,
    max: usize,
) {
    let count = text.encode_utf16().count();
    if count < min {
        issues.push(ValidationIssue::new(
            field,
            format!("Too small: expected string to have >={min} characters"),
            "too_small",
        ));
    } else if count > max {
        issues.push(ValidationIssue::new(
            field,
            format!("Too big: expected string to have <={max} characters"),
            "too_big",
        ));
    }
}

#[derive(Deserialize)]
struct ListQuery {
    limit: Option<String>,
}

async fn list(
    State(store): State<JournalStore>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    Query(query): Query<ListQuery>,
) -> Response {
    let limit = query
        .limit
        .as_deref()
        .and_then(|limit| limit.trim().parse::<f64>().ok())
        .filter(|limit| !limit.is_nan() && *limit != 0.0)
        .unwrap_or(100.0)
        .clamp(1.0, 200.0) as u32;
    match store.list(owner, limit).await {
        Ok(entries) => Json(entries).into_response(),
        Err(error) => failure(&store, error),
    }
}

async fn read(
    State(store): State<JournalStore>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    ValidatedParams::<IdParamSchema>(id): ValidatedParams<IdParamSchema>,
) -> Response {
    match store.get(owner, id).await {
        Ok(Some(entry)) => Json(entry).into_response(),
        Ok(None) => not_found(&store),
        Err(error) => failure(&store, error),
    }
}

async fn create(
    State(store): State<JournalStore>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    ValidatedBody::<CreateSchema>(input): ValidatedBody<CreateSchema>,
) -> Response {
    match store.create(owner, &input).await {
        Ok(entry) => (StatusCode::CREATED, Json(entry)).into_response(),
        Err(error) => failure(&store, error),
    }
}

async fn update(
    State(store): State<JournalStore>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    ValidatedParams::<IdParamSchema>(id): ValidatedParams<IdParamSchema>,
    ValidatedBody::<UpdateSchema>(patch): ValidatedBody<UpdateSchema>,
) -> Response {
    match store.update(owner, id, &patch).await {
        Ok(Some(entry)) => Json(entry).into_response(),
        Ok(None) => not_found(&store),
        Err(error) => failure(&store, error),
    }
}

async fn remove(
    State(store): State<JournalStore>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    ValidatedParams::<IdParamSchema>(id): ValidatedParams<IdParamSchema>,
) -> Response {
    match store.delete(owner, id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => not_found(&store),
        Err(error) => failure(&store, error),
    }
}

async fn streak(
    State(store): State<JournalStore>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
) -> Response {
    match store.streak(owner, Utc::now()).await {
        Ok(streak) => Json(json!({"streak":streak})).into_response(),
        Err(error) => failure(&store, error),
    }
}

async fn export(
    State(store): State<JournalStore>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    Path(format): Path<String>,
) -> Response {
    let Some(format) = ExportFormat::parse(&format) else {
        return error_response(
            &store,
            StatusCode::BAD_REQUEST,
            "journal.invalidExportFormat",
            "Unsupported export format.",
        );
    };
    let records = match store.export(owner).await {
        Ok(records) => records,
        Err(error) => return failure(&store, error),
    };
    let now = Utc::now();
    let Ok((content_type, body)) = format_export(&records, format, now) else {
        return internal(&store);
    };
    let name = format!(
        "attachment; filename=\"journal-{}.{}\"",
        now.date_naive(),
        format.extension()
    );
    (
        [
            (header::CONTENT_TYPE, content_type),
            (header::CONTENT_DISPOSITION, &name),
        ],
        body,
    )
        .into_response()
}
