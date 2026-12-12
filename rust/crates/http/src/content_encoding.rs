use http::{HeaderMap, HeaderValue, header};
use molecule_api::http::{
    HttpError,
    body_encoding::{Coding, DecodeError},
};

use crate::{MAX_RESPONSE, Result};

pub use molecule_api::http::body_encoding::DecodeError as BodyDecodeError;

const MAX_ENCODINGS: usize = 5;

/// Decode a `Content-Encoding`-wrapped payload with a caller-specified maximum decoded size.
pub async fn decode_bounded(
    headers: &HeaderMap,
    encoded: Vec<u8>,
    limit: usize,
) -> std::result::Result<Vec<u8>, DecodeError> {
    if encoded.is_empty() || !headers.contains_key(header::CONTENT_ENCODING) {
        return Ok(encoded);
    }
    let encodings = headers
        .get_all(header::CONTENT_ENCODING)
        .iter()
        .map(|value| value.to_str().map_err(|_| DecodeError::InvalidData))
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let encodings = encodings.join(",").to_ascii_lowercase();
    let codings = encodings.split(',').map(str::trim).collect::<Vec<_>>();
    if codings.len() > MAX_ENCODINGS {
        return Err(DecodeError::InvalidData);
    }
    if !codings
        .iter()
        .all(|coding| matches!(*coding, "gzip" | "x-gzip" | "deflate" | "br" | "zstd"))
    {
        return Ok(encoded);
    }
    tokio::task::spawn_blocking(move || {
        encodings
            .split(',')
            .rev()
            .map(str::trim)
            .try_fold(encoded, |encoded, coding| {
                decode_one_bounded(coding, &encoded, limit)
            })
    })
    .await
    .map_err(|_| DecodeError::InvalidData)?
}

#[derive(Clone, Copy, Eq, PartialEq)]
pub(super) enum Mode {
    Raw,
    Fetch,
    Axios,
}

pub(super) fn advertise(mode: Mode, headers: &mut HeaderMap, https: bool) {
    if mode == Mode::Raw {
        return;
    }
    if mode == Mode::Fetch && headers.contains_key(header::RANGE) {
        headers.append(
            header::ACCEPT_ENCODING,
            HeaderValue::from_static("identity"),
        );
    } else {
        headers.entry(header::ACCEPT_ENCODING).or_insert_with(|| {
            HeaderValue::from_static(match mode {
                Mode::Axios => "gzip, compress, deflate, br",
                _ if https => "br, gzip, deflate",
                _ => "gzip, deflate",
            })
        });
    }
}

pub(super) async fn decode(
    mode: Mode,
    headers: &mut HeaderMap,
    encoded: Vec<u8>,
    without_entity: bool,
) -> Result<Vec<u8>> {
    if mode == Mode::Axios && without_entity {
        headers.remove(header::CONTENT_ENCODING);
    }
    if !headers.contains_key(header::CONTENT_ENCODING) {
        return Ok(encoded);
    }
    if encoded.is_empty() && mode != Mode::Axios {
        return Ok(encoded);
    }
    let encodings = headers
        .get_all(header::CONTENT_ENCODING)
        .iter()
        .map(|value| value.to_str().map_err(|_| HttpError::InvalidResponse))
        .collect::<Result<Vec<_>>>()?;
    let encodings = encodings.join(",").to_ascii_lowercase();
    let codings = encodings.split(',').map(str::trim).collect::<Vec<_>>();
    if mode == Mode::Axios {
        let coding = match codings.as_slice() {
            ["gzip" | "x-gzip" | "compress" | "x-compress"] => "unzip",
            ["deflate"] => "deflate",
            ["br"] => "br",
            ["zstd"] => "zstd",
            _ => return Ok(encoded),
        };
        headers.remove(header::CONTENT_ENCODING);
        if encoded.is_empty() {
            return Ok(encoded);
        }
        return tokio::task::spawn_blocking(move || decode_one(coding, &encoded))
            .await
            .map_err(|_| HttpError::InvalidResponse)?;
    }
    if codings.len() > MAX_ENCODINGS {
        return Err(HttpError::InvalidResponse);
    }
    if !codings
        .iter()
        .all(|coding| matches!(*coding, "gzip" | "x-gzip" | "deflate" | "br" | "zstd"))
    {
        return Ok(encoded);
    }
    tokio::task::spawn_blocking(move || {
        encodings
            .split(',')
            .rev()
            .map(str::trim)
            .try_fold(encoded, |encoded, coding| decode_one(coding, &encoded))
    })
    .await
    .map_err(|_| HttpError::InvalidResponse)?
}

fn decode_one(encoding: &str, source: &[u8]) -> Result<Vec<u8>> {
    decode_one_bounded(encoding, source, MAX_RESPONSE).map_err(|_| HttpError::InvalidResponse)
}

fn decode_one_bounded(
    encoding: &str,
    source: &[u8],
    limit: usize,
) -> std::result::Result<Vec<u8>, DecodeError> {
    let window_log = limit.clamp(1024, MAX_RESPONSE).ilog2();
    let coding = match encoding {
        "gzip" | "x-gzip" => Coding::Gzip,
        "unzip" if source.starts_with(&[0x1f, 0x8b]) => Coding::Gzip,
        "unzip" => Coding::Zlib,
        "deflate" if source.first().is_some_and(|byte| byte & 15 == 8) => Coding::Zlib,
        "deflate" => Coding::RawDeflate,
        "br" => Coding::Brotli,
        "zstd" => Coding::Zstd {
            max_window_log: window_log,
        },
        _ => return Err(DecodeError::InvalidData),
    };
    coding.decode(source, limit)
}
