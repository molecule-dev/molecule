use std::{collections::HashSet, future::Future, pin::Pin, time::Duration};

use imap_proto::{Capability, MailboxDatum, NameAttribute, Response};
use tokio::{sync::Mutex, time::timeout};

use crate::{
    FullMessage, ImapConfig, ImapError, ImapFolder, ListMessagesOptions, MessageSummary, Result,
    message,
    transport::{Driver, DriverError, MAX_MESSAGE, quote},
};

type Operation<'a, T> = Pin<Box<dyn Future<Output = Result<T>> + Send + 'a>>;
const MAX_PAGE: usize = 1000;

pub struct ImapClient {
    connection: Mutex<Option<Connection>>,
    timeout: Duration,
}

struct Connection {
    driver: Driver,
    folder: Option<String>,
}

pub async fn connect_imap(config: ImapConfig) -> Result<ImapClient> {
    let io_timeout = config.timeout;
    let driver = timeout(io_timeout, Driver::connect(config))
        .await
        .map_err(|_| ImapError::ConnectionFailed)??;
    Ok(ImapClient {
        connection: Mutex::new(Some(Connection {
            driver,
            folder: None,
        })),
        timeout: io_timeout,
    })
}

impl ImapClient {
    async fn transact<T: Send>(
        &self,
        action: impl for<'a> FnOnce(&'a mut Connection) -> Operation<'a, T>,
    ) -> Result<T> {
        let mut slot = self.connection.lock().await;
        let mut connection = slot.take().ok_or(ImapError::NotConnected)?;
        let result = timeout(self.timeout, action(&mut connection))
            .await
            .map_err(|_| ImapError::ProtocolError)?;
        if result.as_ref().err() != Some(&ImapError::ProtocolError) {
            *slot = Some(connection);
        }
        result
    }

    pub async fn list_folders(&self) -> Result<Vec<ImapFolder>> {
        self.transact(|connection| {
            Box::pin(async {
                let subscribed = connection
                    .driver
                    .run("LSUB \"\" \"*\"")
                    .await
                    .map_err(protocol_error)?
                    .into_iter()
                    .filter_map(|response| match response {
                        Response::MailboxData(MailboxDatum::List { name, .. }) => Some(name),
                        _ => None,
                    })
                    .collect::<HashSet<_>>();
                let names = connection
                    .driver
                    .run("LIST \"\" \"*\"")
                    .await
                    .map_err(protocol_error)?;
                let result = names
                    .into_iter()
                    .filter_map(|response| match response {
                        Response::MailboxData(MailboxDatum::List {
                            name,
                            delimiter,
                            name_attributes,
                        }) => {
                            let path = name;
                            let delimiter = delimiter
                                .as_deref()
                                .filter(|separator| !separator.is_empty())
                                .unwrap_or("/");
                            let special_use = name_attributes
                                .iter()
                                .find_map(folder_special_use)
                                .or_else(|| {
                                    path.eq_ignore_ascii_case("inbox").then(|| "\\Inbox".into())
                                });
                            Some(ImapFolder {
                                path: path.to_string(),
                                name: path.rsplit(delimiter).next().unwrap_or(&path).into(),
                                delimiter: delimiter.into(),
                                special_use,
                                subscribed: subscribed.contains(&path),
                            })
                        }
                        _ => None,
                    })
                    .collect();
                Ok(result)
            })
        })
        .await
    }

    pub async fn select_folder(&self, folder: &str) -> Result<()> {
        let folder = folder.to_owned();
        self.transact(move |connection| Box::pin(async move { connection.select(folder).await }))
            .await
    }

    pub async fn list_messages(&self, options: ListMessagesOptions) -> Result<Vec<MessageSummary>> {
        self.transact(move |connection| {
            Box::pin(async move {
                let search = search_query(&options)?;
                if connection.folder.as_deref() != Some(options.folder.as_str()) {
                    connection.select(options.folder).await?;
                }
                let replies = connection
                    .driver
                    .run(&search)
                    .await
                    .map_err(protocol_error)?;
                let mut uids = replies
                    .into_iter()
                    .filter_map(|response| match response {
                        Response::MailboxData(MailboxDatum::Search(uids)) => Some(uids),
                        _ => None,
                    })
                    .flatten()
                    .collect::<Vec<_>>();
                uids.sort_unstable_by(|a, b| b.cmp(a));
                uids.dedup();
                let page = uids
                    .into_iter()
                    .skip(options.offset)
                    .take(options.limit.min(MAX_PAGE))
                    .collect::<Vec<_>>();
                if page.is_empty() {
                    return Ok(Vec::new());
                }
                let records = page
                    .iter()
                    .map(u32::to_string)
                    .collect::<Vec<_>>()
                    .join(",");
                let command = format!(
                    "UID FETCH {records} (UID FLAGS INTERNALDATE BODYSTRUCTURE BODY.PEEK[HEADER])"
                );
                let fetches = connection
                    .driver
                    .run(&command)
                    .await
                    .map_err(protocol_error)?;
                let mut results = fetches
                    .into_iter()
                    .filter_map(|response| match response {
                        Response::Fetch(_, attrs) => {
                            message::summary(&attrs).filter(|summary| page.contains(&summary.uid))
                        }
                        _ => None,
                    })
                    .collect::<Vec<_>>();
                results.sort_unstable_by_key(|summary| std::cmp::Reverse(summary.uid));
                results.dedup_by_key(|summary| summary.uid);
                Ok(results)
            })
        })
        .await
    }

    pub async fn fetch_message(&self, uid: u32) -> Result<FullMessage> {
        self.transact(move |connection| {
            Box::pin(async move {
                connection.require_folder()?;
                let record = uid_string(uid)?;
                let command = format!(
                    "UID FETCH {record} (UID INTERNALDATE RFC822.SIZE BODY.PEEK[]<0.{}>)",
                    MAX_MESSAGE + 1
                );
                let replies = connection
                    .driver
                    .run(&command)
                    .await
                    .map_err(protocol_error)?;
                let record = replies
                    .iter()
                    .find_map(|response| {
                        match response {
                    Response::Fetch(_, attrs) if attrs.iter().any(|value| matches!(
                        value, imap_proto::AttributeValue::Uid(message_uid) if *message_uid == uid
                    )) => Some(attrs),
                    _ => None,
                }
                    })
                    .ok_or(ImapError::MessageNotFound)?;
                message::full_message(uid, record)
            })
        })
        .await
    }

    pub async fn mark_read(&self, uid: u32) -> Result<()> {
        self.set_flag(uid, "+FLAGS.SILENT (\\Seen)").await
    }

    pub async fn mark_unread(&self, uid: u32) -> Result<()> {
        self.set_flag(uid, "-FLAGS.SILENT (\\Seen)").await
    }

    async fn set_flag(&self, uid: u32, flags: &'static str) -> Result<()> {
        self.transact(move |connection| {
            Box::pin(async move {
                connection.require_folder()?;
                connection.store(uid_string(uid)?, flags).await
            })
        })
        .await
    }

    pub async fn move_message(&self, uid: u32, folder: &str) -> Result<()> {
        let folder = quote(folder).ok_or(ImapError::FolderNotFound)?;
        self.transact(move |connection| {
            Box::pin(async move {
                connection.require_folder()?;
                let uid = uid_string(uid)?;
                connection
                    .driver
                    .run(&format!("UID MOVE {uid} {folder}"))
                    .await
                    .map_err(folder_error)?;
                Ok(())
            })
        })
        .await
    }

    pub async fn delete_message(&self, uid: u32) -> Result<()> {
        self.transact(move |connection| {
            Box::pin(async move {
                connection.require_folder()?;
                let uid = uid_string(uid)?;
                let replies = connection
                    .driver
                    .run("CAPABILITY")
                    .await
                    .map_err(protocol_error)?;
                let uidplus = replies.into_iter().any(|reply| match reply {
                    Response::Capabilities(capabilities) => {
                        capabilities.iter().any(|capability| match capability {
                            Capability::Atom(cap) => {
                                cap.eq_ignore_ascii_case("UIDPLUS")
                                    || cap.eq_ignore_ascii_case("IMAP4rev2")
                            }
                            _ => false,
                        })
                    }
                    _ => false,
                });
                if !uidplus {
                    return Err(ImapError::ProtocolError);
                }
                connection
                    .store(uid.clone(), "+FLAGS.SILENT (\\Deleted)")
                    .await?;
                connection
                    .driver
                    .run(&format!("UID EXPUNGE {uid}"))
                    .await
                    .map_err(protocol_error)?;
                Ok(())
            })
        })
        .await
    }

    pub async fn disconnect(&self) {
        let connection = self.connection.lock().await.take();
        if let Some(mut connection) = connection {
            let _ = timeout(self.timeout, connection.driver.run("LOGOUT")).await;
        }
    }
}

impl Connection {
    async fn select(&mut self, folder: String) -> Result<()> {
        let quoted = quote(&folder).ok_or(ImapError::FolderNotFound)?;
        self.folder = None;
        self.driver
            .run(&format!("SELECT {quoted}"))
            .await
            .map_err(folder_error)?;
        self.folder = Some(folder);
        Ok(())
    }

    fn require_folder(&self) -> Result<()> {
        self.folder
            .as_ref()
            .map(|_| ())
            .ok_or(ImapError::NoFolderSelected)
    }

    async fn store(&mut self, uid: String, flags: &str) -> Result<()> {
        self.driver
            .run(&format!("UID STORE {uid} {flags}"))
            .await
            .map_err(protocol_error)?;
        Ok(())
    }
}

fn uid_string(uid: u32) -> Result<String> {
    if uid == 0 {
        Err(ImapError::MessageNotFound)
    } else {
        Ok(uid.to_string())
    }
}

fn search_query(options: &ListMessagesOptions) -> Result<String> {
    let mut parts = vec!["UID SEARCH".into()];
    let text = options.search.as_deref().filter(|text| !text.is_empty());
    if text.is_some_and(|text| !text.is_ascii()) {
        parts.push("CHARSET UTF-8".into());
    }
    if let Some(since) = options.since {
        parts.push(format!("SINCE {}", since.format("%d-%b-%Y")));
    }
    if let Some(search) = text {
        let search = quote(search).ok_or(ImapError::ProtocolError)?;
        parts.push(format!("TEXT {search}"));
    }
    if parts.len() == 1 {
        parts.push("ALL".into());
    }
    Ok(parts.join(" "))
}

fn folder_special_use(attribute: &NameAttribute<'_>) -> Option<String> {
    let value = match attribute {
        NameAttribute::All => "\\All",
        NameAttribute::Archive => "\\Archive",
        NameAttribute::Drafts => "\\Drafts",
        NameAttribute::Flagged => "\\Flagged",
        NameAttribute::Junk => "\\Junk",
        NameAttribute::Sent => "\\Sent",
        NameAttribute::Trash => "\\Trash",
        NameAttribute::Extension(name) if name.eq_ignore_ascii_case("\\Inbox") => "\\Inbox",
        _ => return None,
    };
    Some(value.into())
}

fn protocol_error(_: DriverError) -> ImapError {
    ImapError::ProtocolError
}

fn folder_error(error: DriverError) -> ImapError {
    match error {
        DriverError::Rejected => ImapError::FolderNotFound,
        DriverError::Broken => ImapError::ProtocolError,
    }
}
