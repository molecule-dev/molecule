use std::{fmt::Debug, sync::Arc};

use base64::{Engine, engine::general_purpose::STANDARD};
use imap_proto::{Response, Status};
use rustls::{ClientConfig, RootCertStore, pki_types::ServerName};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    net::TcpStream,
};
use tokio_rustls::TlsConnector;
use zeroize::Zeroizing;

use crate::{ImapAuth, ImapConfig, ImapError, Result, TransportSecurity};

pub(crate) const MAX_MESSAGE: usize = 25 * 1024 * 1024;
const MAX_RESPONSE: usize = MAX_MESSAGE + 64 * 1024;
const MAX_COMMAND_BYTES: usize = 32 * 1024 * 1024;
const MAX_REPLY_LINES: usize = 16_384;

trait Socket: AsyncRead + AsyncWrite + Unpin + Debug + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Debug + Send> Socket for T {}

pub(crate) struct Driver {
    peer: BufReader<Box<dyn Socket>>,
    command: u64,
}

#[derive(Clone, Copy)]
pub(crate) enum DriverError {
    Rejected,
    Broken,
}

type DriverResult<T> = std::result::Result<T, DriverError>;

impl Driver {
    fn new(peer: impl Socket + 'static) -> Self {
        Self {
            peer: BufReader::new(Box::new(peer)),
            command: 0,
        }
    }

    pub(crate) async fn connect(config: ImapConfig) -> Result<Self> {
        let tcp = TcpStream::connect((config.host.as_str(), config.port))
            .await
            .map_err(|_| ImapError::ConnectionFailed)?;
        let mut driver = match config.security {
            TransportSecurity::ImplicitTls => {
                let mut secured = Self::new(tls(tcp, &config).await?);
                secured.greeting().await?;
                secured
            }
            TransportSecurity::StartTls => {
                let mut plain = Self::new(tcp);
                plain.greeting().await?;
                plain
                    .run("STARTTLS")
                    .await
                    .map_err(|_| ImapError::ConnectionFailed)?;
                if !plain.peer.buffer().is_empty() {
                    return Err(ImapError::ConnectionFailed);
                }
                Self::new(tls(plain.peer.into_inner(), &config).await?)
            }
            TransportSecurity::LoopbackFixture => {
                if !tcp
                    .peer_addr()
                    .map_err(|_| ImapError::ConnectionFailed)?
                    .ip()
                    .is_loopback()
                {
                    return Err(ImapError::ConnectionFailed);
                }
                let mut plain = Self::new(tcp);
                plain.greeting().await?;
                plain
            }
        };
        driver.authenticate(config.auth).await?;
        Ok(driver)
    }

    async fn greeting(&mut self) -> Result<()> {
        let (response, _) = self
            .response()
            .await
            .map_err(|_| ImapError::ConnectionFailed)?;
        if matches!(
            response,
            Response::Data {
                status: Status::Ok,
                ..
            }
        ) {
            Ok(())
        } else {
            Err(ImapError::ConnectionFailed)
        }
    }

    async fn authenticate(&mut self, auth: ImapAuth) -> Result<()> {
        match auth {
            ImapAuth::Password { user, password } => {
                let user = quote(&user).ok_or(ImapError::AuthFailed)?;
                let password =
                    Zeroizing::new(quote(password.expose()).ok_or(ImapError::AuthFailed)?);
                let command = Zeroizing::new(format!("LOGIN {user} {}", password.as_str()));
                self.run(&command)
                    .await
                    .map_err(|_| ImapError::AuthFailed)?;
            }
            ImapAuth::OAuth2 { user, access_token } => {
                if !safe_string(&user) || !safe_string(access_token.expose()) {
                    return Err(ImapError::AuthFailed);
                }
                let payload = Zeroizing::new(format!(
                    "user={user}\x01auth=Bearer {}\x01\x01",
                    access_token.expose()
                ));
                let tag = self
                    .send("AUTHENTICATE XOAUTH2")
                    .await
                    .map_err(|_| ImapError::AuthFailed)?;
                let (reply, _) = self.response().await.map_err(|_| ImapError::AuthFailed)?;
                if !matches!(reply, Response::Continue { .. }) {
                    return Err(ImapError::AuthFailed);
                }
                let encoded = Zeroizing::new(STANDARD.encode(payload.as_bytes()));
                self.write_line(encoded.as_bytes())
                    .await
                    .map_err(|_| ImapError::AuthFailed)?;
                self.finish(&tag, true)
                    .await
                    .map_err(|_| ImapError::AuthFailed)?;
            }
        }
        Ok(())
    }

    pub(crate) async fn run(&mut self, command: &str) -> DriverResult<Vec<Response<'static>>> {
        let tag = self.send(command).await?;
        self.finish(&tag, false).await
    }

    async fn send(&mut self, command: &str) -> DriverResult<String> {
        self.command = self.command.checked_add(1).ok_or(DriverError::Broken)?;
        let tag = format!("R{}", self.command);
        self.peer
            .write_all(tag.as_bytes())
            .await
            .map_err(|_| DriverError::Broken)?;
        self.peer
            .write_all(b" ")
            .await
            .map_err(|_| DriverError::Broken)?;
        self.write_line(command.as_bytes()).await?;
        Ok(tag)
    }

    async fn write_line(&mut self, bytes: &[u8]) -> DriverResult<()> {
        self.peer
            .write_all(bytes)
            .await
            .map_err(|_| DriverError::Broken)?;
        self.peer
            .write_all(b"\r\n")
            .await
            .map_err(|_| DriverError::Broken)?;
        self.peer.flush().await.map_err(|_| DriverError::Broken)
    }

    async fn finish(&mut self, tag: &str, mut oauth: bool) -> DriverResult<Vec<Response<'static>>> {
        let mut bytes = 0;
        let mut responses = Vec::new();
        for _ in 0..MAX_REPLY_LINES {
            let (response, consumed) = self.response().await?;
            bytes += consumed;
            if bytes > MAX_COMMAND_BYTES {
                return Err(DriverError::Broken);
            }
            match response {
                Response::Done {
                    tag: response_tag,
                    status,
                    ..
                } => {
                    if response_tag.0 != tag {
                        return Err(DriverError::Broken);
                    }
                    return if status == Status::Ok {
                        Ok(responses)
                    } else {
                        Err(DriverError::Rejected)
                    };
                }
                Response::Continue { .. } if oauth => {
                    oauth = false;
                    self.write_line(b"").await?;
                }
                Response::Continue { .. } => return Err(DriverError::Broken),
                other => responses.push(other),
            }
        }
        Err(DriverError::Broken)
    }

    async fn response(&mut self) -> DriverResult<(Response<'static>, usize)> {
        let mut frame = Vec::new();
        let mut depth = 0usize;
        for _ in 0..1024 {
            let start = frame.len();
            loop {
                let ready = self
                    .peer
                    .fill_buf()
                    .await
                    .map_err(|_| DriverError::Broken)?;
                if ready.is_empty() {
                    return Err(DriverError::Broken);
                }
                let newline = ready.iter().position(|byte| *byte == b'\n');
                let count = newline.map_or(ready.len(), |index| index + 1);
                if frame.len() + count > MAX_RESPONSE {
                    return Err(DriverError::Broken);
                }
                frame.extend_from_slice(&ready[..count]);
                self.peer.consume(count);
                if newline.is_some() {
                    break;
                }
            }
            check_nesting(&frame[start..], &mut depth)?;
            let Some(literal) = literal_length(&frame[start..])? else {
                let (remaining, response) =
                    Response::from_bytes(&frame).map_err(|_| DriverError::Broken)?;
                if !remaining.is_empty() {
                    return Err(DriverError::Broken);
                }
                return Ok((response.into_owned(), frame.len()));
            };
            let end = frame
                .len()
                .checked_add(literal)
                .ok_or(DriverError::Broken)?;
            if end > MAX_RESPONSE {
                return Err(DriverError::Broken);
            }
            let start = frame.len();
            frame.resize(end, 0);
            self.peer
                .read_exact(&mut frame[start..])
                .await
                .map_err(|_| DriverError::Broken)?;
        }
        Err(DriverError::Broken)
    }
}

fn literal_length(line: &[u8]) -> DriverResult<Option<usize>> {
    let Some(end) = line.strip_suffix(b"}\r\n") else {
        return Ok(None);
    };
    let Some(start) = end.iter().rposition(|byte| *byte == b'{') else {
        return Ok(None);
    };
    let digits = &end[start + 1..];
    if digits.is_empty() || !digits.iter().all(u8::is_ascii_digit) {
        return Ok(None);
    }
    let digits = std::str::from_utf8(digits).map_err(|_| DriverError::Broken)?;
    digits.parse().map(Some).map_err(|_| DriverError::Broken)
}

fn check_nesting(line: &[u8], depth: &mut usize) -> DriverResult<()> {
    let mut escaped = false;
    let mut quoted = false;
    for &byte in line {
        match (escaped, quoted, byte) {
            (true, _, _) => escaped = false,
            (false, true, b'\\') => escaped = true,
            (false, _, b'"') => quoted = !quoted,
            (false, false, b'(') => {
                *depth += 1;
                if *depth > 80 {
                    return Err(DriverError::Broken);
                }
            }
            (false, false, b')') => *depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    Ok(())
}

async fn tls<S: Socket + 'static>(
    tcp: S,
    config: &ImapConfig,
) -> Result<tokio_rustls::client::TlsStream<S>> {
    let certificates = rustls_native_certs::load_native_certs();
    let mut roots = RootCertStore::empty();
    roots.add_parsable_certificates(certificates.certs);
    for root in &config.extra_trust_roots {
        roots
            .add(root.clone())
            .map_err(|_| ImapError::ConnectionFailed)?;
    }
    let tls = ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|_| ImapError::ConnectionFailed)?
    .with_root_certificates(roots)
    .with_no_client_auth();
    let server =
        ServerName::try_from(config.host.clone()).map_err(|_| ImapError::ConnectionFailed)?;
    TlsConnector::from(Arc::new(tls))
        .connect(server, tcp)
        .await
        .map_err(|_| ImapError::ConnectionFailed)
}

pub(crate) fn safe_string(value: &str) -> bool {
    !value.is_empty() && value.len() <= 8192 && !value.chars().any(char::is_control)
}

pub(crate) fn quote(value: &str) -> Option<String> {
    safe_string(value).then(|| format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\"")))
}
