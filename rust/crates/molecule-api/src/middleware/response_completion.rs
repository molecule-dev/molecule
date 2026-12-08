use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use axum::body::{Body, Bytes, HttpBody};
use axum::extract::{MatchedPath, Request};
use axum::middleware::Next;
use axum::response::Response;
use http::{Extensions, Method, StatusCode};
use http_body::{Frame, SizeHint};
use serde_json::{Map, Value};

pub(super) struct RequestRecord {
    pub method: Method,
    route: Option<MatchedPath>,
    pub status: StatusCode,
    start: Instant,
}

impl RequestRecord {
    pub fn path(&self) -> &str {
        self.route
            .as_ref()
            .map_or("<unmatched>", MatchedPath::as_str)
    }

    pub fn duration(&self) -> Duration {
        self.start.elapsed()
    }

    pub fn fields(&self) -> Map<String, Value> {
        let duration_ms = u64::try_from(self.duration().as_millis()).unwrap_or(u64::MAX);
        Map::from_iter([
            ("method".into(), self.method.as_str().into()),
            ("path".into(), self.path().into()),
            ("status".into(), self.status.as_u16().into()),
            ("duration_ms".into(), duration_ms.into()),
        ])
    }
}

pub(super) struct ObservedExtensions {
    pub request: Extensions,
    pub response: Extensions,
}

pub(super) async fn observe(
    request: Request,
    next: Next,
    capture_extensions: bool,
    completed: impl FnOnce(RequestRecord, Option<ObservedExtensions>) + Send + 'static,
) -> Response {
    let method = request.method().clone();
    let route = request.extensions().get::<MatchedPath>().cloned();
    let start = Instant::now();
    let request_extensions = capture_extensions.then(|| request.extensions().clone());
    let response = next.run(request).await;
    let status = response.status();
    let extensions = request_extensions.map(|request| ObservedExtensions {
        request,
        response: response.extensions().clone(),
    });
    let finish = move || {
        completed(
            RequestRecord {
                method,
                route,
                status,
                start,
            },
            extensions,
        )
    };
    on_completion(response, finish)
}

pub(crate) fn on_completion(
    response: Response,
    finish: impl FnOnce() + Send + 'static,
) -> Response {
    if response.body().is_end_stream() {
        finish();
        return response;
    }
    let (parts, inner) = response.into_parts();
    Response::from_parts(
        parts,
        Body::new(ObservedBody {
            inner,
            finish: Some(Box::new(finish)),
        }),
    )
}

struct ObservedBody {
    inner: Body,
    finish: Option<Box<dyn FnOnce() + Send>>,
}

impl HttpBody for ObservedBody {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        let result = Pin::new(&mut self.inner).poll_frame(context);
        let completed = match &result {
            Poll::Ready(Some(Err(_))) => {
                self.finish.take();
                false
            }
            Poll::Ready(None) => true,
            Poll::Ready(Some(Ok(_))) => self.inner.is_end_stream(),
            Poll::Pending => false,
        };
        if completed {
            if let Some(finish) = self.finish.take() {
                finish();
            }
        }
        result
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.inner.size_hint()
    }
}
