//! Vendor endpoints, wire parameters, and repository normalization.

use molecule_api::git_provider::{GitProviderAuth, GitProviderMetadata, GitRepository};
use serde_json::Value;
use url::Url;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Forge {
    GitHub,
    GitLab,
    Gitea,
    SmolForge,
}

impl Forge {
    pub const fn metadata(self) -> GitProviderMetadata {
        match self {
            Self::GitHub => GitProviderMetadata {
                id: "github",
                label: "GitHub",
                default_host: "github.com",
                auth: GitProviderAuth::OAuth {
                    authorize_url: "https://github.com/login/oauth/authorize",
                    token_url: "https://github.com/login/oauth/access_token",
                    scope: "repo",
                },
                basic_auth_username: Some("x-access-token"),
            },
            Self::GitLab => GitProviderMetadata {
                id: "gitlab",
                label: "GitLab",
                default_host: "gitlab.com",
                auth: GitProviderAuth::OAuth {
                    authorize_url: "https://gitlab.com/oauth/authorize",
                    token_url: "https://gitlab.com/oauth/token",
                    scope: "read_api read_repository write_repository",
                },
                basic_auth_username: Some("oauth2"),
            },
            Self::Gitea => GitProviderMetadata {
                id: "gitea",
                label: "Gitea",
                default_host: "gitea.com",
                auth: GitProviderAuth::OAuth {
                    authorize_url: "https://gitea.com/login/oauth/authorize",
                    token_url: "https://gitea.com/login/oauth/access_token",
                    scope: "write:repository",
                },
                basic_auth_username: Some("x-access-token"),
            },
            Self::SmolForge => GitProviderMetadata {
                id: "smolforge",
                label: "SmolForge",
                default_host: "forge.smol.ai",
                auth: GitProviderAuth::Pat {
                    tokens_url: Some("https://forge.smol.ai/settings/tokens"),
                },
                basic_auth_username: None,
            },
        }
    }

    pub(super) fn api_base(self, host: &str) -> String {
        if self == Self::GitHub && host == self.metadata().default_host {
            return "https://api.github.com".to_owned();
        }
        let path = match self {
            Self::GitHub => "api/v3",
            Self::GitLab => "api/v4",
            Self::Gitea => "api/v1",
            Self::SmolForge => "api",
        };
        format!("https://{host}/{path}")
    }

    pub(super) const fn accept(self) -> Option<&'static str> {
        match self {
            Self::GitHub => Some("application/vnd.github+json"),
            Self::GitLab => None,
            Self::Gitea | Self::SmolForge => Some("application/json"),
        }
    }

    pub(super) const fn scheme(self) -> &'static str {
        match self {
            Self::Gitea => "token",
            _ => "Bearer",
        }
    }

    pub(super) const fn page_size_param(self) -> &'static str {
        match self {
            Self::Gitea => "limit",
            _ => "per_page",
        }
    }

    pub(super) fn list_request(self) -> (&'static [&'static str], Vec<(&'static str, String)>) {
        let (path, params): (&[&str], &[(&str, &str)]) = match self {
            Self::GitHub => (
                &["user", "repos"],
                &[
                    ("sort", "pushed"),
                    ("affiliation", "owner,collaborator,organization_member"),
                ],
            ),
            Self::GitLab => (
                &["projects"],
                &[
                    ("membership", "true"),
                    ("order_by", "last_activity_at"),
                    ("sort", "desc"),
                    ("statistics", "true"),
                ],
            ),
            Self::Gitea => (&["user", "repos"], &[]),
            Self::SmolForge => (&["repos"], &[]),
        };
        (
            path,
            params
                .iter()
                .map(|(key, value)| (*key, (*value).to_owned()))
                .collect(),
        )
    }

    pub(super) fn normalize(self, value: &Value, host: &str) -> Option<GitRepository> {
        let (full_name, url, private, size_kb, updated_at) = match self {
            Self::GitHub | Self::Gitea => (
                nonempty(&value["full_name"])?.to_owned(),
                nonempty(&value["clone_url"])?.to_owned(),
                value["private"].as_bool(),
                value["size"].as_f64(),
                text(
                    value,
                    if self == Self::GitHub {
                        "pushed_at"
                    } else {
                        "updated_at"
                    },
                ),
            ),
            Self::GitLab => (
                nonempty(&value["path_with_namespace"])?.to_owned(),
                nonempty(&value["http_url_to_repo"])?.to_owned(),
                private_visibility(value),
                value["statistics"]["repository_size"]
                    .as_f64()
                    .map(|bytes| (bytes / 1024.0).round()),
                text(value, "last_activity_at"),
            ),
            Self::SmolForge => {
                let owner = nonempty(&value["owner"]["username"])?;
                let name = nonempty(&value["name"])?;
                let mut url = Url::parse(&format!("https://{host}/")).ok()?;
                url.path_segments_mut()
                    .ok()?
                    .pop_if_empty()
                    .push(owner)
                    .push(&format!("{name}.git"));
                (
                    format!("{owner}/{name}"),
                    url.to_string(),
                    private_visibility(value),
                    None,
                    text(value, "updated_at").or_else(|| text(value, "created_at")),
                )
            }
        };
        Some(GitRepository {
            full_name,
            url,
            private,
            size_kb,
            updated_at,
            default_branch: text(value, "default_branch"),
            description: text(value, "description"),
        })
    }
}

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|value| !value.is_empty())
}

fn text(value: &Value, field: &str) -> Option<String> {
    value[field].as_str().map(str::to_owned)
}

fn private_visibility(value: &Value) -> Option<bool> {
    value["visibility"].as_str().map(|item| item != "public")
}
