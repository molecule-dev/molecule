use std::collections::{HashMap, HashSet, VecDeque};
use std::num::NonZeroU32;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, SystemTime};

use indexmap::IndexMap;
use molecule_api::bond::Registry;
use molecule_api::logger::{Console, Entry as LogEntry, Level, Logger};
use molecule_api::queue::{
    CreateOptions, Delivery, Disposition, Message, Queue, QueueError, QueueFuture, QueueName,
    QueueProvider, Receipt, ReceiveOptions,
};
use serde_json::{Map, Value};
use tokio::sync::Notify;
use tokio::time::{Instant, sleep_until};
use uuid::Uuid;

const FIFO_DEDUPLICATION_WINDOW: Duration = Duration::from_secs(5 * 60);

/// In-process queues with delayed delivery and expiring acknowledgement leases.
#[derive(Default)]
pub struct Memory {
    provider: Arc<Mutex<Provider>>,
    options: MemoryOptions,
    registry: Weak<Registry>,
}

#[derive(Clone, Copy)]
pub struct MemoryOptions {
    pub visibility_timeout: Duration,
    pub max_receive_count: NonZeroU32,
    pub redelivery_delay: Duration,
    pub handler_failure_redelivery_delay: Duration,
}

impl Default for MemoryOptions {
    fn default() -> Self {
        Self {
            visibility_timeout: Duration::from_secs(30),
            max_receive_count: NonZeroU32::new(3).expect("three attempts"),
            redelivery_delay: Duration::ZERO,
            handler_failure_redelivery_delay: Duration::from_secs(1),
        }
    }
}

#[derive(Default)]
struct Provider {
    queues: IndexMap<QueueName, Arc<MemoryQueue>>,
    closed: bool,
}

impl Memory {
    pub fn new(options: MemoryOptions) -> Self {
        Self {
            options,
            ..Self::default()
        }
    }

    /// Use the application's current logger without retaining its bond registry.
    pub fn with_registry(mut self, registry: &Arc<Registry>) -> Self {
        self.registry = Arc::downgrade(registry);
        self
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
        if options.max_message_size.is_some() {
            return Err(QueueError::UnsupportedOption);
        }
        let visibility_timeout = options
            .visibility_timeout
            .map(|seconds| Duration::from_secs(u64::from(seconds)))
            .unwrap_or(self.options.visibility_timeout);
        let retention = options
            .message_retention_seconds
            .map(|seconds| Duration::from_secs(u64::from(seconds)));
        let max_receive_count = options
            .dead_letter_queue
            .as_ref()
            .map_or(self.options.max_receive_count, |limit| {
                limit.max_receive_count
            });
        let dead_letter = options
            .dead_letter_queue
            .filter(|target| target.name != name)
            .map(|target| DeadLetterTarget {
                source: name.clone(),
                name: target.name,
                provider: Arc::downgrade(&self.provider),
                defaults: self.options,
            });
        let queue = Arc::new(MemoryQueue::new(
            name.clone(),
            MemoryOptions {
                visibility_timeout,
                max_receive_count,
                ..self.options
            },
            retention,
            options.fifo.unwrap_or_default(),
            dead_letter,
            self.registry.clone(),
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
                .shift_remove(&name);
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
    sequence: u64,
}

impl Entry {
    fn group(&self) -> &str {
        self.message.group_id.as_deref().unwrap_or_default()
    }
}

#[derive(Default)]
struct State {
    ready: VecDeque<Entry>,
    inflight: HashMap<Uuid, Entry>,
    deduplicated: HashMap<String, (Instant, String)>,
    sequence: u64,
    closed: bool,
}

impl State {
    fn requeue(&mut self, entry: Entry, fifo: bool) {
        if fifo {
            let position = self
                .ready
                .partition_point(|ready| ready.sequence < entry.sequence);
            self.ready.insert(position, entry);
        } else {
            self.ready.push_back(entry);
        }
    }

    fn candidates(&self, fifo: bool) -> impl Iterator<Item = (usize, &Entry)> {
        let mut blocked = if fifo {
            self.inflight
                .values()
                .map(Entry::group)
                .collect::<HashSet<_>>()
        } else {
            HashSet::new()
        };
        self.ready
            .iter()
            .enumerate()
            .filter(move |(_, entry)| !fifo || blocked.insert(entry.group()))
    }

    fn expire(&mut self, now: Instant, max_receive_count: u32, fifo: bool) -> Vec<Entry> {
        self.ready
            .retain(|entry| entry.expires.is_none_or(|expires| expires > now));
        let expired = self
            .inflight
            .iter()
            .filter(|(_, entry)| entry.visible <= now)
            .map(|(receipt, _)| *receipt)
            .collect::<Vec<_>>();
        let mut exhausted = Vec::new();
        for receipt in expired {
            if let Some(entry) = self
                .inflight
                .remove(&receipt)
                .filter(|entry| entry.expires.is_none_or(|expires| expires > now))
            {
                if entry.receive_count < max_receive_count {
                    self.requeue(entry, fifo);
                } else {
                    exhausted.push(entry);
                }
            }
        }
        exhausted
    }
}

struct Shared {
    state: Mutex<State>,
    change: Notify,
    options: MemoryOptions,
    retention: Option<Duration>,
    fifo: bool,
    dead_letter: Option<DeadLetterTarget>,
    registry: Weak<Registry>,
}

impl Shared {
    fn route_dead_letters(&self, entries: Vec<Entry>) -> Result<(), QueueError> {
        if entries.is_empty() {
            return Ok(());
        }
        let fields = Map::from_iter([(String::from("messages"), Value::from(entries.len()))]);
        let (level, message, outcome) = match &self.dead_letter {
            Some(target) => match target.enqueue(self, entries) {
                Ok(()) => (
                    Level::Warn,
                    "Memory queue moved exhausted deliveries to a dead-letter queue.",
                    Ok(()),
                ),
                Err(error) => (
                    Level::Error,
                    "Memory queue could not route exhausted deliveries to a dead-letter queue.",
                    Err(error),
                ),
            },
            None => (
                Level::Error,
                "Memory queue dropped exhausted deliveries without a dead-letter queue.",
                Ok(()),
            ),
        };
        let event = LogEntry {
            level,
            message,
            fields: &fields,
        };
        if let Some(registry) = self.registry.upgrade() {
            registry.logger().emit(event);
        } else {
            Console.emit(event);
        }
        outcome
    }
}

struct DeadLetterTarget {
    source: QueueName,
    name: QueueName,
    provider: Weak<Mutex<Provider>>,
    defaults: MemoryOptions,
}

impl DeadLetterTarget {
    fn enqueue(&self, source: &Shared, entries: Vec<Entry>) -> Result<(), QueueError> {
        let provider = self.provider.upgrade().ok_or(QueueError::Closed)?;
        let mut provider = provider.lock().expect("queue provider lock poisoned");
        if provider.closed {
            return Err(QueueError::Closed);
        }
        if !provider
            .queues
            .get(&self.source)
            .is_some_and(|queue| std::ptr::eq(queue.shared.as_ref(), source))
        {
            return Err(QueueError::Closed);
        }
        let target = provider.queues.entry(self.name.clone()).or_insert_with(|| {
            Arc::new(MemoryQueue::new(
                self.name.clone(),
                self.defaults,
                None,
                false,
                None,
                source.registry.clone(),
            ))
        });
        let now = Instant::now();
        let expires = target
            .shared
            .retention
            .map(|retention| now.checked_add(retention).ok_or(QueueError::InvalidMessage))
            .transpose()?;
        let mut state = target
            .shared
            .state
            .lock()
            .expect("memory queue lock poisoned");
        let sequence = state.sequence;
        let length = u64::try_from(entries.len()).map_err(|_| QueueError::InvalidMessage)?;
        state.sequence = sequence
            .checked_add(length)
            .ok_or(QueueError::InvalidMessage)?;
        let sent = SystemTime::now();
        for (sequence, mut entry) in (sequence..state.sequence).zip(entries) {
            entry.receive_count = 0;
            entry.sent = sent;
            entry.visible = now;
            entry.expires = expires;
            entry.sequence = sequence;
            state.ready.push_back(entry);
        }
        drop(state);
        target.shared.change.notify_waiters();
        Ok(())
    }
}

struct MemoryQueue {
    name: QueueName,
    shared: Arc<Shared>,
}

impl MemoryQueue {
    fn new(
        name: QueueName,
        options: MemoryOptions,
        retention: Option<Duration>,
        fifo: bool,
        dead_letter: Option<DeadLetterTarget>,
        registry: Weak<Registry>,
    ) -> Self {
        Self {
            name,
            shared: Arc::new(Shared {
                state: Mutex::new(State::default()),
                change: Notify::new(),
                options,
                retention,
                fifo,
                dead_letter,
                registry,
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
        let visible = now
            .checked_add(
                options
                    .visibility_timeout
                    .unwrap_or(self.shared.options.visibility_timeout),
            )
            .ok_or(QueueError::InvalidMessage)?;
        let exhausted = state.expire(
            now,
            self.shared.options.max_receive_count.get(),
            self.shared.fifo,
        );
        let mut deliveries = Vec::new();
        while deliveries.len() < options.max_messages {
            let next = state
                .candidates(self.shared.fifo)
                .find_map(|(index, entry)| (entry.visible <= now).then_some(index));
            let Some(position) = next else {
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
            .candidates(self.shared.fifo)
            .map(|(_, entry)| entry)
            .chain(state.inflight.values())
            .map(|entry| entry.visible)
            .min();
        drop(state);
        self.shared.route_dead_letters(exhausted)?;
        Ok((deliveries, next))
    }
}

impl Queue for MemoryQueue {
    fn name(&self) -> &QueueName {
        &self.name
    }

    fn send(&self, message: Message) -> QueueFuture<'_, String> {
        Box::pin(async move {
            if !self.shared.fifo
                && (message.group_id.is_some() || message.deduplication_id.is_some())
            {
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
                let sequence = state.sequence;
                let next_sequence = sequence.checked_add(1).ok_or(QueueError::InvalidMessage)?;
                if let Some(key) = message
                    .deduplication_id
                    .as_deref()
                    .filter(|key| !key.is_empty())
                {
                    state.deduplicated.retain(|_, (expires, _)| *expires > now);
                    if let Some((_, previous_id)) = state.deduplicated.get(key) {
                        return Ok(previous_id.clone());
                    }
                    let expires = now
                        .checked_add(FIFO_DEDUPLICATION_WINDOW)
                        .ok_or(QueueError::InvalidMessage)?;
                    state
                        .deduplicated
                        .insert(key.to_owned(), (expires, id.clone()));
                }
                state.sequence = next_sequence;
                state.ready.push_back(Entry {
                    message,
                    id: id.clone(),
                    sent: SystemTime::now(),
                    visible,
                    expires,
                    receive_count: 0,
                    sequence,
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
                let (deliveries, next) = match self.take(options, now) {
                    Err(QueueError::Closed) => return Ok(Vec::new()),
                    outcome => outcome?,
                };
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
            let exhausted = state.expire(
                now,
                self.shared.options.max_receive_count.get(),
                self.shared.fifo,
            );
            let size = state.ready.len() + state.inflight.len();
            drop(state);
            self.shared.route_dead_letters(exhausted)?;
            Ok(size)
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
        let redelivery_delay = self.shared.options.redelivery_delay;
        (*self).settle(disposition, redelivery_delay)
    }

    fn handler_failed(self: Box<Self>, _: Option<u32>) -> QueueFuture<'static, ()> {
        let failure_delay = self.shared.options.handler_failure_redelivery_delay;
        (*self).settle(Disposition::Retry, failure_delay)
    }
}

impl MemoryReceipt {
    fn settle(
        self,
        disposition: Disposition,
        redelivery_delay: Duration,
    ) -> QueueFuture<'static, ()> {
        Box::pin(async move {
            let exhausted = {
                let mut state = self
                    .shared
                    .state
                    .lock()
                    .expect("memory queue lock poisoned");
                if state.closed {
                    return Ok(());
                }
                let now = Instant::now();
                let retry_visible = if matches!(disposition, Disposition::Retry) {
                    Some(
                        now.checked_add(redelivery_delay)
                            .ok_or(QueueError::InvalidMessage)?,
                    )
                } else {
                    None
                };
                let mut exhausted = state.expire(
                    now,
                    self.shared.options.max_receive_count.get(),
                    self.shared.fifo,
                );
                let entry = state.inflight.remove(&self.receipt);
                if let Some(mut entry) = entry {
                    match disposition {
                        Disposition::Ack => {}
                        Disposition::Retry
                            if entry.expires.is_some_and(|expires| expires <= now) => {}
                        Disposition::Retry
                            if entry.receive_count
                                < self.shared.options.max_receive_count.get() =>
                        {
                            entry.visible = retry_visible.expect("retry visibility is available");
                            state.requeue(entry, self.shared.fifo);
                        }
                        Disposition::Reject | Disposition::Retry => exhausted.push(entry),
                    }
                }
                exhausted
            };
            self.shared.change.notify_waiters();
            self.shared.route_dead_letters(exhausted)
        })
    }
}
