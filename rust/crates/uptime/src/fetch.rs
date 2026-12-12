use std::{
    collections::BTreeMap,
    io,
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::{Duration, Instant},
};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use http::{
    HeaderValue, Method,
    header::{ACCEPT, CONNECTION, CONTENT_LENGTH, CONTENT_TYPE, LOCATION, SERVER, USER_AGENT},
};
use molecule_api::{
    http::HttpError,
    uptime::{
        MAX_BODY_BYTES, MAX_REDIRECTS, Observation, ProbeMethod, ProbeResult, ProbeSpec, Result,
        Status, TlsInfo, UptimeProvider, ValidatedSpec, is_public_address, validate_url, verdict,
    },
};
use openssl::{
    asn1::Asn1Time,
    nid::Nid,
    x509::{X509, X509NameRef},
};
use reqwest::{Client, Response, redirect::Policy};
use url::{Host, Url};

pub const DEFAULT_USER_AGENT: &str = "molecule-uptime-probe/1.0 (@molecule/api-uptime-fetch)";
const AGENT: &str = DEFAULT_USER_AGENT;

pub struct FetchOptions {
    pub user_agent: String,
    /// Operator-approved sockets for monitoring explicitly designated internal services.
    pub trusted_sockets: Vec<SocketAddr>,
}

impl Default for FetchOptions {
    fn default() -> Self {
        Self {
            user_agent: AGENT.to_owned(),
            trusted_sockets: Vec::new(),
        }
    }
}

pub struct FetchUptime {
    user_agent: HeaderValue,
    trusted_sockets: Vec<SocketAddr>,
    allow_private_targets: bool,
    resolver: Option<Arc<dyn ResolveHost>>,
    #[cfg(test)]
    test_root: Option<reqwest::Certificate>,
}

/// Application-specific DNS lookup. The probe independently checks each returned address.
#[async_trait]
pub trait ResolveHost: Send + Sync {
    async fn resolve(&self, hostname: &str) -> io::Result<Vec<IpAddr>>;
}

impl FetchUptime {
    pub fn new(options: FetchOptions) -> Result<Self> {
        let user_agent = HeaderValue::from_str(&options.user_agent)
            .map_err(|_| HttpError::InvalidConfiguration)?;
        Ok(Self {
            user_agent,
            trusted_sockets: options.trusted_sockets,
            allow_private_targets: false,
            resolver: None,
            #[cfg(test)]
            test_root: None,
        })
    }

    pub fn allow_private_targets(mut self, allow: bool) -> Self {
        self.allow_private_targets = allow;
        self
    }

    pub fn with_resolver(mut self, resolver: Arc<dyn ResolveHost>) -> Self {
        self.resolver = Some(resolver);
        self
    }

    async fn dial(&self, target: &Url) -> std::result::Result<Client, String> {
        validate_url(target).map_err(|_| "Target URL was refused.")?;
        let port = target
            .port_or_known_default()
            .ok_or("Target port was refused.")?;
        let host = target.host().ok_or("Target host was refused.")?;
        let refused = || {
            format!(
                "\"{}\" does not resolve to a public address — refused.",
                target.host_str().unwrap_or_default()
            )
        };
        let addresses = match host {
            Host::Ipv4(ip) => vec![SocketAddr::new(IpAddr::V4(ip), port)],
            Host::Ipv6(ip) => vec![SocketAddr::new(IpAddr::V6(ip), port)],
            Host::Domain(name) => {
                let resolved = match &self.resolver {
                    Some(resolver) => resolver.resolve(name).await.map(|ips| {
                        ips.into_iter()
                            .map(|address| SocketAddr::new(address, port))
                            .collect()
                    }),
                    None => tokio::net::lookup_host((name, port))
                        .await
                        .map(Iterator::collect),
                };
                resolved.map_err(|_| refused())?
            }
        };
        if addresses.is_empty()
            || (!self.allow_private_targets
                && addresses.iter().any(|address| {
                    !is_public_address(address.ip()) && !self.trusted_sockets.contains(address)
                }))
        {
            return Err(refused());
        }
        let mut builder = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .tls_info(true);
        #[cfg(test)]
        if let Some(root) = &self.test_root {
            builder = builder.add_root_certificate(root.clone());
        }
        if let Host::Domain(name) = host {
            builder = builder.resolve_to_addrs(name, &addresses);
        }
        builder
            .build()
            .map_err(|_| "HTTP transport is unavailable.".to_owned())
    }

    async fn observe(
        &self,
        spec: &ValidatedSpec<'_>,
        progress: &mut Progress,
        started: Instant,
    ) -> std::result::Result<FinalHop, String> {
        loop {
            let client = self.dial(&progress.target).await?;
            let response = client
                .request(http_method(progress.method), progress.target.clone())
                .header(ACCEPT, "*/*")
                .header(USER_AGENT, self.user_agent.clone())
                .header(CONNECTION, "close")
                .send()
                .await
                .map_err(|_| "Request failed.")?;
            let status = response.status().as_u16();
            if matches!(status, 301 | 302 | 303 | 307 | 308) && progress.redirects < MAX_REDIRECTS {
                if let Some(location) = response
                    .headers()
                    .get(LOCATION)
                    .filter(|value| !value.is_empty())
                {
                    let location = location
                        .to_str()
                        .map_err(|_| "Redirect to an invalid URL.")?;
                    let next = progress
                        .target
                        .join(location)
                        .map_err(|_| "Redirect to an invalid URL.")?;
                    validate_url(&next).map_err(|_| "Redirect target was refused.")?;
                    if status == 303 {
                        progress.method = ProbeMethod::Get;
                    }
                    progress.target = next;
                    progress.redirects += 1;
                    continue;
                }
            }
            let headers = [CONTENT_TYPE, SERVER, CONTENT_LENGTH, LOCATION]
                .into_iter()
                .filter_map(|key| {
                    Some((
                        key.as_str().to_owned(),
                        response.headers().get(key)?.to_str().ok()?.to_owned(),
                    ))
                })
                .collect();
            let tls = tls_info(&response, Utc::now());
            let max_body = if progress.method == ProbeMethod::Head {
                0
            } else {
                MAX_BODY_BYTES
            };
            let body = bounded_body(response, max_body).await?;
            let expect_text_matched = spec
                .expect_text
                .map(|required| String::from_utf8_lossy(&body).contains(required));
            let elapsed = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
            return Ok(FinalHop {
                status,
                headers,
                tls,
                body_bytes: body.len(),
                expect_text_matched,
                elapsed,
            });
        }
    }
}

#[async_trait]
impl UptimeProvider for FetchUptime {
    async fn probe(&self, spec: &ProbeSpec) -> Result<ProbeResult> {
        let spec = spec.validate()?;
        let mut progress = Progress {
            method: spec.method,
            target: spec.url.clone(),
            redirects: 0,
        };
        let started = Instant::now();
        let deadline = Duration::from_millis(u64::from(spec.timeout_ms));
        let observation =
            tokio::time::timeout(deadline, self.observe(&spec, &mut progress, started)).await;
        let mut result = ProbeResult {
            status: Status::Down,
            checked_at: Utc::now(),
            url: spec.raw_url.to_owned(),
            method: Some(progress.method),
            final_url: (progress.redirects > 0).then(|| progress.target.as_str().to_owned()),
            redirects: (progress.redirects > 0).then_some(progress.redirects),
            http_status: None,
            latency_ms: None,
            tls: None,
            headers: None,
            body_bytes_read: None,
            expect_text_matched: None,
            message: None,
        };
        match observation {
            Err(_) => result.message = Some(format!("Timed out after {}ms.", spec.timeout_ms)),
            Ok(Err(failure)) => result.message = Some(failure),
            Ok(Ok(hop)) => {
                (result.status, result.message) = verdict(
                    Observation {
                        failure: None,
                        http_status: Some(hop.status),
                        expect_text_matched: hop.expect_text_matched,
                        latency_ms: Some(hop.elapsed),
                    },
                    &spec,
                );
                result.http_status = Some(hop.status);
                result.latency_ms = Some(hop.elapsed);
                result.tls = hop.tls;
                result.headers = (!hop.headers.is_empty()).then_some(hop.headers);
                result.body_bytes_read = Some(hop.body_bytes);
                result.expect_text_matched = hop.expect_text_matched;
                result.redirects = Some(progress.redirects);
            }
        }
        Ok(result)
    }
}

struct Progress {
    method: ProbeMethod,
    target: Url,
    redirects: u8,
}

struct FinalHop {
    status: u16,
    headers: BTreeMap<String, String>,
    tls: Option<TlsInfo>,
    body_bytes: usize,
    expect_text_matched: Option<bool>,
    elapsed: u64,
}

async fn bounded_body(
    mut response: Response,
    max: usize,
) -> std::result::Result<Vec<u8>, &'static str> {
    let mut bytes = Vec::new();
    while bytes.len() < max {
        let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| "Response body failed to read.")?
        else {
            break;
        };
        bytes.extend_from_slice(&chunk[..chunk.len().min(max - bytes.len())]);
    }
    Ok(bytes)
}

fn http_method(method: ProbeMethod) -> Method {
    match method {
        ProbeMethod::Get => Method::GET,
        ProbeMethod::Head => Method::HEAD,
    }
}

fn tls_info(response: &Response, now: DateTime<Utc>) -> Option<TlsInfo> {
    let der = response
        .extensions()
        .get::<reqwest::tls::TlsInfo>()?
        .peer_certificate()?;
    let certificate = X509::from_der(der).ok()?;
    let epoch = Asn1Time::from_unix(0).ok()?;
    let difference = epoch.diff(certificate.not_after()).ok()?;
    let expiry = i64::from(difference.days) * 86_400 + i64::from(difference.secs);
    let valid_to = DateTime::from_timestamp(expiry, 0)?;
    Some(TlsInfo {
        subject: name(certificate.subject_name(), Nid::COMMONNAME),
        issuer: name(certificate.issuer_name(), Nid::ORGANIZATIONNAME),
        valid_to,
        days_remaining: valid_to
            .signed_duration_since(now)
            .num_milliseconds()
            .div_euclid(86_400_000),
    })
}

fn name(name: &X509NameRef, key: Nid) -> Option<String> {
    name.entries_by_nid(key).next()?.data().to_string().ok()
}

#[cfg(test)]
mod tests {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        time::Duration,
    };

    use molecule_api::uptime::{ProbeSpec, Status, UptimeProvider};
    use openssl::{
        asn1::{Asn1Integer, Asn1Time},
        bn::BigNum,
        hash::MessageDigest,
        pkey::{PKey, Private},
        rsa::Rsa,
        ssl::{SslAcceptor, SslMethod},
        x509::{
            X509, X509NameBuilder,
            extension::{BasicConstraints, ExtendedKeyUsage, KeyUsage, SubjectAlternativeName},
        },
    };

    use super::{FetchOptions, FetchUptime};

    fn certificate(
        name: &str,
        serial: u32,
        issuer: Option<(&X509, &PKey<Private>)>,
    ) -> (X509, PKey<Private>) {
        let key = PKey::from_rsa(Rsa::generate(2048).unwrap()).unwrap();
        let mut subject = X509NameBuilder::new().unwrap();
        subject.append_entry_by_text("CN", name).unwrap();
        subject
            .append_entry_by_text("O", "Rust uptime fixture")
            .unwrap();
        let subject = subject.build();
        let mut certificate = X509::builder().unwrap();
        certificate.set_version(2).unwrap();
        let serial = Asn1Integer::from_bn(&BigNum::from_u32(serial).unwrap()).unwrap();
        certificate.set_serial_number(&serial).unwrap();
        certificate.set_subject_name(&subject).unwrap();
        certificate
            .set_issuer_name(issuer.map_or(subject.as_ref(), |(issuer, _)| issuer.subject_name()))
            .unwrap();
        certificate
            .set_not_before(&Asn1Time::days_from_now(0).unwrap())
            .unwrap();
        certificate
            .set_not_after(&Asn1Time::days_from_now(2).unwrap())
            .unwrap();
        certificate.set_pubkey(&key).unwrap();
        if let Some((issuer, issuer_key)) = issuer {
            certificate
                .append_extension(BasicConstraints::new().critical().build().unwrap())
                .unwrap();
            certificate
                .append_extension(ExtendedKeyUsage::new().server_auth().build().unwrap())
                .unwrap();
            certificate
                .append_extension(
                    KeyUsage::new()
                        .digital_signature()
                        .key_encipherment()
                        .build()
                        .unwrap(),
                )
                .unwrap();
            let names = SubjectAlternativeName::new()
                .ip("127.0.0.1")
                .build(&certificate.x509v3_context(Some(issuer), None))
                .unwrap();
            certificate.append_extension(names).unwrap();
            certificate
                .sign(issuer_key, MessageDigest::sha256())
                .unwrap();
        } else {
            certificate
                .append_extension(BasicConstraints::new().critical().ca().build().unwrap())
                .unwrap();
            certificate
                .append_extension(
                    KeyUsage::new()
                        .critical()
                        .key_cert_sign()
                        .crl_sign()
                        .build()
                        .unwrap(),
                )
                .unwrap();
            certificate.sign(&key, MessageDigest::sha256()).unwrap();
        }
        (certificate.build(), key)
    }

    #[tokio::test]
    async fn uptime_reports_certificate_fields_from_a_real_trusted_tls_connection() {
        let (root, key) = certificate("rust-uptime-root", 1, None);
        let (leaf, leaf_key) = certificate("rust-uptime-leaf", 2, Some((&root, &key)));
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let socket = listener.local_addr().unwrap();
        let mut tls = SslAcceptor::mozilla_intermediate(SslMethod::tls()).unwrap();
        tls.set_certificate(&leaf).unwrap();
        tls.set_private_key(&leaf_key).unwrap();
        let tls = tls.build();
        let mut fetch = FetchUptime::new(FetchOptions {
            trusted_sockets: vec![socket],
            ..FetchOptions::default()
        })
        .unwrap();
        fetch.test_root = Some(reqwest::Certificate::from_der(&root.to_der().unwrap()).unwrap());
        let request = ProbeSpec {
            url: format!("https://{socket}/rust-tls"),
            ..ProbeSpec::default()
        };
        let server = std::thread::spawn(move || {
            listener.set_nonblocking(true).unwrap();
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            let stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error)
                        if error.kind() == std::io::ErrorKind::WouldBlock
                            && std::time::Instant::now() < deadline =>
                    {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(error) => panic!("TLS fixture could not accept a connection: {error}"),
                }
            };
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            stream
                .set_write_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut stream = tls.accept(stream).unwrap();
            let mut request = [0; 1024];
            let count = stream.read(&mut request).unwrap();
            assert!(request[..count].starts_with(b"GET /rust-tls HTTP/1.1"));
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\nRust ready",
                )
                .unwrap();
        });
        let result = fetch.probe(&request).await.unwrap();
        server.join().unwrap();
        assert!(matches!(
            result.status,
            Status::Operational | Status::Degraded
        ));
        assert_eq!(result.http_status, Some(200));
        let tls = result.tls.expect("the real peer certificate was reported");
        assert_eq!(tls.subject.as_deref(), Some("rust-uptime-leaf"));
        assert_eq!(tls.issuer.as_deref(), Some("Rust uptime fixture"));
        assert!((1..=2).contains(&tls.days_remaining));
    }
}
