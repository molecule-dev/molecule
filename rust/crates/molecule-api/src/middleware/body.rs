//! Bounded JSON and form extraction with access to the bytes supplied to each parser.

use std::borrow::Cow;
use std::num::NonZeroUsize;
use std::sync::Arc;

use axum::body::{Body, Bytes, to_bytes};
use axum::extract::{FromRequest, Request, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::middleware::{Next, from_fn_with_state};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};

use crate::bond::{Category, MissingBond, Registry};
use crate::http::body_encoding::{Coding, DecodeError};
use crate::i18n::{TranslateOptions, translate};
use charset::{Charset, FormCharset};
use percent_encoding::percent_decode;

mod charset;

pub const BODY_PARSER: Category<BodyParser> = Category::new("middleware:body-parser");
pub const JSON_PARSER_FACTORY: Category<dyn JsonParserFactory> =
    Category::new("middleware:body-parser:json-factory");

/// Maximum size of a JSON request body, matching the TypeScript default.
pub const MAX_JSON_BYTES: usize = 2 * 1024 * 1024;
const MAX_FORM_FIELDS: usize = 100;
const MAX_FORM_FIELD_NAME_BYTES: usize = 100;
const MAX_FORM_FIELD_BYTES: usize = 1024 * 1024;
const MAX_FORM_WIRE_BYTES: usize = 3 * MAX_JSON_BYTES + 2 * MAX_FORM_FIELDS;
const MAX_COMPRESSION_OVERHEAD: usize = 64 * 1024;
// Bound decoder memory independently of the number of JSON bytes produced.
const JSON_ZSTD_MAX_WINDOW_LOG: u32 = 23;
const DEFAULT_JSON_ROUTE_LIMIT: usize = 100 * 1024;
const UTF8_BOM: &[u8] = b"\xef\xbb\xbf";

/// A deserialized JSON body and the exact bytes used to deserialize it.
pub struct JsonBody<T> {
    pub raw: Bytes,
    pub value: T,
}

/// A typed URL-encoded body. Each field uses JSON notation where applicable.
pub struct FormBody<T> {
    pub raw: Bytes,
    pub value: T,
}

/// Reasons a typed request body could not reach its handler.
#[derive(Debug)]
pub enum BodyRejection {
    UnsupportedMediaType,
    TooLarge,
    BadRequest,
    VerificationFailed,
    HonoJsonFailure,
    InvalidField { field: String, code: &'static str },
}

#[derive(Serialize)]
struct ValidationIssue {
    field: String,
    code: &'static str,
    message: &'static str,
}

impl IntoResponse for BodyRejection {
    fn into_response(self) -> Response {
        self.answer(None)
    }
}

impl BodyRejection {
    fn answer(self, bonds: Option<&Registry>) -> Response {
        let (status, key, fallback) = match self {
            Self::TooLarge => (
                StatusCode::PAYLOAD_TOO_LARGE,
                "middleware.error.payloadTooLarge",
                "The request is too large.",
            ),
            Self::UnsupportedMediaType => (
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "middleware.error.unsupportedMediaType",
                "Unsupported media type.",
            ),
            Self::BadRequest => (
                StatusCode::BAD_REQUEST,
                "middleware.error.badRequest",
                "Bad request.",
            ),
            Self::VerificationFailed => (
                StatusCode::FORBIDDEN,
                "middleware.error.forbidden",
                "Request body verification failed.",
            ),
            Self::HonoJsonFailure => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({"error": "Internal Server Error"})),
                )
                    .into_response();
            }
            Self::InvalidField { field, code } => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({
                        "error": "Validation failed",
                        "errors": [ValidationIssue { field, code, message: "Invalid request field" }]
                    })),
                )
                    .into_response();
            }
        };
        let message = bonds.map_or_else(
            || fallback.to_owned(),
            |bonds| {
                translate(
                    bonds,
                    key,
                    None,
                    TranslateOptions {
                        default_value: Some(fallback),
                        ..TranslateOptions::default()
                    },
                )
            },
        );
        (status, Json(json!({"error": message, "errorKey": key}))).into_response()
    }
}

#[derive(Clone, Debug)]
pub struct JsonOptions {
    pub limit: NonZeroUsize,
    pub strict: bool,
    /// MIME types that are parsed, such as `application/json` and `application/*+json`.
    pub media_types: Vec<String>,
}

impl Default for JsonOptions {
    fn default() -> Self {
        Self {
            limit: NonZeroUsize::new(MAX_JSON_BYTES).expect("nonzero default"),
            strict: true,
            media_types: vec!["application/json".to_owned()],
        }
    }
}

impl JsonOptions {
    fn route_defaults() -> Self {
        Self {
            limit: NonZeroUsize::new(DEFAULT_JSON_ROUTE_LIMIT).expect("nonzero route limit"),
            ..Self::default()
        }
    }
}

pub trait JsonParserFactory: Send + Sync {
    fn create(&self, options: JsonOptions) -> BodyParser;

    fn create_default(&self) -> BodyParser {
        self.create(JsonOptions::default())
    }
}

/// Resolve a route-specific JSON parser through the application's bonded factory.
pub fn create_json_parser(
    registry: &Registry,
    options: Option<JsonOptions>,
) -> Result<BodyParser, MissingBond> {
    let factory = registry.require(JSON_PARSER_FACTORY)?;
    Ok(match options {
        Some(options) => factory.create(options),
        None => factory.create_default(),
    })
}

pub struct AxumBodyParser;

impl JsonParserFactory for AxumBodyParser {
    fn create(&self, options: JsonOptions) -> BodyParser {
        BodyParser {
            json: options,
            forms: false,
            hono: false,
        }
    }

    fn create_default(&self) -> BodyParser {
        self.create(JsonOptions::route_defaults())
    }
}

/// The default parser handles JSON and URL-encoded fields and leaves multipart to the route.
#[derive(Clone, Debug)]
pub struct BodyParser {
    json: JsonOptions,
    forms: bool,
    hono: bool,
}

impl Default for BodyParser {
    fn default() -> Self {
        Self {
            json: JsonOptions::default(),
            forms: true,
            hono: false,
        }
    }
}

impl BodyParser {
    /// Use the Fetch/Hono bond's global parsing limits and error responses.
    pub fn hono() -> Self {
        Self {
            hono: true,
            ..Self::default()
        }
    }

    /// Configure the Fetch/Hono bond's route parser, which defaults to 100 KiB.
    pub fn hono_json(options: Option<JsonOptions>) -> Self {
        Self {
            json: options.unwrap_or_else(JsonOptions::route_defaults),
            forms: false,
            hono: true,
        }
    }

    pub fn mount<S: Clone + Send + Sync + 'static>(&self, routes: Router<S>) -> Router<S> {
        routes.layer(from_fn_with_state(Arc::new(self.clone()), parse_request))
    }
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum Format {
    Json,
    Form,
}

#[derive(Clone)]
pub struct ParsedBody {
    pub raw: Option<Bytes>,
    pub value: Value,
    format: Option<Format>,
    raw_text: Option<RawText>,
}

#[derive(Clone, Copy)]
enum RawText {
    Utf8,
    Utf16Le,
    FetchUtf8,
}

impl ParsedBody {
    /// The global JSON parser's decoded body for consumers of the legacy rawBody contract.
    pub fn raw_body_text(&self) -> Option<Cow<'_, str>> {
        let raw = self.raw.as_deref()?;
        let text = self.raw_text?;
        let raw = if matches!(text, RawText::FetchUtf8) {
            raw.strip_prefix(UTF8_BOM).unwrap_or(raw)
        } else {
            raw
        };
        (!raw.is_empty()).then(|| match text {
            RawText::Utf8 | RawText::FetchUtf8 => Charset::Utf8.decode(raw),
            RawText::Utf16Le => Charset::Utf16Le.decode(raw),
        })
    }
}

async fn parse_request(
    State(parser): State<Arc<BodyParser>>,
    request: Request,
    next: Next,
) -> Response {
    let bonds = request.extensions().get::<Arc<Registry>>().cloned();
    parse_request_body(&parser, request, next)
        .await
        .unwrap_or_else(|error| error.answer(bonds.as_deref()))
}

async fn parse_request_body(
    parser: &BodyParser,
    request: Request,
    next: Next,
) -> Result<Response, BodyRejection> {
    if parser.hono && request.extensions().get::<ParsedBody>().is_some() {
        return Ok(next.run(request).await);
    }
    let media = content_type(request.headers())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let declared = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok());
    let (form, multipart) = if parser.hono {
        (
            media == "application/x-www-form-urlencoded",
            media.starts_with("multipart/"),
        )
    } else {
        (is_url_encoded(declared), is_multipart_body(declared))
    };
    let format = if parser.forms && form {
        Some(Format::Form)
    } else if (!parser.forms || !multipart)
        && parser.json.media_types.iter().any(|pattern| {
            if parser.hono {
                matches_hono_media(&media, pattern)
            } else {
                matches_media(&media, pattern)
            }
        })
    {
        Some(Format::Json)
    } else {
        None
    };
    let (mut parts, body) = request.into_parts();
    let (body, parsed) = match format {
        Some(format) => {
            let charset = if !parser.hono && format == Format::Json {
                Charset::from_headers(&parts.headers)?
            } else {
                Charset::Utf8
            };
            let form_charset = if !parser.hono && format == Format::Form {
                FormCharset::from_headers(&parts.headers)?
            } else {
                FormCharset::Utf8
            };
            let coding = if parser.hono {
                None
            } else {
                request_coding(&parts.headers, format)?
            };
            let limit = if format == Format::Form && !parser.hono {
                MAX_FORM_WIRE_BYTES
            } else {
                parser.json.limit.get()
            };
            let parser_error = |error| {
                if parser.hono && format == Format::Json {
                    BodyRejection::HonoJsonFailure
                } else {
                    error
                }
            };
            if parser.hono
                && parts
                    .headers
                    .get(header::CONTENT_LENGTH)
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| value.parse::<u64>().ok())
                    .is_some_and(|size| size > limit as u64)
            {
                return Err(parser_error(BodyRejection::TooLarge));
            }
            let raw = if let Some(coding) = coding {
                let decoded = collect_compressed(body, coding, limit).await?;
                parts.headers.remove(header::CONTENT_ENCODING);
                parts.headers.remove(header::CONTENT_LENGTH);
                decoded
            } else {
                collect(body, limit).await.map_err(parser_error)?
            };
            let raw_text = if parser.forms && format == Format::Json && !raw.is_empty() {
                Some(match (parser.hono, charset) {
                    (true, _) => RawText::FetchUtf8,
                    (false, Charset::Utf8) => RawText::Utf8,
                    (false, Charset::Utf16Le) => RawText::Utf16Le,
                    _ => return Err(BodyRejection::VerificationFailed),
                })
            } else {
                None
            };
            let value = parser
                .parse_wire(format, &raw, charset, form_charset)
                .map_err(parser_error)?;
            (
                Body::from(raw.clone()),
                ParsedBody {
                    raw: Some(raw),
                    value,
                    format: Some(format),
                    raw_text,
                },
            )
        }
        None => (
            body,
            ParsedBody {
                raw: None,
                value: Value::Object(Map::new()),
                format: None,
                raw_text: None,
            },
        ),
    };
    parts.extensions.insert(parsed);
    Ok(next.run(Request::from_parts(parts, body)).await)
}

fn request_coding(headers: &HeaderMap, format: Format) -> Result<Option<Coding>, BodyRejection> {
    let mut values = headers.get_all(header::CONTENT_ENCODING).iter();
    let Some(value) = values.next() else {
        return Ok(None);
    };
    if values.next().is_some() {
        return Err(BodyRejection::UnsupportedMediaType);
    }
    let value = value
        .to_str()
        .map_err(|_| BodyRejection::UnsupportedMediaType)?;
    if value.is_empty() || value.eq_ignore_ascii_case("identity") {
        return Ok(None);
    }
    if format == Format::Form {
        return Err(BodyRejection::UnsupportedMediaType);
    }
    match value.to_ascii_lowercase().as_str() {
        "gzip" => Ok(Some(Coding::Gzip)),
        "deflate" => Ok(Some(Coding::Zlib)),
        "br" => Ok(Some(Coding::Brotli)),
        "zstd" => Ok(Some(Coding::Zstd {
            max_window_log: JSON_ZSTD_MAX_WINDOW_LOG,
        })),
        _ => Err(BodyRejection::UnsupportedMediaType),
    }
}

async fn collect_compressed(
    body: Body,
    coding: Coding,
    limit: usize,
) -> Result<Bytes, BodyRejection> {
    let encoded = collect(body, limit.saturating_add(MAX_COMPRESSION_OVERHEAD)).await?;
    let decoded = tokio::task::spawn_blocking(move || coding.decode(&encoded, limit))
        .await
        .map_err(|_| BodyRejection::BadRequest)?;
    match decoded {
        Ok(decoded) => Ok(Bytes::from(decoded)),
        Err(DecodeError::InvalidData) => Err(BodyRejection::BadRequest),
        Err(DecodeError::TooLarge) => Err(BodyRejection::TooLarge),
    }
}

impl BodyParser {
    fn parse_wire(
        &self,
        format: Format,
        raw: &[u8],
        charset: Charset,
        form_charset: FormCharset,
    ) -> Result<Value, BodyRejection> {
        if format == Format::Form {
            return if self.hono {
                let bytes = raw.strip_prefix(UTF8_BOM).unwrap_or(raw);
                hono_form_fields(String::from_utf8_lossy(bytes).as_bytes())
            } else {
                parse_form(raw, form_charset)
            };
        }
        let decoded = charset.decode(raw);
        let text = decoded.strip_prefix('\u{feff}').unwrap_or(&decoded);
        if text.is_empty() {
            return Ok(Value::Object(Map::new()));
        }
        let value: Value = serde_json::from_str(text).map_err(|_| BodyRejection::BadRequest)?;
        if self.json.strict && !value.is_object() && !value.is_array() {
            return Err(BodyRejection::BadRequest);
        }
        Ok(value)
    }
}

fn matches_hono_media(media: &str, pattern: &str) -> bool {
    let pattern = pattern.to_ascii_lowercase();
    let mut groups = pattern.split('/');
    let mut actual = media.split('/');
    match (groups.next(), groups.next(), actual.next(), actual.next()) {
        (Some(kind), Some(subtype), Some(actual_kind), Some(actual_subtype))
            if !kind.is_empty()
                && !subtype.is_empty()
                && !actual_kind.is_empty()
                && !actual_subtype.is_empty() =>
        {
            (kind == "*" || kind == actual_kind)
                && (subtype == "*"
                    || subtype == actual_subtype
                    || subtype.starts_with("*+") && actual_subtype.ends_with(&subtype[1..]))
        }
        _ => media == pattern,
    }
}

fn matches_media(media: &str, pattern: &str) -> bool {
    let Some((group, subtype)) = media.split_once('/') else {
        return false;
    };
    let pattern = pattern.trim();
    let (pattern_group, pattern_subtype) = match pattern.split_once('/') {
        Some(value) => value,
        None if pattern.eq_ignore_ascii_case("json") => ("application", "json"),
        None => return false,
    };
    let group_matches = pattern_group == "*" || group.eq_ignore_ascii_case(pattern_group);
    let subtype_matches = pattern_subtype == "*"
        || subtype.eq_ignore_ascii_case(pattern_subtype)
        || pattern_subtype.strip_prefix("*+").is_some_and(|suffix| {
            subtype
                .rsplit_once('+')
                .is_some_and(|(_, actual)| actual.eq_ignore_ascii_case(suffix))
        });
    group_matches && subtype_matches
}

fn extract_parsed<T: DeserializeOwned>(
    request: &mut Request,
    format: Format,
) -> Option<Result<(Bytes, T), BodyRejection>> {
    if request.extensions().get::<ParsedBody>()?.format != Some(format) {
        return None;
    }
    let parsed = request.extensions_mut().remove::<ParsedBody>()?;
    Some(
        serde_path_to_error::deserialize(parsed.value)
            .map(|value| (parsed.raw.unwrap_or_default(), value))
            .map_err(invalid_json),
    )
}

impl<S, T> FromRequest<S> for JsonBody<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = BodyRejection;

    async fn from_request(mut request: Request, _state: &S) -> Result<Self, Self::Rejection> {
        if let Some(parsed) = extract_parsed(&mut request, Format::Json) {
            return parsed.map(|(raw, value)| Self { raw, value });
        }
        let raw = request_body(request, "application/json", MAX_JSON_BYTES).await?;
        let mut deserializer = serde_json::Deserializer::from_slice(&raw);
        let value = serde_path_to_error::deserialize(&mut deserializer).map_err(invalid_json)?;
        deserializer.end().map_err(|_| BodyRejection::BadRequest)?;
        Ok(Self { raw, value })
    }
}

impl<S, T> FromRequest<S> for FormBody<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = BodyRejection;

    async fn from_request(mut request: Request, _state: &S) -> Result<Self, Self::Rejection> {
        if let Some(parsed) = extract_parsed(&mut request, Format::Form) {
            return parsed.map(|(raw, value)| Self { raw, value });
        }
        let raw = request_body(
            request,
            "application/x-www-form-urlencoded",
            MAX_FORM_WIRE_BYTES,
        )
        .await?;
        let fields = parse_form(&raw, FormCharset::Utf8)?;
        let value = serde_path_to_error::deserialize(fields).map_err(invalid_json)?;
        Ok(Self { raw, value })
    }
}

fn parse_form(raw: &[u8], charset: FormCharset) -> Result<Value, BodyRejection> {
    for (index, _) in raw.iter().enumerate().filter(|(_, byte)| **byte == b'%') {
        if !raw
            .get(index + 1..index + 3)
            .is_some_and(|escape| escape.iter().all(u8::is_ascii_hexdigit))
        {
            return Err(BodyRejection::BadRequest);
        }
    }
    let mut fields = Map::new();
    let mut total = 0;
    for (index, field) in raw
        .split(|&byte| byte == b'&')
        .filter(|field| !field.is_empty())
        .enumerate()
    {
        if index >= MAX_FORM_FIELDS {
            return Err(BodyRejection::TooLarge);
        }
        let (name, value) = field
            .iter()
            .position(|&byte| byte == b'=')
            .map_or((field, &[][..]), |separator| {
                (&field[..separator], &field[separator + 1..])
            });
        let name = decode_form_bytes(name);
        let value = decode_form_bytes(value);
        if name.len() > MAX_FORM_FIELD_NAME_BYTES || value.len() > MAX_FORM_FIELD_BYTES {
            return Err(BodyRejection::TooLarge);
        }
        let name = charset.decode(&name)?;
        let value = charset.decode(&value)?;
        total += name.len() + value.len();
        if total > MAX_JSON_BYTES {
            return Err(BodyRejection::TooLarge);
        }
        let value = serde_json::from_str(&value).unwrap_or(Value::String(value));
        fields.insert(name, value);
    }
    Ok(Value::Object(fields))
}

fn decode_form_bytes(field: &[u8]) -> Vec<u8> {
    if field.contains(&b'+') {
        let spaces: Vec<_> = field
            .iter()
            .copied()
            .map(|byte| if byte == b'+' { b' ' } else { byte })
            .collect();
        return percent_decode(&spaces).collect();
    }
    percent_decode(field).collect()
}

fn hono_form_fields(raw: &[u8]) -> Result<Value, BodyRejection> {
    let mut fields = Map::new();
    for (count, (name, value)) in url::form_urlencoded::parse(raw).enumerate() {
        if count >= MAX_FORM_FIELDS || value.len() > MAX_FORM_FIELD_BYTES {
            return Err(BodyRejection::TooLarge);
        }
        let value =
            serde_json::from_str(&value).unwrap_or_else(|_| Value::String(value.into_owned()));
        fields.insert(name.into_owned(), value);
    }
    Ok(Value::Object(fields))
}

fn content_type(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|content_type| content_type.split(';').next())
        .map(str::trim)
}

/// Whether the declared content type is a URL-encoded form.
pub fn is_url_encoded(content_type: Option<&str>) -> bool {
    let value = content_type.unwrap_or_default();
    let media = value
        .split_once(';')
        .map_or(value, |(media, _)| media.trim_end());
    media.eq_ignore_ascii_case("application/x-www-form-urlencoded")
}

/// Whether the declared content type belongs to the multipart family.
pub fn is_multipart_body(content_type: Option<&str>) -> bool {
    content_type
        .and_then(|value| value.as_bytes().get(..10))
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"multipart/"))
}

async fn request_body(
    request: Request,
    content_type: &str,
    limit: usize,
) -> Result<Bytes, BodyRejection> {
    if !self::content_type(request.headers())
        .is_some_and(|media| media.eq_ignore_ascii_case(content_type))
    {
        return Err(BodyRejection::UnsupportedMediaType);
    }
    collect(request.into_body(), limit).await
}

async fn collect(body: Body, limit: usize) -> Result<Bytes, BodyRejection> {
    to_bytes(body, limit).await.map_err(|error| {
        if std::error::Error::source(&error)
            .is_some_and(|source| source.is::<http_body_util::LengthLimitError>())
        {
            BodyRejection::TooLarge
        } else {
            BodyRejection::BadRequest
        }
    })
}

fn invalid_json(error: serde_path_to_error::Error<serde_json::Error>) -> BodyRejection {
    if error.inner().classify() == serde_json::error::Category::Data {
        BodyRejection::InvalidField {
            field: error
                .path()
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join("."),
            code: "invalid_type",
        }
    } else {
        BodyRejection::BadRequest
    }
}
