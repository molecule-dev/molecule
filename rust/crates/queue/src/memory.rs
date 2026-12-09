use std::collections::{BTreeMap, HashMap, VecDeque};
use std::num::NonZeroU32;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use molecule_api::queue::{
    CreateOptions, Delivery, Disposition, Message, Queue, QueueError, QueueFuture, QueueName,
    QueueProvider, Receipt, ReceiveOptions,
};
use tokio::sync::Notify;
use tokio::time::{Instant, sleep_until};
use uuid::Uuid;

/// In-process queues with delayed delivery and expiring acknowledgement leases.
#[derive(Default)]
pub struct Memory {
    provider: Mutex<Provider>,
    options: MemoryOptions,
}

#[derive(Clone, Copy)]
pub struct MemoryOptions {
    pub visibility_timeout: Duration,
    pub max_receive_count: NonZeroU32,
    pub redelivery_delay: Duration,
}

impl Default for MemoryOptions {
    fn default() -> Self {
        Self {
            visibility_timeout: Duration::from_secs(30),
            max_receive_count: NonZeroU32::new(3).expect("three attempts"),
            redelivery_delay: Duration::ZERO,
        }
    }
}

#[derive(Default)]
struct Provider {
    queues: BTreeMap<QueueName, Arc<MemoryQueue>>,
    closed: bool,
}

impl Memory {
    pub fn new(options: MemoryOptions) -> Self {
        Self {
            options,
            ..Self::default()
        }
    }

    /// Close existing handles and start with an empty, available in-process provider.
    pub fn reset(&self) {
        let previous =
            std::mem::take(&mut *self.provider.lock().expect("queue provider lock poisoned"));
        for queue in previous.queues.into_values() {
            queue.close();
        }
    }

    fn get_or_create(
        &self,
        name: QueueName,
        options: CreateOptions,
    ) -> Result<Arc<dyn Queue>, QueueError> {
        let mut provider = self.provider.lock().expect("queue provider lock poisoned");
        if provider.closed {
            return Err(QueueError::Closed);
        }
        if let Some(queue) = provider.queues.get(&name) {
            return Ok(queue.clone());
        }
        if options.fifo == Some(true)
            || options.max_message_size.is_some()
            || options.dead_letter_queue.is_some()
        {
            return Err(QueueError::UnsupportedOption);
        }
        let visibility_timeout = options
            .visibility_timeout
            .map(|seconds| Duration::from_secs(u64::from(seconds)))
            .unwrap_or(self.options.visibility_timeout);
        let retention = options
            .message_retention_seconds
            .map(|seconds| Duration::from_secs(u64::from(seconds)));
        let queue = Arc::new(MemoryQueue::new(
            name.clone(),
            MemoryOptions {
                visibility_timeout,
                ..self.options
            },
            retention,
        ));
        provider.queues.insert(name, queue.clone());
        Ok(queue)
    }
}

impl QueueProvider for Memory {
    fn queue(&self, name: QueueName) -> QueueFuture<'_, Arc<dyn Queue>> {
        self.create_queue(name, CreateOptions::default())
    }

    fn create_queue(
        &self,
        name: QueueName,
        options: CreateOptions,
    ) -> QueueFuture<'_, Arc<dyn Queue>> {
        Box::pin(async move { self.get_or_create(name, options) })
    }

    fn list_queues(&self) -> QueueFuture<'_, Vec<QueueName>> {
        Box::pin(async {
            Ok(self
                .provider
                .lock()
                .expect("queue provider lock poisoned")
                .queues
                .keys()
                .cloned()
                .collect())
        })
    }

    fn delete_queue(&self, name: QueueName) -> QueueFuture<'_, ()> {
        Box::pin(async move {
            let queue = self
                .provider
                .lock()
                .expect("queue provider lock poisoned")
                .queues
                .remove(&name);
            if let Some(queue) = queue {
                queue.close();
            }
            Ok(())
        })
    }

    fn ping(&self) -> QueueFuture<'_, ()> {
        Box::pin(async {
            if self
                .provider
                .lock()
                .expect("queue provider lock poisoned")
                .closed
            {
                Err(QueueError::Closed)
            } else {
                Ok(())
            }
        })
    }

    fn close(&self) -> QueueFuture<'_, ()> {
        Box::pin(async {
            let queues = {
                let mut provider = self.provider.lock().expect("queue provider lock poisoned");
                provider.closed = true;
                std::mem::take(&mut provider.queues)
            };
            for queue in queues.into_values() {
                queue.close();
            }
            Ok(())
        })
    }
}

struct Entry {
    message: Message,
    id: String,
    sent: SystemTime,
    visible: Instant,
    expires: Option<Instant>,
    receive_count: u32,
}

#[derive(Default)]
struct State {
    ready: VecDeque<Entry>,
    inflight: HashMap<Uuid, Entry>,
    closed: bool,
}

impl State {
    fn expire(&mut self, now: Instant, max_receive_count: u32) {
        self.ready
            .retain(|entry| entry.expires.is_none_or(|expires| expires > now));
        let expired = self
            .inflight
            .iter()
            .filter(|(_, entry)| entry.visible <= now)
            .map(|(receipt, _)| *receipt)
            .collect::<Vec<_>>();
        for receipt in expired {
            if let Some(entry) = self.inflight.remove(&receipt).filter(|entry| {
                entry.receive_count < max_receive_count
                    && entry.expires.is_none_or(|expires| expires > now)
            }) {
                self.ready.push_back(entry);
            }
        }
    }
}

struct Shared {
    state: Mutex<State>,
    change: Notify,
    options: MemoryOptions,
    retention: Option<Duration>,
}

struct MemoryQueue {
    name: QueueName,
    shared: Arc<Shared>,
}

impl MemoryQueue {
    fn new(name: QueueName, options: MemoryOptions, retention: Option<Duration>) -> Self {
        Self {
            name,
            shared: Arc::new(Shared {
                state: Mutex::new(State::default()),
                change: Notify::new(),
                options,
                retention,
            }),
        }
    }

    fn close(&self) {
        *self
            .shared
            .state
            .lock()
            .expect("memory queue lock poisoned") = State {
            closed: true,
            ..State::default()
        };
        self.shared.change.notify_waiters();
    }

    fn take(
        &self,
        options: ReceiveOptions,
        now: Instant,
    ) -> Result<(Vec<Delivery>, Option<Instant>), QueueError> {
        let mut state = self
            .shared
            .state
            .lock()
            .expect("memory queue lock poisoned");
        if state.closed {
            return Err(QueueError::Closed);
        }
        state.expire(now, self.shared.options.max_receive_count.get());
        let visible = now
            .checked_add(
                options
                    .visibility_timeout
                    .unwrap_or(self.shared.options.visibility_timeout),
            )
            .ok_or(QueueError::InvalidMessage)?;
        let mut deliveries = Vec::new();
        while deliveries.len() < options.max_messages {
            let Some(position) = state.ready.iter().position(|entry| entry.visible <= now) else {
                break;
            };
            let mut entry = state
                .ready
                .remove(position)
                .expect("queue position exists while locked");
            entry.receive_count += 1;
            entry.visible = visible;
            let receipt = Uuid::new_v4();
            deliveries.push(Delivery::new(
                entry.message.clone(),
                entry.id.clone(),
                Some(entry.receive_count),
                Some(entry.sent),
                Box::new(MemoryReceipt {
                    shared: self.shared.clone(),
                    receipt,
                }),
            ));
            state.inflight.insert(receipt, entry);
        }
        let next = state
            .ready
            .iter()
            .chain(state.inflight.values())
            .map(|entry| entry.visible)
            .min();
        Ok((deliveries, next))
    }
}

impl Queue for MemoryQueue {
    fn name(&self) -> &QueueName {
        &self.name
    }

    fn send(&self, message: Message) -> QueueFuture<'_, String> {
        Box::pin(async move {
            if message.group_id.is_some() || message.deduplication_id.is_some() {
                return Err(QueueError::UnsupportedOption);
            }
            let now = Instant::now();
            let visible = now
                .checked_add(message.delay)
                .ok_or(QueueError::InvalidMessage)?;
            let expires = self
                .shared
                .retention
                .map(|retention| now.checked_add(retention).ok_or(QueueError::InvalidMessage))
                .transpose()?;
            let id = message
                .id
                .clone()
                .unwrap_or_else(|| Uuid::new_v4().to_string());
            {
                let mut state = self
                    .shared
                    .state
                    .lock()
                    .expect("memory queue lock poisoned");
                if state.closed {
                    return Err(QueueError::Closed);
                }
                state.ready.push_back(Entry {
                    message,
                    id: id.clone(),
                    sent: SystemTime::now(),
                    visible,
                    expires,
                    receive_count: 0,
                });
            }
            self.shared.change.notify_waiters();
            Ok(id)
        })
    }

    fn receive(&self, options: ReceiveOptions) -> QueueFuture<'_, Vec<Delivery>> {
        Box::pin(async move {
            if options.max_messages == 0 {
                return Ok(Vec::new());
            }
            let deadline = Instant::now()
                .checked_add(options.wait)
                .ok_or(QueueError::InvalidMessage)?;
            loop {
                let changed = self.shared.change.notified();
                tokio::pin!(changed);
                changed.as_mut().enable();
                let now = Instant::now();
                let (deliveries, next) = self.take(options, now)?;
                if !deliveries.is_empty() || now >= deadline {
                    return Ok(deliveries);
                }
                let wake = next.map_or(deadline, |next| next.min(deadline));
                tokio::select! { _ = &mut changed => {}, _ = sleep_until(wake) => {} }
            }
        })
    }

    fn size(&self) -> QueueFuture<'_, usize> {
        Box::pin(async {
            let mut state = self
                .shared
                .state
                .lock()
                .expect("memory queue lock poisoned");
            if state.closed {
                return Err(QueueError::Closed);
            }
            let now = Instant::now();
            state.expire(now, self.shared.options.max_receive_count.get());
            Ok(state.ready.len() + state.inflight.len())
        })
    }

    fn purge(&self) -> QueueFuture<'_, ()> {
        Box::pin(async {
            let mut state = self
                .shared
                .state
                .lock()
                .expect("memory queue lock poisoned");
            if state.closed {
                return Err(QueueError::Closed);
            }
            state.ready.clear();
            state.inflight.clear();
            Ok(())
        })
    }
}

struct MemoryReceipt {
    shared: Arc<Shared>,
    receipt: Uuid,
}

impl Receipt for MemoryReceipt {
    fn complete(self: Box<Self>, disposition: Disposition) -> QueueFuture<'static, ()> {
        Box::pin(async move {
            {
                let mut state = self
                    .shared
                    .state
                    .lock()
                    .expect("memory queue lock poisoned");
                if state.closed {
                    return Err(QueueError::Closed);
                }
                let now = Instant::now();
                let retry_visible = if matches!(disposition, Disposition::Retry) {
                    Some(
                        now.checked_add(self.shared.options.redelivery_delay)
                            .ok_or(QueueError::InvalidMessage)?,
                    )
                } else {
                    None
                };
                state.expire(now, self.shared.options.max_receive_count.get());
                let mut entry = state
                    .inflight
                    .remove(&self.receipt)
                    .ok_or(QueueError::InvalidReceipt)?;
                if let Some(visible) = retry_visible
                    && entry.receive_count < self.shared.options.max_receive_count.get()
                {
                    entry.visible = visible;
                    state.ready.push_back(entry);
                }
            }
            self.shared.change.notify_waiters();
            Ok(())
        })
    }
}
