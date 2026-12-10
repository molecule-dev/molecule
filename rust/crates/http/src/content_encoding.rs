use std::io::Read;

use flate2::read::{DeflateDecoder, MultiGzDecoder, ZlibDecoder};
use http::{HeaderMap, HeaderValue, header};
use molecule_api::http::HttpError;

use crate::{MAX_RESPONSE, Result};

const MAX_ENCODINGS: usize = 5;

pub(super) fn advertise(headers: &mut HeaderMap, https: bool) {
    if headers.contains_key(header::RANGE) {
        headers.append(
            header::ACCEPT_ENCODING,
            HeaderValue::from_static("identity"),
        );
    } else {
        headers.entry(header::ACCEPT_ENCODING).or_insert_with(|| {
            HeaderValue::from_static(if https {
                "br, gzip, deflate"
            } else {
                "gzip, deflate"
            })
        });
    }
}

pub(super) async fn decode(headers: &HeaderMap, encoded: Vec<u8>) -> Result<Vec<u8>> {
    if encoded.is_empty() || !headers.contains_key(header::CONTENT_ENCODING) {
        return Ok(encoded);
    }
    let encodings = headers
        .get_all(header::CONTENT_ENCODING)
        .iter()
        .map(|value| value.to_str().map_err(|_| HttpError::InvalidResponse))
        .collect::<Result<Vec<_>>>()?;
    let encodings = encodings.join(",").to_ascii_lowercase();
    let codings = encodings.split(',').map(str::trim).collect::<Vec<_>>();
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
    match encoding {
        "gzip" | "x-gzip" => limited(MultiGzDecoder::new(source)),
        "deflate" if source.first().is_some_and(|byte| byte & 15 == 8) => {
            limited(ZlibDecoder::new(source))
        }
        "deflate" => limited(DeflateDecoder::new(source)),
        "br" => limited(brotli_decompressor::Decompressor::new(source, 8192)),
        "zstd" => {
            let mut stream =
                zstd::stream::read::Decoder::new(source).map_err(|_| HttpError::InvalidResponse)?;
            // Limit the decoder's window independently of the resulting body size.
            stream
                .window_log_max(MAX_RESPONSE.ilog2())
                .map_err(|_| HttpError::InvalidResponse)?;
            limited(stream)
        }
        _ => Err(HttpError::InvalidResponse),
    }
}

fn limited(source: impl Read) -> Result<Vec<u8>> {
    let mut decoded = Vec::new();
    source
        .take(MAX_RESPONSE as u64 + 1)
        .read_to_end(&mut decoded)
        .map_err(|_| HttpError::InvalidResponse)?;
    if decoded.len() > MAX_RESPONSE {
        return Err(HttpError::InvalidResponse);
    }
    Ok(decoded)
}
