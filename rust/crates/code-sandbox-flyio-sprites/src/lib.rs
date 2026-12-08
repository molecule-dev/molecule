//! Scoped Sprites inventory using the native authenticated REST API.

use std::{
    collections::{BTreeMap, HashSet},
    time::Duration,
};

use async_trait::async_trait;
use http::{Method, StatusCode, header};
use molecule_api::{
    code_sandbox::{Descriptor, Query, SandboxError, SandboxInventory, Status},
    http::HttpError,
    secrets::SecretValue,
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, json, send};
use serde::Deserialize;
use url::Url;

const MAX_PAGES: usize = 200;

pub struct Config {
    pub endpoint: String,
    pub prefix: String,
    pub timeout: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            endpoint: "https://api.sprites.dev".into(),
            prefix: "mol-".into(),
            timeout: Duration::from_secs(30),
        }
    }
}

pub struct Sprites {
    client: ServiceClient,
    prefix: String,
}

impl Sprites {
    pub fn new(token: &SecretValue, config: Config) -> Result<Self, SandboxError> {
        if token.expose().is_empty() {
            return Err(SandboxError::MissingCredential);
        }
        let base = Url::parse(&config.endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&base) || !valid_prefix(&config.prefix) || config.timeout.is_zero() {
            return Err(SandboxError::InvalidConfiguration);
        }
        Ok(Self {
            client: ServiceClient::new(
                base.as_str(),
                Some((header::AUTHORIZATION, format!("Bearer {}", token.expose()))),
                config.timeout,
            )?,
            prefix: config.prefix,
        })
    }

    fn owned(&self, name: &str) -> bool {
        name.starts_with(&self.prefix)
            && name.len() > self.prefix.len()
            && name.len() <= 63
            && name
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    }
}

#[async_trait]
impl SandboxInventory for Sprites {
    fn name(&self) -> &'static str {
        "flyio-sprites"
    }

    async fn describe(&self, id: &str) -> Result<Option<Descriptor>, SandboxError> {
        if !self.owned(id) {
            return Err(SandboxError::InvalidConfiguration);
        }
        let response = send(self.client.request(Method::GET, &["v1", "sprites", id])?).await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let sprite: Sprite = json(accepted(response)?).await?;
        if sprite.name != id {
            return Err(HttpError::InvalidResponse.into());
        }
        Ok(Some(sprite.descriptor()))
    }

    async fn find(&self, query: &Query) -> Result<Vec<Descriptor>, SandboxError> {
        let mut next = None::<String>;
        let mut seen_cursors = HashSet::new();
        let mut seen_sprites = HashSet::new();
        let mut result = Vec::new();
        for _ in 0..MAX_PAGES {
            let mut request = self
                .client
                .request(Method::GET, &["v1", "sprites"])?
                .query(&[("max_results", "50"), ("prefix", &self.prefix)]);
            if let Some(cursor) = &next {
                request = request.query(&[("continuation_token", cursor)]);
            }
            let page: Page = json(accepted(send(request).await?)?).await?;
            for sprite in page.sprites {
                if !self.owned(&sprite.name) {
                    continue;
                }
                if !seen_sprites.insert(sprite.name.clone()) {
                    return Err(SandboxError::RepeatedPage);
                }
                let descriptor = sprite.descriptor();
                if query.matches(&descriptor) {
                    result.push(descriptor);
                }
            }
            if !page.has_more {
                return Ok(result);
            }
            let cursor = page
                .next_continuation_token
                .filter(|cursor| !cursor.is_empty() && cursor.len() <= 4096)
                .ok_or(HttpError::InvalidResponse)?;
            if !seen_cursors.insert(cursor.clone()) {
                return Err(SandboxError::RepeatedPage);
            }
            next = Some(cursor);
        }
        Err(SandboxError::RepeatedPage)
    }
}

#[derive(Deserialize)]
struct Page {
    sprites: Vec<Sprite>,
    #[serde(default)]
    has_more: bool,
    next_continuation_token: Option<String>,
}

#[derive(Deserialize)]
struct Sprite {
    name: String,
    status: Option<String>,
    created_at: Option<String>,
    last_running_at: Option<String>,
    labels: Option<BTreeMap<String, String>>,
}

impl Sprite {
    fn descriptor(self) -> Descriptor {
        let labels = self.labels.unwrap_or_default();
        let status = match self
            .status
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str()
        {
            "running" => Status::Running,
            "warm" => Status::Sleeping,
            "cold" => Status::Stopped,
            _ => Status::Creating,
        };
        Descriptor {
            id: self.name,
            project_id: labels.get("projectId").cloned(),
            status,
            labels,
            created_at: self.created_at.and_then(|value| value.parse().ok()),
            started_at: self.last_running_at.and_then(|value| value.parse().ok()),
            template_ref: None,
            volume_name: None,
            ports: Vec::new(),
        }
    }
}

fn valid_prefix(prefix: &str) -> bool {
    !prefix.is_empty()
        && prefix.len() < 63
        && prefix.as_bytes()[0].is_ascii_lowercase()
        && prefix
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

pub fn sprite_name_for(prefix: &str, project: &str) -> Result<String, SandboxError> {
    if !valid_prefix(prefix) {
        return Err(SandboxError::InvalidConfiguration);
    }
    let normalized = project.to_lowercase();
    let suffix = normalized
        .split(|character: char| {
            !character.is_ascii_lowercase() && !character.is_ascii_digit() && character != '-'
        })
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let suffix = suffix.trim_matches('-');
    if suffix.is_empty() {
        return Err(SandboxError::InvalidConfiguration);
    }
    let mut name = format!("{prefix}{suffix}");
    name.truncate(63);
    Ok(name)
}
