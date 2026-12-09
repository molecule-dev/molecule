use std::sync::{Arc, Once, Weak};

use molecule_api::activity::{self, ACTIVITY, ActivityEvent, ActivityFuture, ActivitySink};
use molecule_api::bond::{Category, Registry};
use molecule_api::channel::CHANNEL;
use molecule_api::config::CONFIG;
use molecule_api::email::EMAILS;
use molecule_api::http::HttpError;
use molecule_api::push::PUSH;
use molecule_api::sms::SMS;
use molecule_api::webhook::WEBHOOK;
use molecule_api_email::Capture;

use crate::http_sink::configured;
use crate::{ChannelCapture, HttpSink, HttpSinkOptions, PushCapture, SmsCapture, WebhookCapture};

const SETUP: Category<Once> = Category::new("activity-capture");

/// Route outgoing effects to capture only or also deliver through the configured provider.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Mode {
    #[default]
    Intercept,
    Tee,
}

impl Mode {
    fn delivery<T>(self, provider: T) -> Option<T> {
        (self == Self::Tee).then_some(provider)
    }
}

/// Configure the HTTP sink when the hosting app explicitly supplies an activity URL.
pub fn setup_from_environment(registry: &Arc<Registry>) -> Result<bool, HttpError> {
    let config = registry.get(CONFIG);
    if configured(None, config.as_deref(), "MOLECULE_ACTIVITY_URL").is_none() {
        return Ok(false);
    }
    let mode = if configured(None, config.as_deref(), "MOLECULE_ACTIVITY_MODE").as_deref()
        == Some("tee")
    {
        Mode::Tee
    } else {
        Mode::Intercept
    };
    let sink = Arc::new(HttpSink::for_application(
        registry,
        HttpSinkOptions::default(),
    )?);
    Ok(install(registry, sink, mode))
}

/// Install capture once, after bonding the application's actual delivery providers.
/// Calls for the same application wait for the first installation to finish.
pub fn install(registry: &Arc<Registry>, sink: Arc<dyn ActivitySink>, mode: Mode) -> bool {
    let once = registry.get_or_bond(SETUP, Arc::new(Once::new()));
    let mut installed = false;
    once.call_once(|| {
        registry.bond(ACTIVITY, sink);
        let sink: Arc<dyn ActivitySink> = Arc::new(RegistrySink(Arc::downgrade(registry)));
        if let Some(provider) = registry.get(EMAILS) {
            registry.bond(
                EMAILS,
                Arc::new(Capture::with_sink(sink.clone(), mode.delivery(provider))),
            );
        }
        if let Some(provider) = registry.get(SMS) {
            registry.bond(
                SMS,
                Arc::new(SmsCapture::from_registry(registry, mode.delivery(provider))),
            );
        }
        if let Some(provider) = registry.get(PUSH) {
            registry.bond(
                PUSH,
                Arc::new(PushCapture::from_registry(
                    registry,
                    mode.delivery(provider),
                )),
            );
        }
        if let Some(provider) = registry.get(WEBHOOK) {
            registry.bond(
                WEBHOOK,
                Arc::new(WebhookCapture::from_registry(
                    registry,
                    mode.delivery(provider),
                )),
            );
        }
        if let Some(provider) = registry.get(CHANNEL) {
            registry.bond(
                CHANNEL,
                Arc::new(ChannelCapture::from_registry(
                    registry,
                    mode.delivery(provider),
                )),
            );
        }
        for (name, provider) in registry.named(CHANNEL) {
            registry.bond_named(
                CHANNEL,
                name,
                Arc::new(ChannelCapture::from_registry(
                    registry,
                    mode.delivery(provider),
                )),
            );
        }
        installed = true;
    });
    installed
}

struct RegistrySink(Weak<Registry>);

impl ActivitySink for RegistrySink {
    fn record(&self, event: ActivityEvent) -> ActivityFuture<'_> {
        Box::pin(async move {
            if let Some(registry) = self.0.upgrade() {
                activity::record(&registry, event).await;
            }
            Ok(())
        })
    }
}
