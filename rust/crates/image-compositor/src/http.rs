//! Axum integration for the framework-neutral compositing route.

use std::sync::Arc;

use axum::{
    Json, Router,
    body::Bytes,
    extract::State,
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use futures_util::future::BoxFuture;
use molecule_api::bond::Registry;
use serde_json::{Map, Value, json};

use crate::{Document, Error, Format, Layer, Options, composite_with_bonds};

pub type Validator = Arc<
    dyn for<'a> Fn(&'a Document, &'a Options) -> BoxFuture<'a, Result<(), String>> + Send + Sync,
>;

#[derive(Clone)]
pub struct CompositeRoute {
    bonds: Arc<Registry>,
    filename: String,
    validator: Option<Validator>,
}

impl CompositeRoute {
    pub fn new(bonds: Arc<Registry>) -> Self {
        Self {
            bonds,
            filename: "composite".into(),
            validator: None,
        }
    }

    pub fn with_filename(mut self, filename: &str) -> Result<Self, Error> {
        if filename.is_empty()
            || filename.len() > 128
            || !filename.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b' ' | b'-' | b'_' | b'.')
            })
        {
            return Err(Error::InvalidLayer);
        }
        self.filename = filename.into();
        Ok(self)
    }

    pub fn with_validator(mut self, validator: Validator) -> Self {
        self.validator = Some(validator);
        self
    }

    pub fn router(self) -> Router {
        Router::new()
            .route("/image/composite", post(render))
            .with_state(self)
    }
}

pub const fn content_type(format: Format) -> &'static str {
    match format {
        Format::Png => "image/png",
        Format::Jpeg => "image/jpeg",
        Format::Webp => "image/webp",
    }
}

pub const fn extension(format: Format) -> &'static str {
    match format {
        Format::Png => "png",
        Format::Jpeg => "jpg",
        Format::Webp => "webp",
    }
}

async fn render(State(route): State<CompositeRoute>, body: Bytes) -> Response {
    let Ok(body) = serde_json::from_slice(&body) else {
        return invalid("Request body must be a JSON object");
    };
    let (document, options) = match request(body) {
        Ok(parsed) => parsed,
        Err(error) => return invalid(error),
    };
    if let Some(validator) = route.validator {
        if let Err(error) = validator(&document, &options).await {
            return invalid(&error);
        }
    }
    let result =
        tokio::task::spawn_blocking(move || composite_with_bonds(&document, options, &route.bonds))
            .await;
    let bytes = match result {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(error)) => return invalid(&error.to_string()),
        Err(_) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({"error":"Image composition failed"})),
            )
                .into_response();
        }
    };
    let disposition = format!(
        "attachment; filename=\"{}.{}\"",
        route.filename,
        extension(options.format)
    );
    let Ok(disposition) = HeaderValue::from_str(&disposition) else {
        return invalid("Invalid image filename");
    };
    let length = bytes.len().to_string();
    (
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static(content_type(options.format)),
            ),
            (header::CONTENT_DISPOSITION, disposition),
            (
                header::CONTENT_LENGTH,
                HeaderValue::from_str(&length).expect("numeric content length"),
            ),
        ],
        bytes,
    )
        .into_response()
}

fn invalid(reason: &str) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({"error":reason}))).into_response()
}

fn request(body: Value) -> Result<(Document, Options), &'static str> {
    let Value::Object(mut body) = body else {
        return Err("Request body must be a JSON object");
    };
    let document = body
        .remove("doc")
        .filter(|value| !value.is_null())
        .or_else(|| body.remove("document"));
    let Some(Value::Object(mut document)) = document else {
        return Err("Request body must contain `doc` (the layered-image document)");
    };
    let Some(Value::Array(layers)) = document.remove("layers") else {
        return Err("doc.layers must be an array");
    };
    if !["width", "height"]
        .iter()
        .all(|key| document.get(*key).is_some_and(Value::is_number))
    {
        return Err("doc.width and doc.height must be numbers");
    }
    let options = body
        .remove("options")
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();
    if options
        .get("format")
        .is_some_and(|value| !matches!(value.as_str(), Some("png" | "jpeg" | "webp")))
    {
        return Err("options.format must be one of: png, jpeg, webp");
    }

    let dimensions = |name| {
        document
            .get(name)
            .and_then(Value::as_u64)
            .and_then(|value| u32::try_from(value).ok())
    };
    let (Some(width), Some(height)) = (dimensions("width"), dimensions("height")) else {
        return Err("doc has invalid dimensions or background");
    };
    let background = document
        .remove("background")
        .map(|value| {
            value
                .as_str()
                .map(str::to_owned)
                .ok_or("doc has invalid dimensions or background")
        })
        .transpose()?;
    let layers = layers
        .into_iter()
        .map(layer)
        .collect::<Option<Vec<_>>>()
        .ok_or("doc.layers contains a malformed layer")?;
    let options = serde_json::from_value(Value::Object(options))
        .map_err(|_| "options has an invalid quality or resize")?;
    Ok((
        Document {
            width,
            height,
            background,
            layers,
        },
        options,
    ))
}

fn layer(value: Value) -> Option<Layer> {
    let Value::Object(mut layer) = value else {
        return None;
    };
    if layer.get("kind").and_then(Value::as_str) == Some("image") {
        buffer(&mut layer, "src")?;
    }
    if let Some(value) = layer.get_mut("mask") {
        buffer(value.as_object_mut()?, "data")?;
    }
    serde_json::from_value(Value::Object(layer)).ok()
}

fn buffer(object: &mut Map<String, Value>, key: &str) -> Option<()> {
    let Value::Object(mut value) = object.remove(key)? else {
        return None;
    };
    if value.remove("type")?.as_str() != Some("Buffer") {
        return None;
    }
    let data = value.remove("data")?;
    if !data.is_array() {
        return None;
    }
    object.insert(key.into(), data);
    Some(())
}
