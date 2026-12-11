//! Address search backed by Nominatim, Photon, or Molecule hosted services.

mod molecule;
mod nominatim;
mod photon;

use std::time::Duration;

use http::{Method, header};
use molecule_api::{
    geolocation::{AddressComponents, LatLng},
    http::HttpError,
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, json, send};
use serde::de::DeserializeOwned;
use serde_json::Value;
use url::Url;

pub use molecule::{
    DEFAULT_SERVICES_URL, HostedGeocodeError, MOLECULE_MAX_ADDRESS_CHARS, Molecule, MoleculeConfig,
};
pub use nominatim::{Nominatim, NominatimOptions};
pub use photon::{Photon, PhotonOptions};

fn client(endpoint: &Url, timeout: Duration) -> Result<ServiceClient, HttpError> {
    if !secure_endpoint(endpoint) {
        return Err(HttpError::InvalidConfiguration);
    }
    ServiceClient::new(endpoint.as_str(), None, timeout)
}

async fn query<T: DeserializeOwned>(
    client: &ServiceClient,
    path: &str,
    spec: &[(&str, String)],
    agent: &str,
) -> Result<T, HttpError> {
    let request = client
        .request(Method::GET, &[path])?
        .header(header::ACCEPT, "application/json")
        .header(header::USER_AGENT, agent)
        .query(spec);
    json(accepted(send(request).await?)?).await
}

fn coordinate(lat: f64, lng: f64) -> Option<LatLng> {
    let point = LatLng { lat, lng };
    point.is_valid().then_some(point)
}

fn number(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str().and_then(|value| value.trim().parse().ok()))
        .filter(|value| value.is_finite())
}

fn secondary(components: &AddressComponents) -> String {
    [
        components.city.as_deref(),
        components
            .state
            .as_deref()
            .or(components.state_code.as_deref()),
        components.country.as_deref(),
    ]
    .into_iter()
    .flatten()
    .filter(|part| !part.is_empty())
    .collect::<Vec<_>>()
    .join(", ")
}
