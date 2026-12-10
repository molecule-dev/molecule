//! Shared bounded decoding for HTTP request and response bodies.

use std::io::Read;

use flate2::read::{DeflateDecoder, MultiGzDecoder, ZlibDecoder};

#[derive(Clone, Copy)]
pub enum Coding {
    Gzip,
    Zlib,
    RawDeflate,
    Brotli,
    Zstd { max_window_log: u32 },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DecodeError {
    InvalidData,
    TooLarge,
}

impl Coding {
    pub fn decode(self, source: &[u8], limit: usize) -> Result<Vec<u8>, DecodeError> {
        match self {
            Self::Gzip => read_limited(MultiGzDecoder::new(source), limit),
            Self::Zlib => read_limited(ZlibDecoder::new(source), limit),
            Self::RawDeflate => read_limited(DeflateDecoder::new(source), limit),
            Self::Brotli => {
                read_limited(brotli_decompressor::Decompressor::new(source, 8192), limit)
            }
            Self::Zstd { max_window_log } => {
                let mut stream = zstd::stream::read::Decoder::new(source)
                    .map_err(|_| DecodeError::InvalidData)?;
                stream
                    .window_log_max(max_window_log)
                    .map_err(|_| DecodeError::InvalidData)?;
                read_limited(stream, limit)
            }
        }
    }
}

/// Read up to a caller's limit and detect an additional decoded byte.
fn read_limited(reader: impl Read, limit: usize) -> Result<Vec<u8>, DecodeError> {
    let mut decoded = Vec::new();
    reader
        .take(u64::try_from(limit).unwrap_or(u64::MAX).saturating_add(1))
        .read_to_end(&mut decoded)
        .map_err(|_| DecodeError::InvalidData)?;
    if decoded.len() > limit {
        return Err(DecodeError::TooLarge);
    }
    Ok(decoded)
}
