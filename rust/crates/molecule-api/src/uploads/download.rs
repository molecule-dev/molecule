use axum::body::Body;
use axum::http::{HeaderValue, header};
use axum::response::Response;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use tokio_util::io::ReaderStream;

use super::{FileStream, base_upload_type};

pub const INLINE_UPLOAD_TYPES: &[&str] = &[
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/avif",
    "text/plain",
];

const MAX_FILENAME_UNITS: usize = 200;
const COMPONENT_ENCODING: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

#[derive(Clone, Copy, Debug, Default)]
pub struct SendUploadOptions<'a> {
    pub filename: Option<&'a str>,
    pub inline: bool,
    pub mime_type: Option<&'a str>,
    pub size: Option<u64>,
}

pub fn is_inline_upload_type(mime_type: &str) -> bool {
    inline_base_type(&base_upload_type(mime_type))
}

/// Stream a stored file with headers that constrain how a browser can open it.
pub fn send_upload(stream: FileStream, options: SendUploadOptions<'_>) -> Response {
    let inline = options
        .mime_type
        .filter(|_| options.inline)
        .map(base_upload_type)
        .filter(|mime_type| inline_base_type(mime_type));
    let kind = if inline.is_some() {
        "inline"
    } else {
        "attachment"
    };
    let mime_type = inline.as_deref().unwrap_or("application/octet-stream");
    let mut response = Response::new(Body::from_stream(ReaderStream::new(stream)));
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(mime_type).expect("validated upload MIME type"),
    );
    headers.insert(
        header::CONTENT_DISPOSITION,
        disposition(kind, options.filename),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("sandbox; default-src 'none'"),
    );
    if let Some(size) = options.size {
        headers.insert(header::CONTENT_LENGTH, HeaderValue::from(size));
    }
    response
}

fn inline_base_type(mime_type: &str) -> bool {
    INLINE_UPLOAD_TYPES.contains(&mime_type)
        || mime_type.split_once('/').is_some_and(|(family, subtype)| {
            matches!(family, "audio" | "video")
                && !subtype.is_empty()
                && subtype.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'+' | b'-')
                })
        })
}

fn disposition(kind: &'static str, filename: Option<&str>) -> HeaderValue {
    let Some(filename) = filename.filter(|name| !name.is_empty()) else {
        return HeaderValue::from_static(kind);
    };
    let units: Vec<_> = filename.encode_utf16().take(MAX_FILENAME_UNITS).collect();
    let name = String::from_utf16_lossy(&units);
    let ascii: String = units
        .into_iter()
        .map(|unit| match unit {
            0x20..=0x7e if !matches!(unit, 0x22 | 0x25 | 0x5c) => char::from(unit as u8),
            _ => '_',
        })
        .collect();
    let encoded = utf8_percent_encode(&name, COMPONENT_ENCODING);
    HeaderValue::from_str(&format!(
        "{kind}; filename=\"{ascii}\"; filename*=UTF-8''{encoded}"
    ))
    .expect("encoded upload filename")
}
