//! Flycast private routes across custom per-project 6PN networks.

use std::collections::BTreeMap;

use molecule_api::code_sandbox::SandboxError;
use serde::{Deserialize, Serialize};
use url::Url;

use crate::egress::{FlyNetworkPolicyPort, NetworkProtocol};

/// DNS suffix Fly serves Flycast private addresses under.
pub const FLYCAST_SUFFIX: &str = ".flycast";

/// Machine-metadata key suffix storing allocated Flycast private routes.
pub const PRIVATE_ROUTES_METADATA_SUFFIX: &str = "privateRoutes";

/// Default `type` sent to `POST /apps/{app}/ip_assignments` for private Flycast addresses.
pub const DEFAULT_PRIVATE_IP_TYPE: &str = "private_v6";

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct FlyPrivateService {
    pub app: String,
    pub port: u16,
}

/// Renders `<app>.flycast`.
pub fn flycast_host(app: &str) -> String {
    format!("{app}{FLYCAST_SUFFIX}")
}

fn valid_app_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 63
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name.as_bytes()[name.len() - 1].is_ascii_alphanumeric()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

/// Parses comma-separated `<app>:<port>` private service declarations.
pub fn parse_private_services(
    raw: Option<&str>,
) -> Result<Option<Vec<FlyPrivateService>>, SandboxError> {
    let entries: Vec<&str> = raw
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .collect();
    if entries.is_empty() {
        return Ok(None);
    }
    let mut services = Vec::new();
    for entry in entries {
        let Some((app, port_str)) = entry.rsplit_once(':') else {
            return Err(SandboxError::InvalidConfiguration);
        };
        let port = port_str
            .parse::<u16>()
            .ok()
            .filter(|&p| p > 0)
            .ok_or(SandboxError::InvalidConfiguration)?;
        if !valid_app_name(app) {
            return Err(SandboxError::InvalidConfiguration);
        }
        let service = FlyPrivateService {
            app: app.to_owned(),
            port,
        };
        if !services.contains(&service) {
            services.push(service);
        }
    }
    Ok(Some(services))
}

/// Unions declared private-service TCP ports into an egress policy port list.
/// Returns `None` when `ports` is `None` (never turns "no policy" into a policy).
pub fn merge_egress_ports(
    ports: Option<&[FlyNetworkPolicyPort]>,
    services: Option<&[FlyPrivateService]>,
) -> Option<Vec<FlyNetworkPolicyPort>> {
    let ports = ports?;
    let mut merged = ports.to_vec();
    for service in services.unwrap_or_default() {
        let entry = FlyNetworkPolicyPort {
            protocol: NetworkProtocol::Tcp,
            port: service.port,
        };
        if !merged.contains(&entry) {
            merged.push(entry);
        }
    }
    Some(merged)
}

/// Encodes `app -> ip` private routes as comma-separated `app=ip` metadata.
pub fn encode_private_routes(routes: &BTreeMap<String, String>) -> String {
    routes
        .iter()
        .map(|(app, ip)| format!("{app}={ip}"))
        .collect::<Vec<_>>()
        .join(",")
}

/// Decodes comma-separated `app=ip` metadata back into a route map.
pub fn decode_private_routes(raw: Option<&str>) -> BTreeMap<String, String> {
    let mut routes = BTreeMap::new();
    for entry in raw.unwrap_or_default().split(',') {
        let Some((app, ip)) = entry.split_once('=') else {
            continue;
        };
        let app = app.trim();
        let ip = ip.trim();
        if !app.is_empty() && !ip.is_empty() {
            routes.insert(app.to_owned(), ip.to_owned());
        }
    }
    routes
}

fn flycast_target(value: &str) -> Option<(String, Option<u16>)> {
    let url = Url::parse(value).ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    let app = host.strip_suffix(FLYCAST_SUFFIX)?;
    if app.is_empty() {
        return None;
    }
    Some((app.to_owned(), url.port()))
}

/// Rejects any sandbox environment variable pointing at an undeclared `.flycast` app or port.
pub fn assert_private_routes_for_env(
    env: Option<&BTreeMap<String, String>>,
    services: Option<&[FlyPrivateService]>,
) -> Result<(), SandboxError> {
    let Some(env) = env else {
        return Ok(());
    };
    let declared = services.unwrap_or_default();
    for value in env.values() {
        if !value.to_ascii_lowercase().contains(FLYCAST_SUFFIX) {
            continue;
        }
        let Some((app, port)) = flycast_target(value) else {
            continue;
        };
        let matching: Vec<&FlyPrivateService> = declared.iter().filter(|s| s.app == app).collect();
        if matching.is_empty() {
            return Err(SandboxError::InvalidConfiguration);
        }
        if let Some(port) = port
            && !matching.iter().any(|s| s.port == port)
        {
            return Err(SandboxError::InvalidConfiguration);
        }
    }
    Ok(())
}
