use std::{
    collections::BTreeMap,
    future::Future,
    pin::Pin,
    sync::Arc,
    time::{Duration, Instant},
};

use http::{HeaderValue, Response, StatusCode, header};
use tokio::sync::Mutex;

use crate::{Feed, FeedError, Format, serialize_feed};

type LoadFuture = Pin<Box<dyn Future<Output = Result<Feed, FeedError>> + Send>>;
type ErrorReporter = dyn Fn(&FeedError) + Send + Sync;

pub struct FeedHandlerOptions {
    pub cache_ttl: Duration,
    pub extensions: BTreeMap<String, Format>,
    pub on_error: Option<Arc<ErrorReporter>>,
}

impl Default for FeedHandlerOptions {
    fn default() -> Self {
        Self {
            cache_ttl: Duration::from_secs(60),
            extensions: BTreeMap::new(),
            on_error: None,
        }
    }
}

pub struct FeedHandler {
    load: Box<dyn Fn() -> LoadFuture + Send + Sync>,
    options: FeedHandlerOptions,
    cache: [Mutex<Option<Entry>>; 3],
}

struct Entry {
    body: String,
    generated: Instant,
    etag: String,
}

impl FeedHandler {
    pub fn new<F>(load: impl Fn() -> F + Send + Sync + 'static, options: FeedHandlerOptions) -> Self
    where
        F: Future<Output = Result<Feed, FeedError>> + Send + 'static,
    {
        Self {
            load: Box::new(move || Box::pin(load())),
            options,
            cache: std::array::from_fn(|_| Mutex::new(None)),
        }
    }

    pub async fn handle(&self, extension: &str, if_none_match: Option<&str>) -> Response<String> {
        let extension = extension.to_ascii_lowercase();
        let format =
            self.options
                .extensions
                .get(&extension)
                .copied()
                .or(match extension.as_str() {
                    "rss" => Some(Format::Rss),
                    "atom" => Some(Format::Atom),
                    "json" => Some(Format::JsonFeed),
                    _ => None,
                });
        let Some(format) = format else {
            return empty(StatusCode::NOT_FOUND);
        };
        let ttl = self.options.cache_ttl;
        if ttl.is_zero() {
            return match self.load(format).await {
                Ok(entry) => respond(format, &entry, if_none_match, ttl),
                Err(error) => self.error(&error),
            };
        }
        let slot = match format {
            Format::Rss => 0,
            Format::Atom => 1,
            Format::JsonFeed => 2,
        };
        let mut cache = self.cache[slot].lock().await;
        if let Some(entry) = cache
            .as_ref()
            .filter(|entry| entry.generated.elapsed() <= ttl)
        {
            return respond(format, entry, if_none_match, ttl);
        }
        match self.load(format).await {
            Ok(entry) => {
                let response = respond(format, &entry, if_none_match, ttl);
                *cache = Some(entry);
                response
            }
            Err(error) => {
                drop(cache);
                self.error(&error)
            }
        }
    }

    async fn load(&self, format: Format) -> Result<Entry, FeedError> {
        let generated = Instant::now();
        let body = serialize_feed(&(self.load)().await?, format)?;
        let etag = format!("\"{}\"", etag_hash(&body));
        Ok(Entry {
            body,
            generated,
            etag,
        })
    }

    fn error(&self, error: &FeedError) -> Response<String> {
        if let Some(callback) = &self.options.on_error {
            callback(error);
        }
        empty(StatusCode::SERVICE_UNAVAILABLE)
    }
}

fn empty(status: StatusCode) -> Response<String> {
    let mut response = Response::new(String::new());
    *response.status_mut() = status;
    response
}

fn respond(
    format: Format,
    entry: &Entry,
    if_none_match: Option<&str>,
    ttl: Duration,
) -> Response<String> {
    let unchanged = if_none_match == Some(entry.etag.as_str());
    let mut response = if unchanged {
        empty(StatusCode::NOT_MODIFIED)
    } else {
        Response::new(entry.body.clone())
    };
    let headers = response.headers_mut();
    if let Ok(etag) = HeaderValue::from_str(&entry.etag) {
        headers.insert(header::ETAG, etag);
    }
    if !unchanged {
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static(format.content_type()),
        );
        let policy = if ttl.is_zero() {
            "no-store".to_owned()
        } else {
            format!("public, max-age={}", ttl.as_secs())
        };
        if let Ok(value) = HeaderValue::from_str(&policy) {
            headers.insert(header::CACHE_CONTROL, value);
        }
    }
    response
}

fn etag_hash(body: &str) -> String {
    let mut value = body.encode_utf16().fold(5381_u32, |hash, unit| {
        hash.wrapping_mul(33) ^ u32::from(unit)
    });
    let mut output = Vec::new();
    loop {
        output.push(b"0123456789abcdefghijklmnopqrstuvwxyz"[(value % 36) as usize] as char);
        value /= 36;
        if value == 0 {
            break;
        }
    }
    output.into_iter().rev().collect()
}
