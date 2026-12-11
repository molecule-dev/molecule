use std::{collections::BTreeMap, path::Path, time::Duration};

use http::Method;
use molecule_api::{http::HttpError, model_hosting::Error};
use molecule_api_http::{accepted, body, json, send};
use reqwest::{Client, Response};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;
use url::Url;

pub(super) struct Engine {
    client: Client,
    version: String,
}

impl Engine {
    pub fn new(socket: &Path, version: String, timeout: Duration) -> Result<Self, Error> {
        if !socket.is_absolute() || timeout.is_zero() || !valid_version(&version) {
            return Err(Error::Unavailable);
        }
        let client = Client::builder()
            .unix_socket(socket.to_path_buf())
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(timeout)
            .build()
            .map_err(|_| Error::Unavailable)?;
        Ok(Self { client, version })
    }

    pub async fn request(
        &self,
        method: Method,
        path: &[&str],
        query: &[(&str, &str)],
        data: Option<&Value>,
    ) -> Result<Response, Error> {
        let mut url = Url::parse("http://docker/").map_err(|_| Error::Unavailable)?;
        url.path_segments_mut()
            .map_err(|_| Error::Unavailable)?
            .pop_if_empty()
            .push(&self.version)
            .extend(path.iter().copied());
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query.iter().copied());
        }
        let mut request = self.client.request(method, url);
        if let Some(data) = data {
            request = request.json(data);
        }
        send(request).await.map_err(transport)
    }

    pub async fn fetch<T: DeserializeOwned>(
        &self,
        path: &[&str],
        query: &[(&str, &str)],
    ) -> Result<Option<T>, Error> {
        let response = self.request(Method::GET, path, query, None).await?;
        if response.status().as_u16() == 404 {
            return Ok(None);
        }
        json(accepted(response).map_err(transport)?)
            .await
            .map(Some)
            .map_err(transport)
    }

    pub async fn mutate(
        &self,
        method: Method,
        path: &[&str],
        query: &[(&str, &str)],
        data: Option<&Value>,
    ) -> Result<(), Error> {
        let response = self.request(method, path, query, data).await?;
        if response.status().as_u16() != 304 {
            accepted(response).map_err(transport)?;
        }
        Ok(())
    }

    pub async fn pull(&self, image: &str) -> Result<(), Error> {
        let (image, tag) = split_image(image);
        let mut query = vec![("fromImage", image)];
        if let Some(tag) = tag {
            query.push(("tag", tag));
        }
        let response = self
            .request(Method::POST, &["images", "create"], &query, None)
            .await?;
        let lines = body(accepted(response).map_err(transport)?)
            .await
            .map_err(transport)?;
        for line in lines
            .split(|byte| *byte == b'\n')
            .map(|line| line.trim_ascii())
            .filter(|line| !line.is_empty())
        {
            let message: Value =
                serde_json::from_slice(line).map_err(|_| Error::InvalidProviderResponse)?;
            if message["error"].is_string() || message["errorDetail"].is_object() {
                return Err(Error::Unavailable);
            }
        }
        Ok(())
    }
}

fn valid_version(version: &str) -> bool {
    let Some((major, minor)) = version
        .strip_prefix('v')
        .and_then(|version| version.split_once('.'))
    else {
        return false;
    };
    major.parse::<u16>().is_ok() && minor.parse::<u16>().is_ok()
}

pub fn split_image(image: &str) -> (&str, Option<&str>) {
    if image.contains('@') {
        return (image, None);
    }
    let last = image.rsplit('/').next().unwrap_or(image);
    if let Some((_, tag)) = last.rsplit_once(':') {
        return (&image[..image.len() - tag.len() - 1], Some(tag));
    }
    (image, Some("latest"))
}

fn transport(error: HttpError) -> Error {
    match error {
        HttpError::Rejected(status) => Error::Rejected(status),
        HttpError::TimedOut => Error::TimedOut,
        HttpError::Unavailable => Error::Unavailable,
        _ => Error::InvalidProviderResponse,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub(super) struct Inspection {
    pub id: String,
    pub name: String,
    pub created: Option<String>,
    pub config: ContainerConfig,
    #[serde(default)]
    pub host_config: Option<HostConfig>,
    pub state: ContainerState,
    pub network_settings: NetworkSettings,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub(super) struct HostConfig {
    pub device_requests: Option<Vec<Value>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub(super) struct ContainerConfig {
    pub labels: Option<BTreeMap<String, String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub(super) struct ContainerState {
    pub status: String,
    pub error: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub(super) struct NetworkSettings {
    pub ports: Option<BTreeMap<String, Option<Vec<Binding>>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub(super) struct Binding {
    pub host_port: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub(super) struct Listing {
    pub names: Vec<String>,
}
