use std::{
    io,
    net::{IpAddr, SocketAddr},
    time::Duration,
};

use molecule_api::webhook::WebhookError;
use reqwest::{
    Client, Url,
    dns::{Addrs, Name, Resolve, Resolving},
    redirect::Policy,
};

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
            Self::Public if literal.is_some_and(|ip| !public(ip)) => {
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

struct PublicDns;

impl Resolve for PublicDns {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let resolved: Vec<_> = tokio::net::lookup_host((name.as_str(), 0)).await?.collect();
            let blocked =
                resolved.is_empty() || resolved.iter().any(|address| !public(address.ip()));
            if blocked {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "webhook destination denied",
                )
                .into());
            }
            Ok(Box::new(resolved.into_iter()) as Addrs)
        })
    }
}

fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, _, _] = ip.octets();
            !(a == 0
                || a >= 224
                || (a == 100 && (64..=127).contains(&b))
                || ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || ip.is_documentation()
                || ip.is_broadcast()
                || (a == 198 && (18..=19).contains(&b)))
        }
        IpAddr::V6(ip) => {
            if let Some(ip) = ip.to_ipv4() {
                return public(IpAddr::V4(ip));
            }
            let blocks = ip.segments();
            // Reject transition prefixes, special-purpose IPv6 and all local address ranges.
            (blocks[0] & 0xe000) == 0x2000
                && blocks[0] != 0x2002
                && !(blocks[0] == 0x2001 && blocks[1] < 0x0200)
                && !(blocks[0] == 0x2001 && blocks[1] == 0x0db8)
        }
    }
}
