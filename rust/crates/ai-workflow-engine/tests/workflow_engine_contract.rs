use std::{
    path::PathBuf,
    process::Command,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    body::Bytes,
    extract::Path,
    http::{HeaderMap, StatusCode, Uri},
    routing::{get, post},
};
use futures_util::stream;
use molecule_api::{
    ai::{AI, AiProvider, Chat, ChatStream, Content, Event},
    bond::Registry,
    http::HTTP,
};
use molecule_api_ai_workflow_engine::{
    Definition, Engine, Error, HttpTarget, Kind, Options, Outcome, evaluate, handler,
    safe_evaluate_condition,
};
use molecule_api_http::Fetch;
use serde_json::{Value, json};

#[test]
fn workflow_conditions_support_data_access_and_reject_unsupported_syntax() {
    let value =
        json!({"order":{"total":21,"labels":["rust","test"]},"enabled":true,"status":"ready"});
    let context = value.as_object().unwrap();
    assert!(evaluate(
        "$.enabled && $.order.total >= 21 && $.order.labels[0] === 'rust'",
        context
    ));
    assert!(evaluate(
        "($.order['total'] == '21' && $.order.labels.length == 2) || false",
        context
    ));
    assert!(evaluate(
        "$.missing === undefined && !null && -$.order.total <= -21",
        context
    ));
    assert!(!evaluate("'01' == '1'", context));
    assert!(!evaluate("$.status()", context));
    assert!(!evaluate("$.enabled = false", context));
    assert!(!evaluate("$.constructor", context));
    assert!(!evaluate(
        &format!("{}true{}", "(".repeat(100), ")".repeat(100)),
        context
    ));
}

#[tokio::test]
#[ignore = "requires the pinned published workflow engine fixture"]
async fn workflow_safe_numeric_and_template_coercion_matches_the_published_engine() {
    let fixture = PathBuf::from(std::env::var_os("MOLECULE_TEST_WORKFLOW_JS_FIXTURE").unwrap());
    let context = json!({"number":16,"single":[1],"zero":0,"empty":[],"compound":{},"other":{},
        "large":1e21,"tiny":1e-7,"status":"rust-ready"});
    let expressions = [
        "$.number == '0x10'",
        "$.number !== '0x10'",
        "-$.missing !== undefined",
        "-undefined === -undefined",
        "-undefined !== -undefined",
        "-'Infinity' < -1000",
        "$.single == '1'",
        "$.single == '01'",
        "$.single == true",
        "$.empty == 0",
        "$.compound == '[object Object]'",
        "$.empty < 'a'",
        "$.zero == '+0'",
        "1.2.3 != 1.2.3",
        "$.number == '\u{feff}16'",
        "$.status.length === 10",
        "$.status()",
        "$.number = 1",
        "$.constructor !== undefined",
        "$ === $",
        "$.compound === $.compound",
        "$.compound !== $.other",
        "$.single == $['single']",
        "($.compound && $.single) === $.single",
    ];
    let definition = json!({"trigger":"rust-fixture-trigger","steps":[
        {"type":"condition","expression":"$.number == '0x10'"},
        {"type":"action","action":"rust-fixture-capture","output":"report.values","params":{
            "large":"${$.large}","tiny":"${$.tiny}","items":["${$.single}","${$.missing}","${$.compound}"]}}
    ]});
    let trigger_definition = json!({
        "trigger": "rust-fixture-trigger", "triggerInput": {"0":"rust-overwritten","start":true},
        "steps": [
            {"type":"action","action":"rust-fixture-capture","output":""},
            {"type":"action","action":"rust-fixture-capture","output":"projected",
                "params":{"first":"${$.0}","second":"${$.1}"}}
        ]
    });
    let trigger_outputs = [
        json!(["rust-array", 17]),
        json!("A雪"),
        json!(42),
        Value::Null,
    ];
    let trigger_cases = trigger_outputs
        .iter()
        .map(|output| json!([output, trigger_definition]))
        .collect::<Vec<_>>();
    let context_text = context.to_string();
    let definition_text = definition.to_string();
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .arg(fixture.join("reference.mjs"))
            .arg(context_text)
            .arg(json!(expressions).to_string())
            .arg(definition_text)
            .arg(json!(trigger_cases).to_string())
            .output()
    })
    .await
    .unwrap()
    .unwrap();
    assert!(output.status.success(), "published workflow fixture failed");
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    let conditions =
        expressions.map(|expression| evaluate(expression, context.as_object().unwrap()));
    assert_eq!(reference["conditions"], json!(conditions));
    assert!(!conditions[3], "NaN has no equality with itself");
    assert!(
        !conditions[7],
        "array-to-string comparison preserves textual equality"
    );

    let make_engine = |trigger_output: Value| {
        Engine::new(
            Arc::new(Registry::default()),
            Options {
                triggers: [(
                    "rust-fixture-trigger".into(),
                    handler(move |_| {
                        let output = trigger_output.clone();
                        async move { Ok(output) }
                    }),
                )]
                .into(),
                actions: [(
                    "rust-fixture-capture".into(),
                    handler(|params| async move { Ok(Value::Object(params)) }),
                )]
                .into(),
                ..Options::default()
            },
        )
    };
    let run = make_engine(context)
        .execute(serde_json::from_value(definition).unwrap())
        .await;
    assert_eq!(reference["run"], json!(run));
    assert_eq!(run.context["report"]["values"]["large"], "1e+21");
    assert_eq!(run.context["report"]["values"]["tiny"], "1e-7");
    let mut trigger_runs = Vec::new();
    for output in trigger_outputs {
        let definition = serde_json::from_value(trigger_definition.clone()).unwrap();
        trigger_runs.push(make_engine(output).execute(definition).await);
    }
    assert_eq!(reference["triggerRuns"], json!(trigger_runs));
}

#[tokio::test]
#[ignore = "requires the pinned published workflow engine fixture"]
async fn workflow_http_bodies_match_the_published_engine() {
    let fixture = PathBuf::from(std::env::var_os("MOLECULE_TEST_WORKFLOW_JS_FIXTURE").unwrap());
    let router = Router::new().route(
        "/rust-message",
        post(|headers: HeaderMap, body: Bytes| async move {
            Json(json!({
                "body": std::str::from_utf8(&body).unwrap(),
                "contentType": headers.get("content-type").map(|value| value.to_str().unwrap()),
            }))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/rust-message", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let definition = json!({
        "trigger": "rust-fixture-trigger", "triggerInput": {"city":"雪"},
        "steps": [
            {"type":"http","method":"POST","url":endpoint,"body":"rust-body-${$.city}","output":"default"},
            {"type":"http","method":"POST","url":endpoint,"headers":{"content-type":"text/custom"},"body":"rust-custom","output":"explicit"},
            {"type":"http","method":"POST","url":endpoint,"body":{"city":"${$.city}"},"output":"json"},
            {"type":"http","method":"POST","url":endpoint,"body":42,"output":"scalar"},
        ]
    });
    let definition_text = definition.to_string();
    let reference = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .arg(fixture.join("reference.mjs"))
            .args(["{}", "[]", &definition_text])
            .output()
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        reference.status.success(),
        "published workflow HTTP fixture failed"
    );
    let published: Value = serde_json::from_slice(&reference.stdout).unwrap();
    let registry = Arc::new(Registry::default());
    registry.bond(HTTP, Arc::new(Fetch::new(Duration::from_secs(2)).unwrap()));
    let engine = Engine::new(
        registry,
        Options {
            triggers: [(
                "rust-fixture-trigger".into(),
                handler(|_| async { Ok(json!({})) }),
            )]
            .into(),
            http_targets: vec![HttpTarget::new(&endpoint).unwrap()],
            ..Options::default()
        },
    );
    let run = engine
        .execute(serde_json::from_value(definition).unwrap())
        .await;
    server.abort();
    assert!(run.ok && published["run"]["ok"] == true);
    assert_eq!(json!(run.trace), published["run"]["trace"]);
    for key in ["default", "explicit", "json", "scalar"] {
        assert_eq!(
            run.context[key]["data"],
            published["run"]["context"][key]["data"]
        );
    }
}

#[tokio::test]
async fn workflow_runs_trigger_typed_action_allowlisted_http_and_explicit_ai_steps() {
    let registry = Arc::new(Registry::default());
    registry.bond(HTTP, Arc::new(Fetch::new(Duration::from_secs(2)).unwrap()));
    let chat = Arc::new(ChatFixture::default());
    registry.bond_named(AI, "rust-workflow-model", chat.clone());
    let origin = service().await;
    let engine = Engine::new(
        registry,
        Options {
            triggers: [(
                "rust-event".into(),
                handler(|args| async move {
                    assert_eq!(args["source"], "rust-source");
                    Ok(json!({"order":{"id":"rust-order","amount":7},"route":"rust-order"}))
                }),
            )]
            .into(),
            actions: [(
                "record".into(),
                handler(|input| async move {
                    Ok(json!({"observed":input["amount"],"resource":input["resource"]}))
                }),
            )]
            .into(),
            http_targets: vec![HttpTarget::new(&format!("{origin}/orders")).unwrap()],
            ..Options::default()
        },
    );
    let definition: Definition = serde_json::from_value(json!({
        "trigger":"rust-event", "triggerInput":{"source":"rust-source"},
        "steps":[
            {"type":"condition","expression":"$.order.amount >= 7"},
            {"type":"delay","ms":0},
            {"type":"action","action":"record","params":{"amount":"${$.order.amount}","resource":["${$.order.id}"]},"output":"state.record"},
            {"type":"http","url":format!("{origin}/orders/${{$.route}}"),"method":"POST","headers":{"x-app-label":"${$.source}"},"params":{"amount":"${$.order.amount}"},"body":{"order":"${$.order.id}"},"output":"state.http"},
            {"type":"ai_prompt","prompt":"Summarize ${$.state.http.data.accepted}.","output":"state.summary"},
        ]
    })).unwrap();
    let result = engine.execute(definition).await;
    assert!(result.ok);
    assert_eq!(result.trace.len(), 5);
    assert!(
        result
            .trace
            .iter()
            .all(|entry| entry.outcome == Outcome::Executed)
    );
    assert_eq!(result.context["state"]["record"]["observed"], "7");
    assert_eq!(
        result.context["state"]["record"]["resource"],
        json!(["rust-order"])
    );
    assert_eq!(result.context["state"]["http"]["status"], 202);
    assert_eq!(
        result.context["state"]["http"]["data"]["accepted"],
        "rust-order"
    );
    assert!(
        result.context["state"]["http"]["headers"]
            .get("set-cookie")
            .is_none()
    );
    assert_eq!(result.context["state"]["summary"], "Rust order summary.");
    let captured = chat.0.lock().unwrap();
    let Content::Text(prompt) = &captured[0].messages[0].content else {
        panic!("expected text prompt");
    };
    assert_eq!(prompt, "Summarize rust-order.");
    assert!(captured[0].tools.is_empty() && captured[0].server_tools.is_empty());
}

#[tokio::test]
async fn workflow_traces_skips_out_of_scope_requests_and_missing_providers() {
    let registry = Arc::new(Registry::default());
    let origin = service().await;
    let options = Options {
        triggers: [(
            "rust-trigger".into(),
            handler(|_| async { Ok(json!({"allow":false})) }),
        )]
        .into(),
        actions: [(
            "failure".into(),
            handler(|_| async { Err(Error::ActionFailed) }),
        )]
        .into(),
        http_targets: vec![HttpTarget::new(&format!("{origin}/orders")).unwrap()],
        ..Options::default()
    };
    let engine = Engine::new(registry.clone(), options);
    let skip = run(
        &engine,
        json!([
            {"type":"condition","expression":"$.allow"},
            {"type":"action","action":"failure"},
        ]),
    )
    .await;
    assert!(skip.ok);
    assert_eq!(skip.trace.len(), 1);
    assert_eq!(skip.trace[0].outcome, Outcome::Skipped);
    let denied = run(
        &engine,
        json!([{"type":"http","url":format!("{origin}/unrelated") }]),
    )
    .await;
    assert!(!denied.ok);
    assert_eq!(
        denied.trace[0].error.as_deref(),
        Some("Workflow HTTP destination is outside its configured scope")
    );
    let missing = run(
        &engine,
        json!([{"type":"ai_prompt","prompt":"Rust fixture","output":"text"}]),
    )
    .await;
    assert!(!missing.ok);
    assert_eq!(
        missing.trace[0].error.as_deref(),
        Some("No AI provider bonded — ai_prompt step requires one")
    );
    let ambiguous_models = Arc::new(ChatFixture::default());
    registry.bond_named(AI, "rust-first", ambiguous_models.clone());
    registry.bond_named(AI, "rust-second", ambiguous_models.clone());
    let ambiguous = run(
        &engine,
        json!([{"type":"ai_prompt","prompt":"Rust fixture","output":"text"}]),
    )
    .await;
    assert_eq!(
        serde_json::to_value(ambiguous).unwrap(),
        serde_json::to_value(missing).unwrap()
    );
    assert!(ambiguous_models.0.lock().unwrap().is_empty());
    let blocked_path = run(
        &engine,
        json!([{"type":"action","action":"failure","output":"__proto__.x"}]),
    )
    .await;
    assert_eq!(
        blocked_path.trace[0].error.as_deref(),
        Some("Workflow step has invalid input")
    );
    registry.bond(HTTP, Arc::new(Fetch::new(Duration::from_secs(2)).unwrap()));
    let rejected = run(&engine, json!([{"type":"http","method":"POST","url":format!("{origin}/orders/rust-refused"),"body":{},"output":"result"}])).await;
    assert!(!rejected.ok);
    assert_eq!(
        rejected.trace[0].error.as_deref(),
        Some("Workflow HTTP request returned 422")
    );
    assert!(!rejected.context.contains_key("result"));
}

async fn run(engine: &Engine, steps: Value) -> molecule_api_ai_workflow_engine::Run {
    engine
        .execute(serde_json::from_value(json!({"trigger":"rust-trigger","steps":steps})).unwrap())
        .await
}

async fn service() -> String {
    let app = Router::new().route("/orders/{id}", post(handle));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    origin
}

async fn handle(
    Path(id): Path<String>,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> (StatusCode, [(&'static str, &'static str); 1], Json<Value>) {
    if id == "rust-refused" {
        return (
            StatusCode::UNPROCESSABLE_ENTITY,
            [("x-rust-result", "rejected")],
            Json(json!({"error":"fixture"})),
        );
    }
    assert_eq!(uri.query(), Some("amount=7"));
    assert_eq!(headers["x-app-label"], "rust-source");
    assert_eq!(body["order"], "rust-order");
    (
        StatusCode::ACCEPTED,
        [("set-cookie", "rust-fixture=example")],
        Json(json!({"accepted":id})),
    )
}

#[derive(Default)]
struct ChatFixture(Mutex<Vec<Chat>>);

impl AiProvider for ChatFixture {
    fn name(&self) -> &str {
        "rust-workflow-fixture"
    }
    fn chat(&self, chat: Chat) -> ChatStream<'_> {
        self.0.lock().unwrap().push(chat);
        Box::pin(stream::iter([
            Ok(Event::Text {
                content: "Rust order ".into(),
            }),
            Ok(Event::Error {
                message: "rust-provider-event".into(),
                error_key: None,
            }),
            Ok(Event::Text {
                content: "summary.".into(),
            }),
        ]))
    }
}

#[tokio::test]
async fn workflow_handles_unknown_and_failing_triggers_actions_custom_conditions_and_delays() {
    let custom_calls = Arc::new(Mutex::new(Vec::<String>::new()));
    let after_boom_ran = Arc::new(Mutex::new(false));
    let engine = Engine::new(
        Arc::new(Registry::default()),
        Options {
            triggers: [
                (
                    "ok".into(),
                    handler(|_| async { Ok(json!({"name": "Alice", "count": 3})) }),
                ),
                (
                    "boom".into(),
                    handler(|_| async { Err(Error::ActionFailed) }),
                ),
                (
                    "array_trigger".into(),
                    handler(|_| async { Ok(json!(["first", 17])) }),
                ),
                (
                    "string_trigger".into(),
                    handler(|_| async { Ok(json!("A雪")) }),
                ),
                (
                    "scalar_trigger".into(),
                    handler(|_| async { Ok(json!(42)) }),
                ),
                (
                    "null_trigger".into(),
                    handler(|_| async { Ok(Value::Null) }),
                ),
            ]
            .into(),
            actions: [
                (
                    "boom".into(),
                    handler(|_| async { Err(Error::ActionFailed) }),
                ),
                (
                    "record_after".into(),
                    handler({
                        let flag = after_boom_ran.clone();
                        move |_| {
                            *flag.lock().unwrap() = true;
                            async { Ok(json!(true)) }
                        }
                    }),
                ),
                (
                    "echo".into(),
                    handler(|params| async move { Ok(Value::Object(params)) }),
                ),
            ]
            .into(),
            condition: Some({
                let calls = custom_calls.clone();
                Arc::new(move |expr, ctx| {
                    calls.lock().unwrap().push(expr.to_owned());
                    expr == "allow-custom" && ctx.get("name").is_some()
                })
            }),
            ..Options::default()
        },
    );

    // Unknown trigger returns ok=false, empty context, index=-1.
    let unknown_trigger = engine
        .execute(serde_json::from_value(json!({"trigger": "nope", "steps": []})).unwrap())
        .await;
    assert!(!unknown_trigger.ok);
    assert!(unknown_trigger.context.is_empty());
    assert_eq!(unknown_trigger.trace.len(), 1);
    assert_eq!(unknown_trigger.trace[0].index, -1);
    assert_eq!(unknown_trigger.trace[0].kind, Kind::Condition);
    assert_eq!(unknown_trigger.trace[0].outcome, Outcome::Errored);

    // Failing trigger preserves triggerInput in context and traces index=-1.
    let failing_trigger = engine
        .execute(
            serde_json::from_value(
                json!({"trigger": "boom", "triggerInput": {"x": 5}, "steps": []}),
            )
            .unwrap(),
        )
        .await;
    assert!(!failing_trigger.ok);
    assert_eq!(failing_trigger.context["x"], 5);
    assert_eq!(failing_trigger.trace[0].index, -1);
    assert_eq!(failing_trigger.trace[0].outcome, Outcome::Errored);

    // Unknown action halts run immediately.
    let unknown_action = engine
        .execute(
            serde_json::from_value(json!({
                "trigger": "ok",
                "steps": [
                    {"type": "action", "action": "missing"},
                    {"type": "action", "action": "record_after"},
                ]
            }))
            .unwrap(),
        )
        .await;
    assert!(!unknown_action.ok);
    assert_eq!(unknown_action.trace.len(), 1);
    assert_eq!(unknown_action.trace[0].kind, Kind::Action);
    assert_eq!(unknown_action.trace[0].outcome, Outcome::Errored);
    assert!(!*after_boom_ran.lock().unwrap());

    // Failing action halts run immediately without executing subsequent steps.
    let failing_action = engine
        .execute(
            serde_json::from_value(json!({
                "trigger": "ok",
                "steps": [
                    {"type": "action", "action": "boom"},
                    {"type": "action", "action": "record_after"},
                ]
            }))
            .unwrap(),
        )
        .await;
    assert!(!failing_action.ok);
    assert_eq!(failing_action.trace.len(), 1);
    assert!(!*after_boom_ran.lock().unwrap());

    // Custom condition evaluator overrides built-in evaluator + real Delay + oversized Delay error.
    let start = std::time::Instant::now();
    let custom_ok = engine
        .execute(
            serde_json::from_value(json!({
                "trigger": "ok",
                "steps": [
                    {"type": "condition", "expression": "allow-custom"},
                    {"type": "delay", "ms": 10},
                    {"type": "action", "action": "echo", "output": "nested.out", "params": {"missing": "${$.missing.deep}", "v": "hi ${$.name}"}},
                ]
            }))
            .unwrap(),
        )
        .await;
    assert!(custom_ok.ok);
    assert!(start.elapsed() >= Duration::from_millis(8));
    assert_eq!(custom_calls.lock().unwrap().as_slice(), ["allow-custom"]);
    assert_eq!(custom_ok.context["nested"]["out"]["missing"], "");
    assert_eq!(custom_ok.context["nested"]["out"]["v"], "hi Alice");

    let oversized_delay = engine
        .execute(
            serde_json::from_value(json!({
                "trigger": "ok",
                "steps": [{"type": "delay", "ms": 300_001}]
            }))
            .unwrap(),
        )
        .await;
    assert!(!oversized_delay.ok);
    assert_eq!(oversized_delay.trace[0].kind, Kind::Delay);
    assert_eq!(oversized_delay.trace[0].outcome, Outcome::Errored);

    // Non-object trigger outputs (array, string UTF-16 indexing, scalar, null) match Object.assign semantics.
    let arr_run = engine
        .execute(
            serde_json::from_value(json!({
                "trigger": "array_trigger",
                "triggerInput": {"0": "old", "keep": true},
                "steps": [{"type": "action", "action": "echo", "output": "", "params": {"a": "${$.0}"}}]
            }))
            .unwrap(),
        )
        .await;
    assert!(arr_run.ok);
    assert_eq!(arr_run.context["0"], "first");
    assert_eq!(arr_run.context["1"], 17);
    assert_eq!(arr_run.context["keep"], true);
    assert!(!arr_run.context.contains_key(""));

    let str_run = engine
        .execute(serde_json::from_value(json!({"trigger": "string_trigger", "steps": []})).unwrap())
        .await;
    assert_eq!(str_run.context["0"], "A");
    assert_eq!(str_run.context["1"], "雪");

    let scalar_run = engine
        .execute(
            serde_json::from_value(
                json!({"trigger": "scalar_trigger", "triggerInput": {"k": 1}, "steps": []}),
            )
            .unwrap(),
        )
        .await;
    assert_eq!(
        scalar_run.context,
        serde_json::from_value(json!({"k": 1})).unwrap()
    );

    let null_run = engine
        .execute(
            serde_json::from_value(
                json!({"trigger": "null_trigger", "triggerInput": {"k": 2}, "steps": []}),
            )
            .unwrap(),
        )
        .await;
    assert_eq!(
        null_run.context,
        serde_json::from_value(json!({"k": 2})).unwrap()
    );
}

#[tokio::test]
async fn workflow_safe_evaluator_coercion_and_http_body_and_target_boundaries() {
    // JS-faithful safe evaluator coercion, compound identity, nullish equality, and prototype blocking.
    let ctx_val = json!({
        "number": 16,
        "single": [1],
        "zero": 0,
        "empty": [],
        "compound": {},
        "other": {},
        "status": "rust-ready",
    });
    let ctx = ctx_val.as_object().unwrap();
    assert!(safe_evaluate_condition("$.number == '0x10'", ctx));
    assert!(safe_evaluate_condition("$.number !== '0x10'", ctx));
    assert!(!safe_evaluate_condition("-undefined === -undefined", ctx));
    assert!(safe_evaluate_condition("-undefined !== -undefined", ctx));
    assert!(safe_evaluate_condition("$.single == '1'", ctx));
    assert!(!safe_evaluate_condition("$.single == '01'", ctx));
    assert!(safe_evaluate_condition("$.empty == 0", ctx));
    assert!(safe_evaluate_condition(
        "$.compound == '[object Object]'",
        ctx
    ));
    assert!(safe_evaluate_condition(
        "null == undefined && null !== undefined",
        ctx
    ));
    assert!(safe_evaluate_condition(
        "$ === $ && $.compound === $.compound && $.compound !== $.other",
        ctx
    ));
    assert!(safe_evaluate_condition(
        "$.status.length === 10 && $.status[0] === 'r'",
        ctx
    ));
    assert!(!safe_evaluate_condition(
        "$.__proto__ || $.prototype || $.constructor",
        ctx
    ));
    assert!(!safe_evaluate_condition("1 + 1 === 2", ctx));

    // HttpTarget rejects queries, credentials, fragments, encoded slashes, and non-loopback http.
    assert!(HttpTarget::new("https://api.example.test/hooks?x=1").is_err());
    assert!(HttpTarget::new("https://user:pass@api.example.test/hooks").is_err());
    assert!(HttpTarget::new("https://api.example.test/hooks#frag").is_err());
    assert!(HttpTarget::new("https://api.example.test/hooks%2f..").is_err());
    assert!(HttpTarget::new("http://api.example.test/hooks").is_err());

    // HTTP step default GET, text/plain body, custom content-type, scalar body, non-JSON 200 -> data: null,
    // path boundary enforcement (/api does not allow /api2), and missing HTTP provider error.
    let app = Router::new()
        .route("/api/ping", get(|| async { "plain-text-ok" }))
        .route(
            "/api/echo",
            post(|headers: HeaderMap, body: Bytes| async move {
                Json(json!({
                    "body": std::str::from_utf8(&body).unwrap(),
                    "contentType": headers.get("content-type").and_then(|v| v.to_str().ok()),
                }))
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let registry = Arc::new(Registry::default());
    let engine = Engine::new(
        registry.clone(),
        Options {
            triggers: [(
                "t".into(),
                handler(|_| async { Ok(json!({"large": 1e21_f64, "tiny": 1e-7_f64})) }),
            )]
            .into(),
            http_targets: vec![HttpTarget::new(&format!("{origin}/api")).unwrap()],
            ..Options::default()
        },
    );

    // Without HTTP provider bonded, allowed target fails with MissingProvider.
    let no_http = engine
        .execute(
            serde_json::from_value(json!({
                "trigger": "t",
                "steps": [{"type": "http", "url": format!("{origin}/api/ping")}]
            }))
            .unwrap(),
        )
        .await;
    assert!(!no_http.ok);
    assert_eq!(
        no_http.trace[0].error.as_deref(),
        Some("Workflow provider is not bonded")
    );

    registry.bond(HTTP, Arc::new(Fetch::new(Duration::from_secs(2)).unwrap()));

    // Path prefix boundary: /api2 is denied even though it shares string prefix "/api".
    let boundary = engine
        .execute(
            serde_json::from_value(json!({
                "trigger": "t",
                "steps": [{"type": "http", "url": format!("{origin}/api2/ping")}]
            }))
            .unwrap(),
        )
        .await;
    assert!(!boundary.ok);
    assert_eq!(
        boundary.trace[0].error.as_deref(),
        Some("Workflow HTTP destination is outside its configured scope")
    );

    let run = engine
        .execute(
            serde_json::from_value(json!({
                "trigger": "t",
                "steps": [
                    {"type": "http", "url": format!("{origin}/api/ping"), "output": "ping"},
                    {"type": "http", "method": "POST", "url": format!("{origin}/api/echo"), "body": "${$.large}/${$.tiny}", "output": "str_body"},
                    {"type": "http", "method": "POST", "url": format!("{origin}/api/echo"), "headers": {"content-type": "text/custom"}, "body": "custom", "output": "custom_ct"},
                    {"type": "http", "method": "POST", "url": format!("{origin}/api/echo"), "body": 42, "output": "scalar_body"},
                ]
            }))
            .unwrap(),
        )
        .await;
    assert!(run.ok);
    assert_eq!(run.context["ping"]["status"], 200);
    assert_eq!(run.context["ping"]["data"], Value::Null);
    assert_eq!(run.context["str_body"]["data"]["body"], "1e+21/1e-7");
    assert_eq!(
        run.context["str_body"]["data"]["contentType"],
        "text/plain;charset=UTF-8"
    );
    assert_eq!(
        run.context["custom_ct"]["data"]["contentType"],
        "text/custom"
    );
    assert_eq!(run.context["scalar_body"]["data"]["body"], "");
    server.abort();
}
