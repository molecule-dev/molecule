use std::io::Write as _;
use std::num::NonZeroU32;
use std::panic::{AssertUnwindSafe, resume_unwind};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aws_sdk_sqs::Client;
use aws_sdk_sqs::config::{Credentials, Region};
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::{Json, Router};
use futures_util::FutureExt;
use molecule_api::bond::Registry;
use molecule_api::queue::{
    Attribute, CreateOptions, DeadLetterQueue, Delivery, Message, Queue, QueueClient,
    QueueClientError, QueueError, QueueName, QueueProvider, ReceiveOptions, SubscribeConfig,
    subscribe,
};
use molecule_api::secrets::Definitions;
use molecule_api_sqs::{
    DEFAULT_SUBSCRIBE_CONFIG, Sqs, SqsConfig, SqsOptions, create_provider, register_secrets,
};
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

#[tokio::test]
async fn sqs_protocol_default_chain_signs_with_profile_and_environment_credentials() {
    const CHILD: &str = "MOLECULE_RUST_SQS_CREDENTIAL_CHAIN_CHILD";
    const PROFILE: &str = "rust-sqs-profile";
    const ENVIRONMENT: &str = "rust-sqs-environment";
    const FIXTURE_TOKEN: &str = "rust-sqs-fixture-session";
    if std::env::var_os(CHILD).is_some() {
        let provider = Sqs::from_environment(policy(&name())).unwrap();
        provider.ping().await.unwrap();
        provider.close().await.unwrap();
        return;
    }

    let configuration = tempfile::tempdir().unwrap();
    let mut credentials = tempfile::NamedTempFile::new_in(configuration.path()).unwrap();
    writeln!(
        credentials,
        "[{PROFILE}]\naws_access_key_id = {PROFILE}\naws_secret_access_key = rust-profile-fixture"
    )
    .unwrap();
    let observed = Arc::new(Mutex::new(Vec::new()));
    let app = Router::new()
        .fallback(
            |State(observed): State<Arc<Mutex<Vec<&'static str>>>>,
             headers: HeaderMap,
             body: Bytes| async move {
                let Ok(body) = serde_json::from_slice::<Value>(&body) else {
                    return (StatusCode::BAD_REQUEST, Json(json!({})));
                };
                let signature = headers
                    .get("authorization")
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or_default();
                let target = headers
                    .get("x-amz-target")
                    .and_then(|value| value.to_str().ok());
                let token = headers
                    .get("x-amz-security-token")
                    .and_then(|value| value.to_str().ok());
                let source = match (signature, token) {
                    (signature, None)
                        if signature
                            .starts_with("AWS4-HMAC-SHA256 Credential=rust-sqs-profile/") =>
                    {
                        PROFILE
                    }
                    (signature, Some(FIXTURE_TOKEN))
                        if signature
                            .starts_with("AWS4-HMAC-SHA256 Credential=rust-sqs-environment/") =>
                    {
                        ENVIRONMENT
                    }
                    _ => return (StatusCode::FORBIDDEN, Json(json!({}))),
                };
                let scoped = body["QueueNamePrefix"]
                    .as_str()
                    .is_some_and(|prefix| prefix.starts_with("codex-test-rust-"));
                if target != Some("AmazonSQS.ListQueues") || !scoped || body["MaxResults"] != 1 {
                    return (StatusCode::BAD_REQUEST, Json(json!({})));
                }
                observed.lock().unwrap().push(source);
                (StatusCode::OK, Json(json!({"QueueUrls":[]})))
            },
        )
        .with_state(observed.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await });
    let results = tokio::task::spawn_blocking(move || {
        [PROFILE, ENVIRONMENT].map(|case| {
            let mut child = Command::new(std::env::current_exe().unwrap());
            child
                .args([
                    "--exact",
                    "sqs_protocol_default_chain_signs_with_profile_and_environment_credentials",
                ])
                .env_clear()
                .env(CHILD, case)
                .env("AWS_PROFILE", PROFILE)
                .env("AWS_SHARED_CREDENTIALS_FILE", credentials.path())
                .env("AWS_CONFIG_FILE", configuration.path().join("config"))
                .env("AWS_EC2_METADATA_DISABLED", "true")
                .env("SQS_ENDPOINT", &endpoint);
            if case == ENVIRONMENT {
                child
                    .env("AWS_ACCESS_KEY_ID", ENVIRONMENT)
                    .env("AWS_SECRET_ACCESS_KEY", "rust-environment-fixture")
                    .env("AWS_SESSION_TOKEN", FIXTURE_TOKEN);
            }
            child.output().unwrap().status.success()
        })
    })
    .await
    .unwrap();
    server.abort();
    assert_eq!(results, [true, true]);
    assert_eq!(*observed.lock().unwrap(), [PROFILE, ENVIRONMENT]);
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

async fn batch_contract(queue: &dyn Queue) -> usize {
    let messages = (0..2)
        .map(|index| Message::new(json!({"fixture":format!("rust-batch-{index}")})))
        .collect();
    let ids = queue.send_batch(messages).await.unwrap();
    assert_eq!(ids.len(), 2);
    assert_ne!(ids[0], ids[1]);
    let size = queue.size().await.unwrap();
    queue.purge().await.unwrap();
    size
}

#[test]
fn sqs_registers_canonical_public_aws_configuration_metadata() {
    let definitions = Definitions::default();
    register_secrets(&definitions);
    let region = definitions.get("AWS_REGION").unwrap();
    assert!(region.required);
    assert_eq!(region.default.unwrap().expose(), "us-east-1");
    for name in ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"] {
        let credential = definitions.get(name).unwrap();
        assert!(credential.required);
        assert_eq!(
            credential.help_url.as_deref(),
            Some("https://console.aws.amazon.com/iam/")
        );
        assert!(credential.default.is_none());
    }
    let endpoint = definitions.get("SQS_ENDPOINT").unwrap();
    assert!(!endpoint.required);
    assert_eq!(endpoint.example.as_deref(), Some("http://localhost:4566"));
}

#[derive(Default)]
struct BrokerState {
    present: bool,
    sends: u32,
    receives: u32,
    acked: bool,
    purged: bool,
    batch_count: usize,
    requests: usize,
    created_attributes: Option<Value>,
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
        "AmazonSQS.GetQueueUrl" if body["QueueName"] == format!("{expected}-dlq") => {
            json!({"QueueUrl": format!("{}-dlq", broker.queue_url)})
        }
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
            state.created_attributes = body.get("Attributes").cloned();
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
        "AmazonSQS.SendMessageBatch" => {
            assert_eq!(body["QueueUrl"], broker.queue_url);
            let entries = body["Entries"].as_array().unwrap();
            state.batch_count = entries.len();
            let successful: Vec<_> = entries.iter().enumerate().map(|(index, entry)| {
                let message: Value = serde_json::from_str(entry["MessageBody"].as_str().unwrap()).unwrap();
                assert_eq!(message, json!({"fixture":format!("rust-batch-{index}")}));
                json!({"Id":entry["Id"],"MessageId":format!("rust-fixture-batch-{index}"),"MD5OfMessageBody":"rust-fixture"})
            }).collect();
            json!({"Successful":successful,"Failed":[]})
        }
        "AmazonSQS.GetQueueAttributes" if body["AttributeNames"] == json!(["QueueArn"]) => {
            assert_eq!(body["QueueUrl"], format!("{}-dlq", broker.queue_url));
            json!({"Attributes":{"QueueArn":format!("arn:aws:sqs:us-east-1:000000000000:{expected}-dlq")}})
        }
        "AmazonSQS.GetQueueAttributes" => {
            assert_eq!(body["QueueUrl"], broker.queue_url);
            assert_eq!(
                body["AttributeNames"],
                json!(["ApproximateNumberOfMessages"])
            );
            json!({"Attributes":{"ApproximateNumberOfMessages":state.batch_count.to_string()}})
        }
        "AmazonSQS.PurgeQueue" => {
            assert_eq!(body["QueueUrl"], broker.queue_url);
            state.purged = true;
            json!({})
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
    let provider = Sqs::new(client.clone(), policy(&name)).unwrap();
    let unauthorized = QueueName::new("rust-other-queue").unwrap();
    assert!(matches!(
        provider.queue(unauthorized).await,
        Err(QueueError::InvalidName)
    ));
    assert_eq!(broker.state.lock().unwrap().requests, 0);
    assert!(matches!(
        QueueProvider::create_queue(
            &provider,
            name.clone(),
            CreateOptions {
                fifo: Some(true),
                ..CreateOptions::default()
            }
        )
        .await,
        Err(QueueError::UnsupportedOption)
    ));
    assert!(matches!(
        QueueProvider::create_queue(
            &provider,
            name.clone(),
            CreateOptions {
                dead_letter_queue: Some(DeadLetterQueue {
                    name: QueueName::new("rust-outside-prefix").unwrap(),
                    max_receive_count: NonZeroU32::new(3).unwrap(),
                }),
                ..CreateOptions::default()
            }
        )
        .await,
        Err(QueueError::InvalidName)
    ));
    assert_eq!(broker.state.lock().unwrap().requests, 0);
    provider.ping().await.unwrap();
    delivery_contract(&provider, name.clone()).await;
    let queue = provider.queue(name.clone()).await.unwrap();
    assert_eq!(batch_contract(queue.as_ref()).await, 2);
    assert_eq!(
        provider.list_queues().await.unwrap(),
        std::slice::from_ref(&name)
    );
    provider.delete_queue(name.clone()).await.unwrap();
    assert!(provider.list_queues().await.unwrap().is_empty());
    let lookup_only = Sqs::new(
        client,
        SqsOptions {
            auto_create: false,
            ..policy(&name)
        },
    )
    .unwrap();
    assert!(matches!(
        lookup_only.queue(name.clone()).await,
        Err(QueueError::Unavailable)
    ));
    assert_eq!(
        lookup_only.create_queue(name.clone()).await.unwrap().name(),
        &name
    );
    let dlq = QueueName::new(format!("{}-dlq", name.as_str())).unwrap();
    QueueProvider::create_queue(
        &lookup_only,
        name.clone(),
        CreateOptions {
            fifo: Some(false),
            visibility_timeout: Some(20),
            message_retention_seconds: Some(3600),
            max_message_size: NonZeroU32::new(4096),
            dead_letter_queue: Some(DeadLetterQueue {
                name: dlq.clone(),
                max_receive_count: NonZeroU32::new(4).unwrap(),
            }),
        },
    )
    .await
    .unwrap();
    {
        let state = broker.state.lock().unwrap();
        let attributes = state.created_attributes.as_ref().unwrap();
        assert_eq!(attributes["VisibilityTimeout"], "20");
        assert_eq!(attributes["MessageRetentionPeriod"], "3600");
        assert_eq!(attributes["MaximumMessageSize"], "4096");
        let redrive: Value =
            serde_json::from_str(attributes["RedrivePolicy"].as_str().unwrap()).unwrap();
        assert_eq!(
            redrive,
            json!({
                "deadLetterTargetArn":format!("arn:aws:sqs:us-east-1:000000000000:{}", dlq.as_str()),
                "maxReceiveCount":4
            })
        );
    }
    lookup_only.delete_queue(name).await.unwrap();
    provider.close().await.unwrap();
    assert_eq!(provider.ping().await, Err(QueueError::Closed));
    let observed = broker.state.lock().unwrap();
    assert_eq!(observed.sends, 1);
    assert_eq!(observed.receives, 2);
    assert!(observed.acked);
    assert!(observed.purged);
    assert_eq!(observed.batch_count, 2);
    server.abort();
}

#[tokio::test]
async fn sqs_protocol_stub_covers_url_cache_batch_chunking_fifo_pagination_and_subscribe() {
    #[derive(Default)]
    struct StubState {
        get_url_calls: usize,
        batch_sizes: Vec<usize>,
        last_send_had_attrs: bool,
        last_send_dedup: Option<String>,
        last_send_group: Option<String>,
        last_receive_max: Option<i64>,
        list_calls: usize,
        duplicate_token_mode: bool,
        deletes: Vec<String>,
        visibility_changes: Vec<String>,
        subscribe_deliveries: Vec<Value>,
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let base_url = endpoint.clone();
    let state = Arc::new(Mutex::new(StubState::default()));

    let app = Router::new()
        .fallback(
            move |State(state): State<Arc<Mutex<StubState>>>,
                  headers: HeaderMap,
                  body: Bytes| {
                let base_url = base_url.clone();
                async move {
                    let target = headers
                        .get("x-amz-target")
                        .and_then(|value| value.to_str().ok())
                        .unwrap_or_default();
                    let payload: Value = serde_json::from_slice(&body).unwrap_or_default();
                    let mut guard = state.lock().unwrap();
                    let response = match target {
                        "AmazonSQS.GetQueueUrl" => {
                            guard.get_url_calls += 1;
                            let name = payload["QueueName"].as_str().unwrap();
                            json!({ "QueueUrl": format!("{base_url}/000000000000/{name}") })
                        }
                        "AmazonSQS.DeleteQueue" => json!({}),
                        "AmazonSQS.SendMessage" => {
                            guard.last_send_had_attrs = payload.get("MessageAttributes").is_some();
                            guard.last_send_dedup = payload["MessageDeduplicationId"]
                                .as_str()
                                .map(str::to_owned);
                            guard.last_send_group =
                                payload["MessageGroupId"].as_str().map(str::to_owned);
                            json!({ "MessageId": "msg-single-1" })
                        }
                        "AmazonSQS.SendMessageBatch" => {
                            let entries = payload["Entries"].as_array().unwrap();
                            guard.batch_sizes.push(entries.len());
                            let successful: Vec<_> = entries
                                .iter()
                                .map(|entry| {
                                    json!({
                                        "Id": entry["Id"],
                                        "MessageId": format!("batch-{}", entry["Id"].as_str().unwrap()),
                                        "MD5OfMessageBody": "abc"
                                    })
                                })
                                .collect();
                            json!({ "Successful": successful, "Failed": [] })
                        }
                        "AmazonSQS.ReceiveMessage" => {
                            guard.last_receive_max = payload["MaxNumberOfMessages"].as_i64();
                            if let Some(next) = guard.subscribe_deliveries.pop() {
                                json!({ "Messages": [next] })
                            } else if payload["QueueUrl"]
                                .as_str()
                                .is_some_and(|u| u.ends_with("/plain-body"))
                            {
                                json!({
                                    "Messages": [{
                                        "MessageId": "raw-1",
                                        "Body": "not valid json",
                                        "ReceiptHandle": "rh-raw-1"
                                    }]
                                })
                            } else {
                                json!({ "Messages": [] })
                            }
                        }
                        "AmazonSQS.GetQueueAttributes" => json!({ "Attributes": {} }),
                        "AmazonSQS.ListQueues" => {
                            guard.list_calls += 1;
                            if guard.duplicate_token_mode {
                                json!({
                                    "QueueUrls": [format!("{base_url}/000000000000/q-dup")],
                                    "NextToken": "stuck-token"
                                })
                            } else if payload.get("NextToken").is_none() {
                                json!({
                                    "QueueUrls": [format!("{base_url}/000000000000/q-b")],
                                    "NextToken": "page-2"
                                })
                            } else {
                                json!({
                                    "QueueUrls": [format!("{base_url}/000000000000/q-a")]
                                })
                            }
                        }
                        "AmazonSQS.DeleteMessage" => {
                            guard
                                .deletes
                                .push(payload["ReceiptHandle"].as_str().unwrap().to_owned());
                            json!({})
                        }
                        "AmazonSQS.ChangeMessageVisibility" => {
                            guard
                                .visibility_changes
                                .push(payload["ReceiptHandle"].as_str().unwrap().to_owned());
                            json!({})
                        }
                        _ => json!({}),
                    };
                    (StatusCode::OK, Json(response))
                }
            },
        )
        .with_state(state.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    // Programmatic SqsConfig redacts credentials in Debug and signs requests cleanly.
    let cfg = SqsConfig {
        region: Some("us-west-2".into()),
        access_key_id: Some("stub-key-id".into()),
        secret_access_key: Some("stub-secret-value".into()),
        endpoint: Some(endpoint),
        auto_create: false,
        queue_prefix: None,
    };
    let dbg = format!("{cfg:?}");
    assert!(!dbg.contains("stub-key-id"));
    assert!(!dbg.contains("stub-secret-value"));
    let provider = create_provider(cfg).unwrap();

    // URL caching: second queue() lookup reuses cache, delete_queue evicts it.
    let std_name = QueueName::new("plain-body").unwrap();
    let q1 = provider.queue(std_name.clone()).await.unwrap();
    let _q2 = provider.queue(std_name.clone()).await.unwrap();
    assert_eq!(state.lock().unwrap().get_url_calls, 1);

    // Send without attributes omits MessageAttributes; delay > 900s and dedup on standard fail.
    let sent_id = q1.send(Message::new(json!({"ok": true}))).await.unwrap();
    assert_eq!(sent_id, "msg-single-1");
    assert!(!state.lock().unwrap().last_send_had_attrs);
    let mut bad_delay = Message::new(json!({}));
    bad_delay.delay = Duration::from_secs(901);
    assert_eq!(q1.send(bad_delay).await, Err(QueueError::UnsupportedOption));
    let mut bad_dedup = Message::new(json!({}));
    bad_dedup.deduplication_id = Some("d1".into());
    assert_eq!(q1.send(bad_dedup).await, Err(QueueError::UnsupportedOption));

    // send_batch chunks > 10 messages into 10 + 2 batches and returns all 12 IDs.
    let batch: Vec<Message> = (0..12).map(|i| Message::new(json!({"index": i}))).collect();
    let ids = q1.send_batch(batch).await.unwrap();
    assert_eq!(ids.len(), 12);
    assert_eq!(state.lock().unwrap().batch_sizes, vec![10, 2]);

    // receive: max_messages=0 short-circuits; max_messages=25 caps to 10; non-JSON body falls back
    // to string; missing ApproximateReceiveCount defaults to Some(1); missing size attr returns 0.
    assert!(
        q1.receive(ReceiveOptions {
            max_messages: 0,
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty()
    );
    let received = q1
        .receive(ReceiveOptions {
            max_messages: 25,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(state.lock().unwrap().last_receive_max, Some(10));
    assert_eq!(received.len(), 1);
    assert_eq!(received[0].body, json!("not valid json"));
    assert_eq!(received[0].receive_count, Some(1));
    assert_eq!(q1.size().await.unwrap(), 0);

    // FIFO queue requires group_id, forbids delay, auto-populates deduplication_id when omitted.
    let fifo_name = QueueName::new("jobs.fifo").unwrap();
    let fifo = provider.queue(fifo_name.clone()).await.unwrap();
    assert_eq!(
        fifo.send(Message::new(json!({}))).await,
        Err(QueueError::UnsupportedOption)
    );
    let mut fifo_msg = Message::new(json!({"step": 1}));
    fifo_msg.group_id = Some("g1".into());
    fifo.send(fifo_msg).await.unwrap();
    assert_eq!(state.lock().unwrap().last_send_group.as_deref(), Some("g1"));
    assert!(state.lock().unwrap().last_send_dedup.is_some());

    // CreateOptions bounds validation.
    for bad_opts in [
        CreateOptions {
            visibility_timeout: Some(43_201),
            ..Default::default()
        },
        CreateOptions {
            message_retention_seconds: Some(30),
            ..Default::default()
        },
        CreateOptions {
            max_message_size: NonZeroU32::new(512),
            ..Default::default()
        },
    ] {
        assert_eq!(
            QueueProvider::create_queue(&provider, std_name.clone(), bad_opts)
                .await
                .err(),
            Some(QueueError::UnsupportedOption)
        );
    }

    // list_queues paginates across NextToken and sorts results; duplicate token fails closed.
    let listed = provider.list_queues().await.unwrap();
    assert_eq!(
        listed.iter().map(QueueName::as_str).collect::<Vec<_>>(),
        vec!["q-a", "q-b"]
    );
    state.lock().unwrap().duplicate_token_mode = true;
    assert_eq!(provider.list_queues().await, Err(QueueError::Unavailable));

    // subscribe(): successful handler deletes message; failing handler leaves lease untouched.
    let sub_queue = provider
        .queue(QueueName::new("sub-q").unwrap())
        .await
        .unwrap();
    {
        let mut guard = state.lock().unwrap();
        guard.subscribe_deliveries.push(json!({
            "MessageId": "sub-fail",
            "Body": "{\"fail\":true}",
            "ReceiptHandle": "rh-sub-fail"
        }));
        guard.subscribe_deliveries.push(json!({
            "MessageId": "sub-ok",
            "Body": "{\"fail\":false}",
            "ReceiptHandle": "rh-sub-ok"
        }));
    }
    let processed = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&processed);
    let sub = subscribe(
        sub_queue.clone(),
        ReceiveOptions {
            max_messages: 1,
            wait: Duration::from_secs(1),
            ..Default::default()
        },
        move |delivery| {
            let seen = Arc::clone(&seen);
            let id = delivery.id.clone();
            let should_fail = delivery.body["fail"].as_bool().unwrap_or(false);
            Box::pin(async move {
                seen.lock().unwrap().push(id);
                if should_fail {
                    Err(QueueError::InvalidMessage)
                } else {
                    Ok(())
                }
            })
        },
    );
    for _ in 0..40 {
        if processed.lock().unwrap().len() >= 2 && !state.lock().unwrap().deletes.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    sub.unsubscribe().await;
    assert_eq!(state.lock().unwrap().deletes, vec!["rh-sub-ok"]);
    assert!(
        state.lock().unwrap().visibility_changes.is_empty(),
        "handler errors must not call ChangeMessageVisibility(0)"
    );

    // delete_queue evicts cached URL so the next lookup hits GetQueueUrl again.
    let before_evict = state.lock().unwrap().get_url_calls;
    provider.delete_queue(std_name.clone()).await.unwrap();
    let _ = provider.queue(std_name.clone()).await.unwrap();
    assert_eq!(state.lock().unwrap().get_url_calls, before_evict + 1);

    // close() marks provider and existing queue handles closed.
    provider.close().await.unwrap();
    assert_eq!(
        provider.queue(std_name).await.err(),
        Some(QueueError::Closed)
    );
    assert_eq!(q1.size().await, Err(QueueError::Closed));
    assert_eq!(q1.purge().await, Err(QueueError::Closed));
    assert_eq!(provider.list_queues().await, Err(QueueError::Closed));
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured AWS SQS credentials for a dedicated codex-test-rust-* queue"]
async fn sqs_live_configured_queue_limits_through_application_bond() {
    let name = name();
    let provider = Arc::new(
        Sqs::from_environment(SqsOptions {
            auto_create: false,
            ..policy(&name)
        })
        .unwrap(),
    );
    let registry = Registry::default();
    let client = QueueClient::new(&registry);
    client.set_provider(provider.clone()).unwrap();
    let run = async {
        let options = CreateOptions {
            visibility_timeout: Some(20),
            message_retention_seconds: Some(3600),
            max_message_size: NonZeroU32::new(4096),
            ..CreateOptions::default()
        };
        let queue = client
            .create_queue(name.clone(), options.clone())
            .await
            .unwrap();
        assert_eq!(
            client
                .create_queue(name.clone(), options)
                .await
                .unwrap()
                .name(),
            &name
        );
        assert!(
            client
                .send(
                    name.clone(),
                    Message::new(json!("rust-oversize".repeat(400)))
                )
                .await
                .is_err()
        );
        let fixture = json!({"message":"rust-configured-queue"});
        let sent = client
            .send(name.clone(), Message::new(fixture.clone()))
            .await
            .unwrap();
        let delivery = receive(queue.as_ref()).await;
        assert_eq!(delivery.id, sent);
        assert_eq!(delivery.body, fixture);
        assert!(
            client
                .receive(
                    name.clone(),
                    ReceiveOptions {
                        wait: Duration::from_secs(1),
                        ..ReceiveOptions::default()
                    }
                )
                .await
                .unwrap()
                .is_empty()
        );
        delivery.ack().await.unwrap();
    };
    let outcome = AssertUnwindSafe(run).catch_unwind().await;
    assert!(
        provider.delete_queue(name).await.is_ok(),
        "dedicated SQS queue cleanup failed"
    );
    if let Err(failure) = outcome {
        resume_unwind(failure);
    }
    provider.close().await.unwrap();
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

#[tokio::test]
#[ignore = "requires configured AWS SQS credentials for a dedicated codex-test-rust-* queue"]
async fn sqs_live_dedicated_batch_attributes_and_purge() {
    let name = name();
    let provider = Sqs::from_environment(SqsOptions {
        auto_create: false,
        ..policy(&name)
    })
    .unwrap();
    let run = async {
        let queue = provider.create_queue(name.clone()).await.unwrap();
        assert_eq!(queue.name(), &name);
        batch_contract(queue.as_ref()).await;
    };
    let outcome = AssertUnwindSafe(run).catch_unwind().await;
    let cleanup = provider.delete_queue(name).await;
    assert!(cleanup.is_ok(), "dedicated SQS queue cleanup failed");
    if let Err(failure) = outcome {
        resume_unwind(failure);
    }
    provider.close().await.unwrap();
}

#[tokio::test]
#[ignore = "requires configured AWS SQS credentials for a dedicated codex-test-rust-*.fifo queue"]
async fn sqs_live_fifo_orders_a_group_and_suppresses_retries() {
    let name = QueueName::new(format!("{}.fifo", name().as_str())).unwrap();
    let provider = Sqs::from_environment(SqsOptions {
        auto_create: false,
        ..policy(&name)
    })
    .unwrap();
    let outcome = AssertUnwindSafe(async {
        let queue = QueueProvider::create_queue(
            &provider,
            name.clone(),
            CreateOptions {
                fifo: Some(true),
                visibility_timeout: Some(20),
                message_retention_seconds: Some(3600),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(queue.name(), &name);
        let message = |index| Message {
            group_id: Some("rust-fifo-fixture".to_owned()),
            deduplication_id: Some(format!("rust-fifo-message-{index}")),
            ..Message::new(json!({"step": index}))
        };
        let first_id = queue.send(message(1)).await.unwrap();
        assert_eq!(queue.send(message(1)).await.unwrap(), first_id);
        let next_id = queue.send(message(2)).await.unwrap();
        assert_ne!(first_id, next_id);
        let first = receive(queue.as_ref()).await;
        assert_eq!(first.id, first_id);
        assert_eq!(first.body, json!({"step": 1}));

        let wait = ReceiveOptions {
            wait: Duration::from_secs(1),
            ..Default::default()
        };
        assert!(queue.receive(wait).await.unwrap().is_empty());
        first.ack().await.unwrap();
        let next = receive(queue.as_ref()).await;
        assert_eq!(next.id, next_id);
        assert_eq!(next.body, json!({"step": 2}));
        next.ack().await.unwrap();
        assert!(queue.receive(wait).await.unwrap().is_empty());
    })
    .catch_unwind()
    .await;
    assert!(
        provider.delete_queue(name).await.is_ok(),
        "dedicated FIFO queue cleanup failed"
    );
    provider.close().await.unwrap();
    if let Err(failure) = outcome {
        resume_unwind(failure);
    }
}

#[tokio::test]
async fn sqs_queue_client_lifecycle_and_configurable_subscribe_defaults() {
    use std::time::Instant;

    #[derive(Default)]
    struct ClientStubState {
        queues: Vec<String>,
        receive_waits: Vec<i64>,
        fail_next_receive: bool,
        deliveries: Vec<Value>,
        acked: Vec<String>,
        deleted_urls: Vec<String>,
        delete_missing_once: bool,
        get_url_calls: usize,
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let base_url = endpoint.clone();
    let state = Arc::new(Mutex::new(ClientStubState::default()));

    let app = Router::new()
        .fallback(
            move |State(state): State<Arc<Mutex<ClientStubState>>>,
                  headers: HeaderMap,
                  body: Bytes| {
                let base_url = base_url.clone();
                async move {
                    let target = headers
                        .get("x-amz-target")
                        .and_then(|value| value.to_str().ok())
                        .unwrap_or_default();
                    let payload: Value = serde_json::from_slice(&body).unwrap_or_default();
                    let mut guard = state.lock().unwrap();
                    match target {
                        "AmazonSQS.CreateQueue" => {
                            let qname = payload["QueueName"].as_str().unwrap().to_owned();
                            if !guard.queues.contains(&qname) {
                                guard.queues.push(qname.clone());
                            }
                            (
                                StatusCode::OK,
                                Json(json!({ "QueueUrl": format!("{base_url}/000000000000/{qname}") })),
                            )
                        }
                        "AmazonSQS.GetQueueUrl" => {
                            guard.get_url_calls += 1;
                            let qname = payload["QueueName"].as_str().unwrap();
                            if guard.queues.iter().any(|q| q == qname) {
                                (
                                    StatusCode::OK,
                                    Json(json!({ "QueueUrl": format!("{base_url}/000000000000/{qname}") })),
                                )
                            } else {
                                (
                                    StatusCode::BAD_REQUEST,
                                    Json(json!({
                                        "__type": "AWS.SimpleQueueService.NonExistentQueue",
                                        "message": "absent"
                                    })),
                                )
                            }
                        }
                        "AmazonSQS.ListQueues" => {
                            let urls: Vec<String> = guard
                                .queues
                                .iter()
                                .map(|q| format!("{base_url}/000000000000/{q}"))
                                .collect();
                            (StatusCode::OK, Json(json!({ "QueueUrls": urls })))
                        }
                        "AmazonSQS.DeleteQueue" => {
                            let url = payload["QueueUrl"].as_str().unwrap().to_owned();
                            if guard.delete_missing_once {
                                guard.delete_missing_once = false;
                                return (
                                    StatusCode::BAD_REQUEST,
                                    Json(json!({
                                        "__type": "AWS.SimpleQueueService.NonExistentQueue",
                                        "message": "already gone"
                                    })),
                                );
                            }
                            guard.deleted_urls.push(url.clone());
                            if let Some(qname) = url.rsplit('/').next() {
                                guard.queues.retain(|q| q != qname);
                            }
                            (StatusCode::OK, Json(json!({})))
                        }
                        "AmazonSQS.ReceiveMessage" => {
                            if let Some(wait) = payload["WaitTimeSeconds"].as_i64() {
                                guard.receive_waits.push(wait);
                            }
                            if guard.fail_next_receive {
                                guard.fail_next_receive = false;
                                // Return a non-retryable 400 so aws-sdk-sqs surfaces the error
                                // immediately to subscribe_with_config, exercising error_backoff.
                                return (
                                    StatusCode::BAD_REQUEST,
                                    Json(json!({
                                        "__type": "InvalidRequest",
                                        "message": "transient receive fault"
                                    })),
                                );
                            }
                            if let Some(msg) = guard.deliveries.pop() {
                                (StatusCode::OK, Json(json!({ "Messages": [msg] })))
                            } else {
                                (StatusCode::OK, Json(json!({ "Messages": [] })))
                            }
                        }
                        "AmazonSQS.DeleteMessage" => {
                            guard
                                .acked
                                .push(payload["ReceiptHandle"].as_str().unwrap().to_owned());
                            (StatusCode::OK, Json(json!({})))
                        }
                        _ => (StatusCode::OK, Json(json!({}))),
                    }
                }
            },
        )
        .with_state(state.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    // Default SQS subscribe settings match TS (20s long-poll, 5s error backoff).
    assert_eq!(
        DEFAULT_SUBSCRIBE_CONFIG.default_wait,
        Duration::from_secs(20)
    );
    assert_eq!(
        DEFAULT_SUBSCRIBE_CONFIG.error_backoff,
        Duration::from_secs(5)
    );

    let make_config = || SqsConfig {
        region: Some("us-east-1".into()),
        access_key_id: Some("stub-client-id".into()),
        secret_access_key: Some("stub-client-secret".into()),
        endpoint: Some(endpoint.clone()),
        auto_create: false,
        queue_prefix: None,
    };

    // WaitTimeSeconds > 20s is rejected up front by with_subscribe_config.
    assert_eq!(
        create_provider(make_config())
            .unwrap()
            .with_subscribe_config(SubscribeConfig {
                default_wait: Duration::from_secs(21),
                ..DEFAULT_SUBSCRIBE_CONFIG
            })
            .err(),
        Some(QueueError::UnsupportedOption)
    );

    let default_provider = Arc::new(create_provider(make_config()).unwrap());
    assert_eq!(
        default_provider.subscribe_config(),
        DEFAULT_SUBSCRIBE_CONFIG
    );

    // Bond into Registry and exercise QueueClient lifecycle methods.
    let registry = Registry::default();
    let client = QueueClient::new(&registry);
    client.set_provider(default_provider.clone()).unwrap();

    client.ping().await.unwrap();
    let qname = QueueName::new("client-jobs").unwrap();
    let _ = client
        .create_queue(qname.clone(), CreateOptions::default())
        .await
        .unwrap();
    assert_eq!(client.list_queues().await.unwrap(), vec![qname.clone()]);

    // QueueClient::subscribe_with_config applies SQS's 20s long-poll default when wait is ZERO.
    state.lock().unwrap().deliveries.push(json!({
        "MessageId": "m-default-wait",
        "Body": "{\"kind\":\"default\"}",
        "ReceiptHandle": "rh-default-wait"
    }));
    let seen_default = Arc::new(Mutex::new(Vec::new()));
    let seen_clone = Arc::clone(&seen_default);
    let sub_default = client
        .subscribe_with_config(
            qname.clone(),
            ReceiveOptions {
                max_messages: 1,
                visibility_timeout: None,
                wait: Duration::ZERO,
            },
            default_provider.subscribe_config(),
            move |delivery| {
                let seen = Arc::clone(&seen_clone);
                let id = delivery.id.clone();
                Box::pin(async move {
                    seen.lock().unwrap().push(id);
                    Ok(())
                })
            },
        )
        .await
        .unwrap();
    for _ in 0..40 {
        if !state.lock().unwrap().acked.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    sub_default.unsubscribe().await;
    assert_eq!(*seen_default.lock().unwrap(), vec!["m-default-wait"]);
    assert_eq!(state.lock().unwrap().acked, vec!["rh-default-wait"]);
    assert_eq!(state.lock().unwrap().receive_waits[0], 20);

    // Custom SubscribeConfig applies configured wait (7s) and backs off after transient receive errors.
    let custom_cfg = SubscribeConfig {
        default_wait: Duration::from_secs(7),
        empty_poll_delay: Duration::from_millis(10),
        error_backoff: Duration::from_millis(60),
    };
    let custom_provider = create_provider(make_config())
        .unwrap()
        .with_subscribe_config(custom_cfg)
        .unwrap();
    assert_eq!(custom_provider.subscribe_config(), custom_cfg);
    {
        let mut guard = state.lock().unwrap();
        guard.receive_waits.clear();
        guard.acked.clear();
        guard.fail_next_receive = true;
        guard.deliveries.push(json!({
            "MessageId": "m-after-backoff",
            "Body": "{\"kind\":\"retry\"}",
            "ReceiptHandle": "rh-after-backoff"
        }));
    }
    let started = Instant::now();
    let seen_retry = Arc::new(Mutex::new(Vec::new()));
    let seen_retry_clone = Arc::clone(&seen_retry);
    let sub_custom = custom_provider
        .subscribe(
            qname.clone(),
            ReceiveOptions {
                max_messages: 1,
                visibility_timeout: None,
                wait: Duration::ZERO,
            },
            move |delivery| {
                let seen = Arc::clone(&seen_retry_clone);
                let id = delivery.id.clone();
                Box::pin(async move {
                    seen.lock().unwrap().push(id);
                    Ok(())
                })
            },
        )
        .await
        .unwrap();
    for _ in 0..80 {
        if !state.lock().unwrap().acked.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    let elapsed = started.elapsed();
    sub_custom.unsubscribe().await;
    assert!(
        elapsed >= Duration::from_millis(45),
        "expected configured error_backoff delay, elapsed={elapsed:?}"
    );
    assert_eq!(*seen_retry.lock().unwrap(), vec!["m-after-backoff"]);
    assert_eq!(state.lock().unwrap().acked, vec!["rh-after-backoff"]);
    assert!(state.lock().unwrap().receive_waits.iter().all(|&w| w == 7));

    // QueueClient::delete_queue evicts cached URL even when broker reports NonExistentQueue.
    state.lock().unwrap().delete_missing_once = true;
    let url_calls_before = state.lock().unwrap().get_url_calls;
    client.delete_queue(qname.clone()).await.unwrap();
    // Next delete_queue must re-query GetQueueUrl because the stale entry was evicted.
    client.delete_queue(qname.clone()).await.unwrap();
    assert!(state.lock().unwrap().get_url_calls > url_calls_before);
    assert!(client.list_queues().await.unwrap().is_empty());

    // QueueClient::close transitions provider to Closed for all subsequent operations.
    client.close().await.unwrap();
    assert!(matches!(
        client.ping().await,
        Err(QueueClientError::Queue(QueueError::Closed))
    ));
    assert!(matches!(
        client.list_queues().await,
        Err(QueueClientError::Queue(QueueError::Closed))
    ));
    assert!(matches!(
        client.delete_queue(qname).await,
        Err(QueueClientError::Queue(QueueError::Closed))
    ));

    server.abort();
}
