//! Named channel providers over authenticated HTTP and signed inbound payloads.

mod discord;
mod slack;
mod telegram;

pub use discord::{Discord, DiscordOptions};
pub use slack::{Slack, SlackOptions};
pub use telegram::{Telegram, TelegramOptions, TelegramParseMode};
