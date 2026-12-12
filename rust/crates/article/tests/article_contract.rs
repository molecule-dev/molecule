use std::{sync::Arc, time::Duration};

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{HeaderMap, Request, StatusCode, header},
};
use molecule_api::{
    bond::Registry,
    data_store::DataStore,
    database::{Cell, Database, Parameter},
    logger::{Entry, LOGGER, Level, Logger},
    rate_limit::{Limit, Options as LimitOptions, RATE_LIMIT},
    resource::{ParentAction, ParentContext},
    search::{SEARCH, SearchProvider},
};
use molecule_api_article::{
    ArticleRoutes, Articles, ArticlesStore, AuthorChange, Dialect, FAVORITE_REACTION, ListArticles,
    MAX_ARTICLES_PAGE, NewArticle, PreserveSlug, RESERVED_ARTICLE_SLUGS, Status, StatusFilter,
    UpdateArticle, check_article_resource_access,
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_comment::{Author, CommentError, Comments, Target};
use molecule_api_follow::Follows;
use molecule_api_rate_limit::Memory;
use molecule_api_reaction::Reactions;
use molecule_api_search::Meilisearch;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_article_contract() {
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    contract(database, Dialect::Sqlite, "rust-article-sqlite").await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_article_contract() {
    let address =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("set isolated articles database");
    assert!(
        address
            .rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-"))
    );
    let database: Arc<dyn Database> = Arc::new(
        Postgres::open(&address, FailureReporter::default())
            .await
            .unwrap(),
    );
    let nonce = Uuid::new_v4().simple().to_string();
    let prefix = format!("rust-article-{}", &nonce[..16]);
    let outcome = {
        let database = database.clone();
        let prefix = prefix.clone();
        tokio::spawn(async move { contract(database, Dialect::Postgres, &prefix).await }).await
    };
    let pattern = format!("{prefix}%");
    for statement in [
        r#"DELETE FROM comments WHERE "resourceType" = 'article' AND "resourceId" IN (SELECT CAST(id AS TEXT) FROM articles WHERE slug LIKE $1)"#,
        r#"DELETE FROM reactions WHERE "resourceType" = 'article' AND "resourceId" IN (SELECT CAST(id AS TEXT) FROM articles WHERE slug LIKE $1)"#,
        r#"DELETE FROM follows WHERE CAST("followerId" AS TEXT) IN (SELECT id FROM users WHERE username LIKE $1)"#,
        "DELETE FROM articles WHERE slug LIKE $1",
        "DELETE FROM users WHERE username LIKE $1",
    ] {
        database
            .query(statement, &[Parameter::Text(&pattern)])
            .await
            .unwrap();
    }
    outcome.unwrap();
}

#[tokio::test]
async fn sqlite_article_schema_upgrades_legacy_published_rows_and_tag_order() {
    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    for statement in [
        r#"CREATE TABLE articles (id UUID PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
            description TEXT, body TEXT NOT NULL, "tagList" TEXT, "authorId" UUID NOT NULL,
            "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL)"#,
        r#"CREATE TABLE article_tags (id UUID PRIMARY KEY, "articleId" UUID NOT NULL REFERENCES articles(id)
            ON DELETE CASCADE, tag TEXT NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL, UNIQUE ("articleId", tag))"#,
    ] {
        database.query(statement, &[]).await.unwrap();
    }
    let author = Uuid::new_v4();
    database
        .query(
            r#"INSERT INTO articles VALUES ($1, 'rust-legacy', 'Rust legacy', '', 'legacy body',
        '["old-tag"]', $2, '2026-01-02T03:04:05.000Z', '2026-01-02T03:04:05.000Z')"#,
            &[Parameter::Uuid(Uuid::new_v4()), Parameter::Uuid(author)],
        )
        .await
        .unwrap();
    let store = ArticlesStore::open(database.clone(), Dialect::Sqlite)
        .await
        .unwrap();
    let row = store.read("rust-legacy", None).await.unwrap().unwrap();
    assert_eq!(
        row.published_at.as_deref(),
        Some("2026-01-02T03:04:05.000Z")
    );
    assert_eq!(row.tag_list, ["old-tag"]);
    assert!(row.metadata.is_none());
    assert!(row.author.is_none());
    let position = database
        .query(
            "SELECT name FROM pragma_table_info('article_tags') WHERE name = 'position'",
            &[],
        )
        .await
        .unwrap();
    assert_eq!(position.rows.len(), 1);
    ArticlesStore::open(database, Dialect::Sqlite)
        .await
        .unwrap();
}

#[tokio::test]
async fn scaffold_limits_article_writes_by_verified_actor_and_connection() {
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let registry = Arc::new(Registry::default());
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
    let store = ArticlesStore::open(database, Dialect::Sqlite)
        .await
        .unwrap();
    let app = auth
        .router()
        .merge(Articles::new(store, auth, registry, ArticleRoutes::default()).scaffold_router());
    let author = signup(&app, "rust-limited-author").await;
    let other = signup(&app, "rust-other-author").await;
    let payload = json!({"title":"rust write quota", "body":"Synthetic post."});

    let created = request(&app, "POST", "/articles", Some(&author), payload.clone()).await;
    assert_eq!(created.headers["ratelimit-limit"], "1");
    assert_eq!(created.headers["ratelimit-remaining"], "0");
    assert!(
        created.headers["ratelimit-reset"]
            .to_str()
            .unwrap()
            .parse::<i64>()
            .unwrap()
            > 0
    );
    let article = created.status(StatusCode::CREATED);
    let path = format!("/articles/{}", article["slug"].as_str().unwrap());
    let limited = request(
        &app,
        "PUT",
        &path,
        Some(&author),
        json!({"title":"rust rejected"}),
    )
    .await;
    assert!(
        limited.headers[header::RETRY_AFTER]
            .to_str()
            .unwrap()
            .parse::<u64>()
            .unwrap()
            > 0
    );
    limited.error(
        StatusCode::TOO_MANY_REQUESTS,
        "rateLimit.error.tooManyRequests",
    );
    request(&app, "DELETE", &path, Some(&author), Value::Null)
        .await
        .error(
            StatusCode::TOO_MANY_REQUESTS,
            "rateLimit.error.tooManyRequests",
        );
    let unaffected = request(&app, "GET", &path, None, Value::Null).await;
    assert!(!unaffected.headers.contains_key("ratelimit-limit"));
    assert_eq!(
        unaffected.status(StatusCode::OK)["title"],
        "rust write quota"
    );
    request(&app, "POST", "/articles", Some(&other), payload.clone())
        .await
        .status(StatusCode::CREATED);

    let anonymous = request(&app, "POST", "/articles", None, payload.clone()).await;
    assert_eq!(anonymous.headers["ratelimit-limit"], "1");
    anonymous.error(StatusCode::UNAUTHORIZED, "resource.error.unauthorized");
    request(&app, "POST", "/articles", None, payload)
        .await
        .error(
            StatusCode::TOO_MANY_REQUESTS,
            "rateLimit.error.tooManyRequests",
        );
}

#[tokio::test]
#[ignore = "requires live Meilisearch and an isolated rust-prefixed PostgreSQL database"]
async fn articles_index_and_filter_visibility_with_live_meilisearch() {
    let endpoint = std::env::var("MEILISEARCH_URL").expect("configure live Meilisearch");
    let key = std::env::var("MEILISEARCH_API_KEY").expect("configure Meilisearch credentials");
    let provider =
        Arc::new(Meilisearch::new(&endpoint, Some(&key), Duration::from_secs(15)).unwrap());
    let address =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("configure the isolated database");
    assert!(
        address
            .rsplit_once('/')
            .is_some_and(|(_, database)| database.starts_with("rust-"))
    );
    let sqlite = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let postgres = Arc::new(
        Postgres::open(&address, FailureReporter::default())
            .await
            .unwrap(),
    );
    for (database, dialect) in [
        (sqlite as Arc<dyn Database>, Dialect::Sqlite),
        (postgres as Arc<dyn Database>, Dialect::Postgres),
    ] {
        let prefix = format!("rust-article-search-{}", Uuid::new_v4().simple());
        let registry = Arc::new(Registry::default());
        registry.bond(SEARCH, provider.clone());
        let store = ArticlesStore::open(database.clone(), dialect)
            .await
            .unwrap()
            .with_search_index(registry, prefix.clone());
        let outcome = tokio::spawn(verify_article_search(
            store,
            provider.clone(),
            prefix.clone(),
        ))
        .await;
        let pattern = format!("{prefix}%");
        database
            .query(
                "DELETE FROM articles WHERE slug LIKE $1",
                &[Parameter::Text(&pattern)],
            )
            .await
            .unwrap();
        let cleanup = provider.delete_index(&prefix).await;
        outcome.unwrap();
        cleanup.unwrap();
    }
}

async fn verify_article_search(store: ArticlesStore, provider: Arc<Meilisearch>, index: String) {
    let author = Uuid::new_v4();
    let public = store.create(author, NewArticle::from_request(&json!({
        "title":format!("{index} SQLite handbook"), "description":"Rust indexing guide", "body":"A synthetic chapter.",
        "tagList":["sqlite","rust-search"], "status":"published"
    })).unwrap()).await.unwrap();
    let draft = store.create(author, NewArticle::from_request(&json!({
        "title":format!("{index} SQLite draft"), "body":"Rust draft notes.", "status":"draft"
    })).unwrap()).await.unwrap();
    let document = provider
        .get_document(&index, &public.id.to_string())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(document["tagList"], json!(["sqlite", "rust-search"]));

    let query = |text: &str| ListArticles {
        q: Some(text.into()),
        ..ListArticles::default()
    };
    let visible = store.list(query("\u{feff}sqlite\u{00a0}")).await.unwrap();
    assert_eq!(visible.total, 1);
    assert_eq!(visible.data[0].id, public.id);
    let by_author = store
        .list(ListArticles {
            viewer: Some(author),
            status: StatusFilter::All,
            ..query("sqlite")
        })
        .await
        .unwrap();
    assert_eq!(by_author.total, 2);
    assert_eq!(by_author.data[0].id, draft.id);
    assert_eq!(
        store
            .list(ListArticles {
                tag: Some("rust-missing-tag".into()),
                ..query("sqlite")
            })
            .await
            .unwrap()
            .total,
        0
    );
    assert_eq!(store.list(query("%")).await.unwrap().total, 0);

    let updated = store.update(&public.slug, author, UpdateArticle::from_request(&json!({
        "title":format!("{index} Postgres handbook"), "body":"A synthetic chapter about indexes.",
        "tagList":["postgres"], "preserveSlug":true
    })).unwrap()).await.unwrap();
    assert!(matches!(updated, AuthorChange::Changed(row) if row.slug == public.slug));
    assert_eq!(store.list(query("sqlite")).await.unwrap().total, 0);
    let fuzzy = store.list(query("postgrez")).await.unwrap();
    assert_eq!(fuzzy.total, 1);
    assert_eq!(fuzzy.data[0].id, public.id);
    assert!(matches!(
        store.delete(&public.slug, author).await.unwrap(),
        AuthorChange::Changed(())
    ));
    assert!(
        provider
            .get_document(&index, &public.id.to_string())
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(store.list(query("postgres")).await.unwrap().total, 0);
}

struct Fixture {
    database: Arc<dyn Database>,
    app: Router,
    comments: Comments,
    follows: Follows,
    owner: Actor,
    reader: Actor,
}

async fn contract(database: Arc<dyn Database>, dialect: Dialect, prefix: &str) {
    let registry = Arc::new(Registry::default());
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let store = ArticlesStore::open(database.clone(), dialect)
        .await
        .unwrap();
    let comments = Comments::open(database.clone(), registry.clone())
        .await
        .unwrap();
    let follows = Follows::open(database.clone()).await.unwrap();
    Reactions::open(database.clone(), registry.clone())
        .await
        .unwrap();

    let base = Articles::new(
        store.clone(),
        auth.clone(),
        registry.clone(),
        ArticleRoutes::default(),
    );
    request(
        &base.router(),
        "POST",
        "/articles/rust-missing/favorite",
        None,
        Value::Null,
    )
    .await
    .status(StatusCode::NOT_FOUND);
    assert_eq!(store.unique_slug("Tags", None).await.unwrap(), "tags-2");
    assert_eq!(store.unique_slug("!!!", None).await.unwrap(), "article");

    let routes = Articles::new(
        store,
        auth.clone(),
        registry,
        ArticleRoutes {
            follows: true,
            reactions: true,
        },
    );
    let scaffold = routes.scaffold_router();
    let app = auth.router().merge(routes.router());
    let owner = signup(&app, &format!("{prefix}-owner")).await;
    let reader = signup(&app, &format!("{prefix}-reader")).await;
    let fixture = Fixture {
        database,
        app,
        comments,
        follows,
        owner,
        reader,
    };
    verify_draft(&fixture, prefix).await;
    verify_public_composition(&fixture, prefix).await;
    verify_scaffold_defaults(&scaffold, &fixture.owner, &fixture.reader, prefix).await;
}

async fn verify_scaffold_defaults(app: &Router, owner: &Actor, reader: &Actor, prefix: &str) {
    let title = format!("{prefix}-scaffold");
    let draft = request(
        app,
        "POST",
        "/articles",
        Some(owner),
        json!({"title": title, "body": "Draft text", "status": "draft", "metadata": []}),
    )
    .await
    .status(StatusCode::CREATED);
    assert_eq!(draft["slug"], title);
    assert!(draft.get("metadata").is_none());
    let path = format!("/articles/{title}");
    let bad_status = request(app, "GET", "/articles?status=wrong", None, Value::Null)
        .await
        .status(StatusCode::BAD_REQUEST);
    assert_eq!(
        bad_status,
        json!({
            "error": ": Invalid option: expected one of \"draft\"|\"published\"|\"all\"",
            "errorKey": "article.error.validationFailed"
        })
    );
    for status in ["draft", "all"] {
        let listing = format!("/articles?status={status}&authorId={}", owner.id);
        request(app, "GET", &listing, None, Value::Null)
            .await
            .error(StatusCode::UNAUTHORIZED, "resource.error.unauthorized");
        let forbidden = request(app, "GET", &listing, Some(reader), Value::Null)
            .await
            .status(StatusCode::FORBIDDEN);
        assert_eq!(forbidden["errorKey"], "article.error.notAuthor");
        assert_eq!(
            forbidden["error"],
            "Only the author can view draft articles"
        );
        let own = request(app, "GET", &listing, Some(owner), Value::Null)
            .await
            .status(StatusCode::OK);
        assert!(own["data"].as_array().unwrap().contains(&draft));
    }
    let repeated_status = format!("/articles?status=draft&status=all&authorId={}", owner.id);
    for viewer in [None, Some(owner)] {
        let page = request(app, "GET", &repeated_status, viewer, Value::Null)
            .await
            .status(StatusCode::OK);
        assert!(
            page["data"]
                .as_array()
                .unwrap()
                .iter()
                .all(|article| article["id"] != draft["id"])
        );
    }
    let repeated_author = format!(
        "/articles?status=%EF%BB%BFdraft&authorId={0}&authorId={1}&author={0}",
        owner.id, reader.id
    );
    let own = request(app, "GET", &repeated_author, Some(owner), Value::Null)
        .await
        .status(StatusCode::OK);
    assert!(own["data"].as_array().unwrap().contains(&draft));
    let page = request(
        app,
        "GET",
        "/articles?limit=%EF%BB%BF2extra&limit=10&offset=1extra&offset=0",
        None,
        Value::Null,
    )
    .await
    .status(StatusCode::OK);
    assert_eq!(
        (page["limit"].as_u64(), page["offset"].as_u64()),
        (Some(2), Some(1))
    );

    let tags = [format!("{prefix}-alpha"), format!("{prefix}-beta")];

    let published = request(
        app,
        "PUT",
        &path,
        Some(owner),
        json!({"status": "published", "tagList": tags}),
    )
    .await
    .status(StatusCode::OK);
    assert_eq!(published["status"], "published");
    assert_eq!(published["slug"], title);
    let popular = request(
        app,
        "GET",
        "/articles/tags?limit=1&limit=2",
        None,
        Value::Null,
    )
    .await
    .status(StatusCode::OK);
    assert_eq!(popular.as_array().unwrap().len(), 1);
    let new_title = format!("{title}-edited");
    let edited = request(
        app,
        "PUT",
        &path,
        Some(owner),
        json!({"title": new_title, "metadata": {"fixture": true}}),
    )
    .await
    .status(StatusCode::OK);
    assert_eq!(edited["title"], new_title);
    assert_eq!(edited["slug"], title);
    assert!(edited.get("metadata").is_none());
    let moved_title = format!("{title}-moved");
    let moved = request(
        app,
        "PUT",
        &path,
        Some(owner),
        json!({"title": moved_title, "preserveSlug": false}),
    )
    .await
    .status(StatusCode::OK);
    assert_eq!(moved["slug"], moved_title);
    request(app, "GET", &path, None, Value::Null)
        .await
        .error(StatusCode::NOT_FOUND, "article.error.notFound");
    request(
        app,
        "DELETE",
        &format!("/articles/{moved_title}"),
        Some(owner),
        Value::Null,
    )
    .await
    .status(StatusCode::NO_CONTENT);
}

async fn verify_draft(fixture: &Fixture, prefix: &str) {
    let Fixture {
        app,
        owner,
        reader,
        comments,
        ..
    } = fixture;
    request(app, "POST", "/articles", None, json!({}))
        .await
        .error(StatusCode::UNAUTHORIZED, "resource.error.unauthorized");
    request(app, "POST", "/articles", Some(owner), json!({"body":""}))
        .await
        .error(StatusCode::BAD_REQUEST, "article.error.validationFailed");
    request(app, "GET", "/articles?status=unknown", None, Value::Null)
        .await
        .error(StatusCode::BAD_REQUEST, "article.error.validationFailed");
    let title = format!("{prefix}-draft");
    let draft = request(app, "POST", "/articles", Some(owner), json!({
        "title":format!(" {title} "), "body":" private journal note ", "status":"draft",
        "tagList":[format!("{prefix}-hidden"), format!(" {prefix}-hidden ")], "metadata":{"draft":"yes"},
    })).await.status(StatusCode::CREATED);
    let path = format!("/articles/{title}");
    assert_eq!(draft["title"], title);
    assert_eq!(draft["body"], "private journal note");
    assert_eq!(draft["status"], "draft");
    assert_eq!(draft["publishedAt"], Value::Null);
    assert_eq!(draft["tagList"], json!([format!("{prefix}-hidden")]));
    assert_eq!(draft["metadata"], json!({"draft":"yes"}));
    assert_eq!(
        draft["author"],
        json!({
            "id":owner.id, "username":owner.name, "name":null, "bio":null, "avatar":null,
        })
    );
    request(app, "GET", &path, None, Value::Null)
        .await
        .error(StatusCode::NOT_FOUND, "article.error.notFound");
    request(
        app,
        "PUT",
        &path,
        Some(reader),
        json!({"title":"rust-intrusion"}),
    )
    .await
    .error(StatusCode::NOT_FOUND, "article.error.notFound");
    request(app, "DELETE", &path, Some(reader), Value::Null)
        .await
        .error(StatusCode::NOT_FOUND, "article.error.notFound");
    request(
        app,
        "POST",
        &format!("{path}/favorite"),
        Some(owner),
        Value::Null,
    )
    .await
    .error(StatusCode::NOT_FOUND, "article.error.notFound");
    let target = Target {
        resource_type: "articles".to_owned(),
        resource_id: draft["id"].as_str().unwrap().to_owned(),
    };
    assert!(matches!(
        comments
            .create(
                target,
                Author::User(owner.id),
                "hidden comment".into(),
                None
            )
            .await,
        Err(CommentError::NotFound)
    ));
    assert_eq!(
        request(app, "GET", &path, Some(owner), Value::Null)
            .await
            .status(StatusCode::OK),
        draft
    );
    let query = format!("/articles?status=draft&authorId={}&limit=0", owner.id);
    assert_eq!(
        request(app, "GET", &query, Some(owner), Value::Null)
            .await
            .status(StatusCode::OK),
        json!({"data":[draft],"limit":1,"offset":0,"total":1}),
    );
    assert_eq!(
        request(app, "GET", &query, Some(reader), Value::Null)
            .await
            .status(StatusCode::OK),
        json!({"data":[],"limit":1,"offset":0,"total":0}),
    );
    let renamed_title = format!("{prefix}-planned");
    let renamed = request(
        app,
        "PUT",
        &path,
        Some(owner),
        json!({"title":renamed_title,"preserveSlug":"published"}),
    )
    .await
    .status(StatusCode::OK);
    assert_eq!(renamed["slug"], renamed_title);
    assert_ne!(renamed["updatedAt"], draft["updatedAt"]);
    request(app, "GET", &path, Some(owner), Value::Null)
        .await
        .error(StatusCode::NOT_FOUND, "article.error.notFound");
}

async fn verify_public_composition(fixture: &Fixture, prefix: &str) {
    let Fixture {
        app,
        database,
        owner,
        reader,
        follows,
        comments,
    } = fixture;
    let title = format!("{prefix}-release");
    let main_tag = format!("{prefix}-alpha");
    let second_tag = format!("{prefix}-bravo");
    let content = json!({"title":title,"body":"Contains 100%_literal, and mixed case",
        "tagList":[second_tag, main_tag, second_tag]});
    let (first, second) = tokio::join!(
        request(app, "POST", "/articles", Some(owner), content.clone()),
        request(app, "POST", "/articles", Some(owner), content),
    );
    let created = first.status(StatusCode::CREATED);
    let duplicate = second.status(StatusCode::CREATED);
    assert_ne!(created["slug"], duplicate["slug"]);
    assert_eq!(created["status"], "published");
    assert_eq!(created["publishedAt"], created["createdAt"]);
    let slug = created["slug"].as_str().unwrap();
    let id = created["id"].as_str().unwrap();
    let path = format!("/articles/{slug}");
    let id_uuid = id.parse().unwrap();
    let tags = database
        .query(
            r#"SELECT tag, position FROM article_tags WHERE "articleId" = $1 ORDER BY position"#,
            &[Parameter::Uuid(id_uuid)],
        )
        .await
        .unwrap()
        .rows;
    assert_eq!(tags[0]["tag"], Cell::Text(second_tag));
    assert_eq!(tags[1]["tag"], Cell::Text(main_tag.clone()));
    assert_eq!(tags[1]["position"], Cell::Integer(1));
    assert_eq!(
        request(app, "GET", &path, None, Value::Null)
            .await
            .status(StatusCode::OK),
        created
    );
    request(
        app,
        "PUT",
        &path,
        Some(reader),
        json!({"title":"rust-intrusion"}),
    )
    .await
    .error(StatusCode::FORBIDDEN, "article.error.notAuthor");
    let updated = request(
        app,
        "PUT",
        &path,
        Some(owner),
        json!({
            "title":format!("{prefix}-published"), "preserveSlug":"published",
        }),
    )
    .await
    .status(StatusCode::OK);
    assert_eq!(updated["slug"], slug);
    assert_eq!(updated["publishedAt"], created["publishedAt"]);
    assert_ne!(updated["updatedAt"], created["updatedAt"]);

    let favorite = format!("{path}/favorite");
    for _ in 0..2 {
        let result = request(app, "POST", &favorite, Some(reader), Value::Null)
            .await
            .status(StatusCode::OK);
        assert_eq!(result["favorited"], true);
        assert_eq!(result["favoritesCount"], 1);
    }
    let read = request(app, "GET", &path, None, Value::Null)
        .await
        .status(StatusCode::OK);
    assert_eq!(read["favorited"], false);
    assert_eq!(read["favoritesCount"], 1);
    let filters = format!(
        "/articles?author={}&tag={main_tag}&q=%25_literal&favoritedBy={}&limit=1",
        owner.id, reader.id
    );
    let page = request(app, "GET", &filters, Some(reader), Value::Null)
        .await
        .status(StatusCode::OK);
    assert_eq!(page["total"], 1);
    assert_eq!(page["data"][0]["id"], created["id"]);
    assert_eq!(page["data"][0]["favorited"], true);
    let no_results = format!("/articles?author={}&q=%25_unrelated", owner.id);
    assert_eq!(
        request(app, "GET", &no_results, None, Value::Null)
            .await
            .status(StatusCode::OK)["total"],
        0
    );
    follows
        .follow(reader.id, "user", &owner.id.to_string())
        .await
        .unwrap();
    let feed = request(
        app,
        "GET",
        "/articles/feed?limit=1&offset=1",
        Some(reader),
        Value::Null,
    )
    .await
    .status(StatusCode::OK);
    assert_eq!(feed["total"], 2);
    assert_eq!(feed["data"].as_array().unwrap().len(), 1);
    let tag_list = request(app, "GET", "/articles/tags", None, Value::Null)
        .await
        .status(StatusCode::OK);
    assert!(
        tag_list
            .as_array()
            .unwrap()
            .iter()
            .any(|tag| tag == &json!({"tag":main_tag,"count":2}))
    );
    assert!(
        !tag_list
            .as_array()
            .unwrap()
            .iter()
            .any(|tag| tag["tag"] == format!("{prefix}-hidden"))
    );
    let clear = request(app, "DELETE", &favorite, Some(reader), Value::Null)
        .await
        .status(StatusCode::OK);
    assert_eq!(clear["favoritesCount"], 0);
    assert_eq!(clear["favorited"], false);
    request(app, "POST", &favorite, Some(reader), Value::Null)
        .await
        .status(StatusCode::OK);
    let target = Target {
        resource_type: "article".into(),
        resource_id: id.to_owned(),
    };
    comments
        .create(
            target,
            Author::User(reader.id),
            "rust article comment".into(),
            None,
        )
        .await
        .unwrap();
    request(app, "DELETE", &path, Some(owner), Value::Null)
        .await
        .status(StatusCode::NO_CONTENT);
    request(app, "GET", &path, None, Value::Null)
        .await
        .error(StatusCode::NOT_FOUND, "article.error.notFound");
    for statement in [
        r#"SELECT id FROM comments WHERE "resourceId" = $1"#,
        r#"SELECT id FROM reactions WHERE "resourceId" = $1"#,
    ] {
        assert!(
            database
                .query(statement, &[Parameter::Text(id)])
                .await
                .unwrap()
                .rows
                .is_empty()
        );
    }
    assert!(
        database
            .query(
                r#"SELECT id FROM article_tags WHERE "articleId" = $1"#,
                &[Parameter::Uuid(id_uuid)]
            )
            .await
            .unwrap()
            .rows
            .is_empty()
    );
}

struct Actor {
    id: Uuid,
    name: String,
    token: String,
}

async fn signup(app: &Router, name: &str) -> Actor {
    let reply = request(app,"POST","/users",None,json!({
        "username":name,"email":format!("{name}@example.test"),"password":Uuid::new_v4().to_string(),
    })).await.status(StatusCode::CREATED);
    Actor {
        id: reply["user"]["id"].as_str().unwrap().parse().unwrap(),
        name: name.to_owned(),
        token: reply["accessToken"].as_str().unwrap().to_owned(),
    }
}

struct Reply {
    status: StatusCode,
    headers: HeaderMap,
    body: Value,
}

impl Reply {
    #[track_caller]
    fn status(self, status: StatusCode) -> Value {
        assert_eq!(
            self.status, status,
            "response error key: {}",
            self.body["errorKey"]
        );
        self.body
    }

    #[track_caller]
    fn error(self, status: StatusCode, key: &str) {
        assert_eq!(
            self.status, status,
            "response error key: {}",
            self.body["errorKey"]
        );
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
    let bytes = to_bytes(body, 512 * 1024).await.unwrap();
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    };
    Reply {
        status: head.status,
        headers: head.headers,
        body,
    }
}

#[tokio::test]
async fn article_programmatic_builders_access_policy_js_whitespace_and_logging_match_ts() {
    assert_eq!(FAVORITE_REACTION, "favorite");
    assert_eq!(RESERVED_ARTICLE_SLUGS, ["feed", "tags"]);
    assert_eq!(MAX_ARTICLES_PAGE, 100);

    // JS whitespace (\u{feff}) is trimmed and rejected when empty.
    assert!(NewArticle::from_request(&json!({"title": "\u{feff}", "body": "ok"})).is_err());
    assert!(NewArticle::from_request(&json!({"title": "ok", "body": "\u{feff}"})).is_err());
    assert!(
        NewArticle::from_request(&json!({"title": "ok", "body": "ok", "tagList": ["\u{feff}"]}))
            .is_err()
    );

    // Minimal users table without bio/avatar/name still hydrates PublicAuthor safely!
    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    database
        .query(
            "CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL)",
            &[],
        )
        .await
        .unwrap();
    let author = Uuid::new_v4();
    database
        .query(
            "INSERT INTO users (id, username) VALUES ($1, $2)",
            &[Parameter::Uuid(author), Parameter::Text("minimal-user")],
        )
        .await
        .unwrap();

    let store = ArticlesStore::open(database.clone(), Dialect::Sqlite)
        .await
        .unwrap();

    // Service-layer programmatic NewArticle allows >20 tags, deduplicating & trimming.
    let many_tags: Vec<String> = (0..22).map(|i| format!("tag-{i:02}")).collect();
    let created = store
        .create(
            author,
            NewArticle::new("  Service Article  ", "Body text")
                .unwrap()
                .with_description("Desc")
                .with_tags(many_tags.clone())
                .with_status(Status::Published),
        )
        .await
        .unwrap();
    assert_eq!(created.title, "Service Article");
    assert_eq!(created.tag_list.len(), 22);
    assert_eq!(
        created.author.as_ref().unwrap().username.as_deref(),
        Some("minimal-user")
    );
    assert_eq!(created.author.as_ref().unwrap().bio, None);

    // all_tags & popular_tags helpers match TS service surface.
    assert_eq!(store.all_tags().await.unwrap().len(), 22);
    assert_eq!(store.popular_tags(5).await.unwrap().len(), 5);

    // Programmatic UpdateArticle preserves slug when PreserveSlug::Always is specified.
    let changed = store
        .update(
            &created.slug,
            author,
            UpdateArticle::default()
                .with_title("Updated Service Title")
                .with_preserve_slug(PreserveSlug::Always),
        )
        .await
        .unwrap();
    let AuthorChange::Changed(updated) = changed else {
        panic!("expected updated article");
    };
    assert_eq!(updated.slug, created.slug);
    assert_eq!(updated.title, "Updated Service Title");

    // check_article_resource_access enforces Read/Create/Moderate by ID and slug.
    let data = DataStore::new(database.clone());
    assert!(
        check_article_resource_access(
            ParentContext {
                resource_type: "article",
                resource_id: &created.slug,
                viewer: None,
                action: ParentAction::Read,
            },
            &data,
        )
        .await
        .unwrap()
    );
    assert!(
        !check_article_resource_access(
            ParentContext {
                resource_type: "article",
                resource_id: &created.id.to_string(),
                viewer: Some(Uuid::new_v4()),
                action: ParentAction::Moderate,
            },
            &data,
        )
        .await
        .unwrap()
    );
    assert!(
        check_article_resource_access(
            ParentContext {
                resource_type: "article",
                resource_id: &created.id.to_string(),
                viewer: Some(author),
                action: ParentAction::Moderate,
            },
            &data,
        )
        .await
        .unwrap()
    );

    // set_favorite without a reactions table errors (500), NOT 404!
    assert!(
        store
            .set_favorite(&created.slug, author, true)
            .await
            .is_err()
    );

    // Scaffold router without a rate-limit provider emits missing-provider warning via Throttle::for_resource_scope.
    #[derive(Default)]
    struct LogCapture(std::sync::Mutex<Vec<(Level, String)>>);
    impl Logger for LogCapture {
        fn emit(&self, entry: Entry<'_>) {
            self.0
                .lock()
                .unwrap()
                .push((entry.level, entry.message.to_owned()));
        }
    }
    let logger = Arc::new(LogCapture::default());
    let registry = Arc::new(Registry::default());
    registry.bond(LOGGER, logger.clone());
    let auth_db = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::new(auth_db.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let route_store = ArticlesStore::open(auth_db.clone(), Dialect::Sqlite)
        .await
        .unwrap();
    let scaffold =
        Articles::new(route_store, auth, registry, ArticleRoutes::default()).scaffold_router();
    let _ = request(&scaffold, "POST", "/articles", None, json!({})).await;
    assert!(
        logger
            .0
            .lock()
            .unwrap()
            .iter()
            .any(|(level, msg)| *level == Level::Warn && msg.contains("Rate-limit provider")),
        "expected scoped rate-limit missing-provider warning"
    );

    // Explicit delete cleans up article_tags even when foreign_keys are OFF.
    database
        .query("PRAGMA foreign_keys = OFF", &[])
        .await
        .unwrap();
    assert!(matches!(
        store.delete(&created.slug, author).await.unwrap(),
        AuthorChange::Changed(())
    ));
    let remaining_tags = database
        .query(
            r#"SELECT id FROM article_tags WHERE "articleId" = $1"#,
            &[Parameter::Uuid(created.id)],
        )
        .await
        .unwrap()
        .rows;
    assert!(remaining_tags.is_empty());
}
