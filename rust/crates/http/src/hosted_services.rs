//! Shared credential and error-key rules for the Molecule hosted services gateway.

use reqwest::Url;

pub const DEFAULT_SERVICES_URL: &str = "https://api.molecule.dev/api/v1/services";

/// Permit cleartext project credentials only on explicitly supported private gateway hosts.
pub fn secure_services_endpoint(endpoint: &Url) -> bool {
    let private = endpoint.host_str().is_some_and(|host| {
        host == "localhost"
            || host.ends_with(".docker.internal")
            || host
                .trim_matches(['[', ']'])
                .parse::<std::net::IpAddr>()
                .is_ok_and(|address| {
                    address.is_loopback()
                        || matches!(address, std::net::IpAddr::V4(v4) if v4.is_private())
                })
    });
    endpoint.scheme() == "https" || endpoint.scheme() == "http" && private
}

/// Accept only service-owned public translation keys from an upstream error.
pub fn is_service_key(key: &str) -> bool {
    key.len() <= 100
        && ["broker.error.", "hostedServices.error."]
            .iter()
            .filter_map(|prefix| key.strip_prefix(prefix))
            .any(|id| !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_alphanumeric()))
}
