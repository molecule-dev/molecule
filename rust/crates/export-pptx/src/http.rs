//! Axum presenter export endpoint.

use std::sync::Arc;

use async_trait::async_trait;
use axum::{
    Json, Router,
    body::Bytes,
    extract::State,
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use serde_json::{Value, json};
use tokio::sync::Semaphore;

use crate::{CONTENT_TYPE, Deck, Element, Error, ImageResolver, Options, Slide, export_pptx};

const UNRESOLVED: &str = "Image elements must carry their bytes (`data`). This handler does not read a `src` path or URL.";

#[async_trait]
pub trait Validator: Send + Sync {
    async fn check(&self, deck: &Deck, filename: Option<&str>) -> Result<(), String>;
}

#[derive(Clone)]
pub struct ExportRoute {
    resolver: Option<Arc<dyn ImageResolver>>,
    validator: Option<Arc<dyn Validator>>,
    slots: Arc<Semaphore>,
}

impl Default for ExportRoute {
    fn default() -> Self {
        Self {
            resolver: None,
            validator: None,
            slots: Arc::new(Semaphore::new(2)),
        }
    }
}

impl ExportRoute {
    pub fn with_image_resolver(mut self, resolver: Arc<dyn ImageResolver>) -> Self {
        self.resolver = Some(resolver);
        self
    }

    pub fn with_validator(mut self, validator: Arc<dyn Validator>) -> Self {
        self.validator = Some(validator);
        self
    }

    pub fn router(self) -> Router {
        Router::new()
            .route("/export/pptx", post(export))
            .with_state(self)
    }
}

async fn export(State(route): State<ExportRoute>, body: Bytes) -> Response {
    let Ok(body) = serde_json::from_slice(&body) else {
        return bad("Request body must be a JSON object");
    };
    let (deck, name) = match parse(body) {
        Ok(parsed) => parsed,
        Err(reason) => return bad(reason),
    };
    if route.resolver.is_none()
        && deck
            .slides
            .iter()
            .flat_map(|slide| &slide.elements)
            .any(|element| matches!(element,Element::Image { image,.. } if image.src.is_some()))
    {
        return bad(UNRESOLVED);
    }
    if let Some(validator) = &route.validator {
        if let Err(reason) = validator.check(&deck, name.as_deref()).await {
            return bad(&reason);
        }
    }
    let Ok(permit) = route.slots.acquire_owned().await else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let handle = tokio::runtime::Handle::current();
    let exported = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        handle.block_on(export_pptx(
            &deck,
            Options {
                filename: name.as_deref(),
                resolver: route.resolver.as_deref(),
            },
        ))
    })
    .await;
    let result = match exported {
        Ok(Ok(result)) => result,
        Ok(Err(Error::Package)) | Err(_) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({"error":"PowerPoint export failed"})),
            )
                .into_response();
        }
        Ok(Err(error)) => return bad(&error.to_string()),
    };
    let filename = format!(
        "attachment; filename=\"{}\"",
        encode_filename(&result.filename)
    );
    let Ok(disposition) = HeaderValue::from_str(&filename) else {
        return bad("Invalid presentation filename");
    };
    let length = result.buffer.len().to_string();
    (
        [
            (header::CONTENT_TYPE, HeaderValue::from_static(CONTENT_TYPE)),
            (header::CONTENT_DISPOSITION, disposition),
            (
                header::CONTENT_LENGTH,
                HeaderValue::from_str(&length).expect("numeric length"),
            ),
        ],
        result.buffer,
    )
        .into_response()
}

fn bad(error: &str) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({"error":error}))).into_response()
}

fn encode_filename(filename: &str) -> String {
    let mut out = String::with_capacity(filename.len());
    for byte in filename.bytes() {
        match byte {
            b'"' | b'\\' => {
                out.push('\\');
                out.push(byte as char);
            }
            0x20..=0x7e => out.push(byte as char),
            _ => {
                use std::fmt::Write;
                let _ = write!(out, "%{byte:02X}");
            }
        }
    }
    out
}

fn parse(value: Value) -> Result<(Deck, Option<String>), &'static str> {
    let Value::Object(mut request) = value else {
        return Err("Request body must be a JSON object");
    };
    let envelope = request.get("deck").is_some_and(Value::is_object);
    let (mut document, options) = if envelope {
        let Value::Object(deck) = request.remove("deck").expect("envelope contains a deck") else {
            return Err("Request body must be a JSON object");
        };
        (deck, request.remove("options"))
    } else {
        (request, None)
    };
    let Some(Value::Array(slides)) = document.remove("slides") else {
        return Err(if envelope {
            "deck.slides must be an array"
        } else {
            "Request body must contain `slides` (or `deck.slides`)"
        });
    };
    let mut parsed = Vec::with_capacity(slides.len());
    for slide in slides {
        let Value::Object(mut slide) = slide else {
            return Err("deck.slides contains a malformed slide");
        };
        slide
            .entry("elements")
            .or_insert_with(|| Value::Array(Vec::new()));
        parsed.push(
            serde_json::from_value::<Slide>(Value::Object(slide))
                .map_err(|_| "deck.slides contains a malformed slide or element")?,
        );
    }
    let mut metadata = |field| {
        document
            .remove(field)
            .map(|value| {
                value
                    .as_str()
                    .map(str::to_owned)
                    .ok_or("deck metadata must be strings")
            })
            .transpose()
    };
    let filename = options
        .as_ref()
        .and_then(|options| options.get("filename"))
        .map(|filename| {
            filename
                .as_str()
                .map(str::to_owned)
                .ok_or("options.filename must be a string")
        })
        .transpose()?;
    Ok((
        Deck {
            title: metadata("title")?,
            author: metadata("author")?,
            subject: metadata("subject")?,
            company: metadata("company")?,
            slides: parsed,
        },
        filename,
    ))
}
