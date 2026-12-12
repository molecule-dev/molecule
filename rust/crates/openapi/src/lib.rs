//! Typed OpenAPI 3.1 documents from Rust schemas and an Axum document endpoint.

mod validation;

pub use validation::{
    RequestPayload, RequestSource, RequestValidator, Section, SectionSource, ValidationIssue,
    serde_source,
};

use std::{
    collections::BTreeMap,
    fmt,
    sync::{Arc, OnceLock},
};

use axum::{
    Router,
    body::Body,
    http::{HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::any,
};
use regex_lite::Regex;
use schemars::{SchemaGenerator, generate::SchemaSettings};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub use schemars::{JsonSchema, Schema};

const JSON: &str = "application/json";
const VERSION: &str = "3.1.0";

pub type SecurityRequirement = BTreeMap<String, Vec<String>>;
pub type Paths = BTreeMap<String, PathItem>;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub title: String,
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terms_of_service: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub contact: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub license: Option<Value>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Components {
    #[serde(default)]
    pub schemas: BTreeMap<String, Schema>,
    #[serde(default)]
    pub parameters: BTreeMap<String, Parameter>,
    #[serde(default)]
    pub responses: BTreeMap<String, ResponseSpec>,
    #[serde(default)]
    pub request_bodies: BTreeMap<String, RequestBody>,
    #[serde(default)]
    pub security_schemes: BTreeMap<String, Value>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Spec {
    pub info: Info,
    #[serde(default)]
    pub paths: Paths,
    #[serde(default)]
    pub components: Components,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub servers: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub security: Option<Vec<SecurityRequirement>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<Value>>,
}

#[derive(Clone, Debug, Serialize)]
pub struct Document {
    openapi: &'static str,
    #[serde(flatten)]
    spec: Spec,
}

impl Document {
    pub fn spec(&self) -> &Spec {
        &self.spec
    }

    /// Set one operation while keeping the path's other methods and metadata.
    pub fn set_operation(
        &mut self,
        path: &str,
        method: HttpMethod,
        operation: Operation,
    ) -> Result<Option<Operation>, BuildError> {
        let path = checked_path(path)?;
        let operation = operation.with_valid_responses()?;
        Ok(self
            .spec
            .paths
            .entry(path)
            .or_default()
            .operations
            .insert(method, operation))
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HttpMethod {
    Get,
    Put,
    Post,
    Delete,
    Options,
    Head,
    Patch,
    Trace,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Location {
    Path,
    Query,
    Header,
    Cookie,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Parameter {
    pub name: String,
    #[serde(rename = "in")]
    pub location: Location,
    pub required: bool,
    pub schema: Schema,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub example: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RequestBody {
    pub required: bool,
    pub content: BTreeMap<String, Media>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Media {
    pub schema: Schema,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub example: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ResponseSpec {
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<BTreeMap<String, Media>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<BTreeMap<String, Value>>,
}

impl ResponseSpec {
    pub fn status(description: impl Into<String>) -> Self {
        Self {
            description: description.into(),
            content: None,
            headers: None,
        }
    }

    pub fn media(
        description: impl Into<String>,
        content_type: impl Into<String>,
        schema: Schema,
    ) -> Self {
        Self {
            content: Some(media(content_type, schema)),
            ..Self::status(description)
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Operation {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parameters: Vec<Parameter>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_body: Option<RequestBody>,
    pub responses: BTreeMap<String, ResponseSpec>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub security: Option<Vec<SecurityRequirement>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deprecated: Option<bool>,
    #[serde(skip)]
    pub source: RequestSource,
    #[serde(skip)]
    pub source_schemas: RequestSpec,
}

impl Operation {
    fn with_valid_responses(mut self) -> Result<Self, BuildError> {
        if self.responses.is_empty() {
            self.responses
                .insert("200".to_owned(), ResponseSpec::status("OK"));
        }
        if self.responses.keys().any(|code| !valid_status(code)) {
            return Err(BuildError::InvalidResponse);
        }
        Ok(self)
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PathItem {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parameters: Vec<Parameter>,
    #[serde(flatten)]
    pub operations: BTreeMap<HttpMethod, Operation>,
}

#[derive(Clone, Debug, Default)]
pub struct RequestSpec {
    pub params: Option<Schema>,
    pub query: Option<Schema>,
    pub headers: Option<Schema>,
    pub body: Option<Schema>,
    pub body_content_type: Option<String>,
    pub body_description: Option<String>,
}

pub struct Route {
    pub method: HttpMethod,
    pub path: String,
    pub request: RequestSpec,
    pub operation: Operation,
}

impl Route {
    pub fn new(method: HttpMethod, path: impl Into<String>) -> Self {
        Self {
            method,
            path: path.into(),
            request: RequestSpec::default(),
            operation: Operation::default(),
        }
    }

    pub fn into_operation(self) -> Result<Operation, BuildError> {
        let mut operation = self.operation;
        for (location, schema) in [
            (Location::Path, &self.request.params),
            (Location::Query, &self.request.query),
            (Location::Header, &self.request.headers),
        ] {
            if let Some(schema) = schema {
                operation
                    .parameters
                    .extend(parameter_schema(location, schema)?);
            }
        }
        if let Some(body) = &self.request.body {
            let content_type = self
                .request
                .body_content_type
                .clone()
                .unwrap_or_else(|| JSON.to_owned());
            operation.request_body = Some(RequestBody {
                required: true,
                content: media(content_type, body.clone()),
                description: self.request.body_description.clone(),
            });
        }
        operation.source_schemas = self.request;
        operation.with_valid_responses()
    }
}

pub struct Builder {
    spec: Spec,
    generator: SchemaGenerator,
}

impl Builder {
    pub fn new(mut spec: Spec) -> Result<Self, BuildError> {
        if spec.info.title.trim().is_empty() || spec.info.version.trim().is_empty() {
            return Err(BuildError::MissingInfo);
        }
        let input = std::mem::take(&mut spec.paths);
        for (path, item) in input {
            let normalized = checked_path(&path)?;
            if spec.paths.insert(normalized, item).is_some() {
                return Err(BuildError::DuplicatePath);
            }
        }
        let generator = SchemaSettings::draft2020_12()
            .with(|settings| {
                settings.definitions_path = "/components/schemas".into();
            })
            .into_generator();
        Ok(Self { spec, generator })
    }

    pub fn schema<T: JsonSchema + ?Sized>(&mut self) -> Schema {
        self.generator.subschema_for::<T>()
    }

    /// Use a direct object schema for parameter extraction while sharing nested definitions.
    pub fn parameter_object<T: JsonSchema + ?Sized>(&mut self) -> Schema {
        T::json_schema(&mut self.generator)
    }

    pub fn add(&mut self, route: Route) -> Result<&mut Self, BuildError> {
        let path = checked_path(&route.path)?;
        let method = route.method;
        let operation = route.into_operation()?;
        let item = self.spec.paths.entry(path).or_default();
        if item.operations.contains_key(&method) {
            return Err(BuildError::DuplicateOperation);
        }
        item.operations.insert(method, operation);
        Ok(self)
    }

    pub fn build(mut self) -> Result<Document, BuildError> {
        for (name, definition) in self.generator.take_definitions(true) {
            if self.spec.components.schemas.contains_key(&name) {
                return Err(BuildError::DuplicateSchema);
            }
            self.spec.components.schemas.insert(
                name,
                Schema::try_from(definition).map_err(|_| BuildError::InvalidSchema)?,
            );
        }
        Ok(Document {
            openapi: VERSION,
            spec: self.spec,
        })
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BuildError {
    MissingInfo,
    InvalidPath,
    DuplicatePath,
    DuplicateOperation,
    DuplicateSchema,
    InvalidResponse,
    InvalidSchema,
    Encoding,
}

impl fmt::Display for BuildError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let message = match self {
            Self::MissingInfo => "OpenAPI documents require a title and version",
            Self::InvalidPath => "OpenAPI paths must be absolute URL paths",
            Self::DuplicatePath => "OpenAPI paths conflict after normalization",
            Self::DuplicateOperation => "OpenAPI method already exists on this path",
            Self::DuplicateSchema => "OpenAPI generated schema conflicts with a component name",
            Self::InvalidResponse => "OpenAPI response status is invalid",
            Self::InvalidSchema => "OpenAPI schema is invalid",
            Self::Encoding => "OpenAPI document could not be encoded",
        };
        formatter.write_str(message)
    }
}

impl std::error::Error for BuildError {}

pub fn normalize_path(path: &str) -> String {
    static PARAMETERS: OnceLock<Regex> = OnceLock::new();
    let params = PARAMETERS
        .get_or_init(|| Regex::new(r":([A-Za-z0-9_]+)").expect("Express parameter pattern"));
    params.replace_all(path, "{$1}").into_owned()
}

pub fn resolve_ref<'a>(root: &'a Value, reference: &str) -> Option<&'a Value> {
    if !reference.starts_with("#/") {
        return None;
    }
    root.pointer(reference.strip_prefix('#')?)
}

fn checked_path(path: &str) -> Result<String, BuildError> {
    if !path.starts_with('/')
        || path.starts_with("//")
        || path
            .bytes()
            .any(|byte| byte.is_ascii_whitespace() || matches!(byte, b'?' | b'#'))
    {
        return Err(BuildError::InvalidPath);
    }
    Ok(normalize_path(path))
}

fn parameter_schema(location: Location, schema: &Schema) -> Result<Vec<Parameter>, BuildError> {
    let Some(schema) = schema.as_object() else {
        return Ok(Vec::new());
    };
    let Some(properties) = schema.get("properties").and_then(Value::as_object) else {
        return Ok(Vec::new());
    };
    let required = schema
        .get("required")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>();
    properties
        .iter()
        .map(|(name, property)| {
            Ok(Parameter {
                name: name.clone(),
                location,
                required: location == Location::Path || required.contains(&name.as_str()),
                schema: Schema::try_from(property.clone())
                    .map_err(|_| BuildError::InvalidSchema)?,
                description: property
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                example: None,
            })
        })
        .collect()
}

fn valid_status(code: &str) -> bool {
    code == "default"
        || code.len() == 3
            && (code
                .parse::<u16>()
                .is_ok_and(|number| (100..=599).contains(&number))
                || matches!(code.as_bytes(), [b'1'..=b'5', b'X', b'X']))
}

fn media(content_type: impl Into<String>, schema: Schema) -> BTreeMap<String, Media> {
    BTreeMap::from([(
        content_type.into(),
        Media {
            schema,
            example: None,
        },
    )])
}

pub struct HandlerOptions {
    pub pretty: bool,
    pub content_type: HeaderValue,
}

impl Default for HandlerOptions {
    fn default() -> Self {
        Self {
            pretty: false,
            content_type: HeaderValue::from_static("application/json; charset=utf-8"),
        }
    }
}

/// Serve a fixed document on the supplied path. GET and HEAD are supported.
pub fn router(path: &str, doc: &Document, options: HandlerOptions) -> Result<Router, BuildError> {
    let path = checked_path(path)?;
    if path.contains(['{', '}']) {
        return Err(BuildError::InvalidPath);
    }
    let raw = if options.pretty {
        serde_json::to_vec_pretty(doc)
    } else {
        serde_json::to_vec(doc)
    }
    .map_err(|_| BuildError::Encoding)?;
    let snapshot: Arc<_> = Arc::new((axum::body::Bytes::from(raw), options.content_type));
    Ok(Router::new().route(
        &path,
        any(move |method: Method| serve_document(method, snapshot.clone())),
    ))
}

async fn serve_document(
    method: Method,
    snapshot: Arc<(axum::body::Bytes, HeaderValue)>,
) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return (
            StatusCode::METHOD_NOT_ALLOWED,
            [(header::ALLOW, "GET, HEAD")],
            "Method Not Allowed",
        )
            .into_response();
    }
    let payload = if method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(snapshot.0.clone())
    };
    (
        [
            (header::CONTENT_TYPE, snapshot.1.clone()),
            (header::CONTENT_LENGTH, snapshot.0.len().into()),
        ],
        payload,
    )
        .into_response()
}
