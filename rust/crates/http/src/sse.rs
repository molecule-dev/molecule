//! Bounded, incremental parsing of server-sent events.

use std::collections::VecDeque;

use molecule_api::http::HttpError;

use crate::{Incoming, transport_error};

const MAX_EVENT_BYTES: usize = 1024 * 1024;
const MAX_STREAM_BYTES: usize = 64 * 1024 * 1024;

/// A response event or an explicit keepalive comment.
#[derive(Debug, Eq, PartialEq)]
pub enum Frame {
    Data { event: Option<String>, data: String },
    KeepAlive,
}

/// Read a streamed HTTP response one SSE frame at a time.
pub struct Reader {
    response: Incoming,
    decoder: Decoder,
    frames: VecDeque<Frame>,
    received: usize,
    finished: bool,
}

impl Reader {
    pub fn new(response: Incoming) -> Self {
        Self {
            response,
            decoder: Decoder::default(),
            frames: VecDeque::new(),
            received: 0,
            finished: false,
        }
    }

    /// Return the next complete frame, with transport and malformed-event errors redacted.
    pub async fn next(&mut self) -> Result<Option<Frame>, HttpError> {
        while self.frames.is_empty() && !self.finished {
            match self.response.chunk().await.map_err(transport_error)? {
                Some(chunk) => {
                    if chunk.len() > MAX_STREAM_BYTES - self.received {
                        return Err(HttpError::InvalidResponse);
                    }
                    self.received += chunk.len();
                    self.decoder.push(&chunk, &mut self.frames)?;
                    if !chunk.is_empty() && self.frames.is_empty() {
                        self.frames.push_back(Frame::KeepAlive);
                    }
                }
                None => self.finished = true,
            }
        }
        Ok(self.frames.pop_front())
    }
}

#[derive(Default)]
struct Decoder {
    line: Vec<u8>,
    data: String,
    event: Option<String>,
    after_cr: bool,
    seen_line: bool,
}

impl Decoder {
    fn push(&mut self, bytes: &[u8], frames: &mut VecDeque<Frame>) -> Result<(), HttpError> {
        for &byte in bytes {
            if std::mem::take(&mut self.after_cr) && byte == b'\n' {
                continue;
            }
            if matches!(byte, b'\n' | b'\r') {
                self.after_cr = byte == b'\r';
                self.finish_line(frames)?;
                self.line.clear();
            } else {
                if self.line.len() >= MAX_EVENT_BYTES {
                    return Err(HttpError::InvalidResponse);
                }
                self.line.push(byte);
            }
        }
        Ok(())
    }

    fn finish_line(&mut self, frames: &mut VecDeque<Frame>) -> Result<(), HttpError> {
        let line = std::str::from_utf8(&self.line).map_err(|_| HttpError::InvalidResponse)?;
        let line = if std::mem::replace(&mut self.seen_line, true) {
            line
        } else {
            line.strip_prefix('\u{feff}').unwrap_or(line)
        };
        if line.is_empty() {
            if self.data.pop().is_some() {
                frames.push_back(Frame::Data {
                    event: self.event.take(),
                    data: std::mem::take(&mut self.data),
                });
            } else {
                self.event = None;
            }
            return Ok(());
        }
        if line.starts_with(':') {
            frames.push_back(Frame::KeepAlive);
            return Ok(());
        }
        let (field, value) = line.split_once(':').unwrap_or((line, ""));
        let value = value.strip_prefix(' ').unwrap_or(value);
        match field {
            "data" => {
                if value.len() >= MAX_EVENT_BYTES - self.data.len() {
                    return Err(HttpError::InvalidResponse);
                }
                self.data.push_str(value);
                self.data.push('\n');
            }
            "event" => self.event = (!value.is_empty()).then(|| value.to_owned()),
            _ => {}
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sse_handles_fragmented_utf8_crlf_and_multiline_frames() {
        let mut decoder = Decoder::default();
        let mut frames = VecDeque::new();
        let input = "\u{feff}: ping\r\nevent: update\r\ndata: {\"data\":\r\ndata: \"🦀\"}\r\n\r\ndata: [DONE]\n\n";
        for byte in input.as_bytes() {
            decoder.push(&[*byte], &mut frames).unwrap();
        }
        assert_eq!(
            frames,
            [
                Frame::KeepAlive,
                Frame::Data {
                    event: Some("update".to_owned()),
                    data: "{\"data\":\n\"🦀\"}".to_owned()
                },
                Frame::Data {
                    event: None,
                    data: "[DONE]".to_owned()
                },
            ]
        );
    }

    #[test]
    fn sse_rejects_malformed_utf8_and_unbounded_events() {
        let mut decoder = Decoder::default();
        let mut frames = VecDeque::new();
        assert_eq!(
            decoder.push(b"data: \xff\n", &mut frames),
            Err(HttpError::InvalidResponse)
        );
        let mut decoder = Decoder::default();
        assert_eq!(
            decoder.push(&vec![b'a'; MAX_EVENT_BYTES + 1], &mut frames),
            Err(HttpError::InvalidResponse)
        );
        assert!(frames.is_empty());
    }
}
