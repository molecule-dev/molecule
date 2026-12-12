use std::num::NonZeroU32;
use std::sync::Arc;

use async_trait::async_trait;
use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use chrono::Utc;
use molecule_api::bond::Registry;
use molecule_api::data_store::DataStore;
use molecule_api::database::migration::Migrator;
use molecule_api::database::{Database, DatabaseError, Parameter, SqlDialect};
use molecule_api::rate_limit::{Limit, Options as LimitOptions, RATE_LIMIT};
use molecule_api::resource::{PARENT_ACCESS, ParentAction, ParentContext, ParentPolicy};
use molecule_api_article::{ArticlesStore, Dialect as ArticleDialect};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_comment::{
    Author, CommentError, CommentParents, CommentResource, Comments, Target,
    parent_cleanup_migrations,
};
use molecule_api_rate_limit::Memory;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

struct Parent {
    id: String,
    member: Uuid,
    moderator: Uuid,
}

#[async_trait]
impl ParentPolicy for Parent {
    async fn allows(
        &self,
        parent: ParentContext<'_>,
        _: &DataStore<'_>,
    ) -> Result<bool, DatabaseError> {
        if parent.resource_id != self.id {
            return Ok(false);
        }
        Ok(match parent.action {
            ParentAction::Read => {
                matches!(parent.viewer, Some(id) if id == self.member || id == self.moderator)
            }
            ParentAction::Create => parent.viewer == Some(self.member) || parent.viewer.is_none(),
            ParentAction::Moderate => parent.viewer == Some(self.moderator),
        })
    }
}

async fn request(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let reply = app
        .clone()
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let (meta, body) = reply.into_parts();
    let bytes = to_bytes(body, 1024 * 1024).await.unwrap();
    (
        meta.status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn account(app: &Router) -> (Uuid, String, String) {
    let username = format!("rust-{}", Uuid::new_v4());
    let (status, body) = request(
        app,
        "POST",
        "/users",
        None,
        json!({
            "username": username, "email": format!("{username}@example.com"),
            "name": "Rust comment author", "password": Uuid::new_v4().to_string(),
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (
        Uuid::parse_str(body["user"]["id"].as_str().unwrap()).unwrap(),
        body["accessToken"].as_str().unwrap().to_owned(),
        username,
    )
}

fn id(comment: &Value) -> Uuid {
    Uuid::parse_str(comment["id"].as_str().unwrap()).unwrap()
}

async fn comment_contract(database: Arc<impl Database + Migrator + 'static>) {
    let key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let registry = Arc::new(Registry::default());
    let resource = CommentResource::new(database.clone(), auth.clone(), registry.clone())
        .await
        .unwrap();
    let app = auth.router().merge(resource.router());
    let scaffold = resource.scaffold_router();
    let (member, member_token, username) = account(&app).await;
    let (moderator, moderator_token, _) = account(&app).await;
    let (stranger, stranger_token, _) = account(&app).await;
    let member_token = Some(member_token.as_str());
    let moderator_token = Some(moderator_token.as_str());
    let stranger_token = Some(stranger_token.as_str());
    let parent = format!("rust-{}", Uuid::new_v4());
    let path = format!("/project/{parent}/comments");
    let count_path = format!("{path}/count");
    let create = json!({"body":"  Rust comment  ","authorName":"rust-spoof"});

    assert_eq!(
        request(&app, "POST", &path, None, create.clone()).await.0,
        StatusCode::UNAUTHORIZED
    );
    let validation = request(
        &app,
        "POST",
        &path,
        member_token,
        json!({"body":" ","parentId":"invalid"}),
    )
    .await;
    assert_eq!(validation.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        validation.1,
        json!({"errorKey":"comment.error.validationFailed","error":"body: Too small: expected string to have >=1 characters, parentId: Invalid UUID"})
    );

    let absent = format!("/comments/{}/replies", Uuid::new_v4());
    let unscoped_replies = request(&app, "GET", &absent, None, Value::Null).await;
    assert_eq!(unscoped_replies.0, StatusCode::OK);
    assert_eq!(
        unscoped_replies.1,
        json!({"data":[],"total":0,"limit":20,"offset":0})
    );
    let absent_scaffold_parent = request(&scaffold, "GET", &absent, None, Value::Null).await;
    assert_eq!(absent_scaffold_parent.0, StatusCode::NOT_FOUND);
    assert_eq!(
        absent_scaffold_parent.1["errorKey"],
        "resource.error.notFound"
    );

    registry.bond_named(
        PARENT_ACCESS,
        "project",
        Arc::new(Parent {
            id: parent.clone(),
            member,
            moderator,
        }),
    );
    assert_eq!(
        request(&app, "POST", &path, stranger_token, create.clone())
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    let hidden_type = format!("/article/{parent}/comments");
    assert_eq!(
        request(&app, "GET", &hidden_type, member_token, Value::Null)
            .await
            .0,
        StatusCode::NOT_FOUND
    );

    let (first, second) = tokio::join!(
        request(&app, "POST", &path, member_token, create),
        request(
            &app,
            "POST",
            &path,
            member_token,
            json!({"body":"Rust second comment"})
        ),
    );
    assert_eq!(
        (first.0, second.0),
        (StatusCode::CREATED, StatusCode::CREATED)
    );
    let first = first.1;
    let second = second.1;
    let first_number = first["number"].as_u64().unwrap();
    let second_number = second["number"].as_u64().unwrap();
    assert_eq!(first_number.abs_diff(second_number), 1);
    assert_eq!(first["body"], "Rust comment");
    assert_eq!(first["authorName"], Value::Null);
    assert_eq!(
        first["author"],
        json!({"id": member, "username": username, "name":"Rust comment author", "bio":null, "avatar":null})
    );
    let first_id = id(&first);
    let first_path = format!("/comments/{first_id}");
    let first_reply_path = format!("{first_path}/replies");
    let second_path = format!("/comments/{}", id(&second));

    let numbered = resource
        .store()
        .by_number(
            NonZeroU32::new(first_number.try_into().unwrap()).unwrap(),
            Some(member),
        )
        .await
        .unwrap();
    assert_eq!(numbered.id, first_id);
    assert_eq!(
        resource.store().number_comment(first_id).await.unwrap(),
        numbered.number.unwrap()
    );
    let read = request(&app, "GET", &first_path, member_token, Value::Null).await;
    assert_eq!(read.0, StatusCode::OK);
    assert!(read.1.get("number").is_none());
    for read_path in [&path, &count_path, &first_path, &first_reply_path] {
        let hidden = request(&app, "GET", read_path, stranger_token, Value::Null).await;
        assert_eq!(
            hidden,
            (
                StatusCode::NOT_FOUND,
                json!({"error":"Not found.","errorKey":"resource.error.notFound"})
            )
        );
        assert_eq!(
            request(&app, "GET", read_path, None, Value::Null).await.0,
            StatusCode::NOT_FOUND
        );
    }

    let reply = request(
        &app,
        "POST",
        &path,
        member_token,
        json!({"body":"Rust reply","parentId":first_id}),
    )
    .await;
    assert_eq!(reply.0, StatusCode::CREATED);
    assert_eq!(reply.1["parentId"], first_id.to_string());
    let denied_reply = request(
        &app,
        "POST",
        &path,
        member_token,
        json!({"body":"Rust invalid parent","parentId":Uuid::new_v4()}),
    )
    .await;
    assert_eq!(denied_reply.0, StatusCode::NOT_FOUND);
    assert_eq!(
        request(&app, "GET", &count_path, member_token, Value::Null)
            .await
            .1,
        json!({"count":3})
    );
    assert_eq!(
        request(
            &app,
            "GET",
            &format!("{path}?limit=999999"),
            member_token,
            Value::Null
        )
        .await
        .1["limit"],
        500
    );
    let page = request(
        &app,
        "GET",
        &format!("{path}?limit=1&offset=1"),
        member_token,
        Value::Null,
    )
    .await
    .1;
    assert_eq!(page["total"], 2);
    assert_eq!(page["data"].as_array().unwrap().len(), 1);
    let replies = request(&app, "GET", &first_reply_path, member_token, Value::Null)
        .await
        .1;
    assert_eq!(replies["total"], 1);
    assert_eq!(replies["data"][0]["number"], reply.1["number"]);

    assert_eq!(
        request(
            &app,
            "PUT",
            &first_path,
            moderator_token,
            json!({"body":"Rust forbidden edit"})
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(&app, "DELETE", &first_path, stranger_token, Value::Null)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    let visible_edit = request(
        &scaffold,
        "PUT",
        &first_path,
        moderator_token,
        json!({"body":"Rust forbidden edit"}),
    )
    .await;
    assert_eq!(visible_edit.0, StatusCode::FORBIDDEN);
    assert_eq!(
        visible_edit.1,
        json!({
            "errorKey":"comment.error.forbidden", "error":"Only the comment author can edit this comment"
        })
    );
    let hidden_edit = request(
        &scaffold,
        "PUT",
        &first_path,
        stranger_token,
        json!({"body":"Rust hidden edit"}),
    )
    .await;
    assert_eq!(hidden_edit.0, StatusCode::NOT_FOUND);
    let invalid_slug = request(
        &scaffold,
        "GET",
        &format!("/0invalid/{parent}/comments"),
        member_token,
        Value::Null,
    )
    .await;
    assert_eq!(invalid_slug.0, StatusCode::BAD_REQUEST);
    assert_eq!(invalid_slug.1["errorKey"], "comment.error.missingResource");
    let edited = request(
        &app,
        "PUT",
        &first_path,
        member_token,
        json!({"body":"  Rust edit  "}),
    )
    .await;
    assert_eq!(edited.0, StatusCode::OK);
    assert_eq!(edited.1["body"], "Rust edit");
    assert!(edited.1["updatedAt"].as_str().unwrap() > first["updatedAt"].as_str().unwrap());
    assert!(edited.1["editedAt"].as_str().unwrap().ends_with('Z'));

    let target = Target {
        resource_type: "project".to_owned(),
        resource_id: parent.clone(),
    };
    let guest = resource
        .store()
        .create(
            target,
            Author::Guest(" Rust guest ".to_owned()),
            "Rust guest body".to_owned(),
            None,
        )
        .await
        .unwrap();
    assert_eq!(guest.author_name.as_deref(), Some("Rust guest"));
    assert!(guest.user_id.is_none());
    let guest_denied = request(
        &scaffold,
        "DELETE",
        &format!("/comments/{}", guest.id),
        member_token,
        Value::Null,
    )
    .await;
    assert_eq!(guest_denied.0, StatusCode::FORBIDDEN);
    assert_eq!(
        guest_denied.1,
        json!({
            "errorKey":"comment.error.forbidden", "error":"Only the comment author or resource owner can delete this comment"
        })
    );
    assert_eq!(
        request(
            &app,
            "DELETE",
            &format!("/comments/{}", guest.id),
            moderator_token,
            Value::Null
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );

    let legacy = Uuid::new_v4();
    let now = Parameter::Timestamp(Utc::now());
    database.query(r#"INSERT INTO comments (id, "resourceType", "resourceId", body, "createdAt", "updatedAt") VALUES ($1, 'project', $2, 'rust legacy', $3, $3)"#,
        &[Parameter::Uuid(legacy), Parameter::Text(&parent), now]).await.unwrap();
    let old_page = request(&app, "GET", &path, member_token, Value::Null)
        .await
        .1;
    let legacy_row = old_page["data"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == legacy.to_string())
        .unwrap();
    assert!(legacy_row.get("number").is_none());
    let existing_numbers = resource
        .store()
        .numbers_for(&[id(&first), legacy, id(&first)])
        .await
        .unwrap();
    assert_eq!(existing_numbers.len(), 1);
    assert_eq!(
        u64::from(existing_numbers[&id(&first)].get()),
        first["number"].as_u64().unwrap()
    );
    assert!(resource.store().numbers_for(&[]).await.unwrap().is_empty());
    let number = resource.store().number_comment(legacy).await.unwrap();
    assert_eq!(
        resource.store().numbers_for(&[legacy]).await.unwrap()[&legacy],
        number
    );
    assert_eq!(
        resource
            .store()
            .by_number(number, Some(member))
            .await
            .unwrap()
            .id,
        legacy
    );
    assert_eq!(
        request(
            &app,
            "DELETE",
            &format!("/comments/{legacy}"),
            moderator_token,
            Value::Null
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );

    assert_eq!(
        request(&app, "DELETE", &first_path, moderator_token, Value::Null)
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        request(
            &app,
            "GET",
            &format!("/comments/{}", id(&reply.1)),
            member_token,
            Value::Null
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(&app, "DELETE", &second_path, member_token, Value::Null)
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        request(&app, "GET", &count_path, member_token, Value::Null)
            .await
            .1,
        json!({"count":0})
    );
    registry.bond(
        RATE_LIMIT,
        Arc::new(Memory::new(LimitOptions {
            limit: Limit {
                max: 1,
                ..Limit::default()
            },
            ..LimitOptions::default()
        })),
    );
    let new_comment = request(
        &scaffold,
        "POST",
        &path,
        member_token,
        json!({"body":"Rust limited comment"}),
    )
    .await;
    assert_eq!(new_comment.0, StatusCode::CREATED);
    let new_path = format!("/comments/{}", id(&new_comment.1));
    assert_eq!(
        request(
            &scaffold,
            "PUT",
            &new_path,
            member_token,
            json!({"body":"Rust limited edit"})
        )
        .await
        .0,
        StatusCode::OK
    );
    let rate_limited = request(&scaffold, "DELETE", &new_path, member_token, Value::Null).await;
    assert_eq!(rate_limited.0, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        rate_limited.1["errorKey"],
        "rateLimit.error.tooManyRequests"
    );
    assert_eq!(
        request(&scaffold, "GET", &new_path, member_token, Value::Null)
            .await
            .1["body"],
        "Rust limited edit"
    );
    assert_eq!(
        request(&scaffold, "DELETE", &new_path, moderator_token, Value::Null)
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    parent_cleanup_contract(database.clone(), member, moderator).await;
    for user in [moderator, stranger] {
        database
            .query(
                "DELETE FROM users WHERE id = $1",
                &[Parameter::Text(&user.to_string())],
            )
            .await
            .unwrap();
    }
    database.close().await;
}

async fn parent_cleanup_contract(
    database: Arc<impl Database + Migrator + 'static>,
    member: Uuid,
    moderator: Uuid,
) {
    let dialect = match database.sql_dialect() {
        SqlDialect::Sqlite => ArticleDialect::Sqlite,
        SqlDialect::Postgres => ArticleDialect::Postgres,
        SqlDialect::Mysql | SqlDialect::DuckDb => {
            panic!("the article store requires SQLite or PostgreSQL")
        }
    };
    ArticlesStore::open(database.clone(), dialect)
        .await
        .unwrap();
    let namespace = "molecule-comments-parent-cleanup";
    let plan = parent_cleanup_migrations(database.sql_dialect(), CommentParents::UsersAndArticles)
        .unwrap();
    assert_eq!(plan.namespace(), Some(namespace));
    assert_eq!(plan.entries().len(), 2);
    database.migrate(&plan).await.unwrap();
    let replay = database.migrate(&plan).await.unwrap();
    assert!(replay.applied.is_empty());
    assert_eq!(
        replay.skipped,
        [
            "molecule-comments-parent-cleanup/001-deleted-users.sql",
            "molecule-comments-parent-cleanup/002-deleted-articles.sql",
        ]
    );

    let article = Uuid::new_v4();
    database
        .query(
            r#"INSERT INTO articles (id, slug, title, body, "authorId", "createdAt", "updatedAt")
           VALUES ($1, $2, 'Rust cleanup test', 'Rust fixture', $3, $4, $4)"#,
            &[
                Parameter::Uuid(article),
                Parameter::Text(&format!("rust-cleanup-{article}")),
                Parameter::Uuid(moderator),
                Parameter::Timestamp(Utc::now()),
            ],
        )
        .await
        .unwrap();
    let comments = Comments::open(database.clone(), Arc::new(Registry::default()))
        .await
        .unwrap();
    let mut fixtures = Vec::new();
    for (resource_type, resource_id) in [
        ("users", member.to_string()),
        ("articles", article.to_string()),
        ("project", format!("rust-{article}")),
    ] {
        let target = Target {
            resource_type: resource_type.to_owned(),
            resource_id,
        };
        let comment = comments
            .create(
                target.clone(),
                Author::User(member),
                "Rust parent cleanup".to_owned(),
                None,
            )
            .await
            .unwrap();
        let reply = comments
            .create(
                target,
                Author::User(moderator),
                "Rust cleanup reply".to_owned(),
                Some(comment.id),
            )
            .await
            .unwrap();
        fixtures.push((comment, reply));
    }
    const DELETE_USER: &str = "DELETE FROM users WHERE id = $1";
    let member_key = member.to_string();
    let mut transaction = database.begin().await.unwrap();
    assert_eq!(
        transaction
            .query(DELETE_USER, &[Parameter::Text(&member_key)])
            .await
            .unwrap()
            .row_count,
        Some(1)
    );
    transaction.rollback().await.unwrap();
    assert_eq!(
        comments.read(fixtures[0].0.id, None).await.unwrap().user_id,
        Some(member)
    );

    database
        .query(DELETE_USER, &[Parameter::Text(&member_key)])
        .await
        .unwrap();
    database
        .query(
            "DELETE FROM articles WHERE id = $1",
            &[Parameter::Uuid(article)],
        )
        .await
        .unwrap();
    for (parent, reply) in &fixtures[..2] {
        for removed in [parent, reply] {
            assert!(matches!(
                comments.read(removed.id, None).await,
                Err(CommentError::NotFound)
            ));
            assert!(matches!(
                comments.by_number(removed.number.unwrap(), None).await,
                Err(CommentError::NotFound)
            ));
        }
    }
    let (survivor, reply) = &fixtures[2];
    let cleared = comments
        .by_number(survivor.number.unwrap(), None)
        .await
        .unwrap();
    assert!(cleared.user_id.is_none());
    assert_eq!(cleared.id, survivor.id);
    assert_eq!(cleared.number, survivor.number);
    assert_eq!(
        comments.read(reply.id, None).await.unwrap().user_id,
        Some(moderator)
    );
    database
        .query(
            "DELETE FROM comments WHERE id = $1",
            &[Parameter::Uuid(survivor.id)],
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn sqlite_comments_threading_numbering_and_access_contract() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    comment_contract(Arc::new(database)).await;
}

struct WildcardPolicy {
    moderator: Uuid,
}

#[async_trait]
impl ParentPolicy for WildcardPolicy {
    async fn allows(
        &self,
        parent: ParentContext<'_>,
        _: &DataStore<'_>,
    ) -> Result<bool, DatabaseError> {
        Ok(match parent.action {
            ParentAction::Read | ParentAction::Create => parent.resource_type != "secret",
            ParentAction::Moderate => parent.viewer == Some(self.moderator),
        })
    }
}

#[tokio::test]
async fn sqlite_comments_supports_guest_comments_wildcard_policies_ordering_and_validation_bounds()
{
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let registry = Arc::new(Registry::default());
    let resource = CommentResource::new(database.clone(), auth.clone(), registry.clone())
        .await
        .unwrap()
        .with_guest_comments(true);
    let app = auth.router().merge(resource.scaffold_router());
    let (user, user_token, _) = account(&app).await;
    let (moderator, moderator_token, _) = account(&app).await;
    registry.bond_named(PARENT_ACCESS, "*", Arc::new(WildcardPolicy { moderator }));

    let path = "/blog/post-1/comments";
    // Guest comment without authorName fails validation with exact error message.
    let missing_name = request(&app, "POST", path, None, json!({"body": "Hello guest"})).await;
    assert_eq!(missing_name.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        missing_name.1,
        json!({"errorKey":"comment.error.validationFailed","error":"authorName: Name is required"})
    );

    // Body > 10,000 chars and authorName > 120 chars fail validation.
    let too_long = request(
        &app,
        "POST",
        path,
        None,
        json!({"body": "a".repeat(10_001), "authorName": "n".repeat(121)}),
    )
    .await;
    assert_eq!(too_long.0, StatusCode::BAD_REQUEST);
    assert_eq!(too_long.1["errorKey"], "comment.error.validationFailed");

    // Non-object JSON rejected 400; malformed comment UUID rejected 404.
    assert_eq!(
        request(&app, "POST", path, Some(&user_token), json!(["not-obj"]))
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        request(&app, "GET", "/comments/not-a-uuid", None, Value::Null)
            .await
            .0,
        StatusCode::NOT_FOUND
    );

    // Valid guest comment succeeds via HTTP when guest comments are enabled.
    let guest_comment = request(
        &app,
        "POST",
        path,
        None,
        json!({"body": "  First guest comment  ", "authorName": "  Alice Guest  "}),
    )
    .await;
    assert_eq!(guest_comment.0, StatusCode::CREATED);
    assert_eq!(guest_comment.1["userId"], Value::Null);
    assert_eq!(guest_comment.1["authorName"], "Alice Guest");
    assert_eq!(guest_comment.1["body"], "First guest comment");
    let guest_id = id(&guest_comment.1);

    // Signed-in user ignores client-supplied authorName.
    let signed_in = request(
        &app,
        "POST",
        path,
        Some(&user_token),
        json!({"body": "Second signed comment", "authorName": "Spoofed"}),
    )
    .await;
    assert_eq!(signed_in.0, StatusCode::CREATED);
    assert_eq!(signed_in.1["userId"], json!(user));
    assert_eq!(signed_in.1["authorName"], Value::Null);
    let signed_id = id(&signed_in.1);

    // Set distinct timestamps to verify list ?order=asc vs default desc and replies ?order=desc vs default asc.
    for (idx, cid) in [guest_id, signed_id].into_iter().enumerate() {
        let ts = chrono::DateTime::from_timestamp(1_770_000_000 + idx as i64, 0).unwrap();
        database
            .query(
                r#"UPDATE comments SET "createdAt" = $1 WHERE id = $2"#,
                &[Parameter::Timestamp(ts), Parameter::Uuid(cid)],
            )
            .await
            .unwrap();
    }
    let desc_list = request(&app, "GET", path, None, Value::Null).await.1;
    assert_eq!(desc_list["data"][0]["id"], signed_id.to_string());
    let asc_list = request(&app, "GET", &format!("{path}?order=asc"), None, Value::Null)
        .await
        .1;
    assert_eq!(asc_list["data"][0]["id"], guest_id.to_string());

    // Replies ordering: asc by default, desc with ?order=desc.
    let r1 = request(
        &app,
        "POST",
        path,
        Some(&user_token),
        json!({"body": "Reply 1", "parentId": guest_id}),
    )
    .await
    .1;
    let r2 = request(
        &app,
        "POST",
        path,
        Some(&user_token),
        json!({"body": "Reply 2", "parentId": guest_id}),
    )
    .await
    .1;
    for (idx, rid) in [id(&r1), id(&r2)].into_iter().enumerate() {
        let ts = chrono::DateTime::from_timestamp(1_770_000_100 + idx as i64, 0).unwrap();
        database
            .query(
                r#"UPDATE comments SET "createdAt" = $1 WHERE id = $2"#,
                &[Parameter::Timestamp(ts), Parameter::Uuid(rid)],
            )
            .await
            .unwrap();
    }
    let replies_asc = request(
        &app,
        "GET",
        &format!("/comments/{guest_id}/replies"),
        None,
        Value::Null,
    )
    .await
    .1;
    assert_eq!(replies_asc["data"][0]["id"], r1["id"]);
    let replies_desc = request(
        &app,
        "GET",
        &format!("/comments/{guest_id}/replies?order=desc"),
        None,
        Value::Null,
    )
    .await
    .1;
    assert_eq!(replies_desc["data"][0]["id"], r2["id"]);

    // Wildcard policy denies "secret" type with 404.
    assert_eq!(
        request(&app, "GET", "/secret/item-1/comments", None, Value::Null)
            .await
            .0,
        StatusCode::NOT_FOUND
    );

    // Moderator authorized by wildcard policy can delete guest comment; regular user gets 403 on scaffold.
    assert_eq!(
        request(
            &app,
            "DELETE",
            &format!("/comments/{guest_id}"),
            Some(&user_token),
            Value::Null
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(
            &app,
            "DELETE",
            &format!("/comments/{guest_id}"),
            Some(&moderator_token),
            Value::Null
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );

    // Unknown comment numbering lookups return NotFound.
    assert!(matches!(
        resource.store().number_comment(Uuid::new_v4()).await,
        Err(CommentError::NotFound)
    ));
    assert!(matches!(
        resource
            .store()
            .by_number(NonZeroU32::new(999_999).unwrap(), None)
            .await,
        Err(CommentError::NotFound)
    ));

    // MySQL cleanup plan with cascading articles includes all 3 SQL migrations.
    let mysql_plan =
        parent_cleanup_migrations(SqlDialect::Mysql, CommentParents::UsersAndCascadingArticles)
            .unwrap();
    assert_eq!(mysql_plan.entries().len(), 3);
    database.close().await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_comments_threading_numbering_and_access_contract() {
    let url =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("set the disposable PostgreSQL URL");
    let parsed = Url::parse(&url).unwrap_or_else(|_| panic!("the PostgreSQL test URL is invalid"));
    assert!(
        parsed.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    comment_contract(Arc::new(database)).await;
}
