use std::{
    num::NonZeroU32,
    process::Command,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use molecule_api::bond::{Configure, Registry};
use molecule_api::i18n::{I18N, TranslateOptions, Translator, Values};
use molecule_api::logger::{Entry, LOGGER, Level, Logger};
use molecule_api::process_lifecycle::{LifecycleClient, ProcessLifecycle};
use molecule_api::queue::{
    Attribute, CreateOptions, DeadLetterQueue, Delivery, Message, QUEUE, QueueClient,
    QueueClientError, QueueError, QueueName, QueueProvider, ReceiveOptions, subscribe,
};
use molecule_api::secrets::{Definitions, SecretValue};
use molecule_api_process_lifecycle_axum::Lifecycle;
use molecule_api_queue::{
    DEFAULT_REDIS_PREFIX, Memory, MemoryOptions, RabbitMq, RabbitMqOptions, RedisQueue,
    RedisQueueOptions, create_memory_provider,
};
use serde_json::json;
use tokio::{
    io::copy_bidirectional,
    net::{TcpListener, TcpStream},
    sync::{mpsc, watch},
    task::JoinSet,
    time::{sleep, timeout},
};
use url::Url;
use uuid::Uuid;

struct Translations;

impl Translator for Translations {
    fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
        format!("rust-{key}")
    }
}

#[tokio::test]
#[ignore = "requires the pinned published Molecule memory queue"]
async fn memory_batch_fifo_operations_match_the_published_queue() {
    let provider = Memory::default();
    let oldest_name = QueueName::new("rust-oldest").unwrap();
    let fifo_name = QueueName::new("rust-fifo").unwrap();
    let oldest = provider.queue(oldest_name.clone()).await.unwrap();
    let fifo = provider
        .create_queue(
            fifo_name.clone(),
            CreateOptions {
                fifo: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let same = provider
        .create_queue(
            fifo_name,
            CreateOptions {
                fifo: Some(false),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(Arc::ptr_eq(&fifo, &same));
    let initial_queues = provider.list_queues().await.unwrap();
    let messages: Vec<_> = [
        ("rust-a1", "rust-first", "rust-a", Some("rust-dedup-a")),
        ("rust-a2", "rust-second", "rust-a", None),
        ("rust-b1", "rust-third", "rust-b", None),
        (
            "rust-duplicate",
            "rust-ignored",
            "rust-a",
            Some("rust-dedup-a"),
        ),
    ]
    .into_iter()
    .map(|(id, body, group, dedup)| {
        let mut message = Message::new(json!(body));
        message.id = Some(id.to_owned());
        message.group_id = Some(group.to_owned());
        message.deduplication_id = dedup.map(str::to_owned);
        message
    })
    .collect();
    let ids = fifo.send_batch(messages).await.unwrap();
    let initial_size = fifo.size().await.unwrap();
    let receive = ReceiveOptions {
        max_messages: 2,
        ..Default::default()
    };
    let summary = |delivery: &Delivery| {
        json!({
            "id": delivery.id,
            "body": delivery.body,
            "receiveCount": delivery.receive_count,
        })
    };
    let first = fifo.receive(receive).await.unwrap();
    let leased: Vec<_> = first.iter().map(summary).collect();
    let [a, b]: [Delivery; 2] = first
        .try_into()
        .unwrap_or_else(|_| panic!("two first deliveries"));
    a.ack().await.unwrap();
    b.nack().await.unwrap();
    let next = fifo.receive(receive).await.unwrap();
    let redelivery: Vec<_> = next.iter().map(summary).collect();
    assert_eq!(next.len(), 2);
    fifo.purge().await.unwrap();
    next.into_iter().next().unwrap().ack().await.unwrap();
    let purged_size = fifo.size().await.unwrap();
    assert!(
        fifo.receive(ReceiveOptions::default())
            .await
            .unwrap()
            .is_empty()
    );

    provider.delete_queue(oldest_name.clone()).await.unwrap();
    assert!(
        oldest
            .receive(ReceiveOptions::default())
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        oldest.send(Message::new(json!("rust-stale"))).await,
        Err(QueueError::Closed)
    );
    assert!(!Arc::ptr_eq(
        &oldest,
        &provider.queue(oldest_name).await.unwrap()
    ));
    let final_queues = provider.list_queues().await.unwrap();
    provider.close().await.unwrap();
    assert!(provider.list_queues().await.unwrap().is_empty());
    assert!(
        fifo.receive(ReceiveOptions::default())
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        fifo.send(Message::new(json!("rust-stale"))).await,
        Err(QueueError::Closed)
    );
    let fresh = provider
        .queue(QueueName::new("rust-fifo").unwrap())
        .await
        .unwrap();
    assert!(!Arc::ptr_eq(&fifo, &fresh));
    assert_eq!(fresh.size().await.unwrap(), 0);
    let mut message = Message::new(json!("rust-fresh"));
    message.id = Some("rust-after-close".into());
    fresh.send(message).await.unwrap();
    let after_close: Vec<_> = fresh
        .receive(ReceiveOptions::default())
        .await
        .unwrap()
        .iter()
        .map(summary)
        .collect();
    let expected = json!({
        "initialQueues": initial_queues, "ids": ids, "initialSize": initial_size,
        "leased": leased, "redelivery": redelivery, "purgedSize": purged_size,
        "afterPurge": [], "finalQueues": final_queues, "afterClose": after_close,
    });
    let module = std::env::var_os("MOLECULE_TEST_MEMORY_QUEUE_JS_MODULE").unwrap();
    let reference = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/memory-operations-reference.mjs"
        ))
        .arg(module)
        .output()
        .unwrap();
    assert!(
        reference.status.success(),
        "published memory queue fixture failed"
    );
    assert_eq!(
        expected,
        serde_json::from_slice::<serde_json::Value>(&reference.stdout).unwrap()
    );
}

#[tokio::test]
async fn queue_core_resolves_the_application_bond_and_delegates_delivery_and_subscription() {
    let registry = Registry::default();
    let client = QueueClient::new(&registry);
    assert!(!client.has_provider());
    assert!(registry.validate_bonds().is_err());
    assert_eq!(
        client.provider().err().unwrap().to_string(),
        "Queue provider not configured. Call setProvider() first."
    );
    registry.bond(I18N, Arc::new(Translations));
    assert_eq!(
        client.provider().err().unwrap().to_string(),
        "rust-queue.error.noProvider"
    );

    let provider: Arc<dyn QueueProvider> = Arc::new(Memory::default());
    client.set_provider(provider.clone()).unwrap();
    assert!(Arc::ptr_eq(&client.provider().unwrap(), &provider));
    assert!(registry.validate_bonds().is_ok());
    assert!(client.has_provider());
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(client.set_provider(Arc::new(Memory::default())).is_err());
    let isolated = Registry::default();
    let separate = QueueClient::new(&isolated);
    assert!(!separate.has_provider());
    isolated.bond(QUEUE, provider.clone());
    assert!(Arc::ptr_eq(&separate.provider().unwrap(), &provider));

    let name = QueueName::new("rust-queue-core").unwrap();
    let fixture_options = json!({
        "fifo":true,"visibilityTimeout":40,"messageRetentionSeconds":7200,
        "maxMessageSize":4096,"deadLetterQueue":{"name":"rust-dead-letters","maxReceiveCount":3}
    });
    let options: CreateOptions = serde_json::from_value(fixture_options.clone()).unwrap();
    assert_eq!(serde_json::to_value(&options).unwrap(), fixture_options);
    assert!(serde_json::from_value::<QueueName>(json!("")).is_err());
    assert!(matches!(
        client.create_queue(name.clone(), options).await,
        Err(QueueClientError::Queue(QueueError::UnsupportedOption))
    ));
    let queue = client
        .create_queue(name.clone(), CreateOptions::default())
        .await
        .unwrap();
    assert_eq!(queue.name(), &name);
    let sent = client
        .send(name.clone(), Message::new(json!({"scope":"rust-test"})))
        .await
        .unwrap();
    let delivery = client
        .receive(name.clone(), ReceiveOptions::default())
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(delivery.id, sent);
    assert_eq!(delivery.body, json!({"scope":"rust-test"}));
    delivery.ack().await.unwrap();

    let (observed, mut received) = mpsc::unbounded_channel();
    let subscription = client
        .subscribe(name.clone(), ReceiveOptions::default(), move |delivery| {
            let observed = observed.clone();
            Box::pin(async move {
                observed
                    .send(delivery.body.clone())
                    .map_err(|_| QueueError::Closed)
            })
        })
        .await
        .unwrap();
    client
        .send(name.clone(), Message::new(json!("rust-subscription")))
        .await
        .unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(3), received.recv())
            .await
            .unwrap(),
        Some(json!("rust-subscription"))
    );
    subscription.unsubscribe().await;
    provider.delete_queue(name).await.unwrap();
}

async fn queue_lifecycle(provider: &dyn QueueProvider, reopenable_after_close: bool) {
    let name = QueueName::new(format!("rust-{}", Uuid::new_v4())).unwrap();
    provider.ping().await.unwrap();
    let queue = provider.queue(name.clone()).await.unwrap();
    assert!(provider.list_queues().await.unwrap().contains(&name));
    let mut message = Message::new(json!({ "rust": "queue" }));
    message
        .attributes
        .insert("test".into(), Attribute::Boolean(true));
    let id = queue.send(message).await.unwrap();
    assert_eq!(queue.size().await.unwrap(), 1);
    let mut messages = queue.receive(ReceiveOptions::default()).await.unwrap();
    let delivery = messages.pop().unwrap();
    assert_eq!(delivery.id, id);
    assert_eq!(delivery.body, json!({ "rust": "queue" }));
    assert!(matches!(
        delivery.attributes["test"],
        Attribute::Boolean(true)
    ));
    delivery.nack().await.unwrap();
    let mut messages = queue.receive(ReceiveOptions::default()).await.unwrap();
    let delivery = messages.pop().unwrap();
    assert_eq!(delivery.id, id);
    assert_eq!(delivery.receive_count, Some(2));
    delivery.ack().await.unwrap();
    assert_eq!(queue.size().await.unwrap(), 0);

    let mut delayed = Message::new(json!("rust-delayed"));
    delayed.delay = Duration::from_millis(500);
    queue.send(delayed).await.unwrap();
    assert!(
        queue
            .receive(ReceiveOptions::default())
            .await
            .unwrap()
            .is_empty()
    );
    let mut delivered = queue
        .receive(ReceiveOptions {
            wait: Duration::from_secs(4),
            ..ReceiveOptions::default()
        })
        .await
        .unwrap();
    let delivery = delivered.pop().unwrap();
    assert_eq!(delivery.body, "rust-delayed");
    delivery.ack().await.unwrap();

    let (sent, mut observed) = mpsc::channel(1);
    let subscription = subscribe(queue.clone(), ReceiveOptions::default(), move |delivery| {
        let sent = sent.clone();
        Box::pin(async move {
            sent.send(delivery.body.clone())
                .await
                .map_err(|_| QueueError::Unavailable)?;
            Ok(())
        })
    });
    queue
        .send(Message::new(json!("rust-subscription")))
        .await
        .unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(4), observed.recv())
            .await
            .unwrap(),
        Some(json!("rust-subscription"))
    );
    subscription.unsubscribe().await;
    queue
        .send_batch(vec![Message::new(json!(1)), Message::new(json!(2))])
        .await
        .unwrap();
    queue.purge().await.unwrap();
    assert_eq!(queue.size().await.unwrap(), 0);
    provider.delete_queue(name.clone()).await.unwrap();
    assert!(!provider.list_queues().await.unwrap().contains(&name));
    provider.close().await.unwrap();
    if reopenable_after_close {
        provider.ping().await.unwrap();
    } else {
        assert_eq!(provider.ping().await, Err(QueueError::Closed));
    }
}

#[tokio::test]
async fn memory_lists_queues_in_creation_order_after_deletion_and_recreation() {
    let provider = Memory::default();
    let first = QueueName::new("rust-z").unwrap();
    let second = QueueName::new("rust-a").unwrap();
    let third = QueueName::new("rust-m").unwrap();
    let previous = provider.queue(first.clone()).await.unwrap();
    provider
        .create_queue(second.clone(), CreateOptions::default())
        .await
        .unwrap();
    provider.queue(third.clone()).await.unwrap();
    provider.queue(second.clone()).await.unwrap();
    assert_eq!(
        provider.list_queues().await.unwrap(),
        [first.clone(), second.clone(), third.clone()]
    );
    provider.delete_queue(first.clone()).await.unwrap();
    let current = provider.queue(first.clone()).await.unwrap();
    assert_eq!(
        provider.list_queues().await.unwrap(),
        [second, third, first]
    );
    assert_eq!(
        previous.send(Message::new(json!("rust-old"))).await,
        Err(QueueError::Closed)
    );
    current.send(Message::new(json!("rust-new"))).await.unwrap();
    assert_eq!(current.size().await.unwrap(), 1);
}

#[tokio::test]
async fn memory_queue_contract_and_expired_receipts() {
    queue_lifecycle(&Memory::default(), true).await;
    let provider = Memory::default();
    let queue = provider
        .queue(QueueName::new("rust-lease").unwrap())
        .await
        .unwrap();
    queue.send(Message::new(json!(true))).await.unwrap();
    let first = queue
        .receive(ReceiveOptions {
            visibility_timeout: Some(Duration::from_millis(30)),
            ..ReceiveOptions::default()
        })
        .await
        .unwrap()
        .pop()
        .unwrap();
    let retry = queue
        .receive(ReceiveOptions {
            wait: Duration::from_secs(1),
            ..ReceiveOptions::default()
        })
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(first.id, retry.id);
    first.ack().await.unwrap();
    assert_eq!(queue.size().await.unwrap(), 1);
    retry.ack().await.unwrap();
    assert_eq!(queue.size().await.unwrap(), 0);
}

#[tokio::test]
async fn closing_a_memory_queue_resolves_pending_receives_without_a_delivery() {
    let provider = Memory::default();
    let name = QueueName::new("rust-pending-receive").unwrap();
    let queue = provider.queue(name.clone()).await.unwrap();
    let receive = queue.receive(ReceiveOptions {
        wait: Duration::from_secs(60),
        ..ReceiveOptions::default()
    });
    tokio::pin!(receive);
    tokio::select! {
        biased;
        _ = &mut receive => panic!("empty queue completed before it was closed"),
        () = tokio::task::yield_now() => {}
    }
    provider.delete_queue(name).await.unwrap();
    assert!(
        tokio::time::timeout(Duration::from_secs(1), receive)
            .await
            .unwrap()
            .unwrap()
            .is_empty()
    );
    assert!(
        queue
            .receive(ReceiveOptions::default())
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn memory_subscriber_refills_a_free_slot_without_waiting_for_earlier_handlers() {
    let provider = Memory::default();
    let queue = provider
        .queue(QueueName::new("rust-concurrent-subscriber").unwrap())
        .await
        .unwrap();
    for index in 0..4 {
        queue.send(Message::new(json!(index))).await.unwrap();
    }
    let controls = Arc::new(std::array::from_fn::<_, 4, _>(|_| {
        tokio::sync::Semaphore::new(0)
    }));
    let (started, mut observed) = mpsc::channel(4);
    let subscription = subscribe(
        queue.clone(),
        ReceiveOptions {
            max_messages: 2,
            ..ReceiveOptions::default()
        },
        {
            let controls = controls.clone();
            move |delivery| {
                let controls = controls.clone();
                let started = started.clone();
                Box::pin(async move {
                    let index = usize::try_from(delivery.body.as_u64().unwrap()).unwrap();
                    started.send(index).await.map_err(|_| QueueError::Closed)?;
                    controls[index]
                        .acquire()
                        .await
                        .map_err(|_| QueueError::Closed)?
                        .forget();
                    Ok(())
                })
            }
        },
    );
    let deadline = Duration::from_secs(2);
    let first = tokio::time::timeout(deadline, observed.recv())
        .await
        .unwrap()
        .unwrap();
    let second = tokio::time::timeout(deadline, observed.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!([first.min(second), first.max(second)], [0, 1]);
    assert!(observed.try_recv().is_err());

    controls[1].add_permits(1);
    assert_eq!(
        tokio::time::timeout(deadline, observed.recv())
            .await
            .unwrap(),
        Some(2)
    );
    assert!(observed.try_recv().is_err());
    controls[2].add_permits(1);
    assert_eq!(
        tokio::time::timeout(deadline, observed.recv())
            .await
            .unwrap(),
        Some(3)
    );

    controls[0].add_permits(1);
    controls[3].add_permits(1);
    tokio::time::timeout(deadline, async {
        while queue.size().await.unwrap() != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    subscription.unsubscribe().await;
}

#[tokio::test]
async fn memory_queue_preserves_creation_options_retention_and_delivery_counts() {
    let retry_delay = Duration::from_millis(40);
    let provider = Memory::new(MemoryOptions {
        max_receive_count: NonZeroU32::new(2).unwrap(),
        redelivery_delay: retry_delay,
        ..MemoryOptions::default()
    });
    let short = QueueName::new("rust-retention").unwrap();
    let expired = provider
        .create_queue(
            short.clone(),
            CreateOptions {
                message_retention_seconds: Some(0),
                ..CreateOptions::default()
            },
        )
        .await
        .unwrap();
    let repeated = provider
        .create_queue(
            short,
            CreateOptions {
                message_retention_seconds: Some(50),
                ..CreateOptions::default()
            },
        )
        .await
        .unwrap();
    assert!(Arc::ptr_eq(&expired, &repeated));
    expired
        .send(Message::new(json!("rust-expired")))
        .await
        .unwrap();
    assert_eq!(expired.size().await.unwrap(), 0);
    assert!(
        expired
            .receive(ReceiveOptions::default())
            .await
            .unwrap()
            .is_empty()
    );

    let immediate = provider
        .create_queue(
            QueueName::new("rust-zero-lease").unwrap(),
            CreateOptions {
                visibility_timeout: Some(0),
                ..CreateOptions::default()
            },
        )
        .await
        .unwrap();
    immediate
        .send(Message::new(json!("rust-lease")))
        .await
        .unwrap();
    let first = immediate
        .receive(ReceiveOptions::default())
        .await
        .unwrap()
        .pop()
        .unwrap();
    let second = immediate
        .receive(ReceiveOptions {
            visibility_timeout: Some(Duration::from_secs(5)),
            ..ReceiveOptions::default()
        })
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(first.id, second.id);
    assert_eq!(second.receive_count, Some(2));
    first.ack().await.unwrap();
    assert_eq!(immediate.size().await.unwrap(), 1);
    second.ack().await.unwrap();

    let queue = provider
        .queue(QueueName::new("rust-delayed-retry").unwrap())
        .await
        .unwrap();
    let mut future = Message::new(json!("rust-delayed"));
    future.delay = Duration::from_secs(10);
    queue.send(future).await.unwrap();
    assert_eq!(queue.size().await.unwrap(), 1);
    queue.send(Message::new(json!("rust-retry"))).await.unwrap();
    let first = queue
        .receive(ReceiveOptions::default())
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(queue.size().await.unwrap(), 2);
    let started = tokio::time::Instant::now();
    let id = first.id.clone();
    first.nack().await.unwrap();
    let retry = queue
        .receive(ReceiveOptions {
            wait: Duration::from_secs(2),
            ..ReceiveOptions::default()
        })
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert!(started.elapsed() >= retry_delay);
    assert_eq!(retry.id, id);
    assert_eq!(retry.receive_count, Some(2));
    retry.nack().await.unwrap();
    assert_eq!(queue.size().await.unwrap(), 2);
    tokio::time::sleep(retry_delay).await;
    assert!(
        queue
            .receive(ReceiveOptions::default())
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(queue.size().await.unwrap(), 1);
}

#[tokio::test(start_paused = true)]
async fn memory_fifo_preserves_group_order_and_bounded_deduplication() {
    let provider = Memory::default();
    let name = QueueName::new("rust-fifo-groups").unwrap();
    let queue = provider
        .create_queue(
            name,
            CreateOptions {
                fifo: Some(true),
                ..CreateOptions::default()
            },
        )
        .await
        .unwrap();
    let message = |body, group, key| {
        let mut message = Message::new(json!(body));
        message.group_id = Some(String::from(group));
        message.deduplication_id = Some(String::from(key));
        message
    };
    let mut first = message("rust-first", "rust-group-a", "rust-unique");
    first.delay = Duration::from_secs(5);
    let first_id = queue.send(first).await.unwrap();
    queue
        .send(message("rust-second", "rust-group-a", "rust-second-key"))
        .await
        .unwrap();
    queue
        .send(message(
            "rust-other-group",
            "rust-group-b",
            "rust-other-key",
        ))
        .await
        .unwrap();
    assert_eq!(
        queue
            .send(message("rust-duplicate", "rust-group-a", "rust-unique"))
            .await
            .unwrap(),
        first_id
    );
    assert_eq!(queue.size().await.unwrap(), 3);

    let initial = queue.receive(ReceiveOptions::default()).await.unwrap();
    assert_eq!(initial.len(), 1);
    let other = initial.into_iter().next().unwrap();
    assert_eq!(other.body, "rust-other-group");
    other.ack().await.unwrap();
    tokio::time::advance(Duration::from_secs(5)).await;
    let leased = queue.receive(ReceiveOptions::default()).await.unwrap();
    assert_eq!(leased.len(), 1);
    let first = leased.into_iter().next().unwrap();
    assert_eq!(first.body, "rust-first");
    assert!(
        queue
            .receive(ReceiveOptions::default())
            .await
            .unwrap()
            .is_empty()
    );
    first.nack().await.unwrap();
    let retry = queue
        .receive(ReceiveOptions::default())
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(retry.id, first_id);
    assert_eq!(retry.receive_count, Some(2));
    retry.ack().await.unwrap();
    let second = queue
        .receive(ReceiveOptions::default())
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(second.body, "rust-second");
    second.ack().await.unwrap();

    tokio::time::advance(Duration::from_secs(295)).await;
    let next_id = queue
        .send(message(
            "rust-after-dedup-window",
            "rust-group-a",
            "rust-unique",
        ))
        .await
        .unwrap();
    assert_ne!(next_id, first_id);
    let next = queue
        .receive(ReceiveOptions::default())
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(next.body, "rust-after-dedup-window");
    next.ack().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn memory_dead_letter_retains_payload_attributes_and_id_after_exhausted_delivery() {
    let provider = Memory::default();
    let dead = QueueName::new("rust-memory-dead").unwrap();
    let queue = provider
        .create_queue(
            QueueName::new("rust-memory-source").unwrap(),
            CreateOptions {
                dead_letter_queue: Some(DeadLetterQueue {
                    name: dead.clone(),
                    max_receive_count: NonZeroU32::new(2).unwrap(),
                }),
                ..CreateOptions::default()
            },
        )
        .await
        .unwrap();
    let mut message = Message::new(json!({"fixture":"rust-poisoned-work"}));
    message
        .attributes
        .insert("rust-reason".into(), Attribute::Text("fixture".to_owned()));
    let original_id = queue.send(message).await.unwrap();
    for count in 1..=2 {
        let delivery = queue
            .receive(ReceiveOptions::default())
            .await
            .unwrap()
            .pop()
            .unwrap();
        assert_eq!(delivery.receive_count, Some(count));
        delivery.nack().await.unwrap();
    }
    assert!(
        queue
            .receive(ReceiveOptions::default())
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(queue.size().await.unwrap(), 0);
    assert!(provider.list_queues().await.unwrap().contains(&dead));
    let dead_queue = provider.queue(dead).await.unwrap();
    let terminal = dead_queue
        .receive(ReceiveOptions::default())
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(terminal.id, original_id);
    assert_eq!(terminal.receive_count, Some(1));
    assert_eq!(terminal.body, json!({"fixture":"rust-poisoned-work"}));
    assert!(
        matches!(&terminal.attributes["rust-reason"], Attribute::Text(value) if value == "fixture")
    );
    terminal.ack().await.unwrap();

    let expired_id = queue
        .send(Message::new(json!("rust-expired-lease")))
        .await
        .unwrap();
    let lease = ReceiveOptions {
        visibility_timeout: Some(Duration::from_secs(1)),
        ..ReceiveOptions::default()
    };
    let first = queue.receive(lease).await.unwrap().pop().unwrap();
    tokio::time::advance(Duration::from_secs(1)).await;
    let second = queue.receive(lease).await.unwrap().pop().unwrap();
    assert_eq!(first.id, second.id);
    first.ack().await.unwrap();
    tokio::time::advance(Duration::from_secs(1)).await;
    second.ack().await.unwrap();
    let terminal = dead_queue
        .receive(ReceiveOptions::default())
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(terminal.id, expired_id);
    assert_eq!(terminal.body, "rust-expired-lease");
    terminal.ack().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn memory_reports_routed_and_discarded_exhausted_deliveries_without_message_data() {
    #[derive(Default)]
    struct Capture(Mutex<Vec<(Level, String, serde_json::Value)>>);

    impl Logger for Capture {
        fn emit(&self, entry: Entry<'_>) {
            self.0.lock().unwrap().push((
                entry.level,
                entry.message.to_owned(),
                json!(entry.fields),
            ));
        }
    }

    let registry = Arc::new(Registry::default());
    let capture = Arc::new(Capture::default());
    registry.bond(LOGGER, capture.clone());
    let attempts = NonZeroU32::new(1).unwrap();
    let provider = Arc::new(
        Memory::new(MemoryOptions {
            max_receive_count: attempts,
            ..MemoryOptions::default()
        })
        .with_registry(&registry),
    );
    registry.bond(QUEUE, provider.clone());

    let dead_letter = DeadLetterQueue {
        name: QueueName::new("rust-memory-log-dead-letter").unwrap(),
        max_receive_count: attempts,
    };
    for (name, target) in [
        ("rust-memory-log-routed", Some(dead_letter.clone())),
        ("rust-memory-log-dropped", None),
    ] {
        let queue = provider
            .create_queue(
                QueueName::new(name).unwrap(),
                CreateOptions {
                    dead_letter_queue: target,
                    ..CreateOptions::default()
                },
            )
            .await
            .unwrap();
        queue
            .send(Message::new(json!({"fixture": "rust-queue-payload"})))
            .await
            .unwrap();
        let message = queue
            .receive(ReceiveOptions::default())
            .await
            .unwrap()
            .pop()
            .unwrap();
        message.nack().await.unwrap();
        assert!(
            queue
                .receive(ReceiveOptions::default())
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(queue.size().await.unwrap(), 0);
    }
    assert_eq!(
        provider
            .queue(dead_letter.name)
            .await
            .unwrap()
            .size()
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        *capture.0.lock().unwrap(),
        [
            (
                Level::Warn,
                "Memory queue moved exhausted deliveries to a dead-letter queue.".into(),
                json!({"messages": 1})
            ),
            (
                Level::Error,
                "Memory queue dropped exhausted deliveries without a dead-letter queue.".into(),
                json!({"messages": 1})
            ),
        ]
    );
    let weak_registry = Arc::downgrade(&registry);
    drop(registry);
    assert!(weak_registry.upgrade().is_none());
    provider.close().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn memory_subscriber_failures_wait_for_the_configured_retry_and_delivery_cap() {
    let retry = Duration::from_secs(2);
    let provider = Memory::new(MemoryOptions {
        redelivery_delay: Duration::ZERO,
        handler_failure_redelivery_delay: retry,
        ..MemoryOptions::default()
    });
    let dead = QueueName::new("rust-memory-subscriber-dead").unwrap();
    let dead_queue = provider.queue(dead.clone()).await.unwrap();
    let queue = provider
        .create_queue(
            QueueName::new("rust-memory-subscriber-source").unwrap(),
            CreateOptions {
                dead_letter_queue: Some(DeadLetterQueue {
                    name: dead,
                    max_receive_count: NonZeroU32::new(3).unwrap(),
                }),
                ..CreateOptions::default()
            },
        )
        .await
        .unwrap();
    let (events, mut observed) = mpsc::unbounded_channel();
    let subscription = subscribe(queue.clone(), ReceiveOptions::default(), move |delivery| {
        events
            .send((delivery.receive_count, tokio::time::Instant::now()))
            .unwrap();
        Box::pin(async { Err(QueueError::Unavailable) })
    });
    let id = queue
        .send(Message::new(json!("rust-subscriber-poison")))
        .await
        .unwrap();
    let mut previous = None;
    for expected in 1..=3 {
        let (count, time) = tokio::time::timeout(Duration::from_secs(4), observed.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(count, Some(expected));
        if let Some(previous) = previous {
            assert!(time - previous >= retry);
        }
        previous = Some(time);
    }
    assert_eq!(dead_queue.size().await.unwrap(), 0);
    let terminal = dead_queue
        .receive(ReceiveOptions {
            wait: retry + Duration::from_secs(1),
            ..ReceiveOptions::default()
        })
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert!(previous.unwrap().elapsed() >= retry);
    assert_eq!(terminal.id, id);
    assert_eq!(terminal.body, "rust-subscriber-poison");
    terminal.ack().await.unwrap();
    subscription.unsubscribe().await;
    assert!(observed.try_recv().is_err());
}

#[tokio::test]
async fn rabbitmq_can_close_before_first_broker_connection() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("amqp://{}", listener.local_addr().unwrap());
    let registry = Registry::default();
    let provider = RabbitMq::lazy(
        RabbitMqOptions {
            url: Some(SecretValue::new(&endpoint)),
            ..RabbitMqOptions::default()
        },
        &registry,
    )
    .unwrap();
    assert!(provider.list_queues().await.unwrap().is_empty());
    provider.close().await.unwrap();
    assert_eq!(provider.ping().await, Err(QueueError::Closed));
    assert!(
        tokio::time::timeout(Duration::from_millis(40), listener.accept())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn memory_create_provider_self_dlq_guard_zero_receive_and_non_fifo_rejection_match_contract()
{
    let opts = MemoryOptions {
        max_receive_count: NonZeroU32::new(1).unwrap(),
        ..MemoryOptions::default()
    };
    let provider = create_memory_provider(opts);

    // Self-referential DLQ name is ignored (drops cleanly instead of infinite loop).
    let loop_name = QueueName::new("rust-self-dlq").unwrap();
    let self_dlq = provider
        .create_queue(
            loop_name.clone(),
            CreateOptions {
                dead_letter_queue: Some(DeadLetterQueue {
                    name: loop_name.clone(),
                    max_receive_count: NonZeroU32::new(1).unwrap(),
                }),
                ..CreateOptions::default()
            },
        )
        .await
        .unwrap();
    self_dlq.send(Message::new(json!("drop-me"))).await.unwrap();
    assert!(
        self_dlq
            .receive(ReceiveOptions {
                max_messages: 0,
                ..ReceiveOptions::default()
            })
            .await
            .unwrap()
            .is_empty()
    );
    let delivery = self_dlq
        .receive(ReceiveOptions::default())
        .await
        .unwrap()
        .pop()
        .unwrap();
    delivery.nack().await.unwrap();
    assert!(
        self_dlq
            .receive(ReceiveOptions::default())
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(self_dlq.size().await.unwrap(), 0);

    // Non-FIFO queue rejects group_id / deduplication_id.
    let mut grouped = Message::new(json!("bad"));
    grouped.group_id = Some("g1".to_owned());
    assert_eq!(
        self_dlq.send(grouped).await,
        Err(QueueError::UnsupportedOption)
    );

    // Reset closes existing queues and clears the registry.
    provider.reset();
    assert!(provider.list_queues().await.unwrap().is_empty());
    assert_eq!(
        self_dlq.send(Message::new(json!("after-reset"))).await,
        Err(QueueError::Closed)
    );
}

#[tokio::test]
async fn rabbitmq_secrets_queue_arguments_and_lifecycle_shutdown_match_contract() {
    let definitions = Definitions::default();
    RabbitMq::register_secrets(&definitions);
    let url_def = definitions.get("RABBITMQ_URL").unwrap();
    assert!(url_def.required);
    assert_eq!(
        url_def.example.as_deref(),
        Some("amqp://guest:guest@localhost:5672")
    );
    assert_eq!(
        url_def.default.as_ref().map(SecretValue::expose),
        Some("amqp://localhost")
    );
    assert_eq!(RabbitMq::secret_definitions().len(), 1);

    // Build AMQP queue.declare arguments matching CreateOptions.
    let dlq = DeadLetterQueue {
        name: QueueName::new("orders-dlq").unwrap(),
        max_receive_count: NonZeroU32::new(3).unwrap(),
    };
    let args = RabbitMq::queue_arguments(&CreateOptions {
        message_retention_seconds: Some(60),
        max_message_size: Some(NonZeroU32::new(65_536).unwrap()),
        dead_letter_queue: Some(dlq),
        ..CreateOptions::default()
    })
    .unwrap();
    assert!(args.inner().contains_key("x-message-ttl"));
    assert!(args.inner().contains_key("x-max-length-bytes"));
    assert!(args.inner().contains_key("x-dead-letter-exchange"));
    assert!(args.inner().contains_key("x-dead-letter-routing-key"));

    // AMQP rejects FIFO and visibility_timeout options explicitly.
    assert_eq!(
        RabbitMq::queue_arguments(&CreateOptions {
            fifo: Some(true),
            ..CreateOptions::default()
        }),
        Err(QueueError::UnsupportedOption)
    );
    assert_eq!(
        RabbitMq::queue_arguments(&CreateOptions {
            visibility_timeout: Some(30),
            ..CreateOptions::default()
        }),
        Err(QueueError::UnsupportedOption)
    );

    // Lazy provider + lifecycle registration: shutdown hook closes without dialing.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("amqp://{}", listener.local_addr().unwrap());
    let registry = Registry::default();
    let provider = Arc::new(
        RabbitMq::lazy(
            RabbitMqOptions {
                url: Some(SecretValue::new(&endpoint)),
                ..RabbitMqOptions::default()
            },
            &registry,
        )
        .unwrap(),
    );
    let _guards = provider.register_lifecycle(&registry);
    let lifecycle = Arc::new(Lifecycle::default());
    LifecycleClient::new(&registry)
        .set_provider(lifecycle.clone())
        .unwrap();
    let shutdown = lifecycle.run_shutdown_hooks(None).await;
    assert_eq!(shutdown.hooks.len(), 1);
    assert_eq!(shutdown.hooks[0].name, "queue");
    assert!(shutdown.hooks[0].ok);
    assert_eq!(provider.ping().await, Err(QueueError::Closed));
    assert!(
        tokio::time::timeout(Duration::from_millis(40), listener.accept())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn redis_secrets_lazy_close_prefix_and_lifecycle_hooks_match_contract() {
    let definitions = Definitions::default();
    RedisQueue::register_secrets(&definitions);
    let url_def = definitions.get("REDIS_URL").unwrap();
    assert!(!url_def.required);
    assert_eq!(url_def.example.as_deref(), Some("redis://localhost:6379"));
    assert_eq!(
        url_def.default.as_ref().map(SecretValue::expose),
        Some("redis://localhost:6379")
    );
    assert_eq!(RedisQueue::secret_definitions().len(), 1);

    // Lazy provider uses default prefix and never dials before first use.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("redis://{}", listener.local_addr().unwrap());
    let registry = Registry::default();
    let provider = Arc::new(
        RedisQueue::lazy(
            RedisQueueOptions {
                url: Some(SecretValue::new(&endpoint)),
                ..RedisQueueOptions::default()
            },
            &registry,
        )
        .unwrap(),
    );
    assert_eq!(provider.namespace(), DEFAULT_REDIS_PREFIX);
    assert!(provider.list_queues().await.unwrap().is_empty());

    // Lifecycle shutdown hook runs cleanly without forcing a connection on an unused lazy provider.
    let _guards = provider.register_lifecycle(&registry);
    let lifecycle = Arc::new(Lifecycle::default());
    LifecycleClient::new(&registry)
        .set_provider(lifecycle.clone())
        .unwrap();
    let shutdown = lifecycle.run_shutdown_hooks(None).await;
    assert_eq!(shutdown.hooks.len(), 1);
    assert_eq!(shutdown.hooks[0].name, "queue");
    assert!(shutdown.hooks[0].ok);

    // Explicit close marks provider closed without touching the network.
    provider.close().await.unwrap();
    assert_eq!(provider.list_queues().await, Err(QueueError::Closed));
    assert_eq!(provider.ping().await, Err(QueueError::Closed));
    assert!(
        tokio::time::timeout(Duration::from_millis(40), listener.accept())
            .await
            .is_err()
    );
}

#[tokio::test]
#[ignore = "requires isolated RabbitMQ backing service in RABBITMQ_URL"]
async fn rabbitmq_live_queue_contract() {
    let url = std::env::var("RABBITMQ_URL").expect("set the isolated RabbitMQ URL");
    let provider = RabbitMq::open(&url).await.unwrap();
    queue_lifecycle(&provider, false).await;

    let registry = Registry::default();
    let options = RabbitMqOptions {
        url: Some(SecretValue::new(&url)),
        ..RabbitMqOptions::default()
    };
    let lazy = Arc::new(RabbitMq::lazy(options, &registry).unwrap());
    let _registration = lazy.register_lifecycle(&registry);
    let lifecycle = Arc::new(Lifecycle::default());
    LifecycleClient::new(&registry)
        .set_provider(lifecycle.clone())
        .unwrap();
    assert!(lifecycle.run_warmup().await.ok);
    lifecycle.mark_ready();
    if !lifecycle.readiness().await.ready {
        lazy.ping().await.unwrap();
    }
    let ready = lifecycle.readiness().await;
    assert!(ready.ready);
    assert_eq!(ready.checks.len(), 1);
    assert_eq!(ready.checks[0].name, "queue");
    assert!(!ready.checks[0].critical);
    assert!(ready.checks[0].ok);
    let shutdown = lifecycle.run_shutdown_hooks(None).await;
    assert_eq!(shutdown.hooks.len(), 1);
    assert_eq!(shutdown.hooks[0].name, "queue");
    assert!(shutdown.hooks[0].ok);
    assert_eq!(lazy.ping().await, Err(QueueError::Closed));
}

#[tokio::test]
#[ignore = "requires isolated RabbitMQ backing service in RABBITMQ_URL"]
async fn rabbitmq_live_queue_contract_recovers_existing_handles_after_transport_drop() {
    let endpoint = std::env::var("RABBITMQ_URL").expect("set the isolated RabbitMQ URL");
    let mut endpoint = Url::parse(&endpoint).expect("valid RabbitMQ endpoint");
    assert_eq!(endpoint.scheme(), "amqp");
    let target_host = endpoint.host_str().expect("RabbitMQ host").to_owned();
    let target_port = endpoint.port().unwrap_or(5672);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    endpoint.set_host(Some("127.0.0.1")).unwrap();
    endpoint
        .set_port(Some(listener.local_addr().unwrap().port()))
        .unwrap();
    let (interrupt, generation) = watch::channel(0_u8);
    let accepted = Arc::new(AtomicUsize::new(0));
    let proxy_connections = accepted.clone();
    let proxy = tokio::spawn(async move {
        let mut tunnels = JoinSet::new();
        loop {
            tokio::select! {
                result = listener.accept() => {
                    let (mut downstream, _) = result.unwrap();
                    let target_host = target_host.clone();
                    let mut generation = generation.clone();
                    // Mark the current generation before handing the socket off to its task.
                    generation.borrow_and_update();
                    proxy_connections.fetch_add(1, Ordering::SeqCst);
                    tunnels.spawn(async move {
                        tokio::select! {
                            _ = generation.changed() => {},
                            _ = async {
                                let mut upstream = TcpStream::connect((target_host.as_str(), target_port)).await?;
                                copy_bidirectional(&mut downstream, &mut upstream).await
                            } => {},
                        }
                    });
                },
                _ = tunnels.join_next(), if !tunnels.is_empty() => {},
            }
        }
    });

    let provider = RabbitMq::open(endpoint.as_str()).await.unwrap();
    let name = QueueName::new(format!("rust-rabbit-recover-{}", Uuid::new_v4().simple())).unwrap();
    let queue = provider.queue(name.clone()).await.unwrap();
    let initial_id = queue
        .send(Message::new(json!("rust-before-drop")))
        .await
        .unwrap();
    let before_drop = queue
        .receive(ReceiveOptions::default())
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(before_drop.id, initial_id);
    assert_eq!(before_drop.receive_count, Some(1));
    let (observed, mut deliveries) = mpsc::unbounded_channel();
    let subscription = subscribe(queue.clone(), ReceiveOptions::default(), move |delivery| {
        let outcome = observed.send((
            delivery.id.clone(),
            delivery.body.clone(),
            delivery.receive_count,
        ));
        Box::pin(async move { outcome.map_err(|_| QueueError::Closed) })
    });

    interrupt.send(1).unwrap();
    timeout(Duration::from_secs(12), async {
        loop {
            let ready = provider.ping().await.is_ok();
            if ready && accepted.load(Ordering::SeqCst) >= 2 && queue.size().await.is_ok() {
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("existing queue handle recovered after the isolated TCP drop");
    assert_eq!(
        timeout(Duration::from_secs(2), before_drop.ack())
            .await
            .expect("stale receipt was rejected promptly"),
        Err(QueueError::InvalidReceipt)
    );
    let fresh_id = queue
        .send(Message::new(json!("rust-after-drop")))
        .await
        .unwrap();
    let recovered = timeout(Duration::from_secs(8), async {
        (
            deliveries.recv().await.unwrap(),
            deliveries.recv().await.unwrap(),
        )
    })
    .await
    .expect("existing subscription resumed after the isolated TCP drop");
    assert_eq!(
        recovered.0,
        (initial_id, json!("rust-before-drop"), Some(2))
    );
    assert_eq!(recovered.1, (fresh_id, json!("rust-after-drop"), Some(1)));

    subscription.unsubscribe().await;
    provider.delete_queue(name).await.unwrap();
    assert_eq!(queue.size().await, Err(QueueError::Closed));
    provider.close().await.unwrap();
    proxy.abort();
    assert!(proxy.await.unwrap_err().is_cancelled());
}

#[tokio::test]
#[ignore = "requires isolated Redis in REDIS_URL and unique rust-prefixed namespace"]
async fn redis_live_queue_contract_and_independent_client_leases() {
    let url = std::env::var("REDIS_URL").expect("set the scoped Redis URL");
    let namespace = format!("rust-conformance-{}", Uuid::new_v4().simple());
    queue_lifecycle(&RedisQueue::open(&url, &namespace).await.unwrap(), false).await;

    let one = RedisQueue::open(&url, &namespace).await.unwrap();
    let two = RedisQueue::open(&url, &namespace).await.unwrap();
    let name = QueueName::new(format!("rust-queue-{}", Uuid::new_v4().simple())).unwrap();
    let first = one.queue(name.clone()).await.unwrap();
    let second = two.queue(name.clone()).await.unwrap();
    let check = tokio::spawn(two_clients(first.clone(), second.clone())).await;
    one.delete_queue(name.clone()).await.unwrap();
    assert_eq!(first.size().await, Err(QueueError::Closed));
    assert_eq!(second.size().await, Err(QueueError::Closed));
    let recreated = two.queue(name.clone()).await.unwrap();
    assert_eq!(recreated.size().await.unwrap(), 0);
    assert_eq!(second.size().await, Err(QueueError::Closed));
    two.delete_queue(name).await.unwrap();
    one.close().await.unwrap();
    two.close().await.unwrap();
    check.unwrap();
}

#[tokio::test]
#[ignore = "requires isolated Redis in REDIS_URL and a unique rust-prefixed namespace"]
async fn redis_live_batch_validates_every_message_before_writing_and_keeps_order() {
    let url = std::env::var("REDIS_URL").expect("set the scoped Redis URL");
    let namespace = format!("rust-batch-{}", Uuid::new_v4().simple());
    let writer = RedisQueue::open(&url, &namespace).await.unwrap();
    let reader = RedisQueue::open(&url, &namespace).await.unwrap();
    let name = QueueName::new("rust-live-batch").unwrap();
    let writes = writer.queue(name.clone()).await.unwrap();
    let reads = reader.queue(name.clone()).await.unwrap();

    let message = |id: &str, body: &str| Message {
        id: Some(id.to_owned()),
        ..Message::new(json!(body))
    };
    assert_eq!(
        writes
            .send_batch(vec![
                message("rust-first", "rust-valid"),
                message("", "rust-invalid")
            ])
            .await,
        Err(QueueError::InvalidMessage)
    );
    assert_eq!(reads.size().await.unwrap(), 0);
    assert!(writes.send_batch(Vec::new()).await.unwrap().is_empty());

    let ids = writes
        .send_batch(vec![
            message("rust-first", "rust-original"),
            message("rust-first", "rust-duplicate"),
            message("rust-second", "rust-next"),
        ])
        .await
        .unwrap();
    assert_eq!(ids, ["rust-first", "rust-first", "rust-second"]);
    assert_eq!(reads.size().await.unwrap(), 2);
    let delivered = reads.receive(ReceiveOptions::default()).await.unwrap();
    assert_eq!(
        delivered
            .iter()
            .map(|entry| (entry.id.as_str(), entry.body.as_str().unwrap()))
            .collect::<Vec<_>>(),
        [
            ("rust-first", "rust-original"),
            ("rust-second", "rust-next"),
        ]
    );
    for entry in delivered {
        entry.ack().await.unwrap();
    }
    writer.delete_queue(name).await.unwrap();
    assert_eq!(reads.size().await, Err(QueueError::Closed));
    writer.close().await.unwrap();
    reader.close().await.unwrap();
}

#[tokio::test]
#[ignore = "requires isolated Redis in REDIS_URL and a unique rust-prefixed namespace"]
async fn redis_live_subscriber_backs_off_twice_then_stops_retrying() {
    let url = std::env::var("REDIS_URL").expect("set the scoped Redis URL");
    let namespace = format!("rust-retry-{}", Uuid::new_v4().simple());
    let provider = RedisQueue::open(&url, &namespace).await.unwrap();
    let name = QueueName::new("rust-subscriber-retries").unwrap();
    let queue = provider.queue(name.clone()).await.unwrap();
    let (events, mut attempts) = mpsc::unbounded_channel();
    let subscription = subscribe(queue.clone(), ReceiveOptions::default(), move |entry| {
        let _ = events.send((entry.receive_count, tokio::time::Instant::now()));
        Box::pin(async { Err(QueueError::Unavailable) })
    });
    queue
        .send(Message::new(json!("rust-retry-fixture")))
        .await
        .unwrap();
    let (first, second, third) = timeout(Duration::from_secs(8), async {
        (
            attempts.recv().await.unwrap(),
            attempts.recv().await.unwrap(),
            attempts.recv().await.unwrap(),
        )
    })
    .await
    .unwrap();
    assert_eq!([first.0, second.0, third.0], [Some(1), Some(2), Some(3)]);
    assert!(second.1 - first.1 >= Duration::from_millis(950));
    assert!(third.1 - second.1 >= Duration::from_millis(1900));
    timeout(Duration::from_secs(2), async {
        while queue.size().await.unwrap() != 0 {
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    subscription.unsubscribe().await;
    assert!(attempts.try_recv().is_err());
    provider.delete_queue(name).await.unwrap();
    provider.close().await.unwrap();
}

async fn two_clients(
    one: std::sync::Arc<dyn molecule_api::queue::Queue>,
    two: std::sync::Arc<dyn molecule_api::queue::Queue>,
) {
    let mut original = Message::new(json!("rust-first"));
    original.deduplication_id = Some("rust-once".to_owned());
    let mut duplicate = Message::new(json!("rust-duplicate"));
    duplicate.deduplication_id = original.deduplication_id.clone();
    let (issued, repeated) = tokio::join!(one.send(original.clone()), two.send(duplicate));
    assert_eq!(issued.unwrap(), "rust-once");
    assert_eq!(repeated.unwrap(), "rust-once");
    assert_eq!(two.size().await.unwrap(), 1);
    let options = ReceiveOptions {
        max_messages: 1,
        visibility_timeout: Some(Duration::from_millis(250)),
        ..ReceiveOptions::default()
    };
    let (first, second) = tokio::join!(one.receive(options), two.receive(options));
    let mut leased = first.unwrap();
    leased.extend(second.unwrap());
    assert_eq!(leased.len(), 1);
    let delivery = leased.pop().unwrap();
    assert_eq!(delivery.id, "rust-once");
    assert_eq!(delivery.receive_count, Some(1));
    assert!(delivery.sent_at.is_some());
    assert_eq!(one.size().await.unwrap(), 1);
    let redelivered = two
        .receive(ReceiveOptions {
            wait: Duration::from_secs(3),
            ..options
        })
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(redelivered.id, delivery.id);
    assert_eq!(redelivered.body, delivery.body);
    assert_eq!(redelivered.receive_count, Some(2));
    assert_eq!(delivery.ack().await, Err(QueueError::InvalidReceipt));
    redelivered.reject().await.unwrap();
    assert_eq!(one.size().await.unwrap(), 0);
    one.send(original).await.unwrap();
    let pending = one
        .receive(ReceiveOptions::default())
        .await
        .unwrap()
        .pop()
        .unwrap();
    two.purge().await.unwrap();
    assert_eq!(pending.ack().await, Err(QueueError::InvalidReceipt));
}
