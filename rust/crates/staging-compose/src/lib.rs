//! Docker Compose configuration for standalone Rust APIs and React workspaces.

mod driver;

use std::num::NonZeroU16;
use std::sync::LazyLock;

use molecule_api::staging::{Environment, StagingError};
use regex_lite::Regex;
use serde::Deserialize;
use serde_json::{Value, json};

pub use driver::{ComposeDriver, Layout};

/// A checked Compose CLI version.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct Version {
    pub major: u32,
    pub minor: u32,
}

pub const REQUIRED_COMPOSE_VERSION: Version = Version {
    major: 2,
    minor: 24,
};

/// Pinned Node.js base image used by generated deployment Dockerfiles.
pub const NODE_DEPLOYMENT_IMAGE: &str = "node:22.23.4-trixie-slim";

/// Check whether a parsed Compose CLI version satisfies [`REQUIRED_COMPOSE_VERSION`].
pub fn is_compose_version_sufficient(version: Version) -> bool {
    version >= REQUIRED_COMPOSE_VERSION
}

/// Check whether a reported container status is healthy (or running without a healthcheck).
pub fn is_container_healthy(status: &ContainerStatus) -> bool {
    status.healthy()
}

/// Effective status string for a reported container (`health` when present, otherwise `state`).
pub fn container_status(status: &ContainerStatus) -> &str {
    status.status()
}

/// Generate the Nginx SPA + API reverse-proxy configuration with immutable asset caching.
pub fn generate_nginx_conf() -> String {
    [
        "server {",
        "  listen 80;",
        "  root /usr/share/nginx/html;",
        "  location /api/ { proxy_pass http://api:4000; proxy_http_version 1.1; }",
        "  location = /health { proxy_pass http://api:4000; }",
        "  location /health/ { proxy_pass http://api:4000; }",
        "  location ~ ^/(assets|_app/immutable)/ { add_header Cache-Control \"public, max-age=31536000, immutable\"; try_files $uri =404; }",
        "  location / { add_header Cache-Control \"no-cache\"; try_files $uri $uri/ /index.html; }",
        "}",
        "",
    ]
    .join("\n")
}

/// Accept the bare and descriptive output forms of `docker compose version`.
pub fn parse_compose_version(output: &str) -> Option<Version> {
    static VERSION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"v?(\d+)\.(\d+)\.\d+").expect("valid Compose version pattern")
    });
    let matched = VERSION.captures(output)?;
    Some(Version {
        major: matched.get(1)?.as_str().parse().ok()?,
        minor: matched.get(2)?.as_str().parse().ok()?,
    })
}

/// Reproduce the upstream FNV-1a fallback within a valid TCP port range.
pub fn fallback_port(
    base: NonZeroU16,
    slug: &str,
    width: NonZeroU16,
) -> Result<NonZeroU16, StagingError> {
    let hash = slug.encode_utf16().fold(0x811c_9dc5_u32, |hash, unit| {
        (hash ^ u32::from(unit)).wrapping_mul(0x0100_0193)
    });
    let offset = (hash % u32::from(width.get())) as u16;
    base.get()
        .checked_add(offset)
        .and_then(NonZeroU16::new)
        .ok_or(StagingError::InvalidConfiguration)
}

/// Service state from the Compose JSON output.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "PascalCase")]
pub struct ContainerStatus {
    pub service: String,
    pub state: String,
    #[serde(default)]
    pub health: String,
}

impl ContainerStatus {
    pub fn healthy(&self) -> bool {
        if self.health.is_empty() {
            self.state == "running"
        } else {
            self.health == "healthy"
        }
    }

    pub fn status(&self) -> &str {
        if self.health.is_empty() {
            &self.state
        } else {
            &self.health
        }
    }
}

/// Accept a JSON array or the newline-delimited objects emitted by Compose versions.
pub fn parse_service_status(output: &str) -> Result<Vec<ContainerStatus>, StagingError> {
    let trimmed = output.trim_start();
    if trimmed.starts_with('[') {
        return serde_json::from_str(trimmed).map_err(|_| StagingError::OperationFailed);
    }
    output
        .lines()
        .map(str::trim)
        .filter(|line| line.starts_with('{'))
        .map(|line| serde_json::from_str(line).map_err(|_| StagingError::OperationFailed))
        .collect()
}

/// Build settings for a generated staging stack.
pub struct ComposeOptions<'a> {
    pub api_port: NonZeroU16,
    pub app_port: Option<NonZeroU16>,
    pub database_port: NonZeroU16,
    pub api_context: &'a str,
    pub app_context: &'a str,
    pub api_crate: &'a str,
    pub database_name: &'a str,
}

/// Create a Compose document. JSON is accepted directly by Docker Compose and preserves quoting.
pub fn generate_compose(
    env: &Environment,
    options: &ComposeOptions<'_>,
) -> Result<Value, StagingError> {
    generate_compose_with_database(env, options, Database::PostgreSql)
}

/// Database selected by the application's build configuration.
#[derive(Clone, Copy, Debug, serde::Deserialize, Eq, PartialEq)]
pub enum Database {
    #[serde(rename = "@molecule/api-database-postgresql")]
    PostgreSql,
    #[serde(rename = "@molecule/api-database-sqlite")]
    Sqlite,
}

/// Create a Compose document for the application's selected database.
pub fn generate_compose_with_database(
    env: &Environment,
    options: &ComposeOptions<'_>,
    database: Database,
) -> Result<Value, StagingError> {
    let needs_db_port = database == Database::PostgreSql;
    if !package_name(options.api_crate)
        || !database_name_valid(options.database_name)
        || options.api_context.is_empty()
        || (needs_db_port && options.api_port == options.database_port)
        || options.app_port.is_some_and(|app| {
            options.app_context.is_empty()
                || app == options.api_port
                || (needs_db_port && app == options.database_port)
        })
    {
        return Err(StagingError::InvalidConfiguration);
    }
    let slug = env.slug.as_str();
    let project = format!("staging-{slug}");
    let password = "${MOLECULE_STAGING_DB_PASSWORD:?set MOLECULE_STAGING_DB_PASSWORD}";
    let mut services = json!({
        "api": {
            "build": {"context": literal(options.api_context), "dockerfile": "Dockerfile.api", "args": {"API_CRATE": options.api_crate}},
            "ports": [format!("127.0.0.1:{}:4000", options.api_port)],
            "depends_on": {"db":{"condition":"service_healthy"}},
            "environment": {
                "DATABASE_URL":format!("postgresql://molecule@db:5432/{}?sslmode=disable",options.database_name),
                "PGPASSWORD":password,
                "MOLECULE_SESSION_KEY":"${MOLECULE_SESSION_KEY:?set MOLECULE_SESSION_KEY}",
                "MOLECULE_LISTEN_ADDR":"0.0.0.0:4000", "NODE_ENV":"staging",
                "STAGING_SLUG":slug, "STAGING_BRANCH":literal(&env.branch),
            },
            "healthcheck": {"test":["CMD","curl","--fail","--silent","http://127.0.0.1:4000/health/ready"],"interval":"5s","timeout":"5s","retries":8},
        },
        "db": {
            "image":"postgres:16",
            "ports":[format!("127.0.0.1:{}:5432",options.database_port)],
            "environment":{"POSTGRES_USER":"molecule","POSTGRES_PASSWORD":password,"POSTGRES_DB":options.database_name},
            "volumes":["database:/var/lib/postgresql/data"],
            "healthcheck":{"test":["CMD","pg_isready","-U","molecule","-d",options.database_name],"interval":"5s","timeout":"5s","retries":8},
        },
    });
    let volumes = if database == Database::Sqlite {
        if let Some(services) = services.as_object_mut() {
            services.remove("db");
        }
        if let Some(api) = services["api"].as_object_mut() {
            api.remove("depends_on");
        }
        let runtime = &mut services["api"]["environment"];
        if let Some(environment) = runtime.as_object_mut() {
            environment.remove("PGPASSWORD");
        }
        runtime["DATABASE_URL"] = json!("sqlite:///var/lib/molecule/rust-molecule.sqlite3");
        services["api"]["volumes"] = json!(["sqlite:/var/lib/molecule"]);
        json!({"sqlite":{}})
    } else {
        json!({"database":{}})
    };
    if let Some(port) = options.app_port {
        services["app"] = json!({
            "build":{"context":literal(options.app_context),"dockerfile":"Dockerfile.app","args":{"VITE_API_URL":"/api"}},
            "ports":[format!("127.0.0.1:{port}:80")],
            "depends_on":{"api":{"condition":"service_healthy"}},
            "healthcheck":{"test":["CMD","wget","-qO-","http://127.0.0.1:80/"],"interval":"5s","timeout":"5s","retries":8},
        });
    }
    Ok(json!({"name": project,"services":services,"volumes":volumes}))
}

fn literal(input: &str) -> String {
    input.replace('$', "$$")
}

fn package_name(input: &str) -> bool {
    !input.is_empty()
        && input.len() <= 63
        && input.as_bytes()[0].is_ascii_alphabetic()
        && input
            .bytes()
            .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_'))
}

pub(crate) fn database_name_valid(input: &str) -> bool {
    !input.is_empty()
        && input.len() <= 63
        && input.as_bytes()[0].is_ascii_alphanumeric()
        && input
            .bytes()
            .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_'))
}

pub(crate) fn derive_database_name(slug: &str) -> String {
    let prefix = if slug.len() <= 60 {
        slug
    } else {
        slug[..60].trim_end_matches('-')
    };
    if prefix.is_empty() {
        "staging-db".to_owned()
    } else {
        format!("{prefix}-db")
    }
}

/// Build only the managed Cargo manifest, lock, runtime configuration, and application sources.
pub const API_DOCKERFILE: &str = r#"FROM rust:1.100.1-bookworm AS compile
WORKDIR /build
ARG API_CRATE
COPY Cargo.toml Cargo.lock molecule.rust.json ./
COPY src/ ./src/
RUN cargo build --locked --release --bin "$API_CRATE" && install -m755 "target/release/$API_CRATE" /molecule-api

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/* \
    && install -d -m 0700 -o 65532 -g 65532 /var/lib/molecule
COPY --from=compile /molecule-api /usr/local/bin/molecule-api
WORKDIR /app
USER 65532:65532
EXPOSE 4000
ENTRYPOINT ["/usr/local/bin/molecule-api"]
"#;

/// Build the React workspace and serve the frontend and API on the same origin.
pub const APP_DOCKERFILE: &str = r#"FROM node:22.23.4-trixie-slim AS compile
WORKDIR /workspace
COPY package.json package-lock.json ./
COPY app/package.json ./app/package.json
RUN npm ci --workspace=app --include-workspace-root
COPY app/index.html app/tsconfig*.json app/vite.config.* ./app/
COPY app/src/ ./app/src/
COPY app/public/ ./app/public/
ARG VITE_API_URL=/api
ENV VITE_API_URL=$VITE_API_URL
RUN npm run build --workspace=app

FROM nginx:1.28-alpine
COPY --from=compile /workspace/app/dist/ /usr/share/nginx/html/
RUN printf '%s\n' 'server {' '  listen 80;' '  root /usr/share/nginx/html;' \
  '  location /api/ { proxy_pass http://api:4000; proxy_http_version 1.1; }' \
  '  location = /health { proxy_pass http://api:4000; }' \
  '  location /health/ { proxy_pass http://api:4000; }' \
  '  location ~ ^/(assets|_app/immutable)/ { add_header Cache-Control "public, max-age=31536000, immutable"; try_files $uri =404; }' \
  '  location / { add_header Cache-Control "no-cache"; try_files $uri $uri/ /index.html; }' '}' > /etc/nginx/conf.d/default.conf
EXPOSE 80
"#;
