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
pub use slack::{Slack, SlackOptions};
pub use telegram::{Telegram, TelegramOptions, TelegramParseMode};
pub use whatsapp::{Template, WhatsApp};
