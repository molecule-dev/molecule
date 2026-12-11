use std::{sync::Arc, time::Duration};

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{HeaderMap, Request, StatusCode, header},
};
use futures_util::{SinkExt, StreamExt};
use molecule_api::{
    bond::Registry,
    database::{Database, Parameter},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_message::{MESSAGE_READ, MESSAGE_SENT, MessageRoutes, MessageStore};
use molecule_api_realtime::{Provider, REALTIME, ws::Ws};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tokio::{
    net::{TcpListener, TcpStream},
    time::timeout,
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message as WebSocketMessage, client::IntoClientRequest},
};
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_messages_scope_threads_and_emit_authenticated_realtime_events() {
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    contract(database, "rust-message-sqlite").await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_messages_scope_threads_and_emit_authenticated_realtime_events() {
    let endpoint = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated messages database");
    assert!(
        endpoint
            .rsplit_once('/')
            .is_some_and(|(_, db)| db.starts_with("rust-"))
    );
    let database: Arc<dyn Database> = Arc::new(
        Postgres::open(&endpoint, FailureReporter::default())
            .await
            .unwrap(),
    );
    let prefix = format!("rust-message-{}", Uuid::new_v4().simple());
    let check = {
        let database = database.clone();
        let prefix = prefix.clone();
        tokio::spawn(async move { contract(database, &prefix).await }).await
    };
    let user_pattern = format!("{prefix}%");
    database.query(
        "DELETE FROM message_threads WHERE CAST(\"participantAId\" AS TEXT) IN (SELECT id FROM users WHERE username LIKE $1)
            OR CAST(\"participantBId\" AS TEXT) IN (SELECT id FROM users WHERE username LIKE $1)",
        &[Parameter::Text(&user_pattern)],
    ).await.unwrap();
    database
        .query(
            "DELETE FROM users WHERE username LIKE $1",
            &[Parameter::Text(&user_pattern)],
        )
        .await
        .unwrap();
    check.unwrap();
}

async fn contract(database: Arc<dyn Database>, prefix: &str) {
    let secret = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::new(database.clone(), &secret, AuthConfig::default())
        .await
        .unwrap();
    let registry = Arc::new(Registry::default());
    let ws = Arc::new(Ws::default());
    registry.bond(REALTIME, ws.clone());
    let store = MessageStore::open(database, registry.clone())
        .await
        .unwrap();
    let routes = MessageRoutes::new(store, auth.clone(), registry);
    ws.on_join_request(routes.thread_join_guard());
    let app = auth.router().merge(routes.router());
    let first = signup(&app, &format!("{prefix}-first")).await;
    let second = signup(&app, &format!("{prefix}-second")).await;
    let outsider = signup(&app, &format!("{prefix}-stranger")).await;

    request(&app, "GET", "/message-threads", None, Value::Null)
        .await
        .error(StatusCode::UNAUTHORIZED, "resource.error.unauthorized");
    for (body, error) in [
        (
            json!({}),
            "participantId: Invalid input: expected string, received undefined",
        ),
        (
            json!({"participantId":"rust-invalid"}),
            "Participant ID is invalid",
        ),
    ] {
        let response = request(&app, "POST", "/message-threads", Some(&first), body).await;
        assert_eq!(response.status, StatusCode::BAD_REQUEST);
        assert_eq!(
            response.body,
            json!({"error":error,"errorKey":"message.error.validationFailed"})
        );
    }
    request(
        &app,
        "POST",
        "/message-threads",
        Some(&first),
        json!({"participantId":first.id}),
    )
    .await
    .error(StatusCode::BAD_REQUEST, "message.error.selfThread");
    let (left, right) = tokio::join!(
        request(
            &app,
            "POST",
            "/message-threads",
            Some(&first),
            json!({"participantId":format!("uuid:{{{{{}}}}}", second.id)})
        ),
        request(
            &app,
            "POST",
            "/message-threads",
            Some(&second),
            json!({"participantId":first.id})
        ),
    );
    assert_eq!(left.status, StatusCode::CREATED);
    assert_eq!(right.status, StatusCode::CREATED);
    assert_eq!(left.body, right.body);
    let expected = [first.id.as_str(), second.id.as_str()];
    let mut sorted = expected;
    sorted.sort_unstable();
    assert_eq!(left.body["participantAId"], sorted[0]);
    assert_eq!(left.body["participantBId"], sorted[1]);
    let thread = left.body["id"].as_str().unwrap();
    let path = format!("/message-threads/{thread}");
    request(&app, "GET", &path, Some(&outsider), Value::Null)
        .await
        .error(StatusCode::FORBIDDEN, "message.error.notParticipant");
    let owned = request(&app, "GET", &path, Some(&first), Value::Null).await;
    assert_eq!(owned.status, StatusCode::OK);
    assert_eq!(owned.headers[header::CACHE_CONTROL], "no-store");

    let (mut stream, server) = joined_realtime(ws.clone(), thread, &first, &outsider).await;
    let messages = format!("{path}/messages");
    let invalid = request(
        &app,
        "POST",
        &messages,
        Some(&first),
        json!({"body":"", "attachments":[null,{"url":"bad-url","mime":""}]}),
    )
    .await;
    assert_eq!(invalid.status, StatusCode::BAD_REQUEST);
    assert_eq!(
        invalid.body,
        json!({
            "error":"body: Too small: expected string to have >=1 characters, attachments.0: Invalid input: expected object, received null, attachments.1.url: Invalid URL, attachments.1.mime: Too small: expected string to have >=1 characters",
            "errorKey":"message.error.validationFailed"
        })
    );
    request(
        &app,
        "POST",
        &messages,
        Some(&first),
        json!({"body":"rust unsupported transport", "attachments":[{"url":"ftp://example.test/rust-file","mime":"text/plain"}]}),
    )
    .await
    .error(StatusCode::BAD_REQUEST, "message.error.validationFailed");
    request(
        &app,
        "POST",
        &messages,
        Some(&outsider),
        json!({"body":"rust denied"}),
    )
    .await
    .error(StatusCode::FORBIDDEN, "message.error.notParticipant");
    let (one, two) = tokio::join!(
        request(
            &app,
            "POST",
            &messages,
            Some(&first),
            json!({
                "body":"rust first example","attachments":[{"url":"https://example.test/rust-asset","mime":"text/plain"}]
            })
        ),
        request(
            &app,
            "POST",
            &messages,
            Some(&first),
            json!({"body":"rust second example"})
        ),
    );
    assert_eq!(one.status, StatusCode::CREATED);
    assert_eq!(two.status, StatusCode::CREATED);
    let mut announced = Vec::new();
    for _ in 0..2 {
        let packet = frame(&mut stream).await;
        assert_eq!(packet["event"], "message:sent");
        announced.push(packet["data"]["id"].as_str().unwrap().to_owned());
    }
    assert!(announced.contains(&one.body["id"].as_str().unwrap().to_owned()));
    assert!(announced.contains(&two.body["id"].as_str().unwrap().to_owned()));

    for (query, count, limit) in [
        ("before=2099-01-01", 2, 50),
        ("before=bad&before=ignored", 2, 50),
        ("limit=1row&limit=20", 1, 1),
    ] {
        let page = request(
            &app,
            "GET",
            &format!("{messages}?{query}"),
            Some(&first),
            Value::Null,
        )
        .await;
        assert_eq!(page.status, StatusCode::OK);
        assert_eq!(page.body["limit"], limit);
        assert_eq!(page.body["data"].as_array().unwrap().len(), count);
    }
    let malformed = format!("{messages}?before=not-a-date");
    let invalid = request(&app, "GET", &malformed, Some(&first), Value::Null).await;
    assert_eq!(invalid.status, StatusCode::BAD_REQUEST);
    assert_eq!(
        invalid.body,
        json!({"error":"Invalid message timestamp","errorKey":"message.error.validationFailed"})
    );
    request(&app, "GET", &malformed, Some(&outsider), Value::Null)
        .await
        .error(StatusCode::FORBIDDEN, "message.error.notParticipant");
    let boundary = request(
        &app,
        "GET",
        "/message-threads?offset=999999999999999999999&offset=0",
        Some(&first),
        Value::Null,
    )
    .await;
    assert_eq!(boundary.status, StatusCode::OK);
    assert_eq!(boundary.body["offset"], i32::MAX);
    assert_eq!(boundary.body["data"], json!([]));

    let unread = "/message-threads/unread-count";
    assert_eq!(
        request(&app, "GET", unread, Some(&first), Value::Null)
            .await
            .body["unreadCount"],
        0
    );
    assert_eq!(
        request(&app, "GET", unread, Some(&second), Value::Null)
            .await
            .body["unreadCount"],
        2
    );
    assert_eq!(
        request(
            &app,
            "POST",
            &format!("{path}/read"),
            Some(&second),
            Value::Null
        )
        .await
        .status,
        StatusCode::NO_CONTENT
    );
    let read = frame(&mut stream).await;
    assert_eq!(read["event"], "message:read");
    assert_eq!(read["data"]["readerId"], second.id);
    assert_eq!(read["data"]["threadId"], thread);
    assert_eq!(
        request(&app, "GET", unread, Some(&second), Value::Null)
            .await
            .body["unreadCount"],
        0
    );
    verify_edit_delete(&app, &first, &second, &outsider, &messages, &one.body).await;
    ws.close().await;
    server.abort();
}

async fn verify_edit_delete(
    app: &Router,
    first: &Actor,
    second: &Actor,
    outsider: &Actor,
    route: &str,
    one: &Value,
) {
    let msg = format!("/message-threads/messages/{}", one["id"].as_str().unwrap());
    let invalid = request(app, "PATCH", &msg, Some(first), json!({"body":"\u{feff}"})).await;
    assert_eq!(invalid.status, StatusCode::BAD_REQUEST);
    assert_eq!(
        invalid.body,
        json!({"error":"body: Message body must be non-empty","errorKey":"message.error.validationFailed"})
    );
    request(
        app,
        "PATCH",
        &msg,
        Some(second),
        json!({"body":"rust denied"}),
    )
    .await
    .error(StatusCode::NOT_FOUND, "message.error.messageNotFound");
    request(app, "DELETE", &msg, Some(outsider), Value::Null)
        .await
        .error(StatusCode::NOT_FOUND, "message.error.messageNotFound");
    let edited = request(
        app,
        "PATCH",
        &msg,
        Some(first),
        json!({"body":"rust edited"}),
    )
    .await;
    assert_eq!(edited.status, StatusCode::OK);
    assert_eq!(edited.body["body"], "rust edited");
    assert!(edited.body["editedAt"].is_string());
    assert_eq!(
        request(app, "DELETE", &msg, Some(first), Value::Null)
            .await
            .status,
        StatusCode::NO_CONTENT
    );
    let page = request(app, "GET", route, Some(second), Value::Null).await;
    let data = page.body["data"].as_array().unwrap();
    assert_eq!(data.len(), 2);
    let deleted = data.iter().find(|item| item["id"] == one["id"]).unwrap();
    assert_eq!(deleted["body"], "");
    assert_eq!(deleted["attachments"], json!([]));
    assert!(deleted["deletedAt"].is_string());
    request(app, "GET", route, Some(outsider), Value::Null)
        .await
        .error(StatusCode::FORBIDDEN, "message.error.notParticipant");
    request(
        app,
        "PATCH",
        &msg,
        Some(first),
        json!({"body":"rust refused"}),
    )
    .await
    .error(StatusCode::NOT_FOUND, "message.error.messageNotFound");
    let past = format!("{route}?before=1970-01-01T00:00:00Z&limit=999");
    assert_eq!(
        request(app, "GET", &past, Some(second), Value::Null)
            .await
            .body,
        json!({"data":[],"limit":200})
    );
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn joined_realtime(
    ws: Arc<Ws>,
    thread: &str,
    first: &Actor,
    outsider: &Actor,
) -> (Socket, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("ws://{}/rust-message-ws", listener.local_addr().unwrap());
    let router = ws.router("/rust-message-ws");
    let server = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    let room = format!("thread:{thread}");
    let mut stranger = connect(&endpoint, outsider, &room).await;
    let denied = frame(&mut stranger).await;
    assert_eq!(denied["event"], "molecule:join-denied");
    assert_eq!(denied["data"]["reason"], "denied");
    stranger.close(None).await.unwrap();
    let mut first = connect(&endpoint, first, &room).await;
    assert_eq!(frame(&mut first).await["event"], "molecule:joined");
    assert_eq!(frame(&mut first).await["event"], "molecule:presence");
    (first, server)
}

async fn connect(endpoint: &str, actor: &Actor, room: &str) -> Socket {
    let mut request = endpoint.into_client_request().unwrap();
    request.headers_mut().insert(
        header::AUTHORIZATION,
        format!("Bearer {}", actor.token).parse().unwrap(),
    );
    let mut socket = connect_async(request).await.unwrap().0;
    socket
        .send(WebSocketMessage::Text(
            json!({
                "event":"molecule:join","data":{"room":room}
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    socket
}

async fn frame(socket: &mut Socket) -> Value {
    let incoming = timeout(Duration::from_secs(3), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    serde_json::from_str(incoming.to_text().unwrap()).unwrap()
}

struct Actor {
    id: String,
    token: String,
}

async fn signup(app: &Router, username: &str) -> Actor {
    let reply=request(app,"POST","/users",None,json!({
        "username":username,"email":format!("{username}@example.test"),"password":Uuid::new_v4().to_string(),
    })).await;
    assert_eq!(reply.status, StatusCode::CREATED);
    Actor {
        id: reply.body["user"]["id"].as_str().unwrap().to_owned(),
        token: reply.body["accessToken"].as_str().unwrap().to_owned(),
    }
}

struct Reply {
    status: StatusCode,
    headers: HeaderMap,
    body: Value,
}

impl Reply {
    #[track_caller]
    fn error(&self, status: StatusCode, key: &str) {
        assert_eq!(self.status, status, "public key: {}", self.body["errorKey"]);
        assert_eq!(self.body["errorKey"], key);
    }
}

async fn request(
    app: &Router,
    method: &str,
    path: &str,
    actor: Option<&Actor>,
    payload: Value,
) -> Reply {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(actor) = actor {
        request = request.header(header::AUTHORIZATION, format!("Bearer {}", actor.token));
    }
    let body = if payload.is_null() {
        Body::empty()
    } else {
        Body::from(payload.to_string())
    };
    let response = app
        .clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let (head, body) = response.into_parts();
    let body = to_bytes(body, 256 * 1024).await.unwrap();
    let body = if body.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&body).unwrap()
    };
    Reply {
        status: head.status,
        headers: head.headers,
        body,
    }
}

#[tokio::test]
async fn message_parity_error_copy_cursors_limits_corrupt_attachments_and_count() {
    assert_eq!(MESSAGE_SENT, "message:sent");
    assert_eq!(MESSAGE_READ, "message:read");

    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let secret = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::new(database.clone(), &secret, AuthConfig::default())
        .await
        .unwrap();
    let registry = Arc::new(Registry::default());
    let store = MessageStore::open(database.clone(), registry.clone())
        .await
        .unwrap();
    let routes = MessageRoutes::new(store.clone(), auth.clone(), registry);
    let app = auth.router().merge(routes.router());

    let alice = signup(&app, "msg-alice").await;
    let bob = signup(&app, "msg-bob").await;
    let carol = signup(&app, "msg-carol").await;

    // Verbatim TS error messages: selfThread and edit messageNotFound.
    let self_thread = request(
        &app,
        "POST",
        "/message-threads",
        Some(&alice),
        json!({"participantId": alice.id}),
    )
    .await;
    assert_eq!(self_thread.status, StatusCode::BAD_REQUEST);
    assert_eq!(
        self_thread.body["error"],
        "Cannot start a thread with yourself"
    );

    let missing_edit = request(
        &app,
        "PATCH",
        &format!("/message-threads/messages/{}", Uuid::new_v4()),
        Some(&alice),
        json!({"body": "nope"}),
    )
    .await;
    assert_eq!(missing_edit.status, StatusCode::NOT_FOUND);
    assert_eq!(
        missing_edit.body["error"],
        "Message not found or not editable"
    );

    // Unsupported Media Type (415) is preserved instead of flattened to 400.
    let req_415 = Request::builder()
        .method("POST")
        .uri("/message-threads")
        .header(header::AUTHORIZATION, format!("Bearer {}", alice.token))
        .header(header::CONTENT_TYPE, "text/plain")
        .body(Body::from("not json"))
        .unwrap();
    let resp_415 = app.clone().oneshot(req_415).await.unwrap();
    assert_eq!(resp_415.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

    // Create two threads: one with a message, one without -> NULLS LAST ordering.
    let thread_empty = request(
        &app,
        "POST",
        "/message-threads",
        Some(&alice),
        json!({"participantId": carol.id}),
    )
    .await;
    assert_eq!(thread_empty.status, StatusCode::CREATED);
    let thread_active = request(
        &app,
        "POST",
        "/message-threads",
        Some(&alice),
        json!({"participantId": bob.id}),
    )
    .await;
    assert_eq!(thread_active.status, StatusCode::CREATED);
    let active_id: Uuid = thread_active.body["id"].as_str().unwrap().parse().unwrap();

    // >20 attachments reports BOTH the length limit AND per-item issues!
    let mut too_many: Vec<Value> = (0..21)
        .map(|_| json!({"url": "https://example.test/ok.png", "mime": "image/png"}))
        .collect();
    too_many[20] = json!({"url": "ftp://bad.example/x", "mime": ""});
    let over = request(
        &app,
        "POST",
        &format!("/message-threads/{active_id}/messages"),
        Some(&alice),
        json!({"body": "hi", "attachments": too_many}),
    )
    .await;
    assert_eq!(over.status, StatusCode::BAD_REQUEST);
    let err_text = over.body["error"].as_str().unwrap();
    assert!(err_text.contains("<=20 items"));
    assert!(err_text.contains("attachments.20.url"));

    // Send a message and verify count_messages, thread ordering, double-delete 404, and broad ?before= cursors.
    let sent = request(
        &app,
        "POST",
        &format!("/message-threads/{active_id}/messages"),
        Some(&alice),
        json!({"body": "hello bob"}),
    )
    .await;
    assert_eq!(sent.status, StatusCode::CREATED);
    let msg_id = sent.body["id"].as_str().unwrap();

    let alice_uuid: Uuid = alice.id.parse().unwrap();
    assert_eq!(
        store.count_messages(active_id, alice_uuid).await.unwrap(),
        1
    );

    let list_threads = request(&app, "GET", "/message-threads", Some(&alice), Value::Null).await;
    assert_eq!(list_threads.status, StatusCode::OK);
    let listed = list_threads.body["data"].as_array().unwrap();
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0]["id"], active_id.to_string());
    assert_eq!(listed[1]["id"], thread_empty.body["id"]);

    // Broadened ?before= cursor formats: YYYY, YYYY-MM, timezone-less ISO, RFC 2822.
    for cursor in [
        "2099",
        "2099-05",
        "2099-05-01T12:00:00",
        "Thu, 01 Jan 2099 00:00:00 GMT",
    ] {
        let encoded = cursor.replace(' ', "%20").replace(',', "%2C");
        let resp = request(
            &app,
            "GET",
            &format!("/message-threads/{active_id}/messages?before={encoded}"),
            Some(&alice),
            Value::Null,
        )
        .await;
        assert_eq!(resp.status, StatusCode::OK, "cursor {cursor}");
        assert_eq!(resp.body["data"].as_array().unwrap().len(), 1);
    }

    // Corrupt attachments column in DB degrades gracefully to [] instead of 500.
    database
        .query(
            "UPDATE messages SET attachments = '{corrupt' WHERE id = $1",
            &[Parameter::Text(msg_id)],
        )
        .await
        .unwrap();
    let recovered = request(
        &app,
        "GET",
        &format!("/message-threads/{active_id}/messages"),
        Some(&alice),
        Value::Null,
    )
    .await;
    assert_eq!(recovered.status, StatusCode::OK);
    assert_eq!(recovered.body["data"][0]["attachments"], json!([]));

    // Double delete returns 404 on the second delete.
    let del1 = request(
        &app,
        "DELETE",
        &format!("/message-threads/messages/{msg_id}"),
        Some(&alice),
        Value::Null,
    )
    .await;
    assert_eq!(del1.status, StatusCode::NO_CONTENT);
    let del2 = request(
        &app,
        "DELETE",
        &format!("/message-threads/messages/{msg_id}"),
        Some(&alice),
        Value::Null,
    )
    .await;
    del2.error(StatusCode::NOT_FOUND, "message.error.messageNotFound");
}
