use std::collections::BTreeMap;
use std::sync::Arc;

use axum::extract::{OriginalUri, State};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use molecule_api::bond::Registry;
use molecule_api::git_provider::{GIT_PROVIDER, GitProviderAuth, register};
use serde_json::json;
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use url::form_urlencoded;

use super::*;

struct Request {
    path: String,
    query: BTreeMap<String, String>,
    headers: HeaderMap,
}

#[derive(Clone)]
struct Fixture {
    forge: Forge,
    observed: mpsc::UnboundedSender<Request>,
}

fn repository(forge: Forge) -> Value {
    match forge {
        Forge::GitHub | Forge::Gitea => json!({
            "full_name":"rust-ci/rust-app", "clone_url":"https://rust-git.example/rust-ci/rust-app.git",
            "private":true, "default_branch":"main", "size":12,
            "pushed_at":"2026-01-02T00:00:00Z", "updated_at":"2026-01-03T00:00:00Z", "description":"fixture"
        }),
        Forge::GitLab => json!({
            "path_with_namespace":"rust-ci/team/rust-app", "http_url_to_repo":"https://rust-git.example/rust-ci/team/rust-app.git",
            "visibility":"internal", "default_branch":"main", "statistics":{"repository_size":12800},
            "last_activity_at":"2026-01-04T00:00:00Z"
        }),
        Forge::SmolForge => json!({
            "name":"rust-app", "owner":{"username":"rust-ci"}, "visibility":"public",
            "default_branch":"main", "created_at":"2026-01-05T00:00:00Z"
        }),
    }
}

async fn reply(
    State(fixture): State<Fixture>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    let path = uri.path();
    let query: BTreeMap<_, _> = form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .into_owned()
        .collect();
    let empty_page = query.get("page").is_some_and(|page| page == "50");
    fixture
        .observed
        .send(Request {
            path: path.to_owned(),
            query,
            headers,
        })
        .unwrap();
    if path.ends_with("rust-missing") {
        return StatusCode::NOT_FOUND.into_response();
    }
    if path.ends_with("rust-offline") {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let record = repository(fixture.forge);
    if ["/api/user/repos", "/api/projects", "/api/repos"].contains(&path) {
        let records = if empty_page {
            Vec::new()
        } else {
            vec![record, json!({})]
        };
        let list = if fixture.forge == Forge::SmolForge {
            json!({"repositories":records})
        } else {
            json!(records)
        };
        Json(list).into_response()
    } else if fixture.forge == Forge::SmolForge && !path.ends_with("rust-bare") {
        Json(json!({"repository":record})).into_response()
    } else {
        Json(record).into_response()
    }
}

async fn with_fixture(
    forge: Forge,
) -> (GitHosting, mpsc::UnboundedReceiver<Request>, JoinHandle<()>) {
    let (observed, requests) = mpsc::unbounded_channel();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/api", listener.local_addr().unwrap());
    let router = Router::new()
        .fallback(reply)
        .with_state(Fixture { forge, observed });
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (
        GitHosting::pinned(forge, "rust-git.example".to_owned(), &endpoint).unwrap(),
        requests,
        task,
    )
}

async fn listing(provider: &GitHosting, page: u32) -> Vec<GitRepository> {
    provider
        .list_repositories(ListRepositoriesInput {
            host: "rust-git.example",
            token: "rust-token",
            page,
            per_page: 30,
        })
        .await
        .unwrap()
}

async fn lookup(provider: &GitHosting, path: &str) -> Result<Option<GitRepository>, HttpError> {
    provider
        .get_repository(GetRepositoryInput {
            host: "rust-git.example",
            token: None,
            path,
        })
        .await
}

#[tokio::test]
async fn github_pins_credentials_preserves_pagination_and_distinguishes_absence() {
    let (provider, mut requests, task) = with_fixture(Forge::GitHub).await;
    assert_eq!(
        provider.api_base_for_host("GitHub.com").unwrap(),
        "https://api.github.com"
    );
    assert_eq!(
        provider.api_base_for_host("rust-git.example:8443").unwrap(),
        "https://rust-git.example:8443/api/v3"
    );
    for host in [
        "rust-git.example/path",
        "rust-user@rust-git.example",
        "rust-git.example#frag",
        "https://rust-git.example",
        "rust-git.example:65536",
    ] {
        assert_eq!(
            provider.api_base_for_host(host),
            Err(HttpError::InvalidRequest)
        );
    }
    assert!(matches!(
        provider
            .get_repository(GetRepositoryInput {
                host: "another.example",
                token: Some("rust-token"),
                path: "rust-ci/rust-app"
            })
            .await,
        Err(HttpError::InvalidRequest)
    ));
    assert_eq!(
        lookup(&provider, "rust-ci/../rust-app").await,
        Err(HttpError::InvalidRequest)
    );
    assert!(requests.try_recv().is_err());
    assert!(provider.api_headers(Some("rust-bad\r\nheader")).is_err());
    assert!(provider.api_headers(Some("rust-token")).unwrap()[AUTHORIZATION].is_sensitive());
    let repos = listing(&provider, 2).await;
    assert_eq!(repos.len(), 1);
    assert_eq!(repos[0].full_name, "rust-ci/rust-app");
    assert_eq!(
        repos[0].url,
        "https://rust-git.example/rust-ci/rust-app.git"
    );
    assert_eq!(repos[0].private, Some(true));
    assert_eq!(repos[0].updated_at.as_deref(), Some("2026-01-02T00:00:00Z"));
    assert_eq!(repos[0].description.as_deref(), Some("fixture"));
    let request = requests.try_recv().unwrap();
    assert_eq!(request.path, "/api/user/repos");
    assert_eq!(request.query["sort"], "pushed");
    assert_eq!(
        request.query["affiliation"],
        "owner,collaborator,organization_member"
    );
    assert_eq!(request.query["page"], "2");
    assert_eq!(request.query["per_page"], "30");
    assert_eq!(request.headers[USER_AGENT], "molecule-dev");
    assert_eq!(request.headers[ACCEPT], "application/vnd.github+json");
    assert_eq!(request.headers[AUTHORIZATION], "Bearer rust-token");
    assert!(listing(&provider, 50).await.is_empty());
    requests.try_recv().unwrap();
    assert_eq!(
        lookup(&provider, "rust ci/rust?#app").await.unwrap(),
        Some(repos[0].clone())
    );
    let request = requests.try_recv().unwrap();
    assert_eq!(request.path, "/api/repos/rust%20ci/rust%3F%23app");
    assert!(!request.headers.contains_key(AUTHORIZATION));
    assert_eq!(
        lookup(&provider, "rust-ci/rust-missing").await.unwrap(),
        None
    );
    assert_eq!(
        lookup(&provider, "rust-ci/rust-offline").await,
        Err(HttpError::Rejected(503))
    );
    task.abort();
}

#[tokio::test]
async fn gitlab_encodes_nested_namespaces_and_preserves_private_size_and_oauth_scope() {
    let (provider, mut requests, task) = with_fixture(Forge::GitLab).await;
    assert_eq!(provider.metadata().basic_auth_username, Some("oauth2"));
    assert!(matches!(
        provider.metadata().auth,
        GitProviderAuth::OAuth {
            scope: "read_api read_repository write_repository",
            ..
        }
    ));
    let repos = listing(&provider, 1).await;
    assert_eq!(repos.len(), 1);
    assert_eq!(repos[0].private, Some(true));
    assert_eq!(repos[0].size_kb, Some(13.0));
    let request = requests.try_recv().unwrap();
    assert_eq!(request.path, "/api/projects");
    assert_eq!(request.query["membership"], "true");
    assert_eq!(request.query["order_by"], "last_activity_at");
    assert_eq!(request.query["statistics"], "true");
    assert_eq!(request.query["sort"], "desc");
    assert_eq!(
        lookup(&provider, "rust-ci/team/rust-app").await.unwrap(),
        Some(repos[0].clone())
    );
    let request = requests.try_recv().unwrap();
    assert_eq!(request.path, "/api/projects/rust-ci%2Fteam%2Frust-app");
    assert_eq!(request.query["statistics"], "true");
    task.abort();
}

#[tokio::test]
async fn gitea_uses_token_auth_limit_and_repository_update_time() {
    let (provider, mut requests, task) = with_fixture(Forge::Gitea).await;
    assert_eq!(
        provider.api_base_for_host("codeberg.org").unwrap(),
        "https://codeberg.org/api/v1"
    );
    let repos = listing(&provider, 1).await;
    assert_eq!(repos[0].updated_at.as_deref(), Some("2026-01-03T00:00:00Z"));
    let request = requests.try_recv().unwrap();
    assert_eq!(request.path, "/api/user/repos");
    assert_eq!(request.query["limit"], "30");
    assert_eq!(request.headers[AUTHORIZATION], "token rust-token");
    assert_eq!(request.headers[ACCEPT], "application/json");
    assert_eq!(
        lookup(&provider, "rust-ci/rust-app").await.unwrap(),
        Some(repos[0].clone())
    );
    task.abort();
}

#[tokio::test]
async fn smolforge_uses_pat_metadata_and_normalizes_wrapped_and_bare_repositories() {
    let (provider, mut requests, task) = with_fixture(Forge::SmolForge).await;
    assert_eq!(provider.metadata().basic_auth_username, None);
    assert!(matches!(
        provider.metadata().auth,
        GitProviderAuth::Pat {
            tokens_url: Some(_)
        }
    ));
    let repos = listing(&provider, 1).await;
    assert_eq!(repos[0].full_name, "rust-ci/rust-app");
    assert_eq!(
        repos[0].url,
        "https://rust-git.example/rust-ci/rust-app.git"
    );
    assert_eq!(repos[0].private, Some(false));
    assert_eq!(repos[0].size_kb, None);
    assert_eq!(repos[0].updated_at.as_deref(), Some("2026-01-05T00:00:00Z"));
    let request = requests.try_recv().unwrap();
    assert_eq!(request.path, "/api/repos");
    assert_eq!(request.query["per_page"], "30");
    assert_eq!(request.headers[AUTHORIZATION], "Bearer rust-token");
    for path in ["rust-ci/rust-app", "rust-ci/rust-bare"] {
        assert_eq!(
            lookup(&provider, path).await.unwrap(),
            Some(repos[0].clone())
        );
    }
    task.abort();
}

#[test]
fn registry_replaces_lists_and_clears_git_providers_by_id() {
    let registry = Registry::default();
    let github: Arc<dyn GitProvider> = Arc::new(GitHosting::new(Forge::GitHub).unwrap());
    let gitlab = Arc::new(GitHosting::new(Forge::GitLab).unwrap());
    assert!(register(&registry, gitlab).is_none());
    assert!(register(&registry, github.clone()).is_none());
    assert!(Arc::ptr_eq(
        &registry.require_named(GIT_PROVIDER, "github").unwrap(),
        &github
    ));
    let replaced = register(&registry, Arc::new(GitHosting::new(Forge::GitHub).unwrap())).unwrap();
    assert!(Arc::ptr_eq(&replaced, &github));
    assert_eq!(
        registry.named(GIT_PROVIDER).into_keys().collect::<Vec<_>>(),
        ["github", "gitlab"]
    );
    registry.clear(GIT_PROVIDER);
    assert!(registry.named(GIT_PROVIDER).is_empty());
    assert!(registry.require_named(GIT_PROVIDER, "github").is_err());
}

#[tokio::test]
#[ignore = "requires configured GitHub credentials and performs repository reads only"]
async fn github_live_credential_lists_repositories_and_reads_a_public_repository() {
    let token = [
        "GITHUB_TOKEN",
        "GH_TOKEN",
        "GITHUB_PAT",
        "GITHUB_ACCESS_TOKEN",
    ]
    .into_iter()
    .find_map(|name| std::env::var(name).ok().filter(|value| !value.is_empty()))
    .expect("GitHub credential unavailable");
    let provider = GitHosting::new(Forge::GitHub).unwrap();
    provider
        .list_repositories(ListRepositoriesInput {
            host: "github.com",
            token: &token,
            page: 1,
            per_page: 1,
        })
        .await
        .unwrap_or_else(|error| panic!("GitHub repository listing failed: {error}"));
    let repo = provider
        .get_repository(GetRepositoryInput {
            host: "github.com",
            token: Some(&token),
            path: "rust-lang/rust",
        })
        .await
        .unwrap_or_else(|error| panic!("GitHub public repository read failed: {error}"))
        .expect("GitHub public repository missing");
    assert_eq!(repo.full_name, "rust-lang/rust");
    assert_eq!(repo.private, Some(false));
}
