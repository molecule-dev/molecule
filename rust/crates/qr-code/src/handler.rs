use std::sync::Arc;

use async_trait::async_trait;
use axum::{
    Router,
    body::Body,
    extract::{OriginalUri, State},
    routing::get,
};
use http::{HeaderValue, Response, StatusCode, header};
use molecule_api::middleware::validation::coerce_numeric_text;
use percent_encoding::percent_decode_str;
use serde_json::json;

use crate::{
    Correction, Encoding, Format, Options, Output, PNG_CONTENT_TYPE, QrError, SVG_CONTENT_TYPE,
    build_matrix_with_encoding, generate_with_encoding, render_svg_with_dimensions, svg_data_url,
};

#[async_trait]
pub trait Validator: Send + Sync {
    async fn validate(&self, value: &str) -> Result<(), String>;
}

pub struct HandlerOptions {
    pub max_size: u32,
    pub default_size: u32,
    pub default_format: Format,
    pub validator: Option<Arc<dyn Validator>>,
}

impl Default for HandlerOptions {
    fn default() -> Self {
        Self {
            max_size: 1024,
            default_size: 200,
            default_format: Format::Png,
            validator: None,
        }
    }
}

#[derive(Default)]
pub struct Handler {
    options: HandlerOptions,
    encoding: Encoding,
}

struct RequestOptions<'a> {
    render: Options<'a>,
    size: f64,
    margin: f64,
}

impl RequestOptions<'_> {
    fn generate(&self, value: &str, encoding: Encoding) -> Result<Output, QrError> {
        if self.render.format == Format::Png {
            return generate_with_encoding(value, &self.render, encoding);
        }
        let matrix = build_matrix_with_encoding(
            value,
            self.render.correction,
            self.render.margin,
            encoding,
        )?;
        let svg = render_svg_with_dimensions(&matrix, &self.render, self.size, self.margin)?;
        Ok(if self.render.format == Format::DataUrl {
            svg_data_url(svg)
        } else {
            Output::Svg(svg)
        })
    }
}

impl Handler {
    pub fn new(options: HandlerOptions) -> Self {
        Self {
            options,
            ..Self::default()
        }
    }

    pub fn with_encoding(mut self, encoding: Encoding) -> Self {
        self.encoding = encoding;
        self
    }

    pub fn into_router(self) -> Router {
        Router::new()
            .route("/qr", get(missing))
            .route("/qr/{value}", get(encode))
            .with_state(Arc::new(self))
    }

    pub async fn handle(&self, value: Option<&str>, query: &[(&str, &str)]) -> Response<Vec<u8>> {
        let Some(value) = value.filter(|value| !value.is_empty()) else {
            return bad_request("Missing path parameter `:value`.");
        };
        let decoded = decode(value);
        if let Some(validator) = &self.options.validator {
            if let Err(error) = validator.validate(&decoded).await {
                return bad_request(&error);
            }
        }
        let options = match self.options(query) {
            Ok(options) => options,
            Err(error) => return bad_request(&error),
        };
        let rendered = match options.generate(&decoded, self.encoding) {
            Ok(rendered) => rendered,
            Err(error) => return bad_request(&error.to_string()),
        };
        match rendered {
            Output::Svg(svg) => response(StatusCode::OK, SVG_CONTENT_TYPE, svg.into_bytes()),
            Output::Png(bytes) => {
                let length = bytes.len();
                let mut response = response(StatusCode::OK, PNG_CONTENT_TYPE, bytes);
                if let Ok(length) = HeaderValue::from_str(&length.to_string()) {
                    response
                        .headers_mut()
                        .insert(header::CONTENT_LENGTH, length);
                }
                response
            }
            Output::DataUrl(url) => response(
                StatusCode::OK,
                "text/plain; charset=utf-8",
                url.into_bytes(),
            ),
        }
    }

    fn options<'a>(&self, query: &[(&'a str, &'a str)]) -> Result<RequestOptions<'a>, String> {
        let first = |wanted: &str| {
            query
                .iter()
                .find_map(|(key, value)| (*key == wanted).then_some(*value))
        };
        let format = match first("format") {
            None => self.options.default_format,
            Some("svg") => Format::Svg,
            Some("png") => Format::Png,
            Some("dataUrl") => Format::DataUrl,
            Some(format) => {
                return Err(format!(
                    "format must be one of: svg, png, dataUrl (got \"{format}\")"
                ));
            }
        };
        let size =
            first("size").map_or_else(|| f64::from(self.options.default_size), coerce_numeric_text);
        if !size.is_finite() || size <= 0.0 || (format == Format::Png && size.fract() != 0.0) {
            return Err("size must be a positive number".to_owned());
        }
        let maximum = self.options.max_size.min(super::MAX_IMAGE_SIDE);
        if size > f64::from(maximum) {
            return Err(format!("size must be ≤ {maximum}"));
        }
        let correction = match first("errorCorrection") {
            None | Some("M") => Correction::Medium,
            Some("L") => Correction::Low,
            Some("Q") => Correction::Quartile,
            Some("H") => Correction::High,
            _ => return Err("errorCorrection must be one of: L, M, Q, H".to_owned()),
        };
        let margin = first("margin").map_or(2.0, coerce_numeric_text);
        if !margin.is_finite()
            || margin < 0.0
            || margin > f64::from(u32::MAX)
            || (format == Format::Png && margin.fract() != 0.0)
        {
            return Err("margin must be a non-negative number".to_owned());
        }
        Ok(RequestOptions {
            render: Options {
                format,
                size: size.ceil() as u32,
                correction,
                margin: margin.ceil() as u32,
                foreground: first("fgColor").unwrap_or("#000"),
                background: first("bgColor").unwrap_or("#fff"),
            },
            size,
            margin,
        })
    }
}

/// Configure the published QR route, including its legacy byte encoding.
pub fn router(options: HandlerOptions) -> Router {
    Handler::new(options)
        .with_encoding(Encoding::LegacyByteMode)
        .into_router()
}

async fn encode(
    State(handler): State<Arc<Handler>>,
    OriginalUri(uri): OriginalUri,
) -> Response<Body> {
    let value = uri.path().rsplit_once('/').map(|(_, value)| value);
    let fields: Vec<_> =
        url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes()).collect();
    let options: Vec<_> = fields
        .iter()
        .map(|(key, value)| (key.as_ref(), value.as_ref()))
        .collect();
    handler.handle(value, &options).await.map(Body::from)
}

async fn missing(State(handler): State<Arc<Handler>>) -> Response<Body> {
    handler.handle(None, &[]).await.map(Body::from)
}

fn decode(input: &str) -> std::borrow::Cow<'_, str> {
    let bytes = input.as_bytes();
    for (index, byte) in bytes.iter().enumerate() {
        if *byte == b'%'
            && !bytes
                .get(index + 1..=index + 2)
                .is_some_and(|value| value.iter().all(|byte| byte.is_ascii_hexdigit()))
        {
            return std::borrow::Cow::Borrowed(input);
        }
    }
    percent_decode_str(input)
        .decode_utf8()
        .unwrap_or(std::borrow::Cow::Borrowed(input))
}

fn bad_request(error: &str) -> Response<Vec<u8>> {
    response(
        StatusCode::BAD_REQUEST,
        "application/json; charset=utf-8",
        json!({"error":error}).to_string().into_bytes(),
    )
}

fn response(status: StatusCode, content_type: &'static str, body: Vec<u8>) -> Response<Vec<u8>> {
    let mut response = Response::new(body);
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    response
}
