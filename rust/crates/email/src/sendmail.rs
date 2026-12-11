use std::{
    path::PathBuf,
    process::Stdio,
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};

use molecule_api::{
    analytics::{ANALYTICS, Event},
    bond::Registry,
    email::{EmailError, EmailTransport, Message, SendFuture, SendResult},
};
use serde_json::{Map, Value};
use tokio::{io::AsyncWriteExt, process::Command};
use uuid::Uuid;

use crate::smtp::{format_mime_with_headers, mime_message};

pub struct SendmailConfig {
    pub path: PathBuf,
    pub timeout: Duration,
}

impl Default for SendmailConfig {
    fn default() -> Self {
        Self {
            path: "/usr/sbin/sendmail".into(),
            timeout: Duration::from_secs(30),
        }
    }
}

pub struct Sendmail {
    config: SendmailConfig,
    registry: Weak<Registry>,
    reported_at: Mutex<Option<Instant>>,
}

impl Sendmail {
    pub fn new(config: SendmailConfig) -> Result<Self, EmailError> {
        if config.path.as_os_str().is_empty() || config.timeout.is_zero() {
            return Err(EmailError::InvalidConfig);
        }
        Ok(Self {
            config,
            registry: Weak::new(),
            reported_at: Mutex::new(None),
        })
    }

    pub fn from_env() -> Result<Self, EmailError> {
        let config = SendmailConfig::default();
        let path = std::env::var_os("SENDMAIL_PATH")
            .filter(|path| !path.is_empty())
            .map_or(config.path, PathBuf::from);
        Self::new(SendmailConfig { path, ..config })
    }

    pub fn with_analytics(mut self, registry: &Arc<Registry>) -> Self {
        self.registry = Arc::downgrade(registry);
        self
    }

    async fn deliver(
        &self,
        message: Message,
        headers: http::HeaderMap,
    ) -> Result<SendResult, EmailError> {
        let message_id = format!("<{}@molecule.local>", Uuid::new_v4());
        let encoded = mime_message(message, &message_id)?;
        let raw = format_mime_with_headers(&encoded, &headers)?;
        let envelope = encoded.envelope();
        let from = envelope
            .from()
            .ok_or(EmailError::InvalidMessage)?
            .to_string();
        let recipients = envelope
            .to()
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>();
        let bytes = unix_newlines(&raw);
        tokio::time::timeout(self.config.timeout, async {
            let mut child = Command::new(&self.config.path)
                .args(["-i", "-f", &from, "--"])
                .args(&recipients)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .map_err(|_| EmailError::ConnectionFailed)?;
            let mut stdin = child.stdin.take().ok_or(EmailError::SendFailed)?;
            let written = stdin.write_all(&bytes).await;
            drop(stdin);
            let exit = child.wait().await.map_err(|_| EmailError::SendFailed)?;
            if written.is_err() || !exit.success() {
                return Err(EmailError::SendFailed);
            }
            Ok(SendResult {
                accepted: recipients,
                rejected: Vec::new(),
                message_id: Some(message_id),
                response: Some("Messages queued for delivery".to_owned()),
            })
        })
        .await
        .map_err(|_| EmailError::Timeout)?
    }

    fn track_failure(&self, error: EmailError) {
        let Some(analytics) = self
            .registry
            .upgrade()
            .and_then(|registry| registry.get(ANALYTICS))
        else {
            return;
        };
        let now = Instant::now();
        let Ok(mut reported_at) = self.reported_at.lock() else {
            return;
        };
        if reported_at.is_some_and(|at| now.duration_since(at) < Duration::from_secs(30)) {
            return;
        }
        *reported_at = Some(now);
        let properties = Map::from_iter([
            (
                "bond".to_owned(),
                Value::String("emails-sendmail".to_owned()),
            ),
            ("operation".to_owned(), Value::String("send".to_owned())),
            (
                "errorName".to_owned(),
                Value::String("SendmailError".to_owned()),
            ),
            ("detail".to_owned(), Value::String(error.to_string())),
        ]);
        tokio::spawn(async move {
            let _result = analytics
                .track(Event {
                    name: "bond.failure".to_owned(),
                    properties: Some(properties),
                    ..Event::default()
                })
                .await;
        });
    }
}

impl EmailTransport for Sendmail {
    fn send_mail(&self, message: Message) -> SendFuture<'_> {
        self.send_mail_with_headers(message, http::HeaderMap::new())
    }

    fn send_mail_with_headers(&self, message: Message, headers: http::HeaderMap) -> SendFuture<'_> {
        Box::pin(async move {
            let result = self.deliver(message, headers).await;
            if let Err(error) = result {
                self.track_failure(error);
            }
            result
        })
    }
}

fn unix_newlines(bytes: &[u8]) -> Vec<u8> {
    bytes
        .iter()
        .copied()
        .enumerate()
        .filter_map(|(index, byte)| {
            (byte != b'\r' || bytes.get(index + 1) != Some(&b'\n')).then_some(byte)
        })
        .collect()
}
