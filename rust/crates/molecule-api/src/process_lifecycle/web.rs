use std::{
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
};

use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::{Request, State},
    http::{HeaderValue, StatusCode, Version, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use http_body::{Frame, SizeHint};
use serde_json::json;

use super::{ProcessLifecycle, RequestGuard};

const LIVE: &str = "/health/live";
const READY: &str = "/health/ready";

/// Install the lifecycle health routes and track other responses until their body is released.
pub fn mount(app: Router, lifecycle: Arc<dyn ProcessLifecycle>) -> Router {
    app.merge(
        Router::new()
            .route(LIVE, get(live))
            .route(READY, get(ready))
            .with_state(lifecycle.clone()),
    )
    .layer(middleware::from_fn_with_state(lifecycle, track_response))
}

async fn live(State(lifecycle): State<Arc<dyn ProcessLifecycle>>) -> Response {
    let report = lifecycle.liveness().await;
    let status = if report.live { "live" } else { "not_live" };
    probe_response(
        report.live,
        json!({ "status": status, "uptimeMs": report.uptime_ms, "checks": report.checks }),
    )
}

async fn ready(State(lifecycle): State<Arc<dyn ProcessLifecycle>>) -> Response {
    let report = lifecycle.readiness().await;
    let status = if report.ready {
        "ready"
    } else if report.draining {
        "draining"
    } else {
        "not_ready"
    };
    probe_response(
        report.ready,
        json!({
            "status": status, "state": report.state, "warm": report.warm,
            "inFlightRequests": report.in_flight_requests, "checks": report.checks,
        }),
    )
}

fn probe_response(ok: bool, body: serde_json::Value) -> Response {
    let code = if ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (code, [(header::CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

async fn track_response(
    State(lifecycle): State<Arc<dyn ProcessLifecycle>>,
    request: Request,
    next: Next,
) -> Response {
    let probe = matches!(request.uri().path(), LIVE | READY);
    let http_one = matches!(request.version(), Version::HTTP_10 | Version::HTTP_11);
    let guard = (!probe).then(|| lifecycle.begin_request());
    let mut response = next.run(request).await;
    if http_one && lifecycle.phase().is_draining() {
        response
            .headers_mut()
            .insert(header::CONNECTION, HeaderValue::from_static("close"));
    }
    response.map(|inner| Body::new(TrackedBody { inner, guard }))
}

struct TrackedBody {
    inner: Body,
    guard: Option<RequestGuard>,
}

impl http_body::Body for TrackedBody {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        let result = Pin::new(&mut self.inner).poll_frame(context);
        if matches!(result, Poll::Ready(None | Some(Err(_)))) {
            self.guard.take();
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
