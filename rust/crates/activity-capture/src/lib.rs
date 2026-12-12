//! Activity recording for explicitly configured delivery sinks.

mod channel;
mod event;
mod http_sink;
mod push;
mod setup;
mod sms;
mod webhook;

pub use channel::ChannelCapture;
pub use http_sink::{HttpSink, HttpSinkOptions};
pub use push::PushCapture;
pub use setup::{Mode, install, setup_from_environment};
pub use sms::SmsCapture;
pub use webhook::WebhookCapture;
