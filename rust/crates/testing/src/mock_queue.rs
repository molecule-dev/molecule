use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use indexmap::IndexMap;
use molecule_api::queue::{
    CreateOptions, Delivery, Disposition, Message, Queue, QueueFuture, QueueName, QueueProvider,
    Receipt, ReceiveOptions,
};
use serde_json::Value;
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::lock;

/// Fixture queue matching the published test package's peek and acknowledgement behavior.
#[derive(Default)]
pub struct PublishedMockQueue {
    queues: Mutex<IndexMap<QueueName, Arc<MockQueueHandle>>>,
}

impl PublishedMockQueue {
    /// Remove all names from the provider. Existing handles retain their own state.
    pub fn reset(&self) {
        lock(&self.queues).clear();
    }

    /// Get an independently inspectable queue. Names are created on first access.
    pub fn open(&self, name: QueueName) -> Arc<MockQueueHandle> {
        lock(&self.queues)
            .entry(name.clone())
            .or_insert_with(|| {
                Arc::new(MockQueueHandle {
                    name,
                    state: Arc::new(Mutex::new(QueueState::default())),
                })
            })
            .clone()
    }
}

impl QueueProvider for PublishedMockQueue {
    fn queue(&self, name: QueueName) -> QueueFuture<'_, Arc<dyn Queue>> {
        Box::pin(async move { Ok(self.open(name) as Arc<dyn Queue>) })
    }

    fn create_queue(
        &self,
        name: QueueName,
        _options: CreateOptions,
    ) -> QueueFuture<'_, Arc<dyn Queue>> {
        self.queue(name)
    }

    fn list_queues(&self) -> QueueFuture<'_, Vec<QueueName>> {
        Box::pin(async { Ok(lock(&self.queues).keys().cloned().collect()) })
    }

    fn delete_queue(&self, name: QueueName) -> QueueFuture<'_, ()> {
        Box::pin(async move {
            lock(&self.queues).shift_remove(&name);
            Ok(())
        })
    }

    fn ping(&self) -> QueueFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }

    fn close(&self) -> QueueFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

/// An inspectable copy of the data recorded by the fixture.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QueuedMessage {
    pub id: String,
    pub body: Value,
}

#[derive(Default)]
struct QueueState {
    messages: VecDeque<QueuedMessage>,
    subscribers: Vec<mpsc::UnboundedSender<Delivery>>,
}

/// A fixture handle with FIFO peeks and notifications for newly sent messages.
pub struct MockQueueHandle {
    name: QueueName,
    state: Arc<Mutex<QueueState>>,
}

impl MockQueueHandle {
    pub fn messages(&self) -> Vec<QueuedMessage> {
        lock(&self.state).messages.iter().cloned().collect()
    }

    /// Observe new sends in order. Dropping the receiver unsubscribes.
    pub fn subscribe(&self) -> mpsc::UnboundedReceiver<Delivery> {
        let (sender, receiver) = mpsc::unbounded_channel();
        lock(&self.state).subscribers.push(sender);
        receiver
    }

    fn delivery(&self, message: &QueuedMessage) -> Delivery {
        Delivery::new(
            Message::new(message.body.clone()),
            message.id.clone(),
            None,
            None,
            Box::new(MockReceipt {
                id: message.id.clone(),
                queue: Arc::downgrade(&self.state),
            }),
        )
    }
}

impl Queue for MockQueueHandle {
    fn name(&self) -> &QueueName {
        &self.name
    }

    fn send(&self, message: Message) -> QueueFuture<'_, String> {
        Box::pin(async move {
            let id = message.id.unwrap_or_else(|| Uuid::new_v4().to_string());
            let message = QueuedMessage {
                id: id.clone(),
                body: message.body,
            };
            let mut queue = lock(&self.state);
            queue
                .subscribers
                .retain(|subscriber| subscriber.send(self.delivery(&message)).is_ok());
            queue.messages.push_back(message);
            Ok(id)
        })
    }

    fn receive(&self, options: ReceiveOptions) -> QueueFuture<'_, Vec<Delivery>> {
        Box::pin(async move {
            Ok(lock(&self.state)
                .messages
                .iter()
                .take(options.max_messages)
                .map(|message| self.delivery(message))
                .collect())
        })
    }

    fn size(&self) -> QueueFuture<'_, usize> {
        Box::pin(async { Ok(lock(&self.state).messages.len()) })
    }

    fn purge(&self) -> QueueFuture<'_, ()> {
        Box::pin(async {
            lock(&self.state).messages.clear();
            Ok(())
        })
    }
}

struct MockReceipt {
    id: String,
    queue: std::sync::Weak<Mutex<QueueState>>,
}

impl Receipt for MockReceipt {
    fn complete(self: Box<Self>, disposition: Disposition) -> QueueFuture<'static, ()> {
        Box::pin(async move {
            if !matches!(disposition, Disposition::Retry)
                && let Some(queue) = self.queue.upgrade()
            {
                let mut queue = lock(&queue);
                if let Some(index) = queue
                    .messages
                    .iter()
                    .position(|message| message.id == self.id)
                {
                    queue.messages.remove(index);
                }
            }
            Ok(())
        })
    }
}
