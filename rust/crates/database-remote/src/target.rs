//! SSRF and URL-injection validation for remote PostgreSQL and MySQL database targets.

use std::collections::{BTreeMap, HashSet};
use std::net::{IpAddr, SocketAddr};

use molecule_api::uptime::is_public_address;

use crate::RemoteDbError;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ServerEngine {
    Postgresql,
    Mysql,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct TargetOptions {
    pub allow_private_networks: bool,
}

/// Validated, SSRF-checked server connection target with pinned resolved addresses
/// and original hostname preserved for TLS SNI / `verify-full`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ServerTarget {
    pub engine: ServerEngine,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub username: Option<String>,
    pub password: Option<String>,
    pub resolved_addresses: Vec<SocketAddr>,
    pub query_params: BTreeMap<String, String>,
}

const PG_ALLOWED_PARAMS: &[&str] = &[
    "sslmode",
    "connect_timeout",
    "application_name",
    "statement_timeout",
];

const MYSQL_ALLOWED_PARAMS: &[&str] = &["ssl-mode", "ssl", "charset", "timezone"];

/// Extract the database name from a MySQL connection URL.
pub fn parse_mysql_database(raw_url: &str) -> Result<String, RemoteDbError> {
    let parsed = parse_raw_url(raw_url, ServerEngine::Mysql)?;
    if parsed.database.is_empty() {
        return Err(RemoteDbError::InvalidConfig);
    }
    Ok(parsed.database)
}

/// Validate a remote PostgreSQL or MySQL connection URL and resolve DNS with SSRF filtering.
pub async fn server_target(
    raw_url: &str,
    engine: ServerEngine,
    options: TargetOptions,
) -> Result<ServerTarget, RemoteDbError> {
    let parsed = parse_raw_url(raw_url, engine)?;
    let addrs = resolve_host(&parsed.host, parsed.port).await?;
    finish_target(parsed, addrs, options)
}

/// Validate a remote PostgreSQL or MySQL connection URL using a caller-supplied DNS resolver
/// (for deterministic SSRF contract testing without external DNS).
pub fn server_target_with_addresses(
    raw_url: &str,
    engine: ServerEngine,
    resolved_ips: Vec<IpAddr>,
    options: TargetOptions,
) -> Result<ServerTarget, RemoteDbError> {
    let parsed = parse_raw_url(raw_url, engine)?;
    let addrs = resolved_ips
        .into_iter()
        .map(|ip| SocketAddr::new(ip, parsed.port))
        .collect();
    finish_target(parsed, addrs, options)
}

fn finish_target(
    parsed: ParsedServerUrl,
    resolved_addresses: Vec<SocketAddr>,
    options: TargetOptions,
) -> Result<ServerTarget, RemoteDbError> {
    if resolved_addresses.is_empty() {
        return Err(RemoteDbError::ConnectionFailed);
    }
    if !options.allow_private_networks
        && resolved_addresses
            .iter()
            .any(|addr| !is_globally_routable(addr.ip()))
    {
        return Err(RemoteDbError::RefusedTarget);
    }
    Ok(ServerTarget {
        engine: parsed.engine,
        host: parsed.host,
        port: parsed.port,
        database: parsed.database,
        username: parsed.username,
        password: parsed.password,
        resolved_addresses,
        query_params: parsed.query_params,
    })
}

fn is_globally_routable(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_public_address(IpAddr::V4(mapped));
            }
            is_public_address(IpAddr::V6(v6))
        }
        IpAddr::V4(v4) => is_public_address(IpAddr::V4(v4)),
    }
}

async fn resolve_host(host: &str, port: u16) -> Result<Vec<SocketAddr>, RemoteDbError> {
    if let Ok(ip) = host.parse::<IpAddr>() {
        return Ok(vec![SocketAddr::new(ip, port)]);
    }
    tokio::net::lookup_host((host, port))
        .await
        .map(|iter| iter.collect())
        .map_err(|_| RemoteDbError::ConnectionFailed)
}

struct ParsedServerUrl {
    engine: ServerEngine,
    host: String,
    port: u16,
    database: String,
    username: Option<String>,
    password: Option<String>,
    query_params: BTreeMap<String, String>,
}

fn parse_raw_url(raw: &str, engine: ServerEngine) -> Result<ParsedServerUrl, RemoteDbError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.bytes().any(|b| b.is_ascii_control()) {
        return Err(RemoteDbError::InvalidConfig);
    }
    let (scheme, rest) = trimmed
        .split_once("://")
        .ok_or(RemoteDbError::InvalidConfig)?;
    let scheme_lower = scheme.to_ascii_lowercase();
    let valid_scheme = match engine {
        ServerEngine::Postgresql => matches!(scheme_lower.as_str(), "postgres" | "postgresql"),
        ServerEngine::Mysql => scheme_lower == "mysql",
    };
    if !valid_scheme {
        return Err(RemoteDbError::RefusedTarget);
    }

    // Reject URL fragments.
    if rest.contains('#') {
        return Err(RemoteDbError::InvalidConfig);
    }

    let (before_query, query_str) = match rest.split_once('?') {
        Some((head, q)) => (head, Some(q)),
        None => (rest, None),
    };
    let (authority, path) = match before_query.split_once('/') {
        Some((auth, p)) => (auth, p),
        None => (before_query, ""),
    };

    // Split optional userinfo@hostport using rsplit_once so '@' inside password is not treated as host separator.
    let (userinfo, hostport) = match authority.rsplit_once('@') {
        Some((u, h)) => (Some(u), h),
        None => (None, authority),
    };

    // Reject empty host (Unix socket form `postgres:///db`), multi-host `,`, and percent-encoded host smuggling.
    if hostport.is_empty() || hostport.contains(',') || hostport.contains('%') {
        return Err(RemoteDbError::RefusedTarget);
    }

    let (host, port) = parse_host_port(hostport, engine)?;
    if host.is_empty() || host.contains(['/', '\\', ' ', '@', '?']) || host.starts_with('/') {
        return Err(RemoteDbError::RefusedTarget);
    }

    // Reject percent-encoded path smuggling (`%2f`, `%00`, etc.) and path separators in database name.
    if path.contains('%') || path.contains('/') || path.contains('\\') {
        return Err(RemoteDbError::RefusedTarget);
    }

    let (username, password) = match userinfo {
        Some(info) => match info.split_once(':') {
            Some((u, p)) => (
                (!u.is_empty()).then(|| percent_decode(u)).transpose()?,
                (!p.is_empty()).then(|| percent_decode(p)).transpose()?,
            ),
            None => (
                (!info.is_empty())
                    .then(|| percent_decode(info))
                    .transpose()?,
                None,
            ),
        },
        None => (None, None),
    };

    let mut query_params = BTreeMap::new();
    let mut seen_keys = HashSet::new();
    let allowed = match engine {
        ServerEngine::Postgresql => PG_ALLOWED_PARAMS,
        ServerEngine::Mysql => MYSQL_ALLOWED_PARAMS,
    };
    if let Some(q) = query_str {
        for pair in q.split('&').filter(|p| !p.is_empty()) {
            let (raw_k, raw_v) = pair.split_once('=').unwrap_or((pair, ""));
            let key = percent_decode(raw_k)?;
            let value = percent_decode(raw_v)?;
            let lower_key = key.to_ascii_lowercase();
            if !seen_keys.insert(lower_key.clone()) {
                return Err(RemoteDbError::RefusedTarget);
            }
            if !allowed.contains(&lower_key.as_str()) {
                return Err(RemoteDbError::RefusedTarget);
            }
            if lower_key == "sslmode"
                && !matches!(
                    value.as_str(),
                    "disable"
                        | "allow"
                        | "prefer"
                        | "require"
                        | "verify-ca"
                        | "verify-full"
                        | "no-verify"
                )
            {
                return Err(RemoteDbError::RefusedTarget);
            }
            if lower_key == "ssl-mode" {
                let norm = value.to_ascii_uppercase().replace('-', "_");
                if !matches!(
                    norm.as_str(),
                    "DISABLED" | "PREFERRED" | "REQUIRED" | "VERIFY_CA" | "VERIFY_IDENTITY"
                ) {
                    return Err(RemoteDbError::RefusedTarget);
                }
            }
            query_params.insert(lower_key, value);
        }
    }

    Ok(ParsedServerUrl {
        engine,
        host,
        port,
        database: path.to_owned(),
        username,
        password,
        query_params,
    })
}

fn parse_host_port(hostport: &str, engine: ServerEngine) -> Result<(String, u16), RemoteDbError> {
    let default_port = match engine {
        ServerEngine::Postgresql => 5432,
        ServerEngine::Mysql => 3306,
    };
    if let Some(rest) = hostport.strip_prefix('[') {
        let (addr, after) = rest.split_once(']').ok_or(RemoteDbError::InvalidConfig)?;
        let port = if after.is_empty() {
            default_port
        } else if let Some(port_str) = after.strip_prefix(':') {
            port_str
                .parse::<u16>()
                .ok()
                .filter(|p| *p > 0)
                .ok_or(RemoteDbError::InvalidConfig)?
        } else {
            return Err(RemoteDbError::InvalidConfig);
        };
        return Ok((addr.to_owned(), port));
    }
    match hostport.rsplit_once(':') {
        Some((host, port_str)) if !host.contains(':') => {
            let port = port_str
                .parse::<u16>()
                .ok()
                .filter(|p| *p > 0)
                .ok_or(RemoteDbError::InvalidConfig)?;
            Ok((host.to_owned(), port))
        }
        _ => Ok((hostport.to_owned(), default_port)),
    }
}

fn percent_decode(input: &str) -> Result<String, RemoteDbError> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(RemoteDbError::InvalidConfig);
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3])
                .map_err(|_| RemoteDbError::InvalidConfig)?;
            let byte = u8::from_str_radix(hex, 16).map_err(|_| RemoteDbError::InvalidConfig)?;
            if byte == 0 {
                return Err(RemoteDbError::RefusedTarget);
            }
            out.push(byte);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| RemoteDbError::InvalidConfig)
}
