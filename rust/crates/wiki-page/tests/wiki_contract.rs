use std::{process::Command, sync::Arc};

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use molecule_api::{
    bond::Registry,
    database::{Database, Parameter},
    search::{SEARCH, SearchProvider},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_search::database::DatabaseSearch;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use molecule_api_wiki_page::{Filter, WikiPages, WikiRoutes, is_valid_slug, slugify};
use serde::Deserialize;
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

const ROOT: &str = "/pages";

#[tokio::test]
async fn sqlite_wiki_enforces_space_access_and_acyclic_hierarchy() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing at a rust-prefixed database"]
async fn postgres_wiki_enforces_space_access_and_acyclic_hierarchy() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated wiki database");
    assert!(
        url.rsplit_once('/')
            .is_some_and(|(_, database)| database.starts_with("rust-"))
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database)).await;
}

#[derive(Deserialize)]
struct ReferenceResponse {
    #[serde(rename = "childId")]
    child_id: String,
    cases: Vec<ReferenceCase>,
}

#[derive(Deserialize)]
struct ReferenceCase {
    label: String,
    method: String,
    path: String,
    actor: String,
    input: Value,
    status: u16,
    body: Value,
}

#[tokio::test]
#[ignore = "requires the pinned Express wiki page package and a rust-prefixed PostgreSQL database"]
async fn wiki_pages_share_http_and_hierarchy_with_the_published_provider() {
    let modules = std::env::var_os("MOLECULE_TEST_WIKI_JS_MODULES").unwrap();
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").unwrap();
    assert!(
        url.rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-"))
    );
    let database: Arc<dyn Database> = Arc::new(
        Postgres::open(&url, FailureReporter::default())
            .await
            .unwrap(),
    );
    let registry = Arc::new(Registry::default());
    let (wiki, parallel) = tokio::join!(
        WikiPages::open(database.clone(), registry.clone()),
        WikiPages::open(database.clone(), registry.clone())
    );
    let wiki = wiki.unwrap();
    parallel.unwrap();
    let secret = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &secret, AuthConfig::default())
        .await
        .unwrap();
    let app = auth
        .router()
        .merge(WikiRoutes::new(wiki, auth, registry).router());
    let (owner, token) = register(&app, "express-owner").await;
    let (reader, reader_token) = register(&app, "express-reader").await;
    let public = seed_space(database.as_ref(), owner, true).await;
    let private = seed_space(database.as_ref(), owner, false).await;
    let run = tokio::spawn(async move {
        let mut ids = Vec::new();
        for (space, title) in [(public, "Rust public root"), (private, "Rust private root")] {
            let (status, body) = call(
                &app,
                "POST",
                ROOT,
                Some(&token),
                json!({
                    "space_id": space, "title": title, "body": "Rust Axum fixture"
                }),
            )
            .await;
            assert_eq!(status, StatusCode::CREATED);
            ids.push(body["id"].as_str().unwrap().to_owned());
        }
        let output = Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("MOLECULE_TEST_POSTGRESQL_URL", &url)
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/wiki-reference.mjs"
            ))
            .arg(modules)
            .args([
                owner.to_string(),
                reader.to_string(),
                public.to_string(),
                private.to_string(),
            ])
            .args(&ids)
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success(),
            "published wiki failed at {}",
            stderr
                .lines()
                .find(|line| line.starts_with("rust-wiki-check-"))
                .unwrap_or("initialization")
        );
        let reference: ReferenceResponse = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(reference.cases.len(), 21);
        for case in reference.cases {
            let actor = match case.actor.as_str() {
                "owner" => Some(token.as_str()),
                "reader" => Some(reader_token.as_str()),
                "anonymous" => None,
                _ => panic!("unknown reference actor"),
            };
            let (status, body) = call(&app, &case.method, &case.path, actor, case.input).await;
            assert_eq!(status.as_u16(), case.status, "{}", case.label);
            assert_eq!(body, case.body, "{}", case.label);
        }
        let child_path = format!("{ROOT}/{}", reference.child_id);
        assert_eq!(
            call(&app, "GET", &child_path, Some(&reader_token), Value::Null)
                .await
                .1["body"],
            "Rust edited by Express"
        );
        assert_eq!(
            call(
                &app,
                "DELETE",
                &format!("{ROOT}/{}", ids[0]),
                Some(&token),
                Value::Null
            )
            .await
            .0,
            204
        );
        assert_eq!(
            call(&app, "GET", &child_path, Some(&reader_token), Value::Null)
                .await
                .0,
            404
        );
    })
    .await;
    for space in [public, private] {
        database
            .query(
                "DELETE FROM wiki_spaces WHERE id = $1",
                &[Parameter::Uuid(space)],
            )
            .await
            .unwrap();
    }
    for actor in [owner, reader] {
        let actor = actor.to_string();
        database
            .query(
                "DELETE FROM users WHERE id::text = $1",
                &[Parameter::Text(&actor)],
            )
            .await
            .unwrap();
    }
    run.unwrap();
}

async fn contract(database: Arc<dyn Database>) {
    let search_database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    let search = Arc::new(DatabaseSearch::sqlite(Arc::new(search_database)));
    let registry = Arc::new(Registry::default());
    registry.bond(SEARCH, search.clone());
    let wiki = WikiPages::open(database.clone(), registry.clone())
        .await
        .unwrap();
    let secret = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &secret, AuthConfig::default())
        .await
        .unwrap();
    let app = auth
        .router()
        .merge(WikiRoutes::new(wiki.clone(), auth.clone(), registry).router());
    let (owner, token) = register(&app, "owner").await;
    let (_, other) = register(&app, "reader").await;
    let public = seed_space(database.as_ref(), owner, true).await;
    let private = seed_space(database.as_ref(), owner, false).await;
    let run = tokio::spawn(exercise(app, wiki, search, public, private, token, other)).await;
    for id in [public, private] {
        database
            .query(
                "DELETE FROM wiki_spaces WHERE id = $1",
                &[Parameter::Uuid(id)],
            )
            .await
            .unwrap();
    }
    run.unwrap();
}

async fn exercise(
    app: Router,
    wiki: WikiPages,
    search: Arc<DatabaseSearch>,
    public: Uuid,
    private: Uuid,
    token: String,
    other: String,
) {
    let token = token.as_str();
    let other = other.as_str();
    assert_eq!(call(&app, "GET", ROOT, None, Value::Null).await.0, 401);
    let no_space = call(&app, "GET", ROOT, Some(token), Value::Null).await;
    assert_eq!(no_space.1["error"], "space_id is required");

    let (status, unpublished) = call(
        &app,
        "POST",
        ROOT,
        Some(token),
        json!({"space_id":public,"title":"Rust Draft","body":"Draft body","position":2}),
    )
    .await;
    assert_eq!(status, 201, "{unpublished}");
    assert_eq!(unpublished["slug"], "rust-draft");
    let first_id = unpublished["id"].as_str().unwrap();
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("{ROOT}?space_id={public}&is_published=true"),
            Some(token),
            Value::Null
        )
        .await
        .1,
        json!([])
    );

    let (status, child) = call(&app, "POST", ROOT, Some(token), json!({
        "space_id":public,"parent_id":first_id,"title":"Rust Child","body":"Published Rust text",
        "position":1,"is_published":true,
    })).await;
    assert_eq!(status, 201, "{child}");
    let child_id = child["id"].as_str().unwrap();
    assert!(
        search
            .get_document("wiki_pages", first_id)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        search
            .get_document("wiki_pages", child_id)
            .await
            .unwrap()
            .unwrap()["body"],
        "Published Rust text"
    );

    let (_, secret) = call(
        &app,
        "POST",
        ROOT,
        Some(token),
        json!({
            "space_id":private,"title":"Rust private","body":"Private corpus","is_published":true,
        }),
    )
    .await;
    let private_id = secret["id"].as_str().unwrap();
    assert!(
        search
            .get_document("wiki_pages", private_id)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("{ROOT}/{private_id}"),
            Some(other),
            Value::Null
        )
        .await
        .0,
        404
    );
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("{ROOT}?space_id={private}"),
            Some(other),
            Value::Null
        )
        .await
        .1["error"],
        "Space not found"
    );
    let public_path = format!("{ROOT}/{child_id}");
    assert_eq!(
        call(&app, "GET", &public_path, Some(other), Value::Null)
            .await
            .1,
        child
    );
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("{ROOT}/by-slug/{public}/rust-child"),
            Some(other),
            Value::Null
        )
        .await
        .1,
        child
    );
    assert_eq!(
        call(&app, "DELETE", &public_path, Some(other), Value::Null)
            .await
            .0,
        404
    );
    assert_eq!(
        call(
            &app,
            "PUT",
            &public_path,
            Some(other),
            json!({"body":"Rust denied"})
        )
        .await
        .0,
        404
    );
    let cross = call(
        &app,
        "POST",
        ROOT,
        Some(token),
        json!({"space_id":public,"parent_id":private_id,"title":"Rust invalid"}),
    )
    .await;
    assert_eq!(cross.0, 400);
    assert_eq!(cross.1["errorKey"], "resource.error.invalidPageParent");
    let duplicate = call(
        &app,
        "POST",
        ROOT,
        Some(token),
        json!({"space_id":public,"title":"Rust Child"}),
    )
    .await;
    assert_eq!(duplicate.0, 409);
    assert_eq!(duplicate.1["errorKey"], "resource.error.pageSlugConflict");
    let crumbs = call(
        &app,
        "GET",
        &format!("{public_path}/breadcrumbs"),
        Some(other),
        Value::Null,
    )
    .await;
    assert_eq!(crumbs.1[0]["id"], first_id);
    assert_eq!(crumbs.1[1]["id"], child_id);
    let filter = call(
        &app,
        "GET",
        &format!("{ROOT}?space_id={public}&parent_id={first_id}&is_published=true"),
        Some(other),
        Value::Null,
    )
    .await;
    assert_eq!(filter.1, json!([child]));
    let updated = call(
        &app,
        "PUT",
        &public_path,
        Some(token),
        json!({"body":"Rust revised"}),
    )
    .await;
    assert_eq!(updated.0, 200);
    assert_eq!(
        search
            .get_document("wiki_pages", child_id)
            .await
            .unwrap()
            .unwrap()["body"],
        "Rust revised"
    );
    assert_eq!(
        call(
            &app,
            "PUT",
            &public_path,
            Some(token),
            json!({"is_published":false})
        )
        .await
        .0,
        200
    );
    assert!(
        search
            .get_document("wiki_pages", child_id)
            .await
            .unwrap()
            .is_none()
    );

    let first_path = format!("{ROOT}/{first_id}");
    assert_eq!(
        call(
            &app,
            "PUT",
            &first_path,
            Some(token),
            json!({"parent_id":child_id})
        )
        .await
        .0,
        400
    );
    assert_eq!(
        call(&app, "DELETE", &first_path, Some(token), Value::Null)
            .await
            .0,
        204
    );
    assert_eq!(
        call(&app, "GET", &public_path, Some(token), Value::Null)
            .await
            .0,
        404
    );

    let (_, a) = call(
        &app,
        "POST",
        ROOT,
        Some(token),
        json!({"space_id":public,"title":"Rust A"}),
    )
    .await;
    let (_, b) = call(
        &app,
        "POST",
        ROOT,
        Some(token),
        json!({"space_id":public,"title":"Rust B"}),
    )
    .await;
    let a_id = a["id"].as_str().unwrap();
    let b_id = b["id"].as_str().unwrap();
    let a_path = format!("{ROOT}/{a_id}");
    let b_path = format!("{ROOT}/{b_id}");
    let (one, two) = tokio::join!(
        call(&app, "PUT", &a_path, Some(token), json!({"parent_id":b_id})),
        call(&app, "PUT", &b_path, Some(token), json!({"parent_id":a_id})),
    );
    let mut outcomes = [one.0, two.0];
    outcomes.sort_unstable();
    assert_eq!(outcomes, [StatusCode::OK, StatusCode::BAD_REQUEST]);
    assert_eq!(wiki.count(public).await.unwrap(), 2);
}

#[tokio::test]
async fn sqlite_wiki_delete_preserves_legacy_foreign_space_children() {
    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let schema = include_str!("../src/schema.sql").replace(
        "FOREIGN KEY (\"space_id\", \"parent_id\") REFERENCES \"wiki_pages\" (\"space_id\", \"id\")",
        "FOREIGN KEY (\"parent_id\") REFERENCES \"wiki_pages\" (\"id\")",
    );
    for statement in schema
        .split(';')
        .map(str::trim)
        .filter(|sql| !sql.is_empty())
    {
        database.query(statement, &[]).await.unwrap();
    }
    let wiki = WikiPages::open(database.clone(), Arc::new(Registry::default()))
        .await
        .unwrap();
    let owner = Uuid::new_v4();
    let first = seed_space(database.as_ref(), owner, false).await;
    let other = seed_space(database.as_ref(), owner, false).await;
    let root = Uuid::new_v4();
    let same = Uuid::new_v4();
    let foreign = Uuid::new_v4();
    for (id, space, parent, slug) in [
        (root, first, None, "rust-root"),
        (same, first, Some(root), "rust-same"),
        (foreign, other, Some(same), "rust-foreign"),
    ] {
        let parent = parent.map_or(
            Parameter::Null(molecule_api::database::ParameterType::Uuid),
            Parameter::Uuid,
        );
        database.query(
            "INSERT INTO wiki_pages (id, space_id, parent_id, title, slug) VALUES($1,$2,$3,$4,$4)",
            &[Parameter::Uuid(id), Parameter::Uuid(space), parent, Parameter::Text(slug)],
        ).await.unwrap();
    }
    wiki.delete_owned(owner, root).await.unwrap();
    assert_eq!(wiki.count(first).await.unwrap(), 0);
    assert!(
        wiki.page(foreign)
            .await
            .unwrap()
            .unwrap()
            .parent_id
            .is_none()
    );
}

#[tokio::test]
async fn sqlite_wiki_validates_slugs_queries_root_filters_breadcrumbs_and_search_cleanup() {
    // Pure slug helpers match TS validation.ts
    assert_eq!(slugify("Getting Started!"), "getting-started");
    assert!(slugify(&"a ".repeat(100)).len() <= 120);
    assert!(is_valid_slug("a"));
    assert!(is_valid_slug("hello-world-2"));
    assert!(!is_valid_slug(""));
    assert!(!is_valid_slug("-leading"));
    assert!(!is_valid_slug("trailing-"));
    assert!(!is_valid_slug("UPPER"));
    assert!(!is_valid_slug(&"a".repeat(121)));

    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let search_db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    let search = Arc::new(DatabaseSearch::sqlite(Arc::new(search_db)));
    let registry = Arc::new(Registry::default());
    registry.bond(SEARCH, search.clone());
    let wiki = WikiPages::open(database.clone(), registry.clone())
        .await
        .unwrap();
    let secret = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &secret, AuthConfig::default())
        .await
        .unwrap();
    let app = auth
        .router()
        .merge(WikiRoutes::new(wiki.clone(), auth, registry).router_at("/docs"));
    let (owner, token) = register(&app, "val-owner").await;
    let tok = Some(token.as_str());
    let space = seed_space(database.as_ref(), owner, true).await;

    // Query & payload validation failures
    assert_eq!(
        call(&app, "GET", "/docs?space_id=bad-uuid", tok, Value::Null)
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("/docs?space_id={space}&space_id={space}"),
            tok,
            Value::Null
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    let long_q = "q".repeat(201);
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("/docs?space_id={space}&q={long_q}"),
            tok,
            Value::Null
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    let (bad_status, bad_body) = call(
        &app,
        "POST",
        "/docs",
        tok,
        json!({"space_id": space, "title": "", "slug": "BAD!", "position": 1.5, "is_published": "yes"}),
    )
    .await;
    assert_eq!(bad_status, StatusCode::BAD_REQUEST);
    let fields: Vec<_> = bad_body["errors"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["field"].as_str().unwrap())
        .collect();
    assert!(fields.contains(&"slug"));
    assert!(fields.contains(&"title"));
    assert!(fields.contains(&"position"));
    assert!(fields.contains(&"is_published"));

    // Create root + child + grandchild (all published in public space)
    let (_, root) = call(
        &app,
        "POST",
        "/docs",
        tok,
        json!({"space_id": space, "title": "Root", "body": "r", "is_published": true, "position": 1}),
    )
    .await;
    let root_id: Uuid = root["id"].as_str().unwrap().parse().unwrap();
    let (_, mid) = call(
        &app,
        "POST",
        "/docs",
        tok,
        json!({"space_id": space, "parent_id": root_id, "title": "Mid", "body": "m", "is_published": true, "position": 2}),
    )
    .await;
    let mid_id: Uuid = mid["id"].as_str().unwrap().parse().unwrap();
    let (_, leaf) = call(
        &app,
        "POST",
        "/docs",
        tok,
        json!({"space_id": space, "parent_id": mid_id, "title": "Leaf", "body": "l", "is_published": true, "position": 3}),
    )
    .await;
    let leaf_id: Uuid = leaf["id"].as_str().unwrap().parse().unwrap();

    // Filter::parent_id = Some(None) returns only root pages (IS NULL)
    let roots = wiki
        .list(
            space,
            Filter {
                parent_id: Some(None),
                is_published: Some(true),
            },
        )
        .await
        .unwrap();
    assert_eq!(roots.len(), 1);
    assert_eq!(roots[0].id, root_id);

    // Breadcrumbs respect max_depth cap
    let leaf_page = wiki.page(leaf_id).await.unwrap().unwrap();
    let full_trail = wiki.breadcrumbs(leaf_page.clone(), 10).await.unwrap();
    assert_eq!(
        full_trail.iter().map(|b| b.id).collect::<Vec<_>>(),
        vec![root_id, mid_id, leaf_id]
    );
    let capped_trail = wiki.breadcrumbs(leaf_page, 2).await.unwrap();
    assert_eq!(
        capped_trail.iter().map(|b| b.id).collect::<Vec<_>>(),
        vec![mid_id, leaf_id]
    );

    // Slug rename conflict -> 409; empty {} update -> 200 no-op; detach parent_id=null -> root
    let (conflict_status, conflict_body) = call(
        &app,
        "PUT",
        &format!("/docs/{leaf_id}"),
        tok,
        json!({"slug": "root"}),
    )
    .await;
    assert_eq!(conflict_status, StatusCode::CONFLICT);
    assert_eq!(conflict_body["errorKey"], "resource.error.pageSlugConflict");
    assert_eq!(
        call(&app, "PUT", &format!("/docs/{leaf_id}"), tok, json!({}))
            .await
            .0,
        StatusCode::OK
    );
    let (detach_status, detached) = call(
        &app,
        "PUT",
        &format!("/docs/{leaf_id}"),
        tok,
        json!({"parent_id": null}),
    )
    .await;
    assert_eq!(detach_status, StatusCode::OK);
    assert!(detached["parent_id"].is_null());

    // Recursive delete removes both parent and remaining child from SEARCH index
    assert!(
        search
            .get_document("wiki_pages", &mid_id.to_string())
            .await
            .unwrap()
            .is_some()
    );
    assert_eq!(
        call(
            &app,
            "DELETE",
            &format!("/docs/{root_id}"),
            tok,
            Value::Null
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    assert!(
        search
            .get_document("wiki_pages", &root_id.to_string())
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        search
            .get_document("wiki_pages", &mid_id.to_string())
            .await
            .unwrap()
            .is_none()
    );
    assert!(wiki.page(leaf_id).await.unwrap().is_some());
}

async fn seed_space(database: &dyn Database, owner: Uuid, public: bool) -> Uuid {
    let id = Uuid::new_v4();
    let slug = format!("rust-wiki-{}", id.simple());
    database
        .query(
            "INSERT INTO wiki_spaces (id, owner_id, name, slug, is_public) VALUES ($1,$2,$3,$3,$4)",
            &[
                Parameter::Uuid(id),
                Parameter::Uuid(owner),
                Parameter::Text(&slug),
                Parameter::Boolean(public),
            ],
        )
        .await
        .unwrap();
    id
}
async fn register(app: &Router, label: &str) -> (Uuid, String) {
    let name = format!("rust-wiki-{label}-{}", Uuid::new_v4().simple());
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
