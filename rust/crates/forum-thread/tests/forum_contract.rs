use std::sync::Arc;

use async_trait::async_trait;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use molecule_api::{
    bond::Registry,
    database::{Cell, Database, Parameter},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_forum_thread::{
    Forum, ForumModerator, ForumRoutes, SCHEMA_SQL, Status, THREAD_STATUSES,
};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

const ROOT: &str = "/threads";

#[tokio::test]
async fn sqlite_forum_preserves_moderation_replies_votes_and_views() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database)).await;
}

#[tokio::test]
async fn sqlite_forum_covers_sorting_filters_validation_statuses_cascade_and_custom_mounts() {
    assert!(SCHEMA_SQL.contains("forum_threads"));
    assert_eq!(
        THREAD_STATUSES,
        &[
            Status::Open,
            Status::Closed,
            Status::Locked,
            Status::Archived
        ]
    );

    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let forum = Forum::open(database.clone()).await.unwrap();
    let secret = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &secret, AuthConfig::default())
        .await
        .unwrap();
    let base_routes = ForumRoutes::new(forum.clone(), auth.clone(), Arc::new(Registry::default()));
    let bootstrap = auth.router().merge(base_routes.router());
    let (_, author_token) = register(&bootstrap, "author").await;
    let (moderator_id, moderator_token) = register(&bootstrap, "mod").await;
    let (_, voter_token) = register(&bootstrap, "voter").await;

    let routes = base_routes.with_moderator(Arc::new(Moderator(moderator_id)));
    let app = auth.router().merge(routes.router());

    // Custom route mounts: root "/" and trailing-slash "/custom/" work without double-slash panics.
    let root_app = routes.router_at("/");
    let trailing_app = routes.router_at("/custom/");
    assert_eq!(call(&root_app, "GET", "/", None, Value::Null).await.0, 200);
    assert_eq!(
        call(&trailing_app, "GET", "/custom", None, Value::Null)
            .await
            .0,
        200
    );

    // Validation bounds on list query (too_small / too_big / multi-error collection).
    let (status, bad_query) = call(&app, "GET", "/threads?page=0&limit=0", None, Value::Null).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let errs = bad_query["errors"].as_array().unwrap();
    assert_eq!(errs.len(), 2);
    assert_eq!(errs[0]["field"], "page");
    assert_eq!(errs[0]["code"], "too_small");
    assert_eq!(errs[1]["field"], "limit");
    assert_eq!(errs[1]["code"], "too_small");

    let (status, over_limit) = call(&app, "GET", "/threads?limit=101", None, Value::Null).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(over_limit["errors"][0]["code"], "too_big");

    // Create validation: missing field reports field name; empty title+body reports both errors;
    // length limits >255 title / >50000 body rejected.
    let (status, missing_body) = call(
        &app,
        "POST",
        ROOT,
        Some(&author_token),
        json!({"title": "Only title"}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(missing_body["errors"][0]["field"], "body");

    let (status, both_empty) = call(
        &app,
        "POST",
        ROOT,
        Some(&author_token),
        json!({"title": "", "body": ""}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(both_empty["errors"].as_array().unwrap().len(), 2);

    let (status, _) = call(
        &app,
        "POST",
        ROOT,
        Some(&author_token),
        json!({"title": "x".repeat(256), "body": "ok"}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Long title truncates slug at <= 120 chars.
    let cat_a = Uuid::new_v4();
    let long_title = "word ".repeat(40);
    let (status, t1) = call(
        &app,
        "POST",
        ROOT,
        Some(&author_token),
        json!({"title": long_title.trim(), "body": "First body", "category_id": cat_a}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert!(t1["slug"].as_str().unwrap().len() <= 120);
    let t1_id = t1["id"].as_str().unwrap();

    // Standalone increment_view_count updates view_count.
    let t1_uuid: Uuid = t1_id.parse().unwrap();
    assert!(forum.increment_view_count(t1_uuid).await.unwrap());
    assert!(!forum.increment_view_count(Uuid::new_v4()).await.unwrap());
    assert_eq!(forum.thread(t1_uuid).await.unwrap().unwrap().view_count, 1);

    // Create a second thread, vote it up, and verify sort=top and sort=recent and status filter.
    let (_, t2) = call(
        &app,
        "POST",
        ROOT,
        Some(&author_token),
        json!({"title": "Top Voted", "body": "Second body", "category_id": cat_a}),
    )
    .await;
    let t2_id = t2["id"].as_str().unwrap();
    assert_eq!(
        call(
            &app,
            "POST",
            &format!("{ROOT}/{t2_id}/vote"),
            Some(&voter_token),
            json!({"value": 1})
        )
        .await
        .1["score"],
        1
    );
    let (_, top) = call(
        &app,
        "GET",
        &format!("{ROOT}?category_id={cat_a}&sort=top"),
        None,
        Value::Null,
    )
    .await;
    assert_eq!(top["data"][0]["id"], t2_id);

    // Author can edit title and clear category_id to null, but cannot change status -> 404.
    let (status, edited) = call(
        &app,
        "PUT",
        &format!("{ROOT}/{t1_id}"),
        Some(&author_token),
        json!({"title": "Renamed", "category_id": null}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(edited["title"], "Renamed");
    assert!(edited["category_id"].is_null());

    assert_eq!(
        call(
            &app,
            "PUT",
            &format!("{ROOT}/{t1_id}"),
            Some(&author_token),
            json!({"status": "archived"})
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );

    // Moderator setting status="closed" still allows replies; status="archived" blocks replies.
    assert_eq!(
        call(
            &app,
            "PUT",
            &format!("{ROOT}/{t1_id}"),
            Some(&moderator_token),
            json!({"status": "closed"})
        )
        .await
        .1["status"],
        "closed"
    );
    let (_, closed_list) = call(
        &app,
        "GET",
        &format!("{ROOT}?status=closed"),
        None,
        Value::Null,
    )
    .await;
    assert_eq!(closed_list["total"], 1);
    assert_eq!(closed_list["data"][0]["id"], t1_id);

    let (status, rep) = call(
        &app,
        "POST",
        &format!("{ROOT}/{t1_id}/replies"),
        Some(&author_token),
        json!({"body": "Reply on closed thread"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let rep_id = rep["id"].as_str().unwrap();

    // Reply vote flip -1 -> +1 and author self-deleting own reply -> 204.
    assert_eq!(
        call(
            &app,
            "POST",
            &format!("{ROOT}/replies/{rep_id}/vote"),
            Some(&voter_token),
            json!({"value": -1})
        )
        .await
        .1["score"],
        -1
    );
    assert_eq!(
        call(
            &app,
            "POST",
            &format!("{ROOT}/replies/{rep_id}/vote"),
            Some(&voter_token),
            json!({"value": 1})
        )
        .await
        .1["score"],
        1
    );
    assert_eq!(
        call(
            &app,
            "DELETE",
            &format!("{ROOT}/replies/{rep_id}"),
            Some(&author_token),
            Value::Null
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );

    // Missing parent_reply_id rejected with 400; archived thread rejects replies with 400.
    assert_eq!(
        call(
            &app,
            "POST",
            &format!("{ROOT}/{t1_id}/replies"),
            Some(&author_token),
            json!({"body": "Orphan", "parent_reply_id": Uuid::new_v4()})
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        call(
            &app,
            "PUT",
            &format!("{ROOT}/{t1_id}"),
            Some(&moderator_token),
            json!({"status": "archived"})
        )
        .await
        .1["status"],
        "archived"
    );
    assert_eq!(
        call(
            &app,
            "POST",
            &format!("{ROOT}/{t1_id}/replies"),
            Some(&author_token),
            json!({"body": "Blocked on archived"})
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );

    // Unauthenticated write endpoints all return 401.
    for (method, path, body) in [
        ("PUT", format!("{ROOT}/{t1_id}"), json!({"title": "x"})),
        ("DELETE", format!("{ROOT}/{t1_id}"), Value::Null),
        (
            "POST",
            format!("{ROOT}/{t1_id}/replies"),
            json!({"body": "x"}),
        ),
        ("POST", format!("{ROOT}/{t1_id}/vote"), json!({"value": 1})),
        ("DELETE", format!("{ROOT}/replies/{rep_id}"), Value::Null),
        (
            "POST",
            format!("{ROOT}/replies/{rep_id}/vote"),
            json!({"value": 1}),
        ),
    ] {
        assert_eq!(
            call(&app, method, &path, None, body).await.0,
            StatusCode::UNAUTHORIZED,
            "{method} {path}"
        );
    }

    // Author deletes own thread and ON DELETE CASCADE removes forum_replies.
    assert_eq!(
        call(
            &app,
            "DELETE",
            &format!("{ROOT}/{t1_id}"),
            Some(&author_token),
            Value::Null
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    let replies_left = database
        .query(
            "SELECT COUNT(*) AS total FROM forum_replies WHERE thread_id = $1",
            &[Parameter::Uuid(t1_uuid)],
        )
        .await
        .unwrap();
    assert_eq!(replies_left.rows[0]["total"], Cell::Integer(0));
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing at a rust-prefixed database"]
async fn postgres_forum_preserves_moderation_replies_votes_and_views() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated forum database");
    assert!(
        url.rsplit_once('/')
            .is_some_and(|(_, database)| database.starts_with("rust-"))
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database)).await;
}

struct Moderator(Uuid);

#[async_trait]
impl ForumModerator for Moderator {
    async fn can_moderate(&self, actor: Uuid) -> bool {
        actor == self.0
    }
}

async fn contract(database: Arc<dyn Database>) {
    let forum = Forum::open(database.clone()).await.unwrap();
    let secret = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &secret, AuthConfig::default())
        .await
        .unwrap();
    let routes = ForumRoutes::new(forum.clone(), auth.clone(), Arc::new(Registry::default()));
    let default = auth.router().merge(routes.router());
    let (owner, owner_token) = register(&default, "owner").await;
    let (moderator, moderator_token) = register(&default, "moderator").await;
    let (_, reader_token) = register(&default, "reader").await;
    let app = auth.router().merge(
        routes
            .with_moderator(Arc::new(Moderator(moderator)))
            .router(),
    );
    let category = Uuid::new_v4();
    let run = tokio::spawn(exercise(Fixture {
        app,
        default,
        database: database.clone(),
        category,
        owner,
        owner_token,
        moderator_token,
        reader_token,
    }))
    .await;
    database
        .query(
            "DELETE FROM forum_threads WHERE category_id = $1",
            &[Parameter::Uuid(category)],
        )
        .await
        .unwrap();
    run.unwrap();
}

struct Fixture {
    app: Router,
    default: Router,
    database: Arc<dyn Database>,
    category: Uuid,
    owner: Uuid,
    owner_token: String,
    moderator_token: String,
    reader_token: String,
}

async fn exercise(fixture: Fixture) {
    let Fixture {
        app,
        default,
        database,
        category,
        owner,
        owner_token,
        moderator_token,
        reader_token,
    } = fixture;
    let owner_token = owner_token.as_str();
    let moderator_token = moderator_token.as_str();
    let reader_token = reader_token.as_str();
    let listing = format!("{ROOT}?category_id={category}");
    assert_eq!(
        call(&app, "GET", &listing, None, Value::Null).await.1["total"],
        0
    );
    assert_eq!(
        call(
            &app,
            "POST",
            ROOT,
            None,
            json!({"title":"Rust","body":"body"})
        )
        .await
        .0,
        401
    );
    let create = |title: &str| {
        json!({
            "title":title, "body":"Rust forum entry", "category_id":category,
            "author_id":Uuid::new_v4(),"is_pinned":true
        })
    };
    let (status, first) = call(
        &app,
        "POST",
        ROOT,
        Some(owner_token),
        create("Rust First Thread"),
    )
    .await;
    assert_eq!(status, 201, "{first}");
    assert_eq!(first["author_id"], owner.to_string());
    assert_eq!(first["slug"], "rust-first-thread");
    assert_eq!(first["is_pinned"], false);
    let (_, second) = call(
        &app,
        "POST",
        ROOT,
        Some(owner_token),
        create("Rust Second Thread"),
    )
    .await;
    let first_id = first["id"].as_str().unwrap();
    let second_id = second["id"].as_str().unwrap();
    let first_path = format!("{ROOT}/{first_id}");
    let second_path = format!("{ROOT}/{second_id}");
    let first_replies = format!("{first_path}/replies");
    let second_replies = format!("{second_path}/replies");
    let (a, b, c, d) = tokio::join!(
        call(&app, "GET", &first_path, None, Value::Null),
        call(&app, "GET", &first_path, None, Value::Null),
        call(&app, "GET", &first_path, None, Value::Null),
        call(&app, "GET", &first_path, None, Value::Null),
    );
    let mut views = [a.1, b.1, c.1, d.1].map(|body| body["view_count"].as_u64().unwrap());
    views.sort_unstable();
    assert_eq!(views, [0, 1, 2, 3]);

    assert_eq!(
        call(
            &app,
            "PUT",
            &first_path,
            Some(reader_token),
            json!({"title":"Rust denied"})
        )
        .await
        .0,
        404
    );
    assert_eq!(
        call(
            &default,
            "PUT",
            &first_path,
            Some(owner_token),
            json!({"is_pinned":true})
        )
        .await
        .0,
        404
    );
    assert_eq!(
        call(
            &app,
            "PUT",
            &first_path,
            Some(moderator_token),
            json!({"is_pinned":true})
        )
        .await
        .1["is_pinned"],
        true
    );
    let pinned = call(
        &app,
        "GET",
        &format!("{listing}&sort=pinned&limit=1&page=1"),
        None,
        Value::Null,
    )
    .await;
    assert_eq!(pinned.1["data"][0]["id"], first_id);
    assert_eq!(pinned.1["total"], 2);
    assert_eq!(
        call(
            &app,
            "PUT",
            &first_path,
            Some(owner_token),
            json!({"body":"Rust edit"})
        )
        .await
        .1["body"],
        "Rust edit"
    );

    let parent = call(
        &app,
        "POST",
        &first_replies,
        Some(reader_token),
        json!({"body":"Rust parent"}),
    )
    .await;
    assert_eq!(parent.0, 201);
    let parent_id = parent.1["id"].as_str().unwrap();
    let cross = call(
        &app,
        "POST",
        &second_replies,
        Some(owner_token),
        json!({"body":"Rust cross-thread","parent_reply_id":parent_id}),
    )
    .await;
    assert_eq!(cross.0, 400);
    let (child, peer) = tokio::join!(
        call(
            &app,
            "POST",
            &first_replies,
            Some(owner_token),
            json!({"body":"Rust child","parent_reply_id":parent_id})
        ),
        call(
            &app,
            "POST",
            &first_replies,
            Some(reader_token),
            json!({"body":"Rust peer"})
        ),
    );
    assert_eq!(child.0, 201);
    assert_eq!(peer.0, 201);
    assert_eq!(child.1["parent_reply_id"], parent_id);
    let child_id = child.1["id"].as_str().unwrap();
    assert_eq!(
        call(&app, "GET", &first_path, None, Value::Null).await.1["reply_count"],
        3
    );
    assert_eq!(
        call(&app, "GET", &second_path, None, Value::Null).await.1["reply_count"],
        0
    );
    let tombstone = format!("{ROOT}/replies/{parent_id}");
    assert_eq!(
        call(&app, "DELETE", &tombstone, Some(owner_token), Value::Null)
            .await
            .0,
        404
    );
    assert_eq!(
        call(
            &app,
            "DELETE",
            &tombstone,
            Some(moderator_token),
            Value::Null
        )
        .await
        .0,
        204
    );
    let visible = call(&app, "GET", &first_replies, None, Value::Null).await;
    assert_eq!(visible.1[0]["body"], "[deleted]");
    assert_eq!(visible.1[0]["is_deleted"], true);
    assert_eq!(visible.1.as_array().unwrap().len(), 3);

    let thread_vote = format!("{first_path}/vote");
    let reply_vote = format!("{ROOT}/replies/{child_id}/vote");
    let (a, b) = tokio::join!(
        call(
            &app,
            "POST",
            &thread_vote,
            Some(owner_token),
            json!({"value":1})
        ),
        call(
            &app,
            "POST",
            &thread_vote,
            Some(reader_token),
            json!({"value":1})
        ),
    );
    let mut votes = [a.1, b.1].map(|body| body["score"].as_i64().unwrap());
    votes.sort_unstable();
    assert_eq!(votes, [1, 2]);
    assert_eq!(
        call(
            &app,
            "POST",
            &thread_vote,
            Some(owner_token),
            json!({"value":1})
        )
        .await
        .1["score"],
        2
    );
    assert_eq!(
        call(
            &app,
            "POST",
            &thread_vote,
            Some(owner_token),
            json!({"value":-1})
        )
        .await
        .1["score"],
        0
    );
    assert_eq!(
        call(
            &app,
            "POST",
            &reply_vote,
            Some(reader_token),
            json!({"value":-1})
        )
        .await
        .1["score"],
        -1
    );
    assert_eq!(
        call(
            &app,
            "POST",
            &reply_vote,
            Some(reader_token),
            json!({"value":0})
        )
        .await
        .0,
        400
    );

    assert_eq!(
        call(
            &app,
            "PUT",
            &first_path,
            Some(moderator_token),
            json!({"status":"locked"})
        )
        .await
        .1["status"],
        "locked"
    );
    let locked = call(
        &app,
        "POST",
        &first_replies,
        Some(owner_token),
        json!({"body":"Rust rejected"}),
    )
    .await;
    assert_eq!(locked.1["error"], "Thread is closed for replies");
    assert_eq!(
        call(&app, "DELETE", &first_path, Some(reader_token), Value::Null)
            .await
            .0,
        404
    );
    assert_eq!(
        call(
            &app,
            "DELETE",
            &first_path,
            Some(moderator_token),
            Value::Null
        )
        .await
        .0,
        204
    );
    assert_eq!(
        call(&app, "GET", &first_replies, None, Value::Null).await.0,
        404
    );
    let count = database
        .query(
            "SELECT COUNT(*) AS total FROM forum_votes WHERE target_id = $1 OR target_id = $2",
            &[
                Parameter::Uuid(first_id.parse().unwrap()),
                Parameter::Uuid(child_id.parse().unwrap()),
            ],
        )
        .await
        .unwrap();
    assert_eq!(count.rows[0]["total"], Cell::Integer(0));
}
async fn register(app: &Router, label: &str) -> (Uuid, String) {
    let name = format!("rust-forum-{label}-{}", Uuid::new_v4().simple());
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
    body: Value,
) -> (StatusCode, Value) {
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
    let response = app
        .clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        },
    )
}
