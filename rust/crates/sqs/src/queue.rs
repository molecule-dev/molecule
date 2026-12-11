use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, UNIX_EPOCH};

use aws_sdk_sqs::Client;
use aws_sdk_sqs::types::{
    Message as Received, MessageAttributeValue, MessageSystemAttributeName, QueueAttributeName,
    SendMessageBatchRequestEntry,
};
use molecule_api::queue::{
    Attribute, Delivery, Disposition, Message, Queue, QueueError, QueueFuture, QueueName, Receipt,
    ReceiveOptions,
};
use serde_json::Value;
use uuid::Uuid;

use crate::{Result, check_open};

pub(super) struct SqsQueue {
    pub(super) client: Client,
    pub(super) closed: Arc<AtomicBool>,
    pub(super) name: QueueName,
    pub(super) url: Arc<str>,
}

impl Queue for SqsQueue {
    fn name(&self) -> &QueueName {
        &self.name
    }

    fn send(&self, message: Message) -> QueueFuture<'_, String> {
        Box::pin(async move {
            check_open(&self.closed)?;
            let message = Outbound::new(message, self.url.ends_with(".fifo"))?;
            let response = self
                .client
                .send_message()
                .queue_url(self.url.as_ref())
                .message_body(message.body)
                .set_delay_seconds(message.delay)
                .set_message_attributes(
                    (!message.attributes.is_empty()).then_some(message.attributes),
                )
                .set_message_group_id(message.group)
                .set_message_deduplication_id(message.deduplication)
                .send()
                .await
                .map_err(|_| QueueError::Unavailable)?;
            Ok(response.message_id().map_or(message.id, str::to_owned))
        })
    }

    fn send_batch(&self, messages: Vec<Message>) -> QueueFuture<'_, Vec<String>> {
        Box::pin(async move {
            check_open(&self.closed)?;
            let fifo = self.url.ends_with(".fifo");
            let entries = messages
                .into_iter()
                .enumerate()
                .map(|(index, message)| {
                    let message = Outbound::new(message, fifo)?;
                    SendMessageBatchRequestEntry::builder()
                        .id(index.to_string())
                        .message_body(message.body)
                        .set_delay_seconds(message.delay)
                        .set_message_attributes(
                            (!message.attributes.is_empty()).then_some(message.attributes),
                        )
                        .set_message_group_id(message.group)
                        .set_message_deduplication_id(message.deduplication)
                        .build()
                        .map_err(|_| QueueError::InvalidMessage)
                })
                .collect::<Result<Vec<_>>>()?;
            let mut ids = Vec::with_capacity(entries.len());
            for entries in entries.chunks(10) {
                let response = self
                    .client
                    .send_message_batch()
                    .queue_url(self.url.as_ref())
                    .set_entries(Some(entries.to_vec()))
                    .send()
                    .await
                    .map_err(|_| QueueError::Unavailable)?;
                ids.extend(
                    response
                        .successful()
                        .iter()
                        .map(|message| message.message_id().to_owned()),
                );
            }
            Ok(ids)
        })
    }

    fn receive(&self, options: ReceiveOptions) -> QueueFuture<'_, Vec<Delivery>> {
        Box::pin(async move {
            check_open(&self.closed)?;
            if options.max_messages == 0 {
                return Ok(Vec::new());
            }
            let wait = seconds(options.wait, 20)?;
            let visibility = options
                .visibility_timeout
                .map(|timeout| seconds(timeout, 43200))
                .transpose()?;
            let response = self
                .client
                .receive_message()
                .queue_url(self.url.as_ref())
                .max_number_of_messages(options.max_messages.min(10) as i32)
                .wait_time_seconds(wait)
                .set_visibility_timeout(visibility)
                .message_attribute_names("All")
                .message_system_attribute_names(MessageSystemAttributeName::All)
                .send()
                .await
                .map_err(|_| QueueError::Unavailable)?;
            response
                .messages()
                .iter()
                .map(|message| self.delivery(message))
                .collect()
        })
    }

    fn size(&self) -> QueueFuture<'_, usize> {
        Box::pin(async {
            check_open(&self.closed)?;
            let name = QueueAttributeName::ApproximateNumberOfMessages;
            let response = self
                .client
                .get_queue_attributes()
                .queue_url(self.url.as_ref())
                .attribute_names(name.clone())
                .send()
                .await
                .map_err(|_| QueueError::Unavailable)?;
            let size = response
                .attributes()
                .and_then(|attributes| attributes.get(&name));
            size.map_or(Ok(0), |value| {
                value.parse().map_err(|_| QueueError::Unavailable)
            })
        })
    }

    fn purge(&self) -> QueueFuture<'_, ()> {
        Box::pin(async {
            check_open(&self.closed)?;
            self.client
                .purge_queue()
                .queue_url(self.url.as_ref())
                .send()
                .await
                .map_err(|_| QueueError::Unavailable)?;
            Ok(())
        })
    }
}

impl SqsQueue {
    fn delivery(&self, received: &Received) -> Result<Delivery> {
        let id = received
            .message_id()
            .ok_or(QueueError::InvalidMessage)?
            .to_owned();
        let handle = received
            .receipt_handle()
            .ok_or(QueueError::InvalidReceipt)?
            .to_owned();
        let body = received.body().map_or_else(
            || Value::Object(Default::default()),
            |text| serde_json::from_str(text).unwrap_or_else(|_| Value::String(text.to_owned())),
        );
        let mut message = Message::new(body);
        if let Some(attributes) = received.message_attributes() {
            message
                .attributes
                .extend(attributes.iter().filter_map(|(name, value)| {
                    let text = value.string_value()?;
                    let attribute = match value.data_type() {
                        "Number" => text
                            .parse()
                            .map(Attribute::Number)
                            .unwrap_or_else(|_| Attribute::Text(text.to_owned())),
                        "String.Boolean" => text
                            .parse()
                            .map(Attribute::Boolean)
                            .unwrap_or_else(|_| Attribute::Text(text.to_owned())),
                        _ => Attribute::Text(text.to_owned()),
                    };
                    Some((name.clone(), attribute))
                }));
        }
        let attribute = |name| {
            received
                .attributes()
                .and_then(|attributes| attributes.get(&name))
        };
        let receive_count = Some(
            attribute(MessageSystemAttributeName::ApproximateReceiveCount)
                .and_then(|value| value.parse().ok())
                .unwrap_or(1),
        );
        let sent_at = attribute(MessageSystemAttributeName::SentTimestamp)
            .and_then(|value| value.parse().ok())
            .and_then(|millis| UNIX_EPOCH.checked_add(Duration::from_millis(millis)));
        let receipt = SqsReceipt {
            client: self.client.clone(),
            closed: self.closed.clone(),
            url: self.url.clone(),
            handle,
        };
        Ok(Delivery::new(
            message,
            id,
            receive_count,
            sent_at,
            Box::new(receipt),
        ))
    }
}

struct Outbound {
    id: String,
    body: String,
    delay: Option<i32>,
    attributes: HashMap<String, MessageAttributeValue>,
    group: Option<String>,
    deduplication: Option<String>,
}

impl Outbound {
    fn new(message: Message, fifo: bool) -> Result<Self> {
        let id = message.id.unwrap_or_else(|| Uuid::new_v4().to_string());
        let delay = if message.delay.is_zero() {
            None
        } else {
            if fifo {
                return Err(QueueError::UnsupportedOption);
            }
            Some(seconds(message.delay, 900)?)
        };
        if (!fifo && message.deduplication_id.is_some()) || (fifo && message.group_id.is_none()) {
            return Err(QueueError::UnsupportedOption);
        }
        let attributes = message
            .attributes
            .into_iter()
            .map(|(name, value)| {
                let (kind, text) = match value {
                    Attribute::Text(value) => ("String", value),
                    Attribute::Number(value) => ("Number", value.to_string()),
                    Attribute::Boolean(value) => ("String.Boolean", value.to_string()),
                };
                let value = MessageAttributeValue::builder()
                    .data_type(kind)
                    .string_value(text)
                    .build()
                    .map_err(|_| QueueError::InvalidMessage)?;
                Ok((name, value))
            })
            .collect::<Result<_>>()?;
        Ok(Self {
            deduplication: message
                .deduplication_id
                .or_else(|| fifo.then(|| id.clone())),
            body: serde_json::to_string(&message.body).map_err(|_| QueueError::InvalidMessage)?,
            id,
            delay,
            attributes,
            group: message.group_id,
        })
    }
}

pub(crate) fn seconds(duration: Duration, maximum: i32) -> Result<i32> {
    let seconds = duration
        .as_secs()
        .saturating_add(u64::from(duration.subsec_nanos() > 0));
    i32::try_from(seconds)
        .ok()
        .filter(|value| *value <= maximum)
        .ok_or(QueueError::UnsupportedOption)
}

struct SqsReceipt {
    client: Client,
    closed: Arc<AtomicBool>,
    url: Arc<str>,
    handle: String,
}

impl Receipt for SqsReceipt {
    fn complete(self: Box<Self>, disposition: Disposition) -> QueueFuture<'static, ()> {
        Box::pin(async move {
            check_open(&self.closed)?;
            match disposition {
                Disposition::Ack => {
                    self.client
                        .delete_message()
                        .queue_url(self.url.as_ref())
                        .receipt_handle(self.handle)
                        .send()
                        .await
                        .map_err(|_| QueueError::InvalidReceipt)?;
                }
                Disposition::Retry | Disposition::Reject => {
                    // A configured SQS redrive policy handles repeatedly received messages.
                    self.client
                        .change_message_visibility()
                        .queue_url(self.url.as_ref())
                        .receipt_handle(self.handle)
                        .visibility_timeout(0)
                        .send()
                        .await
                        .map_err(|_| QueueError::InvalidReceipt)?;
                }
            }
            Ok(())
        })
    }

    fn handler_failed(self: Box<Self>, _receive_count: Option<u32>) -> QueueFuture<'static, ()> {
        Box::pin(async move {
            check_open(&self.closed)?;
            // Leave the message leased until the queue's visibility timeout expires so
            // SQS redrive policy bounds retries naturally without tight retry loops.
            Ok(())
        })
    }
}
