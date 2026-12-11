use std::{
    convert::Infallible,
    io,
    net::IpAddr,
    process::Command,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::{Path, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Redirect},
    routing::{get, post},
};
use futures_util::stream;
use molecule_api::{
    bond::Registry,
    secrets::{Definitions, SecretValue},
    uptime::{
        MAX_BODY_BYTES, Observation, ProbeError, ProbeMethod, ProbeSpec, Status, UPTIME,
        UptimeClient, UptimeClientError, UptimeProvider, is_public_address, provider, verdict,
    },
};
use molecule_api_uptime_providers::{
    AlertPush, DEFAULT_SERVICES_URL, FetchOptions, FetchUptime, HostedOptions, MAX_HISTORY_LIMIT,
    MAX_INTERVAL_SECONDS, MIN_INTERVAL_SECONDS, MoleculeUptime, MonitorInput, PushSubscription,
    ResolveHost,
};
use serde_json::{Value, json};
use tokio::{net::TcpListener, task::JoinHandle};

struct Listener {
    socket: std::net::SocketAddr,
    task: JoinHandle<()>,
}

impl Listener {
    async fn start(app: Router) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let socket = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self { socket, task }
    }

    fn url(&self, path: &str) -> String {
        format!("http://{}{path}", self.socket)
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn spec(url: String) -> ProbeSpec {
    ProbeSpec {
        url,
        ..ProbeSpec::default()
    }
}

#[tokio::test]
async fn uptime_registry_preserves_down_observations_and_provider_errors() {
    let registry = Registry::default();
    let application = UptimeClient::new(&registry);
    let separate_registry = Registry::default();
    let separate = UptimeClient::new(&separate_registry);
    assert!(!application.has_provider());
    assert_eq!(registry.validate_bonds().unwrap_err().missing, ["uptime"]);
    let missing = application.probe(&ProbeSpec::default()).await.unwrap_err();
    assert!(matches!(missing, UptimeClientError::NotConfigured { .. }));
    assert_eq!(
        missing.to_string(),
        "Uptime provider not configured. Call setProvider() first."
    );

    let listener = Listener::start(Router::new().route(
        "/rust-health",
        get(|| async { (StatusCode::SERVICE_UNAVAILABLE, "Rust maintenance") }),
    ))
    .await;
    let provider: Arc<dyn UptimeProvider> = Arc::new(
        FetchUptime::new(FetchOptions {
            trusted_sockets: vec![listener.socket],
            ..FetchOptions::default()
        })
        .unwrap(),
    );
    application.set_provider(provider.clone()).unwrap();
    assert!(Arc::ptr_eq(&application.provider().unwrap(), &provider));
    assert!(application.has_provider());
    assert!(!separate.has_provider());
    assert!(registry.validate_bonds().is_ok());

    let request = spec(listener.url("/rust-health"));
    let down = application.probe(&request).await.unwrap();
    assert_eq!(down.status, Status::Down);
    assert_eq!(down.http_status, Some(503));
    assert_eq!(down.message.as_deref(), Some("HTTP 503."));

    let invalid = ProbeSpec {
        timeout_ms: Some(1),
        ..request
    };
    assert!(matches!(
        application.probe(&invalid).await,
        Err(UptimeClientError::Provider(ProbeError::Invalid(_)))
    ));
}

#[test]
fn uptime_validates_spec_and_reports_expected_observations() {
    assert!(matches!(
        spec("file:///rust-fixture".to_owned()).validate(),
        Err(ProbeError::Invalid(_))
    ));
    assert!(
        spec("http://rust-fixture:synthetic@example.invalid/".to_owned())
            .validate()
            .is_err()
    );
    let contrary = ProbeSpec {
        method: Some(ProbeMethod::Head),
        expect_text: Some("Rust".to_owned()),
        ..spec("https://example.invalid".to_owned())
    };
    assert!(contrary.validate().is_err());
    let expected = ProbeSpec {
        expect_status: Some(404),
        degraded_latency_ms: Some(20),
        ..spec("https://example.invalid".to_owned())
    };
    let checked = expected.validate().unwrap();
    assert_eq!(
        verdict(
            Observation {
                http_status: Some(404),
                latency_ms: Some(20),
                ..Observation::default()
            },
            &checked
        ),
        (Status::Operational, None)
    );
    assert_eq!(
        verdict(
            Observation {
                http_status: Some(404),
                latency_ms: Some(21),
                ..Observation::default()
            },
            &checked
        )
        .0,
        Status::Degraded
    );
    assert_eq!(
        verdict(
            Observation {
                http_status: Some(200),
                ..Observation::default()
            },
            &checked
        )
        .0,
        Status::Down
    );
    for address in [
        "127.0.0.1",
        "192.0.2.7",
        "169.254.169.254",
        "::ffff:7f00:1",
        "2002:c0a8::1",
        "64:ff9b::a00:1",
        "2001:db8::1",
    ] {
        assert!(!is_public_address(address.parse().unwrap()));
    }
    assert!(is_public_address("93.184.215.14".parse().unwrap()));
    assert!(is_public_address("2606:4700:4700::1111".parse().unwrap()));
}

#[tokio::test]
async fn fetch_uptime_uses_scoped_dns_without_trusting_unapproved_answers() {
    #[derive(Default)]
    struct Resolver(Mutex<Vec<String>>);

    #[async_trait::async_trait]
    impl ResolveHost for Resolver {
        async fn resolve(&self, hostname: &str) -> io::Result<Vec<IpAddr>> {
            self.0.lock().unwrap().push(hostname.to_owned());
            match hostname {
                "rust-probe.example.invalid" => Ok(vec!["127.0.0.1".parse().unwrap()]),
                "rust-refused.example.invalid" => Ok(vec![
                    "127.0.0.1".parse().unwrap(),
                    "127.0.0.2".parse().unwrap(),
                ]),
                _ => Err(io::Error::new(
                    io::ErrorKind::NotFound,
                    "missing fixture host",
                )),
            }
        }
    }

    let listener = Listener::start(Router::new().route(
        "/rust-resolver",
        get(|headers: HeaderMap| async move { headers[header::HOST].to_str().unwrap().to_owned() }),
    ))
    .await;
    let resolver = Arc::new(Resolver::default());
    let endpoint =
        |hostname: &str| format!("http://{hostname}:{}/rust-resolver", listener.socket.port());
    let monitor = FetchUptime::new(FetchOptions::default())
        .unwrap()
        .with_resolver(resolver.clone());
    let unapproved = monitor
        .probe(&spec(endpoint("rust-probe.example.invalid")))
        .await
        .unwrap();
    assert_eq!(unapproved.status, Status::Down);
    assert_eq!(unapproved.http_status, None);

    let scoped = FetchUptime::new(FetchOptions {
        trusted_sockets: vec![listener.socket],
        ..FetchOptions::default()
    })
    .unwrap()
    .with_resolver(resolver.clone());
    let allowed = scoped
        .probe(&ProbeSpec {
            expect_text: Some(format!(
                "rust-probe.example.invalid:{}",
                listener.socket.port()
            )),
            ..spec(endpoint("rust-probe.example.invalid"))
        })
        .await
        .unwrap();
    assert_eq!(allowed.status, Status::Operational);
    assert_eq!(allowed.expect_text_matched, Some(true));
    for host in [
        "rust-refused.example.invalid",
        "rust-missing.example.invalid",
    ] {
        let result = scoped.probe(&spec(endpoint(host))).await.unwrap();
        assert_eq!(result.status, Status::Down);
        assert!(result.http_status.is_none());
        assert_eq!(
            result.message,
            Some(format!(
                "\"{host}\" does not resolve to a public address — refused."
            ))
        );
    }
    assert_eq!(
        &*resolver.0.lock().unwrap(),
        &[
            "rust-probe.example.invalid",
            "rust-probe.example.invalid",
            "rust-refused.example.invalid",
            "rust-missing.example.invalid"
        ]
    );
}

#[tokio::test]
async fn fetch_uptime_revalidates_redirects_and_bounds_the_whole_probe() {
    let protected_hits = Arc::new(AtomicUsize::new(0));
    let counter = protected_hits.clone();
    let protected = Listener::start(Router::new().route(
        "/rust-protected",
        get(move || {
            let counter = counter.clone();
            async move {
                counter.fetch_add(1, Ordering::Relaxed);
                "Rust protected fixture"
            }
        }),
    ))
    .await;
    let redirect = protected.url("/rust-protected");
    let listener = Listener::start(
        Router::new()
            .route(
                "/rust-redirect",
                get(|| async { Redirect::temporary("/rust-health") }),
            )
            .route(
                "/rust-head-redirect",
                get(|| async { Redirect::to("/rust-health") }),
            )
            .route("/rust-health", get(|| async { "Rust ready" }))
            .route(
                "/rust-too-large",
                get(|| async { format!("{}Rust outside window", "x".repeat(MAX_BODY_BYTES)) }),
            )
            .route(
                "/rust-slow-body",
                get(|| async {
                    Body::from_stream(stream::once(async {
                        tokio::time::sleep(Duration::from_secs(3)).await;
                        Ok::<_, Infallible>(Bytes::from_static(b"Rust late body"))
                    }))
                    .into_response()
                }),
            )
            .route(
                "/rust-refused",
                get(move || {
                    let redirect = redirect.clone();
                    async move { Redirect::temporary(&redirect) }
                }),
            ),
    )
    .await;
    let default = FetchUptime::new(FetchOptions::default()).unwrap();
    assert_eq!(
        default
            .probe(&spec(listener.url("/rust-health")))
            .await
            .unwrap()
            .status,
        Status::Down
    );

    let provider = FetchUptime::new(FetchOptions {
        trusted_sockets: vec![listener.socket],
        ..FetchOptions::default()
    })
    .unwrap();
    let result = provider
        .probe(&ProbeSpec {
            expect_text: Some("Rust ready".to_owned()),
            ..spec(listener.url("/rust-redirect"))
        })
        .await
        .unwrap();
    assert_eq!(result.status, Status::Operational);
    assert_eq!(result.method, Some(ProbeMethod::Get));
    assert_eq!(result.http_status, Some(200));
    assert_eq!(result.redirects, Some(1));
    assert_eq!(
        result.final_url.as_deref(),
        Some(listener.url("/rust-health").as_str())
    );
    assert_eq!(result.expect_text_matched, Some(true));
    let head = provider
        .probe(&ProbeSpec {
            method: Some(ProbeMethod::Head),
            ..spec(listener.url("/rust-head-redirect"))
        })
        .await
        .unwrap();
    assert_eq!(head.method, Some(ProbeMethod::Get));
    assert_eq!(head.body_bytes_read, Some(10));
    let refused = provider
        .probe(&spec(listener.url("/rust-refused")))
        .await
        .unwrap();
    assert_eq!(refused.status, Status::Down);
    assert_eq!(protected_hits.load(Ordering::Relaxed), 0);

    let result = provider
        .probe(&ProbeSpec {
            expect_text: Some("Rust outside window".to_owned()),
            ..spec(listener.url("/rust-too-large"))
        })
        .await
        .unwrap();
    assert_eq!(result.status, Status::Down);
    assert_eq!(result.body_bytes_read, Some(MAX_BODY_BYTES));
    assert_eq!(result.expect_text_matched, Some(false));
    let result = provider
        .probe(&ProbeSpec {
            timeout_ms: Some(1_000),
            ..spec(listener.url("/rust-slow-body"))
        })
        .await
        .unwrap();
    assert_eq!(result.status, Status::Down);
    assert_eq!(result.message.as_deref(), Some("Timed out after 1000ms."));
}

#[tokio::test]
async fn fetch_uptime_handles_redirect_cap_non_http_redirect_allow_private_and_degraded_latency() {
    use molecule_api_uptime_providers::DEFAULT_USER_AGENT;

    let listener = Listener::start(
        Router::new()
            .route(
                "/ok",
                get(|headers: HeaderMap| async move {
                    assert_eq!(headers[header::USER_AGENT], DEFAULT_USER_AGENT);
                    (
                        StatusCode::OK,
                        [
                            (header::CONTENT_TYPE, "application/json"),
                            (header::SERVER, "rust-stub"),
                        ],
                        r#"{"ok":true}"#,
                    )
                }),
            )
            .route(
                "/slow",
                get(|| async {
                    tokio::time::sleep(Duration::from_millis(60)).await;
                    "late"
                }),
            )
            .route(
                "/loop/{step}",
                get(|Path(step): Path<u8>| async move {
                    Redirect::temporary(&format!("/loop/{}", step + 1))
                }),
            )
            .route(
                "/empty-location",
                get(|| async { (StatusCode::FOUND, [(header::LOCATION, "")]) }),
            )
            .route(
                "/ftp-redirect",
                get(|| async {
                    (
                        StatusCode::FOUND,
                        [(header::LOCATION, "ftp://example.invalid/x")],
                    )
                }),
            ),
    )
    .await;

    let private = FetchUptime::new(FetchOptions::default())
        .unwrap()
        .allow_private_targets(true);

    // 200 operational with echoed headers, bodyBytesRead, expectTextMatched.
    let ok = private
        .probe(&ProbeSpec {
            expect_text: Some("\"ok\"".to_owned()),
            ..spec(listener.url("/ok"))
        })
        .await
        .unwrap();
    assert_eq!(ok.status, Status::Operational);
    assert_eq!(ok.http_status, Some(200));
    assert_eq!(ok.body_bytes_read, Some(11));
    assert_eq!(ok.expect_text_matched, Some(true));
    assert_eq!(ok.redirects, Some(0));
    assert!(ok.final_url.is_none());
    let headers = ok.headers.unwrap();
    assert_eq!(
        headers.get("content-type").map(String::as_str),
        Some("application/json")
    );
    assert_eq!(headers.get("server").map(String::as_str), Some("rust-stub"));

    // Slow operational probe degrades past degraded_latency_ms.
    let slow = private
        .probe(&ProbeSpec {
            degraded_latency_ms: Some(10),
            ..spec(listener.url("/slow"))
        })
        .await
        .unwrap();
    assert_eq!(slow.status, Status::Degraded);
    assert!(slow.message.as_deref().unwrap().contains("10ms"));

    // Redirect chain past MAX_REDIRECTS (3) ends on hop 3 and degrades on the 3xx.
    let capped = private.probe(&spec(listener.url("/loop/0"))).await.unwrap();
    assert_eq!(capped.redirects, Some(3));
    assert_eq!(capped.http_status, Some(307));
    assert_eq!(capped.status, Status::Degraded);
    assert_eq!(
        capped.final_url.as_deref(),
        Some(listener.url("/loop/3").as_str())
    );

    // Empty Location header is not treated as a redirect hop.
    let empty_loc = private
        .probe(&spec(listener.url("/empty-location")))
        .await
        .unwrap();
    assert_eq!(empty_loc.redirects, Some(0));
    assert_eq!(empty_loc.http_status, Some(302));
    assert_eq!(empty_loc.status, Status::Degraded);

    // Non-http(s) redirect target is refused as down without incrementing redirects.
    let ftp = private
        .probe(&spec(listener.url("/ftp-redirect")))
        .await
        .unwrap();
    assert_eq!(ftp.status, Status::Down);
    assert_eq!(ftp.http_status, None);
    assert!(ftp.message.as_deref().unwrap().contains("refused"));

    // Connection refused on unused loopback port resolves as down (not Err).
    let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_addr = closed_listener.local_addr().unwrap();
    drop(closed_listener);
    let refused = private
        .probe(&spec(format!("http://{closed_addr}/")))
        .await
        .unwrap();
    assert_eq!(refused.status, Status::Down);
    assert_eq!(refused.http_status, None);
    assert!(refused.message.is_some());
}

#[tokio::test]
#[ignore = "requires the exact published in-process uptime provider"]
async fn fetch_uptime_matches_the_published_probe_reports() {
    let listener = Listener::start(
        Router::new()
            .route(
                "/rust-ready",
                get(|headers: HeaderMap| async move {
                    assert_eq!(headers[header::USER_AGENT], "rust-uptime-contract");
                    "Rust ready"
                }),
            )
            .route(
                "/rust-unavailable",
                get(|| async { (StatusCode::SERVICE_UNAVAILABLE, "Rust temporary failure") }),
            )
            .route(
                "/rust-redirect",
                get(|| async { Redirect::temporary("/rust-ready") }),
            )
            .route(
                "/rust-head-redirect",
                get(|| async { Redirect::to("/rust-ready") }),
            )
            .route(
                "/rust-hop/{step}",
                get(|Path(step): Path<u8>| async move {
                    Redirect::temporary(&format!("/rust-hop/{}", step + 1))
                }),
            )
            .route(
                "/rust-large",
                get(|| async { format!("{}Rust past the cap", "x".repeat(MAX_BODY_BYTES)) }),
            ),
    )
    .await;
    let provider = FetchUptime::new(FetchOptions {
        user_agent: "rust-uptime-contract".to_owned(),
        trusted_sockets: vec![listener.socket],
    })
    .unwrap();
    let requests = [
        ProbeSpec {
            expect_text: Some("Rust ready".into()),
            ..spec(listener.url("/rust-ready"))
        },
        ProbeSpec {
            expect_text: Some("Rust absent".into()),
            ..spec(listener.url("/rust-ready"))
        },
        ProbeSpec {
            method: Some(ProbeMethod::Head),
            ..spec(listener.url("/rust-ready"))
        },
        ProbeSpec {
            expect_status: Some(201),
            ..spec(listener.url("/rust-ready"))
        },
        spec(listener.url("/rust-unavailable")),
        ProbeSpec {
            expect_status: Some(503),
            ..spec(listener.url("/rust-unavailable"))
        },
        ProbeSpec {
            expect_text: Some("Rust ready".into()),
            ..spec(listener.url("/rust-redirect"))
        },
        ProbeSpec {
            method: Some(ProbeMethod::Head),
            ..spec(listener.url("/rust-head-redirect"))
        },
        spec(listener.url("/rust-hop/0")),
        ProbeSpec {
            expect_text: Some("Rust past the cap".into()),
            ..spec(listener.url("/rust-large"))
        },
    ];
    let mut native = Vec::new();
    for request in requests {
        native.push(json!(provider.probe(&request).await.unwrap()));
    }
    let public = FetchUptime::new(FetchOptions::default()).unwrap();
    native.push(json!(
        public
            .probe(&spec(listener.url("/rust-ready")))
            .await
            .unwrap()
    ));
    for result in &mut native {
        let fields = result.as_object_mut().unwrap();
        assert!(fields.remove("checkedAt").unwrap().is_string());
        fields.remove("latencyMs");
    }
    let module = std::env::var_os("MOLECULE_TEST_UPTIME_FETCH_JS_MODULE").unwrap();
    let root = listener.url("");
    let referenced = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/fetch-reference.mjs"
            ))
            .args([module, root.into()])
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    assert!(
        referenced.status.success(),
        "published uptime fixture failed"
    );
    let expected = serde_json::from_slice::<Vec<Value>>(&referenced.stdout).unwrap();
    for (index, (obtained, expected)) in native.iter().zip(&expected).enumerate() {
        assert_eq!(obtained, expected, "probe case {index}");
    }
    assert_eq!(native.len(), expected.len());
}

fn monitor() -> Value {
    json!({
        "id":"rust-monitor","url":"https://example.invalid/rust-check",
        "spec":{"url":"https://example.invalid/rust-check"},
        "intervalSeconds":60,"alerting":true,"paused":false,"lastStatus":null,
        "lastCheckedAt":null,"nextRunAt":"2026-05-12T08:00:00Z","consecutiveFails":0,
        "lastAlertAt":null,"createdAt":"2026-05-12T08:00:00Z"
    })
}

#[tokio::test]
async fn hosted_uptime_posts_the_contract_and_filters_untrusted_errors() {
    let listener = Listener::start(Router::new().route("/services/uptime/{operation}", post(
        |axum::extract::Path(operation): axum::extract::Path<String>,
         headers: axum::http::HeaderMap, Json(payload): Json<Value>| async move {
            assert_eq!(headers[header::AUTHORIZATION], "Bearer rust-synthetic-project-key");
            match operation.as_str() {
                "probe" => {
                    assert_eq!(payload, json!({
                        "url":"https://example.invalid/rust-check","method":"GET","timeoutMs":10000,
                        "degradedLatencyMs":2000,"expectStatus":200
                    }));
                    Json(json!({"status":"down","checkedAt":"2026-05-12T08:00:00Z","url":payload["url"],"httpStatus":503})).into_response()
                }
                "schedule" => {
                    assert_eq!(payload["intervalSeconds"], 60);
                    assert_eq!(payload["alertPush"]["keys"]["auth"], "rust-synthetic-push-auth");
                    Json(json!({"monitor":monitor()})).into_response()
                }
                "monitors" => {
                    assert_eq!(payload, json!({}));
                    Json(json!({"monitors":[monitor()]})).into_response()
                }
                "history" => {
                    assert_eq!(payload, json!({"monitorId":"rust-monitor","limit":100}));
                    Json(json!({
                        "monitor":monitor(),"checks":[],"summary":{"total":0,"operational":0,"degraded":0,"down":0,"uptimePercent":null}
                    })).into_response()
                }
                "remove" if payload["id"]=="rust-monitor" => {
                    Json(json!({"removed":true,"id":"rust-monitor"})).into_response()
                }
                _ => (StatusCode::FORBIDDEN, Json(json!({
                    "errorKey":"untrusted.rust-private","error":"random sensitive upstream text"
                }))).into_response(),
            }
        }
    ))).await;
    let hosted = Arc::new(
        MoleculeUptime::new(HostedOptions {
            endpoint: listener.url("/services"),
            api_key: Some(SecretValue::new("rust-synthetic-project-key")),
            ..HostedOptions::default()
        })
        .unwrap(),
    );
    let invalid = hosted.monitor_history("rust-monitor", Some(501)).await;
    assert!(matches!(
        invalid,
        Err(ProbeError::ProviderRejected { status: 400, .. })
    ));
    let registry = Registry::default();
    registry.bond(UPTIME, hosted.clone());
    let request = ProbeSpec {
        expect_status: Some(200),
        ..spec("https://example.invalid/rust-check".to_owned())
    };
    let result = provider(&registry).unwrap().probe(&request).await.unwrap();
    assert_eq!(result.status, Status::Down);
    assert_eq!(result.http_status, Some(503));
    let view = hosted
        .schedule_monitor(MonitorInput {
            id: None,
            probe: request,
            interval_seconds: 60,
            alert_push: AlertPush::Attach(PushSubscription {
                endpoint: "https://example.invalid/rust-push".to_owned(),
                public_key: "rust-synthetic-push-public".to_owned(),
                authentication: SecretValue::new("rust-synthetic-push-auth"),
            }),
            paused: None,
        })
        .await
        .unwrap();
    assert_eq!(view.id, "rust-monitor");
    assert!(view.alerting);
    assert_eq!(hosted.list_monitors().await.unwrap().len(), 1);
    assert_eq!(
        hosted
            .monitor_history(&view.id, None)
            .await
            .unwrap()
            .summary
            .total,
        0
    );
    assert!(hosted.remove_monitor(&view.id).await.unwrap().removed);
    let refusal = hosted
        .remove_monitor("rust-forbidden")
        .await
        .err()
        .expect("refusal");
    assert_eq!(
        refusal,
        ProbeError::ProviderRejected {
            status: 403,
            key: None
        }
    );
    assert!(!refusal.to_string().contains("private"));
}

type HostedRequests = Arc<Mutex<Vec<(String, String, Value)>>>;

async fn published_sandbox_gateway(
    Path((scope, operation)): Path<(String, String)>,
    State(requests): State<HostedRequests>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> axum::response::Response {
    assert_eq!(
        headers[header::AUTHORIZATION],
        "Bearer rust-synthetic-project-key"
    );
    assert_eq!(headers[header::CONTENT_TYPE], "application/json");
    requests
        .lock()
        .unwrap()
        .push((scope.clone(), operation.clone(), payload.clone()));
    match operation.as_str() {
        "probe" if payload["url"] == "https://example.invalid/rust-html" => {
            (StatusCode::OK, "<html>rust-fixture</html>").into_response()
        }
        "probe" if payload["url"] == "https://example.invalid/rust-missing" => {
            Json(json!({})).into_response()
        }
        "probe" => Json(json!({
            "status":"down", "checkedAt":"2026-05-12T08:00:00.000Z", "url":payload["url"],
            "method":payload["method"], "httpStatus":503, "redirects":0, "latencyMs":52,
        })).into_response(),
        "schedule" => {
            let mut view = monitor();
            view["intervalSeconds"] = payload["intervalSeconds"].clone();
            view["paused"] = json!(payload["paused"].as_bool().unwrap_or(false));
            view["alerting"] = json!(payload["alertPush"].is_object());
            Json(json!({"monitor":view})).into_response()
        }
        "monitors" if scope == "empty" => StatusCode::NO_CONTENT.into_response(),
        "monitors" => Json(json!({"monitors":[monitor()]})).into_response(),
        "history" => Json(json!({
            "monitor":monitor(),
            "checks":[{"checkedAt":"2026-05-12T08:00:00.000Z","status":"down","latencyMs":52,"httpStatus":503,"message":null}],
            "summary":{"total":1,"operational":0,"degraded":0,"down":1,"uptimePercent":0},
        })).into_response(),
        "remove" if payload["id"] == "rust-rate-limit" => (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({"error":"rust-limit","errorKey":"hostedServices.error.rateLimit"})),
        ).into_response(),
        "remove" => Json(json!({"removed":true,"id":payload["id"]})).into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

#[tokio::test]
#[ignore = "requires the pinned published Molecule uptime provider"]
async fn hosted_uptime_matches_published_monitor_and_service_error_contracts() {
    let requests = HostedRequests::default();
    let listener = Listener::start(
        Router::new()
            .route(
                "/{scope}/uptime/{operation}",
                post(published_sandbox_gateway),
            )
            .with_state(requests.clone()),
    )
    .await;
    let endpoint = listener.url("/services");
    let client = |endpoint: String, configured: bool| {
        MoleculeUptime::new(HostedOptions {
            endpoint,
            api_key: configured.then(|| SecretValue::new("rust-synthetic-project-key")),
            ..HostedOptions::default()
        })
        .unwrap()
    };
    let provider = client(format!("{endpoint}///"), true);
    let input = ProbeSpec {
        expect_status: Some(200),
        ..spec("https://example.invalid/rust-check".to_owned())
    };
    let probe = provider.probe(&input).await.unwrap();
    let attached = provider
        .schedule_monitor(MonitorInput {
            id: None,
            probe: input.clone(),
            interval_seconds: 60,
            alert_push: AlertPush::Attach(PushSubscription {
                endpoint: "https://example.invalid/rust-push".to_owned(),
                public_key: "rust-synthetic-push-public".to_owned(),
                authentication: SecretValue::new("rust-synthetic-push-auth"),
            }),
            paused: None,
        })
        .await
        .unwrap();
    let paused = provider
        .schedule_monitor(MonitorInput {
            id: Some(attached.id.clone()),
            probe: input.clone(),
            interval_seconds: 120,
            alert_push: AlertPush::Remove,
            paused: Some(true),
        })
        .await
        .unwrap();
    let monitors = provider.list_monitors().await.unwrap();
    let history = provider.monitor_history(&paused.id, None).await.unwrap();
    let removed = provider.remove_monitor(&paused.id).await.unwrap();
    let empty = client(listener.url("/empty"), true)
        .list_monitors()
        .await
        .unwrap();
    let errors = [
        refusal(
            provider
                .probe(&ProbeSpec {
                    method: Some(ProbeMethod::Head),
                    expect_text: Some("rust-text".into()),
                    ..input.clone()
                })
                .await,
        ),
        refusal(provider.monitor_history("rust-monitor", Some(501)).await),
        refusal(provider.remove_monitor("rust-rate-limit").await),
        refusal(
            provider
                .probe(&ProbeSpec {
                    url: "https://example.invalid/rust-html".into(),
                    ..input.clone()
                })
                .await,
        ),
        refusal(
            provider
                .probe(&ProbeSpec {
                    url: "https://example.invalid/rust-missing".into(),
                    ..input
                })
                .await,
        ),
        refusal(client(endpoint.clone(), false).list_monitors().await),
    ];
    let definitions = Definitions::default();
    MoleculeUptime::register_secrets(&definitions);
    let key = definitions.get("MOLECULE_API_KEY").unwrap();
    let native = json!({
        "name":provider.name(), "defaultUrl":DEFAULT_SERVICES_URL,
        "limits":{"minIntervalSeconds":MIN_INTERVAL_SECONDS,"maxIntervalSeconds":MAX_INTERVAL_SECONDS,"maxHistoryLimit":MAX_HISTORY_LIMIT},
        "secrets":[{"key":key.key,"description":key.description,"required":key.required,"helpUrl":key.help_url,"example":key.example}],
        "probe":probe, "attached":attached, "paused":paused, "monitors":monitors, "history":history,
        "removed":removed, "empty":empty, "errors":errors,
    });

    let native_requests = std::mem::take(&mut *requests.lock().unwrap());
    let module = std::env::var_os("MOLECULE_TEST_UPTIME_HOSTED_JS_MODULE")
        .expect("set the published uptime module path");
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").expect("node is in PATH"))
            .env("MOLECULE_TEST_UPTIME_HOSTED_JS_MODULE", module)
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/hosted-reference.mjs"
            ))
            .arg(endpoint)
            .output()
            .expect("the published uptime fixture starts")
    })
    .await
    .unwrap();
    assert!(output.status.success(), "published uptime fixture failed");
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(native, reference);
    assert_eq!(native_requests.len(), 10);
    assert_eq!(native_requests, *requests.lock().unwrap());
}

fn refusal<T>(result: Result<T, ProbeError>) -> Value {
    let Err(ProbeError::ProviderRejected { status, key }) = result else {
        panic!("expected an uptime service refusal");
    };
    json!({"status":status,"errorKey":key})
}

#[tokio::test]
#[ignore = "uses one read-only public HTTPS probe"]
async fn fetch_uptime_live_reads_a_public_tls_certificate() {
    let fetch = FetchUptime::new(FetchOptions::default()).unwrap();
    let result = fetch
        .probe(&spec("https://example.com/".to_owned()))
        .await
        .unwrap();
    assert!(matches!(
        result.status,
        Status::Operational | Status::Degraded
    ));
    assert_eq!(result.http_status, Some(200));
    assert!(
        result
            .tls
            .as_ref()
            .is_some_and(|certificate| certificate.days_remaining >= 0)
    );
}
