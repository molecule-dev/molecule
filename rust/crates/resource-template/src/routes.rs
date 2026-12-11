use std::{num::NonZeroU32, sync::Arc};

use axum::{
    Extension, Json, Router,
    body::to_bytes,
    extract::{Path, RawQuery, Request, State},
    http::StatusCode,
    middleware,
    response::{IntoResponse, Response},
    routing::get,
};
use molecule_api::{
    bond::Registry,
    data_store::Page,
    database::ErrorKind,
    i18n::{TranslateOptions, translate},
    middleware::{
        body::{BodyRejection, JsonBody},
        validation::{query_values, trim_coercion_whitespace},
    },
    resource::Error,
};
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;

use crate::{
    Create, InstantiateResult, Paginated, Template, TemplateQuery, TemplateStore, TemplateVariable,
    Update, VariableValues, instantiate_template, model::valid_variable,
};

#[derive(Clone)]
pub struct TemplateRoutes {
    store: TemplateStore,
    auth: Auth,
    registry: Arc<Registry>,
}

impl TemplateRoutes {
    pub fn new(store: TemplateStore, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            store,
            auth,
            registry,
        }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/resource-templates", get(list).post(create))
            .route(
                "/resource-templates/{id}",
                get(read).patch(update).delete(delete),
            )
            .route(
                "/resource-templates/{id}/instantiate",
                axum::routing::post(instantiate),
            )
            .route_layer(middleware::from_fn_with_state(
                self.auth.clone(),
                authenticate_resource,
            ))
            .with_state(self.clone())
    }

    fn error(&self, status: StatusCode, key: &'static str, fallback: &'static str) -> Error {
        let message = translate(
            &self.registry,
            key,
            None,
            TranslateOptions {
                default_value: Some(fallback),
                ..TranslateOptions::default()
            },
        );
        Error::new(status, key, message)
    }

    fn missing(&self) -> Error {
        self.error(
            StatusCode::NOT_FOUND,
            "template.error.notFound",
            "Template not found",
        )
    }

    fn forbidden(&self) -> Error {
        self.error(
            StatusCode::FORBIDDEN,
            "template.error.forbidden",
            "You do not have permission to modify this template",
        )
    }

    fn failed(&self, key: &'static str, fallback: &'static str) -> Error {
        self.error(StatusCode::INTERNAL_SERVER_ERROR, key, fallback)
    }

    fn read_body(&self, body: Result<JsonBody<Value>, BodyRejection>) -> Result<Value, Error> {
        body.map(|body| body.value).map_err(|error| match error {
            BodyRejection::TooLarge => self.error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "middleware.error.payloadTooLarge",
                "The request is too large.",
            ),
            _ => self.error(
                StatusCode::BAD_REQUEST,
                "template.error.validationFailed",
                "Invalid JSON request body",
            ),
        })
    }

    async fn lookup(
        &self,
        id: &str,
        key: &'static str,
        fallback: &'static str,
    ) -> Result<Template, Error> {
        let id = id.parse().map_err(|_| self.missing())?;
        self.store
            .read(id)
            .await
            .map_err(|_| self.failed(key, fallback))?
            .ok_or_else(|| self.missing())
    }
}

async fn create(
    State(app): State<TemplateRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    body: Result<JsonBody<Value>, BodyRejection>,
) -> Result<(StatusCode, Json<Template>), Error> {
    let value = app.read_body(body)?;
    let input: Create = parse(value)?;
    check_text(&input.resource_type, 1, 255, "resourceType")?;
    check_text(&input.slug, 1, 255, "slug")?;
    if !valid_slug(&input.slug) {
        return Err(invalid("slug", "Invalid slug"));
    }
    check_text(&input.name, 1, 255, "name")?;
    check_optional(input.description.as_deref(), 2048, "description")?;
    check_variables(&input.variables)?;
    check_tags(&input.tags)?;
    let result = app
        .store
        .create(Some(actor), input)
        .await
        .map_err(|error| {
            if error.kind() == ErrorKind::UniqueViolation {
                app.error(
                    StatusCode::CONFLICT,
                    "template.error.conflict",
                    "Template with that slug already exists",
                )
            } else {
                app.failed("template.error.createFailed", "Failed to create template")
            }
        })?;
    Ok((StatusCode::CREATED, Json(result)))
}

async fn list(
    State(app): State<TemplateRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    RawQuery(raw): RawQuery,
) -> Result<Json<Paginated<Template>>, Error> {
    let fields = query_values(raw.as_deref().unwrap_or_default());
    let first = |key| {
        fields.get(key).and_then(|value| {
            value
                .as_str()
                .or_else(|| value.as_array()?.first()?.as_str())
        })
    };
    let page = page(first("limit"), first("offset"));
    // Express splits a single comma-delimited `tags` field, while repeated `tags` or
    // bracketed `tags[]` values carry individual literal tags (including embedded commas).
    let tags = if let Some(value) = fields.get("tags") {
        match value {
            Value::Array(values) => values
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect(),
            Value::String(value) => value
                .split(',')
                .map(trim_coercion_whitespace)
                .filter(|tag| !tag.is_empty())
                .map(str::to_owned)
                .collect(),
            _ => Vec::new(),
        }
    } else if let Some(value) = fields.get("tags[]") {
        match value {
            Value::Array(values) => values
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect(),
            Value::String(value) => vec![value.clone()],
            _ => Vec::new(),
        }
    } else {
        Vec::new()
    };
    let mut query = TemplateQuery {
        viewer: Some(actor),
        public_only: matches!(
            fields.get("publicOnly").and_then(Value::as_str),
            Some("true" | "1")
        ),
        resource_type: fields
            .get("resourceType")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_owned),
        created_by: None,
        tags,
    };
    let creator = fields
        .get("createdBy")
        .filter(|value| value.as_str() != Some(""));
    query.created_by = creator
        .and_then(Value::as_str)
        .and_then(|value| value.parse().ok());
    if creator.is_some() && query.created_by.is_none()
        || fields.get("resourceType").is_some_and(Value::is_array)
    {
        return Ok(Json(Paginated {
            data: Vec::new(),
            total: 0,
            limit: page.limit.get(),
            offset: page.offset,
        }));
    }
    app.store
        .list(&query, page)
        .await
        .map(Json)
        .map_err(|_| app.failed("template.error.listFailed", "Failed to list templates"))
}

fn page(limit: Option<&str>, offset: Option<&str>) -> Page {
    Page::from_query(
        limit,
        offset,
        NonZeroU32::new(50).expect("positive default"),
        NonZeroU32::new(500).expect("positive maximum"),
    )
}

async fn read(
    State(app): State<TemplateRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<Json<Template>, Error> {
    let row = app
        .lookup(&id, "template.error.readFailed", "Failed to read template")
        .await?;
    row.can_view(Some(actor))
        .then_some(Json(row))
        .ok_or_else(|| app.missing())
}

async fn update(
    State(app): State<TemplateRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    Path(id): Path<String>,
    body: Result<JsonBody<Value>, BodyRejection>,
) -> Result<Json<Template>, Error> {
    let value = app.read_body(body)?;
    let patch: Update = parse(value)?;
    if let Some(name) = patch.name.as_deref() {
        check_text(name, 1, 255, "name")?;
    }
    if let Some(description) = patch.description.as_ref() {
        check_optional(description.as_deref(), 2048, "description")?;
    }
    if let Some(variables) = patch.variables.as_deref() {
        check_variables(variables)?;
    }
    if let Some(tags) = patch.tags.as_deref() {
        check_tags(tags)?;
    }
    let row = app
        .lookup(
            &id,
            "template.error.updateFailed",
            "Failed to update template",
        )
        .await?;
    if !row.can_edit(Some(actor)) {
        return Err(app.forbidden());
    }
    app.store
        .update_owned(row.id, actor, patch)
        .await
        .map_err(|_| app.failed("template.error.updateFailed", "Failed to update template"))?
        .map(Json)
        .ok_or_else(|| app.missing())
}

async fn delete(
    State(app): State<TemplateRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<StatusCode, Error> {
    let row = app
        .lookup(
            &id,
            "template.error.deleteFailed",
            "Failed to delete template",
        )
        .await?;
    if !row.can_edit(Some(actor)) {
        return Err(app.forbidden());
    }
    app.store
        .delete_owned(row.id, actor)
        .await
        .map_err(|_| app.failed("template.error.deleteFailed", "Failed to delete template"))?
        .then_some(StatusCode::NO_CONTENT)
        .ok_or_else(|| app.missing())
}

#[derive(Default, Deserialize)]
struct Instantiate {
    #[serde(default)]
    variables: VariableValues,
}

const MAX_INSTANTIATE_BODY_BYTES: usize = 1024 * 1024;

async fn instantiate(
    State(app): State<TemplateRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    Path(id): Path<String>,
    request: Request,
) -> Result<Json<InstantiateResult>, Response> {
    let bytes = to_bytes(request.into_body(), MAX_INSTANTIATE_BODY_BYTES)
        .await
        .map_err(|_| {
            app.error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "middleware.error.payloadTooLarge",
                "The request is too large.",
            )
            .into_response()
        })?;
    let input: Instantiate = if bytes.is_empty() {
        Instantiate::default()
    } else {
        let value: Option<Value> = serde_json::from_slice(&bytes).map_err(|_| {
            app.error(
                StatusCode::BAD_REQUEST,
                "template.error.validationFailed",
                "Invalid JSON request body",
            )
            .into_response()
        })?;
        value
            .map_or_else(|| Ok(Instantiate::default()), parse)
            .map_err(IntoResponse::into_response)?
    };
    let template = app
        .lookup(
            &id,
            "template.error.instantiateFailed",
            "Failed to instantiate template",
        )
        .await
        .map_err(IntoResponse::into_response)?;
    if !template.can_view(Some(actor)) {
        return Err(app.missing().into_response());
    }
    instantiate_template(&template, input.variables)
        .map(Json)
        .map_err(|_| {
            app.failed(
                "template.error.instantiateFailed",
                "Failed to instantiate template",
            )
            .into_response()
        })
}

fn invalid(path: &str, reason: &str) -> Error {
    Error::new(
        StatusCode::BAD_REQUEST,
        "template.error.validationFailed",
        format!("{path}: {reason}"),
    )
}

fn parse<T: DeserializeOwned>(value: Value) -> Result<T, Error> {
    serde_path_to_error::deserialize(value)
        .map_err(|error| invalid(&error.path().to_string(), "Invalid or missing value"))
}

fn valid_slug(slug: &str) -> bool {
    let mut bytes = slug.bytes();
    bytes
        .next()
        .is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        && bytes.all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'-' | b'_')
        })
}

fn check_text(value: &str, min: usize, max: usize, path: &str) -> Result<(), Error> {
    if (min..=max).contains(&value.encode_utf16().count()) {
        Ok(())
    } else {
        Err(invalid(path, "Invalid string length"))
    }
}

fn check_optional(value: Option<&str>, max: usize, path: &str) -> Result<(), Error> {
    value.map_or(Ok(()), |value| check_text(value, 0, max, path))
}

fn check_variables(variables: &[TemplateVariable]) -> Result<(), Error> {
    for (index, variable) in variables.iter().enumerate() {
        check_text(&variable.name, 1, 64, &format!("variables.{index}.name"))?;
        if !valid_variable(&variable.name) {
            return Err(invalid(
                &format!("variables.{index}.name"),
                "Invalid variable name",
            ));
        }
        check_optional(
            variable.description.as_deref(),
            512,
            &format!("variables.{index}.description"),
        )?;
    }
    Ok(())
}

fn check_tags(tags: &[String]) -> Result<(), Error> {
    for (index, tag) in tags.iter().enumerate() {
        check_text(tag, 1, 64, &format!("tags.{index}"))?;
    }
    Ok(())
}
