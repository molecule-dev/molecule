use std::panic::{AssertUnwindSafe, resume_unwind};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aws_sdk_sqs::Client;
use aws_sdk_sqs::config::{Credentials, Region};
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::{Json, Router};
use futures_util::FutureExt;
use molecule_api::queue::{
    Attribute, Delivery, Message, Queue, QueueError, QueueName, QueueProvider, ReceiveOptions,
};
use molecule_api_sqs::{Sqs, SqsOptions};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use uuid::Uuid;

fn name() -> QueueName {
    QueueName::new(format!("codex-test-rust-{}", Uuid::new_v4().simple())).unwrap()
}

fn policy(name: &QueueName) -> SqsOptions {
    SqsOptions {
        auto_create: true,
        queue_prefix: Some(name.as_str().to_owned()),
    }
}

async fn receive(queue: &dyn Queue) -> Delivery {
    for _ in 0..4 {
        let mut received = queue
            .receive(ReceiveOptions {
                max_messages: 1,
                wait: Duration::from_secs(5),
                ..ReceiveOptions::default()
            })
            .await
            .unwrap();
        if let Some(message) = received.pop() {
            return message;
        }
    }
    panic!("dedicated SQS queue did not return the test message");
}

async fn delivery_contract(provider: &Sqs, name: QueueName) {
    let queue = provider.queue(name.clone()).await.unwrap();
    assert_eq!(queue.name(), &name);
    let mut message = Message::new(json!({ "id": "rust-test-message" }));
    message
        .attributes
        .insert("test".into(), Attribute::Boolean(true));
    let sent = queue.send(message).await.unwrap();
    let first = receive(queue.as_ref()).await;
    assert_eq!(first.id, sent);
    assert_eq!(first.body, json!({ "id": "rust-test-message" }));
    assert!(matches!(first.attributes["test"], Attribute::Boolean(true)));
    assert!(first.sent_at.is_some());
    first.nack().await.unwrap();
    let again = receive(queue.as_ref()).await;
    assert_eq!(again.id, sent);
    assert!(again.receive_count.is_some_and(|count| count >= 2));
    again.ack().await.unwrap();
}

#[derive(Default)]
struct BrokerState {
    present: bool,
    sends: u32,
    receives: u32,
    acked: bool,
    requests: usize,
}

struct FakeBroker {
    queue: QueueName,
    queue_url: String,
    state: Mutex<BrokerState>,
}

async fn handle(
    State(broker): State<Arc<FakeBroker>>,
    headers: HeaderMap,
    bytes: Bytes,
) -> (StatusCode, Json<Value>) {
    let mut state = broker.state.lock().unwrap();
    state.requests += 1;
    assert!(headers.contains_key("authorization"));
    let target = headers
        .get("x-amz-target")
        .and_then(|target| target.to_str().ok())
        .unwrap_or_default();
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    let expected = broker.queue.as_str();
    let response = match target {
        "AmazonSQS.GetQueueUrl" => {
            assert_eq!(body["QueueName"], expected);
            if !state.present {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(
                        json!({ "__type": "AWS.SimpleQueueService.NonExistentQueue", "message": "fixture queue absent" }),
                    ),
                );
            }
            json!({ "QueueUrl": broker.queue_url })
        }
        "AmazonSQS.CreateQueue" => {
            assert_eq!(body["QueueName"], expected);
            state.present = true;
            json!({ "QueueUrl": broker.queue_url })
        }
        "AmazonSQS.ListQueues" => {
            assert_eq!(body["QueueNamePrefix"], expected);
            json!({ "QueueUrls": if state.present { vec![broker.queue_url.clone()] } else { Vec::new() } })
        }
        "AmazonSQS.SendMessage" => {
            assert_eq!(body["QueueUrl"], broker.queue_url);
            assert_eq!(
                body["MessageAttributes"]["test"]["DataType"],
                "String.Boolean"
            );
            state.sends += 1;
            json!({ "MessageId": "rust-fixture-id" })
        }
        "AmazonSQS.ReceiveMessage" => {
            assert_eq!(body["QueueUrl"], broker.queue_url);
            assert_eq!(body["MaxNumberOfMessages"], 1);
            assert_eq!(body["WaitTimeSeconds"], 5);
            state.receives += 1;
            json!({ "Messages": [{
                "MessageId": "rust-fixture-id",
                "Body": "{\"id\":\"rust-test-message\"}",
                "ReceiptHandle": "rust-fixture-receipt",
                "Attributes": {
                    "ApproximateReceiveCount": state.receives.to_string(),
                    "SentTimestamp": "1000",
                },
                "MessageAttributes": {
                    "test": { "DataType": "String.Boolean", "StringValue": "true" }
                },
            }] })
        }
        "AmazonSQS.ChangeMessageVisibility" => {
            assert_eq!(body["QueueUrl"], broker.queue_url);
            assert_eq!(body["ReceiptHandle"], "rust-fixture-receipt");
            assert_eq!(body["VisibilityTimeout"], 0);
            json!({})
        }
        "AmazonSQS.DeleteMessage" => {
            assert_eq!(body["QueueUrl"], broker.queue_url);
            assert_eq!(body["ReceiptHandle"], "rust-fixture-receipt");
            state.acked = true;
            json!({})
        }
        "AmazonSQS.DeleteQueue" => {
            assert_eq!(body["QueueUrl"], broker.queue_url);
            state.present = false;
            json!({})
        }
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "__type": "UnsupportedOperation" })),
            );
        }
    };
    (StatusCode::OK, Json(response))
}

#[tokio::test]
async fn sqs_protocol_stub_scopes_queue_lifecycle_and_receipts() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let name = name();
    let broker = Arc::new(FakeBroker {
        queue: name.clone(),
        queue_url: format!("{endpoint}/000000000000/{}", name.as_str()),
        state: Mutex::default(),
    });
    let app = Router::new().fallback(handle).with_state(broker.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = Client::from_conf(
        aws_sdk_sqs::Config::builder()
            .behavior_version_latest()
            .region(Region::new("us-east-1"))
            .credentials_provider(Credentials::new(
                "rust-fixture",
                "rust-fixture",
                None,
                None,
                "test",
            ))
            .http_client(aws_smithy_http_client::Builder::new().build_http())
            .endpoint_url(endpoint)
            .build(),
    );
    let provider = Sqs::new(client, policy(&name)).unwrap();
    let unauthorized = QueueName::new("rust-other-queue").unwrap();
    assert!(matches!(
        provider.queue(unauthorized).await,
        Err(QueueError::InvalidName)
    ));
    assert_eq!(broker.state.lock().unwrap().requests, 0);
    provider.ping().await.unwrap();
    delivery_contract(&provider, name.clone()).await;
    assert_eq!(
        provider.list_queues().await.unwrap(),
        std::slice::from_ref(&name)
    );
    provider.delete_queue(name).await.unwrap();
    assert!(provider.list_queues().await.unwrap().is_empty());
    provider.close().await.unwrap();
    assert_eq!(provider.ping().await, Err(QueueError::Closed));
    let observed = broker.state.lock().unwrap();
    assert_eq!(observed.sends, 1);
    assert_eq!(observed.receives, 2);
    assert!(observed.acked);
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured AWS SQS credentials that can manage a dedicated codex-test-rust-* queue"]
async fn sqs_live_dedicated_queue_and_receipts() {
    let name = name();
    let provider = Sqs::from_environment(policy(&name)).unwrap();
    let outcome = AssertUnwindSafe(delivery_contract(&provider, name.clone()))
        .catch_unwind()
        .await;
    let cleanup = provider.delete_queue(name).await;
    assert!(cleanup.is_ok(), "dedicated SQS queue cleanup failed");
    if let Err(failure) = outcome {
        resume_unwind(failure);
    }
    provider.close().await.unwrap();
}
