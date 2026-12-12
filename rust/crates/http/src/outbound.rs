//! DNS restrictions for outbound traffic to application-supplied public URLs.

use std::{error::Error, fmt, net::IpAddr};

use reqwest::dns::{Addrs, Name, Resolve, Resolving};

#[derive(Debug)]
struct PrivateDestination;

impl fmt::Display for PrivateDestination {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("private destination denied")
    }
}

impl Error for PrivateDestination {}

/// Recognize the resolver's private-address rejection without logging a request URL.
pub fn is_private_dns_error(error: &(dyn Error + 'static)) -> bool {
    let mut current = Some(error);
    while let Some(cause) = current {
        if cause.is::<PrivateDestination>() {
            return true;
        }
        current = cause.source();
    }
    false
}

/// Match special-use hostnames as well as IP literals that cannot be used publicly.
pub fn is_private_host(host: &str) -> bool {
    let host = host.trim_matches(['[', ']']).trim_end_matches('.');
    if host.is_empty() || host.contains('%') {
        return true;
    }
    if let Ok(address) = host.parse::<IpAddr>() {
        return !is_public_address(address);
    }
    // Fail closed on malformed numeric IPv4 / decimal IP literals (e.g. `999.999.999.999`).
    if host
        .bytes()
        .all(|byte| byte.is_ascii_digit() || byte == b'.')
    {
        return true;
    }
    let host = host.to_ascii_lowercase();
    [
        "localhost",
        "broadcasthost",
        "local",
        "internal",
        "intranet",
        "localdomain",
        "home.arpa",
    ]
    .iter()
    .any(|suffix| {
        host == *suffix
            || host
                .strip_suffix(suffix)
                .is_some_and(|prefix| prefix.ends_with('.'))
    })
}

/// Resolve only addresses that may be contacted by a public fetch. The HTTP
/// connector consumes the same address set validated by this resolver.
#[derive(Clone, Copy, Default)]
pub struct PublicDns;

impl Resolve for PublicDns {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let resolved: Vec<_> = tokio::net::lookup_host((name.as_str(), 0)).await?.collect();
            if resolved.is_empty() {
                return Err(PrivateDestination.into());
            }
            if resolved
                .iter()
                .any(|address| !is_public_address(address.ip()))
            {
                return Err(PrivateDestination.into());
            }
            Ok(Box::new(resolved.into_iter()) as Addrs)
        })
    }
}

pub fn is_public_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, d] = ip.octets();
            !(a == 0
                || a >= 224
                || [a, b, c, d] == [168, 63, 129, 16]
                || (a == 192 && b == 0 && c == 0)
                || (a == 100 && (64..=127).contains(&b))
                || ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || ip.is_documentation()
                || ip.is_broadcast()
                || (a == 198 && (18..=19).contains(&b)))
        }
        IpAddr::V6(ip) => {
            if let Some(ip) = ip.to_ipv4_mapped() {
                return is_public_address(IpAddr::V4(ip));
            }
            let blocks = ip.segments();
            // Reject transition prefixes, special-purpose IPv6 and all local address ranges.
            (blocks[0] & 0xe000) == 0x2000
                && blocks[0] != 0x2002
                && !(blocks[0] == 0x3fff && blocks[1] < 0x1000)
                && !(blocks[0] == 0x2001 && blocks[1] < 0x0200)
                && !(blocks[0] == 0x2001 && blocks[1] == 0x0db8)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{PublicDns, is_private_dns_error, is_private_host};
    use reqwest::dns::Resolve;

    #[tokio::test]
    async fn public_resolver_and_literal_policy_deny_nonpublic_addresses() {
        for private in [
            "",
            "127.0.0.1",
            "::1",
            "::ffff:10.0.0.1",
            "169.254.169.254",
            "168.63.129.16",
            "192.0.0.8",
            "3fff:abc::1",
            "LOCALHOST.",
            "broadcasthost",
            "page.internal",
            "app.intranet",
            "name.home.arpa",
        ] {
            assert!(is_private_host(private), "policy must deny {private}");
        }
        for public in ["8.8.8.8", "2606:4700::1111", "example.test"] {
            assert!(!is_private_host(public), "policy must permit {public}");
        }
        let name = "localhost".parse().unwrap();
        let error = PublicDns
            .resolve(name)
            .await
            .err()
            .expect("loopback DNS answers are rejected");
        assert!(is_private_dns_error(error.as_ref()));
    }
}
