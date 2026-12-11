use std::{
    env, fs,
    net::{Ipv4Addr, SocketAddr},
    path::PathBuf,
    process::Command,
    time::{Duration, Instant},
};

use axum::http::StatusCode;
use chrono::SecondsFormat;
use molecule_api_testing::mock_server::{
    Config, Endpoint, Fixture, FixtureSet, MockServer, ResponseState, Routes, Scenario,
    scanner::scan_handlers,
    seed::{self, FIXTURE_NOW, FixtureRandom},
    semantic::{
        ZodConstraints, ZodSchemaDefinition, apply_semantic_rules, generate_records, walk_schema,
    },
};
use serde_json::{Value, json};
use uuid::Uuid;

struct FixtureDirectory(PathBuf);

impl Drop for FixtureDirectory {
    fn drop(&mut self) {
        if let Err(error) = fs::remove_dir_all(&self.0) {
            eprintln!("Could not remove the isolated mock fixture directory: {error}");
        }
    }
}

#[test]
fn mock_seed_default_values_are_bounded_and_repeatable() {
    let mut first = FixtureRandom::new(42);
    let mut second = FixtureRandom::new(42);
    for _ in 0..128 {
        assert_eq!(first.uuid(), second.uuid());
        let sample = first.unit();
        assert!((0.0..1.0).contains(&sample));
        assert_eq!(sample, second.unit());
    }
    assert_eq!(first.integer(5, 2), None);
    assert_eq!(first.dollars(0.0, f64::INFINITY), None);
    assert_eq!(first.recent_date(0), Some(FIXTURE_NOW));
    assert_eq!(first.future_date(0), Some(FIXTURE_NOW));
    assert!(first.pick::<i32>(&[]).is_none());
    assert_ne!(
        seed::from_path("rust-store", "/a"),
        seed::from_path("rust-store", "/b")
    );
}

#[test]
#[ignore = "requires the published mock-server package"]
fn mock_seed_matches_published_deterministic_fixture_primitives() {
    let module =
        env::var("MOLECULE_TEST_MOCK_SERVER_JS_MODULE").expect("configure the published package");
    let reference = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/mock-seed-reference.mjs");
    let result = Command::new("node")
        .arg(reference)
        .arg(module)
        .output()
        .expect("start the published Node fixture generator");
    assert!(
        result.status.success(),
        "published fixture generation failed: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    let expected: Value = serde_json::from_slice(&result.stdout).unwrap();
    let reports = expected.as_array().unwrap();
    assert_eq!(reports.len(), 8);
    for report in reports {
        let app = report["app"].as_str().unwrap();
        let path = report["path"].as_str().unwrap();
        let hash = seed::from_path(app, path);
        assert_eq!(report["hash"], hash);
        let initial = report["seed"].as_u64().unwrap().try_into().unwrap();
        let mut random = FixtureRandom::new(initial);
        let samples: Vec<u32> = (0..32)
            .map(|_| (random.unit() * 4_294_967_296.0) as u32)
            .collect();
        let format = |date: Option<chrono::DateTime<chrono::Utc>>| {
            date.unwrap().to_rfc3339_opts(SecondsFormat::Millis, true)
        };
        let observations = json!({
            "samples": samples,
            "missing": random.pick::<i32>(&[]),
            "choice": random.pick(&["rust-one", "rust-two", "rust-three"]),
            "integer": random.integer(-82, 914),
            "fixed": random.integer(9, 9),
            "cents": (random.dollars(-12.8, 71.4).unwrap() * 100.0).round() as i32,
            "before": format(random.recent_date(90)),
            "after": format(random.future_date(365)),
            "ids": [random.uuid(), random.uuid()],
            "fixedNow": format(Some(FIXTURE_NOW)),
        });
        assert_eq!(
            report["observations"], observations,
            "fixture seed {initial}"
        );
    }
}

#[test]
#[ignore = "requires the published mock-server package"]
fn mock_directory_bundle_matches_the_published_static_fixture_contract() {
    let module =
        env::var("MOLECULE_TEST_MOCK_SERVER_JS_MODULE").expect("configure the published package");
    let directory = FixtureDirectory(env::temp_dir().join(format!("rust-mock-{}", Uuid::new_v4())));
    let fixtures = directory.0.join("fixtures");
    fs::create_dir_all(&fixtures).unwrap();
    for (name, content) in [
        (
            "accounts.json",
            r#"[{"id":"rust-first","name":"First"},{"id":"rust-second","name":"Second"}]"#,
        ),
        (
            "users.json",
            r#"[{"id":"rust-persona","name":"Fixture User"}]"#,
        ),
        ("profile.json", r#"{"id":"rust-profile"}"#),
        ("empty.json", "[]"),
        ("null-first.json", r#"[null,{"id":"rust-later"}]"#),
        ("2.json", r#"[{"id":"rust-two"}]"#),
        ("10.json", r#"[{"id":"rust-ten"}]"#),
        ("01.json", r#"[{"id":"rust-zero-one"}]"#),
        (
            "reports.json",
            r#"{"10":{"value":10},"01":{"value":1},"2":{"value":2},"sales/total":{"total":9},"none":null}"#,
        ),
        (
            "admin.json",
            r#"{"dashboard":{"count":1},"users":[{"id":"rust-admin"}]}"#,
        ),
        ("storefront.json", r#"{"categories":[{"id":"rust-shoes"}]}"#),
        (
            "cart.json",
            r#"[{"quantity":2,"product":{"price":125}},{"product":{"price":50}}]"#,
        ),
    ] {
        fs::write(fixtures.join(name), content).unwrap();
    }
    let endpoints = FixtureSet::from_directory(&fixtures, Some("rust-static"))
        .unwrap()
        .unwrap();
    let bundle = directory.0.join("rust-fixtures.json");
    fs::write(&bundle, serde_json::to_vec(&endpoints).unwrap()).unwrap();
    let reference =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/mock-static-reference.mjs");
    let result = Command::new("node")
        .arg(reference)
        .arg(module)
        .arg(fixtures)
        .arg(bundle)
        .output()
        .expect("start the published static fixture comparison");
    assert!(
        result.status.success(),
        "static browser fixture comparison failed: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&result.stdout).trim(),
        endpoints.endpoints.len().to_string()
    );
}

#[tokio::test]
#[ignore = "requires the published mock-server package"]
async fn mock_http_dispatch_matches_the_published_server() {
    let module =
        env::var("MOLECULE_TEST_MOCK_SERVER_JS_MODULE").expect("configure the published package");
    let directory = FixtureDirectory(env::temp_dir().join(format!("rust-mock-{}", Uuid::new_v4())));
    fs::create_dir(&directory.0).unwrap();
    fs::write(
        directory.0.join("accounts.json"),
        r#"[{"id":"rust-account","name":"Primary"},{"id":"rust-savings","name":"Savings"}]"#,
    )
    .unwrap();
    let fixture = FixtureSet::from_directory(&directory.0, Some("rust-mock-contract"))
        .unwrap()
        .unwrap();
    let server = MockServer::start(
        Config {
            address: SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
            ..Config::default()
        },
        fixture,
    )
    .await
    .unwrap();
    server.set_state(
        "GET /accounts/:id",
        ResponseState {
            state: Scenario::Error,
            status: Some(StatusCode::CONFLICT),
            delay: None,
        },
    );
    let origin = format!("http://{}", server.address());
    let reference =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/mock-server-reference.mjs");
    let path = directory.0.clone();
    let result = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .arg(reference)
            .arg(module)
            .arg(path)
            .arg(origin)
            .output()
            .expect("start the published Node mock-server comparison")
    })
    .await
    .unwrap();
    server.close().await.unwrap();
    assert!(
        result.status.success(),
        "published mock server comparison failed: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert_eq!(String::from_utf8_lossy(&result.stdout).trim(), "21");
}

fn fixtures() -> FixtureSet {
    serde_json::from_value(json!({
        "appType":"rust-test",
        "endpoints":[
            ["GET /profile/:id",{
                "endpoint":{"method":"GET","path":"/profile/:id"},
                "successResponse":{"route":"rust-param"},"emptyResponse":{},
                "errorResponse":{"error":"rust-parameter-error"}
            }],
            ["GET /profile/me",{
                "endpoint":{"method":"GET","path":"/profile/me"},
                "successResponse":{"route":"rust-static"},"emptyResponse":{},
                "errorResponse":{"error":"rust-static-error"}
            }],
            ["GET /docs{/*rest}",{
                "endpoint":{"method":"GET","path":"/docs{/*rest}"},
                "successResponse":{"route":"rust-docs"},"emptyResponse":{},
                "errorResponse":{"error":"rust-docs-error"}
            }],
            ["POST /profile",{
                "endpoint":{"method":"POST","path":"/profile"},
                "successResponse":{"id":"rust-created"},"emptyResponse":{},
                "errorResponse":{"error":"rust-create-error"}
            }],
            ["DELETE /profile/:id",{
                "endpoint":{"method":"DELETE","path":"/profile/:id"},
                "successResponse":null,"emptyResponse":null,
                "errorResponse":{"error":"rust-delete-error"}
            }]
        ]
    }))
    .unwrap()
}

#[tokio::test]
async fn mock_fixture_directories_serve_crud_reports_and_cart_and_reload_edits() {
    let path = env::temp_dir().join(format!("rust-mock-{}", Uuid::new_v4()));
    fs::create_dir(&path).unwrap();
    let directory = FixtureDirectory(path);
    assert!(
        FixtureSet::from_directory(&directory.0, None)
            .unwrap()
            .is_none()
    );
    for (filename, contents) in [
        (
            "accounts.json",
            r#"[{"id":"rust-account","name":"Original"}]"#,
        ),
        ("profile.json", r#"{"id":"rust-profile"}"#),
        (
            "admin.json",
            r#"{"dashboard":{"balance":9},"users":[{"id":"rust-admin"}]}"#,
        ),
        (
            "reports.json",
            r#"{"/balance":{"value":7},"rows":[{"id":"rust-row"}]}"#,
        ),
        (
            "storefront.json",
            r#"{"categories":[{"id":"rust-category"}]}"#,
        ),
        (
            "cart.json",
            r#"[{"quantity":2,"product":{"price":125}},{"product":{"price":50}}]"#,
        ),
        ("ignored.txt", "invalid JSON"),
    ] {
        fs::write(directory.0.join(filename), contents).unwrap();
    }
    let fixture = FixtureSet::from_directory(&directory.0, Some("rust-fixtures"))
        .unwrap()
        .unwrap();
    assert_eq!(fixture.app_type, "rust-fixtures");
    let endpoints = fixture
        .endpoints
        .iter()
        .cloned()
        .collect::<std::collections::BTreeMap<_, _>>();
    assert_eq!(
        endpoints["GET /api/profile"].success_response,
        json!([{"id":"rust-profile"}])
    );
    assert_eq!(
        endpoints["GET /api/admin/dashboard"].success_response,
        json!({"balance":9})
    );
    assert_eq!(endpoints["GET /api/reports/rows"].empty_response, json!([]));
    assert_eq!(
        endpoints["GET /api/reports/balance"].empty_response,
        json!({})
    );
    assert_eq!(
        endpoints["GET /api/storefront/categories"].success_response,
        json!([{"id":"rust-category"}])
    );
    assert_eq!(
        endpoints["POST /api/cart/promo"].error_response,
        json!({"error":"Invalid promo code"})
    );

    let server = MockServer::start(
        Config {
            address: SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
            ..Config::default()
        },
        fixture,
    )
    .await
    .unwrap();
    let origin = format!("http://{}", server.address());
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    let cart: Value = client
        .get(format!("{origin}/api/cart"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cart["items"].as_array().unwrap().len(), 2);
    assert_eq!(cart["subtotal"].as_f64(), Some(300.0));
    assert_eq!(cart["shipping"], 500);
    assert_eq!(cart["tax"].as_f64(), Some(24.0));
    assert_eq!(cart["total"].as_f64(), Some(824.0));
    let account: Value = client
        .patch(format!("{origin}/api/accounts/rust-account"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(account, json!({"id":"rust-account", "name":"Original"}));
    let admin = client
        .delete(format!("{origin}/api/admin/users/rust-admin"))
        .send()
        .await
        .unwrap();
    assert_eq!(admin.status(), StatusCode::NO_CONTENT);
    server.close().await.unwrap();

    fs::write(
        directory.0.join("accounts.json"),
        r#"[{"id":"rust-account","name":"Updated"}]"#,
    )
    .unwrap();
    let reloaded = FixtureSet::from_directory(&directory.0, None)
        .unwrap()
        .unwrap();
    assert!(reloaded.app_type.starts_with("rust-mock-"));
    let routes = Routes::new(reloaded.endpoints).unwrap();
    let (_, updated) = routes
        .find("GET", "/api/accounts/rust-account")
        .unwrap()
        .serve(ResponseState::default());
    assert_eq!(updated["name"], "Updated");
    fs::write(directory.0.join("broken.json"), "{]").unwrap();
    let malformed = FixtureSet::from_directory(&directory.0, None).unwrap_err();
    assert_eq!(malformed.kind(), std::io::ErrorKind::InvalidData);
    assert!(malformed.to_string().contains("broken.json"));
}

#[test]
fn mock_routes_prioritize_static_markers_and_decode_express_parameters() {
    let fixture = fixtures();
    let routes = Routes::new(fixture.endpoints).unwrap();
    assert_eq!(routes.len(), 5);
    assert_eq!(
        routes.find("get", "/api/PROFILE/ME/").unwrap().key,
        "GET /profile/me"
    );
    let route = routes.find("GET", "/api/Profile/rust%20fixture").unwrap();
    assert_eq!(route.params["id"], "rust fixture");
    let (status, body) = route.serve(ResponseState {
        state: Scenario::Error,
        ..ResponseState::default()
    });
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(body, json!({"error":"rust-parameter-error"}));
    assert_eq!(
        routes.find("GET", "/api/docs").unwrap().key,
        "GET /docs{/*rest}"
    );
    assert_eq!(
        routes.find("GET", "/api/docs/rust/a%20b").unwrap().params["rest"],
        "rust/a b"
    );
    assert!(routes.find("GET", "/api/profile/rust/other").is_none());
    assert!(routes.find("PUT", "/api/profile/rust").is_none());
}

#[tokio::test]
async fn mock_http_fixture_server_enforces_state_precedence_and_shuts_down() {
    let server = MockServer::start(
        Config {
            address: SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
            ..Config::default()
        },
        fixtures(),
    )
    .await
    .unwrap();
    let origin = format!("http://{}", server.address());
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    let health: Value = client
        .get(format!("{origin}/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        health,
        json!({"status":"ok","appType":"rust-test","endpoints":5})
    );
    let profile = format!("{origin}/api/profile/me");
    let hit: Value = client
        .get(&profile)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(hit, json!({"route":"rust-static"}));
    server.set_default_state(Scenario::Unauthorized);
    let rejected = client.get(&profile).send().await.unwrap();
    assert_eq!(rejected.status(), StatusCode::UNAUTHORIZED);
    let overridden = client
        .get(format!("{profile}?_state=empty"))
        .header("X-Mock-State", "error")
        .send()
        .await
        .unwrap();
    assert_eq!(overridden.status(), StatusCode::OK);
    assert_eq!(overridden.json::<Value>().await.unwrap(), json!({}));
    server.set_state(
        "GET /api/profile/me",
        ResponseState {
            state: Scenario::Error,
            status: Some(StatusCode::IM_A_TEAPOT),
            delay: None,
        },
    );
    let before = Instant::now();
    let delayed = client
        .get(format!("{profile}?_state=success&_delay=20&_status=409"))
        .send()
        .await
        .unwrap();
    assert!(before.elapsed() >= Duration::from_millis(15));
    assert_eq!(delayed.status(), StatusCode::IM_A_TEAPOT);
    assert_eq!(
        delayed.json::<Value>().await.unwrap(),
        json!({"error":"rust-static-error"})
    );
    server.clear_state("GET /api/profile/me");
    let before = Instant::now();
    let coerced = client
        .get(format!(
            "{profile}?_state=success&_delay=0x14&_status=%200xCA%20"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(coerced.status(), StatusCode::ACCEPTED);
    assert!(before.elapsed() >= Duration::from_millis(15));
    let fractional_delay = client
        .get(&profile)
        .header("X-Mock-State", "success")
        .header("X-Mock-Delay", "2.07e1")
        .header("X-Mock-Status", "2.04e2")
        .send()
        .await
        .unwrap();
    assert_eq!(fractional_delay.status(), StatusCode::NO_CONTENT);
    assert!(fractional_delay.bytes().await.unwrap().is_empty());
    let empty_control = client
        .get(&profile)
        .header("X-Mock-State", "")
        .send()
        .await
        .unwrap();
    assert_eq!(empty_control.status(), StatusCode::UNAUTHORIZED);
    assert!(!empty_control.headers().contains_key("x-mock-invalid-state"));
    let malformed = client
        .get(format!("{profile}?_state=rust-spelling"))
        .send()
        .await
        .unwrap();
    assert_eq!(malformed.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(malformed.headers()["x-mock-invalid-state"], "rust-spelling");
    let repeated = client
        .get(format!("{profile}?_state=error&_state=empty"))
        .header("X-Mock-State", "success")
        .send()
        .await
        .unwrap();
    assert_eq!(repeated.status(), StatusCode::OK);
    let preflight = client
        .request(reqwest::Method::OPTIONS, &profile)
        .send()
        .await
        .unwrap();
    assert_eq!(preflight.status(), StatusCode::NO_CONTENT);
    assert_eq!(preflight.headers()["access-control-allow-origin"], "*");
    server.set_default_state(Scenario::Success);
    let unknown = client
        .get(format!("{origin}/api/never-configured"))
        .send()
        .await
        .unwrap();
    assert_eq!(unknown.headers()["x-mock-unmatched"], "true");
    assert_eq!(unknown.json::<Value>().await.unwrap(), json!([]));
    let created = client
        .post(format!("{origin}/api/profile"))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(created.status(), StatusCode::CREATED);
    let invalid = client
        .post(format!("{origin}/api/profile"))
        .header("Content-Type", "application/json")
        .body("{rust")
        .send()
        .await
        .unwrap();
    assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
    let deleted = client
        .delete(format!("{origin}/api/profile/rust-record"))
        .send()
        .await
        .unwrap();
    assert_eq!(deleted.status(), StatusCode::NO_CONTENT);
    assert!(deleted.bytes().await.unwrap().is_empty());
    let address = server.address();
    server.close().await.unwrap();
    assert!(tokio::net::TcpStream::connect(address).await.is_err());
}

#[tokio::test]
async fn mock_server_preserves_api_prefixed_override_keys_metadata_and_status_edge_cases() {
    assert_eq!(
        ResponseState::parse_or_default("  ERROR "),
        ResponseState::error()
    );
    assert_eq!(
        ResponseState::parse_or_default("unauthorized"),
        ResponseState::unauthorized()
    );
    assert_eq!(
        ResponseState::parse_or_default("empty"),
        ResponseState::empty()
    );
    assert_eq!(
        ResponseState::parse_or_default("unknown-typo"),
        ResponseState::success()
    );

    let fixture_set = FixtureSet {
        app_type: "rust-keys".to_owned(),
        endpoints: vec![(
            "GET /api/api-keys".to_owned(),
            Fixture {
                endpoint: Endpoint {
                    method: "GET".to_owned(),
                    path: "/api/api-keys".to_owned(),
                },
                success_response: json!([{"id": "key-1"}]),
                empty_response: json!([]),
                error_response: json!({"error": "api-keys-failed"}),
            },
        )],
    };
    let server = MockServer::start(
        Config {
            address: SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
            ..Config::default()
        },
        fixture_set,
    )
    .await
    .unwrap();
    assert_eq!(server.app_type(), "rust-keys");
    assert_eq!(server.host(), Ipv4Addr::LOCALHOST);
    assert_eq!(server.port(), server.address().port());
    assert_eq!(server.fixtures().endpoints.len(), 1);

    let origin = format!("http://{}", server.address());
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();

    // Regression: `/api/api-keys` bare key override is `GET /api-keys` (not `GET -keys`).
    server.set_state("GET /api-keys", ResponseState::error());
    let overridden = client
        .get(format!("{origin}/api/api-keys?_state=success"))
        .send()
        .await
        .unwrap();
    assert_eq!(overridden.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(
        overridden.json::<Value>().await.unwrap(),
        json!({"error": "api-keys-failed"})
    );
    server.clear_state("GET /api-keys");

    // HEAD /health and case-insensitive /HEALTH/
    assert_eq!(
        client
            .head(format!("{origin}/health"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .get(format!("{origin}/HEALTH/"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // Unicode whitespace state trimming, 304 empty body, unmatched DELETE/error, oversized & primitive bodies.
    let unicode = client
        .get(format!("{origin}/api/api-keys?_state=%EF%BB%BFEmPtY%C2%A0"))
        .send()
        .await
        .unwrap();
    assert_eq!(unicode.status(), StatusCode::OK);
    assert_eq!(unicode.json::<Value>().await.unwrap(), json!([]));

    let not_modified = client
        .get(format!("{origin}/api/api-keys?_status=304"))
        .send()
        .await
        .unwrap();
    assert_eq!(not_modified.status(), StatusCode::NOT_MODIFIED);
    assert!(not_modified.bytes().await.unwrap().is_empty());

    let unmatched_delete = client
        .delete(format!("{origin}/api/nonexistent"))
        .send()
        .await
        .unwrap();
    assert_eq!(unmatched_delete.status(), StatusCode::NO_CONTENT);
    assert_eq!(unmatched_delete.headers()["x-mock-unmatched"], "true");

    let unmatched_error = client
        .get(format!("{origin}/api/nonexistent?_state=error&_status=409"))
        .send()
        .await
        .unwrap();
    assert_eq!(unmatched_error.status(), StatusCode::INTERNAL_SERVER_ERROR);

    let primitive = client
        .post(format!("{origin}/api/api-keys"))
        .header("Content-Type", "application/json")
        .body("42")
        .send()
        .await
        .unwrap();
    assert_eq!(primitive.status(), StatusCode::BAD_REQUEST);

    let oversized = client
        .post(format!("{origin}/api/api-keys"))
        .header("Content-Type", "application/json")
        .body(format!(r#"{{"x":"{}"}}"#, "a".repeat(120 * 1024)))
        .send()
        .await
        .unwrap();
    assert_eq!(oversized.status(), StatusCode::PAYLOAD_TOO_LARGE);

    server.close().await.unwrap();
}

#[test]
fn mock_scanner_semantic_generator_and_paginated_merge_match_contract() {
    let dir = FixtureDirectory(env::temp_dir().join(format!("rust-scan-{}", Uuid::new_v4())));
    let fixtures_dir = dir.0.join("fixtures");
    let handlers_dir = dir.0.join("handlers");
    fs::create_dir_all(&fixtures_dir).unwrap();
    fs::create_dir_all(&handlers_dir).unwrap();

    fs::write(
        fixtures_dir.join("posts.json"),
        r#"[{"id":"p1","title":"Hello"},{"id":"p2","title":"World"}]"#,
    )
    .unwrap();
    fs::write(
        handlers_dir.join("index.ts"),
        r#"
        router.use('/posts', posts)
        router.use('/analytics', analytics)
        "#,
    )
    .unwrap();
    fs::write(
        handlers_dir.join("posts.ts"),
        r#"
        const createPostSchema = z.object({
          title: z.string().min(3),
          status: z.enum(['draft', 'published']),
          views: z.number().int().positive(),
        })
        router.get('/', async (req, res) => {
          const userId = getUserId(res)
          res.json({ data: rows, total: rows.length })
        })
        router.post('/', validateBody(createPostSchema), async (req, res) => {
          res.status(201).json(created)
        })
        "#,
    )
    .unwrap();
    fs::write(
        handlers_dir.join("analytics.ts"),
        r#"
        router.get('/summary', async (req, res) => {
          res.json({ totalViews, revenue, recentPosts, active })
        })
        "#,
    )
    .unwrap();

    let scan = scan_handlers(&handlers_dir, "blog").unwrap();
    assert_eq!(scan.resources, vec!["analytics", "posts"]);
    let post_create = scan
        .endpoints
        .iter()
        .find(|e| e.method == "POST" && e.path == "/posts")
        .unwrap();
    assert!(post_create.requires_auth);
    let schema = post_create.body_schema.as_ref().unwrap();
    assert_eq!(schema.schema_type, "ZodObject");
    let generated_a = generate_records(Some(schema), 2, "blog", "/posts", None);
    let generated_b = generate_records(Some(schema), 2, "blog", "/posts", None);
    assert_eq!(generated_a, generated_b);
    assert_eq!(
        generated_a[0]["updated_at"],
        FIXTURE_NOW.to_rfc3339_opts(SecondsFormat::Millis, true)
    );
    assert!(matches!(
        generated_a[0]["status"].as_str(),
        Some("draft" | "published")
    ));

    // Merged fixture set re-wraps paginated directory GET /api/posts and synthesizes GET /api/analytics/summary.
    let merged =
        FixtureSet::from_directory_and_handlers(&fixtures_dir, Some(&handlers_dir), Some("blog"))
            .unwrap()
            .unwrap();
    let by_key: std::collections::BTreeMap<_, _> = merged.endpoints.into_iter().collect();
    assert_eq!(by_key["GET /api/posts"].success_response["total"], 2);
    assert_eq!(
        by_key["GET /api/posts"].success_response["data"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        by_key["GET /api/posts"].empty_response,
        json!({"data": [], "total": 0})
    );
    let summary = &by_key["GET /api/analytics/summary"].success_response;
    assert!(summary["totalViews"].is_number());
    assert!(summary["revenue"].is_number());
    assert!(summary["recentPosts"].is_array());
    assert!(summary["active"].is_boolean());

    // Direct semantic rules & Zod schema walker coverage.
    let mut rng = FixtureRandom::new(7);
    assert!(
        apply_semantic_rules("email", &mut rng, 0)
            .unwrap()
            .as_str()
            .unwrap()
            .contains('@')
    );
    assert_eq!(
        apply_semantic_rules("currency", &mut rng, 0),
        Some(json!("USD"))
    );
    let num_schema = ZodSchemaDefinition {
        schema_type: "ZodNumber".to_owned(),
        shape: None,
        enum_values: None,
        default_value: None,
        inner_type: None,
        element_type: None,
        constraints: Some(ZodConstraints {
            min: Some(10.0),
            max: Some(20.0),
            positive: Some(true),
            int: Some(true),
            min_length: None,
            max_length: None,
        }),
    };
    let walked = walk_schema(&num_schema, "customMetric", &mut rng, 0);
    let val = walked.as_i64().unwrap();
    assert!((10..=20).contains(&val));
}
