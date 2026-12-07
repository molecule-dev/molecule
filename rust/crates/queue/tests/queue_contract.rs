use std::time::Duration;

use molecule_api::queue::{
    Attribute, Message, QueueError, QueueName, QueueProvider, ReceiveOptions, subscribe,
};
use molecule_api_queue::{Memory, RabbitMq};
use serde_json::json;
use tokio::sync::mpsc;
use uuid::Uuid;

async fn queue_lifecycle(provider: &dyn QueueProvider) {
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
    assert_eq!(provider.ping().await, Err(QueueError::Closed));
}

#[tokio::test]
async fn memory_queue_contract_and_expired_receipts() {
    queue_lifecycle(&Memory::default()).await;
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
    assert_eq!(first.ack().await, Err(QueueError::InvalidReceipt));
    retry.ack().await.unwrap();
}

#[tokio::test]
#[ignore = "requires isolated RabbitMQ backing service in RABBITMQ_URL"]
async fn rabbitmq_live_queue_contract() {
    let url = std::env::var("RABBITMQ_URL").expect("set the isolated RabbitMQ URL");
    let provider = RabbitMq::open(&url).await.unwrap();
    queue_lifecycle(&provider).await;
}
