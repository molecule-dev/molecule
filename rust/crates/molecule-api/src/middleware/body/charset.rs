use std::borrow::Cow;

use axum::http::{HeaderMap, header};
use base64::{Engine as _, engine::general_purpose::STANDARD};

use super::BodyRejection;

#[derive(Clone, Copy)]
pub(super) enum Charset {
    Utf8,
    Utf16Le,
    Utf16Be,
    Utf16,
    Utf32Le,
    Utf32Be,
    Utf32,
}

impl Charset {
    pub(super) fn from_headers(headers: &HeaderMap) -> Result<Self, BodyRejection> {
        let media = headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<mime::Mime>().ok());
        match media.as_ref().and_then(charset_name).as_deref() {
            None | Some("utf-8") => Ok(Self::Utf8),
            Some("utf-16le") => Ok(Self::Utf16Le),
            Some("utf-16be") => Ok(Self::Utf16Be),
            Some("utf-16") => Ok(Self::Utf16),
            Some("utf-32le") => Ok(Self::Utf32Le),
            Some("utf-32be") => Ok(Self::Utf32Be),
            Some("utf-32") => Ok(Self::Utf32),
            _ => Err(BodyRejection::UnsupportedMediaType),
        }
    }

    pub(super) fn decode(self, bytes: &[u8]) -> Cow<'_, str> {
        match self {
            Self::Utf8 => String::from_utf8_lossy(bytes),
            Self::Utf16Le => Cow::Owned(decode_utf16(bytes, u16::from_le_bytes)),
            Self::Utf16Be => Cow::Owned(decode_utf16(bytes, u16::from_be_bytes)),
            Self::Utf16 if matches!(bytes, [0xfe, 0xff, ..] | [0, ..]) => {
                Self::Utf16Be.decode(bytes)
            }
            Self::Utf16 => Self::Utf16Le.decode(bytes),
            Self::Utf32Le => Cow::Owned(decode_utf32(bytes, u32::from_le_bytes)),
            Self::Utf32Be => Cow::Owned(decode_utf32(bytes, u32::from_be_bytes)),
            Self::Utf32 if matches!(bytes, [0, 0, ..]) => Self::Utf32Be.decode(bytes),
            Self::Utf32 => Self::Utf32Le.decode(bytes),
        }
    }
}

#[derive(Clone, Copy)]
pub(super) enum FormCharset {
    Utf8,
    Utf16Le,
    Latin1,
    Base64,
    Web(Option<&'static encoding_rs::Encoding>),
}

impl FormCharset {
    pub(super) fn from_headers(headers: &HeaderMap) -> Result<Self, BodyRejection> {
        let media = headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<mime::Mime>().ok())
            .ok_or(BodyRejection::BadRequest)?;
        let charset = charset_name(&media);
        Ok(match charset.as_deref() {
            None | Some("utf-8" | "utf8") => Self::Utf8,
            Some("utf16le" | "utf-16le" | "ucs2" | "ucs-2") => Self::Utf16Le,
            Some(
                "latin1" | "ascii" | "us-ascii" | "iso-8859-1" | "iso8859-1" | "iso88591"
                | "iso_8859-1" | "windows-1252" | "iso_8859-1:1987" | "cp1252" | "x-cp1252",
            ) => Self::Latin1,
            Some("base64") => Self::Base64,
            Some(other) => Self::Web(encoding_rs::Encoding::for_label(other.as_bytes())),
        })
    }

    pub(super) fn decode(self, bytes: &[u8]) -> Result<String, BodyRejection> {
        if bytes.is_empty() {
            return Ok(String::new());
        }
        match self {
            Self::Utf8 => Ok(Charset::Utf8.decode(bytes).into_owned()),
            Self::Utf16Le => Ok(Charset::Utf16Le.decode(bytes).into_owned()),
            Self::Latin1 => Ok(bytes.iter().copied().map(char::from).collect()),
            Self::Base64 => Ok(STANDARD.encode(bytes)),
            Self::Web(Some(encoding)) => Ok(encoding.decode(bytes).0.into_owned()),
            Self::Web(None) => Err(BodyRejection::BadRequest),
        }
    }
}

fn charset_name(media: &mime::Mime) -> Option<String> {
    media
        .get_param(mime::CHARSET)
        .map(|charset| charset.as_str().to_ascii_lowercase())
}

fn decode_utf16(bytes: &[u8], read: fn([u8; 2]) -> u16) -> String {
    char::decode_utf16(
        bytes
            .chunks_exact(2)
            .map(|bytes| read([bytes[0], bytes[1]])),
    )
    .map(|character| character.unwrap_or(char::REPLACEMENT_CHARACTER))
    .collect()
}

fn decode_utf32(bytes: &[u8], read: fn([u8; 4]) -> u32) -> String {
    bytes
        .chunks_exact(4)
        .map(|bytes| {
            char::from_u32(read([bytes[0], bytes[1], bytes[2], bytes[3]]))
                .unwrap_or(char::REPLACEMENT_CHARACTER)
        })
        .collect()
}
