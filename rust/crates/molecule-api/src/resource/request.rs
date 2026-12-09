//! Asynchronous request and response adapters for structured resource handlers.

use std::{future::Future, pin::Pin};

use async_trait::async_trait;
use axum::response::Response;

/// An application handler future that can run on a multithreaded server.
pub type HandlerFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Keep the extracted request, replace its typed payload, or answer before the handler runs.
pub enum RequestMapping<Request> {
    Keep,
    Replace(Request),
    Respond(Response),
}

/// A per-route adapter. HTTP error responses remain available to the response mapper.
#[async_trait]
pub trait WireMapping<Request, Error>: Send + Sync
where
    Request: Sync,
{
    async fn map_request(&self, _request: &Request) -> Result<RequestMapping<Request>, Error> {
        Ok(RequestMapping::Keep)
    }

    async fn map_response(
        &self,
        response: Response,
        _request: &Request,
    ) -> Result<Response, Error> {
        Ok(response)
    }
}

/// Run a handler through its per-route mappings without sending the response.
///
/// The request mapper receives the original extracted input. The response mapper receives the
/// input that reached the handler, or the original input for an early response. `None` preserves
/// fall-through for the caller's router. Errors propagate to its error boundary.
pub async fn adapt_handler<Request, Error>(
    original: &Request,
    handler: impl for<'a> FnOnce(&'a Request) -> HandlerFuture<'a, Result<Option<Response>, Error>>,
    mapping: Option<&dyn WireMapping<Request, Error>>,
) -> Result<Option<Response>, Error>
where
    Request: Send + Sync,
{
    let Some(mapping) = mapping else {
        return handler(original).await;
    };
    let replacement = match mapping.map_request(original).await? {
        RequestMapping::Keep => None,
        RequestMapping::Replace(request) => Some(request),
        RequestMapping::Respond(response) => {
            return mapping.map_response(response, original).await.map(Some);
        }
    };
    let request = replacement.as_ref().unwrap_or(original);
    let response = handler(request).await?;
    match response {
        Some(response) => mapping.map_response(response, request).await.map(Some),
        None => Ok(None),
    }
}
