use std::{num::NonZeroU16, time::Duration};

use molecule_api::{bond::Registry, config::CONFIG, queue::QueueError, secrets::SecretValue};
use url::Url;

/// Optional RabbitMQ connection overrides. Configuration and diagnostics never expose credentials.
#[derive(Clone, Debug, Default)]
pub struct RabbitMqOptions {
    pub url: Option<SecretValue>,
    pub host: Option<String>,
    pub port: Option<NonZeroU16>,
    pub username: Option<SecretValue>,
    pub password: Option<SecretValue>,
    pub virtual_host: Option<String>,
    pub prefetch: Option<NonZeroU16>,
    pub connect_timeout: Option<Duration>,
}

pub(super) struct Settings {
    pub(super) url: SecretValue,
    pub(super) prefetch: Option<NonZeroU16>,
    pub(super) connect_timeout: Duration,
}

impl Settings {
    pub(super) fn from_registry(
        options: RabbitMqOptions,
        registry: &Registry,
    ) -> Result<Self, QueueError> {
        if let Some(provider) = registry.get(CONFIG) {
            Self::resolve(options, |name| provider.get(name))
        } else {
            Self::from_environment(options)
        }
    }

    pub(super) fn from_environment(options: RabbitMqOptions) -> Result<Self, QueueError> {
        Self::resolve(options, |name| {
            std::env::var(name).ok().map(SecretValue::new)
        })
    }

    fn resolve(
        options: RabbitMqOptions,
        read: impl Fn(&str) -> Option<SecretValue>,
    ) -> Result<Self, QueueError> {
        let connect_timeout = options.connect_timeout.unwrap_or(Duration::from_secs(8));
        if connect_timeout.is_zero() {
            return Err(QueueError::UnsupportedOption);
        }
        let url = match options
            .url
            .filter(|value| !value.expose().is_empty())
            .or_else(|| read("RABBITMQ_URL").filter(|value| !value.expose().is_empty()))
        {
            Some(url) => url,
            None => {
                let mut url = Url::parse("amqp://localhost").expect("fixed RabbitMQ endpoint");
                let host = text(options.host, "RABBITMQ_HOST", &read, "localhost");
                let port = match (options.port, read("RABBITMQ_PORT")) {
                    (Some(port), _) => port.get(),
                    (None, Some(value)) => value
                        .expose()
                        .parse::<NonZeroU16>()
                        .map_err(|_| QueueError::UnsupportedOption)?
                        .get(),
                    (None, None) => 5672,
                };
                let username = secret(options.username, "RABBITMQ_USER", &read, "guest");
                let password = secret(options.password, "RABBITMQ_PASSWORD", &read, "guest");
                let vhost = text(options.virtual_host, "RABBITMQ_VHOST", &read, "/");
                url.set_host(Some(&host))
                    .map_err(|_| QueueError::UnsupportedOption)?;
                url.set_port(Some(port))
                    .map_err(|_| QueueError::UnsupportedOption)?;
                url.set_username(username.expose())
                    .map_err(|_| QueueError::UnsupportedOption)?;
                url.set_password(Some(password.expose()))
                    .map_err(|_| QueueError::UnsupportedOption)?;
                url.path_segments_mut()
                    .map_err(|_| QueueError::UnsupportedOption)?
                    .clear()
                    .push(vhost.strip_prefix('/').unwrap_or(&vhost));
                SecretValue::new(url.to_string())
            }
        };
        Self::with_url(url, options.prefetch, connect_timeout)
    }

    pub(super) fn with_url(
        url: SecretValue,
        prefetch: Option<NonZeroU16>,
        connect_timeout: Duration,
    ) -> Result<Self, QueueError> {
        let parsed = Url::parse(url.expose()).map_err(|_| QueueError::UnsupportedOption)?;
        if !matches!(parsed.scheme(), "amqp" | "amqps")
            || parsed.host().is_none()
            || parsed.fragment().is_some()
        {
            return Err(QueueError::UnsupportedOption);
        }
        Ok(Self {
            url,
            prefetch,
            connect_timeout,
        })
    }
}

fn secret(
    explicit: Option<SecretValue>,
    key: &str,
    read: &impl Fn(&str) -> Option<SecretValue>,
    default: &str,
) -> SecretValue {
    explicit
        .or_else(|| read(key))
        .unwrap_or_else(|| SecretValue::new(default))
}

fn text(
    explicit: Option<String>,
    key: &str,
    read: &impl Fn(&str) -> Option<SecretValue>,
    default: &str,
) -> String {
    explicit.unwrap_or_else(|| {
        read(key).map_or_else(|| default.to_owned(), |value| value.expose().to_owned())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_url_wins_over_ambient_and_separate_fields_are_encoded() {
        let preferred = SecretValue::new("amqp://localhost:5679/rust-unit");
        let options = RabbitMqOptions {
            url: Some(preferred.clone()),
            ..RabbitMqOptions::default()
        };
        let selected = Settings::resolve(options, |_| {
            panic!("explicit URL must skip ambient lookups")
        })
        .unwrap();
        assert_eq!(selected.url.expose(), preferred.expose());

        let options = RabbitMqOptions {
            host: Some("127.0.0.1".to_owned()),
            username: Some(SecretValue::new("rust:user")),
            password: Some(SecretValue::new("rust@dummy")),
            virtual_host: Some("rust/team".to_owned()),
            ..RabbitMqOptions::default()
        };
        let selected = Settings::resolve(options, |key| {
            (key == "RABBITMQ_PORT").then(|| SecretValue::new("5679"))
        })
        .unwrap();
        let parsed = Url::parse(selected.url.expose()).unwrap();
        assert_eq!(parsed.host_str(), Some("127.0.0.1"));
        assert_eq!(parsed.port(), Some(5679));
        assert_eq!(parsed.username(), "rust%3Auser");
        assert_eq!(parsed.password(), Some("rust%40dummy"));
        assert_eq!(parsed.path(), "/rust%2Fteam");
        assert!(!format!("{:?}", selected.url).contains("rust%40dummy"));
    }
}
