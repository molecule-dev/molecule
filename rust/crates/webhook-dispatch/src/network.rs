use std::{
    net::{IpAddr, SocketAddr},
    time::Duration,
};

use molecule_api::webhook::WebhookError;
use molecule_api_http::outbound::{PublicDns, is_public_address};
use reqwest::{Client, Url, redirect::Policy};

#[derive(Clone, Copy, Default)]
pub enum Destinations {
    #[default]
    Public,
    /// A single trusted loopback receiver for infrastructure on the same host.
    Loopback(SocketAddr),
}

impl Destinations {
    pub fn client(self, deadline: Duration) -> Result<Client, WebhookError> {
        if matches!(self,Self::Loopback(address) if !address.ip().is_loopback()) {
            return Err(WebhookError::InvalidInput);
        }
        Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .timeout(deadline)
            .dns_resolver(PublicDns)
            .build()
            .map_err(|_| WebhookError::Unavailable)
    }

    pub fn endpoint(self, source: &str) -> Result<Url, WebhookError> {
        let url = Url::parse(source).map_err(|_| WebhookError::InvalidInput)?;
        if !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
        {
            return Err(WebhookError::InvalidInput);
        }
        let host = url.host_str().ok_or(WebhookError::InvalidInput)?;
        let literal = host.trim_matches(['[', ']']).parse::<IpAddr>().ok();
        match self {
            Self::Public if literal.is_some_and(|ip| !is_public_address(ip)) => {
                Err(WebhookError::InvalidInput)
            }
            Self::Loopback(address)
                if literal != Some(address.ip())
                    || url.port_or_known_default() != Some(address.port()) =>
            {
                Err(WebhookError::InvalidInput)
            }
            _ => Ok(url),
        }
    }
}
