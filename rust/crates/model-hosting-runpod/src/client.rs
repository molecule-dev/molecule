use http::{HeaderValue, Method, header};
use molecule_api::{http::HttpError, model_hosting::Error};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, json, send};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use url::Url;

pub(super) fn client(
    base: &str,
    credential: &HeaderValue,
    timeout: std::time::Duration,
) -> Result<ServiceClient, Error> {
    let url = Url::parse(base).map_err(|_| Error::InvalidProviderResponse)?;
    if !secure_endpoint(&url) {
        return Err(Error::InvalidProviderResponse);
    }
    let auth = credential.to_str().map_err(|_| Error::Unavailable)?;
    ServiceClient::new(
        url.as_str(),
        Some((header::AUTHORIZATION, auth.to_owned())),
        timeout,
    )
    .map_err(transport)
}

pub(super) async fn rest<T: DeserializeOwned>(
    client: &ServiceClient,
    method: Method,
    path: &[&str],
    body: Option<&serde_json::Value>,
    workers: bool,
) -> Result<Option<T>, Error> {
    let mut request = client
        .request(method, path)
        .map_err(transport)?
        .header(header::CONTENT_TYPE, "application/json");
    if workers {
        request = request.query(&[("includeWorkers", true)]);
    }
    if let Some(body) = body {
        request = request.json(body);
    }
    let response = send(request).await.map_err(transport)?;
    if matches!(response.status().as_u16(), 404 | 204) {
        return Ok(None);
    }
    json(accepted(response).map_err(transport)?)
        .await
        .map(Some)
        .map_err(transport)
}

pub(super) async fn create_endpoint(
    client: &ServiceClient,
    mutation: &str,
) -> Result<EndpointRecord, Error> {
    #[derive(Serialize)]
    struct Request<'a> {
        query: &'a str,
    }
    let response = send(
        client
            .request(Method::POST, &[])
            .map_err(transport)?
            .json(&Request { query: mutation }),
    )
    .await
    .map_err(transport)?;
    let body: Envelope = json(accepted(response).map_err(transport)?)
        .await
        .map_err(transport)?;
    if !body.errors.is_empty() {
        return Err(Error::InvalidProviderResponse);
    }
    body.data
        .map(|data| data.save_endpoint)
        .ok_or(Error::InvalidProviderResponse)
}

pub(super) fn transport(error: HttpError) -> Error {
    match error {
        HttpError::Rejected(status) => Error::Rejected(status),
        HttpError::TimedOut => Error::TimedOut,
        HttpError::InvalidRequest
        | HttpError::InvalidResponse
        | HttpError::InvalidConfiguration => Error::InvalidProviderResponse,
        HttpError::Unavailable => Error::Unavailable,
    }
}

#[derive(Deserialize)]
struct Envelope {
    data: Option<Data>,
    #[serde(default)]
    errors: Vec<serde_json::Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Data {
    save_endpoint: EndpointRecord,
}

#[derive(Deserialize)]
pub(super) struct TemplateRecord {
    pub id: String,
    pub name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct EndpointRecord {
    pub id: String,
    pub name: String,
    pub template_id: Option<String>,
    pub workers_min: Option<u32>,
    pub workers_max: Option<u32>,
    pub idle_timeout: Option<u32>,
    pub gpu_type_ids: Option<Vec<String>>,
    pub data_center_ids: Option<Vec<String>>,
    pub created_at: Option<String>,
    pub workers: Option<Vec<serde_json::Value>>,
}
