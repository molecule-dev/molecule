use std::sync::Arc;

use async_trait::async_trait;
use http::{HeaderValue, Response, StatusCode, header};
use serde_json::{Map, Value, json};

use crate::{CanvasDocument, Rasterizer, RenderError, RenderOptions, render_canvas_document_with};

#[async_trait]
pub trait Validator: Send + Sync {
    async fn validate(
        &self,
        document: &CanvasDocument,
        options: RenderOptions,
    ) -> Result<(), String>;
}

pub struct HandlerOptions {
    pub filename: String,
    pub validator: Option<Arc<dyn Validator>>,
    pub rasterizer: Option<Arc<dyn Rasterizer>>,
}

impl Default for HandlerOptions {
    fn default() -> Self {
        Self {
            filename: "canvas".to_owned(),
            validator: None,
            rasterizer: None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error)]
#[error("The canvas response filename contains invalid characters")]
pub struct InvalidFilename;

#[derive(Default)]
pub struct Handler(HandlerOptions);

impl Handler {
    pub fn new(options: HandlerOptions) -> Result<Self, InvalidFilename> {
        if options.filename.is_empty()
            || !options
                .filename
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
        {
            return Err(InvalidFilename);
        }
        Ok(Self(options))
    }

    pub async fn handle(&self, body: Value) -> Result<Response<Vec<u8>>, RenderError> {
        let (document, options) = match parse(body) {
            Ok(parsed) => parsed,
            Err(error) => return Ok(invalid(error)),
        };
        if let Some(validator) = &self.0.validator
            && let Err(reason) = validator.validate(&document, options).await
        {
            return Ok(invalid(&reason));
        }

        let result = render_canvas_document_with(&document, options, self.0.rasterizer.as_deref())?;
        let length = result.buffer.len();
        let disposition = format!(
            "attachment; filename=\"{}.{}\"",
            self.0.filename, result.extension
        );
        let mut response = Response::new(result.buffer);
        let headers = response.headers_mut();
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static(result.content_type),
        );
        headers.insert(header::CONTENT_LENGTH, HeaderValue::from(length));
        headers.insert(
            header::CONTENT_DISPOSITION,
            HeaderValue::from_str(&disposition).expect("valid attachment filename"),
        );
        Ok(response)
    }
}

fn parse(body: Value) -> Result<(CanvasDocument, RenderOptions), &'static str> {
    let Value::Object(mut body) = body else {
        return Err("Request body must be a JSON object");
    };
    let raw = body
        .remove("doc")
        .filter(|value| !value.is_null())
        .or_else(|| body.remove("document"))
        .ok_or("Request body must contain `doc` (the canvas document)")?;
    let doc = raw
        .as_object()
        .ok_or("Request body must contain `doc` (the canvas document)")?;
    let layers = doc
        .get("layers")
        .and_then(Value::as_array)
        .ok_or("doc.layers must be an array")?;
    if !["width", "height"]
        .iter()
        .all(|field| doc.get(*field).is_some_and(Value::is_number))
    {
        return Err("doc.width and doc.height must be numbers");
    }
    let Some(Value::Object(options)) = body.remove("options") else {
        return Err("options.format must be one of: png, svg, pdf");
    };
    if !options
        .get("format")
        .and_then(Value::as_str)
        .is_some_and(|format| matches!(format, "png" | "svg" | "pdf"))
    {
        return Err("options.format must be one of: png, svg, pdf");
    }
    if !doc.get("background").is_none_or(Value::is_string) {
        return Err("doc dimensions and background must be valid");
    }
    if !layers.iter().all(|layer| valid_wire_layer(layer, 0)) {
        return Err("doc.layers contains a malformed layer");
    }
    let document =
        serde_json::from_value(raw).map_err(|_| "doc.layers contains a malformed layer")?;
    let error = "options.width, options.height and options.dpi must be numbers";
    if !["width", "height", "dpi"]
        .iter()
        .all(|field| options.get(*field).is_none_or(Value::is_number))
    {
        return Err(error);
    }
    let options = serde_json::from_value(Value::Object(options)).map_err(|_| error)?;
    Ok((document, options))
}

fn valid_wire_layer(value: &Value, depth: usize) -> bool {
    let Some(record) = value.as_object().filter(|_| depth < 32) else {
        return false;
    };
    if !non_null(
        record,
        &["x", "y", "rotation", "scaleX", "scaleY", "opacity"],
    ) {
        return false;
    }
    match record.get("kind").and_then(Value::as_str) {
        Some("group") => record
            .get("children")
            .and_then(Value::as_array)
            .is_some_and(|children| {
                children
                    .iter()
                    .all(|child| valid_wire_layer(child, depth + 1))
            }),
        Some("image") => {
            !record.contains_key("buffer") && non_null(record, &["src", "data", "mimeType"])
        }
        Some("text") => non_null(
            record,
            &[
                "fill",
                "stroke",
                "strokeWidth",
                "fontFamily",
                "fontSize",
                "fontWeight",
                "italic",
                "align",
                "baseline",
            ],
        ),
        Some("rect") => non_null(record, &["fill", "stroke", "strokeWidth", "radius"]),
        Some("ellipse" | "line" | "path") => non_null(record, &["fill", "stroke", "strokeWidth"]),
        _ => false,
    }
}

fn non_null(record: &Map<String, Value>, names: &[&str]) -> bool {
    names
        .iter()
        .all(|name| record.get(*name).is_none_or(|value| !value.is_null()))
}

fn invalid(error: &str) -> Response<Vec<u8>> {
    let mut response = Response::new(json!({ "error": error }).to_string().into_bytes());
    *response.status_mut() = StatusCode::BAD_REQUEST;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    response
}
