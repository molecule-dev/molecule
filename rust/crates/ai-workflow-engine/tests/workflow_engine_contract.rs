use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    extract::Path,
    http::{HeaderMap, StatusCode, Uri},
    routing::post,
};
use futures_util::stream;
use molecule_api::{
    ai::{AI, AiProvider, Chat, ChatStream, Content, Event},
    bond::Registry,
    http::HTTP,
};
use molecule_api_ai_workflow_engine::{
    Definition, Engine, Error, HttpTarget, Options, Outcome, evaluate, handler,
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
