use chrono::Utc;
use std::{
    net::SocketAddr,
    num::{NonZeroU16, NonZeroUsize},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Router,
    body::Bytes,
    extract::State,
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use molecule_api::webhook::{Page, RegistrationOptions, WebhookError, WebhookProvider};
use molecule_api_webhook_dispatch::{Destinations, Http, Options, Queue, QueueOptions};
use ring::hmac;
use serde_json::{Value, json};
use tokio::{
    net::TcpListener,
    sync::Notify,
    time::{sleep, timeout},
};

const EVENT: &str = "rust-webhook-event";
const FIXTURE_SIGNING: &str = "rust-hook-test-signing";

#[tokio::test]
async fn http_webhook_signs_exact_bytes_and_reuses_the_logical_id_for_retries() {
    let fixture = Arc::new(Receiver::new(1));
    let (address, server) = receiver(fixture.clone()).await;
    let http = Http::new(loopback(address)).unwrap();
    let registered = http
        .register(
            &format!("http://{address}/rust-incoming"),
            vec![EVENT.into()],
            options(),
        )
        .await
        .unwrap();
    assert!(registered.secret == FIXTURE_SIGNING);
    assert_eq!(http.list().await.unwrap()[0].id, registered.id);
    assert!(
        http.dispatch("rust-disabled", &Value::Null)
            .await
            .unwrap()
            .is_empty()
    );

    let report = http
        .dispatch(EVENT, &json!({"kind":"rust-fixture","version":1}))
        .await
        .unwrap();
    assert_eq!(report.len(), 1);
    assert_eq!(report[0].status, 204);
    assert!(report[0].success);
    let logs = http
        .delivery_log(&registered.id, Page::default())
        .await
        .unwrap();
    assert_eq!(logs.len(), 2);
    assert_eq!(logs[0].status, 204);
    assert_eq!(logs[1].status, 503);
    assert_ne!(logs[0].id, logs[1].id);
    let retry = http.retry(&logs[1].id).await.unwrap();
    assert!(retry.success);
    assert_ne!(retry.delivery_id, logs[1].id);
    let observed = fixture.ids.lock().unwrap().clone();
    assert_eq!(observed.len(), 3);
    assert!(observed.windows(2).all(|pair| pair[0] == pair[1]));
    assert_ne!(observed[0], logs[0].id);
    let first = http
        .delivery_log(
            &registered.id,
            Page {
                limit: Some(1),
                offset: Some(2),
            },
        )
        .await
        .unwrap();
    assert_eq!(first[0].id, logs[1].id);

    http.unregister(&registered.id).await.unwrap();
    assert!(http.dispatch(EVENT, &Value::Null).await.unwrap().is_empty());
    assert!(matches!(
        http.retry(&retry.delivery_id).await,
        Err(WebhookError::InvalidInput)
    ));
    assert!(matches!(
        http.retry("rust-missing-delivery").await,
        Err(WebhookError::MissingDelivery)
    ));
    server.abort();
}

#[tokio::test]
async fn webhook_transport_refuses_private_destinations_and_never_follows_redirects() {
    let fixture = Arc::new(Receiver::new(0));
    let (address, server) = receiver(fixture.clone()).await;
    let public = Http::new(Options {
        retries: 0,
        timeout: Duration::from_secs(2),
        ..Options::default()
    })
    .unwrap();
    assert!(matches!(
        public
            .register(
                &format!("http://{address}/rust-incoming"),
                vec![EVENT.into()],
                options()
            )
            .await,
        Err(WebhookError::InvalidInput)
    ));
    public
        .register(
            &format!("http://localhost:{}/rust-incoming", address.port()),
            vec![EVENT.into()],
            RegistrationOptions {
                retry_count: Some(0),
                ..options()
            },
        )
        .await
        .unwrap();
    let blocked = public
        .dispatch(EVENT, &json!({"kind":"rust-fixture","version":1}))
        .await
        .unwrap();
    assert_eq!(blocked[0].status, 0);
    assert!(!blocked[0].success);
    assert!(fixture.ids.lock().unwrap().is_empty());

    let local = Http::new(loopback(address)).unwrap();
    let redirect = local
        .register(
            &format!("http://{address}/rust-redirect"),
            vec![EVENT.into()],
            RegistrationOptions {
                retry_count: Some(0),
                ..options()
            },
        )
        .await
        .unwrap();
    let blocked = local
        .dispatch(EVENT, &json!({"kind":"rust-fixture","version":1}))
        .await
        .unwrap();
    assert_eq!(blocked[0].status, 307);
    assert!(!blocked[0].success);
    assert_eq!(fixture.redirected.load(Ordering::Relaxed), 0);
    assert_eq!(
        local
            .delivery_log(&redirect.id, Page::default())
            .await
            .unwrap()
            .len(),
        1
    );

    let mut override_options = options();
    override_options.headers.insert(
        "X-Webhook-Delivery-Id".into(),
        "rust-overriding-fixture".into(),
    );
    assert!(matches!(
        local
            .register(
                &format!("http://{address}/rust-incoming"),
                vec![EVENT.into()],
                override_options
            )
            .await,
        Err(WebhookError::InvalidInput)
    ));
    server.abort();
}

#[tokio::test]
async fn queued_webhook_acceptance_is_distinct_from_the_final_delivery_and_records_bounded_retries()
{
    let fixture = Arc::new(Receiver::new(2));
    let (address, server) = receiver(fixture.clone()).await;
    let queue = Queue::new(
        loopback(address),
        QueueOptions {
            base_delay: Duration::from_millis(1),
            max_delay: Duration::from_millis(2),
            max_jobs: NonZeroUsize::new(1).unwrap(),
        },
    )
    .unwrap();
    let registered = queue
        .register(
            &format!("http://{address}/rust-delayed"),
            vec![EVENT.into()],
            RegistrationOptions {
                retry_count: Some(1),
                ..options()
            },
        )
        .await
        .unwrap();
    let payload = json!({"kind":"rust-fixture","version":1});
    let accepted = queue.dispatch(EVENT, &payload).await.unwrap();
    assert_eq!(
        (
            accepted[0].status,
            accepted[0].duration,
            accepted[0].success
        ),
        (202, 0, true)
    );
    assert!(
        queue
            .delivery_log(&registered.id, Page::default())
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        queue.dispatch(EVENT, &payload).await.unwrap_err(),
        WebhookError::Unavailable
    );
    fixture.open.notify_waiters();
    fixture.open.notify_one();
    let failure = find_final(&queue, &registered.id, &accepted[0].delivery_id).await;
    assert_eq!(failure.status, 503);
    assert!(!failure.success);
    let attempts = fixture.ids.lock().unwrap().clone();
    assert_eq!(attempts.len(), 2);
    assert_eq!(attempts[0], attempts[1]);
    assert_eq!(attempts[0], accepted[0].delivery_id);

    let replay = queue.retry(&accepted[0].delivery_id).await.unwrap();
    assert_eq!(replay.status, 202);
    assert_ne!(replay.delivery_id, accepted[0].delivery_id);
    let success = find_final(&queue, &registered.id, &replay.delivery_id).await;
    assert!(success.success);
    assert_eq!(success.status, 204);
    let attempts = fixture.ids.lock().unwrap().clone();
    assert_eq!(attempts.len(), 3);
    assert!(
        attempts
            .iter()
            .all(|attempt| attempt == &accepted[0].delivery_id)
    );
    server.abort();
}

#[tokio::test]
async fn queued_webhook_holds_its_worker_through_retry_backoff() {
    let fixture = Arc::new(Receiver::new(1));
    let (address, server) = receiver(fixture.clone()).await;
    let queue = Queue::new(
        Options {
            max_concurrent: NonZeroU16::MIN,
            ..loopback(address)
        },
        QueueOptions {
            base_delay: Duration::from_millis(200),
            ..QueueOptions::default()
        },
    )
    .unwrap();
    let registered = queue
        .register(
            &format!("http://{address}/rust-delayed"),
            vec![EVENT.into()],
            RegistrationOptions {
                retry_count: Some(1),
                ..options()
            },
        )
        .await
        .unwrap();
    let payload = json!({"kind":"rust-fixture","version":1});
    let first = queue.dispatch(EVENT, &payload).await.unwrap().remove(0);
    wait_for_first_request(&fixture).await;
    let second = queue.dispatch(EVENT, &payload).await.unwrap().remove(0);
    fixture.open.notify_one();
    for accepted in [&first, &second] {
        let delivered = find_final(&queue, &registered.id, &accepted.delivery_id).await;
        assert!(delivered.success);
    }
    assert_eq!(
        *fixture.ids.lock().unwrap(),
        [
            first.delivery_id.clone(),
            first.delivery_id,
            second.delivery_id,
        ]
    );
    server.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn queued_webhook_drains_waiting_jobs_in_acceptance_order() {
    let fixture = Arc::new(Receiver::new(0));
    let (address, server) = receiver(fixture.clone()).await;
    let queue = Queue::new(
        Options {
            max_concurrent: NonZeroU16::MIN,
            ..loopback(address)
        },
        QueueOptions::default(),
    )
    .unwrap();
    let registration = queue
        .register(
            &format!("http://{address}/rust-delayed"),
            vec![EVENT.into()],
            options(),
        )
        .await
        .unwrap();
    assert_eq!(queue.list().await.unwrap()[0].id, registration.id);
    let payload = json!({"kind":"rust-fixture","version":1});
    let first = queue.dispatch(EVENT, &payload).await.unwrap().remove(0);
    wait_for_first_request(&fixture).await;
    let mut accepted = vec![first.delivery_id];
    for _ in 0..20 {
        accepted.push(
            queue
                .dispatch(EVENT, &payload)
                .await
                .unwrap()
                .remove(0)
                .delivery_id,
        );
    }
    fixture.open.notify_one();
    let last = accepted.last().unwrap();
    let delivered = find_final(&queue, &registration.id, last).await;
    assert_eq!(delivered.payload, payload);
    assert!(delivered.success);
    assert_eq!(*fixture.ids.lock().unwrap(), accepted);
    queue.unregister(&registration.id).await.unwrap();
    assert!(queue.list().await.unwrap().is_empty());
    assert!(queue.dispatch(EVENT, &payload).await.unwrap().is_empty());
    assert_eq!(
        queue.retry(last).await.unwrap_err(),
        WebhookError::InvalidInput
    );
    assert_eq!(
        queue.retry("rust-missing-delivery").await.unwrap_err(),
        WebhookError::MissingDelivery
    );
    server.abort();
}

#[tokio::test]
async fn queued_webhook_uses_enqueue_time_and_paginates_out_of_order_completions() {
    let fixture = Arc::new(Receiver::new(0));
    let (address, server) = receiver(fixture.clone()).await;
    let queue = Queue::new(loopback(address), QueueOptions::default()).unwrap();
    let registered = queue
        .register(
            &format!("http://{address}/rust-delayed"),
            vec![EVENT.into()],
            options(),
        )
        .await
        .unwrap();
    let payload = json!({"kind":"rust-fixture","version":1});
    let first = queue.dispatch(EVENT, &payload).await.unwrap().remove(0);
    let first_accepted_at = Utc::now();
    wait_for_first_request(&fixture).await;
    sleep(Duration::from_millis(5)).await;
    let second = queue.dispatch(EVENT, &payload).await.unwrap().remove(0);
    let later = find_final(&queue, &registered.id, &second.delivery_id).await;
    fixture.open.notify_one();
    let earlier = find_final(&queue, &registered.id, &first.delivery_id).await;
    assert!(earlier.created_at <= first_accepted_at);
    assert!(later.created_at > first_accepted_at);
    let second_page = queue
        .delivery_log(
            &registered.id,
            Page {
                limit: Some(1),
                offset: Some(1),
            },
        )
        .await
        .unwrap();
    assert_eq!(second_page.len(), 1);
    assert_eq!(second_page[0].id, first.delivery_id);
    server.abort();
}

async fn wait_for_first_request(fixture: &Receiver) {
    timeout(Duration::from_secs(3), async {
        while fixture.pending.load(Ordering::Relaxed) == 0 {
            sleep(Duration::from_millis(1)).await;
        }
    })
    .await
    .unwrap();
}

async fn find_final(provider: &Queue, hook: &str, id: &str) -> molecule_api::webhook::Delivery {
    timeout(Duration::from_secs(3), async {
        loop {
            let mut entries = provider.delivery_log(hook, Page::default()).await.unwrap();
            if let Some(index) = entries.iter().position(|record| record.id == id) {
                return entries.remove(index);
            }
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap()
}

fn loopback(address: SocketAddr) -> Options {
    Options {
        destinations: Destinations::Loopback(address),
        retry_delay: Duration::ZERO,
        ..Options::default()
    }
}

fn options() -> RegistrationOptions {
    let mut options = RegistrationOptions {
        secret: Some(FIXTURE_SIGNING.into()),
        ..RegistrationOptions::default()
    };
    options
        .headers
        .insert("X-Rust-Fixture".into(), "rust-scope".into());
    options
}

struct Receiver {
    ids: Mutex<Vec<String>>,
    initial_failures: usize,
    redirected: AtomicUsize,
    pending: AtomicUsize,
    open: Notify,
}

impl Receiver {
    fn new(initial_failures: usize) -> Self {
        Self {
            ids: Mutex::new(Vec::new()),
            initial_failures,
            redirected: AtomicUsize::new(0),
            pending: AtomicUsize::new(0),
            open: Notify::new(),
        }
    }
}

async fn receiver(model: Arc<Receiver>) -> (SocketAddr, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = listener.local_addr().unwrap();
    let router = Router::new()
        .route("/rust-incoming", post(receive))
        .route("/rust-delayed", post(delayed))
        .route("/rust-redirect", post(redirect))
        .route("/rust-redirect-hit", post(hit))
        .with_state(model);
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (endpoint, server)
}

async fn receive(
    State(model): State<Arc<Receiver>>,
    headers: HeaderMap,
    body: Bytes,
) -> StatusCode {
    verify(&model, &headers, &body)
}

async fn delayed(
    State(model): State<Arc<Receiver>>,
    headers: HeaderMap,
    body: Bytes,
) -> StatusCode {
    if model.pending.fetch_add(1, Ordering::Relaxed) == 0 {
        model.open.notified().await;
    }
    verify(&model, &headers, &body)
}

async fn redirect() -> Response {
    let mut response = StatusCode::TEMPORARY_REDIRECT.into_response();
    response.headers_mut().insert(
        header::LOCATION,
        HeaderValue::from_static("/rust-redirect-hit"),
    );
    response
}

async fn hit(State(model): State<Arc<Receiver>>) -> StatusCode {
    model.redirected.fetch_add(1, Ordering::Relaxed);
    StatusCode::NO_CONTENT
}

fn verify(model: &Receiver, headers: &HeaderMap, body: &[u8]) -> StatusCode {
    assert_eq!(headers[header::CONTENT_TYPE], "application/json");
    assert_eq!(headers["x-webhook-event"], EVENT);
    assert_eq!(headers["x-rust-fixture"], "rust-scope");
    assert_eq!(
        serde_json::from_slice::<Value>(body).unwrap(),
        json!({"kind":"rust-fixture","version":1})
    );
    let signature = hex::decode(headers["x-webhook-signature"].to_str().unwrap()).unwrap();
    let key = hmac::Key::new(hmac::HMAC_SHA256, FIXTURE_SIGNING.as_bytes());
    assert!(hmac::verify(&key, body, &signature).is_ok());
    let mut ids = model.ids.lock().unwrap();
    ids.push(
        headers["x-webhook-delivery-id"]
            .to_str()
            .unwrap()
            .to_owned(),
    );
    if ids.len() <= model.initial_failures {
        StatusCode::SERVICE_UNAVAILABLE
    } else {
        StatusCode::NO_CONTENT
    }
}

#[tokio::test]
async fn http_webhook_auto_secret_custom_signature_multi_hook_timeout_and_bounds() {
    use http::HeaderName;
    use std::net::{IpAddr, Ipv4Addr};

    // Validation on Http::new: zero timeout, retries > 32, reserved signature header, non-loopback Loopback.
    assert_eq!(
        Http::new(Options {
            timeout: Duration::ZERO,
            ..Options::default()
        })
        .err(),
        Some(WebhookError::InvalidInput)
    );
    assert_eq!(
        Http::new(Options {
            retries: 33,
            ..Options::default()
        })
        .err(),
        Some(WebhookError::InvalidInput)
    );
    assert_eq!(
        Http::new(Options {
            signature_header: HeaderName::from_static("content-type"),
            ..Options::default()
        })
        .err(),
        Some(WebhookError::InvalidInput)
    );
    assert_eq!(
        Http::new(Options {
            destinations: Destinations::Loopback(SocketAddr::new(
                IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8)),
                80,
            )),
            ..Options::default()
        })
        .err(),
        Some(WebhookError::InvalidInput)
    );

    // SSRF matrix on Destinations::Public.
    let public = Http::new(Options::default()).unwrap();
    for bad in [
        "http://10.0.0.1/hook",
        "http://172.16.0.1/hook",
        "http://192.168.1.1/hook",
        "http://169.254.169.254/latest/meta-data",
        "http://100.64.0.1/hook",
        "http://0.0.0.0/hook",
        "http://[::1]/hook",
        "http://[::ffff:127.0.0.1]/hook",
        "file:///etc/passwd",
        "ftp://93.184.216.34/hook",
        "https://user:pass@93.184.216.34/hook",
        "https://93.184.216.34/hook#frag",
        "not-a-url",
    ] {
        assert_eq!(
            public
                .register(bad, vec![EVENT.into()], RegistrationOptions::default())
                .await
                .err(),
            Some(WebhookError::InvalidInput),
            "expected rejection for {bad}"
        );
    }
    for ok in [
        "https://93.184.216.34/hook",
        "https://[2606:2800:220:1:248:1893:25c8:1946]/hook",
    ] {
        assert!(
            public
                .register(ok, vec![EVENT.into()], RegistrationOptions::default())
                .await
                .is_ok(),
            "expected public literal to register: {ok}"
        );
    }

    // Stub server recording custom signature header, delivery ids, and a slow route.
    let captured = Arc::new(Mutex::new(Vec::<(String, String, Vec<u8>)>::new()));
    let cap_a = captured.clone();
    let cap_b = captured.clone();
    let app = Router::new()
        .route(
            "/a",
            post(move |headers: HeaderMap, body: Bytes| {
                let cap = cap_a.clone();
                async move {
                    cap.lock().unwrap().push((
                        headers["x-custom-sig"].to_str().unwrap().to_owned(),
                        headers["x-webhook-delivery-id"]
                            .to_str()
                            .unwrap()
                            .to_owned(),
                        body.to_vec(),
                    ));
                    StatusCode::OK
                }
            }),
        )
        .route(
            "/b",
            post(move |headers: HeaderMap, body: Bytes| {
                let cap = cap_b.clone();
                async move {
                    cap.lock().unwrap().push((
                        headers["x-custom-sig"].to_str().unwrap().to_owned(),
                        headers["x-webhook-delivery-id"]
                            .to_str()
                            .unwrap()
                            .to_owned(),
                        body.to_vec(),
                    ));
                    StatusCode::OK
                }
            }),
        )
        .route(
            "/slow",
            post(|| async {
                sleep(Duration::from_secs(1)).await;
                StatusCode::OK
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let http = Http::new(Options {
        destinations: Destinations::Loopback(address),
        timeout: Duration::from_millis(120),
        retries: 0,
        retry_delay: Duration::ZERO,
        signature_header: HeaderName::from_static("x-custom-sig"),
        max_attempt_records: NonZeroUsize::new(2).unwrap(),
        ..Options::default()
    })
    .unwrap();

    // Auto-generated secret, empty secret rejection, custom header conflict, invalid event, wrong port.
    let hook_a = http
        .register(
            &format!("http://{address}/a"),
            vec![EVENT.into()],
            RegistrationOptions::default(),
        )
        .await
        .unwrap();
    assert!(!hook_a.secret.is_empty());
    let hook_b = http
        .register(
            &format!("http://{address}/b"),
            vec![EVENT.into()],
            RegistrationOptions::default(),
        )
        .await
        .unwrap();
    let hook_other = http
        .register(
            &format!("http://{address}/a"),
            vec!["other.event".into()],
            RegistrationOptions::default(),
        )
        .await
        .unwrap();

    assert_eq!(
        http.register(
            &format!("http://{address}/a"),
            vec![EVENT.into()],
            RegistrationOptions {
                secret: Some(String::new()),
                ..RegistrationOptions::default()
            }
        )
        .await
        .err(),
        Some(WebhookError::InvalidInput)
    );
    let mut bad_headers = RegistrationOptions::default();
    bad_headers
        .headers
        .insert("x-custom-sig".into(), "forged".into());
    assert_eq!(
        http.register(
            &format!("http://{address}/a"),
            vec![EVENT.into()],
            bad_headers
        )
        .await
        .err(),
        Some(WebhookError::InvalidInput)
    );
    assert_eq!(
        http.register(
            &format!("http://127.0.0.1:{}/a", address.port().wrapping_add(1)),
            vec![EVENT.into()],
            RegistrationOptions::default()
        )
        .await
        .err(),
        Some(WebhookError::InvalidInput)
    );
    assert_eq!(
        http.dispatch("", &Value::Null).await.err(),
        Some(WebhookError::InvalidInput)
    );
    assert_eq!(
        http.dispatch(&"e".repeat(257), &Value::Null).await.err(),
        Some(WebhookError::InvalidInput)
    );
    let huge = json!({"blob": "x".repeat(1024 * 1024 + 16)});
    assert_eq!(
        http.dispatch(EVENT, &huge).await.err(),
        Some(WebhookError::InvalidInput)
    );
    assert_eq!(
        http.unregister("missing-id").await.err(),
        Some(WebhookError::InvalidInput)
    );

    // Multi-webhook dispatch hits only the 2 matching hooks and signs with each hook's auto-generated secret.
    let first_batch = http.dispatch(EVENT, &json!({"n": 1})).await.unwrap();
    assert_eq!(first_batch.len(), 2);
    assert!(first_batch.iter().all(|r| r.success && r.status == 200));
    assert_eq!(
        http.delivery_log(&hook_a.id, Page::default())
            .await
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        http.delivery_log(&hook_b.id, Page::default())
            .await
            .unwrap()
            .len(),
        1
    );
    assert!(
        http.delivery_log(&hook_other.id, Page::default())
            .await
            .unwrap()
            .is_empty()
    );
    {
        let seen = captured.lock().unwrap();
        assert_eq!(seen.len(), 2);
        for (sig, _did, body) in seen.iter() {
            let sig_bytes = hex::decode(sig).unwrap();
            let valid_a = hmac::verify(
                &hmac::Key::new(hmac::HMAC_SHA256, hook_a.secret.as_bytes()),
                body,
                &sig_bytes,
            )
            .is_ok();
            let valid_b = hmac::verify(
                &hmac::Key::new(hmac::HMAC_SHA256, hook_b.secret.as_bytes()),
                body,
                &sig_bytes,
            )
            .is_ok();
            assert!(valid_a || valid_b);
        }
    }

    // Distinct dispatch calls generate distinct delivery ids; max_attempt_records=2 evicts earliest attempt.
    let evicted_id = first_batch[0].delivery_id.clone();
    let second_batch = http.dispatch(EVENT, &json!({"n": 2})).await.unwrap();
    assert_eq!(second_batch.len(), 2);
    assert_eq!(
        http.retry(&evicted_id).await.err(),
        Some(WebhookError::MissingDelivery)
    );
    {
        let seen = captured.lock().unwrap();
        assert_eq!(seen.len(), 4);
        assert_ne!(seen[0].1, seen[2].1);
    }

    // Timeout enforcement maps to status=0, success=false.
    let _slow = http
        .register(
            &format!("http://{address}/slow"),
            vec!["slow.event".into()],
            RegistrationOptions::default(),
        )
        .await
        .unwrap();
    let timed_out = http.dispatch("slow.event", &json!({})).await.unwrap();
    assert_eq!(timed_out.len(), 1);
    assert_eq!(timed_out[0].status, 0);
    assert!(!timed_out[0].success);

    server.abort();
}

#[tokio::test]
async fn queued_webhook_backoff_custom_header_timeout_unregister_midflight_and_standard_defaults() {
    use http::HeaderName;
    use molecule_api_webhook_dispatch::JobStatus;
    use std::time::Instant;

    // Queue::standard() and Queue::default_options() match TS Queue defaults (5 retries, 10 workers).
    let defaults = Queue::default_options();
    assert_eq!(defaults.retries, 5);
    assert_eq!(defaults.max_concurrent.get(), 10);
    assert!(Queue::standard().is_ok());
    assert_eq!(JobStatus::Pending.as_str(), "pending");
    assert_eq!(JobStatus::Failed.to_string(), "failed");

    let hits = Arc::new(AtomicUsize::new(0));
    let unreg_hits = Arc::new(AtomicUsize::new(0));
    let unreg_notified = Arc::new(Notify::new());
    let hits_clone = hits.clone();
    let unreg_hits_clone = unreg_hits.clone();
    let unreg_notify_clone = unreg_notified.clone();
    let app = Router::new()
        .route(
            "/flaky",
            post(move |headers: HeaderMap| {
                let hits = hits_clone.clone();
                async move {
                    assert!(headers.contains_key("x-queue-sig"));
                    let n = hits.fetch_add(1, Ordering::SeqCst);
                    if n < 3 {
                        StatusCode::INTERNAL_SERVER_ERROR
                    } else {
                        StatusCode::OK
                    }
                }
            }),
        )
        .route(
            "/unreg",
            post(move || {
                let count = unreg_hits_clone.clone();
                let notify = unreg_notify_clone.clone();
                async move {
                    count.fetch_add(1, Ordering::SeqCst);
                    notify.notify_one();
                    StatusCode::SERVICE_UNAVAILABLE
                }
            }),
        )
        .route(
            "/slow",
            post(|| async {
                sleep(Duration::from_secs(1)).await;
                StatusCode::OK
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let queue = Queue::new(
        Options {
            destinations: Destinations::Loopback(address),
            timeout: Duration::from_millis(120),
            signature_header: HeaderName::from_static("x-queue-sig"),
            ..Queue::default_options()
        },
        QueueOptions {
            base_delay: Duration::from_millis(25),
            max_delay: Duration::from_millis(40),
            ..QueueOptions::default()
        },
    )
    .unwrap();

    // Exponential backoff capped at max_delay: 25ms + 40ms + 40ms >= 95ms across 3 retries (4 attempts).
    let flaky = queue
        .register(
            &format!("http://{address}/flaky"),
            vec!["flaky".into()],
            RegistrationOptions {
                retry_count: Some(3),
                ..RegistrationOptions::default()
            },
        )
        .await
        .unwrap();
    let started = Instant::now();
    let accepted = queue.dispatch("flaky", &json!({"ok": 1})).await.unwrap();
    let done = find_final(&queue, &flaky.id, &accepted[0].delivery_id).await;
    let elapsed = started.elapsed();
    assert!(done.success && done.status == 200);
    assert_eq!(hits.load(Ordering::SeqCst), 4);
    assert!(
        elapsed >= Duration::from_millis(90),
        "expected capped exponential backoff >= 90ms, got {elapsed:?}"
    );

    // Timeout enforcement on Queue maps to status=0, success=false.
    let slow = queue
        .register(
            &format!("http://{address}/slow"),
            vec!["slow".into()],
            RegistrationOptions {
                retry_count: Some(0),
                ..RegistrationOptions::default()
            },
        )
        .await
        .unwrap();
    let slow_acc = queue.dispatch("slow", &json!({})).await.unwrap();
    let slow_done = find_final(&queue, &slow.id, &slow_acc[0].delivery_id).await;
    assert_eq!(slow_done.status, 0);
    assert!(!slow_done.success);

    // Unregistering mid-backoff stops further retries and records status=0, success=false, duration=0.
    let slow_backoff_queue = Queue::new(
        Options {
            destinations: Destinations::Loopback(address),
            timeout: Duration::from_secs(2),
            ..Queue::default_options()
        },
        QueueOptions {
            base_delay: Duration::from_millis(200),
            max_delay: Duration::from_millis(200),
            ..QueueOptions::default()
        },
    )
    .unwrap();
    let unreg = slow_backoff_queue
        .register(
            &format!("http://{address}/unreg"),
            vec!["unreg".into()],
            RegistrationOptions {
                retry_count: Some(3),
                ..RegistrationOptions::default()
            },
        )
        .await
        .unwrap();
    let unreg_acc = slow_backoff_queue
        .dispatch("unreg", &json!({}))
        .await
        .unwrap();
    timeout(Duration::from_secs(2), unreg_notified.notified())
        .await
        .unwrap();
    slow_backoff_queue.unregister(&unreg.id).await.unwrap();
    let unreg_done = find_final(&slow_backoff_queue, &unreg.id, &unreg_acc[0].delivery_id).await;
    assert_eq!(unreg_done.status, 0);
    assert!(!unreg_done.success);
    assert_eq!(unreg_done.duration, 0);
    assert_eq!(unreg_hits.load(Ordering::SeqCst), 1);

    assert_eq!(
        queue.unregister("missing").await.err(),
        Some(WebhookError::InvalidInput)
    );

    server.abort();
}
