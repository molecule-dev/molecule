//! Named channel providers over authenticated HTTP and signed inbound payloads.

mod discord;
mod graph;
mod messenger;
mod slack;
mod telegram;
mod whatsapp;

pub use discord::{Discord, DiscordDelivery, DiscordOptions, DiscordRest};
pub use graph::GraphOptions;
pub use messenger::{MessagingType, Messenger};
pub use slack::{
    DEFAULT_ENDPOINT as DEFAULT_SLACK_ENDPOINT,
    DEFAULT_TOLERANCE_SECONDS as DEFAULT_SLACK_TOLERANCE_SECONDS, Slack, SlackOptions,
};
pub use telegram::{Telegram, TelegramOptions, TelegramParseMode};
pub use whatsapp::{Template, WhatsApp};
