use std::sync::Arc;

use async_trait::async_trait;
use http::{HeaderValue, Response, StatusCode, header};
use serde_json::{Value, json};

use super::{AnimationDocument, RenderOptions, RenderQueue, queue::Cancellation};

/// Optional preflight validation before a render job enters the queue.
#[async_trait]
pub trait AnimationValidator: Send + Sync {
    async fn validate(
        &self,
        document: &AnimationDocument,
        options: &RenderOptions,
    ) -> Result<(), String>;
}

/// Portable handlers for submission, status/download, and cancellation.
#[derive(Clone)]
pub struct AnimationHandlers {
    queue: RenderQueue,
    validator: Option<Arc<dyn AnimationValidator>>,
}

impl AnimationHandlers {
    pub fn new(queue: RenderQueue) -> Self {
        Self {
            queue,
            validator: None,
        }
    }

    pub fn with_validator(mut self, validator: Arc<dyn AnimationValidator>) -> Self {
        self.validator = Some(validator);
        self
    }

    /// Response for `POST /animation/render`.
    pub async fn submit(&self, body: &Value) -> Response<Vec<u8>> {
        let (document, options) = match parse(body) {
            Ok(parsed) => parsed,
            Err(message) => return error(StatusCode::BAD_REQUEST, message),
        };
        if let Some(validator) = &self.validator
            && let Err(message) = validator.validate(&document, &options).await
        {
            return error(StatusCode::BAD_REQUEST, &message);
        }
        let job = match self.queue.submit(document, options) {
            Ok(job) => job,
            Err(failure) => return error(StatusCode::BAD_REQUEST, &failure.to_string()),
        };
        let initial = job.initial();
        json_response(
            StatusCode::ACCEPTED,
            json!({
                "id": initial.id, "status": initial.status, "format": initial.format,
                "totalFrames":initial.total_frames
            }),
        )
    }

    /// Response for `GET /animation/render/:id`.
    pub fn status(&self, id: Option<&str>, download: Option<&str>) -> Response<Vec<u8>> {
        let Some(id) = id.filter(|value| !value.is_empty()) else {
            return error(StatusCode::BAD_REQUEST, "Missing job id");
        };
        let Some((snapshot, result)) = self.queue.response_state(id) else {
            return error(StatusCode::NOT_FOUND, "Job not found");
        };
        if download == Some("1")
            && let Some(result) = result
        {
            let name = if safe_filename_part(id) {
                id
            } else {
                "animation"
            };
            let extension = if safe_filename_part(result.extension) {
                result.extension
            } else {
                "bin"
            };
            let content_type = HeaderValue::from_str(result.content_type)
                .unwrap_or(HeaderValue::from_static("application/octet-stream"));
            return Response::builder()
                .header(header::CONTENT_TYPE, content_type)
                .header(header::CONTENT_LENGTH, result.buffer.len().to_string())
                .header(
                    header::CONTENT_DISPOSITION,
                    format!("attachment; filename=\"{name}.{extension}\""),
                )
                .body(result.buffer.clone())
                .expect("the download response uses valid headers");
        }
        json_response(StatusCode::OK, json!(snapshot))
    }

    /// Response for `DELETE /animation/render/:id`.
    pub fn cancel(&self, id: Option<&str>) -> Response<Vec<u8>> {
        let Some(id) = id.filter(|value| !value.is_empty()) else {
            return error(StatusCode::BAD_REQUEST, "Missing job id");
        };
        match self.queue.cancel_status(id) {
            Cancellation::Missing => error(StatusCode::NOT_FOUND, "Job not found"),
            Cancellation::Finished => error(StatusCode::CONFLICT, "Job already finished"),
            Cancellation::Cancelled => {
                json_response(StatusCode::OK, json!({"id":id,"status":"cancelled"}))
            }
        }
    }
}

fn safe_filename_part(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
}

fn json_response(code: StatusCode, value: Value) -> Response<Vec<u8>> {
    Response::builder()
        .status(code)
        .header(header::CONTENT_TYPE, "application/json")
        .body(value.to_string().into_bytes())
        .expect("the JSON response uses constant headers")
}

fn error(code: StatusCode, message: &str) -> Response<Vec<u8>> {
    json_response(code, json!({"error":message}))
}

fn parse(body: &Value) -> Result<(AnimationDocument, RenderOptions), &'static str> {
    if !(body.is_object() || body.is_array()) {
        return Err("Request body must be a JSON object");
    }
    let document = body
        .get("doc")
        .filter(|doc| !doc.is_null())
        .or_else(|| body.get("document"))
        .filter(|doc| doc.is_object() || doc.is_array())
        .ok_or("Request body must contain `doc` (the animation document)")?;
    let layers = document
        .get("layers")
        .and_then(Value::as_array)
        .ok_or("doc.layers must be an array")?;
    if !document.get("width").is_some_and(Value::is_number)
        || !document.get("height").is_some_and(Value::is_number)
    {
        return Err("doc.width and doc.height must be numbers");
    }
    if !document
        .get("duration")
        .and_then(Value::as_f64)
        .is_some_and(|duration| duration > 0.0)
    {
        return Err("doc.duration must be a positive number");
    }
    let options = body.get("options").filter(|options| options.is_object());
    if let Some(format) = options.and_then(|options| options.get("format"))
        && !matches!(format.as_str(), Some("lottie" | "mp4" | "gif"))
    {
        return Err("options.format must be one of: lottie, mp4, gif");
    }
    if !optional(document, "fps", Value::is_number)
        || !optional(document, "background", Value::is_string)
    {
        return Err("doc has invalid dimensions, duration, fps or background");
    }
    if !layers.iter().all(|layer| valid_layer_nullability(layer, 0)) {
        return Err("doc.layers contains a malformed animation layer");
    }
    let document = serde_json::from_value(document.clone())
        .map_err(|_| "doc.layers contains a malformed animation layer")?;
    let options = match options {
        None => RenderOptions::default(),
        Some(options) => {
            if ["resolution", "fps", "jobId"]
                .iter()
                .any(|name| options.get(name).is_some_and(Value::is_null))
            {
                return Err("options has an invalid resolution, fps or jobId");
            }
            serde_json::from_value(options.clone())
                .map_err(|_| "options has an invalid resolution, fps or jobId")?
        }
    };
    Ok((document, options))
}

fn optional(value: &Value, name: &str, predicate: fn(&Value) -> bool) -> bool {
    value.get(name).is_none_or(predicate)
}

fn valid_layer_nullability(layer: &Value, depth: usize) -> bool {
    if depth >= 64 || !layer.is_object() {
        return false;
    }
    if let Some(children) = layer.get("children")
        && !children.as_array().is_some_and(|children| {
            children
                .iter()
                .all(|child| valid_layer_nullability(child, depth + 1))
        })
    {
        return false;
    }
    layer.get("transform").is_none_or(|transform| {
        transform.is_object()
            && ["x", "y", "rotation", "scaleX", "scaleY", "opacity"]
                .iter()
                .all(|name| optional(transform, name, Value::is_number))
    })
}
