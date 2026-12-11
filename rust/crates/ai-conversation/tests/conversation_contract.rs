use std::{sync::Arc, time::Duration};

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
    response::Response,
};
use futures_util::{StreamExt, stream};
use http_body_util::BodyExt;
use molecule_api::{
    ai::{AI, AiProvider, Block, Chat, ChatStream, Content, Event, Usage},
    bond::Registry,
    database::{Database, Parameter},
};
use molecule_api_ai_conversation::{ConversationRoutes, Conversations};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_project::{Dialect, ProjectStore, Projects};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_conversation_scopes_history_and_orders_sse_turns() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database), Dialect::Sqlite).await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing at a rust-prefixed database"]
async fn postgres_conversation_scopes_history_and_orders_sse_turns() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure isolated conversation database");
    assert!(
        url.rsplit_once('/')
            .is_some_and(|(_, database)| database.starts_with("rust-"))
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database), Dialect::Postgres).await;
}

struct Provider(mpsc::UnboundedSender<CancellationToken>);

impl AiProvider for Provider {
    fn name(&self) -> &str {
        "rust-fixture"
    }

    fn chat(&self, chat: Chat) -> ChatStream<'_> {
        let _result = self.0.send(chat.cancellation.clone());
        let current = chat.messages.last().expect("one user turn");
        let text = match &current.content {
            Content::Text(text) => text.as_str(),
            Content::Blocks(blocks) => match blocks.as_slice() {
                [Block::Text { text }, Block::Image { .. }] => text.as_str(),
                _ => "Rust invalid block shape",
            },
        };
        if text == "Rust pending" {
            return Box::pin(stream::pending());
        }
        if text == "Rust provider error" {
            let error = Event::Error {
                message: "rust-fixture-private-detail".to_owned(),
                error_key: None,
            };
            return Box::pin(stream::iter([Ok(error)]));
        }
        let slow = text == "Rust slow";
        let content = format!(
            "Reply to {text} with {}",
            chat.model.as_deref().unwrap_or("default")
        );
        let done = Event::Done {
            usage: Usage {
                input_tokens: 3,
                output_tokens: 5,
                ..Usage::default()
            },
            provider: None,
        };
        let tool = Event::ToolUse {
            id: "rust-tool".to_owned(),
            name: "rust_inspect".to_owned(),
            input: json!({"fixture":true}),
            signature: None,
        };
        let begin = stream::once(async move {
            if slow {
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            Ok(Event::Text { content })
        });
        Box::pin(begin.chain(stream::iter([Ok(tool), Ok(done)])))
    }
}

async fn contract(database: Arc<dyn Database>, dialect: Dialect) {
    let registry = Arc::new(Registry::default());
    let secret = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &secret, AuthConfig::default())
        .await
        .unwrap();
    let projects = ProjectStore::open(database.clone(), dialect).await.unwrap();
    let conversations = Conversations::open(database.clone()).await.unwrap();
    let routes = ConversationRoutes::new(conversations, auth.clone(), registry.clone());
    let app = auth
        .router()
        .merge(Projects::new(projects, auth, registry.clone()).router())
        .merge(routes.router())
        .merge(routes.context_router());
    let (owner, token) = register(&app, "owner").await;
    let (other_owner, other) = register(&app, "other").await;
    let project = create_project(&app, &token, "primary").await;
    let foreign = create_project(&app, &other, "foreign").await;
    let run = tokio::spawn(exercise(Fixture {
        app,
        registry,
        database: database.clone(),
        project,
        foreign,
        token,
        other,
    }))
    .await;
    for user in [owner, other_owner] {
        database
            .query(
                "DELETE FROM users WHERE id = $1",
                &[Parameter::Text(&user.to_string())],
            )
            .await
            .unwrap();
    }
    run.unwrap();
}

struct Fixture {
    app: Router,
    registry: Arc<Registry>,
    database: Arc<dyn Database>,
    project: Uuid,
    foreign: Uuid,
    token: String,
    other: String,
}

async fn exercise(fixture: Fixture) {
    let Fixture {
        app,
        registry,
        database,
        project,
        foreign,
        token,
        other,
    } = fixture;
    let token = token.as_str();
    let other = other.as_str();
    let route = format!("/projects/{project}/chat");
    let foreign_route = format!("/projects/{foreign}/chat");
    let context = format!("{route}/context");
    assert_eq!(call(&app, "GET", &route, None, Value::Null).await.0, 401);
    assert_eq!(
        call(
            &app,
            "POST",
            &route,
            Some(other),
            json!({"message":"Rust forbidden"})
        )
        .await
        .0,
        403
    );
    assert_eq!(
        call(&app, "DELETE", &route, Some(other), Value::Null)
            .await
            .0,
        403
    );
    assert_eq!(
        call(&app, "GET", &route, Some(token), Value::Null).await.1,
        json!({"messages":[]})
    );
    assert_eq!(
        call(&app, "GET", &context, Some(token), Value::Null)
            .await
            .0,
        404
    );
    let invalid = call(&app, "POST", &route, Some(token), json!({})).await;
    assert_eq!(invalid.1["errorKey"], "conversation.error.messageRequired");

    let without_provider = sse(
        &app,
        &route,
        token,
        json!({"message":"Rust without provider"}),
    )
    .await;
    assert_eq!(without_provider[0]["type"], "conversation");
    assert_eq!(
        without_provider[1]["errorKey"],
        "conversation.error.aiNotConfigured"
    );
    assert_eq!(without_provider[2]["type"], "done");
    let id = without_provider[0]["id"].as_str().unwrap();
    let updated = call(
        &app,
        "PUT",
        &context,
        Some(token),
        json!({"aiContext":{"system":"Rust system","model":"Rust saved"}}),
    )
    .await;
    assert_eq!(updated.1["aiContext"]["system"], "Rust system");
    assert_eq!(updated.1["messages"][0]["content"], "Rust without provider");

    let (send, mut started) = mpsc::unbounded_channel();
    registry.bond(AI, Arc::new(Provider(send)));
    let first = raw(&app, "POST", &route, Some(token),
        json!({"message":"Rust slow","model":"rust-model","attachments":[{"mediaType":"image/png","data":"cnVzdA=="}]})).await;
    let _first_started = started.recv().await.unwrap();
    let fast = sse(&app, &route, token, json!({"message":"Rust fast"})).await;
    let _fast_started = started.recv().await.unwrap();
    assert_eq!(fast[0]["id"], id);
    assert_eq!(fast[1]["content"], "Reply to Rust fast with default");
    assert_eq!(fast[2]["type"], "tool_use");
    assert_eq!(fast[3]["usage"]["outputTokens"], 5);
    assert_eq!(fast[4]["type"], "done");
    let slow = events(first).await;
    assert_eq!(slow[1]["content"], "Reply to Rust slow with rust-model");
    let saved = call(&app, "GET", &route, Some(token), Value::Null).await.1;
    let messages = saved["messages"].as_array().unwrap();
    assert_eq!(
        messages
            .iter()
            .map(|message| message["content"].as_str().unwrap())
            .collect::<Vec<_>>(),
        [
            "Rust without provider",
            "Rust slow",
            "Reply to Rust slow with rust-model",
            "Rust fast",
            "Reply to Rust fast with default",
        ]
    );
    assert!(
        messages
            .iter()
            .all(|message| message.get("_moleculeTurnId").is_none())
    );
    assert_eq!(messages[2]["toolCalls"][0]["id"], "rust-tool");
    let failure = sse(
        &app,
        &route,
        token,
        json!({"message":"Rust provider error"}),
    )
    .await;
    let _error_started = started.recv().await.unwrap();
    assert_eq!(failure[1]["errorKey"], "conversation.error.streamError");
    assert!(
        !failure[1]["message"]
            .as_str()
            .unwrap()
            .contains("rust-fixture-private-detail")
    );

    let pending = raw(
        &app,
        "POST",
        &route,
        Some(token),
        json!({"message":"Rust pending"}),
    )
    .await;
    let mut body = pending.into_body();
    assert!(body.frame().await.is_some());
    let cancellation = started.recv().await.unwrap();
    drop(body);
    tokio::time::timeout(Duration::from_secs(2), cancellation.cancelled())
        .await
        .unwrap();

    let other_chat = sse(
        &app,
        &foreign_route,
        other,
        json!({"message":"Rust independent"}),
    )
    .await;
    let foreign_id = other_chat[0]["id"].as_str().unwrap();
    assert_eq!(
        call(
            &app,
            "DELETE",
            &format!("{route}?conversationId={foreign_id}"),
            Some(token),
            Value::Null
        )
        .await
        .0,
        204
    );
    assert_eq!(
        call(&app, "GET", &foreign_route, Some(other), Value::Null)
            .await
            .1["messages"][0]["content"],
        "Rust independent"
    );
    let second = Uuid::new_v4();
    database
        .query(
            r#"INSERT INTO conversations (id, "projectId", "createdAt", "updatedAt")
        VALUES ($1,$2,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)"#,
            &[Parameter::Uuid(second), Parameter::Uuid(project)],
        )
        .await
        .unwrap();
    assert_eq!(
        call(&app, "DELETE", &route, Some(token), Value::Null)
            .await
            .1["errorKey"],
        "conversation.error.idRequired"
    );
    assert_eq!(
        call(
            &app,
            "DELETE",
            &format!("{route}?conversationId={second}"),
            Some(token),
            Value::Null
        )
        .await
        .0,
        204
    );
    assert_eq!(
        call(&app, "DELETE", &route, Some(token), Value::Null)
            .await
            .0,
        204
    );
    assert_eq!(
        call(&app, "GET", &route, Some(token), Value::Null).await.1,
        json!({"messages":[]})
    );
}

async fn create_project(app: &Router, token: &str, label: &str) -> Uuid {
    let title = format!("rust-chat-{label}-{}", Uuid::new_v4().simple());
    let (status, data) = call(
        app,
        "POST",
        "/projects",
        Some(token),
        json!({"name":title,"projectType":"api"}),
    )
    .await;
    assert_eq!(status, 201);
    data["id"].as_str().unwrap().parse().unwrap()
}

async fn sse(app: &Router, path: &str, token: &str, data: Value) -> Vec<Value> {
    events(raw(app, "POST", path, Some(token), data).await).await
}

async fn events(response: Response) -> Vec<Value> {
    assert_eq!(response.status(), 200);
    assert_eq!(
        response.headers()[header::CONTENT_TYPE],
        "text/event-stream"
    );
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    let wire = std::str::from_utf8(&bytes).unwrap();
    wire.lines()
        .filter_map(|line| line.strip_prefix("data: "))
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

async fn raw(app: &Router, method: &str, path: &str, token: Option<&str>, body: Value) -> Response {
    let mut request = Request::builder().method(method).uri(path);
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let body = if body.is_null() {
        Body::empty()
    } else {
        request = request.header(header::CONTENT_TYPE, "application/json");
        Body::from(body.to_string())
    };
    app.clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap()
}
async fn register(app: &Router, label: &str) -> (Uuid, String) {
    let name = format!("rust-chat-{label}-{}", Uuid::new_v4().simple());
    let (status, response) = call(
        app,
        "POST",
        "/users",
        None,
        json!({"username":name,"password":Uuid::new_v4().to_string()}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (
        response["user"]["id"].as_str().unwrap().parse().unwrap(),
        response["accessToken"].as_str().unwrap().into(),
    )
}

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    value: Value,
) -> (StatusCode, Value) {
    let response = raw(app, method, path, token, value).await;
    let status = response.status();
    let body = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        if body.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&body).unwrap()
        },
    )
}

#[tokio::test]
async fn sqlite_conversation_resolves_named_ai_throttles_after_ownership_and_validates_context() {
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::Mutex;

    use molecule_api::{
        ai::AiClient,
        analytics::{
            ANALYTICS, Analytics, AnalyticsError, Event as AnalyticsEvent, PageView, User,
        },
        rate_limit::{Limit, Options, RATE_LIMIT},
    };
    use molecule_api_rate_limit::Memory;

    type SeenChats = Arc<Mutex<Vec<(Option<String>, Option<String>)>>>;
    type TrackedEvents = Arc<Mutex<Vec<(String, Option<serde_json::Map<String, Value>>)>>>;

    struct UsageAi {
        label: &'static str,
        seen: SeenChats,
    }

    impl AiProvider for UsageAi {
        fn name(&self) -> &str {
            self.label
        }

        fn chat(&self, chat: Chat) -> ChatStream<'_> {
            self.seen
                .lock()
                .unwrap()
                .push((chat.system.clone(), chat.model.clone()));
            let label = self.label;
            Box::pin(stream::iter([
                Ok(Event::Text {
                    content: format!("named:{label}"),
                }),
                Ok(Event::Usage {
                    usage: Usage {
                        input_tokens: 11,
                        output_tokens: 17,
                        ..Usage::default()
                    },
                }),
            ]))
        }
    }

    struct CaptureAnalytics(TrackedEvents);

    impl Analytics for CaptureAnalytics {
        fn identify<'life0, 'async_trait>(
            &'life0 self,
            _: User,
        ) -> Pin<Box<dyn Future<Output = Result<(), AnalyticsError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(()) })
        }

        fn track<'life0, 'async_trait>(
            &'life0 self,
            event: AnalyticsEvent,
        ) -> Pin<Box<dyn Future<Output = Result<(), AnalyticsError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            self.0.lock().unwrap().push((event.name, event.properties));
            Box::pin(async { Ok(()) })
        }

        fn page<'life0, 'async_trait>(
            &'life0 self,
            _: PageView,
        ) -> Pin<Box<dyn Future<Output = Result<(), AnalyticsError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(()) })
        }
    }

    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let registry = Arc::new(Registry::default());
    let tracked = Arc::new(Mutex::new(Vec::new()));
    registry.bond(ANALYTICS, Arc::new(CaptureAnalytics(tracked.clone())));

    let secret = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &secret, AuthConfig::default())
        .await
        .unwrap();
    let projects = ProjectStore::open(database.clone(), Dialect::Sqlite)
        .await
        .unwrap();
    let conversations = Conversations::open(database.clone()).await.unwrap();
    let routes = ConversationRoutes::new(conversations, auth.clone(), registry.clone());
    let app = auth
        .router()
        .merge(Projects::new(projects, auth, registry.clone()).router())
        .merge(routes.router())
        .merge(routes.context_router());

    let (_owner, token) = register(&app, "named-owner").await;
    let (_other, other) = register(&app, "named-other").await;
    let project = create_project(&app, &token, "named").await;
    let route = format!("/projects/{project}/chat");
    let context = format!("{route}/context");

    // 1. Named AI provider resolution + Event::Usage + SSE proxy headers + empty model omitted.
    let seen = Arc::new(Mutex::new(Vec::new()));
    AiClient::new(&registry)
        .set_named_provider(
            "primary",
            Arc::new(UsageAi {
                label: "primary",
                seen: seen.clone(),
            }),
        )
        .unwrap();
    let response = raw(
        &app,
        "POST",
        &route,
        Some(&token),
        json!({"message": "hello", "model": ""}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response
            .headers()
            .get("x-accel-buffering")
            .and_then(|v| v.to_str().ok()),
        Some("no")
    );
    assert_eq!(
        response
            .headers()
            .get(header::CONNECTION)
            .and_then(|v| v.to_str().ok()),
        Some("keep-alive")
    );
    let frames = events(response).await;
    assert_eq!(frames[0]["type"], "conversation");
    assert_eq!(frames[1]["content"], "named:primary");
    assert_eq!(frames[2]["type"], "done");
    assert_eq!(seen.lock().unwrap().as_slice(), [(None, None)]);

    // Update aiContext and verify validation + ownership-before-body-parse.
    let (status, bad_other) = call(
        &app,
        "PUT",
        &context,
        Some(&other),
        json!({"aiContext": null}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(bad_other["errorKey"], "conversation.error.forbidden");

    for bad_ctx in [
        json!({"aiContext": null}),
        json!({"aiContext": []}),
        json!({"aiContext": "bad"}),
    ] {
        let (status, err) = call(&app, "PUT", &context, Some(&token), bad_ctx).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err["errorKey"], "conversation.error.invalidContext");
    }
    let (status, updated) = call(
        &app,
        "PUT",
        &context,
        Some(&token),
        json!({"aiContext": {"system": "Be concise"}}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["aiContext"]["system"], "Be concise");
    // Empty `{}` preserves existing aiContext.
    let (status, preserved) = call(&app, "PUT", &context, Some(&token), json!({})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(preserved["aiContext"]["system"], "Be concise");

    // Verify system prompt is forwarded to AI provider.
    let _ = sse(&app, &route, &token, json!({"message": "with system"})).await;
    assert_eq!(
        seen.lock().unwrap().last().unwrap(),
        &(Some("Be concise".to_owned()), None)
    );

    // 2. Unbonded RATE_LIMIT passes through (>20 requests with zero 429s).
    for index in 0..22 {
        let resp = raw(
            &app,
            "POST",
            &route,
            Some(&token),
            json!({"message": format!("burst-{index}")}),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert!(resp.headers().get("ratelimit-limit").is_none());
        let _ = events(resp).await;
    }

    // 3. Late-bonded RATE_LIMIT after router() construction is honored, and non-owner 403 runs BEFORE throttle.
    registry.bond(
        RATE_LIMIT,
        Arc::new(Memory::new(Options {
            limit: Limit {
                max: 1,
                ..Limit::default()
            },
            ..Options::default()
        })),
    );
    // Non-owner gets 403 and does not burn owner's quota.
    assert_eq!(
        call(
            &app,
            "POST",
            &route,
            Some(&other),
            json!({"message": "nope"})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let allowed = raw(
        &app,
        "POST",
        &route,
        Some(&token),
        json!({"message": "one"}),
    )
    .await;
    assert_eq!(allowed.status(), StatusCode::OK);
    assert_eq!(
        allowed
            .headers()
            .get("ratelimit-limit")
            .and_then(|v| v.to_str().ok()),
        Some("1")
    );
    let _ = events(allowed).await;
    let denied = raw(
        &app,
        "POST",
        &route,
        Some(&token),
        json!({"message": "two"}),
    )
    .await;
    assert_eq!(denied.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(denied.headers().get(header::RETRY_AFTER).is_some());

    // 4. Multi-named AI providers become ambiguous -> aiNotConfigured.
    registry.bond(
        RATE_LIMIT,
        Arc::new(Memory::new(Options {
            limit: Limit {
                max: 100,
                ..Limit::default()
            },
            ..Options::default()
        })),
    );
    AiClient::new(&registry)
        .set_named_provider(
            "secondary",
            Arc::new(UsageAi {
                label: "secondary",
                seen: seen.clone(),
            }),
        )
        .unwrap();
    let ambiguous = sse(&app, &route, &token, json!({"message": "ambiguous"})).await;
    assert_eq!(
        ambiguous[1]["errorKey"],
        "conversation.error.aiNotConfigured"
    );

    // 5. Non-UUID ?conversationId returns 204 for owner, 403 for non-owner.
    assert_eq!(
        call(
            &app,
            "DELETE",
            &format!("{route}?conversationId=not-a-uuid"),
            Some(&token),
            Value::Null
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        call(
            &app,
            "DELETE",
            &format!("{route}?conversationId=not-a-uuid"),
            Some(&other),
            Value::Null
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );

    // Wait briefly for spawned analytics tasks and verify Event::Usage produced conversation.ai_response.
    tokio::time::sleep(Duration::from_millis(50)).await;
    let events_logged = tracked.lock().unwrap();
    assert!(events_logged.iter().any(|(name, props)| {
        name == "conversation.ai_response"
            && props.as_ref().is_some_and(|p| {
                p.get("inputTokens") == Some(&json!(11))
                    && p.get("outputTokens") == Some(&json!(17))
                    && p.get("model").is_none()
            })
    }));
}
