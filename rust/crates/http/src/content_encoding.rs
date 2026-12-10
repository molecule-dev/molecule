use http::{HeaderMap, HeaderValue, header};
use molecule_api::http::{HttpError, body_encoding::Coding};

use crate::{MAX_RESPONSE, Result};

const MAX_ENCODINGS: usize = 5;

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
    if mode == Mode::Axios {
        let coding = match codings.as_slice() {
            ["gzip" | "x-gzip" | "compress" | "x-compress"] => "unzip",
            ["deflate"] => "deflate",
            ["br"] => "br",
            ["zstd"] => "zstd",
            _ => return Ok(encoded),
        };
        headers.remove(header::CONTENT_ENCODING);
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
    let coding = match encoding {
        "gzip" | "x-gzip" => Coding::Gzip,
        "unzip" if source.starts_with(&[0x1f, 0x8b]) => Coding::Gzip,
        "unzip" => Coding::Zlib,
        "deflate" if source.first().is_some_and(|byte| byte & 15 == 8) => Coding::Zlib,
        "deflate" => Coding::RawDeflate,
        "br" => Coding::Brotli,
        "zstd" => Coding::Zstd {
            max_window_log: MAX_RESPONSE.ilog2(),
        },
        _ => return Err(HttpError::InvalidResponse),
    };
    coding
        .decode(source, MAX_RESPONSE)
        .map_err(|_| HttpError::InvalidResponse)
}
