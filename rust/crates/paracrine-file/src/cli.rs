//! Harness-independent commands for the same SQLite mailbox used by the file bond.

use std::{collections::HashMap, path::Path};

use chrono::{DateTime, NaiveDate, Utc};
use molecule_api::paracrine::{Error, MessageId, Query, SendInput, Store};
use serde::Serialize;

use crate::{FileStore, iso};

const USAGE: &str = concat!(
    "usage: paracrine <send|recv|ack|reads|status> …  ",
    "(send --from A --to B|--to * body; recv --for A [--unread]; ",
    "ack --for A <id…>; reads <id>; status)"
);

/// An actionable command-line error or a failure from the shared mailbox.
#[derive(Debug)]
pub enum CliError {
    Usage,
    Argument(String),
    Store(Error),
    Output(serde_json::Error),
}

impl CliError {
    /// Process status used by the original `paracrine` command.
    pub const fn exit_code(&self) -> u8 {
        match self {
            Self::Usage => 2,
            _ => 1,
        }
    }
}

impl std::fmt::Display for CliError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Usage => formatter.write_str(USAGE),
            Self::Argument(message) => formatter.write_str(message),
            Self::Store(error) => error.fmt(formatter),
            Self::Output(_) => formatter.write_str("could not serialize mailbox output"),
        }
    }
}

impl std::error::Error for CliError {}

impl From<Error> for CliError {
    fn from(error: Error) -> Self {
        Self::Store(error)
    }
}

/// Execute one command, returning JSON lines by default and human-readable lines with `--text`.
pub async fn run(arguments: &[String], root: Option<&Path>) -> Result<Vec<String>, CliError> {
    let (command, arguments) = arguments.split_first().ok_or(CliError::Usage)?;
    let command = command.as_str();
    if !matches!(command, "send" | "recv" | "ack" | "reads" | "status") {
        return Err(CliError::Usage);
    }
    let arguments = Arguments::parse(arguments);
    let store = FileStore::open_configured(root).await?;
    let result = execute(&store, command, &arguments).await;
    store.close().await;
    result
}

async fn execute(
    store: &FileStore,
    command: &str,
    arguments: &Arguments<'_>,
) -> Result<Vec<String>, CliError> {
    let text = arguments.switch("text");
    match command {
        "send" => {
            let body = arguments.rest.join(" ");
            if body.is_empty() {
                return Err(argument("a message body is required: send … <body>"));
            }
            let sent = store
                .send(SendInput {
                    from: arguments.string("from")?.to_owned().try_into()?,
                    to: arguments.string("to")?.to_owned().try_into()?,
                    subject: arguments
                        .flags
                        .get("subject")
                        .map(|value| value.unwrap_or("true").to_owned()),
                    body,
                    thread_id: arguments.optional_string("thread")?.map(str::to_owned),
                })
                .await?;
            render(text, &sent, || {
                format!("sent {} -> {}", sent.id.as_str(), sent.content.to.as_str())
            })
            .map(|line| vec![line])
        }
        "recv" => {
            let messages = store
                .receive(Query {
                    recipient: arguments.string("for")?.to_owned().try_into()?,
                    since: arguments
                        .optional_string("since")?
                        .map(parse_since)
                        .transpose()?,
                    unread_only: arguments.switch("unread"),
                    subject_prefix: arguments.optional_string("prefix")?.map(str::to_owned),
                })
                .await?;
            if messages.is_empty() {
                return Ok(empty(text, "(no messages)"));
            }
            messages
                .into_iter()
                .map(|message| {
                    render(text, &message, || {
                        let subject = message
                            .content
                            .subject
                            .as_ref()
                            .map_or_else(String::new, |subject| format!(" — {subject}"));
                        format!(
                            "{} {} -> {}{}\n{}",
                            iso(message.sent_at),
                            message.content.from.as_str(),
                            message.content.to.as_str(),
                            subject,
                            message.content.body
                        )
                    })
                })
                .collect()
        }
        "ack" => {
            if arguments.rest.is_empty() {
                return Err(argument("ack needs at least one message id"));
            }
            let by = arguments.string("for")?.to_owned().try_into()?;
            for message_id in &arguments.rest {
                store
                    .ack(&MessageId::try_from((*message_id).to_owned())?, &by)
                    .await?;
            }
            Ok(vec![format!(
                "acked {} message(s) for {}",
                arguments.rest.len(),
                by.as_str()
            )])
        }
        "reads" => {
            let [message_id] = arguments.rest.as_slice() else {
                return Err(argument("reads needs exactly one message id"));
            };
            let receipts = store.reads(&(*message_id).to_owned().try_into()?).await?;
            if receipts.is_empty() {
                return Ok(empty(text, "(no receipts)"));
            }
            receipts
                .into_iter()
                .map(|receipt| {
                    render(text, &receipt, || {
                        format!("read by {} at {}", receipt.by, iso(receipt.at))
                    })
                })
                .collect()
        }
        "status" => {
            let unreadable = store.unreadable_legacy_files().await?;
            let status = serde_json::json!({ "unreadableLegacyFiles": unreadable });
            render(text, &status, || {
                if unreadable.is_empty() {
                    "(no unreadable legacy files)".to_owned()
                } else {
                    unreadable.join("\n")
                }
            })
            .map(|line| vec![line])
        }
        _ => Err(CliError::Usage),
    }
}

fn parse_since(value: &str) -> Result<DateTime<Utc>, CliError> {
    if let Ok(instant) = DateTime::parse_from_rfc3339(value) {
        return Ok(instant.with_timezone(&Utc));
    }
    NaiveDate::parse_from_str(value, "%Y-%m-%d")
        .ok()
        .and_then(|date| date.and_hms_opt(0, 0, 0))
        .map(|date| date.and_utc())
        .ok_or_else(|| argument("invalid paracrine 'since' instant"))
}

fn render(
    text: bool,
    value: &impl Serialize,
    display: impl FnOnce() -> String,
) -> Result<String, CliError> {
    if text {
        return Ok(display());
    }
    serde_json::to_string(value).map_err(CliError::Output)
}

fn empty(text: bool, description: &str) -> Vec<String> {
    vec![if text { description } else { "[]" }.to_owned()]
}

fn argument(message: &str) -> CliError {
    CliError::Argument(message.to_owned())
}

#[derive(Default)]
struct Arguments<'a> {
    flags: HashMap<&'a str, Option<&'a str>>,
    rest: Vec<&'a str>,
}

impl<'a> Arguments<'a> {
    fn parse(input: &'a [String]) -> Self {
        let mut arguments = Self::default();
        let mut input = input.iter().map(String::as_str).peekable();
        while let Some(argument) = input.next() {
            if let Some(flag) = argument.strip_prefix("--") {
                let value = input.next_if(|value| !value.starts_with("--"));
                arguments.flags.insert(flag, value);
            } else {
                arguments.rest.push(argument);
            }
        }
        arguments
    }

    fn switch(&self, name: &str) -> bool {
        self.flags.get(name) == Some(&None)
    }

    fn string(&self, name: &str) -> Result<&'a str, CliError> {
        self.flags
            .get(name)
            .copied()
            .flatten()
            .filter(|value| !value.is_empty())
            .ok_or_else(|| CliError::Argument(format!("--{name} <value> is required")))
    }

    fn optional_string(&self, name: &str) -> Result<Option<&'a str>, CliError> {
        self.flags
            .contains_key(name)
            .then(|| self.string(name))
            .transpose()
    }
}
